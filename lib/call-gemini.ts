/**
 * Gemini-only cascaded translator (V1, Dec 6, 2026) — the
 * receiver-side engine when Gemini Live is down, and the engine
 * for Text only. Gemini-only: NO Groq, NO OpenRouter/ERNIE, NO
 * Web Speech fallback. If Gemini is down or quota-hit, the turn
 * fails plainly (the page shows the dead-chain banner naming
 * the step) instead of silently degrading to another engine.
 *
 * Pipeline (all server-side, behind /api/gemini-* so the key
 * never reaches the browser):
 *   remote audio -> MediaRecorder chunks -> Gemini 3.5 Flash-Lite
 *   (STT, /api/gemini-transcribe) -> Gemini 3.5 Flash-Lite
 *   (translation, /api/gemini-translate) -> the phone's own
 *   speechSynthesis voices for voice-over (all languages).
 *
 * Guards kept from the c43e0b7 chain (they apply to Gemini legs):
 * 8 s transcribe timeout, 60 s cooldown after a Gemini 429, the
 * no-speech guard (letter-less turns like "." are dropped, never
 * translated or counted), and the 3-consecutive-turn-failure
 * budget before the session fails. A turn costs ~1 transcribe +
 * 1 translate request against the Gemini free tier (reported
 * ~5 RPM / ~20 RPD for Flash-Lite REST) — thin, so failures are
 * surfaced, never retried in a loop.
 *
 * Requires GEMINI_API_KEY in the Vercel env (the Live session's
 * key). Without it the routes answer 503 "not-configured" and
 * this engine fails "no-key" at once.
 */

import { LANG_BCP47, hasSpeechText, type Lang } from "./peer";
import type { DiagEngineEventKind } from "./call-diag";
import { speakWithSpeechSynthesis } from "./speech-synth";

export type GeminiState = "connecting" | "listening" | "failed" | "ended";

/** Failure kinds mirror CallLiveSession's, so the page's fallback
 * chain treats both engines uniformly. */
export type GeminiFailureKind = "no-key" | "rate-limited" | "unavailable" | "unsupported";

/** Which pipeline step failed — the page names it in the
 * dead-chain notice ("Transcription stopped" vs "Translation
 * stopped", Dec 6 UAT: the banner said Translation when the
 * failure was in transcribe and translate never ran). */
export type GeminiFailedStep = "transcribe" | "translate";

export interface GeminiSessionCallbacks {
  onHeardText(text: string, isFinal: boolean): void;
  onTranslatedText(text: string, isFinal: boolean): void;
  onFailure(kind: GeminiFailureKind, step?: GeminiFailedStep): void;
  onStateChange(state: GeminiState): void;
  onInterrupted?(): void;
  onTurnPlayed?(text: string): void;
  /** A voice-over started / finished playing on this phone
   * (Dec 4): the page mutes the local mic while it plays, so the
   * app's own TTS is never picked up and translated again. */
  onVoiceOverPlaying?(playing: boolean): void;
  onDiagEvent?(kind: DiagEngineEventKind, detail: string): void;
  /** V1: the only leg is Gemini — the callback fires with
   * leg "gemini" for every served turn (kept so the page can
   * log which step served the turn; there is no fallback leg
   * to announce). */
  onLegUsed?(step: "transcribe" | "translate", leg: "gemini"): void;
}

export interface CallGeminiSessionOpts {
  inputStream: MediaStream;
  audioCtx: AudioContext;
  sourceLang: Lang;
  targetLang: Lang;
  /** Translated only / Moderated: voice the translation. Text only:
   * display it, never speak it. */
  speakTranslation: boolean;
  callbacks: GeminiSessionCallbacks;
  /** Tests only — defaults to the global fetch. */
  fetchFn?: typeof fetch;
}

/** Trailing silence that closes a turn (same VAD as Live). */
export const GEMINI_SILENCE_MS = 500;
/** Minimum audio in a turn — shorter blips are noise, not speech. */
export const GEMINI_MIN_TURN_MS = 1000;
/** A turn is forced out at 15 s even if the speaker never pauses
 * (was 10 s — a long sentence was cut mid-thought, and the
 * fragment then translated without its ending; the silence close
 * is the normal path, the cap is only the exception). */
export const GEMINI_MAX_TURN_MS = 15000;
/** RMS below this is silence (same threshold as the page's remote
 * meter). */
export const GEMINI_SILENCE_RMS = 0.02;
/** Consecutive un-mappable turn failures before the session gives
 * up (a single 500 / network blip must not kill the engine). */
export const GEMINI_MAX_CONSECUTIVE_TURN_FAILURES = 3;
/** A transcribe call that hasn't answered in this long is
 * abandoned (Dec 6 UAT: transcribe had NO timeout — a hung
 * fetch blocked the turn chain behind it. Measured live
 * latency for a 1 s turn via Gemini is ~1.9 s, so 8 s is
 * generous headroom that still bounds a hang). */
export const GEMINI_TRANSCRIBE_TIMEOUT_MS = 8000;
/** After Gemini answers 429, the leg is skipped for this long
 * (Dec 6 UAT: retrying a throttled leg only re-429s and burns
 * the thin free quota). The turn fails plainly instead; the
 * leg rejoins when the window ends. */
export const GEMINI_COOLDOWN_MS = 60_000;

const GEMINI_MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", ""];

function geminiTestOverrides(): {
  maxTurnMs?: number;
  silenceMs?: number;
  minTurnMs?: number;
  transcribeTimeoutMs?: number;
} {
  if (typeof window === "undefined") return {};
  const hook = (
    window as unknown as {
      __BHASHACALL_TEST__?: {
        geminiMaxTurnMs?: number;
        geminiSilenceMs?: number;
        geminiMinTurnMs?: number;
        geminiTranscribeTimeoutMs?: number;
      };
    }
  ).__BHASHACALL_TEST__;
  if (!hook || typeof hook !== "object") return {};
  return {
    maxTurnMs: hook.geminiMaxTurnMs,
    silenceMs: hook.geminiSilenceMs,
    minTurnMs: hook.geminiMinTurnMs,
    transcribeTimeoutMs: hook.geminiTranscribeTimeoutMs,
  };
}

function mapGeminiHttpToFailure(status: number): GeminiFailureKind {
  if (status === 503) return "no-key";
  if (status === 429) return "rate-limited";
  return "unavailable";
}

export class CallGeminiSession {
  private inputStream: MediaStream;
  private readonly audioCtx: AudioContext;
  private readonly sourceLang: Lang;
  private readonly targetLang: Lang;
  private readonly speakTranslation: boolean;
  private readonly callbacks: GeminiSessionCallbacks;
  private readonly fetchFn: typeof fetch;

  private state: GeminiState = "connecting";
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
  /** Turns are processed strictly in order, one at a time. */
  private processChain: Promise<void> = Promise.resolve();
  private processedTurns = 0;
  private consecutiveTurnFailures = 0;
  /** Dec 6: which provider served the last turn's steps — the
   * page's fallback notice reads these (via onLegUsed), and
   * debug() exposes them to the suite. */
  private lastTranscribeLeg: "gemini" | null = null;
  private lastTranslateLeg: "gemini" | null = null;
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

  constructor(opts: CallGeminiSessionOpts) {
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
    // before discovering Gemini is not configured wastes the
    // speaker's first sentence. V1 has ONE transcriber
    // (/api/gemini-transcribe) — a false answer fails "no-key"
    // at once. A failed check (network) does NOT fail the
    // session — the transcribe call surfaces the real error
    // instead.
    try {
      const geminiCfg = await configuredCheck(this.fetchFn, "/api/gemini-transcribe");
      if (geminiCfg === false) {
        this.fail("no-key", "no transcriber configured (gemini)", "transcribe");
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
      (window as unknown as { __CALL_GEMINI_SESSION__?: CallGeminiSession }).__CALL_GEMINI_SESSION__ =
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
    for (const candidate of GEMINI_MIME_TYPES) {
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
      this.callbacks.onDiagEvent?.("quiet-note", "gemini recorder error");
    };
    recorder.start(250);
    this.recorder = recorder;

    const overrides = geminiTestOverrides();
    const silenceMs = overrides.silenceMs ?? GEMINI_SILENCE_MS;
    const minTurnMs = overrides.minTurnMs ?? GEMINI_MIN_TURN_MS;
    const maxTurnMs = overrides.maxTurnMs ?? GEMINI_MAX_TURN_MS;
    this.tickTimer = setInterval(() => {
      if (this.ended || this.failed) return;
      const silent = this.isSilentNow();
      this.silentMs = silent ? this.silentMs + 100 : 0;
      const turnAgeMs = Date.now() - this.turnStartedAt;
      if (turnAgeMs < minTurnMs) return;
      if ((this.silentMs >= silenceMs && this.turnBlobs.length > 0) || turnAgeMs >= maxTurnMs) {
        this.flushTurn();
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
    return Math.sqrt(sum / this.analyserData.length) < GEMINI_SILENCE_RMS;
  }

  private flushTurn(): void {
    const blobs = this.turnBlobs;
    this.turnBlobs = [];
    this.turnStartedAt = Date.now();
    this.silentMs = 0;
    if (blobs.length === 0) return;
    const audio = new Blob(blobs, { type: this.recorderMime || "audio/webm" });
    // A turn that is only a few hundred ms of audio is noise —
    // the min-turn gate already filtered it at flush time, but a
    // max-turn flush of a silent stretch still reaches here; the
    // transcribe step drops no-speech results, so nothing is shown.
    this.processChain = this.processChain
      .then(() => this.processTurn(audio))
      .catch(() => {
        /* a single turn's failure is handled inside processTurn */
      });
  }

  // -- pipeline ---------------------------------------------------

  private async processTurn(audio: Blob): Promise<void> {
    if (this.ended || this.failed) return;
    const heard = await this.transcribe(audio);
    if (heard === null) return; // session already failed inside transcribe
    // Dec 6 UAT (room 6yec32): Gemini returns "00" (and the old
    // Whisper leg " .") for silence/tone/noise — the old
    // `!heard.trim()`
    // guard let both through, so the transcript filled with
    // "English: ." turns that then ran the translate chain and
    // counted as missed. A turn with no letters is NO SPEECH:
    // never recorded, never translated, never counted.
    if (!hasSpeechText(heard)) return;
    if (this.ended || this.failed) return;
    this.callbacks.onHeardText(heard, true);
    const translated = await this.translate(heard);
    if (translated === null) return;
    if (!translated.trim()) return;
    if (this.ended || this.failed) return;
    this.processedTurns++;
    this.callbacks.onTranslatedText(translated, true);
    this.recentContext.push(`${heard.trim().slice(0, 120)} => ${translated.trim().slice(0, 120)}`);
    while (this.recentContext.length > 2) this.recentContext.shift();
    if (this.speakTranslation) {
      await this.voiceOver(translated);
      if (!this.ended && !this.failed) this.callbacks.onTurnPlayed?.(translated);
    }
    this.consecutiveTurnFailures = 0;
  }

  private async transcribe(audio: Blob): Promise<string | null> {
    // V1 Gemini-only: ONE leg — Gemini 3.5 Flash-Lite over the
    // same turn audio (/api/gemini-transcribe). No Groq Whisper,
    // no second provider, no fallback. A hard 8 s timeout bounds
    // a hung fetch; a Gemini 429 cools the leg down for a minute
    // instead of re-429ing on every turn. One failure counts
    // once toward the 3-failure budget (per turn, not per leg —
    // there is only one leg now).
    const overrides = geminiTestOverrides();
    const timeoutMs = overrides.transcribeTimeoutMs ?? GEMINI_TRANSCRIBE_TIMEOUT_MS;
    if (Date.now() < this.geminiCoolUntilMs) {
      this.callbacks.onDiagEvent?.("quiet-note", "gemini transcribe cooling down after 429");
      return this.handleTranscribeFailed("cooling-down");
    }
    let status: number | "network" | "timeout" | null = null;
    try {
      const form = new FormData();
      form.append("file", audio, "turn.webm");
      // "auto": never pin the peer's DECLARED language — the
      // peer may speak a different language than declared.
      // Gemini detects the spoken language itself.
      form.append("language", "auto");
      const res = await fetchWithTimeout(this.fetchFn, "/api/gemini-transcribe", { method: "POST", body: form }, timeoutMs);
      if (res === null) {
        status = "timeout";
      } else if (res.ok) {
        const data = (await res.json()) as { text?: string };
        this.lastTranscribeLeg = "gemini";
        this.callbacks.onLegUsed?.("transcribe", "gemini");
        return typeof data.text === "string" ? data.text : "";
      } else {
        status = res.status;
        if (res.status === 429) this.geminiCoolUntilMs = Date.now() + GEMINI_COOLDOWN_MS;
      }
    } catch {
      status = "network";
    }
    return this.handleTranscribeFailed(status);
  }

  /** Gemini transcribe failed on one turn: no-key fails the
   * session at once (nothing can ever serve it); rate-limited
   * fails at once too (the page shows the dead-chain banner
   * naming the step); anything else counts once toward the
   * 3-failure budget. */
  private handleTranscribeFailed(
    status: number | "network" | "timeout" | "cooling-down" | null,
  ): null {
    const label = (s: number | "network" | "timeout" | "cooling-down" | null): string =>
      s === "network"
        ? "network error"
        : s === "timeout"
          ? "timeout"
          : s === "cooling-down"
            ? "cooling down after 429"
            : `HTTP ${s}`;
    const detail = `gemini transcribe ${label(status)}`;
    if (status === 503) {
      this.fail("no-key", detail, "transcribe");
      return null;
    }
    if (status === 429) {
      this.fail("rate-limited", detail, "transcribe");
      return null;
    }
    this.consecutiveTurnFailures++;
    this.callbacks.onDiagEvent?.("quiet-note", detail);
    if (this.consecutiveTurnFailures >= GEMINI_MAX_CONSECUTIVE_TURN_FAILURES) {
      this.fail("unavailable", `transcribe failed ${this.consecutiveTurnFailures}x (gemini)`, "transcribe");
    }
    return null;
  }

  private async translate(text: string): Promise<string | null> {
    try {
      const res = await this.fetchFn("/api/gemini-translate", {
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
      // V1: the route reports which leg served the turn — only
      // "gemini" exists now.
      if (data.via === "gemini") {
        this.lastTranslateLeg = data.via;
        this.callbacks.onLegUsed?.("translate", data.via);
      }
      return typeof data.translated === "string" ? data.translated : "";
    } catch {
      return this.handleTurnError("translate");
    }
  }

  /** A turn-level HTTP failure on the Gemini translate route:
   * no-key / rate-limited fail the session at once (the page
   * shows the dead-chain banner); anything else counts toward
   * the consecutive-failure budget and only fails the session
   * after 3 in a row. Returns null (the turn is dropped
   * either way). The route's 502 means Gemini failed — the
   * diag says so. */
  private handleTurnHttpError(status: number, step: string): null {
    const kind = mapGeminiHttpToFailure(status);
    if (kind === "no-key" || kind === "rate-limited") {
      this.fail(kind, `translate chain HTTP ${status}`, "translate");
      return null;
    }
    this.consecutiveTurnFailures++;
    this.callbacks.onDiagEvent?.("quiet-note", `translate chain HTTP ${status}`);
    if (this.consecutiveTurnFailures >= GEMINI_MAX_CONSECUTIVE_TURN_FAILURES) {
      this.fail("unavailable", `translate chain failed ${this.consecutiveTurnFailures}x`, "translate");
    }
    return null;
  }

  private handleTurnError(step: string): null {
    this.consecutiveTurnFailures++;
    this.callbacks.onDiagEvent?.("quiet-note", `gemini ${step} network error`);
    if (this.consecutiveTurnFailures >= GEMINI_MAX_CONSECUTIVE_TURN_FAILURES) {
      this.fail("unavailable", `gemini ${step} network failed ${this.consecutiveTurnFailures}x`, "translate");
    }
    return null;
  }

  // -- voice-over ---------------------------------------------------

  private async voiceOver(text: string): Promise<void> {
    // V1 Gemini-only: voice-over is the phone's own
    // speechSynthesis voices for EVERY language (no Groq TTS /
    // Orpheus — removed with the Groq legs). Dec 4: the page
    // mutes the mic while a voice-over plays — the signal
    // brackets the actual audio. The speechSynthesis path stays
    // non-blocking (the next turn's text must not wait behind
    // the utterance): its promise resolves when the utterance
    // actually ends, and that is what fires the end signal.
    this.callbacks.onVoiceOverPlaying?.(true);
    try {
      await speakWithSpeechSynthesis(text, this.targetLang);
    } finally {
      this.callbacks.onVoiceOverPlaying?.(false);
    }
  }

  // -- state ------------------------------------------------------

  private setState(state: GeminiState): void {
    if (this.state === state) return;
    this.state = state;
    try {
      this.callbacks.onStateChange(state);
    } catch {
      /* ignore */
    }
  }

  private fail(kind: GeminiFailureKind, detail: string, step?: GeminiFailedStep): void {
    if (this.failed || this.ended) return;
    this.failed = true;
    this.stopCapture();
    this.setState("failed");
    this.callbacks.onDiagEvent?.("gemini-failed", detail);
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
