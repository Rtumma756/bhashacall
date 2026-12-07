/**
 * OpenRouter fallback translator — V3 (Dec 6, 2026). The fallback
 * when Gemini Live fails with quota/rate-limit (1011) or session
 * errors. Gemini Live stays primary; this engine only runs while
 * Live is down, and the page pre-empts it the moment a Live
 * session recovers.
 *
 * Pipeline (all server-side, behind /api/openrouter-* so the key
 * never reaches the browser) — ONE model, ONE leg per step:
 *   remote audio -> MediaRecorder chunks -> OpenRouter
 *   google/gemini-3.5-flash (transcribe, chat completions
 *   input_audio) -> the same model (translate, via the single-leg
 *   chain in lib/translate-chain.ts) -> the phone's own
 *   speechSynthesis for voice-over in every language (V3 has no
 *   server TTS: the model has text-only output, so the old Groq
 *   Orpheus English voice-over is gone — English now uses the
 *   device voices, exactly like te/hi/gu already did).
 *
 * A turn costs a few seconds: the speaker pauses (500 ms trailing
 * silence, the same VAD as Live) or the turn hits the 15 s cap,
 * then transcribe + translate. The p50 < 3 s / p95 < 6 s
 * guardrails apply to the generation latency (heard-final ->
 * translated-final), measured by the same noteHeard/noteTranslated
 * pair as Live — the silence wait and STT time are NOT in that
 * number, so the end-to-end (speech -> translation) latency is
 * longer; the README says so plainly.
 *
 * Paid (the user's OpenRouter credit): ~$1.50/M prompt tokens,
 * audio tokens priced the same; a translate turn is ~100-200
 * prompt tokens + ~30 completion tokens (~$0.0005/turn). A turn
 * is ~1 transcribe + 1 translate request, so a busy hour of
 * turns is ~700 of each — the fallback is bounded by Live being
 * down, not by a timer.
 *
 * Requires OPENROUTER_API_KEY in the Vercel env. Without it the
 * route answers 503 "not-configured" and this engine fails
 * "no-key" at once, so the page's chain advances to the Web
 * Speech fallback instead of retrying a missing key.
 */

import { LANG_BCP47, hasSpeechText, type Lang } from "./peer";
import type { DiagEngineEventKind } from "./call-diag";
import { speakWithSpeechSynthesis } from "./call-webspeech";
import { fetchWithTimeout, OPENROUTER_TRANSLATE_TIMEOUT_MS } from "./openrouter-client";

export type OpenRouterState = "connecting" | "listening" | "failed" | "ended";

/** Failure kinds mirror CallLiveSession's, so the page's fallback
 * chain treats both engines uniformly. */
export type OpenRouterFailureKind = "no-key" | "rate-limited" | "unavailable" | "unsupported";

/** Which pipeline step failed — the page names it in the
 * dead-chain notice ("Transcription stopped" vs "Translation
 * stopped", Dec 6 UAT: the banner said Translation when the
 * failure was in transcribe and translate never ran). */
export type OpenRouterFailedStep = "transcribe" | "translate";

export interface OpenRouterSessionCallbacks {
  onHeardText(text: string, isFinal: boolean): void;
  /** sourceHeard (Dec 6 stall fix): the heard text this
   * translation was made from — the page pairs by source, not
   * by queue position, so a translation can never land on an
   * older dangling turn (see lib/transcript-turns.ts). */
  onTranslatedText(text: string, isFinal: boolean, sourceHeard?: string): void;
  onFailure(kind: OpenRouterFailureKind, step?: OpenRouterFailedStep): void;
  /** One turn's translation failed (HTTP error, network error
   * or timeout — Dec 6 stall fix): the page marks that turn
   * failed in the feed, so it stops counting as "translation
   * in flight" (the pill) and stops stealing the NEXT turn's
   * translation via FIFO. The turn stays open for the lag
   * rescue, which can still close it. */
  onTurnTranslateFailed?(heard: string): void;
  onStateChange(state: OpenRouterState): void;
  onInterrupted?(): void;
  onTurnPlayed?(text: string): void;
  /** A voice-over started / finished playing on this phone
   * (Dec 4): the page mutes the local mic while it plays, so the
   * app's own TTS is never picked up and translated again. */
  onVoiceOverPlaying?(playing: boolean): void;
  onDiagEvent?(kind: DiagEngineEventKind, detail: string): void;
  /** V3: which provider served a turn's step — always
   * "openrouter" (there is only one leg); the page surfaces it
   * in the fallback-leg notice. */
  onLegUsed?(step: "transcribe" | "translate", leg: "openrouter"): void;
}

export interface CallOpenRouterSessionOpts {
  inputStream: MediaStream;
  audioCtx: AudioContext;
  sourceLang: Lang;
  targetLang: Lang;
  /** Translated only / Moderated: voice the translation. Text only:
   * display it, never speak it. */
  speakTranslation: boolean;
  callbacks: OpenRouterSessionCallbacks;
  /** Tests only — defaults to the global fetch. */
  fetchFn?: typeof fetch;
}

/** Trailing silence that closes a turn (same VAD as Live). */
export const OPENROUTER_SILENCE_MS = 500;
/** Minimum audio in a turn — shorter blips are noise, not speech. */
export const OPENROUTER_MIN_TURN_MS = 1000;
/** A turn is forced out at 15 s even if the speaker never pauses
 * (was 10 s — a long sentence was cut mid-thought, and the
 * fragment then translated without its ending; the silence close
 * is the normal path, the cap is only the exception). */
export const OPENROUTER_MAX_TURN_MS = 15000;
/** RMS below this is silence (same threshold as the page's remote
 * meter). */
export const OPENROUTER_SILENCE_RMS = 0.02;
/** Consecutive un-mappable turn failures before the session gives
 * up (a single 500 / network blip must not kill the fallback). */
export const OPENROUTER_MAX_CONSECUTIVE_TURN_FAILURES = 3;
/** A transcribe call that hasn't answered in this long is
 * abandoned (Dec 6 UAT: transcribe had NO timeout — a hung
 * fetch blocked the turn chain behind it. Dec 6 fix 5: 15 s —
 * upstream was observed answering in ~16.5 s on the Gemini
 * path, so 15 s is ~2x headroom over the old 8 s that still
 * bounds a hang). */
export const OPENROUTER_TRANSCRIBE_TIMEOUT_MS = 15000;
/** After OpenRouter answers 429, the leg is skipped for this
 * long (retrying a throttled leg only re-429s and burns paid
 * credit for nothing). The turn still fails over to Web Speech
 * through the normal chain; the leg rejoins when the window ends. */
export const OPENROUTER_COOLDOWN_MS = 60_000;

const OPENROUTER_MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", ""];

function openRouterTestOverrides(): {
  maxTurnMs?: number;
  silenceMs?: number;
  minTurnMs?: number;
  transcribeTimeoutMs?: number;
  translateTimeoutMs?: number;
} {
  if (typeof window === "undefined") return {};
  const hook = (
    window as unknown as {
      __BHASHACALL_TEST__?: {
        openrouterMaxTurnMs?: number;
        openrouterSilenceMs?: number;
        openrouterMinTurnMs?: number;
        openrouterTranscribeTimeoutMs?: number;
        openrouterTranslateTimeoutMs?: number;
      };
    }
  ).__BHASHACALL_TEST__;
  if (!hook || typeof hook !== "object") return {};
  return {
    maxTurnMs: hook.openrouterMaxTurnMs,
    silenceMs: hook.openrouterSilenceMs,
    minTurnMs: hook.openrouterMinTurnMs,
    transcribeTimeoutMs: hook.openrouterTranscribeTimeoutMs,
    translateTimeoutMs: hook.openrouterTranslateTimeoutMs,
  };
}

function mapOpenRouterHttpToFailure(status: number): OpenRouterFailureKind {
  if (status === 503) return "no-key";
  if (status === 429) return "rate-limited";
  return "unavailable";
}

export class CallOpenRouterSession {
  private inputStream: MediaStream;
  private readonly audioCtx: AudioContext;
  private readonly sourceLang: Lang;
  private readonly targetLang: Lang;
  private readonly speakTranslation: boolean;
  private readonly callbacks: OpenRouterSessionCallbacks;
  private readonly fetchFn: typeof fetch;

  private state: OpenRouterState = "connecting";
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
   * debug() exposes them to the suite. V3: always "openrouter"
   * (one leg). */
  private lastTranscribeLeg: "openrouter" | null = null;
  private lastTranslateLeg: "openrouter" | null = null;
  /** After OpenRouter answers 429, the leg is skipped until
   * this time (ms epoch) instead of re-429ing on every turn. */
  private openRouterCoolUntilMs = 0;
  /** Last completed turns ("heard => translated") — sent with
   * each translate call so a fragment translates with the
   * sentence and conversation behind it, not in isolation
   * (Dec 3: "take the context and sentence along with the
   * meaning"). Kept to 2 turns, truncated, so the prompt stays
   * small. */
  private recentContext: string[] = [];

  constructor(opts: CallOpenRouterSessionOpts) {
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
    // before discovering OpenRouter is not configured wastes the
    // speaker's first sentence. V3: ONE transcriber is checked
    // (OpenRouter) — the session fails "no-key" when it is not
    // configured. A failed check (network) does NOT fail the
    // session — the transcribe call surfaces the real error
    // instead.
    try {
      const openrouterCfg = await configuredCheck(this.fetchFn, "/api/openrouter-transcribe");
      if (openrouterCfg === false) {
        this.fail("no-key", "no transcriber configured (openrouter)", "transcribe");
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
      (window as unknown as { __CALL_OPENROUTER_SESSION__?: CallOpenRouterSession }).__CALL_OPENROUTER_SESSION__ =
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
      openRouterCoolingDown: Date.now() < this.openRouterCoolUntilMs,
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
    for (const candidate of OPENROUTER_MIME_TYPES) {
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
      this.callbacks.onDiagEvent?.("quiet-note", "openrouter recorder error");
    };
    recorder.start(250);
    this.recorder = recorder;

    const overrides = openRouterTestOverrides();
    const silenceMs = overrides.silenceMs ?? OPENROUTER_SILENCE_MS;
    const minTurnMs = overrides.minTurnMs ?? OPENROUTER_MIN_TURN_MS;
    const maxTurnMs = overrides.maxTurnMs ?? OPENROUTER_MAX_TURN_MS;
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
    return Math.sqrt(sum / this.analyserData.length) < OPENROUTER_SILENCE_RMS;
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
    // Dec 6 UAT (room 6yec32): Whisper returned " ." and Gemini
    // "00" for silence/tone/noise — the old `!heard.trim()`
    // guard let both through, so the transcript filled with
    // "English: ." turns that then ran the translate chain and
    // counted as missed. A turn with no letters is NO SPEECH:
    // never recorded, never translated, never counted.
    if (!hasSpeechText(heard)) return;
    if (this.ended || this.failed) return;
    this.callbacks.onHeardText(heard, true);
    const translated = await this.translate(heard);
    if (translated === null) {
      // Dec 6 stall fix: the turn's translation failed — mark
      // it failed in the feed (it stays open for the rescue)
      // instead of leaving it dangling to steal the next
      // turn's translation and hold the pill on "Translating".
      this.callbacks.onTurnTranslateFailed?.(heard);
      return;
    }
    if (!translated.trim()) return;
    if (this.ended || this.failed) return;
    this.processedTurns++;
    // Dec 6 stall fix: carry the source heard text so the page
    // pairs this translation to ITS turn, never to an older
    // dangling turn via FIFO.
    this.callbacks.onTranslatedText(translated, true, heard);
    this.recentContext.push(`${heard.trim().slice(0, 120)} => ${translated.trim().slice(0, 120)}`);
    while (this.recentContext.length > 2) this.recentContext.shift();
    if (this.speakTranslation) {
      await this.voiceOver(translated);
      if (!this.ended && !this.failed) this.callbacks.onTurnPlayed?.(translated);
    }
    this.consecutiveTurnFailures = 0;
  }

  private async transcribe(audio: Blob): Promise<string | null> {
    // V3: ONE leg — OpenRouter gemini-3.5-flash on the same
    // turn audio. No second leg: when it fails, the turn fails
    // (the page's chain advances to Web Speech). Dec 6 UAT
    // discipline kept: a hard timeout (a hung fetch used to block
    // the turn chain behind it), and a 429 cools the leg down
    // for a minute instead of re-429ing on every turn.
    const overrides = openRouterTestOverrides();
    const timeoutMs = overrides.transcribeTimeoutMs ?? OPENROUTER_TRANSCRIBE_TIMEOUT_MS;
    if (Date.now() < this.openRouterCoolUntilMs) {
      this.callbacks.onDiagEvent?.("quiet-note", "openrouter transcribe cooling down after 429");
      return this.handleTranscribeFailed("cooling-down");
    }
    let status: number | "network" | "timeout" | "cooling-down" | null = null;
    try {
      const form = new FormData();
      form.append("file", audio, "turn.webm");
      // "auto" (Dec 3): never pin the peer's DECLARED language —
      // the peer may speak a different language than declared, and
      // a pinned wrong language transcribes garbage and the turn
      // comes back empty. The model detects the spoken language
      // itself.
      form.append("language", "auto");
      // Dec 6 fix 4: conversation context into the transcribe
      // prompt (the last 2 turns, already kept for translate) —
      // a fragment transcribes with the conversation behind it,
      // not in isolation. Only when non-empty.
      if (this.recentContext.length > 0) {
        form.append("context", JSON.stringify(this.recentContext));
      }
      const res = await fetchWithTimeout(this.fetchFn, "/api/openrouter-transcribe", { method: "POST", body: form }, timeoutMs);
      if (res === null) {
        status = "timeout";
      } else if (res.ok) {
        const data = (await res.json()) as { text?: string };
        this.lastTranscribeLeg = "openrouter";
        this.callbacks.onLegUsed?.("transcribe", "openrouter");
        return typeof data.text === "string" ? data.text : "";
      } else {
        status = res.status;
        if (res.status === 429) this.openRouterCoolUntilMs = Date.now() + OPENROUTER_COOLDOWN_MS;
      }
    } catch {
      status = "network";
    }
    return this.handleTranscribeFailed(status);
  }

  /** The (single) transcriber failed on one turn: name the
   * outcome in the diag (a bare "HTTP 502" hid which provider
   * failed). No-key only when unconfigured; rate-limited when
   * throttled; anything else counts once toward the 3-failure
   * budget. */
  private handleTranscribeFailed(
    status: number | "network" | "timeout" | "cooling-down" | null,
  ): null {
    const label =
      status === "network"
        ? "network error"
        : status === "timeout"
          ? "timeout"
          : status === "cooling-down"
            ? "cooling down after 429"
            : `HTTP ${status}`;
    const detail = `openrouter transcribe ${label}`;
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
    if (this.consecutiveTurnFailures >= OPENROUTER_MAX_CONSECUTIVE_TURN_FAILURES) {
      this.fail("unavailable", `transcribe failed ${this.consecutiveTurnFailures}x (openrouter)`, "transcribe");
    }
    return null;
  }

  private async translate(text: string): Promise<string | null> {
    // Dec 6 stall fix: this fetch used to have NO timeout — a
    // hung /api/openrouter-translate (route, function or network
    // stall) left the await pending forever, the turn chain
    // behind it blocked, and the pill stuck on "Translating —
    // please wait…" with no error and no retry (room 5MSEFM).
    // The route bounds only the upstream call (4 s); the
    // browser→route leg gets its own bound here (10 s, see
    // OPENROUTER_TRANSLATE_TIMEOUT_MS). A timeout counts toward
    // the 3-failure budget exactly like a network error, so
    // after 3 consecutive failures the session fails and the
    // Dec 6 fix-1 retry (30/60/60, max 3) re-arms the chain —
    // a hang retries instead of parking forever.
    const overrides = openRouterTestOverrides();
    const timeoutMs = overrides.translateTimeoutMs ?? OPENROUTER_TRANSLATE_TIMEOUT_MS;
    try {
      const res = await fetchWithTimeout(
        this.fetchFn,
        "/api/openrouter-translate",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // "auto" (Dec 3): the transcript may be in any language
          // (or mixed) — the route detects it instead of trusting
          // the peer's declared language. Context is the last two
          // turns, so a fragment resolves against the conversation.
          body: JSON.stringify({ text, from: "auto", to: this.targetLang, context: this.recentContext }),
        },
        timeoutMs,
      );
      if (res === null) {
        return this.handleTurnTimeout("translate");
      }
      if (!res.ok) {
        return this.handleTurnHttpError(res.status, "translate");
      }
      const data = (await res.json()) as { translated?: string; via?: string };
      // V3: the route reports which leg served the turn — always
      // "openrouter" (one leg). The page shows the fallback leg
      // plainly instead of silently switching.
      if (data.via === "openrouter") {
        this.lastTranslateLeg = data.via;
        this.callbacks.onLegUsed?.("translate", data.via);
      }
      return typeof data.translated === "string" ? data.translated : "";
    } catch {
      return this.handleTurnError("translate");
    }
  }

  /** A translate call that never answered (Dec 6 stall fix):
   * named in the diag (not a bare "network error"), counted
   * once toward the 3-failure budget, session fails after 3
   * in a row — the fix-1 retry then re-arms the chain. */
  private handleTurnTimeout(step: string): null {
    this.consecutiveTurnFailures++;
    this.callbacks.onDiagEvent?.("quiet-note", `openrouter ${step} timeout`);
    if (this.consecutiveTurnFailures >= OPENROUTER_MAX_CONSECUTIVE_TURN_FAILURES) {
      this.fail("unavailable", `openrouter ${step} timed out ${this.consecutiveTurnFailures}x`, "translate");
    }
    return null;
  }

  /** A turn-level HTTP failure on the translate chain: no-key /
   * rate-limited fail the session at once (the page advances
   * the chain); anything else counts toward the
   * consecutive-failure budget and only fails the session after
   * 3 in a row. Returns null (the turn is dropped either way).
   * The route's 502 now means the OpenRouter leg failed — there
   * is no second leg behind it. */
  private handleTurnHttpError(status: number, step: string): null {
    const kind = mapOpenRouterHttpToFailure(status);
    if (kind === "no-key" || kind === "rate-limited") {
      this.fail(kind, `translate chain HTTP ${status}`, "translate");
      return null;
    }
    this.consecutiveTurnFailures++;
    this.callbacks.onDiagEvent?.("quiet-note", `translate chain HTTP ${status}`);
    if (this.consecutiveTurnFailures >= OPENROUTER_MAX_CONSECUTIVE_TURN_FAILURES) {
      this.fail("unavailable", `translate chain failed ${this.consecutiveTurnFailures}x`, "translate");
    }
    return null;
  }

  private handleTurnError(step: string): null {
    this.consecutiveTurnFailures++;
    this.callbacks.onDiagEvent?.("quiet-note", `openrouter ${step} network error`);
    if (this.consecutiveTurnFailures >= OPENROUTER_MAX_CONSECUTIVE_TURN_FAILURES) {
      this.fail("unavailable", `openrouter ${step} network failed ${this.consecutiveTurnFailures}x`, "translate");
    }
    return null;
  }

  // -- voice-over ---------------------------------------------------

  private async voiceOver(text: string): Promise<void> {
    // V3: no server TTS — the OpenRouter model has text-only
    // output, so the old Orpheus English voice-over is gone.
    // Every language (including English) uses the phone's own
    // speechSynthesis voices, exactly like te/hi/gu already did.
    // Dec 4: the page mutes the mic while a voice-over plays —
    // the signal brackets the actual audio. The speechSynthesis
    // path stays non-blocking (the next turn's text must not wait
    // behind the utterance): its promise resolves when the
    // utterance actually ends, and that is what fires the end
    // signal.
    this.callbacks.onVoiceOverPlaying?.(true);
    speakWithSpeechSynthesis(text, this.targetLang).then(
      () => this.callbacks.onVoiceOverPlaying?.(false),
      () => this.callbacks.onVoiceOverPlaying?.(false),
    );
  }

  // -- state ------------------------------------------------------

  private setState(state: OpenRouterState): void {
    if (this.state === state) return;
    this.state = state;
    try {
      this.callbacks.onStateChange(state);
    } catch {
      /* ignore */
    }
  }

  private fail(kind: OpenRouterFailureKind, detail: string, step?: OpenRouterFailedStep): void {
    if (this.failed || this.ended) return;
    this.failed = true;
    this.stopCapture();
    this.setState("failed");
    this.callbacks.onDiagEvent?.("openrouter-failed", detail);
    this.callbacks.onFailure(kind, step);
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
