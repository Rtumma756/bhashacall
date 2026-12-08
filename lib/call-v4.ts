/**
 * call-v4.ts — JusTalk V4 engine (Dec 8, 2026, branch
 * justalk-v4-trial ONLY). Live STT primary (hi/en/gu) + OpenRouter
 * te primary/failover + Arm B → Arm D translation.
 * (V4-ENGINE-DECISION.md §16.7; V4-TRIAL-REPORT §16.)
 *
 * Pipeline (whole-turn, NOT a single native-audio model):
 *   remote audio ──► streaming STT (Live) ──► whole-turn translate
 *                          │                          │
 *                          ├─ chunked fallback STT    ├─ B → D chain
 *                          └─ delayed confirmatory    └─ "please wait"
 *   state machine per turn: listening → transcribing →
 *   translating → speaking → done, driven by explicit events.
 *
 * STT routing (measured §16, per language):
 * - hi/en/gu: Gemini 3.5 Transcribe Live streaming is primary
 *   (TTFT ~0.74 s hi/en, ~1.5 s te/gu; honest "" on silence).
 *   OpenRouter confirms te/gu turns; hi/en use it only when Live
 *   produced no final.
 * - te: OpenRouter (gemini-3.5-flash) is the PRIMARY — Live still
 *   streams te first-pass (partials visible fast) and OpenRouter
 *   confirms/corrects with a short delay; where they disagree on
 *   te, OpenRouter wins. Live is NEVER the sole te leg.
 * - Groq Whisper is a DELAYED confirmatory leg for hi/en ONLY
 *   (diag only — a disagreement is logged, never re-translated).
 *   It cannot do te/gu at all and is never the te/gu fallback.
 *
 * SILENCE GATE: OpenRouter hallucinates on pure silence (§16.1).
 * A turn whose audio energy is below V4_SILENCE_RMS is NEVER sent
 * to OpenRouter. Live is honest on silence, so the gate applies
 * to the OpenRouter leg only.
 *
 * TRANSLATION (B → D only, lib/v4-translate.ts): Groq
 * openai/gpt-oss-120b → OpenRouter gemini-3.5-flash. Arm A
 * (gemini-3.5-flash DIRECT) is DEAD — it appears nowhere in the
 * V4 path (21/26 429s, successes up to 43 s).
 *
 * LIVE SESSION ARCHITECTURE — PROOF STATUS, READ HONESTLY:
 * - The intended primary is a CLIENT-SIDE Transcribe Live
 *   WebSocket (this class), reusing the proven server route's
 *   config exactly (inputAudioTranscription always set,
 *   audioStreamEnd sent, interim + final inputTranscription read).
 *   The token comes from /api/v4-live-token (ephemeral, locked to
 *   gemini-3.5-transcribe-live). This path is STUB-PROVEN only:
 *   the Playwright V4 spec drives it through a stubbed Live
 *   transport; no real token has ever been minted from this VM
 *   (the key lives only in Vercel env, write-only) and no real
 *   browser session has been opened here. Do NOT claim the
 *   client-side Live session works until a real browser UAT proves
 *   it — the parent runs that UAT after QA.
 * - The SERVER-SIDE chunked fallback (/api/v4/stt-live, one
 *   turn's WAV through the same Transcribe Live model) IS the
 *   proven trial route's code (lib/v4-live-chunk.ts) — it ran
 *   35/35 in the §16 bench. It engages automatically when the
 *   Live session fails to produce finals within the watchdog
 *   window. The engine-state pill names which STT leg is live
 *   (onSttLeg), so the UAT can see which path is active.
 *
 * TTS: device speechSynthesis voice-over exactly as V3 does.
 * No Groq Orpheus, no Gemini native voice — the TTS decision is
 * still owed and is not made here.
 *
 * TRANSPORT: untouched — the page keeps its existing PeerJS + TURN
 * exactly as-is. No Oracle, Cloudflare, LiveKit or other accounts.
 *
 * Safety nets kept from V2 (QUALITY-BAR): 6 s lag watchdog rescue
 * (page-level, via the shared rescue path), first-wins dedupe,
 * FIFO turn pairing (the page's transcript-turns store — this
 * engine emits heard-final then translated-final for the same
 * turn, in order, one turn at a time), 10 s dedup, fail-open raw
 * audio (page-level, on session failure), plain-words dead-chain
 * card with Retry (page-level). The "Translating — please wait…"
 * pill is derived by the page from the transcript turns: a
 * heard-final turn with no translation yet — this engine emits
 * the heard-final the moment STT resolves, so the pill shows on
 * 100% of turns until translation completes; an 8 s translate
 * timeout abandons the leg and the page's rescue takes the turn.
 */

import { GoogleGenAI } from "@google/genai";
import { LANG_BCP47, hasSpeechText, type Lang } from "./peer";
import type { DiagEngineEventKind } from "./call-diag";
import { speakWithSpeechSynthesis } from "./call-webspeech";
import type { CallLiveState } from "./call-live";
import {
  V4_SILENCE_RMS,
  audioRms,
  resolveTurnText,
  routeSttLegs,
  shouldSendToOpenRouter,
  type V4SttLeg,
} from "./v4-routing";
import { normalizeDisplayText, sameTurnText } from "./v4-normalize";

export type V4State = CallLiveState | "failed";
export type V4FailureKind = "no-key" | "rate-limited" | "unavailable" | "unsupported";
export type V4FailedStep = "transcribe" | "translate";
/** Per-turn state machine (QUALITY-BAR item 16's "please wait"
 * pill is driven by the page from the transcript turns; this is
 * the engine's own explicit event stream for diagnostics + tests). */
export type V4TurnState = "listening" | "transcribing" | "translating" | "speaking" | "done";

export interface V4SessionCallbacks {
  onHeardText(text: string, isFinal: boolean): void;
  onTranslatedText(text: string, isFinal: boolean): void;
  onFailure(kind: V4FailureKind, step?: V4FailedStep): void;
  onStateChange(state: V4State): void;
  onInterrupted?(): void;
  onTurnPlayed?(text: string): void;
  onVoiceOverPlaying?(playing: boolean): void;
  onDiagEvent?(kind: DiagEngineEventKind, detail: string): void;
  /** Which provider served a turn's step — the page says a
   * fallback leg plainly (QUALITY-BAR item 46). */
  onLegUsed?(step: "transcribe" | "translate", leg: string): void;
  /** Which STT leg is live right now — the pill names it
   * (QUALITY-BAR item 28). */
  onSttLeg?(leg: V4SttLeg): void;
  /** Per-turn state machine event. */
  onTurnState?(turnId: string, state: V4TurnState): void;
}

export interface CallV4SessionOpts {
  inputStream: MediaStream;
  audioCtx: AudioContext;
  sourceLang: Lang;
  targetLang: Lang;
  /** Translated / Moderated: voice the translation. Text only:
   * display it, never speak it. */
  speakTranslation: boolean;
  callbacks: V4SessionCallbacks;
  /** Tests only — defaults to the global fetch. */
  fetchFn?: typeof fetch;
  /** Tests only — stubbed Live transport (the Playwright V4 spec
   * installs __CALL_V4_TEST__.connect; production uses the real
   * GoogleGenAI client with an ephemeral token). */
  liveTransport?: V4LiveTransport;
}

export interface V4LiveSessionLike {
  sendRealtimeInput: (params: {
    audio?: { data?: string; mimeType?: string };
    audioStreamEnd?: boolean;
  }) => void;
  close: () => void;
}

export interface V4LiveTransport {
  connect: (opts: {
    model: string;
    config: Record<string, unknown>;
    callbacks: {
      onopen: () => void;
      onmessage: (msg: unknown) => void;
      onerror: (e: unknown) => void;
      onclose: (e?: unknown) => void;
    };
  }) => Promise<V4LiveSessionLike>;
}

export const V4_TRANSCRIBE_MODEL = "gemini-3.5-transcribe-live";
/** Trailing silence that closes a turn (same VAD as Live/Groq). */
export const V4_SILENCE_MS = 500;
/** Minimum audio in a turn — shorter blips are noise, not speech. */
export const V4_MIN_TURN_MS = 1000;
/** A turn is forced out at 15 s even if the speaker never pauses
 * (a long sentence was cut mid-thought at 10 s — Dec 3). */
export const V4_MAX_TURN_MS = 15000;
/** RMS below this is silence (same threshold as the page's remote
 * meter and the Groq session). */
export const V4_SILENCE_RMS_VALUE = V4_SILENCE_RMS;
/** No Live final for a turn within this long of audio flowing
 * means the Live session is degraded — the turn falls through to
 * the chunked legs. */
export const V4_LIVE_WATCHDOG_MS = 8000;
/** Grace for a late Live final after the turn flushed (server
 * VAD endpointing lags the client silence flush). */
export const V4_LATE_FINAL_GRACE_MS = 1500;
/** A translate fetch that hasn't answered in this long is
 * abandoned (the route bounds each leg at 4 s; B→D worst case is
 * 8 s + overhead). The page's 6 s lag watchdog + rescue take the
 * turn from there. */
export const V4_TRANSLATE_TIMEOUT_MS = 10_000;
/** A transcribe leg that hasn't answered in this long is
 * abandoned and the turn falls through. */
export const V4_TRANSCRIBE_TIMEOUT_MS = 8000;
/** Consecutive un-mappable turn failures before the session gives
 * up (a single 500 / network blip must not kill the engine). */
export const V4_MAX_CONSECUTIVE_TURN_FAILURES = 3;
/** Voice-over pause gate: hold the spoken turn while the peer is
 * talking, up to this long, then play anyway. */
export const V4_TTS_MAX_HOLD_MS = 8000;
/** Delayed Groq Whisper confirmatory (hi/en only): how long after
 * a turn completes before the check runs. */
export const V4_CONFIRM_DELAY_MS = 10_000;
/** At most one confirmatory Whisper call per this long (Groq
 * Whisper: 20 RPM verified Dec 8 — a check per turn on fast
 * back-and-forth would blow it). */
export const V4_CONFIRM_MIN_GAP_MS = 15_000;
/** Same text from the same speaker within this long is a repeat
 * delivery, not a new turn (Dec 6 dedup: line + voice dropped;
 * a genuine repeat after the window still comes through). */
export const V4_DEDUP_MS = 10_000;

const V4_MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", ""];

/** AudioWorklet processor: resample the remote stream to 16 kHz
 * Int16 PCM for the Live session (same shape as lib/call-live.ts's
 * capture worklet — the transcribe model takes 16 kHz PCM). */
const V4_CAPTURE_WORKLET = `
class V4CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.pos = 0;
    this.carry = new Float32Array(0);
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;
    const merged = new Float32Array(this.carry.length + input.length);
    merged.set(this.carry, 0);
    merged.set(input, this.carry.length);
    this.carry = merged;
    const out = [];
    while (this.pos + 1 < this.carry.length) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      out.push(this.carry[i] + (this.carry[i + 1] - this.carry[i]) * frac);
      this.pos += this.step;
    }
    const consumed = Math.floor(this.pos);
    if (consumed > 0) {
      this.carry = this.carry.slice(consumed);
      this.pos -= consumed;
    }
    if (out.length > 0) {
      const pcm = new Int16Array(out.length);
      for (let n = 0; n < out.length; n++) {
        const s = Math.max(-1, Math.min(1, out[n]));
        pcm[n] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor('v4-capture', V4CaptureProcessor);
`;

function v4TestOverrides(): {
  watchdogMs?: number;
  translateTimeoutMs?: number;
  silenceMs?: number;
  minTurnMs?: number;
  maxTurnMs?: number;
  ttsMaxHoldMs?: number;
  confirmDelayMs?: number;
  lateFinalGraceMs?: number;
} {
  if (typeof window === "undefined") return {};
  const hook = (
    window as unknown as {
      __BHASHACALL_TEST__?: {
        v4WatchdogMs?: number;
        v4TranslateTimeoutMs?: number;
        v4SilenceMs?: number;
        v4MinTurnMs?: number;
        v4MaxTurnMs?: number;
        v4TtsMaxHoldMs?: number;
        v4ConfirmDelayMs?: number;
        v4LateFinalGraceMs?: number;
      };
    }
  ).__BHASHACALL_TEST__;
  if (!hook || typeof hook !== "object") return {};
  return {
    watchdogMs: hook.v4WatchdogMs,
    translateTimeoutMs: hook.v4TranslateTimeoutMs,
    silenceMs: hook.v4SilenceMs,
    minTurnMs: hook.v4MinTurnMs,
    maxTurnMs: hook.v4MaxTurnMs,
    ttsMaxHoldMs: hook.v4TtsMaxHoldMs,
    confirmDelayMs: hook.v4ConfirmDelayMs,
    lateFinalGraceMs: hook.v4LateFinalGraceMs,
  };
}

function getV4LiveTestHook(): { connect?: V4LiveTransport["connect"] } | null {
  if (typeof window === "undefined") return null;
  const hook = (window as unknown as { __CALL_V4_TEST__?: { connect?: V4LiveTransport["connect"] } })
    .__CALL_V4_TEST__;
  return hook && typeof hook === "object" ? hook : null;
}

function pcmToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
  }
  return btoa(binary);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function configuredCheck(fetchFn: typeof fetch, url: string): Promise<boolean | null> {
  try {
    const res = await fetchFn(url, { method: "GET" });
    if (!res.ok) return null;
    const data = (await res.json()) as { configured?: boolean };
    return data.configured === false ? false : true;
  } catch {
    return null;
  }
}

/**
 * Turn blob (webm/mp4) → 16 kHz mono PCM WAV for the chunked Live
 * fallback (/api/v4/stt-live). Decodes with the call's AudioContext
 * and resamples linearly — no server decoder, no native deps.
 */
/**
 * Test-only: encode 16 kHz mono Float32 PCM as a WAV blob, for
 * injectTestTurn (the chunked legs decode the blob with
 * decodeAudioData, so the injected turn must be a real audio
 * file, not raw samples). Same header layout as blobToWav16k.
 */
export function encodeWav16kMono(pcm: Float32Array): Blob {
  const samples = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    samples[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + samples.byteLength, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 16000 * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, samples.byteLength, true);
  return new Blob([header, samples.buffer as ArrayBuffer], { type: "audio/wav" });
}

export async function blobToWav16k(blob: Blob, audioCtx: AudioContext): Promise<Blob> {
  const buf = await audioCtx.decodeAudioData(await blob.arrayBuffer());
  const src = buf.getChannelData(0);
  const ratio = buf.sampleRate / 16000;
  const outLen = Math.max(1, Math.floor(src.length / ratio));
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = src[idx] ?? 0;
    const b = src[Math.min(idx + 1, src.length - 1)] ?? 0;
    const s = Math.max(-1, Math.min(1, a + (b - a) * frac));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 16000 * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  return new Blob([header, pcm.buffer as ArrayBuffer], { type: "audio/wav" });
}

interface LiveFinalEntry {
  text: string;
  at: number;
}

export class CallV4Session {
  private inputStream: MediaStream;
  private readonly audioCtx: AudioContext;
  private readonly sourceLang: Lang;
  private readonly targetLang: Lang;
  private speakTranslation: boolean;
  private readonly callbacks: V4SessionCallbacks;
  private readonly fetchFn: typeof fetch;
  private readonly liveTransport: V4LiveTransport | null;

  private state: V4State = "connecting";
  private ended = false;
  private failed = false;

  /** Client-side Live session (the streaming primary). Null while
   * connecting, reconnecting, or degraded to chunked legs. */
  private liveSession: V4LiveSessionLike | null = null;
  private liveUp = false;
  /** The Live session is degraded (no finals within the watchdog)
   * — turns run on the chunked legs until it recovers. */
  private liveDegraded = false;
  private liveReconnects = 0;
  private liveReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private lastLiveMessageAt = 0;
  private lastLiveFinalAt = 0;
  private lastAudioFlowAt = 0;

  private captureNode: AudioWorkletNode | ScriptProcessorNode | null = null;
  private captureSource: MediaStreamAudioSourceNode | null = null;
  private pcmBuffer: Int16Array[] = [];
  private recorder: MediaRecorder | null = null;
  private recorderMime = "";
  private analyser: AnalyserNode | null = null;
  private analyserSource: MediaStreamAudioSourceNode | null = null;
  private analyserData: Uint8Array | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  /** Blobs of the turn currently accumulating. */
  private turnBlobs: Blob[] = [];
  private turnStartedAt = 0;
  private silentMs = 0;
  /** RMS samples (one per 100 ms tick) for the current turn — the
   * silence gate reads the turn's energy, not a single instant. */
  private turnRmsSamples: number[] = [];
  /** Live finals accumulated during the current turn window. */
  private liveFinals: LiveFinalEntry[] = [];
  /** Latest Live partial (interim) for the current turn. */
  private livePartial = "";
  private turnSeq = 0;
  private processChain: Promise<void> = Promise.resolve();
  private processedTurns = 0;
  private consecutiveTurnFailures = 0;
  private lastSttLeg: V4SttLeg = "live";
  private lastTranscribeLeg: V4SttLeg | null = null;
  private lastTranslateLeg: string | null = null;
  private recentContext: string[] = [];
  /** Last delivered heard text (raw — compared with
   * sameTurnText(), spelling + digit normalisation) + when —
   * the 10 s dedup (Dec 6): the same sentence from the same
   * speaker within 10 s is a repeat delivery, dropped line +
   * voice. */
  private lastDeliveredHeard: { raw: string; at: number } | null = null;
  private lastConfirmAt = 0;
  private confirmTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: CallV4SessionOpts) {
    this.inputStream = opts.inputStream;
    this.audioCtx = opts.audioCtx;
    this.sourceLang = opts.sourceLang;
    this.targetLang = opts.targetLang;
    this.speakTranslation = opts.speakTranslation;
    this.callbacks = opts.callbacks;
    this.fetchFn = opts.fetchFn ?? fetch.bind(window);
    this.liveTransport = opts.liveTransport ?? null;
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
    // Fail fast on missing keys: at least one STT leg AND the
    // translate chain must be configured, or the session fails
    // "no-key" at once and the page advances to Groq instead of
    // burning the speaker's first sentence on 503s.
    try {
      const [liveTokenCfg, liveChunkCfg, orCfg, translateCfg] = await Promise.all([
        configuredCheck(this.fetchFn, "/api/v4-live-token"),
        configuredCheck(this.fetchFn, "/api/v4/stt-live"),
        configuredCheck(this.fetchFn, "/api/v4/stt-openrouter"),
        configuredCheck(this.fetchFn, "/api/v4/translate"),
      ]);
      const anyStt = liveTokenCfg !== false || liveChunkCfg !== false || orCfg !== false;
      const sttKnownMissing = liveTokenCfg === false && liveChunkCfg === false && orCfg === false;
      if (sttKnownMissing || !anyStt) {
        this.fail("no-key", "no V4 transcriber configured (live + openrouter)", "transcribe");
        return;
      }
      if (translateCfg === false) {
        this.fail("no-key", "no V4 translator configured (groq + openrouter)", "translate");
        return;
      }
    } catch {
      /* proceed — the legs surface the real error per turn */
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
    if (getV4LiveTestHook()) {
      (window as unknown as { __CALL_V4_SESSION__?: CallV4Session }).__CALL_V4_SESSION__ = this;
    }
    this.setState("listening");
    this.setSttLeg("live");
    this.startStallWatchdog();
    void this.connectLive();
  }

  /** Swap the input stream (ICE-flap stream replacement) — the
   * capture restarts on the new stream; turns in flight finish
   * on the old audio. The Live session is NOT restarted: the
   * capture node re-attaches and frames keep flowing. */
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

  setSpeakTranslation(v: boolean): void {
    this.speakTranslation = v;
  }

  end(_reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.stopCapture();
    this.stopStallWatchdog();
    if (this.liveReconnectTimer) {
      clearTimeout(this.liveReconnectTimer);
      this.liveReconnectTimer = null;
    }
    if (this.confirmTimer) {
      clearTimeout(this.confirmTimer);
      this.confirmTimer = null;
    }
    this.processChain = Promise.resolve();
    try {
      this.liveSession?.close();
    } catch {
      /* already closed */
    }
    this.liveSession = null;
    this.liveUp = false;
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
      sttLeg: this.lastSttLeg,
      liveUp: this.liveUp,
      liveDegraded: this.liveDegraded,
      liveReconnects: this.liveReconnects,
      turnAgeMs: this.turnStartedAt ? Date.now() - this.turnStartedAt : 0,
      silentMs: this.silentMs,
      processedTurns: this.processedTurns,
      consecutiveTurnFailures: this.consecutiveTurnFailures,
      lastTranscribeLeg: this.lastTranscribeLeg,
      lastTranslateLeg: this.lastTranslateLeg,
      liveFinals: this.liveFinals.length,
      bcp47: LANG_BCP47[this.sourceLang],
    };
  }

  // -- Live session (client-side Transcribe Live) -----------------

  private async fetchV4Token(): Promise<{ token?: string; error?: string }> {
    try {
      const res = await this.fetchFn("/api/v4-live-token", { method: "POST" });
      if (!res.ok) {
        if (res.status === 503) return { error: "no-key" };
        if (res.status === 429) return { error: "rate-limited" };
        return { error: "unavailable" };
      }
      const data = (await res.json()) as { token?: string };
      return typeof data.token === "string" && data.token ? { token: data.token } : { error: "unavailable" };
    } catch {
      return { error: "unavailable" };
    }
  }

  /**
   * Open the client-side Transcribe Live WebSocket. Config follows
   * the PROVEN server route (lib/v4-live-chunk.ts) exactly:
   * responseModalities TEXT, inputAudioTranscription ALWAYS set
   * (languageCodes: [] — auto-detect; pinning did not rescue te,
   * §16.2), server VAD 500 ms, interim + final inputTranscription
   * both read. Unlike the dialogue Live session (lib/call-live.ts)
   * there is NO resumption handle to keep: turns are independent,
   * so a reconnect is always fresh with a new token.
   *
   * STUB-PROVEN ONLY (see header): no real token has ever been
   * minted from this VM. The Playwright V4 spec drives this
   * through __CALL_V4_TEST__.connect.
   */
  private async connectLive(): Promise<void> {
    if (this.ended || this.failed) return;
    const tokenResult = await this.fetchV4Token();
    if (this.ended || this.failed) return;
    if (!tokenResult.token) {
      if (tokenResult.error === "no-key") {
        this.fail("no-key", "v4 live token not configured", "transcribe");
        return;
      }
      if (tokenResult.error === "rate-limited") {
        this.fail("rate-limited", "v4 live token rate-limited", "transcribe");
        return;
      }
      this.fail("unavailable", "v4 live token unavailable", "transcribe");
      return;
    }
    const config: Record<string, unknown> = {
      responseModalities: ["TEXT"],
      inputAudioTranscription: { languageCodes: [] },
      realtimeInputConfig: {
        automaticActivityDetection: {
          startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
          endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
          prefixPaddingMs: 100,
          silenceDurationMs: V4_SILENCE_MS,
        },
      },
    };
    const callbacks = {
      onopen: () => {
        this.liveUp = true;
        this.liveDegraded = false;
        this.liveReconnects = 0;
        this.lastLiveMessageAt = Date.now();
        this.setSttLeg("live");
        this.flushPcmBuffer();
        this.callbacks.onDiagEvent?.("quiet-note", "v4 live session open");
      },
      onmessage: (msg: unknown) => this.handleLiveMessage(msg),
      onerror: () => {
        if (this.ended || this.failed) return;
        this.handleLiveDrop("error");
      },
      onclose: (e: unknown) => {
        if (this.ended || this.failed) return;
        const code = (e as { code?: unknown } | null)?.code;
        this.callbacks.onDiagEvent?.(
          "live-close",
          `v4 live close code=${typeof code === "number" ? code : "?"}`,
        );
        this.handleLiveDrop("close");
      },
    };
    try {
      const hook = getV4LiveTestHook();
      let session: V4LiveSessionLike;
      if (hook?.connect || this.liveTransport) {
        const connect = this.liveTransport?.connect ?? hook?.connect;
        session = await connect!({ model: V4_TRANSCRIBE_MODEL, config, callbacks });
      } else {
        const ai = new GoogleGenAI({
          apiKey: tokenResult.token,
          httpOptions: { apiVersion: "v1beta" },
        });
        session = (await ai.live.connect({
          model: V4_TRANSCRIBE_MODEL,
          config: config as never,
          callbacks: callbacks as never,
        })) as unknown as V4LiveSessionLike;
      }
      if (this.ended || this.failed) {
        try {
          session.close();
        } catch {
          /* ignore */
        }
        return;
      }
      this.liveSession = session;
      this.flushPcmBuffer();
    } catch {
      if (this.ended || this.failed) return;
      this.handleLiveDrop("connect-failed");
    }
  }

  private handleLiveDrop(_reason: string): void {
    this.liveSession = null;
    this.liveUp = false;
    if (this.ended || this.failed) return;
    // Turns keep flowing on the chunked legs while the Live
    // session is down — a dropped socket is a degraded leg, not
    // a dead call. Reconnect on a backoff (max 3); past that the
    // engine stays on chunked legs for the rest of the call.
    this.liveDegraded = true;
    this.setSttLeg(this.liveDegraded ? "live-chunk" : "live");
    if (this.liveReconnects >= 3) {
      this.callbacks.onDiagEvent?.("quiet-note", "v4 live reconnect budget spent — chunked legs carry the call");
      return;
    }
    this.liveReconnects++;
    const delay = [1000, 2000, 4000][this.liveReconnects - 1] ?? 4000;
    if (this.liveReconnectTimer) clearTimeout(this.liveReconnectTimer);
    this.liveReconnectTimer = setTimeout(() => {
      this.liveReconnectTimer = null;
      void this.connectLive();
    }, delay);
  }

  private handleLiveMessage(msg: unknown): void {
    if (this.ended || this.failed) return;
    this.lastLiveMessageAt = Date.now();
    const m = msg as {
      setupComplete?: unknown;
      serverContent?: {
        interimInputTranscription?: { text?: unknown };
        inputTranscription?: { text?: unknown };
        outputTranscription?: { text?: unknown };
        modelTurn?: { parts?: Array<{ text?: unknown }> };
        turnComplete?: unknown;
      };
      [k: string]: unknown;
    };
    if (!m || typeof m !== "object") return;
    if ("setupComplete" in m) return;
    const sc = m.serverContent;
    if (!sc || typeof sc !== "object") return;
    const interimText =
      sc.interimInputTranscription && typeof sc.interimInputTranscription.text === "string"
        ? sc.interimInputTranscription.text
        : "";
    const inText =
      sc.inputTranscription && typeof sc.inputTranscription.text === "string"
        ? sc.inputTranscription.text
        : "";
    const outText =
      sc.outputTranscription && typeof sc.outputTranscription.text === "string"
        ? sc.outputTranscription.text
        : "";
    const turnText = Array.isArray(sc.modelTurn?.parts)
      ? sc.modelTurn.parts
          .map((p) => (typeof p.text === "string" ? p.text : ""))
          .join("")
          .trim()
      : "";
    // A final is a final whether or not turnComplete is set
    // (the trial route's fix — §12.3). Partials show fast; the
    // final is what the turn resolves from.
    if (inText) {
      this.liveFinals.push({ text: inText, at: Date.now() });
      this.lastLiveFinalAt = Date.now();
      this.livePartial = "";
      this.emitHeardInterim();
    } else if (interimText) {
      this.livePartial = interimText;
      this.emitHeardInterim();
    } else {
      const fallback = outText || turnText;
      if (fallback) {
        if (sc.turnComplete === true) {
          this.liveFinals.push({ text: fallback, at: Date.now() });
          this.lastLiveFinalAt = Date.now();
          this.livePartial = "";
          this.emitHeardInterim();
        } else {
          this.livePartial = fallback;
          this.emitHeardInterim();
        }
      }
    }
  }

  /** Interim heard text (partials + finals so far) — shown fast,
   * non-final, so the feed moves while the turn is still spoken. */
  private emitHeardInterim(): void {
    const finals = this.liveFinals.map((f) => f.text).join(" ");
    const text = [finals, this.livePartial].filter(Boolean).join(" ").trim();
    if (!text) return;
    this.callbacks.onHeardText(normalizeDisplayText(text, this.sourceLang), false);
  }

  private startStallWatchdog(): void {
    this.stopStallWatchdog();
    this.stallTimer = setInterval(() => {
      if (this.ended || this.failed) return;
      if (!this.liveUp || this.liveDegraded) return;
      // No server message at all for the watchdog window while
      // audio flowed recently = stalled leg. Reconnect; turns
      // meanwhile run on the chunked legs.
      if (this.lastLiveMessageAt > 0 && Date.now() - this.lastLiveMessageAt > V4_LIVE_WATCHDOG_MS) {
        if (Date.now() - this.lastAudioFlowAt < V4_LIVE_WATCHDOG_MS) {
          this.callbacks.onDiagEvent?.("stall-detected", "v4 live silent for 8 s while audio flowed");
          try {
            this.liveSession?.close();
          } catch {
            /* already closed */
          }
          this.handleLiveDrop("stall");
        }
      }
    }, 1000);
  }

  private stopStallWatchdog(): void {
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
  }

  // -- capture ----------------------------------------------------

  private startCapture(): void {
    const stream = this.inputStream;
    // Silence detector + turn RMS: an AnalyserNode on the remote
    // stream (never connected to the destination — no feedback).
    const analyser = this.audioCtx.createAnalyser();
    analyser.fftSize = 512;
    const analyserSource = this.audioCtx.createMediaStreamSource(stream);
    analyserSource.connect(analyser);
    this.analyser = analyser;
    this.analyserSource = analyserSource;
    this.analyserData = new Uint8Array(analyser.fftSize);

    // Live capture: AudioWorklet resampling to 16 kHz PCM. Falls
    // back to ScriptProcessorNode where worklets are unavailable.
    const captureSource = this.audioCtx.createMediaStreamSource(stream);
    this.captureSource = captureSource;
    void this.attachCaptureNode(captureSource);

    // Turn blobs for the file legs (OpenRouter / Live-chunk /
    // Whisper): MediaRecorder slices, same mime fallbacks as the
    // Groq session (iOS Safari records audio/mp4, desktop
    // Chrome audio/webm;opus).
    let mimeType = "";
    for (const candidate of V4_MIME_TYPES) {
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
    this.turnRmsSamples = [];
    recorder.ondataavailable = (e: BlobEvent) => {
      if (e.data && e.data.size > 0) this.turnBlobs.push(e.data);
    };
    recorder.onerror = () => {
      this.callbacks.onDiagEvent?.("quiet-note", "v4 recorder error");
    };
    recorder.start(250);
    this.recorder = recorder;

    const overrides = v4TestOverrides();
    const silenceMs = overrides.silenceMs ?? V4_SILENCE_MS;
    const minTurnMs = overrides.minTurnMs ?? V4_MIN_TURN_MS;
    const maxTurnMs = overrides.maxTurnMs ?? V4_MAX_TURN_MS;
    this.tickTimer = setInterval(() => {
      if (this.ended || this.failed) return;
      const rms = this.currentRms();
      if (rms >= V4_SILENCE_RMS) this.lastAudioFlowAt = Date.now();
      this.turnRmsSamples.push(rms);
      const silent = rms < V4_SILENCE_RMS;
      this.silentMs = silent ? this.silentMs + 100 : 0;
      const turnAgeMs = Date.now() - this.turnStartedAt;
      if (turnAgeMs < minTurnMs) return;
      if ((this.silentMs >= silenceMs && this.turnBlobs.length > 0) || turnAgeMs >= maxTurnMs) {
        this.flushTurn();
      }
    }, 100);
  }

  private async attachCaptureNode(source: MediaStreamAudioSourceNode): Promise<void> {
    try {
      await this.audioCtx.audioWorklet.addModule(
        URL.createObjectURL(new Blob([V4_CAPTURE_WORKLET], { type: "application/javascript" })),
      );
      const node = new AudioWorkletNode(this.audioCtx, "v4-capture");
      node.port.onmessage = (e: MessageEvent) => {
        if (this.ended || this.failed) return;
        const pcm = new Int16Array(e.data as ArrayBuffer);
        this.sendPcm(pcm);
      };
      source.connect(node);
      this.captureNode = node;
    } catch {
      // Worklet unavailable — ScriptProcessor fallback (same
      // resample, main thread; adequate for a fallback leg).
      try {
        const node = this.audioCtx.createScriptProcessor(4096, 1, 1);
        node.onaudioprocess = (e: AudioProcessingEvent) => {
          if (this.ended || this.failed) return;
          const input = e.inputBuffer.getChannelData(0);
          const step = e.inputBuffer.sampleRate / 16000;
          const out: number[] = [];
          for (let pos = 0; pos + 1 < input.length; pos += step) {
            const i = Math.floor(pos);
            const frac = pos - i;
            out.push(input[i] + (input[i + 1] - input[i]) * frac);
          }
          const pcm = new Int16Array(out.length);
          for (let n = 0; n < out.length; n++) {
            const s = Math.max(-1, Math.min(1, out[n]));
            pcm[n] = s < 0 ? s * 0x8000 : s * 0x7fff;
          }
          this.sendPcm(pcm);
        };
        source.connect(node);
        node.connect(this.audioCtx.destination);
        this.captureNode = node;
      } catch {
        /* capture unavailable — file legs still work */
      }
    }
  }

  private sendPcm(pcm: Int16Array): void {
    if (!this.liveSession) {
      // Buffer while connecting (bounded — 8 s of audio); the
      // flush on open sends it into the fresh session.
      this.pcmBuffer.push(pcm);
      let total = 0;
      for (const b of this.pcmBuffer) total += b.length;
      while (total > 16000 * 8 && this.pcmBuffer.length > 0) {
        total -= this.pcmBuffer.shift()!.length;
      }
      return;
    }
    try {
      this.liveSession.sendRealtimeInput({
        audio: { data: pcmToBase64(pcm), mimeType: "audio/pcm;rate=16000" },
      });
    } catch {
      /* a send into a dying socket is a drop, not a failure */
    }
  }

  private flushPcmBuffer(): void {
    if (!this.liveSession || this.pcmBuffer.length === 0) return;
    const buffered = this.pcmBuffer;
    this.pcmBuffer = [];
    for (const pcm of buffered) this.sendPcm(pcm);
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
    this.pcmBuffer = [];
    try {
      this.captureSource?.disconnect();
    } catch {
      /* already disconnected */
    }
    this.captureSource = null;
    this.captureNode = null;
    try {
      this.analyserSource?.disconnect();
    } catch {
      /* already disconnected */
    }
    this.analyserSource = null;
    this.analyser = null;
    this.analyserData = null;
  }

  /** RMS of the remote stream right now. */
  private currentRms(): number {
    if (!this.analyser || !this.analyserData) return 0;
    this.analyser.getByteTimeDomainData(this.analyserData as Uint8Array<ArrayBuffer>);
    let sum = 0;
    for (let i = 0; i < this.analyserData.length; i++) {
      const v = (this.analyserData[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / this.analyserData.length);
  }

  /** RMS of the remote stream right now (isSilentNow for the
   * voice-over pause gate). */
  private isSilentNow(): boolean {
    return this.currentRms() < V4_SILENCE_RMS;
  }

  private flushTurn(): void {
    const blobs = this.turnBlobs;
    this.turnBlobs = [];
    const turnRms = audioRms(this.turnRmsSamples);
    this.turnRmsSamples = [];
    this.turnStartedAt = Date.now();
    this.silentMs = 0;
    if (blobs.length === 0) return;
    // Snapshot the Live finals for this window; finals arriving
    // later belong to the next turn (the late-final grace inside
    // processTurn polls for stragglers up to 1.5 s).
    const liveFinals = this.liveFinals;
    this.liveFinals = [];
    const livePartial = this.livePartial;
    this.livePartial = "";
    const audio = new Blob(blobs, { type: this.recorderMime || "audio/webm" });
    const turnId = `v4-${++this.turnSeq}`;
    this.callbacks.onTurnState?.(turnId, "transcribing");
    this.processChain = this.processChain
      .then(() => this.processTurn(turnId, audio, turnRms, liveFinals, livePartial))
      .catch(() => {
        /* a single turn's failure is handled inside processTurn */
      });
  }

  // -- test seam (Playwright V4 spec) ---------------------------
  /**
   * Test-only: inject a synthetic turn straight into the turn
   * pipeline, bypassing the mic/RTP capture. The VM's WebRTC
   * media path delivers zero RTP bytes (remote track muted, no
   * srflx/relay pair — see tests/v4.spec.ts), so a real turn can
   * never flush there: every real turn is silent (RMS ~0) and
   * the silence gate correctly drops it before any leg runs.
   * The injected turn flows through the REAL pipeline —
   * processTurn → resolveHeard (Live finals + silence gate +
   * confirmatory legs) → translate → the page callbacks — only
   * the audio bytes are synthetic (a 16 kHz sine = speech-level
   * RMS, or all zeros = silence). The Live final is passed as
   * an argument, NOT via the shared liveFinals array, so a real
   * silent flush can never steal it mid-test. The page never
   * calls this; it is reachable only through the
   * __CALL_V4_SESSION__ exposure, which itself exists only when
   * __CALL_V4_TEST__ is installed.
   */
  public injectTestTurn(pcm: Float32Array, liveFinalText?: string): void {
    if (this.ended || this.failed) return;
    const audio = encodeWav16kMono(pcm);
    const turnRms = audioRms(pcm);
    const liveFinals: LiveFinalEntry[] = liveFinalText
      ? [{ text: liveFinalText, at: Date.now() }]
      : [];
    const turnId = `v4-${++this.turnSeq}`;
    this.callbacks.onTurnState?.(turnId, "transcribing");
    this.processChain = this.processChain
      .then(() => this.processTurn(turnId, audio, turnRms, liveFinals, ""))
      .catch(() => {
        /* a single turn's failure is handled inside processTurn */
      });
  }

  // -- pipeline ---------------------------------------------------

  private async processTurn(
    turnId: string,
    audio: Blob,
    turnRms: number,
    liveFinals: LiveFinalEntry[],
    _livePartial: string,
  ): Promise<void> {
    if (this.ended || this.failed) return;
    const route = routeSttLegs(this.sourceLang);
    let liveText = liveFinals.map((f) => f.text).join(" ").trim();

    // Late-final grace: the server VAD endpointing lags the
    // client silence flush — a final straggling up to 1.5 s
    // behind still belongs to this turn.
    if (!liveText && turnRms >= V4_SILENCE_RMS && this.liveUp && !this.liveDegraded) {
      const graceMs = v4TestOverrides().lateFinalGraceMs ?? V4_LATE_FINAL_GRACE_MS;
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline) {
        await sleep(100);
        if (this.ended || this.failed) return;
        if (this.liveFinals.length > 0) {
          liveText = this.liveFinals.map((f) => f.text).join(" ").trim();
          this.liveFinals = [];
          this.livePartial = "";
          break;
        }
      }
    }

    const heard = await this.resolveHeard(audio, turnRms, liveText, route);
    if (heard === null) return; // session already failed, or no speech
    if (this.ended || this.failed) return;

    // No-speech turn (Dec 6 UAT, room 6yec32): Whisper returns
    // " ." and Gemini "00" for silence/tone/noise — a turn with
    // no letters is NO SPEECH: never recorded, never translated,
    // never counted as missed. (The silence gate already kept
    // silent turns away from OpenRouter; this is the second net.)
    if (!hasSpeechText(heard.text)) return;

    // 10 s dedup (Dec 6): the same sentence from the same speaker
    // within 10 s is a repeat delivery — dropped, line + voice.
    // A genuine repeat after the window still comes through.
    // Dec 8 (QA BUG-2): compare with sameTurnText() — spelling +
    // digit normalisation — not raw text, so a repeat rendered
    // once as digits and once as words ("3 बजे" / "तीन बजे")
    // is still one turn. The raw text is stored so the next
    // comparison normalises both sides the same way.
    if (
      this.lastDeliveredHeard &&
      sameTurnText(heard.text, this.lastDeliveredHeard.raw, this.sourceLang) &&
      Date.now() - this.lastDeliveredHeard.at < V4_DEDUP_MS
    ) {
      this.callbacks.onDiagEvent?.("quiet-note", `v4 dedup: repeat within 10 s — "${heard.text.slice(0, 60)}"`);
      return;
    }

    // Display normalisation (digits→words in the source language):
    // display only — the translation leg receives the raw heard
    // text, so a digit on screen is never a meaning loss.
    const displayText = normalizeDisplayText(heard.text, this.sourceLang);
    this.callbacks.onHeardText(displayText, true);
    this.callbacks.onTurnState?.(turnId, "translating");

    const translated = await this.translate(heard.text);
    if (translated === null) return; // counted inside translate
    if (!translated.trim()) return;
    if (this.ended || this.failed) return;
    this.processedTurns++;
    this.lastDeliveredHeard = { raw: heard.text, at: Date.now() };
    this.callbacks.onTranslatedText(translated, true);
    this.callbacks.onTurnState?.(turnId, "speaking");
    this.recentContext.push(`${heard.text.trim().slice(0, 120)} => ${translated.trim().slice(0, 120)}`);
    while (this.recentContext.length > 2) this.recentContext.shift();
    if (this.speakTranslation) {
      await this.voiceOver(translated);
      if (!this.ended && !this.failed) this.callbacks.onTurnPlayed?.(translated);
    }
    this.callbacks.onTurnState?.(turnId, "done");
    this.consecutiveTurnFailures = 0;
    // Delayed Groq Whisper confirmatory (hi/en only — diag only).
    if (route.delayedConfirmatory === "groq-whisper") {
      this.scheduleWhisperConfirm(audio, heard.text);
    }
  }

  /**
   * Resolve one turn's heard text from the legs, in routing order:
   * Live final (streaming) → te/gu OpenRouter confirmation (behind
   * the silence gate, OpenRouter wins on disagreement) → chunked
   * fallback when Live produced no final (Live-chunk server route
   * → OpenRouter → Groq Whisper hi/en only). Returns null when the
   * turn is no speech (silent + no Live final) or the session
   * already failed.
   */
  private async resolveHeard(
    audio: Blob,
    turnRms: number,
    liveText: string,
    route: ReturnType<typeof routeSttLegs>,
  ): Promise<{ text: string; leg: V4SttLeg } | null> {
    if (liveText) {
      // te/gu: OpenRouter confirms/corrects (behind the gate).
      if (route.confirmatory === "openrouter") {
        const confirmed = await this.confirmWithOpenRouter(audio, turnRms);
        const resolved = resolveTurnText({
          liveText,
          openRouterText: confirmed,
          sourceLang: this.sourceLang,
        });
        if (resolved) {
          this.setTranscribeLeg(resolved.leg);
          return resolved;
        }
        return { text: liveText, leg: "live" };
      }
      this.setTranscribeLeg("live");
      return { text: liveText, leg: "live" };
    }

    // No Live final for this turn.
    if (turnRms < V4_SILENCE_RMS) {
      // Silent turn + no Live final = no speech. Live returns ""
      // honestly on silence — never send it to OpenRouter (the
      // gate) and never record it as a turn.
      return null;
    }
    // Speech happened but Live produced no final (degraded leg,
    // VAD miss, or a reconnect gap) — chunked fallback, in order:
    // Live-chunk (same model, per-turn POST) → OpenRouter →
    // Groq Whisper (hi/en only; never te/gu).
    const chunked = await this.transcribeChunked(audio, turnRms);
    if (chunked) return chunked;
    return this.countTurnFailure("transcribe");
  }

  /** te/gu confirmation: the turn blob through OpenRouter, behind
   * the silence gate. Returns the transcript, or null when the
   * gate blocks it / the leg fails (the Live text stands). */
  private async confirmWithOpenRouter(audio: Blob, turnRms: number): Promise<string | null> {
    if (!shouldSendToOpenRouter(turnRms)) {
      this.callbacks.onDiagEvent?.("quiet-note", "v4 silence gate: te/gu turn not sent to OpenRouter");
      return null;
    }
    try {
      const form = new FormData();
      form.append("file", audio, "turn.webm");
      form.append("language", this.sourceLang);
      if (this.recentContext.length > 0) {
        form.append("context", JSON.stringify(this.recentContext));
      }
      const res = await fetchWithTimeout(
        this.fetchFn,
        "/api/v4/stt-openrouter",
        { method: "POST", body: form },
        V4_TRANSCRIBE_TIMEOUT_MS,
      );
      if (res === null || !res.ok) return null;
      const data = (await res.json()) as { text?: string };
      return typeof data.text === "string" ? data.text : null;
    } catch {
      return null;
    }
  }

  /** Chunked fallback for a turn with no Live final: Live-chunk
   * (server Transcribe Live, same model) → OpenRouter (behind the
   * gate) → Groq Whisper (hi/en ONLY — never te/gu). */
  private async transcribeChunked(
    audio: Blob,
    turnRms: number,
  ): Promise<{ text: string; leg: V4SttLeg } | null> {
    // Leg 1: Live-chunk — the same Transcribe Live model, per-turn
    // POST with the turn's WAV (the proven trial route's code).
    try {
      const wav = await blobToWav16k(audio, this.audioCtx);
      const form = new FormData();
      form.append("file", wav, "turn.wav");
      form.append("language", this.sourceLang);
      const res = await fetchWithTimeout(
        this.fetchFn,
        "/api/v4/stt-live",
        { method: "POST", body: form },
        V4_TRANSCRIBE_TIMEOUT_MS,
      );
      if (res !== null && res.ok) {
        const data = (await res.json()) as { finalText?: string };
        if (typeof data.finalText === "string" && data.finalText.trim()) {
          this.setTranscribeLeg("live-chunk");
          return { text: data.finalText, leg: "live-chunk" };
        }
      }
    } catch {
      /* fall through to OpenRouter */
    }
    if (this.ended || this.failed) return null;
    // Leg 2: OpenRouter — behind the silence gate (it
    // hallucinates on pure silence; the gate already passed here
    // — turnRms >= threshold — but re-check, the gate is the rule).
    if (shouldSendToOpenRouter(turnRms)) {
      try {
        const form = new FormData();
        form.append("file", audio, "turn.webm");
        form.append("language", this.sourceLang);
        if (this.recentContext.length > 0) {
          form.append("context", JSON.stringify(this.recentContext));
        }
        const res = await fetchWithTimeout(
          this.fetchFn,
          "/api/v4/stt-openrouter",
          { method: "POST", body: form },
          V4_TRANSCRIBE_TIMEOUT_MS,
        );
        if (res !== null && res.ok) {
          const data = (await res.json()) as { text?: string };
          if (typeof data.text === "string" && data.text.trim()) {
            this.setTranscribeLeg("openrouter");
            return { text: data.text, leg: "openrouter" };
          }
        }
      } catch {
        /* fall through to Whisper */
      }
    }
    if (this.ended || this.failed) return null;
    // Leg 3: Groq Whisper — hi/en ONLY. It cannot do te/gu at
    // all (§3.2), so a te/gu turn with no Live/OpenRouter text
    // fails honestly here instead of transcribing garbage.
    if (this.sourceLang === "hi" || this.sourceLang === "en") {
      try {
        const form = new FormData();
        form.append("file", audio, "turn.webm");
        form.append("language", "auto");
        const res = await fetchWithTimeout(
          this.fetchFn,
          "/api/groq-transcribe",
          { method: "POST", body: form },
          V4_TRANSCRIBE_TIMEOUT_MS,
        );
        if (res !== null && res.ok) {
          const data = (await res.json()) as { text?: string };
          if (typeof data.text === "string" && data.text.trim()) {
            this.setTranscribeLeg("groq-whisper");
            return { text: data.text, leg: "groq-whisper" };
          }
        }
      } catch {
        /* all legs failed — counted by the caller */
      }
    }
    return null;
  }

  private async translate(text: string): Promise<string | null> {
    const timeoutMs = v4TestOverrides().translateTimeoutMs ?? V4_TRANSLATE_TIMEOUT_MS;
    try {
      const res = await fetchWithTimeout(
        this.fetchFn,
        "/api/v4/translate",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text,
            from: "auto",
            to: this.targetLang,
            context: this.recentContext,
          }),
        },
        timeoutMs,
      );
      if (res === null) {
        this.callbacks.onDiagEvent?.("quiet-note", "v4 translate timeout (10 s)");
        return this.countTurnFailure("translate");
      }
      if (!res.ok) {
        if (res.status === 503) {
          this.fail("no-key", "v4 translate chain not configured", "translate");
          return null;
        }
        if (res.status === 429) {
          this.fail("rate-limited", "v4 translate chain rate-limited", "translate");
          return null;
        }
        return this.countTurnFailure("translate");
      }
      const data = (await res.json()) as { translated?: string; via?: string };
      if (data.via === "groq-b" || data.via === "openrouter-d") {
        this.lastTranslateLeg = data.via;
        this.callbacks.onLegUsed?.("translate", data.via);
      }
      return typeof data.translated === "string" ? data.translated : "";
    } catch {
      return this.countTurnFailure("translate");
    }
  }

  /** A turn-level failure: counts toward the 3-failure budget;
   * the session fails only after 3 consecutive turn failures.
   * Returns null (the turn is dropped either way) — the page's
   * 6 s lag watchdog + rescue still get their chance at the open
   * turn, since the heard-final was already emitted. */
  private countTurnFailure(step: V4FailedStep): null {
    this.consecutiveTurnFailures++;
    this.callbacks.onDiagEvent?.(
      "quiet-note",
      `v4 ${step} failed ${this.consecutiveTurnFailures}x`,
    );
    if (this.consecutiveTurnFailures >= V4_MAX_CONSECUTIVE_TURN_FAILURES) {
      this.fail("unavailable", `v4 ${step} failed ${this.consecutiveTurnFailures}x`, step);
    }
    return null;
  }

  /** Delayed Groq Whisper confirmatory (hi/en only): 10 s after
   * a turn completes, the same audio runs through Whisper and the
   * result is compared with what was delivered. A material
   * disagreement is logged to the diag — never re-translated,
   * never shown (that is a later iteration). Throttled to one
   * check per 15 s (Groq Whisper: 20 RPM verified Dec 8). */
  private scheduleWhisperConfirm(audio: Blob, deliveredText: string): void {
    const delayMs = v4TestOverrides().confirmDelayMs ?? V4_CONFIRM_DELAY_MS;
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    this.confirmTimer = setTimeout(() => {
      this.confirmTimer = null;
      void this.runWhisperConfirm(audio, deliveredText);
    }, delayMs);
  }

  private async runWhisperConfirm(audio: Blob, deliveredText: string): Promise<void> {
    if (this.ended || this.failed) return;
    if (Date.now() - this.lastConfirmAt < V4_CONFIRM_MIN_GAP_MS) return;
    this.lastConfirmAt = Date.now();
    try {
      const form = new FormData();
      form.append("file", audio, "turn.webm");
      form.append("language", "auto");
      const res = await fetchWithTimeout(
        this.fetchFn,
        "/api/groq-transcribe",
        { method: "POST", body: form },
        V4_TRANSCRIBE_TIMEOUT_MS,
      );
      if (res === null || !res.ok) return;
      const data = (await res.json()) as { text?: string };
      const whisper = typeof data.text === "string" ? data.text.trim() : "";
      if (!whisper || !hasSpeechText(whisper)) return;
      if (!sameTurnText(whisper, deliveredText, this.sourceLang)) {
        this.callbacks.onDiagEvent?.(
          "quiet-note",
          `v4 whisper disagrees: live="${deliveredText.slice(0, 60)}" whisper="${whisper.slice(0, 60)}"`,
        );
      }
    } catch {
      /* confirmatory only — never fails the turn */
    }
  }

  // -- voice-over (device speechSynthesis, exactly as V3) --------

  private async voiceOver(text: string): Promise<void> {
    // Dec 4: the page mutes the mic while a voice-over plays —
    // the signal brackets the actual audio. The speechSynthesis
    // path stays non-blocking (the next turn's text must not wait
    // behind the utterance): its promise resolves when the
    // utterance actually ends, and that is what fires the end
    // signal.
    this.callbacks.onVoiceOverPlaying?.(true);
    this.setState("speaking");
    try {
      await this.voiceOverGated(text);
    } finally {
      this.callbacks.onVoiceOverPlaying?.(false);
      if (!this.ended && !this.failed) this.setState("listening");
    }
  }

  /** Hold the utterance until the peer pauses (>=300 ms of
   * silence) or the hold cap expires, then speak it with the
   * phone's own voices (V3's TTS — no Orpheus, no Gemini native
   * voice; that decision is still owed). */
  private async voiceOverGated(text: string): Promise<void> {
    const overrides = v4TestOverrides();
    const maxHoldMs = overrides.ttsMaxHoldMs ?? V4_TTS_MAX_HOLD_MS;
    const started = Date.now();
    while (!this.ended && !this.failed && Date.now() - started < maxHoldMs) {
      if (this.isSilentNow()) {
        await sleep(300);
        if (this.isSilentNow()) break;
      } else {
        await sleep(100);
      }
    }
    if (this.ended || this.failed) return;
    await speakWithSpeechSynthesis(text, this.targetLang);
  }

  // -- state ------------------------------------------------------

  private setState(state: V4State): void {
    if (this.state === state) return;
    this.state = state;
    try {
      this.callbacks.onStateChange(state);
    } catch {
      /* ignore */
    }
  }

  private setSttLeg(leg: V4SttLeg): void {
    if (this.lastSttLeg === leg) return;
    this.lastSttLeg = leg;
    try {
      this.callbacks.onSttLeg?.(leg);
    } catch {
      /* ignore */
    }
  }

  private setTranscribeLeg(leg: V4SttLeg): void {
    this.lastTranscribeLeg = leg;
    this.setSttLeg(leg);
    this.callbacks.onLegUsed?.("transcribe", leg);
  }

  private fail(kind: V4FailureKind, detail: string, step?: V4FailedStep): void {
    if (this.failed || this.ended) return;
    this.failed = true;
    this.stopCapture();
    this.stopStallWatchdog();
    if (this.liveReconnectTimer) {
      clearTimeout(this.liveReconnectTimer);
      this.liveReconnectTimer = null;
    }
    try {
      this.liveSession?.close();
    } catch {
      /* already closed */
    }
    this.liveSession = null;
    this.liveUp = false;
    this.setState("failed");
    this.callbacks.onDiagEvent?.("live-failed", `v4: ${detail}`);
    this.callbacks.onFailure(kind, step);
  }
}
