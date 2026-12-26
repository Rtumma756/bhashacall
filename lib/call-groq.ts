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

import { LANG_BCP47, hasSpeechText, isFillerOnly, sttResultUsable, type Lang } from "./peer";
import type { DiagEngineEventKind } from "./call-diag";
import { speakWithSpeechSynthesis } from "./call-webspeech";
import { tagStableSegment, hasRomanTeGuMarkers, type LidContextSegment } from "./v5-lid";
import { AdaptiveSpeechGate, isBleedSegment } from "./v4-routing";
import { engineTurnId, newEngineSessionEpoch, type EngineTurnMeta } from "./transcript-turns";
import { buildSttFormData, captureWorkletSource, Pcm16kResampler, TurnPcmBuffer, blobToWav16kBounded } from "./stt-capture";
import { coolLeg, coolLegOnPlain502, isDeterministicShapeRefusal, isLegCooled, DETERMINISTIC_LEG_COOLDOWN_MS } from "./leg-cooldown";
import {
  sharedFinalTranslateScheduler,
  final429DelayMs,
  parseRetryAfterMs,
  turnClosureAction,
  FINAL_429_RETRY_DELAYS_MS,
} from "./v5-latency";
import { validateHeardText, validateTranslatedText } from "./validation-gateway";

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
  /** Dec 9: the 3rd argument carries the engine turn id (+ LID
   * language / rms / same-language flag) so the page attaches
   * the patch BY ID instead of FIFO. */
  onHeardText(text: string, isFinal: boolean, meta?: EngineTurnMeta): void;
  onTranslatedText(text: string, isFinal: boolean, meta?: EngineTurnMeta): void;
  onFailure(kind: GroqFailureKind, step?: GroqFailedStep): void;
  onStateChange(state: GroqState): void;
  onInterrupted?(): void;
  onTurnPlayed?(text: string): void;
  /** QA Dec 13 D1: played text for echo registration at
   * voice-over start / chunk audible start — onTurnPlayed
   * fires only after the utterance ends. Idempotent. */
  onVoiceOverText?(text: string): void;
  /** Dec 26 fix round 2: speak-gate claim at the voice-over
   * boundary (see call-v4). False = another path already
   * claimed this utterance's voice; do not speak. */
  onVoiceClaim?(text: string, turnId?: string): boolean;
  /** TTS produced no audio: release the gate claim. */
  onVoiceClaimRelease?(text: string, turnId?: string): void;
  /** QA Dec 13 D4: audible playback sounding, narrower than
   * onVoiceOverPlaying (generation + gate + drain). */
  onAudiblePlayback?(playing: boolean): void;
  /** A voice-over started / finished playing on this phone
   * (Dec 4): the page mutes the local mic while it plays, so the
   * app's own TTS is never picked up and translated again. */
  onVoiceOverPlaying?(playing: boolean): void;
  onDiagEvent?(kind: DiagEngineEventKind, detail: string): void;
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

/** Trailing silence that closes a turn (same VAD as Live).
 * Dec 11 latency-first: 500 -> 350 ms, matching V4 (see
 * lib/call-v4.ts V4_SILENCE_MS for the splitting-risk note).
 * This engine is chunked-only — no partials, so no speculative
 * translation here; the earlier flush is its latency win. */
export const GROQ_SILENCE_MS = 400; // Dec 20 both-sides slow: 500->400
/** Minimum audio in a turn — shorter blips are noise, not speech.
 * Dec 11: 1000 -> 600 ms, matching V4. */
export const GROQ_MIN_TURN_MS = 600;
/** A turn is forced out at 15 s even if the speaker never pauses
 * (was 10 s — a long sentence was cut mid-thought, and the
 * fragment then translated without its ending; the silence close
 * is the normal path, the cap is only the exception). */
export const GROQ_MAX_TURN_MS = 15000;
/** RMS below this is silence (same threshold as the page's remote
 * meter). */
export const GROQ_SILENCE_RMS = 0.004; // Dec 13 holding: matched to iOS capture scale (was 0.02)
/** Voice-over pause gate: hold the spoken turn while the peer is
 * talking, up to this long, then play anyway. */
export const GROQ_TTS_MAX_HOLD_MS = 1500; // Dec 11: 8000 -> 1500, matching V4
/** Orpheus refuses input over 200 characters — chunk with margin. */
export const GROQ_TTS_CHUNK_CHARS = 180;
/** Consecutive un-mappable turn failures before the session gives
 * up (a single 500 / network blip must not kill the fallback). */
export const GROQ_MAX_CONSECUTIVE_TURN_FAILURES = 3;
/** A transcribe leg that hasn't answered in this long is
 * abandoned and the turn falls through (Dec 6 UAT: transcribe
 * had NO timeout — a hung Whisper/Gemini fetch blocked the turn
 * chain behind it. Measured live latencies for a 1 s turn are
 * ~0.9 s (Groq) / ~1.9 s (Gemini). Dec 12 STT fix: 8 s -> 5 s
 * (re-measured warm on the Preview Dec 12: Groq 1.0-1.3 s,
 * Gemini 1.2-2.2 s) — a hung leg now falls through 3 s sooner
 * on this serial chain, still >2x the slowest healthy leg. */
export const GROQ_TRANSCRIBE_TIMEOUT_MS = 4000;
/** Pause after a Groq transcribe failure before trying Gemini
 * (Dec 6 UAT: turns flushed ~1/s during the outage and every
 * retry hit Gemini at once — 5 RPM — so Gemini 429'd and all
 * legs died together). The pause spaces the Gemini calls out. */
export const GEMINI_TRANSCRIBE_BACKOFF_MS = 250;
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
  /** Dec 9: MUTABLE — a session built in Text-only mode must
   * speak after a switch to Hear translation (the D1 voice
   * policy applicator calls setSpeakTranslation; construction
   * -only left Groq mute forever after a mode switch). */
  private speakTranslation: boolean;
  /** Dec 9: uninterruptible playback (translated/moderated) —
   * the Orpheus hold gate is skipped when true, mirroring V4. */
  private uninterruptiblePlayback = false;
  private readonly callbacks: GroqSessionCallbacks;
  private readonly fetchFn: typeof fetch;

  private state: GroqState = "connecting";
  private ended = false;
  private failed = false;
  /** Dec 10 (Item 2): a non-English speechSynthesis voice-over
   * is in flight — its end signal fires from the synth
   * promise's .then, which can take up to 60 s after the
   * session ends (iOS often never fires onend after cancel).
   * end() clears the flag and fires onVoiceOverPlaying(false)
   * at once, so the page's mic-mute bracket cannot outlive
   * the session (the "voice is not enabled" window after
   * switching back to Original voice). */
  private voiceOverActive = false;

  private recorder: MediaRecorder | null = null;
  private recorderMime = "";
  private analyser: AnalyserNode | null = null;
  private analyserSource: MediaStreamAudioSourceNode | null = null;
  private analyserData: Float32Array | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  /** Blobs of the turn currently accumulating. */
  private turnBlobs: Blob[] = [];
  private turnStartedAt = 0;
  /** ms of trailing silence in the current turn. */
  private silentMs = 0;
  /** Peak RMS seen in the current turn window (Dec 12: the
   * flush-time currentRms() reads the trailing SILENCE that
   * closed the turn, so the bleed guard judged every turn as
   * near-silent; the peak is the turn's real energy). */
  private turnRmsPeak = 0;
  /** Turns are processed strictly in order, one at a time. */
  private processChain: Promise<void> = Promise.resolve();
  private processedTurns = 0;
  private consecutiveTurnFailures = 0;
  /** Dec 6: which provider served the last turn's steps — the
   * page's fallback notice reads these (via onLegUsed), and
   * debug() exposes them to the suite. */
  private lastTranscribeLeg: "groq" | "gemini" | null = null;
  private lastTranslateLeg: "groq" | "ernie" | "gemini" | null = null;
  /** Dec 6 UAT: Gemini 429s at 5 RPM — after one, the leg is
   * skipped until this time (ms epoch) instead of re-429ing on
   * every turn. */
  private geminiCoolUntilMs = 0;
  /** Dec 13 parity: PCM turn buffer + adaptive gate — turn
   * audio is PCM-sliced WAV, never headerless recorder slices
   * (the deterministic 400 on every leg after turn 1). */
  private turnPcm = new TurnPcmBuffer();
  private speechGate = new AdaptiveSpeechGate();
  private turnHadSpeech = false;
  private captureNode: AudioWorkletNode | ScriptProcessorNode | null = null;
  private captureSource: MediaStreamAudioSourceNode | null = null;
  /** Last completed turns ("heard => translated") — sent with
   * each translate call so a fragment translates with the
   * sentence and conversation behind it, not in isolation
   * (Dec 3: "take the context and sentence along with the
   * meaning"). Kept to 2 turns, truncated, so the prompt stays
   * small. */
  private recentContext: string[] = [];
  /** Dec 11 (E): both-sides context pushed by the page; preferred
   * over own-direction recentContext when set. */
  private conversationContext: string[] | null = null;
  /** Dec 9: engine turn ids carried through the callbacks so
   * the page attaches by id, never FIFO. Dec 11 hold fix round
   * 2 (D1): ids are `groq-<epoch>-N`, namespaced per session
   * instance — a failover restart's seq-1 turn must never
   * collide with the previous session's finals in the
   * persisting transcript. */
  private turnSeq = 0;
  private readonly turnEpoch = newEngineSessionEpoch();
  private patchSeqCounter = 0;
  /** Dec 9: rolling LID context (last 10 committed segments). */
  private lidPriorSegments: LidContextSegment[] = [];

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
    this.stopCapture();
    this.processChain = Promise.resolve();
    // Dec 10 (Item 2): an in-flight speechSynthesis voice-over
    // must not hold the page's mic mute after the session ends
    // — its promise may not settle for up to 60 s (see the
    // flag's comment). Fire the end signal here, at once.
    if (this.voiceOverActive) {
      this.voiceOverActive = false;
      this.callbacks.onVoiceOverPlaying?.(false);
    }
    try {
      window.speechSynthesis?.cancel();
    } catch {
      /* ignore */
    }
    this.setState("ended");
  }

  debug(): Record<string, unknown> {
    return {
      state: this.state,
      sourceLang: this.sourceLang,
      targetLang: this.targetLang,
      speakTranslation: this.speakTranslation,
      uninterruptiblePlayback: this.uninterruptiblePlayback,
      turnAgeMs: this.turnStartedAt ? Date.now() - this.turnStartedAt : 0,
      silentMs: this.silentMs,
      processedTurns: this.processedTurns,
      consecutiveTurnFailures: this.consecutiveTurnFailures,
      lastTranscribeLeg: this.lastTranscribeLeg,
      lastTranslateLeg: this.lastTranslateLeg,
      geminiCoolingDown: Date.now() < this.geminiCoolUntilMs,
      bcp47: LANG_BCP47[this.sourceLang],
    };
  }

  /** Dec 9: D1 voice-policy applicator — a mode switch after
   * construction flips the live session in place (Groq built
   * in Text-only mode speaks in Hear translation; built in a
   * spoken mode it goes quiet in Text only). */
  setSpeakTranslation(v: boolean): void {
    this.speakTranslation = v;
  }

  /** Dec 11 (E): page-pushed both-sides conversation context. */
  setConversationContext(lines: string[]): void {
    this.conversationContext = lines.length > 0 ? [...lines] : null;
  }

  private effectiveContext(): string[] {
    return this.conversationContext ?? this.recentContext;
  }

  /** Dec 9: uninterruptible playback (translated/moderated) —
   * skips the Orpheus hold gate so the turn speaks at once. */
  setUninterruptiblePlayback(v: boolean): void {
    this.uninterruptiblePlayback = v;
  }

  // -- capture ----------------------------------------------------

  private startCapture(): void {
    const stream = this.inputStream;
    // Silence detector: an AnalyserNode on the remote stream.
    // Dec 23: zero-gain sink to the destination, as in call-v4 —
    // a graph that never reaches it reads flat zero on Safari.
    const analyser = this.audioCtx.createAnalyser();
    analyser.fftSize = 512;
    const source = this.audioCtx.createMediaStreamSource(stream);
    source.connect(analyser);
    const analyserSink = this.audioCtx.createGain();
    analyserSink.gain.value = 0;
    analyser.connect(analyserSink);
    analyserSink.connect(this.audioCtx.destination);
    this.analyser = analyser;
    this.analyserSource = source;
    this.analyserData = new Float32Array(analyser.fftSize);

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
    // PCM capture for turn WAV slicing (same worklet as V4).
    void this.attachPcmCapture(stream);

    const overrides = groqTestOverrides();
    const silenceMs = overrides.silenceMs ?? GROQ_SILENCE_MS;
    const minTurnMs = overrides.minTurnMs ?? GROQ_MIN_TURN_MS;
    const maxTurnMs = overrides.maxTurnMs ?? GROQ_MAX_TURN_MS;
    this.tickTimer = setInterval(() => {
      if (this.ended || this.failed) return;
      const rmsNow = this.currentRms();
      if (rmsNow > this.turnRmsPeak) this.turnRmsPeak = rmsNow;
      this.speechGate.observe(rmsNow);
      const speech = this.speechGate.isSpeech(rmsNow);
      if (speech) this.turnHadSpeech = true;
      this.silentMs = speech ? 0 : this.silentMs + 100;
      const turnAgeMs = Date.now() - this.turnStartedAt;
      if (turnAgeMs < minTurnMs) return;
      // Astra Dec 20 bounded closure: 6 s checkpoint finalizes
      // an incomplete turn even without VAD silence (chunked
      // engine has no interim text for no-progress).
      const closure = turnClosureAction({
        turnAgeMs, silentMs: this.silentMs, silenceMs, maxTurnMs,
        hasSpeechOrText: this.turnHadSpeech,
        hasInterimText: false,
        msSinceProgress: turnAgeMs,
      });
      if (closure !== "none" && closure !== "roll-silent") {
        this.flushTurn();
      } else if (closure === "roll-silent") {
        // Silent window is not a turn — roll it, burn no leg
        // calls on silence (214 no-speech segments in 3 min).
        this.turnBlobs = [];
        this.turnRmsPeak = 0;
        this.turnStartedAt = Date.now();
        this.silentMs = 0;
        this.turnHadSpeech = false;
      }
    }, 100);
  }

  private async attachPcmCapture(stream: MediaStream): Promise<void> {
    try {
      const source = this.audioCtx.createMediaStreamSource(stream);
      this.captureSource = source;
      try {
        await this.audioCtx.audioWorklet.addModule(
          URL.createObjectURL(
            new Blob([captureWorkletSource("groq-capture")], { type: "application/javascript" }),
          ),
        );
        const node = new AudioWorkletNode(this.audioCtx, "groq-capture");
        node.port.onmessage = (e: MessageEvent) => {
          if (this.ended || this.failed) return;
          this.turnPcm.push(new Int16Array(e.data as ArrayBuffer));
        };
        source.connect(node);
        const sink = this.audioCtx.createGain();
        sink.gain.value = 0;
        node.connect(sink);
        sink.connect(this.audioCtx.destination);
        this.captureNode = node;
      } catch {
        const node = this.audioCtx.createScriptProcessor(4096, 1, 1);
        const resampler = new Pcm16kResampler(this.audioCtx.sampleRate);
        node.onaudioprocess = (e: AudioProcessingEvent) => {
          if (this.ended || this.failed) return;
          const pcm = resampler.push(e.inputBuffer.getChannelData(0));
          if (pcm.length) this.turnPcm.push(pcm);
        };
        source.connect(node);
        const sink = this.audioCtx.createGain();
        sink.gain.value = 0;
        node.connect(sink);
        sink.connect(this.audioCtx.destination);
        this.captureNode = node;
      }
    } catch {
      /* PCM capture unavailable — recorder decode fallback */
    }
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
    try { this.captureSource?.disconnect(); } catch { /* already */ }
    this.captureSource = null;
    try { this.captureNode?.disconnect(); } catch { /* already */ }
    this.captureNode = null;
    try {
      this.analyserSource?.disconnect();
    } catch {
      /* already disconnected */
    }
    this.analyserSource = null;
    try { this.analyser?.disconnect(); } catch { /* already */ }
    this.analyser = null;
    this.analyserData = null;
  }

  /** RMS of the remote stream right now, below the silence
   * threshold. */
  private isSilentNow(): boolean {
    if (!this.analyser || !this.analyserData) return true;
    this.analyser.getFloatTimeDomainData(this.analyserData as Float32Array<ArrayBuffer>);
    let sum = 0;
    for (let i = 0; i < this.analyserData.length; i++) {
      const v = this.analyserData[i];
      sum += v * v;
    }
    return !this.speechGate.isSpeech(Math.sqrt(sum / this.analyserData.length));
  }

  private flushTurn(): void {
    const blobs = this.turnBlobs;
    this.turnBlobs = [];
    const windowStartedAt = this.turnStartedAt;
    this.turnStartedAt = Date.now();
    this.silentMs = 0;
    this.turnHadSpeech = false;
    const pcmWav = this.turnPcm.wavFrom(windowStartedAt);
    if (!pcmWav && blobs.length === 0) {
      this.turnRmsPeak = 0;
      return;
    }
    const audio = pcmWav ?? new Blob(blobs, { type: this.recorderMime || "audio/webm" });
    // Dec 9: every turn carries its engine id + RMS so the page
    // attaches by id and the bleed guard can judge the energy.
    const turnId = engineTurnId("groq", this.turnEpoch, ++this.turnSeq);
    const turnRms = this.turnRmsPeak;
    this.turnRmsPeak = 0;
    // A turn that is only a few hundred ms of audio is noise —
    // the min-turn gate already filtered it at flush time, but a
    // max-turn flush of a silent stretch still reaches here; the
    // transcribe step drops no-speech results, so nothing is shown.
    this.processChain = this.processChain
      .then(() => this.processTurn(audio, turnId, turnRms))
      .catch(() => {
        /* a single turn's failure is handled inside processTurn */
      });
  }

  /** RMS of the remote stream right now (0 when no analyser). */
  private currentRms(): number {
    if (!this.analyser || !this.analyserData) return 0;
    // Float data: byte quantisation (1/128) buried quiet speech.
    this.analyser.getFloatTimeDomainData(this.analyserData as Float32Array<ArrayBuffer>);
    let sum = 0;
    for (let i = 0; i < this.analyserData.length; i++) {
      const v = this.analyserData[i];
      sum += v * v;
    }
    return Math.sqrt(sum / this.analyserData.length);
  }

  // -- pipeline ---------------------------------------------------

  private async processTurn(audio: Blob, turnId: string, turnRms: number): Promise<void> {
    if (this.ended || this.failed) return;
    const heard = await this.transcribe(audio);
    if (heard === null) return; // session already failed inside transcribe
    // Dec 6 UAT (room 6yec32): Whisper returns " ." and Gemini
    // "00" for silence/tone/noise — the old `!heard.trim()`
    // guard let both through, so the transcript filled with
    // "English: ." turns that then ran the translate chain and
    // counted as missed. A turn with no letters is NO SPEECH:
    // never recorded, never translated, never counted.
    // Dec 10 (guest-stall fix): a FILLER-ONLY turn ("हम्म हम्म
    // हम्म") is the same shape — the translate chain 502s on it
    // deterministically (the route's prompt answers empty for
    // fillers and empty is starvation failure), so it must never
    // reach translate either. Same narrow lexicon as the V4
    // engine (lib/peer.ts isFillerOnly).
    if (!hasSpeechText(heard) || isFillerOnly(heard)) return;
    if (this.ended || this.failed) return;
    // QA Dec 20 D1 (NO SHIP 3ac89b8): validation gateway INSIDE
    // this engine, before the heard-final emit / translate /
    // voiceOver. The page callback gateway can only withhold
    // display/sync — it cannot stop this engine translating and
    // VOICING a loop/x2/credit final (double-voice against the
    // rescue result). Heard x2 rejects by default here: this
    // engine has no confirm leg to judge a doubled final (the
    // V4 x2Final:"pass" exemption does not apply). A rejected
    // heard final is never emitted, translated, or voiced; the
    // legs proved alive, so it is not a turn failure.
    const heardGateway = validateHeardText(heard, { isFinal: true });
    if (heardGateway.action !== "pass") {
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `groq heard final rejected by validation gateway (${heardGateway.reasons.join(",")}) — no emit, no translate, no voice-over`,
      );
      this.consecutiveTurnFailures = 0;
      return;
    }
    // Dec 9: LID-tag the heard text — the feed label reads the
    // detected language, never the peer's declared language.
    const lid = tagStableSegment(heard, { priorSegments: this.lidPriorSegments });
    const langs: LidContextSegment["langs"] = [];
    const wordsByLang: LidContextSegment["wordsByLang"] = {};
    for (const span of lid.spans) {
      if (span.lang === "unknown") continue;
      if (!langs.includes(span.lang)) langs.push(span.lang);
      wordsByLang[span.lang] = [
        ...(wordsByLang[span.lang] ?? []),
        ...span.text.split(/\s+/).filter(Boolean),
      ];
    }
    this.lidPriorSegments.push({ dominant: lid.dominant, codeSwitch: lid.codeSwitch, langs, wordsByLang });
    while (this.lidPriorSegments.length > 10) this.lidPriorSegments.shift();
    const detectedLang: Lang | null = lid.dominant === "unknown" ? null : (lid.dominant as Lang);
    const meta: EngineTurnMeta = { turnId, detectedLang, turnRms, sameLanguage: false, patchSeq: ++this.patchSeqCounter };
    // Dec 9 bleed guard: the other peer's voice at bleed-level
    // RMS, detected in the other peer's language — filtered.
    if (detectedLang !== null && !lid.codeSwitch && !hasRomanTeGuMarkers(heard, this.targetLang) && isBleedSegment({ detectedLang, otherLang: this.targetLang, turnRms, speechGate: this.speechGate.threshold })) {
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `groq bleed dropped — "${heard.slice(0, 60)}" detected ${detectedLang} at rms ${turnRms.toFixed(3)}`,
      );
      return;
    }
    // Dec 9 same-language: heard is already the target language
    // — no translate leg runs; the turn is heard-only.
    // Dec 11 code-mix: a code-switched turn whose DOMINANT
    // language equals the target still translates — the mixed
    // words carry meaning the listener needs rendered (Roman
    // Hinglish dominant-en into an English target was passing
    // through untranslated). Same-language is pure target only.
    // Dec 11 fix round (D5): Roman te/gu markers exempt too.
    if (detectedLang !== null && detectedLang === this.targetLang && !lid.codeSwitch && !hasRomanTeGuMarkers(heard, this.targetLang)) {
      this.callbacks.onHeardText(heard, true, { ...meta, sameLanguage: true });
      this.callbacks.onTranslatedText("", true, { ...meta, sameLanguage: true });
      this.processedTurns++;
      this.consecutiveTurnFailures = 0;
      return;
    }
    this.callbacks.onHeardText(heard, true, meta);
    const translated = await this.translate(heard, turnId);
    if (translated === null) return;
    if (!translated.trim()) return;
    if (this.ended || this.failed) return;
    // QA Dec 20 D1: translated-side gateway before the
    // translated-final emit / context / voiceOver — a loop/x2/
    // credit/all-foreign-script final is never displayed,
    // synced, or spoken by this engine. The heard-final row
    // stands; Delayed is emitted (same shape as the 429 path)
    // so the page shows "Delayed — retrying…" and its bounded
    // rescue re-translates whole — no double-voice, because
    // this engine never voiced the rejected text.
    const translatedGateway = validateTranslatedText(translated, {
      isFinal: true,
      targetLang: this.targetLang,
    });
    if (translatedGateway.action !== "pass") {
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `groq translated final rejected by validation gateway (${translatedGateway.reasons.join(",")}) — delayed, rescue re-translates, no voice-over`,
      );
      this.callbacks.onTranslatedText("", false, { turnId, delayed: true });
      this.consecutiveTurnFailures = 0;
      return;
    }
    const delivered = translatedGateway.text;
    this.processedTurns++;
    this.callbacks.onTranslatedText(delivered, true, meta);
    this.recentContext.push(`${heard.trim().slice(0, 120)} => ${delivered.trim().slice(0, 120)}`);
    while (this.recentContext.length > 2) this.recentContext.shift();
    if (this.speakTranslation) {
      const voiced = await this.voiceOver(delivered, turnId);
      if (voiced && !this.ended && !this.failed) this.callbacks.onTurnPlayed?.(delivered);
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
    const backoffMs = overrides.geminiBackoffMs ?? GEMINI_TRANSCRIBE_BACKOFF_MS;
    // Dec 13 parity: decode ONCE to WAV; every leg sends
    // turn.wav. Decode dead = dead fallback (no budget burn,
    // raw headerless container never sent upstream).
    let wav: Blob | null = (audio.type || "").toLowerCase().includes("wav") ? audio : null;
    if (!wav) {
      try {
        wav = await blobToWav16kBounded(audio, this.audioCtx, 3000);
      } catch {
        wav = null;
      }
    }
    if (!wav) {
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        "groq transcribe unavailable — turn audio not decodable to WAV, raw container never sent",
      );
      return this.handleTranscribeBothFailed("cooling-down", "cooling-down");
    }
    let groqStatus: number | "network" | "timeout" | "unusable-script" | "cooling-down" | null = null;
    if (isLegCooled("groq:whisper")) {
      groqStatus = "cooling-down";
    } else try {
      const form = buildSttFormData("groq-whisper", wav, undefined, this.sourceLang);
      const res = await fetchWithTimeout(this.fetchFn, "/api/groq-transcribe", { method: "POST", body: form }, timeoutMs);
      if (res === null) {
        groqStatus = "timeout";
      } else if (res.ok) {
        const data = (await res.json()) as { text?: string };
        const text = typeof data.text === "string" ? data.text : "";
        // Dec 13: Whisper auto-detect on Telugu returns
        // Tamil-script garbage (measured on Preview) — accepting
        // it meant the page script guard dropped the heard text
        // and its turn-sync, and the host's Telugu vanished. An
        // unsupported-script result is a failed leg: fall through
        // to the Gemini leg, which transcribes Telugu correctly.
        // Empty/no-speech stays a result (silence is honest).
        if (text.trim() && !sttResultUsable(text)) {
          groqStatus = "unusable-script";
        } else {
          this.lastTranscribeLeg = "groq";
          this.callbacks.onLegUsed?.("transcribe", "groq");
          return text;
        }
      } else {
        groqStatus = res.status;
        await this.noteLegResponse("groq:whisper", res);
      }
    } catch {
      groqStatus = "network";
    }
    if (this.ended || this.failed) return null;
    // Backoff before the Gemini leg — and skip it entirely while
    // it is cooling down from a 429 (the turn still fails over
    // to Web Speech through the normal chain).
    // Dec 13 holding: a Groq 502 is a clean upstream refusal —
    // fail fast to the Gemini leg with no backoff sleep (the
    // serial chain + sleep was part of the 20 s stall shape).
    if (groqStatus !== 502) await sleep(backoffMs);
    if (this.ended || this.failed) return null;
    if (Date.now() < this.geminiCoolUntilMs || isLegCooled("groq:gemini-transcribe")) {
      this.callbacks.onDiagEvent?.("quiet-note", "gemini transcribe cooling down");
      return this.handleTranscribeBothFailed(groqStatus, "cooling-down");
    }
    let geminiStatus: number | "network" | "timeout" | "cooling-down" | "unusable-script" | null = null;
    try {
      const form2 = buildSttFormData("gemini-transcribe", wav, undefined, this.sourceLang);
      const res = await fetchWithTimeout(this.fetchFn, "/api/gemini-transcribe", { method: "POST", body: form2 }, timeoutMs);
      if (res === null) {
        geminiStatus = "timeout";
      } else if (res.ok) {
        const data = (await res.json()) as { text?: string };
        const text = typeof data.text === "string" ? data.text : "";
        if (text.trim() && !sttResultUsable(text)) {
          geminiStatus = "unusable-script";
        } else {
          this.lastTranscribeLeg = "gemini";
          this.callbacks.onLegUsed?.("transcribe", "gemini");
          return text;
        }
      } else {
        geminiStatus = res.status;
        if (res.status === 429) this.geminiCoolUntilMs = coolLeg("groq:gemini-transcribe", GEMINI_COOLDOWN_MS);
        // Deterministic shape refusal (400/415, or route 502
        // carrying upstreamStatus 400): cool the leg 10 min —
        // re-asking the identical shape burns budget per turn.
        let upstreamStatus: number | null = null;
        try {
          const data = (await res.clone().json()) as { upstreamStatus?: unknown };
          if (typeof data.upstreamStatus === "number") upstreamStatus = data.upstreamStatus;
        } catch { /* non-JSON */ }
        if (isDeterministicShapeRefusal(res.status, upstreamStatus)) {
          this.geminiCoolUntilMs = coolLeg("groq:gemini-transcribe", DETERMINISTIC_LEG_COOLDOWN_MS);
          this.callbacks.onDiagEvent?.("quiet-note", `gemini transcribe deterministic ${upstreamStatus ?? res.status} — leg cooled 10 min (persistent)`);
        } else if (coolLegOnPlain502("groq:gemini-transcribe", res.status, upstreamStatus).length > 0) {
          // Dec 24 te/gu audit: plain 502 cools 60 s (+ Google
          // sibling live-chunk) — no serial re-probe per turn.
          this.geminiCoolUntilMs = Date.now() + 60_000;
          this.callbacks.onDiagEvent?.("quiet-note", "gemini transcribe plain 502 — cooled 60s (+ Google sibling skipped while cooled)");
        }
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
  private async noteLegResponse(name: string, res: Response): Promise<void> {
    let upstreamStatus: number | null = null;
    try {
      const data = (await res.clone().json()) as { upstreamStatus?: unknown };
      if (typeof data.upstreamStatus === "number") upstreamStatus = data.upstreamStatus;
    } catch { /* non-JSON */ }
    if (isDeterministicShapeRefusal(res.status, upstreamStatus)) {
      coolLeg(name, DETERMINISTIC_LEG_COOLDOWN_MS);
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `${name} deterministic ${upstreamStatus ?? res.status} — leg cooled 10 min (persistent)`,
      );
    } else if (res.status === 429 || upstreamStatus === 429) {
      coolLeg(name, 60_000);
    } else if (coolLegOnPlain502(name, res.status, upstreamStatus).length > 0) {
      // Dec 24 te/gu audit: plain 502 cools the leg 60 s so the
      // next turn fails fast to the other provider.
      this.callbacks.onDiagEvent?.("quiet-note", `${name} plain 502 — cooled 60s, failing fast`);
    }
  }

  private handleTranscribeBothFailed(
    groq: number | "network" | "timeout" | "unusable-script" | "cooling-down" | null,
    gemini: number | "network" | "timeout" | "cooling-down" | "unusable-script" | null,
  ): null {
    const label = (s: number | "network" | "timeout" | "cooling-down" | "unusable-script" | null): string =>
      s === "network"
        ? "network error"
        : s === "timeout"
          ? "timeout"
          : s === "cooling-down"
            ? "cooling down after 429"
            : s === "unusable-script"
              ? "unsupported-script transcript (dropped leg)"
              : `HTTP ${s}`;
    const detail = `groq transcribe ${label(groq)}; gemini transcribe ${label(gemini)}`;
    // Dec 13 parity: both legs cooled/dead = dead fallback.
    // Do not burn the session budget (killing this engine
    // advances to WebSpeech, unsupported on iOS — a dead end);
    // legs re-probe when their persistent cooldown expires.
    if (groq === "cooling-down" && gemini === "cooling-down") {
      this.callbacks.onDiagEvent?.("quiet-note", `${detail} — dead fallback, session stands`);
      return null;
    }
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

  private async translate(text: string, turnId?: string): Promise<string | null> {
    // Astra Dec 20: final scheduler budget (8 finals / 2
    // retries) + bounded 429 retry respecting retry-after,
    // visible Delayed — a final is never dropped on first 429.
    for (let attempt = 0; attempt <= FINAL_429_RETRY_DELAYS_MS.length; attempt++) {
      try {
        const res = await sharedFinalTranslateScheduler.run(
          attempt === 0 ? "final" : "retry",
          () =>
            fetchWithTimeout(this.fetchFn, "/api/groq-translate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ text, from: "auto", speakerLang: this.sourceLang, to: this.targetLang, context: this.effectiveContext() }),
            }, 8000),
        );
        if (!res) return this.handleTurnError("translate");
        if (!res.ok) {
          if (res.status === 429 && attempt < FINAL_429_RETRY_DELAYS_MS.length && !this.ended && !this.failed) {
            const retryAfterMs =
              parseRetryAfterMs(res.headers?.get?.("retry-after")) ??
              parseRetryAfterMs(await res.clone().json().catch(() => null));
            if (turnId) {
              this.callbacks.onTranslatedText("", false, { turnId, delayed: true });
            }
            const delayMs = final429DelayMs(attempt, retryAfterMs);
            this.callbacks.onDiagEvent?.(
              "quiet-note",
              `groq final translate 429 — retry ${attempt + 1}/${FINAL_429_RETRY_DELAYS_MS.length} after ${delayMs}ms`,
            );
            await new Promise((r) => setTimeout(r, delayMs));
            continue;
          }
          return this.handleTurnHttpError(res.status, "translate");
        }
        const data = (await res.json()) as { translated?: string; via?: string };
        if (data.via === "groq" || data.via === "ernie" || data.via === "gemini") {
          this.lastTranslateLeg = data.via;
          this.callbacks.onLegUsed?.("translate", data.via);
        }
        return typeof data.translated === "string" ? data.translated : "";
      } catch {
        return this.handleTurnError("translate");
      }
    }
    return null;
  }

  /** A turn-level HTTP failure on the translate chain: no-key
   * fails the session at once (the page advances the chain).
   * Dec 10 (guest-stall fix, item 7 — DEMOTED, same as the V4
   * engine): a 429 used to fail the session at once too — but a
   * throttle the app's own rescue loop may have caused must not
   * nuke a healthy STT session. A 429 now counts toward the
   * consecutive-failure budget and only fails the session after
   * 3 in a row, exactly like a 502. Anything else counts the
   * same way. Returns null (the turn is dropped either way).
   * The route's 502 now means the WHOLE chain failed
   * (Groq + ERNIE + Gemini), not just Groq — the diag says so. */
  private handleTurnHttpError(status: number, step: string): null {
    const kind = mapGroqHttpToFailure(status);
    if (kind === "no-key") {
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

  private async voiceOver(text: string, turnId?: string): Promise<boolean> {
    // QA D1: register before generation/gate wait, not after
    // the utterance ends (onTurnPlayed). Chunk audible starts
    // refresh it; registration is idempotent page-side.
    try {
      this.callbacks.onVoiceOverText?.(text);
    } catch { /* echo registration only */ }
    // Dec 4: the page mutes the mic while a voice-over plays —
    // the signal brackets the actual audio. Orpheus awaits its
    // buffer end. The speechSynthesis path stays non-blocking
    // (the next turn's text must not wait behind the utterance):
    // its promise resolves when the utterance actually ends, and
    // that is what fires the end signal.
    // Dec 26 fix round 2: claim the utterance's one voice at
    // the speak boundary before generating any audio.
    let claimed = true;
    try {
      claimed = this.callbacks.onVoiceClaim?.(text, turnId) ?? true;
    } catch { claimed = true; }
    if (!claimed) return false;
    this.callbacks.onVoiceOverPlaying?.(true);
    try {
      if (this.targetLang === "en") {
        const played = await this.voiceOverOrpheus(text, turnId);
        if (!played) {
          try {
            this.callbacks.onVoiceClaimRelease?.(text, turnId);
          } catch { /* claim release only */ }
        }
        return played;
      } else {
        // Groq's TTS is English/Arabic only — Telugu, Hindi and
        // Gujarati voice-over uses the phone's own voices.
        // Dec 9: the onStart hook is the audible proof — the
        // `voice-over-started` diag event (with turn id) fires
        // when audio actually begins.
        // Dec 10 (Item 2): track the in-flight utterance so
        // end() can release the page's mic-mute bracket at once
        // instead of waiting out the synth promise.
        this.voiceOverActive = true;
        let started = false;
        const speakStartedAt = Date.now();
        speakWithSpeechSynthesis(text, this.targetLang, {
          onStart: () => {
            started = true;
            this.callbacks.onDiagEvent?.("voice-over-started", `groq voice-over started${turnId ? ` — turn ${turnId}` : ""}`);
            try {
              this.callbacks.onVoiceOverText?.(text);
              this.callbacks.onAudiblePlayback?.(true);
            } catch { /* signal only */ }
          },
        }).then(
          () => {
            this.voiceOverActive = false;
            this.callbacks.onVoiceOverPlaying?.(false);
            if (!started && Date.now() - speakStartedAt < 1000) {
              try {
                this.callbacks.onVoiceClaimRelease?.(text, turnId);
              } catch { /* claim release only */ }
            }
          },
          () => {
            this.voiceOverActive = false;
            this.callbacks.onVoiceOverPlaying?.(false);
          },
        );
      }
    } finally {
      if (this.targetLang === "en") this.callbacks.onVoiceOverPlaying?.(false);
    }
    return true;
  }

  /** Orpheus TTS (English only): chunk the translation into
   * <=180-char pieces, synthesise each, and play them in order
   * through the call's AudioContext — held for a pause in the
   * peer's speech (max 8 s), so the voice-over never talks over
   * them. Dec 9: the hold is skipped when uninterruptible
   * playback is set (translated/moderated modes). */
  private async voiceOverOrpheus(text: string, turnId?: string): Promise<boolean> {
    const chunks = chunkForTts(text, GROQ_TTS_CHUNK_CHARS);
    let playedAny = false;
    for (const chunk of chunks) {
      if (this.ended || this.failed) return playedAny;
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
            return playedAny;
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
        await this.playGated(buffer, turnId, chunk);
        playedAny = true;
      } catch {
        /* un-decodable chunk — skip it, keep the next one */
      }
    }
    return playedAny;
  }

  /** Hold the buffer until the peer pauses (>=300 ms of silence)
   * or the hold cap expires, then play it through the call's
   * AudioContext. Dec 9: the `voice-over-started` diag event
   * fires when the buffer actually starts playing. */
  private async playGated(buffer: AudioBuffer, turnId?: string, chunkText?: string): Promise<void> {
    const overrides = groqTestOverrides();
    const maxHoldMs = overrides.ttsMaxHoldMs ?? GROQ_TTS_MAX_HOLD_MS;
    if (!this.uninterruptiblePlayback) {
      const started = Date.now();
      while (!this.ended && !this.failed && Date.now() - started < maxHoldMs) {
        if (this.isSilentNow()) {
          // One quiet tick is not a pause — wait for a sustained
          // 150 ms of silence before speaking over them (Dec 11:
          // 300 -> 150, matching V4).
          await sleep(150);
          if (this.isSilentNow()) break;
        } else {
          await sleep(100);
        }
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
    this.callbacks.onDiagEvent?.("voice-over-started", `groq voice-over started${turnId ? ` — turn ${turnId}` : ""}`);
    // QA D1/D4: chunk sounding now — register + audible signal.
    try {
      if (chunkText) this.callbacks.onVoiceOverText?.(chunkText);
      this.callbacks.onAudiblePlayback?.(true);
    } catch { /* signal only */ }
    await new Promise<void>((resolve) => {
      src.onended = () => {
        try {
          this.callbacks.onAudiblePlayback?.(false);
        } catch { /* signal only */ }
        resolve();
      };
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
