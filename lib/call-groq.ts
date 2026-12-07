/**
 * Groq cascaded fallback translator (Dec 3, 2026) — the fallback
 * when Gemini Live fails with quota/rate-limit (1011) or session
 * errors. Gemini Live stays primary; this engine only runs while
 * Live is down, and the page pre-empts it the moment a Live
 * session recovers.
 *
 * Pipeline (all server-side, behind /api/groq-* so the key never
 * reaches the browser):
 *   remote audio -> MediaRecorder chunks -> Whisper-large-v3-turbo
 *   (STT, with a Gemini 3.5 Flash-Lite transcribe fallback on the same
 *   audio when Whisper fails — Dec 6) -> gpt-oss-120b (translation,
 *   via the Groq -> ERNIE -> Gemini chain) -> Orpheus TTS for
 *   English voice-over, speechSynthesis for te/hi/gu (Groq's TTS
 *   is English/Arabic only — Orpheus has no Telugu/Hindi/Gujarati
 *   voices).
 *
 * Chunked Whisper means a turn costs a few seconds: the speaker
 * pauses (500 ms trailing silence, the same VAD as Live) or the
 * turn hits the 10 s cap, then Whisper (~0.5-1 s) + gpt-oss
 * (~0.5-1 s) + TTS. The p50 < 3 s / p95 < 6 s guardrails apply
 * to the generation latency (heard-final -> translated-final),
 * measured by the same noteHeard/noteTranslated pair as Live —
 * the silence wait and STT time are NOT in that number, so the
 * end-to-end (speech -> translation) latency is longer; the
 * README says so plainly.
 *
 * Free-plan limits (verified Dec 3): Whisper 20 RPM, 2,000
 * req/day, 7,200 audio-sec/hour; gpt-oss-120b 30 RPM, 1,000
 * req/day, 200k tokens/day. A turn is ~1 Whisper + 1 LLM
 * request, so a busy hour of turns is ~700 of each — the
 * fallback is bounded by Live being down, not by a timer.
 * Gemini 3.5 Flash-Lite (Dec 6, free tier, reported ~5 RPM /
 * 20 RPD) only fires when Groq fails, so it stays a reserve.
 *
 * Requires GROQ_API_KEY in the Vercel env (same key as FusionAI)
 * for the Groq legs, and GEMINI_API_KEY (the Live session's key)
 * for the Gemini legs. Without EITHER transcriber configured
 * the routes answer 503 "not-configured" and this engine fails
 * "no-key" at once, so the page's chain advances to the Web
 * Speech fallback instead of retrying a missing key.
 */

import { LANG_BCP47, hasSpeechText, type Lang } from "./peer";
import type { DiagEngineEventKind } from "./call-diag";
import { speakWithSpeechSynthesis } from "./call-webspeech";
import { isSentenceComplete, mergeSentenceParts, SENTENCE_HOLD_MS } from "./sentence-buffer";

export type GroqState = "connecting" | "listening" | "failed" | "ended";

/** Failure kinds mirror CallLiveSession's, so the page's fallback
 * chain treats both engines uniformly. */
export type GroqFailureKind = "no-key" | "rate-limited" | "unavailable" | "unsupported";

/** Which pipeline step failed — the page names it in the
 * dead-chain notice ("Transcription stopped" vs "Translation
 * stopped", Dec 6 UAT: the banner said Translation when the
 * failure was in transcribe and translate never ran). */
export type GroqFailedStep = "transcribe" | "translate";

export interface GroqSessionCallbacks {
  onHeardText(text: string, isFinal: boolean): void;
  onTranslatedText(text: string, isFinal: boolean): void;
  onFailure(kind: GroqFailureKind, step?: GroqFailedStep): void;
  onStateChange(state: GroqState): void;
  onInterrupted?(): void;
  onTurnPlayed?(text: string): void;
  /** A voice-over started / finished playing on this phone
   * (Dec 4): the page mutes the local mic while it plays, so the
   * app's own TTS is never picked up and translated again. */
  onVoiceOverPlaying?(playing: boolean): void;
  onDiagEvent?(kind: DiagEngineEventKind, detail: string): void;
  /** Dec 6 V2 near-real-time: end-to-end fast-path latency for
   * one turn — the speaker's pause (audio flush) to the
   * translated text landing, in ms. The page records it in the
   * diag (fastPathLatenciesMs). */
  onTurnLatency?(ms: number): void;
  /** Dec 6: which provider served a turn's step — the page
   * shows plainly what failed and what it fell back to
   * ("Groq was unavailable — translating via Gemini"). Fires
   * for every served turn (the page only surfaces the
   * fallback legs, not the primary). */
  onLegUsed?(step: "transcribe" | "translate", leg: "groq" | "ernie" | "gemini"): void;
}

export interface CallGroqSessionOpts {
  inputStream: MediaStream;
  audioCtx: AudioContext;
  sourceLang: Lang;
  targetLang: Lang;
  /** Translated only / Moderated: voice the translation. Text only:
   * display it, never speak it. */
  speakTranslation: boolean;
  callbacks: GroqSessionCallbacks;
  /** Tests only — defaults to the global fetch. */
  fetchFn?: typeof fetch;
}

/** Trailing silence that closes a turn (same VAD as Live). */
export const GROQ_SILENCE_MS = 500;
/** Minimum audio in a turn — shorter blips are noise, not speech. */
export const GROQ_MIN_TURN_MS = 1000;
/** A turn is forced out at 15 s even if the speaker never pauses
 * (was 10 s — a long sentence was cut mid-thought, and the
 * fragment then translated without its ending; the silence close
 * is the normal path, the cap is only the exception). */
export const GROQ_MAX_TURN_MS = 15000;
/** RMS below this is silence (same threshold as the page's remote
 * meter). */
export const GROQ_SILENCE_RMS = 0.02;
/** Voice-over pause gate: hold the spoken turn while the peer is
 * talking, up to this long, then play anyway. */
export const GROQ_TTS_MAX_HOLD_MS = 8000;
/** Orpheus refuses input over 200 characters — chunk with margin. */
export const GROQ_TTS_CHUNK_CHARS = 180;
/** Consecutive un-mappable turn failures before the session gives
 * up (a single 500 / network blip must not kill the fallback). */
export const GROQ_MAX_CONSECUTIVE_TURN_FAILURES = 3;
/** A transcribe leg that hasn't answered in this long is
 * abandoned and the turn falls through (Dec 6 UAT: transcribe
 * had NO timeout — a hung Whisper/Gemini fetch blocked the turn
 * chain behind it. Measured live latencies for a 1 s turn are
 * ~0.9 s (Groq) / ~1.9 s (Gemini), so 8 s is generous headroom
 * that still bounds a hang). */
export const GROQ_TRANSCRIBE_TIMEOUT_MS = 8000;
/** Dec 6 fix 5: the Gemini transcribe leg gets its own, longer
 * timeout — Gemini was observed answering in 16.5 s once, so
 * the shared 8 s budget cut its leg off while it was still
 * working. 15 s is ~2x headroom that still bounds a hang. The
 * Whisper leg keeps 8000. */
export const GEMINI_TRANSCRIBE_TIMEOUT_MS = 15000;
/** Pause after a Groq transcribe failure before trying Gemini
 * (Dec 6 UAT: turns flushed ~1/s during the outage and every
 * retry hit Gemini at once — 5 RPM — so Gemini 429'd and all
 * legs died together). The pause spaces the Gemini calls out. */
export const GEMINI_TRANSCRIBE_BACKOFF_MS = 750;
/** Dec 6 V2 near-real-time: a held fragment waits at most this
 * long in TOTAL (across merges) for its sentence to complete —
 * a speaker who pauses mid-sentence every second must not hold
 * a turn forever. After this the held text translates as-is. */
export const SENTENCE_HOLD_MAX_MS = 3000;
/** After Gemini answers 429, the leg is skipped for this long
 * (Dec 6 UAT: retrying a throttled leg only re-429s and burns
 * the thin free quota). The turn still fails over to Web Speech
 * through the normal chain; the leg rejoins when the window ends. */
export const GEMINI_COOLDOWN_MS = 60_000;

const GROQ_MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", ""];

function groqTestOverrides(): {
  maxTurnMs?: number;
  silenceMs?: number;
  minTurnMs?: number;
  ttsMaxHoldMs?: number;
  transcribeTimeoutMs?: number;
  geminiBackoffMs?: number;
  sentenceHoldMs?: number;
} {
  if (typeof window === "undefined") return {};
  const hook = (
    window as unknown as {
      __BHASHACALL_TEST__?: {
        groqMaxTurnMs?: number;
        groqSilenceMs?: number;
        groqMinTurnMs?: number;
        groqTtsMaxHoldMs?: number;
        groqTranscribeTimeoutMs?: number;
        geminiBackoffMs?: number;
        groqSentenceHoldMs?: number;
      };
    }
  ).__BHASHACALL_TEST__;
  if (!hook || typeof hook !== "object") return {};
  return {
    maxTurnMs: hook.groqMaxTurnMs,
    silenceMs: hook.groqSilenceMs,
    minTurnMs: hook.groqMinTurnMs,
    ttsMaxHoldMs: hook.groqTtsMaxHoldMs,
    transcribeTimeoutMs: hook.groqTranscribeTimeoutMs,
    geminiBackoffMs: hook.geminiBackoffMs,
    sentenceHoldMs: hook.groqSentenceHoldMs,
  };
}

function mapGroqHttpToFailure(status: number): GroqFailureKind {
  if (status === 503) return "no-key";
  if (status === 429) return "rate-limited";
  return "unavailable";
}

export class CallGroqSession {
  private inputStream: MediaStream;
  private readonly audioCtx: AudioContext;
  private readonly sourceLang: Lang;
  private readonly targetLang: Lang;
  /** Dec 6 V2 near-real-time: mutable — the session runs as the
   * text leg alongside Live (no voice) and takes the voice over
   * when Live dies (see setSpeakTranslation). Read at voice-over
   * time, so a flip applies to the turn in flight. */
  private speakTranslation: boolean;
  private readonly callbacks: GroqSessionCallbacks;
  private readonly fetchFn: typeof fetch;

  private state: GroqState = "connecting";
  private ended = false;
  private failed = false;

  private recorder: MediaRecorder | null = null;
  private recorderMime = "";
  private analyser: AnalyserNode | null = null;
  private analyserSource: MediaStreamAudioSourceNode | null = null;
  private analyserData: Uint8Array | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  /** Blobs of the turn currently accumulating. */
  private turnBlobs: Blob[] = [];
  private turnStartedAt = 0;
  /** ms of trailing silence in the current turn. */
  private silentMs = 0;
  /** When the current turn's audio closed (flush time) — the
   * start of the end-to-end latency measurement. */
  private lastFlushAt = 0;
  /** Turns are processed strictly in order, one at a time. */
  private processChain: Promise<void> = Promise.resolve();
  private processedTurns = 0;
  private consecutiveTurnFailures = 0;
  /** Dec 6 V2 near-real-time — sentence hold: a flushed fragment
   * whose sentence is not complete waits here for its
   * continuation (see processTurn). flushAt is the pause that
   * ended the first part (the latency start); heldSince bounds
   * the total hold (SENTENCE_HOLD_MAX_MS). */
  private pendingFragment: { text: string; flushAt: number; heldSince: number; timer: ReturnType<typeof setTimeout> | null } | null = null;
  /** Dec 6: which provider served the last turn's steps — the
   * page's fallback notice reads these (via onLegUsed), and
   * debug() exposes them to the suite. */
  private lastTranscribeLeg: "groq" | "gemini" | null = null;
  private lastTranslateLeg: "groq" | "ernie" | "gemini" | null = null;
  /** Dec 6 UAT: Gemini 429s at 5 RPM — after one, the leg is
   * skipped until this time (ms epoch) instead of re-429ing on
   * every turn. */
  private geminiCoolUntilMs = 0;
  /** Last completed turns ("heard => translated") — sent with
   * each translate call so a fragment translates with the
   * sentence and conversation behind it, not in isolation
   * (Dec 3: "take the context and sentence along with the
   * meaning"). Kept to 2 turns, truncated, so the prompt stays
   * small. */
  private recentContext: string[] = [];

  constructor(opts: CallGroqSessionOpts) {
    this.inputStream = opts.inputStream;
    this.audioCtx = opts.audioCtx;
    this.sourceLang = opts.sourceLang;
    this.targetLang = opts.targetLang;
    this.speakTranslation = opts.speakTranslation;
    this.callbacks = opts.callbacks;
    this.fetchFn = opts.fetchFn ?? fetch.bind(window);
  }

  async start(): Promise<void> {
    if (this.ended || this.failed) return;
    if (typeof window === "undefined") return;
    if (typeof MediaRecorder === "undefined") {
      this.fail("unsupported", "MediaRecorder unavailable in this browser", "transcribe");
      return;
    }
    if (!this.inputStream || this.inputStream.getAudioTracks().length === 0) {
      this.fail("unsupported", "no remote audio track to transcribe", "transcribe");
      return;
    }
    // Fail fast on a missing key: the configured check is one
    // cheap GET, and a session that waits for its first turn
    // before discovering Groq is not configured wastes the
    // speaker's first sentence. Dec 6: BOTH transcribers are
    // checked (Groq Whisper + Gemini Flash) — the session only
    // fails "no-key" when NEITHER is configured. A failed check
    // (network) does NOT fail the session — the transcribe call
    // surfaces the real error instead.
    try {
      const [groqCfg, geminiCfg] = await Promise.all([
        configuredCheck(this.fetchFn, "/api/groq-transcribe"),
        configuredCheck(this.fetchFn, "/api/gemini-transcribe"),
      ]);
      if (groqCfg === false && geminiCfg === false) {
        this.fail("no-key", "no transcriber configured (groq + gemini)", "transcribe");
        return;
      }
    } catch {
      /* proceed — transcribe surfaces the real error */
    }
    if (this.ended || this.failed) return;
    this.setState("connecting");
    try {
      this.startCapture();
    } catch {
      this.fail("unsupported", "could not capture the remote stream", "transcribe");
      return;
    }
    // Test-only: expose the session so Playwright can drive the
    // engine directly. No production effect.
    const hook = (
      window as unknown as { __CALL_LIVE_TEST__?: unknown }
    ).__CALL_LIVE_TEST__;
    if (hook) {
      (window as unknown as { __CALL_GROQ_SESSION__?: CallGroqSession }).__CALL_GROQ_SESSION__ =
        this;
    }
    this.setState("listening");
  }

  /** Swap the input stream (ICE-flap stream replacement) — the
   * capture restarts on the new stream; turns in flight finish
   * on the old audio. */
  retargetInput(newStream: MediaStream): boolean {
    if (this.ended || this.failed) return false;
    if (newStream === this.inputStream) return false;
    this.stopCapture();
    this.inputStream = newStream;
    try {
      this.startCapture();
    } catch {
      return false;
    }
    return true;
  }

  end(_reason: string): void {
    if (this.ended) return;
    this.ended = true;
    // A held fragment is a real sentence-in-progress: finalise
    // its heard side before tearing down, so the turn exists for
    // the next engine's rescue instead of vanishing with the
    // session (mode switch / failure mid-sentence).
    this.flushPendingAsHeardFinal();
    this.stopCapture();
    this.processChain = Promise.resolve();
    try {
      window.speechSynthesis?.cancel();
    } catch {
      /* ignore */
    }
    this.setState("ended");
  }

  /** Dec 6 V2 near-real-time: the page flips this session between
   * text leg (Live owns the voice — no double voice-over) and
   * full fallback (Live dead — this session speaks too). */
  setSpeakTranslation(speak: boolean): void {
    this.speakTranslation = speak;
  }

  /** True while the session is live — the page's text-ownership
   * check (Live's translated side is suppressed while this
   * session is listening). */
  isListening(): boolean {
    return this.state === "listening";
  }

  debug(): Record<string, unknown> {
    return {
      state: this.state,
      sourceLang: this.sourceLang,
      targetLang: this.targetLang,
      speakTranslation: this.speakTranslation,
      turnAgeMs: this.turnStartedAt ? Date.now() - this.turnStartedAt : 0,
      silentMs: this.silentMs,
      processedTurns: this.processedTurns,
      consecutiveTurnFailures: this.consecutiveTurnFailures,
      lastTranscribeLeg: this.lastTranscribeLeg,
      lastTranslateLeg: this.lastTranslateLeg,
      geminiCoolingDown: Date.now() < this.geminiCoolUntilMs,
      pendingFragment: this.pendingFragment ? this.pendingFragment.text : null,
      bcp47: LANG_BCP47[this.sourceLang],
    };
  }

  // -- capture ----------------------------------------------------

  private startCapture(): void {
    const stream = this.inputStream;
    // Silence detector: an AnalyserNode on the remote stream
    // (never connected to the destination — no feedback).
    const analyser = this.audioCtx.createAnalyser();
    analyser.fftSize = 512;
    const source = this.audioCtx.createMediaStreamSource(stream);
    source.connect(analyser);
    this.analyser = analyser;
    this.analyserSource = source;
    this.analyserData = new Uint8Array(analyser.fftSize);

    // Mime-type fallbacks (AGENTS.md): iOS Safari records
    // audio/mp4, desktop Chrome audio/webm;opus. The first
    // supported type wins; "" lets the browser choose.
    let mimeType = "";
    for (const candidate of GROQ_MIME_TYPES) {
      if (candidate === "" || MediaRecorder.isTypeSupported(candidate)) {
        mimeType = candidate;
        break;
      }
    }
    const recorder = mimeType
      ? new MediaRecorder(stream, { mimeType })
      : new MediaRecorder(stream);
    this.recorderMime = recorder.mimeType || mimeType || "audio/webm";
    this.turnBlobs = [];
    this.turnStartedAt = Date.now();
    this.silentMs = 0;
    recorder.ondataavailable = (e: BlobEvent) => {
      if (e.data && e.data.size > 0) this.turnBlobs.push(e.data);
    };
    recorder.onerror = () => {
      // A recorder error mid-call is a turn-level failure, not a
      // session failure — the next turn restarts capture.
      this.callbacks.onDiagEvent?.("quiet-note", "groq recorder error");
    };
    recorder.start(250);
    this.recorder = recorder;

    const overrides = groqTestOverrides();
    const silenceMs = overrides.silenceMs ?? GROQ_SILENCE_MS;
    const minTurnMs = overrides.minTurnMs ?? GROQ_MIN_TURN_MS;
    const maxTurnMs = overrides.maxTurnMs ?? GROQ_MAX_TURN_MS;
    this.tickTimer = setInterval(() => {
      if (this.ended || this.failed) return;
      const silent = this.isSilentNow();
      this.silentMs = silent ? this.silentMs + 100 : 0;
      const turnAgeMs = Date.now() - this.turnStartedAt;
      if (turnAgeMs < minTurnMs) return;
      if ((this.silentMs >= silenceMs && this.turnBlobs.length > 0) || turnAgeMs >= maxTurnMs) {
        this.flushTurn(turnAgeMs >= maxTurnMs);
      }
    }, 100);
  }

  private stopCapture(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.recorder && this.recorder.state !== "inactive") {
      try {
        this.recorder.stop();
      } catch {
        /* already stopped */
      }
    }
    this.recorder = null;
    this.turnBlobs = [];
    try {
      this.analyserSource?.disconnect();
    } catch {
      /* already disconnected */
    }
    this.analyserSource = null;
    this.analyser = null;
    this.analyserData = null;
  }

  /** RMS of the remote stream right now, below the silence
   * threshold. */
  private isSilentNow(): boolean {
    if (!this.analyser || !this.analyserData) return true;
    this.analyser.getByteTimeDomainData(this.analyserData as Uint8Array<ArrayBuffer>);
    let sum = 0;
    for (let i = 0; i < this.analyserData.length; i++) {
      const v = (this.analyserData[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / this.analyserData.length) < GROQ_SILENCE_RMS;
  }

  private flushTurn(forced = false): void {
    const blobs = this.turnBlobs;
    this.turnBlobs = [];
    this.turnStartedAt = Date.now();
    this.silentMs = 0;
    if (blobs.length === 0) return;
    this.lastFlushAt = Date.now();
    const flushAt = this.lastFlushAt;
    const audio = new Blob(blobs, { type: this.recorderMime || "audio/webm" });
    // A turn that is only a few hundred ms of audio is noise —
    // the min-turn gate already filtered it at flush time, but a
    // max-turn flush of a silent stretch still reaches here; the
    // transcribe step drops no-speech results, so nothing is shown.
    this.processChain = this.processChain
      .then(() => this.processTurn(audio, forced, flushAt))
      .catch(() => {
        /* a single turn's failure is handled inside processTurn */
      });
  }

  // -- pipeline ---------------------------------------------------

  private async processTurn(audio: Blob, forced = false, flushAt = Date.now()): Promise<void> {
    if (this.ended || this.failed) return;
    const heard = await this.transcribe(audio);
    if (heard === null) return; // session already failed inside transcribe
    // Dec 6 UAT (room 6yec32): Whisper returns " ." and Gemini
    // "00" for silence/tone/noise — the old `!heard.trim()`
    // guard let both through, so the transcript filled with
    // "English: ." turns that then ran the translate chain and
    // counted as missed. A turn with no letters is NO SPEECH:
    // never recorded, never translated, never counted.
    if (!hasSpeechText(heard)) return;
    if (this.ended || this.failed) return;
    // Dec 6 V2 near-real-time — sentence-boundary finalization:
    // a flushed fragment whose sentence is not complete is HELD,
    // not translated (see lib/sentence-buffer.ts). The held text
    // shows as interim so the caption keeps moving; the next
    // flush merges into it and re-checks, and the grace timer
    // below finalises it alone if no continuation arrives. A
    // forced (max-cap) flush is complete by definition — the
    // turn was cut at the cap, there is no more sentence to wait
    // for — and a fragment held past SENTENCE_HOLD_MAX_MS total
    // translates as-is.
    let text = heard;
    let textFlushAt = flushAt;
    if (this.pendingFragment) {
      const held = this.pendingFragment;
      this.clearPendingTimer();
      this.pendingFragment = null;
      text = mergeSentenceParts(held.text, heard);
      textFlushAt = held.flushAt;
      if (!forced && !isSentenceComplete(text) && Date.now() - held.heldSince < SENTENCE_HOLD_MAX_MS) {
        this.holdFragment(text, textFlushAt, held.heldSince);
        return;
      }
    } else if (!forced && !isSentenceComplete(heard)) {
      this.holdFragment(heard, flushAt, Date.now());
      return;
    }
    await this.deliverTurn(text, textFlushAt);
  }

  /** Hold an incomplete fragment for its continuation: show it
   * as interim, arm the grace timer, and finalise it alone when
   * the timer fires (chained onto the turn queue, so order is
   * preserved even if a later turn is already queued). */
  private holdFragment(text: string, flushAt: number, heldSince: number): void {
    this.callbacks.onHeardText(text, false);
    const overrides = groqTestOverrides();
    const holdMs = overrides.sentenceHoldMs ?? SENTENCE_HOLD_MS;
    const timer = setTimeout(() => {
      this.processChain = this.processChain
        .then(() => this.finalisePendingFragment())
        .catch(() => {
          /* a single turn's failure is handled inside finalise */
        });
    }, holdMs);
    this.pendingFragment = { text, flushAt, heldSince, timer };
  }

  /** The grace timer fired with no continuation: translate the
   * held fragment as-is. A newer flush may already have merged
   * it (pendingFragment null) — then this is a no-op. */
  private async finalisePendingFragment(): Promise<void> {
    if (this.ended || this.failed) return;
    const held = this.pendingFragment;
    if (!held) return;
    this.pendingFragment = null;
    await this.deliverTurn(held.text, held.flushAt);
  }

  /** Finalise a held fragment's heard side without translating
   * (session ending / failing): the turn exists for the next
   * engine's rescue instead of vanishing with the session. */
  private flushPendingAsHeardFinal(): void {
    const held = this.pendingFragment;
    if (!held) return;
    this.clearPendingTimer();
    this.pendingFragment = null;
    try {
      this.callbacks.onHeardText(held.text, true);
    } catch {
      /* ignore */
    }
  }

  private clearPendingTimer(): void {
    if (this.pendingFragment?.timer) {
      clearTimeout(this.pendingFragment.timer);
      this.pendingFragment.timer = null;
    }
  }

  /** Translate one complete sentence and deliver it: heard-final,
   * translated-final, context, optional voice-over, and the
   * end-to-end latency (pause -> translated-final) for the diag. */
  private async deliverTurn(heard: string, flushAt: number): Promise<void> {
    if (this.ended || this.failed) return;
    this.callbacks.onHeardText(heard, true);
    const translated = await this.translate(heard);
    if (translated === null) return;
    if (!translated.trim()) return;
    if (this.ended || this.failed) return;
    this.processedTurns++;
    this.callbacks.onTranslatedText(translated, true);
    this.callbacks.onTurnLatency?.(Date.now() - flushAt);
    this.recentContext.push(`${heard.trim().slice(0, 150)} => ${translated.trim().slice(0, 150)}`);
    while (this.recentContext.length > 2) this.recentContext.shift();
    if (this.speakTranslation) {
      await this.voiceOver(translated);
      if (!this.ended && !this.failed) this.callbacks.onTurnPlayed?.(translated);
    }
    this.consecutiveTurnFailures = 0;
  }

  private async transcribe(audio: Blob): Promise<string | null> {
    // Leg 1: Groq Whisper. Leg 2 (Dec 6): Gemini Flash on the
    // same turn audio — a separate provider, so a Groq outage
    // (the Dec 6 502s) no longer kills the turn. A fresh
    // FormData per leg: the first fetch consumes its body.
    // Both legs failing counts as ONE consecutive failure for
    // the turn (not two) — the budget is per turn, not per leg.
    // Dec 6 UAT discipline: each leg gets a hard timeout (a hung
    // fetch used to block the turn chain behind it); a pause
    // before the Gemini leg spaces its calls out (5 RPM); and a
    // Gemini 429 cools the leg down for a minute instead of
    // re-429ing on every turn.
    const overrides = groqTestOverrides();
    const timeoutMs = overrides.transcribeTimeoutMs ?? GROQ_TRANSCRIBE_TIMEOUT_MS;
    // Dec 6 fix 5: the Gemini leg gets its own 15 s timeout —
    // the test override still applies to both legs.
    const geminiTimeoutMs = overrides.transcribeTimeoutMs ?? GEMINI_TRANSCRIBE_TIMEOUT_MS;
    const backoffMs = overrides.geminiBackoffMs ?? GEMINI_TRANSCRIBE_BACKOFF_MS;
    let groqStatus: number | "network" | "timeout" | null = null;
    try {
      const form = new FormData();
      form.append("file", audio, "turn.webm");
      // "auto" (Dec 3): never pin the peer's DECLARED language —
      // the peer may speak a different language than declared, and
      // Whisper's `language` is a lock, not a hint: a pinned wrong
      // language transcribes garbage and the turn comes back empty.
      // Whisper detects the spoken language itself.
      form.append("language", "auto");
      const res = await fetchWithTimeout(this.fetchFn, "/api/groq-transcribe", { method: "POST", body: form }, timeoutMs);
      if (res === null) {
        groqStatus = "timeout";
      } else if (res.ok) {
        const data = (await res.json()) as { text?: string };
        this.lastTranscribeLeg = "groq";
        this.callbacks.onLegUsed?.("transcribe", "groq");
        return typeof data.text === "string" ? data.text : "";
      } else {
        groqStatus = res.status;
      }
    } catch {
      groqStatus = "network";
    }
    if (this.ended || this.failed) return null;
    // Backoff before the Gemini leg — and skip it entirely while
    // it is cooling down from a 429 (the turn still fails over
    // to Web Speech through the normal chain).
    await sleep(backoffMs);
    if (this.ended || this.failed) return null;
    if (Date.now() < this.geminiCoolUntilMs) {
      this.callbacks.onDiagEvent?.("quiet-note", "gemini transcribe cooling down after 429");
      return this.handleTranscribeBothFailed(groqStatus, "cooling-down");
    }
    let geminiStatus: number | "network" | "timeout" | "cooling-down" | null = null;
    try {
      const form2 = new FormData();
      form2.append("file", audio, "turn.webm");
      form2.append("language", "auto");
      const res = await fetchWithTimeout(this.fetchFn, "/api/gemini-transcribe", { method: "POST", body: form2 }, geminiTimeoutMs);
      if (res === null) {
        geminiStatus = "timeout";
      } else if (res.ok) {
        const data = (await res.json()) as { text?: string };
        this.lastTranscribeLeg = "gemini";
        this.callbacks.onLegUsed?.("transcribe", "gemini");
        return typeof data.text === "string" ? data.text : "";
      } else {
        geminiStatus = res.status;
        if (res.status === 429) this.geminiCoolUntilMs = Date.now() + GEMINI_COOLDOWN_MS;
      }
    } catch {
      geminiStatus = "network";
    }
    return this.handleTranscribeBothFailed(groqStatus, geminiStatus);
  }

  /** Both transcribers failed on one turn: name BOTH legs in the
   * diag (tonight's outage logged a bare "HTTP 502" that hid
   * which provider failed). No-key only when both are
   * unconfigured; rate-limited when any leg was throttled;
   * anything else counts once toward the 3-failure budget. */
  private handleTranscribeBothFailed(
    groq: number | "network" | "timeout" | null,
    gemini: number | "network" | "timeout" | "cooling-down" | null,
  ): null {
    const label = (s: number | "network" | "timeout" | "cooling-down" | null): string =>
      s === "network"
        ? "network error"
        : s === "timeout"
          ? "timeout"
          : s === "cooling-down"
            ? "cooling down after 429"
            : `HTTP ${s}`;
    const detail = `groq transcribe ${label(groq)}; gemini transcribe ${label(gemini)}`;
    if (groq === 503 && gemini === 503) {
      this.fail("no-key", detail, "transcribe");
      return null;
    }
    if (groq === 429 || gemini === 429) {
      this.fail("rate-limited", detail, "transcribe");
      return null;
    }
    this.consecutiveTurnFailures++;
    this.callbacks.onDiagEvent?.("quiet-note", detail);
    if (this.consecutiveTurnFailures >= GROQ_MAX_CONSECUTIVE_TURN_FAILURES) {
      this.fail("unavailable", `transcribe failed ${this.consecutiveTurnFailures}x (groq + gemini)`, "transcribe");
    }
    return null;
  }

  private async translate(text: string): Promise<string | null> {
    try {
      const res = await this.fetchFn("/api/groq-translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // "auto" (Dec 3): the transcript may be in any language
        // (or mixed) — the route detects it instead of trusting
        // the peer's declared language. Context is the last two
        // turns, so a fragment resolves against the conversation.
        body: JSON.stringify({ text, from: "auto", to: this.targetLang, context: this.recentContext }),
      });
      if (!res.ok) {
        return this.handleTurnHttpError(res.status, "translate");
      }
      const data = (await res.json()) as { translated?: string; via?: string };
      // Dec 6: the route reports which leg served the turn
      // ("groq" | "ernie" | "gemini") — the page shows a
      // fallback leg plainly instead of silently switching.
      if (data.via === "groq" || data.via === "ernie" || data.via === "gemini") {
        this.lastTranslateLeg = data.via;
        this.callbacks.onLegUsed?.("translate", data.via);
      }
      return typeof data.translated === "string" ? data.translated : "";
    } catch {
      return this.handleTurnError("translate");
    }
  }

  /** A turn-level HTTP failure on the translate chain: no-key /
   * rate-limited fail the session at once (the page advances
   * the chain); anything else counts toward the
   * consecutive-failure budget and only fails the session after
   * 3 in a row. Returns null (the turn is dropped either way).
   * The route's 502 now means the WHOLE chain failed
   * (Groq + ERNIE + Gemini), not just Groq — the diag says so. */
  private handleTurnHttpError(status: number, step: string): null {
    const kind = mapGroqHttpToFailure(status);
    if (kind === "no-key" || kind === "rate-limited") {
      this.fail(kind, `translate chain HTTP ${status}`, "translate");
      return null;
    }
    this.consecutiveTurnFailures++;
    this.callbacks.onDiagEvent?.("quiet-note", `translate chain HTTP ${status}`);
    if (this.consecutiveTurnFailures >= GROQ_MAX_CONSECUTIVE_TURN_FAILURES) {
      this.fail("unavailable", `translate chain failed ${this.consecutiveTurnFailures}x`, "translate");
    }
    return null;
  }

  private handleTurnError(step: string): null {
    this.consecutiveTurnFailures++;
    this.callbacks.onDiagEvent?.("quiet-note", `groq ${step} network error`);
    if (this.consecutiveTurnFailures >= GROQ_MAX_CONSECUTIVE_TURN_FAILURES) {
      this.fail("unavailable", `groq ${step} network failed ${this.consecutiveTurnFailures}x`, "translate");
    }
    return null;
  }

  // -- voice-over ---------------------------------------------------

  private async voiceOver(text: string): Promise<void> {
    // Dec 4: the page mutes the mic while a voice-over plays —
    // the signal brackets the actual audio. Orpheus awaits its
    // buffer end. The speechSynthesis path stays non-blocking
    // (the next turn's text must not wait behind the utterance):
    // its promise resolves when the utterance actually ends, and
    // that is what fires the end signal.
    this.callbacks.onVoiceOverPlaying?.(true);
    try {
      if (this.targetLang === "en") {
        await this.voiceOverOrpheus(text);
      } else {
        // Groq's TTS is English/Arabic only — Telugu, Hindi and
        // Gujarati voice-over uses the phone's own voices.
        speakWithSpeechSynthesis(text, this.targetLang).then(
          () => this.callbacks.onVoiceOverPlaying?.(false),
          () => this.callbacks.onVoiceOverPlaying?.(false),
        );
      }
    } finally {
      if (this.targetLang === "en") this.callbacks.onVoiceOverPlaying?.(false);
    }
  }

  /** Orpheus TTS (English only): chunk the translation into
   * <=180-char pieces, synthesise each, and play them in order
   * through the call's AudioContext — held for a pause in the
   * peer's speech (max 8 s), so the voice-over never talks over
   * them. */
  private async voiceOverOrpheus(text: string): Promise<void> {
    const chunks = chunkForTts(text, GROQ_TTS_CHUNK_CHARS);
    for (const chunk of chunks) {
      if (this.ended || this.failed) return;
      let wav: ArrayBuffer | null = null;
      try {
        const res = await this.fetchFn("/api/groq-tts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: chunk, lang: "en" }),
        });
        if (!res.ok) {
          if (mapGroqHttpToFailure(res.status) === "no-key") {
            // TTS is voice-over, not translation — but the
            // session cannot speak translations without it, so
            // the step reported is "translate".
            this.fail("no-key", `groq tts HTTP ${res.status}`, "translate");
            return;
          }
          // A single TTS failure must not kill the translation —
          // the text is already on screen; skip the voice.
          this.callbacks.onDiagEvent?.("quiet-note", `groq tts HTTP ${res.status}`);
          continue;
        }
        wav = await res.arrayBuffer();
      } catch {
        this.callbacks.onDiagEvent?.("quiet-note", "groq tts network error");
        continue;
      }
      if (!wav || wav.byteLength === 0) continue;
      try {
        const buffer = await this.audioCtx.decodeAudioData(wav.slice(0));
        await this.playGated(buffer);
      } catch {
        /* un-decodable chunk — skip it, keep the next one */
      }
    }
  }

  /** Hold the buffer until the peer pauses (>=300 ms of silence)
   * or the hold cap expires, then play it through the call's
   * AudioContext. */
  private async playGated(buffer: AudioBuffer): Promise<void> {
    const overrides = groqTestOverrides();
    const maxHoldMs = overrides.ttsMaxHoldMs ?? GROQ_TTS_MAX_HOLD_MS;
    const started = Date.now();
    while (!this.ended && !this.failed && Date.now() - started < maxHoldMs) {
      if (this.isSilentNow()) {
        // One quiet tick is not a pause — wait for a sustained
        // 300 ms of silence before speaking over them.
        await sleep(300);
        if (this.isSilentNow()) break;
      } else {
        await sleep(100);
      }
    }
    if (this.ended || this.failed) return;
    if (this.audioCtx.state === "suspended") {
      try {
        await this.audioCtx.resume();
      } catch {
        /* play on next gesture */
      }
    }
    const src = this.audioCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.audioCtx.destination);
    src.start();
    await new Promise<void>((resolve) => {
      src.onended = () => resolve();
      // A buffer that never fires onended (detached context)
      // must not stall the turn chain.
      setTimeout(resolve, Math.ceil(buffer.duration * 1000) + 500);
    });
  }

  // -- state ------------------------------------------------------

  private setState(state: GroqState): void {
    if (this.state === state) return;
    this.state = state;
    try {
      this.callbacks.onStateChange(state);
    } catch {
      /* ignore */
    }
  }

  private fail(kind: GroqFailureKind, detail: string, step?: GroqFailedStep): void {
    if (this.failed || this.ended) return;
    this.failed = true;
    // A held fragment is a real sentence-in-progress: finalise
    // its heard side before tearing down (see end()).
    this.flushPendingAsHeardFinal();
    this.stopCapture();
    this.setState("failed");
    this.callbacks.onDiagEvent?.("groq-failed", detail);
    this.callbacks.onFailure(kind, step);
  }
}

/**
 * One fetch with a hard timeout: the request is aborted at the
 * deadline AND the race resolves even when the fetch ignores the
 * signal (a stubbed fetch in tests never settles) — so a hung
 * transcribe leg can never stall the turn past the timeout.
 * Returns null on timeout.
 */
async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([fetchFn(url, { ...init, signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One route's configured flag: true (key set), false (route
 * says no key), or null (the check itself failed / non-ok —
 * unknown, not a verdict). Only an explicit false counts
 * against the session. */
async function configuredCheck(
  fetchFn: typeof fetch,
  url: string,
): Promise<boolean | null> {
  try {
    const res = await fetchFn(url, { method: "GET" });
    if (!res.ok) return null;
    const data = (await res.json()) as { configured?: boolean };
    return data.configured === false ? false : true;
  } catch {
    return null;
  }
}

/** Split text into <=maxChars pieces on sentence boundaries (a
 * piece never splits mid-word unless a single word exceeds the
 * cap). */
export function chunkForTts(text: string, maxChars: number): string[] {
  const sentences = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [text];
  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    const piece = sentence.trim();
    if (!piece) continue;
    if ((current + " " + piece).trim().length <= maxChars) {
      current = (current + " " + piece).trim();
      continue;
    }
    if (current) chunks.push(current);
    if (piece.length <= maxChars) {
      current = piece;
      continue;
    }
    // One very long sentence: hard-split on word boundaries.
    const words = piece.split(/\s+/);
    current = "";
    for (const word of words) {
      if ((current + " " + word).trim().length <= maxChars) {
        current = (current + " " + word).trim();
      } else {
        if (current) chunks.push(current);
        current = word;
      }
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [text];
}
