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
import { LANG_BCP47, asrLanguageCodes, hasSpeechText, isFillerOnly, languageLockViolation, sttResultUsableForPair, type Lang } from "./peer";
import type { DiagEngineEventKind } from "./call-diag";
import { speakWithSpeechSynthesis } from "./call-webspeech";
import type { CallLiveState } from "./call-live";
import {
  V4_SILENCE_RMS,
  V4_ALL_LEGS_502_COOLDOWN_MS,
  allLegs502,
  audioRms,
  chunkedProbeAllowed,
  isBleedSegment,
  resolveTurnText,
  routeSttLegs,
  shouldSendToOpenRouter,
  turnSpeechRms,
  AdaptiveSpeechGate,
  type V4SttLeg,
} from "./v4-routing";
import { tagStableSegment, hasRomanTeGuMarkers, type LidContextSegment } from "./v5-lid";
import {
  shouldSpeculate,
  speculativeMaxPerMin,
  SPEC_429_SHED_MS,
  FINAL_429_RETRY_DELAYS_MS,
  FINAL_SPEC_SHED_MS,
  speculativeBlockedReason,
  recordSpeculativeCall,
  resetSpeculativeTurn,
  newSpeculativeGateState,
  nextClause,
  unspokenRemainder,
  finalRevisesSpokenPrefix,
  newVoiceGateState,
  voiceGateSkip,
  voiceGateAdvanceSkipped,
  type VoiceGateState,
  createNdjsonEventParser,
  raceFirstSuccess,
  shouldCondenseVoiceQueue,
  joinVoiceTexts,
  voiceQueueNeedsRecovery,
  estimateUtteranceMs,
  VOICE_QUEUE_STALL_MS,
  type SpeculativeGateState,
  sharedFinalTranslateScheduler,
  final429DelayMs,
  parseRetryAfterMs,
  turnClosureAction,
} from "./v5-latency";
import { validateHeardText, validateTranslatedText } from "./validation-gateway";
import { engineTurnId, newEngineSessionEpoch, type EngineTurnMeta } from "./transcript-turns";
import { normalizeDisplayText, sameTurnText } from "./v4-normalize";
import { stripStrayTrailingToken } from "./translation-quality";
import { appendTranscriptionDelta, buildSttFormData, mergeInterimTranscript, TurnPcmBuffer, audioFilenameForMime, blobToWav16kBounded, captureWorkletSource, encodeWav16kMono, Pcm16kResampler } from "./stt-capture";
import { allLegsCooled, coolLeg, coolLegOnPlain502, isDeterministicShapeRefusal, isLegCooled, legCoolUntilMs, DETERMINISTIC_LEG_COOLDOWN_MS } from "./leg-cooldown";
import { classifyHeardRisk, turnAudioEvidence, rmsBucket, wordCount, type TurnAudioEvidence } from "./hallucination-guard";
// Dec 13 holding: WAV encode/decode+gain live in stt-capture
// (shared with the Groq engine); re-exported for existing tests.
export { audioFilenameForMime, blobToWav16k, blobToWav16kBounded, encodeWav16kMono } from "./stt-capture";
import {
  V5OutcomeLedger,
  V5TurnQueue,
  V5CommittedRegistry,
  V5_WATCHDOG,
  V5_DECODE_TIMEOUT_MS,
  classifyNoHeard,
  createV5TurnRecord,
  terminalLifecycleForOutcome,
  withTimeout,
  newLiveExhaustion,
  recordLiveFailure,
  recordLiveReprobeAttempt,
  recordLiveReprobeSuccess,
  type V5TurnOutcome,
  type V5TurnRecord,
  type V5PeerTranslationState,
  type V5TranslationState,
} from "./v5-outcome-ledger";

export type V4State = CallLiveState | "failed";
export type V4FailureKind = "no-key" | "rate-limited" | "unavailable" | "unsupported";
export type V4FailedStep = "transcribe" | "translate";
/** Per-turn state machine (QUALITY-BAR item 16's "please wait"
 * pill is driven by the page from the transcript turns; this is
 * the engine's own explicit event stream for diagnostics + tests). */
export type V4TurnState = "listening" | "transcribing" | "translating" | "speaking" | "done";

export interface V4SessionCallbacks {
  /** Dec 9: the 3rd argument carries the engine turn id (+ LID
   * language / rms / same-language flag) so the page attaches
   * the patch BY ID instead of FIFO. Id-less writers (Web
   * Speech) omit it and keep the FIFO fallback. */
  onHeardText(text: string, isFinal: boolean, meta?: EngineTurnMeta): void;
  onTranslatedText(text: string, isFinal: boolean, meta?: EngineTurnMeta): void;
  onFailure(kind: V4FailureKind, step?: V4FailedStep): void;
  onStateChange(state: V4State): void;
  onInterrupted?(): void;
  onTurnPlayed?(text: string): void;
  /** QA Dec 13 D1: played text for echo registration at
   * translated-final / clause audible start — onTurnPlayed
   * fires only when the utterance ENDS, too late for an echo
   * final during a long voice-over. Idempotent page-side. */
  onVoiceOverText?(text: string): void;
  /** Dec 26 fix round 2: speak-gate claim at the voice-over
   * boundary. Return false when another path (conference
   * fan-out) already claimed this utterance's voice — the part
   * is not spoken. Clause parts of one turn claim under the
   * same turn id and continue. */
  onVoiceClaim?(text: string, turnId?: string): boolean;
  /** TTS produced no audio: release the gate claim so the
   * other path can still speak — never consume it forever. */
  onVoiceClaimRelease?(text: string, turnId?: string): void;
  /** QA Dec 13 D4: audible utterance sounding (synth onStart /
   * utterance end), narrower than onVoiceOverPlaying (which
   * brackets queue + pause-gate hold + drain). */
  onAudiblePlayback?(playing: boolean): void;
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
  /** V5 Phase 3 (D2): a turn record was created at segmentation
   * — before any heard text exists — so the page watchdog can
   * watch turn records, not heard-finals. */
  onTurnRecord?(record: V5TurnRecord): void;
  /** V5 Phase 3 (D2): a turn reached a terminal outcome through
   * the outcome ledger. */
  onTurnOutcome?(turnId: string, outcome: V5TurnOutcome, detail?: string): void;
  /** V5 Phase 3 (D3): this session's per-peer translation state
   * changed through the single setter (every engine onFailure,
   * primary or not). */
  onTranslationState?(state: V5PeerTranslationState): void;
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
  /** V5 Phase 3 (§1.3 flag): when true, the V5 coordinator
   * behaviours are active — bounded turn queue with shedding,
   * live-exhausted slow re-probe, registry dedup (no time
   * expiry), turn records + outcome ledger surfaced per turn.
   * When false (default — V4 stays the fallback), the engine
   * runs the V4 path plus the fix-first patches (F-2 ledger
   * counting, F-3 bounded decode, F-4 failure flag, S2 finals
   * snapshot), which are V4 fixes, not V5 features. */
  v5Mode?: boolean;
  /** Dec 16 quota budgeting: live participant count. Speculation
   * is disabled at >=3 participants (finals own the shared
   * 10-RPM Groq budget); absent = 1:1 ration. */
  participantCount?: () => number;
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
/** Trailing silence that closes a turn (same VAD as Live/Groq).
 * Dec 11 latency-first cut 500 -> 350 ms; Dec 13 accent round
 * restores 500 ms: at natural conversational speed the user's
 * clause pauses split sentences into fragments ("words have
 * to be spoken slow for it to understand"), and a fragment of
 * a verb-final Hindi/Gujarati/Telugu sentence translates
 * badly. Speculative captions already show while speaking, so
 * the +150 ms final delay costs little; whole sentences are
 * worth more. The same value feeds the Live server VAD
 * (silenceDurationMs below, prefixPaddingMs 300 for onsets). */
export const V4_SILENCE_MS = 400; // Dec 20 both-sides slow: 500->400, dedupe merge protects split cards
/** Minimum audio in a turn — shorter blips are noise, not speech.
 * Dec 11: 1000 -> 600 ms so a short reply ("हाँ, ठीक है") flushes
 * on its silence instead of waiting out a full second. */
export const V4_MIN_TURN_MS = 600;
/** A turn is forced out at 15 s even if the speaker never pauses
 * (a long sentence was cut mid-thought at 10 s — Dec 3). */
export const V4_MAX_TURN_MS = 15000;
/** RMS below this is silence (same threshold as the page's remote
 * meter and the Groq session). */
export const V4_SILENCE_RMS_VALUE = V4_SILENCE_RMS;
/** V5 Phase 3 (D2, fix from the V5-D2 gate): the floor for
 * "some audio energy was present" in a turn. Digital silence
 * measures exactly 0 (the analyser reads a muted track); a
 * whisper or a far mic measures ~0.005–0.015. A turn below this
 * floor with no Live final is NO SPEECH (1/3 weight) — never
 * quiet speech. The floor matters because the recorder emits
 * blobs of encoded silence on a silent stream, so "blobs exist"
 * must never count as "audio was present": a silent room would
 * otherwise exhaust the full-weight budget in seconds on
 * silence-flush turns alone. */
export const V4_QUIET_SPEECH_MIN_RMS = 0.001;
/** V5 Phase 3 (S3): a Live connection that stays up at least
 * this long counts as a STABLE run — a later drop is an
 * isolated transient, and it clears the flap history before
 * the failure is recorded. A connection that dies sooner is a
 * flap: the failure accumulates toward `live-exhausted`
 * without reset. (The old code reset the failure count on
 * EVERY open, so a socket that opened then died 200 ms later
 * could flap forever and never exhaust — S3's exact scenario.) */
export const V4_LIVE_STABLE_MS = 10_000;
/** No Live final for a turn within this long of audio flowing
 * means the Live session is degraded — the turn falls through to
 * the chunked legs. */
export const V4_LIVE_WATCHDOG_MS = 8000;
/** Grace for a late Live final after the turn flushed (server
 * VAD endpointing lags the client silence flush). */
export const V4_LATE_FINAL_GRACE_MS = 400;
/** Dec 9 (phone-test #2, P1): the grace when NO Live partial
 * streamed for this turn at all — the model produced nothing
 * for it, so a final arriving inside the window is unlikely
 * and the 1.5 s mostly burns before the chunked legs run.
 * With a partial (the model IS transcribing this turn) the
 * full grace stands: the final is imminent.
 * Dec 11 latency-first: grace 1500 -> 700 ms with a partial,
 * 500 -> 250 ms without, poll 100 -> 50 ms. The speculative
 * translation of the partial is already on screen during the
 * grace, and a final straggling past 700 ms lands in the next
 * window's finals (existing behaviour) while the chunked race
 * (Groq Whisper || live-chunk) covers this turn — waiting
 * longer mostly burned time when Live was down (the Dec 11
 * phone test: gemini-transcribe DOWN, guest turn stuck). */
export const V4_LATE_FINAL_GRACE_NO_PARTIAL_MS = 150;
/** A translate fetch that hasn't answered in this long is
 * abandoned (the route bounds each leg at 4 s; B→D worst case is
 * 8 s + overhead). The page's 6 s lag watchdog + rescue take the
 * turn from there. */
export const V4_TRANSLATE_TIMEOUT_MS = 10_000;
/** A transcribe leg that hasn't answered in this long is
 * abandoned and the turn falls through. Dec 12 STT fix:
 * 8000 -> 6000 ms (measured warm legs: Groq ~1.0-1.3 s,
 * OpenRouter ~2.2-3.8 s, Gemini ~1.2-2.2 s on the Preview;
 * 6 s keeps >1.5x headroom over the slowest healthy leg
 * while bounding a hung leg's serial cost). */
export const V4_TRANSCRIBE_TIMEOUT_MS = 4500;
/** Dec 12 STT fix: how long a te/gu turn may wait for the
 * OpenRouter confirmatory correction before the Live final
 * stands and the turn delivers. The confirmatory leg used to
 * gate EVERY te/gu final for its full roundtrip (median
 * 4.2 s te in the Dec 8 bench; 3.6-3.8 s measured Dec 12 on
 * long turns; up to the 8 s leg timeout) — partials and the
 * speculative translation were on screen, but the final text
 * and voice waited. Now a correction that lands inside the
 * budget still wins (quality authority preserved when fast);
 * past it, display-first wins and the late correction is
 * discarded rather than re-opening a delivered turn. */
export const V4_CONFIRM_BUDGET_MS = 600; // Dec 13 parity: was 2000 — a host-only latency tax (guest en has no confirm leg); OpenRouter median >2s so it almost never won, it only delayed host finals
/** V5 Phase 3 (S1, §7.3): every decode/transcode await is
 * bounded — design value 5 s. A hung decode falls through to
 * the next STT leg with cause `dropped-decode-timeout`; the
 * hung decode's late completion is discarded
 * (generation-guarded). */
export const V4_DECODE_TIMEOUT_MS = V5_DECODE_TIMEOUT_MS;
/** V5 Phase 3 (§7.8): bounded turn queue per peer — 3 queued
 * turns in 1:1, 5 in group (kept from V4's caps). */
export const V4_QUEUE_CAP_1V1 = V5_WATCHDOG.queueCapOneToOne;
export const V4_QUEUE_CAP_GROUP = V5_WATCHDOG.queueCapGroup;
/** Consecutive un-mappable turn failures before the session gives
 * up (a single 500 / network blip must not kill the engine). */
export const V4_MAX_CONSECUTIVE_TURN_FAILURES = 3;
/** Voice-over pause gate: hold the spoken turn while the peer is
 * talking, up to this long, then play anyway. Dec 11
 * latency-first: 8000 -> 1500 ms, silence confirm 300 -> 150 ms
 * (V4_TTS_SILENCE_CONFIRM_MS). An 8 s hold meant the translation
 * voice trailed the conversation by a full exchange; 1.5 s still
 * avoids talking over the peer's next sentence start in the
 * common case, and clause TTS (first clause spoken as it
 * streams) needs the gate short or it gains nothing. */
export const V4_TTS_MAX_HOLD_MS = 1500;
/** Sustained silence that releases the voice-over hold gate. */
export const V4_TTS_SILENCE_CONFIRM_MS = 150;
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

/** AudioWorklet capture: shared anti-aliased decimation +
 * 20 ms frames (lib/stt-capture.ts, Dec 12 STT fix). */
const V4_CAPTURE_WORKLET = captureWorkletSource("v4-capture");

function v4TestOverrides(): {
  watchdogMs?: number;
  translateTimeoutMs?: number;
  silenceMs?: number;
  minTurnMs?: number;
  maxTurnMs?: number;
  ttsMaxHoldMs?: number;
  confirmDelayMs?: number;
  lateFinalGraceMs?: number;
  decodeTimeoutMs?: number;
  allLegs502CooldownMs?: number;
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
        v4DecodeTimeoutMs?: number;
        v4AllLegs502CooldownMs?: number;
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
    decodeTimeoutMs: hook.v4DecodeTimeoutMs,
    allLegs502CooldownMs: hook.v4AllLegs502CooldownMs,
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

/** fetchWithTimeout + an external abort signal (STT race loser
 * abort, streaming-translate deadline). Either abort wins. */
async function fetchWithTimeoutAndSignal(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response | null> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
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
    externalSignal?.removeEventListener("abort", onExternalAbort);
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
  /** V5 Phase 3 (§1.3 flag): V5 coordinator behaviours on/off. */
  private readonly v5Mode: boolean;
  private readonly participantCountFn: (() => number) | null;

  private state: V4State = "connecting";
  private ended = false;
  private failed = false;

  /** Client-side Live session (the streaming primary). Null while
   * connecting, reconnecting, or degraded to chunked legs. */
  private liveSession: V4LiveSessionLike | null = null;
  private liveUp = false;
  /** The Live session is degraded (no finals within the watchdog)
   * — turns run on the chunked legs until it recovers.
   * V5 Phase 3 (S3): `liveDegraded` is NO LONGER a watchdog-off
   * switch — the stall watchdog stays on and watches the serving
   * legs. It survives only as a leg-health label. */
  private liveDegraded = false;
  private liveReconnects = 0;
  /** V5 Phase 3 (S3): when the current Live connection opened
   * — a drop after a stable run clears the flap history (see
   * V4_LIVE_STABLE_MS); null while Live is down. */
  private liveOpenedAtMs: number | null = null;
  /** V5 Phase 3 (S3): proves a re-probed connection stable —
   * fires V4_LIVE_STABLE_MS after an open while exhausted and
   * clears the exhaustion only if Live is still up then.
   * Cleared on any drop (a flap never proves stable). */
  private liveStabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private liveReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private lastLiveMessageAt = 0;
  private lastLiveFinalAt = 0;
  private lastAudioFlowAt = 0;
  private lastPcmRms = 0;
  private lastPcmRmsAt = 0;
  /** V5 Phase 3 (S3): live-exhaustion state machine — on the 3rd
   * Live failure the engine enters `live-exhausted`: Live is not
   * retried immediately, the chunked legs serve, and a slow
   * re-probe runs once per 60 s (single attempt, no budget reset
   * on failure). */
  private liveExhaustion = newLiveExhaustion();
  private liveReprobeTimer: ReturnType<typeof setTimeout> | null = null;
  /** V5 Phase 3 (D3): this session's per-peer translation state,
   * set through the single setter by EVERY engine onFailure —
   * V4, Groq, Web Speech, primary or not. `chainDead` is retired
   * as a concept; this state + cause + failedAt replaces it. */
  private translationState: V5PeerTranslationState = {
    state: "unknown",
    cause: null,
    failedAt: null,
    engine: "v4",
  };

  /** V5 Phase 3 (D2): the outcome ledger — every terminal turn
   * outcome is classified and every `dropped-*` increments the
   * weighted consecutive-failure counter. */
  private ledger = new V5OutcomeLedger();
  /** V5 Phase 3 (D2/§5): turn records, created at segmentation
   * (before heard text exists), keyed by turn id. */
  private turnRecords = new Map<string, V5TurnRecord>();
  /** V5 Phase 3 (§7.8): bounded turn queue — turns are pumped
   * sequentially; the oldest unstarted turn is shed as
   * `dropped-queue-shed` when the cap is exceeded. */
  private turnQueue = new V5TurnQueue<{
    audio: Blob;
    turnRms: number;
    liveFinals: LiveFinalEntry[];
    livePartial: string;
    record: V5TurnRecord;
  }>(V5_WATCHDOG.queueCapOneToOne);
  private queueProcessing = false;
  /** Dec 9 (P1): turns whose STT is being rescued from the
   * queue right now (bounded-wait rescue) — never rescue the
   * same turn twice, and never while it is already rescued. */
  private rescueInFlight = new Set<string>();
  /** Dec 9 (P1): last bounded-wait rescue attempt per turn
   * (ms epoch) — a turn left queued (chunked legs cooling
   * down) is not re-probed every watchdog tick. */
  private rescueAttemptedAt = new Map<string, number>();
  /** Dec 9 (P1): voice-overs serialize through this chain —
   * the rescue path can deliver a turn while the head turn is
   * still speaking, and two concurrent speechSynthesis
   * utterances would bracket the mic-mute signal wrong
   * (the first end unmutes the mic while the second still
   * plays). STT + translate run concurrently; speech does not. */
  private voiceOverChain: Promise<void> = Promise.resolve();
  /** Dec 10 (phone-test-3, Item 1): ordered voice-over queue
   * for the detached translate tail — translation completes out
   * of order once it leaves the serial pump, but speech must
   * still play in turn order (turn-record sequenceNumber).
   * A detached task either enqueues its translation (to speak)
   * or skips its sequence (failed / same-language / speak off)
   * — every sequence is eventually enqueued or skipped, so the
   * drain can never wedge on a missing turn. The drain only
   * speaks the lowest outstanding sequence; a later turn waits
   * for its predecessors. Dec 11 fix round (D1): the gate is
   * INITIALISED here, at session construction, to sequence 1
   * (turnSeq starts at 0, first record is seq 1) — the old
   * lazy init let a silent seq2 terminating while seq1 still
   * translated jump the gate past seq1 and orphan its voice
   * forever. A skip now only RECORDS the sequence; the drain
   * advances past it when the gate reaches it. */
  private voiceGate: VoiceGateState = newVoiceGateState(1);
  /** Dec 11 hold round + fix round 2 (D2): last voice-queue
   * PROGRESS — utterance completion only (part spoken, entry
   * closed). Enqueues are arrivals and must NEVER reset this
   * clock: a wedged drain with finals arriving every <15 s (a
   * normal fast exchange) masked the watchdog indefinitely.
   * Host voice stopped minutes into a call while text kept
   * landing: a wedged utterance/gate must recover, never
   * silently queue. */
  private lastVoiceProgressAt = Date.now();
  /** Dec 11 hold fix round 2 (D2): the utterance in flight right
   * now and its expected duration — a legitimate long utterance
   * (incl. a condensed joined one) is exempt from recovery
   * until expected + stall has passed. */
  private voiceInFlight: { startedAt: number; expectedMs: number; token: number } | null = null;
  private voiceInFlightToken = 0;
  /** Recovery cooldown: one recovery action per stall window —
   * never re-cancel the synth every tick (that could kill a
   * user-triggered Repeat/hello sharing the synth). */
  private lastVoiceRecoveryAt = 0;
  /** Resolves the in-flight voiceOver race on watchdog recovery
   * (iOS cancel often never fires onend, so cancelling alone
   * would leave the single drain awaited until the safety
   * timeout). The drain itself is NEVER force-unlocked — a
   * second concurrent drain double-speaks. */
  private voiceRecoveryResolve: (() => void) | null = null;
  private voiceOverPending = new Map<
    number,
    {
      /** Clause parts waiting to speak, in order (Dec 11 clause
       * TTS: the first clause enqueues while the translation is
       * still streaming; the remainder appends at final). */
      parts: string[];
      /** True once the final remainder (or a skip/failure) has
       * closed the entry — no more parts will arrive. */
      complete: boolean;
      /** True once the first part started speaking (later parts
       * skip the pause gate — they are the same utterance). */
      started: boolean;
      /** True once a part actually claimed + spoke (gate
       * suppression leaves this false, so onPlayed does not
       * count a voice that never sounded here). */
      voiced: boolean;
      turnId: string;
      ttsStarted: number;
      onPlayed: ((voiced: boolean) => void) | null;
    }
  >();
  private voiceOverDraining = false;
  /** Dec 10 (phone-test-3, Item 1): turns whose heard text the
   * engine has already delivered (by pump or by rescue) — the
   * second deliverer is a no-op. Without this, a rescued head
   * turn would be delivered twice: once by the rescue, once
   * when the pump's own resolveHeard returns. */
  private heardDelivered = new Set<string>();
  /** Dec 10 (phone-test-3, Item 1): the turn the serial pump is
   * processing RIGHT NOW (dequeued, so the queued-turn rescue
   * cannot see it). The stall watchdog rescues it too when it
   * has been open past the 6 s threshold — a head turn stuck in
   * chunked STT (grace + 3 legs x 8 s) no longer blocks every
   * later turn for up to ~24 s. */
  private activePumpTurn: {
    turnId: string;
    createdAt: number;
    payload: {
      audio: Blob;
      turnRms: number;
      liveFinals: LiveFinalEntry[];
      livePartial: string;
      record: V5TurnRecord;
    };
  } | null = null;
  /** Dec 10 (phone-test-3, Item 2): end() resolves this — a
   * voice-over awaiting its utterance (or the hold gate) is
   * released at once instead of waiting out speechSynthesis'
   * up-to-60 s safety timeout. Without it, ending a session
   * mid-utterance left the page's voice-over source set (mic
   * muted) until the safety timeout fired — the "voice is not
   * enabled" window after switching back to Original voice. */
  private endResolve: (() => void) | null = null;
  private endPromise: Promise<void>;
  /** V5 Phase 3 (§4.5 D1–D3): committed-text registry — dedup by
   * segment identity + canonical text, no time expiry within a
   * conversation; failed turns arm dedup. Active in v5Mode; V4
   * mode keeps the proven 10 s last-delivered comparison. */
  private committedRegistry = new V5CommittedRegistry();
  private committedCanonicals = new Set<string>();
  private otherSpeechSinceLastCommit: string | null = null;
  /** V5 Phase 3 (S2): recorder health is a counted
   * `capture-degraded` signal, not a quiet note. */
  private captureDegradedCount = 0;
  /** V5 Phase 3 (§7.7): last terminal turn event, for the
   * watchdog's turn-record watch. */
  private lastTurnTerminalAt = 0;
  /** V5 Phase 3 (§7.7): the last turn id the stall watchdog
   * fired `stall-detected` for — the watchdog fires once per
   * open turn, never once per second. */
  private lastStallNotedTurnId: string | null = null;
  /** V5 Phase 3 (D1): moderated gates as recipient state on the
   * session (enforced by the coordinator's queue/mic rules via
   * the page applicator; the engine honours
   * `uninterruptiblePlayback` in its voice-over hold gate). */
  private remoteInputAllowed = true;
  private uninterruptiblePlayback = false;

  private captureNode: AudioWorkletNode | ScriptProcessorNode | null = null;
  private captureSource: MediaStreamAudioSourceNode | null = null;
  private pcmBuffer: Int16Array[] = [];
  private recorder: MediaRecorder | null = null;
  private recorderMime = "";
  private analyser: AnalyserNode | null = null;
  private analyserSource: MediaStreamAudioSourceNode | null = null;
  private analyserData: Float32Array | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  /** Blobs of the turn currently accumulating. */
  private turnBlobs: Blob[] = [];
  private turnStartedAt = 0;
  private silentMs = 0;
  /** Astra Dec 20 bounded closure: last interim-text progress
   * in this window (checkpoint/no-progress flush, tick below). */
  private lastInterimProgressAt = 0;
  private lastInterimProgressText = "";
  /** RMS samples (one per 100 ms tick) for the current turn — the
   * silence gate reads the turn's energy, not a single instant. */
  private turnRmsSamples: number[] = [];
  /** Live finals accumulated during the current turn window. */
  private liveFinals: LiveFinalEntry[] = [];
  /** Latest Live partial (interim) for the current turn. */
  private livePartial = "";
  private turnSeq = 0;
  /** Dec 11 hold fix round 2 (D1): per-session-instance epoch
   * namespacing every turn id this session mints
   * (`v4-<epoch>-N`). A Retry/failover restart is a new session
   * with a new epoch, so its seq-1 turn can never collide with
   * the previous session's finals still in the transcript. */
  private readonly turnEpoch = newEngineSessionEpoch();
  private turnIdForSeq(seq: number): string {
    return engineTurnId("v4", this.turnEpoch, seq);
  }
  /** Dec 11 hold fix round 2 (D6): monotonic patch freshness
   * sequence. Speculative patches capture it at request start;
   * streaming/heard patches at emission — so a slow speculative
   * result is provably older than fresher streaming text. */
  private patchSeqCounter = 0;
  private nextPatchSeq(): number {
    return ++this.patchSeqCounter;
  }
  private processedTurns = 0;
  /** Consecutive dropped turns (integer count — the weighted
   * budget lives in the ledger; see debug().ledger). Kept so
   * existing diagnostics readers keep working. */
  private consecutiveTurnFailures = 0;
  private lastSttLeg: V4SttLeg = "live";
  private lastTranscribeLeg: V4SttLeg | null = null;
  private lastTranslateLeg: string | null = null;
  private recentContext: string[] = [];
  /** Dec 11 (E): both-sides conversation context pushed by the
   * page on turn final (precomputed, off the critical path).
   * Preferred over the own-direction recentContext when set. */
  private conversationContext: string[] | null = null;
  /** Dec 11 (A/G): the turn id pre-assigned to the accumulation
   * window currently streaming partials, so interim heard +
   * speculative translated patches attach BY ID to the same page
   * turn the final will land on. flushTurn consumes it. */
  private pendingTurnId: string | null = null;
  /** Dec 11 (A): speculative partial-translation gate + the one
   * in-flight speculative call (abort/supersede stale). */
  private specGate: SpeculativeGateState = newSpeculativeGateState();
  private specInFlight: { turnId: string; text: string; abort: () => void } | null = null;
  private latestInterim: { turnId: string; text: string; detectedLang: Lang | null; codeSwitch: boolean } | null = null;
  /** Dec 11 (G): interim LID cache — tagStableSegment is pure and
   * fast, but partials can arrive many times a second; recompute
   * at most every 300 ms or when the word count moves by >=2. */
  private interimLid: { atMs: number; words: number; lang: Lang | null; codeSwitch: boolean } | null = null;
  /** Turns whose translated FINAL already emitted — a late
   * speculative result for one of these is dropped, never
   * written over the final. */
  private translatedFinalIds = new Set<string>();
  /** Dec 13 holding: turns whose speculative translation was
   * EMITTED (user-visible). Their final must never be guard-
   * dropped (bleed/hallucination) — shown text holds. */
  private speculativeShownIds = new Set<string>();
  /** Dec 13 holding: chunked legs that answered a deterministic
   * upstream 400 (request shape) — cooled per-leg so the same
   * shape is not re-burned every turn; other legs still run. */
  /** Dec 13 parity: cooldowns persist in lib/leg-cooldown
   * (module + localStorage) — an engine restart must not
   * re-probe a deterministic-400 leg. Names: v4:<leg>. */
  private speechGate = new AdaptiveSpeechGate();
  /** Dec 17 hallucination round: per-turn audio evidence
   * (speechMs / peak) measured at flush, read by the guard in
   * deliverHeardTurn — stock phrases in the ambient band must
   * corroborate even above the adaptive gate (room gzse79). */
  private turnEvidence = new Map<string, TurnAudioEvidence>();
  private interimWithheldTurnId: string | null = null;
  private turnPcm = new TurnPcmBuffer();
  private turnHadSpeech = false;
  private liveResumptionHandle: string | null = null;
  private liveConnectAttempts = 0;
  private liveOutputText = "";
  /** Dec 13 parity QA D3: modelTurn token text accumulates
   * separately from outputTranscription (preferring the
   * latter as fallback) so the two never double-count. */
  private liveModelText = "";
  /** The fallback (output/model) text currently shown as the
   * live partial, so a later output delta updates it and a
   * real input partial/final replaces it. */
  private liveFallbackPartial = "";
  /** Dec 13 parity QA D4: per-attempt refusal tracking. A
   * refused resumption handle / priming / output-transcription
   * setup can surface as an async close/error AFTER connect
   * resolves, not only as a connect throw. */
  private liveAttemptSeq = 0;
  private liveAttemptHadExtras = false;
  private liveAttemptSetupComplete = false;
  private liveAttemptSawContent = false;
  private liveAttemptDropHandled = false;
  private livePlainRetryDone = false;
  private liveAttemptPresentedHandle = false;
  /** Set when a setup with no handle presented was refused:
   * outputAudioTranscription (or priming) is the suspect —
   * stop offering it for this session instead of cycling
   * refuse->plain->drop->refuse. */
  private liveOutputTranscriptionRefused = false;
  /** Set by transcribeChunked when no leg could even be
   * attempted (all cooled / decode dead) — dead fallback. */
  private lastChunkedUnavailable = false;
  /** Dec 11 fix round (D7): turns whose FINAL translation has
   * STARTED (streaming interim may already be on screen). A
   * stale speculative result for one of these is dropped —
   * before this it could overwrite the streaming final's
   * interim with an older partial's translation. */
  private finalTranslateStartedIds = new Set<string>();
  /** Last delivered heard text (raw — compared with
   * sameTurnText(), spelling + digit normalisation) + when —
   * the 10 s dedup (Dec 6): the same sentence from the same
   * speaker within 10 s is a repeat delivery, dropped line +
   * voice. */
  private lastDeliveredHeard: { raw: string; at: number } | null = null;
  private lastConfirmAt = 0;
  private confirmTimer: ReturnType<typeof setTimeout> | null = null;
  /** Dec 9 (V5 seamless fix): rolling LID context (last 10
   * committed segments) — the caller-owned window
   * tagStableSegment scores against. Memory-only, never logged. */
  private lidPriorSegments: LidContextSegment[] = [];
  /** Dec 9: chunked-STT backoff — when every chunked leg 502s
   * on one turn, the legs cool down until this time (ms epoch)
   * instead of being re-probed turn after turn (the Dec 9 loop
   * burned ≥11 mints vs 2 planned). */
  private chunked502CoolUntilMs: number | null = null;
  private allLegs502Turns = 0;
  /** Dec 9: the last session failure happened while the
   * chunked legs were cooling down after all-502 — the page
   * reads this before clearing the record and floors the
   * retry delay at 60 s, so a dead upstream does not mint on
   * every retry. */
  private lastFailureAll502 = false;

  constructor(opts: CallV4SessionOpts) {
    this.endPromise = new Promise<void>((resolve) => {
      this.endResolve = resolve;
    });
    this.inputStream = opts.inputStream;
    this.audioCtx = opts.audioCtx;
    this.sourceLang = opts.sourceLang;
    this.targetLang = opts.targetLang;
    this.speakTranslation = opts.speakTranslation;
    this.callbacks = opts.callbacks;
    this.fetchFn = opts.fetchFn ?? fetch.bind(window);
    this.liveTransport = opts.liveTransport ?? null;
    this.v5Mode = opts.v5Mode ?? false;
    this.participantCountFn = opts.participantCount ?? null;
    // V4 mode keeps the unbounded (process-chain) queue behaviour
    // — the cap + shedding are V5 coordinator behaviours (§7.8).
    if (!this.v5Mode) this.turnQueue.setCap(Number.MAX_SAFE_INTEGER);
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

  /** Dec 11 (E): page-pushed both-sides context (last ~4 turns,
   * speaker-tagged). Optional setter — engines without it keep
   * their own recentContext. */
  setConversationContext(lines: string[]): void {
    this.conversationContext = lines.length > 0 ? [...lines] : null;
  }

  private effectiveContext(): string[] {
    return this.conversationContext ?? this.recentContext;
  }

  setSpeakTranslation(v: boolean): void {
    this.speakTranslation = v;
  }

  /** V5 Phase 3 (D1): moderated gates are recipient state — the
   * page applicator sets them here so the engine honours them
   * (uninterruptible voice-over skips the hold gate; the input
   * gate is enforced by the coordinator's queue rules). */
  setRemoteInputAllowed(v: boolean): void {
    this.remoteInputAllowed = v;
  }

  setUninterruptiblePlayback(v: boolean): void {
    this.uninterruptiblePlayback = v;
  }

  /** V5 Phase 3 (§7.8): queue cap for this peer — 3 in 1:1, 5 in
   * group. Only applied in v5Mode; V4 mode keeps the unbounded
   * (process-chain) behaviour. */
  setQueueCap(cap: number): void {
    this.turnQueue.setCap(cap);
  }

  /** V5 Phase 3 (D3): the SINGLE setter for this session's
   * per-peer translation state. Every engine onFailure — V4,
   * Groq, Web Speech, primary or not — sets state through this
   * setter (the page calls it; the engine calls it from
   * fail()). The `isPrimary` gate is deleted: a non-primary
   * peer's death is a per-peer failure with a per-peer flag. */
  setTranslationState(state: V5TranslationState, cause: string | null, engine?: string): void {
    this.translationState = {
      state,
      cause,
      failedAt: state === "live" ? null : Date.now(),
      engine: engine ?? this.translationState.engine,
    };
    try {
      this.callbacks.onTranslationState?.({ ...this.translationState });
    } catch {
      /* ignore */
    }
  }

  getTranslationState(): V5PeerTranslationState {
    return { ...this.translationState };
  }

  getLedgerSnapshot(): ReturnType<V5OutcomeLedger["snapshot"]> {
    return this.ledger.snapshot();
  }

  /** Dec 9: whether the last session failure happened while the
   * chunked STT legs were cooling down after all-502. The page
   * reads this in onFailure (before clearing rec.v4) to back
   * the retry delay off instead of minting again at once. */
  wasLastFailureAll502(): boolean {
    return this.lastFailureAll502;
  }

  /** Dec 9: whether the chunked STT legs are cooling down after
   * an all-502 turn (no provider calls until the window ends). */
  isChunkedCoolingDown(nowMs = Date.now()): boolean {
    return isLegCooled("v4:chunked-all", nowMs) || !chunkedProbeAllowed(this.chunked502CoolUntilMs, nowMs);
  }

  getTurnRecord(turnId: string): V5TurnRecord | undefined {
    return this.turnRecords.get(turnId);
  }

  /** Test-only: fail the session as if the engine died (D3-T
   * kill-V4 gate). The page never calls this. */
  killForTest(kind: V4FailureKind = "unavailable", detail = "killed by test"): void {
    this.fail(kind, detail, "transcribe");
  }

  end(_reason: string): void {
    if (this.ended) return;
    this.ended = true;
    // Dec 10 (Item 2): release any voice-over awaiting its
    // utterance — the finally in voiceOver() fires
    // onVoiceOverPlaying(false) + releases the chain at once,
    // so the page's mic-mute bracket cannot outlive the session.
    // Also release any detached translate task waiting on its
    // voice-over sequence turn.
    this.endResolve?.();
    this.specInFlight?.abort();
    this.specInFlight = null;
    this.voiceOverPending.clear();
    this.voiceGate.skipped.clear();
    this.stopCapture();
    this.stopStallWatchdog();
    if (this.liveReconnectTimer) {
      clearTimeout(this.liveReconnectTimer);
      this.liveReconnectTimer = null;
    }
    if (this.liveReprobeTimer) {
      clearTimeout(this.liveReprobeTimer);
      this.liveReprobeTimer = null;
    }
    if (this.liveStabilityTimer) {
      clearTimeout(this.liveStabilityTimer);
      this.liveStabilityTimer = null;
    }
    if (this.confirmTimer) {
      clearTimeout(this.confirmTimer);
      this.confirmTimer = null;
    }
    this.queueProcessing = false;
    // Every still-open turn record reaches a terminal state —
    // no stranded turns when a call ends mid-turn.
    for (const record of this.turnRecords.values()) {
      if (record.outcome === null) {
        this.terminateTurn(record, "dropped-stale", "call ended before the turn completed");
      }
    }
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
    const ledger = this.ledger.snapshot();
    const queue = this.turnQueue.snapshot();
    const oldestOpen = this.oldestOpenTurnRecord();
    const reProbeInSec =
      this.liveExhaustion.reProbeAtMs !== null
        ? Math.max(0, Math.ceil((this.liveExhaustion.reProbeAtMs - Date.now()) / 1000))
        : null;
    // Stage waits across finished turn records: the §7.8 metric
    // proving STT of turn N+1 proceeds while turn N's voice-over
    // plays is the stt wait staying ~0 while tts waits are long.
    const finished = [...this.turnRecords.values()].filter((r) => r.outcome !== null);
    const sttWaits = finished.map((r) => r.stageWaits.sttMs ?? 0);
    const ttsWaits = finished.map((r) => r.stageWaits.ttsMs ?? 0);
    const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
    return {
      state: this.state,
      v5Mode: this.v5Mode,
      sourceLang: this.sourceLang,
      targetLang: this.targetLang,
      speakTranslation: this.speakTranslation,
      sttLeg: this.lastSttLeg,
      liveUp: this.liveUp,
      liveDegraded: this.liveDegraded,
      liveExhausted: this.liveExhaustion.health === "exhausted",
      liveHealth: this.liveExhaustion.health,
      liveFailures: this.liveExhaustion.failures,
      reProbeInSec,
      reProbesAttempted: this.liveExhaustion.reProbesAttempted,
      translationState: this.translationState.state,
      translationCause: this.translationState.cause,
      translationFailedAt: this.translationState.failedAt,
      liveReconnects: this.liveReconnects,
      turnAgeMs: this.turnStartedAt ? Date.now() - this.turnStartedAt : 0,
      silentMs: this.silentMs,
      processedTurns: this.processedTurns,
      consecutiveTurnFailures: this.consecutiveTurnFailures,
      ledger,
      queueDepth: queue.depth,
      queueShed: queue.shed,
      queueOldestTurnAgeMs: queue.oldestTurnAgeMs,
      captureDegraded: this.captureDegradedCount,
      openTurnAgeMs: oldestOpen !== null ? Date.now() - oldestOpen.createdAt : null,
      stageWaitsAvgMs: { sttMs: avg(sttWaits), ttsMs: avg(ttsWaits) },
      remoteInputAllowed: this.remoteInputAllowed,
      uninterruptiblePlayback: this.uninterruptiblePlayback,
      chunked502CoolingDown: this.isChunkedCoolingDown(),
      speechGateThreshold: this.speechGate.threshold,
      speechGateNoiseFloor: this.speechGate.noiseFloor,
      liveResumptionHandle: this.liveResumptionHandle !== null,
      chunked502CoolUntilMs: this.chunked502CoolUntilMs,
      allLegs502Turns: this.allLegs502Turns,
      lastFailureAll502: this.lastFailureAll502,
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
   * (languageCodes: selected-first candidates (Dec 13 accent round; bare [] auto-detect misheard accented HI/GU as other languages),
   * §16.2), server VAD 500 ms, interim + final inputTranscription
   * both read. Unlike the dialogue Live session (lib/call-live.ts)
   * there is NO resumption handle to keep: turns are independent,
   * so a reconnect is always fresh with a new token.
   *
   * Dec 9 (V5 seamless fix) — LIVE LANGUAGE DECISION: auto-detect
   * is KEPT, pinning to the speaker's declared language is NOT
   * applied. Test-backed rationale: pinning did not rescue te
   * (§16.2: 0.433 pinned vs 0.445 auto), and a pinned session
   * mis-transcribes a speaker who switches language mid-call.
   * Correctness now comes from labelling, not pinning: every
   * turn is LID-tagged (processTurn) and the feed label reads
   * the turn's DETECTED language, never rec.lang. Do not regress
   * te/gu by re-pinning here.
   *
   * STUB-PROVEN ONLY (see header): no real token has ever been
   * minted from this VM. The Playwright V4 spec drives this
   * through __CALL_V4_TEST__.connect.
   */
  /** Dec 13 parity QA D1: the one Live-healthy predicate every
   * budget site must consult. */
  private liveHealthy(): boolean {
    return this.liveUp && !this.liveDegraded;
  }

  private participantCount(): number {
    try {
      const n = this.participantCountFn?.();
      return typeof n === "number" && n >= 1 ? n : 2;
    } catch {
      return 2;
    }
  }

  /** Dec 16: first 429 of ANY kind sheds speculation device-wide
   * (shared persistent cooldown — every engine on this phone,
   * and after reload) for 60 s. Finals keep the whole budget. */
  private shedSpeculative(reason: string, ms: number = SPEC_429_SHED_MS): void {
    const alreadyShed = this.speculativeShed();
    coolLeg("speculative-translate", ms);
    this.specGate.shedUntilMs = Math.max(this.specGate.shedUntilMs, Date.now() + ms);
    this.specInFlight?.abort();
    this.specInFlight = null;
    if (!alreadyShed) {
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `v4 speculative shed ${Math.round(ms / 1000)}s (${reason}) — finals keep the quota budget`,
      );
    }
  }

  private speculativeShed(): boolean {
    return Date.now() < this.specGate.shedUntilMs || isLegCooled("speculative-translate");
  }

  private async connectLive(plain = false): Promise<void> {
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
    // Dec 13 parity (Gemini hold): keep the session-resumption
    // handle and present it on reconnect so the server-side
    // context survives a socket drop; when no handle exists
    // (first connect / expired), prime the fresh session with
    // the recent both-sides context in the setup instruction.
    // The client transcript store stays the source of truth —
    // Gemini holds model context, never the held rows.
    this.liveConnectAttempts++;
    const attempt = ++this.liveAttemptSeq;
    const primingContext = plain ? [] : this.effectiveContext().slice(-4);
    const presentedHandle = plain ? null : this.liveResumptionHandle;
    // Extras = anything a setup refusal could be about: the
    // resumption handle, context priming, and (Dec 13 parity
    // QA D3) outputAudioTranscription, without which
    // outputTranscription deltas never arrive. A plain retry
    // drops all three; sessionResumption:{} still asks the
    // server for a fresh handle.
    this.liveAttemptPresentedHandle = presentedHandle !== null;
    this.liveAttemptHadExtras =
      presentedHandle !== null ||
      primingContext.length > 0 ||
      (!plain && !this.liveOutputTranscriptionRefused);
    this.liveAttemptSetupComplete = false;
    this.liveAttemptSawContent = false;
    this.liveAttemptDropHandled = false;
    const config: Record<string, unknown> = {
      responseModalities: ["TEXT"],
      sessionResumption: presentedHandle ? { handle: presentedHandle } : {},
      ...(primingContext.length > 0 && !presentedHandle
        ? {
            systemInstruction:
              "Transcribe the speaker exactly as spoken, preserving code-mixed words. " +
              `Recent conversation for context only (do not transcribe or repeat it): ${primingContext.join(" | ").slice(0, 600)}`,
          }
        : {}),
      inputAudioTranscription: { languageCodes: asrLanguageCodes(this.sourceLang, [this.sourceLang, this.targetLang]) },
      ...(plain || this.liveOutputTranscriptionRefused
        ? {}
        : { outputAudioTranscription: {} }),
      realtimeInputConfig: {
        automaticActivityDetection: {
          startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
          endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
          prefixPaddingMs: 300, // onset padding retained (QA Dec20: not a latency knob)
          silenceDurationMs: V4_SILENCE_MS,
        },
      },
    };
    const callbacks = {
      onopen: () => {
        if (attempt !== this.liveAttemptSeq) return;
        this.liveUp = true;
        this.liveDegraded = false;
        this.liveReconnects = 0;
        this.liveOpenedAtMs = Date.now();
        // V5 Phase 3 (S3): OPENING is not succeeding — a socket
        // that opens then dies 200 ms later is a flap, and the
        // old code cleared the exhaustion on every open, so the
        // 4th connect (the re-probe) would clear `live-exhausted`
        // and the engine would flap-reconnect instead of staying
        // exhausted. Exhaustion clears ONLY when the (re-probed)
        // connection proves STABLE — up for V4_LIVE_STABLE_MS
        // (timer below) — or when a later drop proves it had a
        // stable run (see handleLiveDrop). The machine's rule
        // stands: re-probe SUCCESS is the only way back to `up`.
        if (this.liveExhaustion.health === "exhausted") {
          if (this.liveStabilityTimer) clearTimeout(this.liveStabilityTimer);
          this.liveStabilityTimer = setTimeout(() => {
            this.liveStabilityTimer = null;
            if (this.ended || this.failed) return;
            if (!this.liveUp || this.liveOpenedAtMs === null) return;
            if (this.liveExhaustion.health !== "exhausted") return;
            this.liveExhaustion = recordLiveReprobeSuccess(this.liveExhaustion);
            this.callbacks.onDiagEvent?.(
              "quiet-note",
              "v4 live re-probe succeeded — Live restored as primary",
            );
          }, V4_LIVE_STABLE_MS);
        }
        this.lastLiveMessageAt = Date.now();
        this.setSttLeg("live");
        this.flushPcmBuffer();
        this.callbacks.onDiagEvent?.(
          "quiet-note",
          `v4 live session open src=${this.sourceLang} tgt=${this.targetLang}`,
        );
      },
      onmessage: (msg: unknown) => {
        if (attempt !== this.liveAttemptSeq) return;
        this.handleLiveMessage(msg);
      },
      onerror: () => {
        if (this.ended || this.failed || attempt !== this.liveAttemptSeq) return;
        this.handleLiveSocketEnd("error");
      },
      onclose: (e: unknown) => {
        if (this.ended || this.failed || attempt !== this.liveAttemptSeq) return;
        const code = (e as { code?: unknown } | null)?.code;
        this.callbacks.onDiagEvent?.(
          "live-close",
          `v4 live close code=${typeof code === "number" ? code : "?"}`,
        );
        this.handleLiveSocketEnd("close");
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
      // A dead resumption handle (1008 session-not-found) or a
      // setup that refuses priming/output-transcription must
      // not strand Live: drop the handle and retry ONCE plain
      // (no handle, no priming, no outputAudioTranscription).
      if (!plain && !this.livePlainRetryDone) {
        this.livePlainRetryDone = true;
        if (!this.liveAttemptPresentedHandle) {
          this.liveOutputTranscriptionRefused = true;
        }
        const hadHandle = this.liveResumptionHandle !== null;
        this.liveResumptionHandle = null;
        this.callbacks.onDiagEvent?.(
          "quiet-note",
          hadHandle
            ? "v4 live resumption handle refused on connect — retrying plain"
            : "v4 live setup refused on connect — retrying plain",
        );
        await this.connectLive(true);
        return;
      }
      this.handleLiveDrop("connect-failed");
    }
  }

  /**
   * Dec 13 parity QA D4: socket error/close routing. A setup
   * refusal (dead handle / priming / output-transcription)
   * often surfaces HERE, after connect resolved — the old code
   * sent it to handleLiveDrop, which reconnected presenting
   * the same dead handle until Live exhaustion. An early end
   * (no setupComplete, or <5 s with no content) on an attempt
   * that carried extras retries ONCE plain, handle cleared,
   * without burning the exhaustion budget. Error+close both
   * firing for one socket is handled once. Anything else is a
   * genuine drop.
   */
  private handleLiveSocketEnd(reason: string): void {
    if (this.liveAttemptDropHandled) return;
    this.liveAttemptDropHandled = true;
    const livedMs = this.liveOpenedAtMs !== null ? Date.now() - this.liveOpenedAtMs : 0;
    const refusalSuspect =
      this.liveAttemptHadExtras &&
      !this.livePlainRetryDone &&
      (!this.liveAttemptSetupComplete ||
        (livedMs < 5000 && !this.liveAttemptSawContent));
    if (!refusalSuspect) {
      this.handleLiveDrop(reason);
      return;
    }
    this.livePlainRetryDone = true;
    if (!this.liveAttemptPresentedHandle) {
      this.liveOutputTranscriptionRefused = true;
    }
    const hadHandle = this.liveResumptionHandle !== null;
    this.liveResumptionHandle = null;
    this.liveSession = null;
    this.liveUp = false;
    this.liveOpenedAtMs = null;
    this.callbacks.onDiagEvent?.(
      "quiet-note",
      hadHandle
        ? `v4 live resumption handle refused (${reason} before setup) — retrying plain, handle cleared`
        : `v4 live setup refused (${reason} before setup) — retrying plain`,
    );
    void this.connectLive(true);
  }

  /**
   * Dec 13 parity QA D4: goAway — the server is about to close
   * this session (lifetime cap). Reconnect proactively
   * presenting the resumption handle instead of waiting for
   * the drop + backoff gap. The old socket's close is ignored
   * via the attempt sequence. Not a failure: no exhaustion
   * count, no reconnect-budget burn.
   */
  private handleLiveGoAway(): void {
    if (this.ended || this.failed) return;
    this.callbacks.onDiagEvent?.(
      "quiet-note",
      this.liveResumptionHandle
        ? "v4 live goAway — resuming with handle before server close"
        : "v4 live goAway — reconnecting fresh before server close",
    );
    this.liveAttemptSeq++; // stale-ify the old socket's callbacks
    const old = this.liveSession;
    this.liveSession = null;
    this.liveUp = false;
    this.liveOpenedAtMs = null;
    try {
      old?.close();
    } catch {
      /* already closing */
    }
    void this.connectLive();
  }

  private handleLiveDrop(_reason: string): void {
    // One drop per attempt: error+close, or stall-close +
    // watchdog, must not double-count exhaustion.
    this.liveAttemptDropHandled = true;
    this.liveSession = null;
    this.liveUp = false;
    if (this.liveStabilityTimer) {
      clearTimeout(this.liveStabilityTimer);
      this.liveStabilityTimer = null;
    }
    if (this.ended || this.failed) return;
    // Turns keep flowing on the chunked legs while the Live
    // session is down — a dropped socket is a degraded leg, not
    // a dead call. Reconnect on a backoff (max 3); past that the
    // engine stays on chunked legs for the rest of the call.
    this.liveDegraded = true;
    this.setSttLeg(this.liveDegraded ? "live-chunk" : "live");
    // V5 Phase 3 (S3): a drop after a STABLE run (Live up >=
    // V4_LIVE_STABLE_MS) is an isolated transient — the healthy
    // run clears the flap history before this failure is
    // counted. A flap (died soon after open) accumulates: 3
    // consecutive flap-failures exhaust Live. When the run being
    // dropped was a RE-PROBE (health exhausted), the stable run
    // IS the re-probe success — count it via
    // recordLiveReprobeSuccess (which preserves the probe
    // counters) instead of a bare reset.
    const livedMs = this.liveOpenedAtMs !== null ? Date.now() - this.liveOpenedAtMs : 0;
    this.liveOpenedAtMs = null;
    if (livedMs >= V4_LIVE_STABLE_MS) {
      this.liveExhaustion =
        this.liveExhaustion.health === "exhausted"
          ? recordLiveReprobeSuccess(this.liveExhaustion)
          : newLiveExhaustion();
    }
    // V5 Phase 3 (S3): record the failure in the exhaustion
    // state machine. On the 3rd failure the engine enters
    // `live-exhausted`: no immediate retry, chunked legs serve,
    // and a slow re-probe runs once per 60 s. In V4 mode the old
    // behaviour is kept (budget spent, no retry) so the V4
    // fallback is unchanged.
    this.liveExhaustion = recordLiveFailure(this.liveExhaustion);
    if (this.liveExhaustion.health === "exhausted") {
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        "v4 live exhausted (3/3) — chunked legs carry the call · re-probe in 60s",
      );
      if (this.v5Mode) this.scheduleLiveReprobe();
      return;
    }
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

  /**
   * V5 Phase 3 (S3): slow re-probe — one Live re-probe attempt
   * every 60 s, single attempt, no budget reset on failure.
   * Re-probe success clears `live-exhausted` and restores Live
   * as primary. The stall watchdog STAYS ON throughout — it
   * watches the serving (chunked) legs with the same thresholds.
   */
  private scheduleLiveReprobe(): void {
    if (this.liveReprobeTimer) clearTimeout(this.liveReprobeTimer);
    const delayMs =
      this.liveExhaustion.reProbeAtMs !== null
        ? Math.max(0, this.liveExhaustion.reProbeAtMs - Date.now())
        : 60_000;
    this.liveReprobeTimer = setTimeout(() => {
      this.liveReprobeTimer = null;
      if (this.ended || this.failed) return;
      if (this.liveExhaustion.health !== "exhausted") return;
      this.liveExhaustion = recordLiveReprobeAttempt(this.liveExhaustion);
      this.callbacks.onDiagEvent?.("quiet-note", "v4 live re-probe attempt 1/1");
      // A single attempt: connectLive's onopen clears the
      // exhaustion (see connectLive); a drop re-enters
      // handleLiveDrop, which re-schedules the next probe.
      void this.connectLive();
    }, delayMs);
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
    const resumption = (m as { sessionResumptionUpdate?: { newHandle?: unknown } })
      .sessionResumptionUpdate;
    if (resumption && typeof resumption.newHandle === "string" && resumption.newHandle) {
      this.liveResumptionHandle = resumption.newHandle;
    }
    if ("setupComplete" in m) {
      // Setup accepted (extras included) — a later early drop
      // is a new refusal question, plain retry re-arms.
      this.liveAttemptSetupComplete = true;
      this.livePlainRetryDone = false;
      if (!m.serverContent && !m.goAway) return;
    }
    const sc = m.serverContent;
    if (sc && typeof sc === "object") {
      this.liveAttemptSawContent = true;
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
        : "";
      // Dec 13 parity QA D3: deltas accumulate into the held
      // turn immediately, in every shape — fragment, cumulative
      // restatement, overlapping fragment — without doubling
      // (appendTranscriptionDelta). Output transcription and
      // modelTurn token text accumulate separately; output is
      // the preferred fallback, model text the second, input
      // transcription always authoritative when present.
      if (outText) {
        this.liveOutputText = appendTranscriptionDelta(this.liveOutputText, outText);
      }
      if (turnText) {
        this.liveModelText = appendTranscriptionDelta(this.liveModelText, turnText, "raw");
      }
      const fallback = (this.liveOutputText || this.liveModelText).trim();
      if (inText) {
        const accumulated = appendTranscriptionDelta(
          this.liveFinals.map((f) => f.text).join(" "),
          inText,
        );
        this.liveFinals = [{ text: accumulated, at: Date.now() }];
        this.lastLiveFinalAt = Date.now();
        this.livePartial = "";
        this.liveFallbackPartial = "";
        this.turnHadSpeech = true;
        this.emitHeardInterim();
      } else if (interimText) {
        // Dec 13 fine-tune: a shorter interim that is only a
        // prefix of the partial on screen is stale — the held
        // partial stands (no shrink/flicker, no speculative
        // re-fire on the shorter text).
        const shownPartial = this.livePartial.trim();
        const nextPartial = interimText.trim();
        const normPartial = (t: string) =>
          t.toLowerCase().replace(/[.,!?;:।]/g, "").replace(/\s+/g, " ").trim();
        const stalePrefix =
          shownPartial &&
          normPartial(nextPartial).length < normPartial(shownPartial).length &&
          normPartial(shownPartial).startsWith(normPartial(nextPartial));
        if (!stalePrefix) {
          this.livePartial = interimText;
          // QA D4: only an ACCEPTED interim clears the
          // fallback marker; a stale prefix must not freeze
          // fallback growth.
          this.liveFallbackPartial = "";
        }
        this.turnHadSpeech = true;
        this.emitHeardInterim();
      } else if (fallback) {
        // Output/model deltas are EMITTED as the held partial
        // immediately when input has produced nothing — never
        // silently held and cleared (QA D3). When input text
        // exists it stays authoritative and the fallback is
        // kept for the flush snapshot only.
        // Dec 13 fine-tune (re-QA R1): emit ONLY when no input
        // partial is on screen, or the partial on screen IS
        // the previous fallback (growing it). The old guard
        // checked liveFinals only, so a shorter output frame
        // overwrote a longer live interim, shrank the row,
        // re-fired speculative on it, and could then promote
        // over the interim it had just erased.
        if (
          this.liveFinals.length === 0 &&
          (this.livePartial.trim() === "" ||
            this.livePartial.trim() === this.liveFallbackPartial.trim())
        ) {
          this.livePartial = fallback;
          this.liveFallbackPartial = fallback;
          this.turnHadSpeech = true;
          this.emitHeardInterim();
        }
      }
      if (sc.turnComplete === true) {
        // Promote the fallback to a final only when input
        // produced no final and it is at least as complete as
        // the partial on screen; otherwise input stands. The
        // accumulators clear at flush (snapshot), not here —
        // clearing here lost output that arrived with input.
        if (
          fallback &&
          this.liveFinals.length === 0 &&
          // QA R3: promote ONLY over empty/own fallback —
          // word-count comparison let a cross-language output
          // frame override a live input interim as heard final.
          (this.livePartial.trim() === "" ||
            this.livePartial.trim() === this.liveFallbackPartial.trim())
        ) {
          this.liveFinals = [{ text: fallback, at: Date.now() }];
          this.lastLiveFinalAt = Date.now();
          this.livePartial = "";
          this.liveFallbackPartial = "";
          this.turnHadSpeech = true;
          this.emitHeardInterim();
        }
      }
    }
    // goAway AFTER content: a frame can bundle both, and the
    // content belongs to the held turn (call-live M1 lesson).
    if (m.goAway) this.handleLiveGoAway();
  }
  /** Interim heard text (partials + finals so far) — shown fast,
   * non-final, so the feed moves while the turn is still spoken.
   * Dec 11 (G): the interim carries the pre-assigned turn id and
   * the LID-detected language of the text so far — the feed label
   * reads the language actually being spoken (dominant language
   * for a code-mixed turn), never the declared language (the
   * "English: English" / Hindi-under-English label bug).
   * Dec 11 (A): the same interim feeds speculative partial
   * translation, so the translation rolls in WHILE speaking. */
  private emitHeardInterim(): void {
    const finals = this.liveFinals.map((f) => f.text).join(" ");
    const text = mergeInterimTranscript(finals, this.livePartial);
    if (!text) return;
    // Dec 17: Live text alone is not speech evidence — it set
    // turnHadSpeech and showed instantly even over digital
    // silence (the invented words the user saw before any
    // final guard could retract them). Withhold the interim
    // (and speculative translation) while this window holds
    // no sample at/above the quiet floor; genuine quiet
    // speech (rms 0.0015+) clears it, silence never does.
    // The final still flushes and the guard decides it.
    const windowPeak = this.turnRmsSamples.reduce((a, v) => Math.max(a, v), 0);
    if (windowPeak < V4_QUIET_SPEECH_MIN_RMS && this.turnRmsSamples.length >= 3) {
      const tid = this.pendingTurnId ?? this.turnIdForSeq(this.turnSeq + 1);
      if (this.interimWithheldTurnId !== tid) {
        this.interimWithheldTurnId = tid;
        this.callbacks.onDiagEvent?.(
          "quiet-note",
          `v4 interim withheld — no audio energy in window (peak ${windowPeak.toFixed(4)}), words=${wordCount(text)}`,
        );
      }
      return;
    }
    if (this.pendingTurnId === null) this.pendingTurnId = this.turnIdForSeq(this.turnSeq + 1);
    const turnId = this.pendingTurnId;
    const words = text.split(/\s+/).filter(Boolean).length;
    const now = Date.now();
    if (
      this.interimLid === null ||
      now - this.interimLid.atMs >= 300 ||
      Math.abs(words - this.interimLid.words) >= 2
    ) {
      const lid = tagStableSegment(text, { priorSegments: this.lidPriorSegments });
      this.interimLid = {
        atMs: now,
        words,
        lang: lid.dominant === "unknown" ? null : (lid.dominant as Lang),
        codeSwitch: lid.codeSwitch,
      };
    }
    const detectedLang = this.interimLid.lang;
    const codeSwitch = this.interimLid.codeSwitch;
    // Astra Dec 20 validation gateway (interim = final rules):
    // stock/loop/credit interims withhold, exact x2 dedupes.
    // The raw partial stays in livePartial for the final flush.
    const gateway = validateHeardText(text, { isFinal: false });
    if (gateway.action !== "pass") return;
    if (gateway.text !== this.lastInterimProgressText) {
      this.lastInterimProgressText = gateway.text;
      this.lastInterimProgressAt = Date.now();
    }
    this.latestInterim = { turnId, text, detectedLang, codeSwitch };
    this.callbacks.onHeardText(normalizeDisplayText(stripStrayTrailingToken(gateway.text), this.sourceLang), false, {
      turnId,
      detectedLang,
      patchSeq: this.nextPatchSeq(),
    });
    this.maybeSpeculate(text, turnId, detectedLang, codeSwitch);
  }

  /**
   * Dec 11 (A) — speculative partial translation. When the
   * partial/final-so-far text is stable-ish (gate in
   * lib/v5-latency.ts: >=4 words or clause punctuation, >=2 new
   * words, >=1100 ms gap, <=4/min), translate it NOW and emit it
   * as a non-final translated patch for the same turn id, so the
   * listener reads the meaning while the speaker is still
   * talking. The final turn translation still runs and is
   * authoritative — it replaces the interim; a speculative call
   * never closes a turn, never counts toward the failure budget,
   * and its failures are silent (a 429 sheds speculative for
   * 60 s so finals keep the upstream budget). Groq-only server
   * side (speculative: true) — never OpenRouter credit on a
   * half-spoken sentence. Code-mixed partials ride the same
   * interpreter prompt as finals.
   */
  private maybeSpeculate(
    text: string,
    turnId: string,
    detectedLang: Lang | null,
    codeSwitch: boolean,
  ): void {
    // Astra Dec 20: provider speculation is 0 RPM for all
    // participants — interim text is local only, finals own
    // the budget. (Gate kept for a one-constant re-enable.)
    if (speculativeMaxPerMin(this.participantCount()) <= 0) return;
    if (this.ended || this.failed) return;
    if (this.translatedFinalIds.has(turnId)) return;
    // D7: the final translation owns this turn now — no new
    // speculative call may start (or land) over its interim.
    if (this.finalTranslateStartedIds.has(turnId)) return;
    // D3: the final turn's guards apply to partials too —
    // filler-only = 0 POSTs, pure target language never burns
    // budget, code-mix (incl. Roman te/gu markers, D5) exempt.
    if (
      speculativeBlockedReason({
        fillerOnly: !hasSpeechText(text) || isFillerOnly(text),
        detectedLang,
        targetLang: this.targetLang,
        codeSwitch,
        romanTeGuMarkers: hasRomanTeGuMarkers(text, this.targetLang),
        hasSourceScript: /[\u0900-\u097F\u0A80-\u0AFF\u0C00-\u0C7F]/.test(text),
      }) !== null
    ) {
      return;
    }
    // D3: bleed / dedup guards, as finals — a bleed-level
    // partial in the target language and a repeat of the last
    // delivered turn are not worth a speculative POST either.
    if (
      detectedLang !== null &&
      !codeSwitch &&
      isBleedSegment({
        detectedLang,
        otherLang: this.targetLang,
        turnRms: turnSpeechRms(this.turnRmsSamples),
        speechGate: this.speechGate.threshold,
      })
    ) {
      return;
    }
    if (
      this.lastDeliveredHeard &&
      sameTurnText(text, this.lastDeliveredHeard.raw, this.sourceLang) &&
      Date.now() - this.lastDeliveredHeard.at < V4_DEDUP_MS
    ) {
      return;
    }
    if (this.speculativeShed()) return;
    if (
      !shouldSpeculate(text, this.specGate, Date.now(), {
        maxPerMin: speculativeMaxPerMin(this.participantCount()),
      })
    )
      return;
    if (this.specInFlight) {
      if (this.specInFlight.turnId === turnId) return; // max 1 in flight
      this.specInFlight.abort(); // stale turn — supersede
      this.specInFlight = null;
    }
    recordSpeculativeCall(this.specGate, text, Date.now());
    // D6: freshness captured NOW, at request start — streaming
    // text emitted while this flies is newer and must win.
    const patchSeq = this.nextPatchSeq();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const flight = { turnId, text, abort: () => controller.abort() };
    this.specInFlight = flight;
    const started = Date.now();
    void (async () => {
      try {
        const res = await this.fetchFn("/api/v4/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            text,
            from: "auto",
            speakerLang: this.sourceLang,
            to: this.targetLang,
            context: this.effectiveContext(),
            engine: this.v5Mode ? "v5" : "v4",
            speculative: true,
          }),
        });
        if (res.status === 429) {
          this.shedSpeculative("speculative translate 429");
          return;
        }
        if (!res.ok) return; // silent
        const data = (await res.json()) as { translated?: string };
        const translated = typeof data.translated === "string" ? data.translated.trim() : "";
        if (!translated) return;
        if (this.ended || this.failed) return;
        if (this.translatedFinalIds.has(turnId)) return;
        // D7: stale speculative never overwrites the streaming
        // final's interim.
        if (this.finalTranslateStartedIds.has(turnId)) return;
        this.callbacks.onDiagEvent?.(
          "quiet-note",
          `v4 speculative translation ${turnId} in ${Date.now() - started} ms (${text.split(/\s+/).length} words)`,
        );
        this.speculativeShownIds.add(turnId);
        this.callbacks.onTranslatedText(translated, false, { turnId, detectedLang, patchSeq });
      } catch {
        /* speculative failures are silent by design */
      } finally {
        clearTimeout(timer);
        if (this.specInFlight === flight) this.specInFlight = null;
        // The partial may have grown while this call flew and no
        // new partial will arrive to re-trigger (speaker paused
        // mid-sentence) — re-evaluate the latest interim once.
        const latest = this.latestInterim;
        if (latest && latest.turnId === turnId && latest.text !== text) {
          this.maybeSpeculate(latest.text, latest.turnId, latest.detectedLang, latest.codeSwitch);
        }
      }
    })();
  }

  /** V5 Phase 3 (§7.7): the oldest turn record with no
   * terminal event yet (null when every turn has terminated).
   * The stall watchdog reasons about THIS, not about a single
   * "open since" marker — see the Live-down branch below. */
  private oldestOpenTurnRecord(): V5TurnRecord | null {
    let oldest: V5TurnRecord | null = null;
    for (const record of this.turnRecords.values()) {
      if (record.outcome !== null) continue;
      if (oldest === null || record.createdAt < oldest.createdAt) oldest = record;
    }
    return oldest;
  }

  private startStallWatchdog(): void {
    this.stopStallWatchdog();
    this.stallTimer = setInterval(() => {
      if (this.ended || this.failed) return;
      // Dec 11 hold round + fix round 2 (D2): voice-queue
      // watchdog, independent of Live up/down. Progress is
      // utterance COMPLETION only (enqueues never reset the
      // clock — a fast exchange masked the old watchdog
      // forever); a legitimate long utterance is exempt until
      // its expected duration + stall window passes, so
      // recovery never cuts real speech. Recovery keeps the
      // SINGLE drain: it cancels a wedged utterance and
      // releases its await, or repairs a dead gate — it never
      // force-unlocks voiceOverDraining (concurrent drains
      // double-speak) and never cancels the synth for a mere
      // gate wedge (a user Repeat/hello shares the synth).
      // One recovery action per stall window (cooldown).
      {
        const nowMs = Date.now();
        const inFlight = this.voiceInFlight;
        if (
          nowMs - this.lastVoiceRecoveryAt > VOICE_QUEUE_STALL_MS &&
          voiceQueueNeedsRecovery({
            pendingCount: this.voiceOverPending.size + (inFlight ? 1 : 0),
            lastProgressMs: this.lastVoiceProgressAt,
            nowMs,
            inFlightStartedMs: inFlight?.startedAt ?? null,
            inFlightExpectedMs: inFlight?.expectedMs ?? null,
          })
        ) {
          if (inFlight) {
            // Wedged utterance: onend never fired / synth
            // paused. Cancel+resume and release the drain's
            // await; the drain then continues in order.
            this.lastVoiceRecoveryAt = nowMs;
            this.callbacks.onDiagEvent?.(
              "stall-detected",
              `v4 voice utterance wedged ${Math.round((nowMs - inFlight.startedAt) / 1000)}s (expected ${Math.round(inFlight.expectedMs / 1000)}s) with ${this.voiceOverPending.size} pending — recovering`,
            );
            try {
              window.speechSynthesis?.cancel();
              window.speechSynthesis?.resume();
            } catch { /* synth unavailable */ }
            this.voiceInFlight = null;
            this.voiceRecoveryResolve?.();
            void this.drainVoiceOverQueue();
          } else {
            // Gate wedge: nothing speaking, queue not moving.
            const gateSeq = this.voiceGate.nextSeq;
            const gateEntry = this.voiceOverPending.get(gateSeq);
            if (gateEntry && !gateEntry.complete && gateEntry.parts.length === 0) {
              // Incomplete clause entry whose remainder never
              // arrived: close it so the queue advances. A late
              // remainder re-enqueues below the gate and still
              // speaks (drain safety net). No synth cancel.
              this.lastVoiceRecoveryAt = nowMs;
              this.callbacks.onDiagEvent?.(
                "stall-detected",
                `v4 voice gate wedged on incomplete clause seq ${gateSeq} — closing entry, queue advances`,
              );
              gateEntry.complete = true;
              void this.drainVoiceOverQueue();
            } else if (!gateEntry && this.voiceOverPending.size > 0) {
              // Gate sequence missing. Jump ONLY if that turn is
              // terminal (or unknown) — a merely-slow earlier
              // turn still translating must not be overtaken by
              // later speech (order inversion).
              let gateRecord: V5TurnRecord | null = null;
              for (const record of this.turnRecords.values()) {
                if (record.sequenceNumber === gateSeq) { gateRecord = record; break; }
              }
              if (gateRecord === null || gateRecord.outcome !== null) {
                const oldest = Math.min(...this.voiceOverPending.keys());
                this.lastVoiceRecoveryAt = nowMs;
                this.callbacks.onDiagEvent?.(
                  "stall-detected",
                  `v4 voice gate wedged at terminal seq ${gateSeq} with ${this.voiceOverPending.size} pending — recovering (gate -> seq ${oldest})`,
                );
                if (oldest > this.voiceGate.nextSeq) this.voiceGate.nextSeq = oldest;
                void this.drainVoiceOverQueue();
              }
            } else if (gateEntry && gateEntry.parts.length > 0 && !this.voiceOverDraining) {
              // Speech queued at the gate but no drain running
              // (drain exited on a race): simply re-drain.
              this.lastVoiceRecoveryAt = nowMs;
              this.callbacks.onDiagEvent?.(
                "stall-detected",
                `v4 voice queue idle with ${this.voiceOverPending.size} pending at gate seq ${gateSeq} — re-draining`,
              );
              void this.drainVoiceOverQueue();
            }
          }
        }
      }
      // AudioContext suspension (iOS interruption/background):
      // capture + analysers die silently. Resume on the tick.
      if (this.audioCtx && this.audioCtx.state === "suspended") {
        void this.audioCtx.resume().catch(() => undefined);
      }
      // V5 Phase 3 (S3): the watchdog NEVER disables itself.
      // `liveDegraded` is not a watchdog-off switch any more —
      // when Live is down the watchdog watches the serving legs
      // instead (turn records with no terminal event), with the
      // same thresholds.
      if (this.liveUp) {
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
        return;
      }
      // Live down: watch the serving (chunked) legs via turn
      // records — a turn with no terminal event past the 6 s
      // stall threshold is a chunked stall, diagnosed, never
      // silently stalled. The oldest OPEN record is the signal:
      // a single scalar "open since" marker is wrong here — any
      // other turn terminating (a queue shed, a flush drop)
      // would clear it while the stalled turn is still open,
      // so the watchdog could never fire while turns churn.
      // Dec 9 (P1): the watchdog RESCUES the stall, not just
      // logs it — a queued turn with no terminal outcome gets
      // its chunked STT attempted now (rescueStalledQueuedTurns)
      // instead of waiting behind a head turn that may never
      // clear. The page-level 6 s watchdog rescues heard-final
      // turns; this one rescues STT-stage stalls.
      const oldestOpen = this.oldestOpenTurnRecord();
      if (oldestOpen !== null && Date.now() - oldestOpen.createdAt > V5_WATCHDOG.turnNoTerminalMs) {
        if (oldestOpen.turnId !== this.lastStallNotedTurnId) {
          this.lastStallNotedTurnId = oldestOpen.turnId;
          this.callbacks.onDiagEvent?.(
            "stall-detected",
            `v4 serving legs stalled — turn ${oldestOpen.turnId} open > 6 s with no terminal event`,
          );
        }
        this.rescueStalledQueuedTurns();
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
    // stream. Dec 23 3-person test: this graph never reached
    // the destination, and on Safari an analyser/worklet graph
    // that does not reach it reads flat zero (the page's own
    // analysers carry a zero-gain sink for exactly this) — turn
    // RMS measured 0.000 while the chunked legs heard speech at
    // >=0.01, so Live finals were retracted as invented, Live
    // went silent, every turn fell to Groq Whisper, and the
    // shared 10 RPM budget 429'd: "translation is not coming
    // up". Zero-gain sink: graph is pulled, nothing sounds.
    const analyser = this.audioCtx.createAnalyser();
    analyser.fftSize = 512;
    const analyserSource = this.audioCtx.createMediaStreamSource(stream);
    analyserSource.connect(analyser);
    const analyserSink = this.audioCtx.createGain();
    analyserSink.gain.value = 0;
    analyser.connect(analyserSink);
    analyserSink.connect(this.audioCtx.destination);
    this.analyser = analyser;
    this.analyserSource = analyserSource;
    this.analyserData = new Float32Array(analyser.fftSize);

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
      // V5 Phase 3 (S2): recorder health is a counted
      // `capture-degraded` signal, not a quiet note — the
      // finals snapshot below still serves the turn from Live
      // finals while the recorder is dead.
      this.captureDegradedCount++;
      this.callbacks.onDiagEvent?.(
        "capture-degraded",
        `v4 recorder error (${this.captureDegradedCount}x) — finals snapshotted, chunked legs from PCM buffer`,
      );
    };
    recorder.start(250);
    this.recorder = recorder;

    const overrides = v4TestOverrides();
    const silenceMs = overrides.silenceMs ?? V4_SILENCE_MS;
    const minTurnMs = overrides.minTurnMs ?? V4_MIN_TURN_MS;
    const maxTurnMs = overrides.maxTurnMs ?? V4_MAX_TURN_MS;
    this.tickTimer = setInterval(() => {
      if (this.ended || this.failed) return;
      // Dec 24: PCM-frame RMS backs the sparse analyser —
      // English speech between analyser snapshots must still
      // hold the turn open (Speaking with no card).
      const pcmRms = Date.now() - this.lastPcmRmsAt < 300 ? this.lastPcmRms : 0;
      const rms = Math.max(this.currentRms(), pcmRms);
      // Dec 13 parity: adaptive per-device gate (host speech
      // 0.001-0.002 over a ~0.0002 floor is speech here).
      // QA D2: when Live is producing text, these samples ARE
      // speech — they must never feed steady-noise adaptation.
      const liveTextNow =
        this.liveFinals.length > 0 || this.livePartial.trim() !== "";
      this.speechGate.observe(rms, { speechLikely: liveTextNow });
      const speech = this.speechGate.isSpeech(rms);
      if (speech) {
        this.lastAudioFlowAt = Date.now();
        this.turnHadSpeech = true;
      }
      this.turnRmsSamples.push(rms);
      this.silentMs = speech ? 0 : this.silentMs + 100;
      const turnAgeMs = Date.now() - this.turnStartedAt;
      if (turnAgeMs < minTurnMs) return;
      const hasLiveText = this.liveFinals.length > 0 || this.livePartial.trim() !== "";
      // Astra Dec 20 bounded closure: silence is not the only
      // closer — 6 s checkpoint / 2.5 s no-progress finalize the
      // incomplete turn (speech continues into the next window;
      // mic never held, overlap preserved).
      const closure = turnClosureAction({
        turnAgeMs,
        silentMs: this.silentMs,
        silenceMs,
        maxTurnMs,
        hasSpeechOrText: this.turnHadSpeech || hasLiveText,
        hasInterimText: hasLiveText,
        msSinceProgress:
          this.lastInterimProgressAt > 0
            ? Date.now() - this.lastInterimProgressAt
            : turnAgeMs,
      });
      if (closure !== "none" && closure !== "roll-silent") {
        if (closure === "checkpoint" || closure === "no-progress") {
          this.callbacks.onDiagEvent?.(
            "quiet-note",
            `v4 turn closure ${closure} at ${Math.round(turnAgeMs / 1000)}s (bounded, incomplete finalize)`,
          );
        }
        this.flushTurn();
      } else if (closure === "roll-silent") {
        // Dec 13 parity: a silent window is NOT a turn. The old
        // code minted ~1 dropped-no-speech record/sec (214 in
        // the 3-min log) — churn that consumed sequence numbers,
        // queue slots and budget weight. Roll the window
        // silently; no record, no seq, no leg calls.
        this.turnBlobs = [];
        this.turnRmsSamples = [];
        this.turnStartedAt = Date.now();
        this.silentMs = 0;
        this.turnHadSpeech = false;
        this.lastInterimProgressAt = 0;
        this.lastInterimProgressText = "";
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
      // Dec 23: pull the worklet graph through a zero-gain sink
      // (see startCapture) — an unconnected worklet can receive
      // no frames on Safari, starving Live of PCM.
      const sink = this.audioCtx.createGain();
      sink.gain.value = 0;
      node.connect(sink);
      sink.connect(this.audioCtx.destination);
      this.captureNode = node;
    } catch {
      // Worklet unavailable — ScriptProcessor fallback (same
      // resample, main thread; adequate for a fallback leg).
      try {
        const node = this.audioCtx.createScriptProcessor(4096, 1, 1);
        const resampler = new Pcm16kResampler(this.audioCtx.sampleRate);
        node.onaudioprocess = (e: AudioProcessingEvent) => {
          if (this.ended || this.failed) return;
          const pcm = resampler.push(e.inputBuffer.getChannelData(0));
          if (pcm.length) this.sendPcm(pcm);
        };
        source.connect(node);
        const sink = this.audioCtx.createGain();
        sink.gain.value = 0;
        node.connect(sink);
        sink.connect(this.audioCtx.destination);
        this.captureNode = node;
      } catch {
        /* capture unavailable — file legs still work */
      }
    }
  }

  /**
   * M7 (QA Dec 12): seed held remote input rescued from a failed
   * Gemini 4 session (words spoken while its voice-over played).
   * Feeds the same PCM path as capture: buffered while the STT
   * session connects, sent at once when it is live — so the
   * fallback translates those words instead of starting from
   * live audio only. Order vs live capture frames is best-effort
   * (rescued audio is older; a small interleave at the seam is
   * preferable to losing the words).
   */
  seedHeldInput(chunks: Int16Array[]): void {
    if (this.ended || this.failed) return;
    for (const chunk of chunks) {
      if (chunk.length === 0) continue;
      // While connecting, seed AHEAD of the 8 s capture buffer
      // cap: rescued audio can be up to the 30 s held cap, and
      // trimming it here would re-drop the oldest words silently.
      if (!this.liveSession) this.pcmBuffer.push(chunk);
      else this.sendPcm(chunk);
    }
  }

  private sendPcm(pcm: Int16Array): void {
    // Dec 13 parity: every captured frame also lands in the
    // turn PCM buffer — chunked legs slice WAV from here,
    // never headerless recorder slices.
    this.turnPcm.push(pcm);
    if (pcm.length > 0) {
      let sum = 0;
      for (let i = 0; i < pcm.length; i++) { const v = pcm[i] / 0x8000; sum += v * v; }
      this.lastPcmRms = Math.sqrt(sum / pcm.length);
      this.lastPcmRmsAt = Date.now();
    }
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

  /** RMS of the remote stream right now. */
  private currentRms(): number {
    if (!this.analyser || !this.analyserData) return 0;
    // Dec 13 holding: FLOAT time-domain data. Byte data
    // quantises at 1/128 = 0.0078 per step, so quiet iOS speech
    // (rms 0.002-0.006) read as sub-LSB noise under every gate.
    this.analyser.getFloatTimeDomainData(this.analyserData as Float32Array<ArrayBuffer>);
    let sum = 0;
    for (let i = 0; i < this.analyserData.length; i++) {
      const v = this.analyserData[i];
      sum += v * v;
    }
    return Math.sqrt(sum / this.analyserData.length);
  }

  /** RMS of the remote stream right now (isSilentNow for the
   * voice-over pause gate). */
  private isSilentNow(): boolean {
    return !this.speechGate.isSpeech(this.currentRms());
  }

  private flushTurn(): void {
    const blobs = this.turnBlobs;
    this.turnBlobs = [];
    const analyserRms = turnSpeechRms(this.turnRmsSamples);
    const pcmStats = this.turnPcm.statsFrom(this.turnStartedAt, this.speechGate.threshold);
    const turnRms = Math.max(analyserRms, pcmStats.rms);
    const analyserEvidence = turnAudioEvidence(this.turnRmsSamples, this.speechGate.threshold);
    const evidence: TurnAudioEvidence = {
      turnRms,
      gate: this.speechGate.threshold,
      speechMs: Math.max(analyserEvidence.speechMs, pcmStats.speechMs),
      peakRms: Math.max(analyserEvidence.peakRms, pcmStats.peakRms),
    };
    this.turnRmsSamples = [];
    const windowStartedAt = this.turnStartedAt;
    const hadSpeech = this.turnHadSpeech;
    this.turnHadSpeech = false;
    this.turnStartedAt = Date.now();
    this.silentMs = 0;
    this.lastInterimProgressAt = 0;
    this.lastInterimProgressText = "";
    // V5 Phase 3 (S2): finals are snapshotted on EVERY flush,
    // blobs or not. The old code returned early on zero blobs
    // without snapshotting `liveFinals` — finals accumulated
    // until the next turn with audio blobs, then attached to a
    // much later turn. A max-age flush with zero blobs but
    // non-empty finals processes those finals as a turn (or
    // emits a named drop with the finals preserved in
    // diagnostics if they cannot be processed). Finals carry
    // the turn's sequence number at capture; a final whose
    // sequence does not match the turn being processed is
    // discarded, never re-attached.
    const liveFinals = this.liveFinals;
    this.liveFinals = [];
    // Dec 13 parity QA D3: output/model fallback text that
    // never became a partial/final still belongs to this
    // window — snapshot it as the partial instead of clearing
    // it away at flush.
    const fallbackText = (this.liveOutputText || this.liveModelText).trim();
    const livePartial =
      this.livePartial.trim() || liveFinals.length > 0
        ? this.livePartial
        : fallbackText;
    this.livePartial = "";
    this.liveFallbackPartial = "";
    this.liveOutputText = "";
    this.liveModelText = "";
    // Dec 13 parity: no speech evidence + no Live text = not a
    // turn (see tick). flushTurnForTest / max-age paths land
    // here too — mint nothing, consume no sequence.
    if (!hadSpeech && liveFinals.length === 0 && !livePartial.trim()) {
      this.pendingTurnId = null;
      return;
    }
    // Dec 11 (A/G): consume the pre-assigned interim turn id so
    // the final lands on the same page turn the partials and
    // speculative translation already opened.
    const turnId = this.pendingTurnId ?? this.turnIdForSeq(this.turnSeq + 1);
    this.turnSeq += 1;
    this.turnEvidence.set(turnId, evidence);
    if (this.turnEvidence.size > 100) {
      this.turnEvidence.delete(this.turnEvidence.keys().next().value as string);
    }
    this.pendingTurnId = null;
    this.interimLid = null;
    resetSpeculativeTurn(this.specGate);
    const pcmWav = this.turnPcm.wavFrom(windowStartedAt);
    if (!pcmWav && blobs.length === 0 && liveFinals.length === 0) {
      // Nothing to process — but the turn still exists as a
      // record (D2): a truly silent window is a counted
      // `dropped-no-speech-detected` (1/3 weight), while audio
      // that flowed with zero blobs is a dead recorder
      // (`dropped-no-audio-blobs`, full weight).
      const audioFlowed = Date.now() - this.lastAudioFlowAt < V4_MAX_TURN_MS;
      const record = createV5TurnRecord({
        turnId,
        sequenceNumber: this.turnSeq,
        audioRms: turnRms,
        hadAudio: audioFlowed,
      });
      this.turnRecords.set(turnId, record);
      try {
        this.callbacks.onTurnRecord?.({ ...record });
      } catch {
        /* ignore */
      }
      if (audioFlowed) {
        this.captureDegradedCount++;
        this.terminateTurn(record, "dropped-no-audio-blobs", "audio flowed but recorder produced zero blobs");
      } else {
        this.terminateTurn(record, "dropped-no-speech-detected", "silent window — rms under gate, no final, no blobs");
      }
      return;
    }
    // Snapshot the Live finals for this window; finals arriving
    // later belong to the next turn (the late-final grace inside
    // processTurn polls for stragglers up to 1.5 s).
    // Dec 13 parity: turn audio is PCM-sliced WAV (self-
    // contained, gain-normalised). Recorder blobs are ONLY a
    // capture-dead fallback and are decoded to WAV before any
    // leg sees them (transcribeChunked) — headerless slices
    // never reach an upstream.
    const audio =
      pcmWav ??
      (blobs.length > 0
        ? new Blob(blobs, { type: this.recorderMime || "audio/webm" })
        : encodeWav16kMono(new Float32Array(16000)));
    const record = createV5TurnRecord({
      turnId,
      sequenceNumber: this.turnSeq,
      audioRms: turnRms,
      hadAudio: blobs.length > 0 || liveFinals.length > 0 || livePartial.trim() !== "",
    });
    this.turnRecords.set(turnId, record);
    try {
      this.callbacks.onTurnRecord?.({ ...record });
    } catch {
      /* ignore */
    }
    this.callbacks.onTurnState?.(turnId, "transcribing");
    this.enqueueTurn(turnId, audio, turnRms, liveFinals, livePartial, record);
  }

  /**
   * V5 Phase 3 (§7.8): enqueue a turn on the bounded queue and
   * pump. A shed turn (oldest unstarted, over the cap) is
   * ledgered as `dropped-queue-shed` — counted, diagnosed, feed
   * marker — never silently vanished. The turn being processed
   * is never shed (it is dequeued before processing starts).
   */
  private enqueueTurn(
    turnId: string,
    audio: Blob,
    turnRms: number,
    liveFinals: LiveFinalEntry[],
    livePartial: string,
    record: V5TurnRecord,
  ): void {
    if (this.ended || this.failed) return;
    const shed = this.turnQueue.enqueue({
      turnId,
      createdAt: Date.now(),
      payload: { audio, turnRms, liveFinals, livePartial, record },
    });
    if (shed) {
      const shedRecord = shed.payload.record;
      // Dec 16: a shed turn carrying Live finals is delivered,
      // not dropped (queue shed lost 6 turns in the 3-person
      // call). No-final shed turns still shed — chunked quota
      // is protected.
      if (shed.payload.liveFinals.length > 0 && !this.rescueInFlight.has(shed.turnId)) {
        this.rescueInFlight.add(shed.turnId);
        void this.rescueQueuedTurn(shed)
          .catch(() => {})
          .finally(() => this.rescueInFlight.delete(shed.turnId));
      } else {
        this.terminateTurn(shedRecord, "dropped-queue-shed", `queue cap exceeded — oldest unstarted turn shed`);
      }
    }
    void this.pumpQueue();
  }

  /** Dec 10 (Item 1): enqueue one translated turn for ordered
   * speech (see the voice-over queue fields above). Dec 11
   * clause TTS: this is the COMPLETING enqueue — `text` is the
   * unspoken remainder after any clauses already voiced from
   * the stream ("" when everything was already spoken, or the
   * whole translation when no clause went early). `onPlayed`
   * runs when the entry's last part ends (or the session ends
   * first) — that is when the turn closes as delivered. */
  private enqueueVoiceOver(
    seq: number,
    text: string,
    turnId: string,
    opts: { ttsStarted: number; onPlayed: (voiced: boolean) => void },
  ): void {
    if (this.ended || this.failed) return;
    const existing = this.voiceOverPending.get(seq);
    if (existing) {
      if (text.trim()) existing.parts.push(text);
      existing.complete = true;
      existing.onPlayed = opts.onPlayed;
    } else {
      this.voiceOverPending.set(seq, {
        parts: text.trim() ? [text] : [],
        complete: true,
        started: false,
        voiced: false,
        turnId,
        ttsStarted: opts.ttsStarted,
        onPlayed: opts.onPlayed,
      });
    }
    // D2: enqueue is an arrival, NOT progress — it must not
    // reset the watchdog clock (see lastVoiceProgressAt).
    void this.drainVoiceOverQueue();
  }

  /** Dec 11 (D) clause TTS: enqueue the first complete clause of
   * a still-streaming translation for ordered speech. The entry
   * stays incomplete until enqueueVoiceOver (final remainder) or
   * skipVoiceOverSeq (failure / speak off) closes it — the drain
   * speaks available parts in seq order and waits for the rest,
   * so clause speech can never jump an earlier turn. */
  private enqueueVoiceClause(seq: number, clause: string, turnId: string): void {
    if (this.ended || this.failed || !clause.trim()) return;
    const existing = this.voiceOverPending.get(seq);
    if (existing) {
      if (!existing.complete) existing.parts.push(clause);
    } else {
      this.voiceOverPending.set(seq, {
        parts: [clause],
        complete: false,
        started: false,
        voiced: false,
        turnId,
        ttsStarted: Date.now(),
        onPlayed: null,
      });
    }
    void this.drainVoiceOverQueue();
  }

  /** Dec 10 (Item 1): a sequence that will never speak (its
   * translate failed, or speaking is off) still advances the
   * ordered queue, so later turns are never wedged behind it.
   * Dec 11: if clauses already enqueued for the sequence, the
   * entry is completed (remaining parts still speak, then the
   * queue advances) instead of skipped outright. */
  private skipVoiceOverSeq(seq: number): void {
    const existing = this.voiceOverPending.get(seq);
    if (existing) {
      existing.complete = true;
    } else {
      // D1: record only — NEVER jump the gate forward past an
      // outstanding earlier sequence still translating.
      voiceGateSkip(this.voiceGate, seq);
    }
    void this.drainVoiceOverQueue();
  }

  /** Dec 11 fix round (D4): drop clause parts for `seq` that
   * have not started playing yet (stream reset / revised final
   * abandoned that wording). A part already playing cannot be
   * un-played; queued parts behind it are abandoned text and
   * must not speak ahead of the replacement opening. */
  private clearQueuedVoiceClauses(seq: number): void {
    const existing = this.voiceOverPending.get(seq);
    if (existing) existing.parts = [];
  }

  private async drainVoiceOverQueue(): Promise<void> {
    if (this.voiceOverDraining) return;
    this.voiceOverDraining = true;
    try {
      for (;;) {
        if (this.ended || this.failed) return;
        if (voiceGateAdvanceSkipped(this.voiceGate) > 0) continue;
        // D1 safety net: an entry BELOW the gate (should not
        // happen now the gate starts at seq 1 and never jumps)
        // still speaks — voice is never orphaned behind the gate.
        let gateSeq = this.voiceGate.nextSeq;
        if (!this.voiceOverPending.has(gateSeq)) {
          const below = [...this.voiceOverPending.keys()]
            .filter((seq) => seq < gateSeq)
            .sort((a, b) => a - b)[0];
          if (below !== undefined) gateSeq = below;
        }
        const next = this.voiceOverPending.get(gateSeq);
        if (!next) return; // waiting on an earlier turn's translate
        // Dec 11 (F) catch-up: >=3 complete voice-overs queued
        // contiguously behind the conversation join into ONE
        // utterance (transcript text stays full) instead of
        // speaking turn-by-turn ever further behind.
        if (next.complete && !next.started && next.parts.length > 0) {
          const contiguous: Array<{ seq: number; entry: typeof next }> = [];
          for (let seq = gateSeq; ; seq++) {
            const entry = this.voiceOverPending.get(seq);
            if (!entry || !entry.complete || entry.started) break;
            contiguous.push({ seq, entry });
          }
          if (shouldCondenseVoiceQueue(contiguous.length)) {
            const joined = joinVoiceTexts(contiguous.flatMap((c) => c.entry.parts));
            for (const c of contiguous) this.voiceOverPending.delete(c.seq);
            if (gateSeq === this.voiceGate.nextSeq) this.voiceGate.nextSeq += contiguous.length;
            this.callbacks.onDiagEvent?.(
              "quiet-note",
              `v4 voice catch-up: joined ${contiguous.length} queued voice-overs into one utterance`,
            );
            const joinedVoiced = joined ? await this.voiceOver(joined, next.turnId) : false;
            this.lastVoiceProgressAt = Date.now();
            for (const c of contiguous) {
              try {
                c.entry.onPlayed?.(joinedVoiced || c.entry.voiced);
              } catch {
                /* a turn-close callback must never break the drain */
              }
            }
            continue;
          }
        }
        if (next.parts.length === 0) {
          if (!next.complete) return; // clauses may still arrive
          this.voiceOverPending.delete(gateSeq);
          this.lastVoiceProgressAt = Date.now();
          if (gateSeq === this.voiceGate.nextSeq) this.voiceGate.nextSeq += 1;
          try {
            next.onPlayed?.(next.voiced);
          } catch {
            /* a turn-close callback must never break the drain */
          }
          continue;
        }
        const part = next.parts.shift() as string;
        const skipGate = next.started;
        next.started = true;
        if (await this.voiceOver(part, next.turnId, skipGate)) next.voiced = true;
        this.lastVoiceProgressAt = Date.now();
        // Loop: more parts (clauses), completion, or the next
        // sequence — the entry closes via the parts-empty path
        // above once complete, which fires onPlayed.
      }
    } finally {
      this.voiceOverDraining = false;
      // A turn may have settled between the drain's last check
      // and this flag clearing — re-drain if the next sequence
      // is now available, or nobody ever will. Only when work
      // can actually progress (parts to speak, a complete entry
      // to close, or a skipped seq to advance past): an
      // incomplete gate entry with no parts is WAITING on its
      // final, and re-draining it recursed synchronously to a
      // stack overflow (QA Dec 20 D2 test: clause spoken, final
      // still translating). Enqueue/skip call drain themselves
      // when that entry settles.
      const ready = (seq: number): boolean => {
        const entry = this.voiceOverPending.get(seq);
        return !!entry && (entry.parts.length > 0 || entry.complete);
      };
      if (
        !this.ended &&
        !this.failed &&
        (ready(this.voiceGate.nextSeq) ||
          this.voiceGate.skipped.has(this.voiceGate.nextSeq) ||
          [...this.voiceOverPending.keys()].some(
            (seq) => seq < this.voiceGate.nextSeq && ready(seq),
          ))
      ) {
        void this.drainVoiceOverQueue();
      }
    }
  }

  private async pumpQueue(): Promise<void> {
    if (this.queueProcessing || this.ended || this.failed) return;
    const next = this.turnQueue.dequeue();
    if (!next) return;
    this.queueProcessing = true;
    // Dec 10 (Item 1): the head turn is visible to the stall
    // watchdog while the pump processes it (see
    // rescueStalledQueuedTurns) — cleared in the finally below
    // so a finished head turn is never rescued twice.
    this.activePumpTurn = {
      turnId: next.turnId,
      createdAt: next.createdAt,
      payload: next.payload,
    };
    // Dec 9 (P1): bounded queue wait — while the head turn
    // processes, a queued turn that has already waited past
    // the 6 s stall threshold gets its STT attempted by the
    // rescue path instead of waiting behind the head (the
    // serial queue's head-of-line blocking: one slow turn —
    // grace + chunked timeouts + a 10 s translate — blocked
    // every later turn in the Dec 9 call). Fire-and-forget:
    // the rescue removes its turn from the queue, so the pump
    // never processes it again.
    this.rescueStalledQueuedTurns();
    try {
      const { audio, turnRms, liveFinals, livePartial, record } = next.payload;
      record.queueWaitMs = Date.now() - next.createdAt;
      await this.processTurn(next.turnId, audio, turnRms, liveFinals, livePartial, record);
    } catch {
      /* a single turn's failure is handled inside processTurn */
    } finally {
      this.activePumpTurn = null;
      this.queueProcessing = false;
      if (!this.ended && !this.failed) void this.pumpQueue();
    }
  }

  /**
   * Dec 9 (P1) — bounded queue wait / rescue-path STT. A turn
   * still queued past the 6 s stall threshold (V5_WATCHDOG.
   * turnNoTerminalMs) is rescued: its chunked STT runs NOW,
   * concurrently with whatever the head turn is doing, instead
   * of waiting for the head to clear. The turn is removed from
   * the queue first, so the pump never processes it twice; a
   * rescue whose legs all fail terminates the turn as
   * dropped-stt-all-legs-failed (counted — the pump would have
   * done exactly the same). While the chunked legs cool down
   * after all-502 the turn stays queued (no re-probe) and is
   * not re-attempted for 10 s. Called from pumpQueue and from
   * the engine stall watchdog.
   */
  private rescueStalledQueuedTurns(): void {
    if (this.ended || this.failed) return;
    // While the chunked legs cool down after all-502, no rescue
    // can help (its legs are the cooled-down ones) — leave the
    // turns queued; the pump processes them after the cooldown.
    if (this.isChunkedCoolingDown() && this.liveExhaustion.health !== "exhausted") return;
    const now = Date.now();
    for (const entry of this.turnQueue.queued()) {
      if (this.ended || this.failed) return;
      if (now - entry.createdAt <= V5_WATCHDOG.turnNoTerminalMs) continue;
      if (this.rescueInFlight.has(entry.turnId)) continue;
      const lastAttempt = this.rescueAttemptedAt.get(entry.turnId) ?? 0;
      if (now - lastAttempt < 10_000) continue;
      if (entry.payload.record.outcome !== null) continue;
      this.rescueAttemptedAt.set(entry.turnId, now);
      const removed = this.turnQueue.remove(entry.turnId);
      if (!removed) continue;
      this.rescueInFlight.add(entry.turnId);
      void this.rescueQueuedTurn(removed).catch(() => {
        /* a rescue failure is handled inside rescueQueuedTurn */
      });
    }
    // Dec 10 (Item 1): the HEAD turn — dequeued, so the loop
    // above cannot see it — gets the same rescue. A head turn
    // stuck in chunked STT (grace + 3 legs x 8 s) used to block
    // every later turn for up to ~24 s with no rescue at all:
    // the pump awaits it, and the watchdog only logged the
    // stall. The rescue runs transcribeChunked concurrently;
    // deliverHeardTurn's heardDelivered guard makes the
    // pump's later delivery a no-op (and processTurn skips its
    // own terminal drop for a rescued turn — see there).
    const head = this.activePumpTurn;
    if (head && !this.rescueInFlight.has(head.turnId)) {
      if (now - head.createdAt > V5_WATCHDOG.turnNoTerminalMs) {
        const lastAttempt = this.rescueAttemptedAt.get(head.turnId) ?? 0;
        if (now - lastAttempt >= 10_000 && head.payload.record.outcome === null) {
          this.rescueAttemptedAt.set(head.turnId, now);
          this.rescueInFlight.add(head.turnId);
          void this.rescueQueuedTurn({
            turnId: head.turnId,
            createdAt: head.createdAt,
            payload: head.payload,
          }).catch(() => {
            /* handled inside rescueQueuedTurn */
          });
        }
      }
    }
  }

  private async rescueQueuedTurn(
    entry: {
      turnId: string;
      createdAt: number;
      payload: {
        audio: Blob;
        turnRms: number;
        liveFinals: LiveFinalEntry[];
        livePartial: string;
        record: V5TurnRecord;
      };
    },
  ): Promise<void> {
    const { turnId, createdAt, payload } = entry;
    const { audio, turnRms, record } = payload;
    try {
      if (this.ended || this.failed || record.outcome !== null) return;
      const queueWaitMs = Date.now() - createdAt;
      const sttStarted = Date.now();
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `v4 queue rescue — turn ${turnId} waited ${Math.round(queueWaitMs / 1000)}s, running chunked STT now`,
      );
      // Dec 16: a queued turn that already HAS Live finals
      // delivers them — re-running chunked STT burned the shared
      // quota and could hallucinate over real finals. Chunked
      // only when Live produced nothing.
      const liveText = payload.liveFinals.map((f) => f.text).join(" ").trim();
      if (liveText) {
        await this.deliverHeardTurn(turnId, { text: liveText, leg: "live" }, turnRms, audio, record);
        return;
      }
      const decodeState = { decodeTimedOut: false };
      const chunked = await this.transcribeChunked(audio, turnRms, { decodeState });
      if (this.ended || this.failed || record.outcome !== null) return;
      record.stageWaits.sttMs = Date.now() - sttStarted;
      if (!chunked) {
        this.countTurnFailure(
          "transcribe",
          record,
          decodeState.decodeTimedOut,
          this.lastChunkedUnavailable,
        );
        return;
      }
      await this.deliverHeardTurn(turnId, chunked, turnRms, audio, record);
    } finally {
      this.rescueInFlight.delete(turnId);
    }
  }

  /**
   * V5 Phase 3 (D2): the single terminal-event exit for a turn.
   * Records the outcome in the ledger, stamps the turn record,
   * and notifies the page (diag + turn-outcome callback) so the
   * watchdog always has a turn to reason about. There is no code
   * path from "turn started" to "turn ended" that bypasses this.
   */
  private terminateTurn(record: V5TurnRecord, outcome: V5TurnOutcome, detail?: string): void {
    if (record.outcome !== null) return;
    record.outcome = outcome;
    record.outcomeAtMs = Date.now();
    record.outcomeDetail = detail ?? null;
    record.lifecycle = terminalLifecycleForOutcome(outcome);
    this.ledger.record(record.turnId, outcome, detail);
    // Dec 11: every non-delivered terminal outcome advances the
    // ordered voice gate for its sequence (a dedup/no-speech/
    // same-language/silent-window turn used to leave the gate
    // waiting on a sequence that would never enqueue, wedging
    // all later speech). Delivered turns advance via onPlayed.
    if (outcome !== "delivered") this.skipVoiceOverSeq(record.sequenceNumber);
    this.consecutiveTurnFailures = this.ledger.snapshot().consecutiveDrops;
    this.lastTurnTerminalAt = Date.now();
    try {
      this.callbacks.onTurnOutcome?.(record.turnId, outcome, detail);
    } catch {
      /* ignore */
    }
    this.callbacks.onDiagEvent?.("turn-outcome", `${record.turnId}: ${outcome}${detail ? ` — ${detail}` : ""}`);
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
    this.pendingTurnId = null;
    const turnId = this.turnIdForSeq(++this.turnSeq);
    const record = createV5TurnRecord({
      turnId,
      sequenceNumber: this.turnSeq,
      audioRms: turnRms,
      hadAudio: turnRms >= V4_SILENCE_RMS || liveFinals.length > 0,
    });
    this.turnRecords.set(turnId, record);
    try {
      this.callbacks.onTurnRecord?.({ ...record });
    } catch {
      /* ignore */
    }
    this.turnEvidence.set(turnId, {
      turnRms,
      gate: this.speechGate.threshold,
      speechMs: turnRms >= this.speechGate.threshold ? 1000 : 0,
      peakRms: turnRms,
    });
    this.callbacks.onTurnState?.(turnId, "transcribing");
    this.enqueueTurn(turnId, audio, turnRms, liveFinals, "", record);
  }

  /**
   * Test-only (S2 gate): simulate a dead recorder while Live
   * finals accumulate — the next flush must snapshot those finals
   * as a turn (or a named drop), never attach them to a later
   * turn. Drives the real flush path: finals are pushed into the
   * shared `liveFinals` array and the recorder is flagged dead so
   * it produces no blobs for the next window.
   */
  public simulateRecorderDeadForTest(): void {
    try {
      if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop();
    } catch {
      /* already stopped */
    }
    this.recorder = null;
    this.captureDegradedCount++;
    this.callbacks.onDiagEvent?.(
      "capture-degraded",
      "v4 recorder stopped by test — finals snapshotted, chunked legs from PCM buffer",
    );
  }

  /** Test-only (S2 gate): push a Live final into the shared
   * finals array, as the Live socket would. */
  public injectLiveFinalForTest(text: string): void {
    this.liveFinals.push({ text, at: Date.now() });
    this.lastLiveFinalAt = Date.now();
  }

  /** Test-only: force the next flush immediately (max-age path
   * with whatever blobs/finals are present). */
  public flushTurnForTest(): void {
    this.flushTurn();
  }

  // -- pipeline ---------------------------------------------------

  private async processTurn(
    turnId: string,
    audio: Blob,
    turnRms: number,
    liveFinals: LiveFinalEntry[],
    _livePartial: string,
    record?: V5TurnRecord,
  ): Promise<void> {
    const rec = record ?? this.turnRecords.get(turnId);
    if (this.ended || this.failed) {
      if (rec) this.terminateTurn(rec, "dropped-stale", "session ended before the turn processed");
      return;
    }
    const sttStarted = Date.now();
    const route = routeSttLegs(this.sourceLang);
    let liveText = liveFinals.map((f) => f.text).join(" ").trim();

    // Late-final grace: the server VAD endpointing lags the
    // client silence flush — a final straggling up to 1.5 s
    // behind still belongs to this turn.
    // Dec 9 (P1): the grace is cut to 500 ms when NO Live
    // partial streamed for this turn — the model produced
    // nothing for it, so a final arriving inside the window is
    // unlikely and the 1.5 s mostly burns before the chunked
    // legs run. With a partial (the model IS transcribing this
    // turn) the full grace stands: the final is imminent.
    if (!liveText && turnRms >= this.speechGate.threshold && this.liveUp && !this.liveDegraded) {
      const baseGraceMs = v4TestOverrides().lateFinalGraceMs ?? V4_LATE_FINAL_GRACE_MS;
      const graceMs = _livePartial.trim()
        ? baseGraceMs
        : Math.min(baseGraceMs, V4_LATE_FINAL_GRACE_NO_PARTIAL_MS);
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline) {
        await sleep(50);
        if (this.ended || this.failed) return;
        if (this.liveFinals.length > 0) {
          liveText = this.liveFinals.map((f) => f.text).join(" ").trim();
          this.liveFinals = [];
          this.livePartial = "";
          break;
        }
      }
    }

    const heard = await this.resolveHeard(audio, turnRms, liveText, route, rec);
    if (rec) rec.stageWaits.sttMs = Date.now() - sttStarted;
    // Dec 10 (Item 1): the head-turn rescue may already have
    // delivered this turn's heard text while resolveHeard was
    // still awaiting a slow leg — its translate tail is already
    // running detached. Do NOT terminate the record here for a
    // null heard: the turn is alive, not dropped.
    if (heard === null && this.heardDelivered.has(turnId)) return;
    // V5 Phase 3 (D2): every silent-drop site maps to a named
    // `dropped-<reason>` in the ledger — never a bare return.
    // The classification is `classifyNoHeard` (energy-based —
    // see its doc): blob presence must never count as audio.
    if (heard === null) {
      if (this.failed || this.ended) return; // session already failed — counted in fail()
      if (rec) {
        const classified = classifyNoHeard(
          turnRms,
          _livePartial,
          this.speechGate.threshold,
          V4_QUIET_SPEECH_MIN_RMS,
        );
        // Dec 13 parity QA D1: chunked legs attempted-and-failed
        // (502/429/timeout) while Live is healthy is a dead
        // FALLBACK, not an engine failure — same zero-weight
        // outcome as the all-cooled path. The old shape accrued
        // full engine weight here and maybeFailOnBudget below
        // killed the healthy session on the third such turn.
        const outcome =
          this.lastChunkedUnavailable ||
          (classified === "dropped-stt-all-legs-failed" && this.liveHealthy())
            ? "dropped-fallback-dead"
            : classified;
        const detail =
          outcome === "dropped-fallback-dead"
            ? "chunked fallback legs cooled/failed — Live session stands"
            : outcome === "dropped-stt-all-legs-failed"
              ? "speech present, all STT legs failed"
              : outcome === "dropped-quiet-speech"
                ? `rms ${turnRms.toFixed(3)} < gate ${this.speechGate.threshold.toFixed(4)} with audio energy present, no Live final`
                : `quiet: rms ${turnRms.toFixed(3)} < gate ${this.speechGate.threshold.toFixed(4)}, no final`;
        this.terminateTurn(rec, outcome, detail);
        // Engine-side failure: the budget check lives here as
        // well as in countTurnFailure (which normally counts
        // this case first) — either path must fail the session
        // when the budget is exhausted.
        if (outcome === "dropped-stt-all-legs-failed") this.maybeFailOnBudget("transcribe");
      }
      return; // session already failed, or no speech
    }
    if (this.ended || this.failed) return;

    await this.deliverHeardTurn(turnId, heard, turnRms, audio, rec, route);
  }

  /**
   * Dec 9 (P1): the post-STT half of a turn — shared by the
   * serial pump (processTurn) and the bounded-wait rescue
   * (rescueQueuedTurn), so a rescued turn gets the exact
   * same guards as a pumped one: no-speech, dedup, LID,
   * bleed, hallucination, same-language, translate,
   * voice-over, terminal outcome. The caller owns STT
   * (resolveHeard for the pump, transcribeChunked for the
   * rescue) and the stageWaits.sttMs stamp.
   */
  private async deliverHeardTurn(
    turnId: string,
    heard: { text: string; leg: V4SttLeg },
    turnRms: number,
    audio: Blob,
    record?: V5TurnRecord,
    route: ReturnType<typeof routeSttLegs> = routeSttLegs(this.sourceLang),
  ): Promise<void> {
    const rec = record ?? this.turnRecords.get(turnId);
    // Dec 10 (Item 1): first deliverer wins — the pump and the
    // head-turn rescue race on the same turn; the second call is
    // a no-op, never a duplicate line or a second translate.
    // The claim is set here, before the guards: whichever caller
    // claims the turn also delivers-or-terminates it, so a later
    // null-heard in processTurn must not terminate it (see there).
    if (this.heardDelivered.has(turnId)) return;
    this.heardDelivered.add(turnId);
    // No-speech turn (Dec 6 UAT, room 6yec32): Whisper returns
    // " ." and Gemini "00" for silence/tone/noise — a turn with
    // no letters is NO SPEECH: never recorded, never translated,
    // never counted as missed. (The silence gate already kept
    // silent turns away from OpenRouter; this is the second net.)
    // V5 Phase 3 (D2): it is still a COUNTED terminal outcome
    // (`dropped-no-speech-detected`, 1/3 weight) — the gate
    // stays a routing rule, never a free outcome.
    // Dec 10 (guest-stall fix): a FILLER-ONLY turn ("हम्म हम्म
    // हम्म", "um um") is the same shape — a thinking noise, not
    // a sentence. The V4 route's prompt tells the model to output
    // empty for fillers and the chain treats empty as starvation
    // failure, so every filler cost a FULL failure (weight 1)
    // toward the 3-failure budget (live probe: the filler 502s
    // deterministically). It terminates here as
    // `dropped-no-speech-detected` (1/3 weight) and never
    // reaches translate. The lexicon is deliberately narrow
    // (lib/peer.ts isFillerOnly): a repeated meaningful word
    // ("no no no") is real speech and still translates.
    const fillerOnly = isFillerOnly(heard.text);
    if (!hasSpeechText(heard.text) || fillerOnly) {
      if (rec) this.terminateTurn(rec, "dropped-no-speech-detected", fillerOnly ? `filler-only heard text: "${heard.text.slice(0, 40)}"` : `heard text has no speech: "${heard.text.slice(0, 40)}"`);
      return;
    }

    // Dec 16 language lock: dominant script outside the
    // selected pair (Gujarati hallucinated on silence in an
    // EN<->TE call) is no-speech, never a transcript row. A
    // foreign minority inside pair speech (code-mix) stands.
    // Fix round 2 (D4): shown rows retract at ANY energy — a
    // speculative translation of a language-locked final must
    // never promote to a held final.
    const lockViolation = languageLockViolation(heard.text, [this.sourceLang, this.targetLang]);
    if (lockViolation) {
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `v4 ${lockViolation} — dropped: "${heard.text.slice(0, 60)}" (rms ${turnRms.toFixed(3)})`,
      );
      if (rec) {
        this.terminateTurn(
          rec,
          "dropped-no-speech-detected",
          `retract-invented: ${lockViolation}`,
        );
      }
      return;
    }

    // Dedup (Dec 6): the same sentence from the same speaker
    // within 10 s is a repeat delivery — dropped, line + voice.
    // A genuine repeat after the window still comes through.
    // Dec 8 (QA BUG-2): compare with sameTurnText() — spelling +
    // digit normalisation — not raw text, so a repeat rendered
    // once as digits and once as words ("3 बजे" / "तीन बजे")
    // is still one turn. The raw text is stored so the next
    // comparison normalises both sides the same way.
    // V5 Phase 3 (D2 + §4.5): a dedup hit is a terminal event
    // (`dropped-duplicate`, 0 weight) — surfaced, never silent.
    // In v5Mode the registry decides (segment identity +
    // canonical text, no time expiry; a failed turn arms dedup
    // and its retry can still succeed); in V4 mode the proven
    // 10 s last-delivered comparison is kept.
    if (this.v5Mode) {
      const canonical = heard.text.trim().toLowerCase().replace(/\s+/g, " ");
      const verdict = this.committedRegistry.classify({
        segmentId: turnId,
        canonicalText: canonical,
        audioStartMs: rec?.audioStartMs ?? null,
        audioEndMs: Date.now(),
        otherSpeechSince: this.otherSpeechSinceLastCommit !== null && this.otherSpeechSinceLastCommit !== canonical,
      });
      if (verdict === "duplicate") {
        this.callbacks.onDiagEvent?.("quiet-note", `v5 dedup: registry duplicate — "${heard.text.slice(0, 60)}"`);
        if (rec) this.terminateTurn(rec, "dropped-duplicate", `registry duplicate of committed text "${heard.text.slice(0, 60)}"`);
        return;
      }
    } else if (
      this.lastDeliveredHeard &&
      sameTurnText(heard.text, this.lastDeliveredHeard.raw, this.sourceLang) &&
      Date.now() - this.lastDeliveredHeard.at < V4_DEDUP_MS
    ) {
      this.callbacks.onDiagEvent?.("quiet-note", `v4 dedup: repeat within 10 s — "${heard.text.slice(0, 60)}"`);
      if (rec) this.terminateTurn(rec, "dropped-duplicate", `repeat within 10 s — "${heard.text.slice(0, 60)}"`);
      return;
    }

    // Dec 9 (V5 seamless fix) — per-speaker language routing.
    // Tag the stable heard text with Phase 3 LID and store the
    // dominant language on the turn: the feed label reads the
    // DETECTED language, never the peer's declared language
    // (the Dec 9 "Hindi:" label was the declared language on
    // English/Dutch/Spanish words). The Live session stays on
    // selected-first candidates (languageCodes below) — pinning did not
    // rescue te (§16.2: 0.433 pinned vs 0.445 auto) and would
    // mis-transcribe a speaker who switches language mid-call;
    // labelling by detected language is the safer default, with
    // te/gu still confirmed by OpenRouter.
    const lid = tagStableSegment(heard.text, { priorSegments: this.lidPriorSegments });
    this.noteLidSegment(heard.text, lid);
    const detectedLang: Lang | null = lid.dominant === "unknown" ? null : (lid.dominant as Lang);
    const meta: EngineTurnMeta = { turnId, detectedLang, turnRms, sameLanguage: false };

    // Dec 16 language lock (romanised): pure romanised speech in
    // a language outside the selected pair (e.g. roman Gujarati
    // in EN<->TE) with no pair-language code-switch span is a
    // silence/noise hallucination shape, not a turn.
    if (
      detectedLang !== null &&
      detectedLang !== "en" &&
      detectedLang !== this.sourceLang &&
      detectedLang !== this.targetLang &&
      !lid.spans.some((sp) => sp.lang === this.sourceLang || sp.lang === this.targetLang)
    ) {
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `v4 language-lock: romanised ${detectedLang} outside selected pair ${this.sourceLang}/${this.targetLang} — dropped`,
      );
      if (rec) {
        this.terminateTurn(
          rec,
          "dropped-no-speech-detected",
          `retract-invented: language-lock romanised ${detectedLang}`,
        );
      }
      return;
    }

    // Bleed guard: the other peer's voice re-entering this mic
    // at bleed-level RMS, detected in the other peer's language
    // (the translation target). Filtered, never shown, 0 weight.
    if (
      // Fix round 2 (D4): speculative-shown never bypasses the
      // bleed guard at any energy — bleed is the other peer's
      // voice, and a shown speculative of it retracts below.
      detectedLang !== null &&
      !lid.codeSwitch &&
      // D5: Roman te/gu markers mean real mixed speech, not bleed.
      !hasRomanTeGuMarkers(heard.text, this.targetLang) &&
      isBleedSegment({ detectedLang, otherLang: this.targetLang, turnRms, speechGate: this.speechGate.threshold })
    ) {
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `v4 bleed dropped — "${heard.text.slice(0, 60)}" detected ${detectedLang} at rms ${turnRms.toFixed(3)}`,
      );
      if (rec) this.terminateTurn(rec, "dropped-bleed", `retract-invented: bleed ${detectedLang} at rms ${turnRms.toFixed(3)}`);
      return;
    }

    // Hallucination guard (Dec 16 rewrite + Dec 17 ambient
    // round; Dec 9/13 history in QUALITY-BAR #53/#60/#61).
    // Dec 16: a QUIET single-leg final (turnRms below the
    // device speech gate, incl. rms ~0) never stands
    // unconfirmed — rms==0 exemption removed, speculative-
    // shown bypass removed, cooled confirm legs no longer let
    // it stand (rms < quiet floor retracts; quiet-but-real
    // drops held for rescue).
    // Dec 17 (room gzse79): the delivered inventions
    // ("Thank you.", "Okay.", "That's okay.", "Good evening,
    // Ms.", "Bello.", repetition gibberish) all cleared the
    // adaptive gate on ambient/other-phone energy, so no
    // confirmation ever ran. Now lib/hallucination-guard
    // classifies every final against measured evidence:
    // repetition loops / subtitle credits reject outright;
    // a short stock phrase in the ambient band (<0.004)
    // without voice-like sustained energy, and multi-word
    // finals over implausibly little speech, must be
    // corroborated by a second leg agreeing on the same
    // words — unconfirmed retracts (never held as a failed
    // row: it was never verified speech). Long quiet
    // sentences and clear-energy speech pay no tax.
    const evidence: TurnAudioEvidence =
      this.turnEvidence.get(turnId) ?? {
        turnRms,
        gate: this.speechGate.threshold,
        speechMs: turnRms >= this.speechGate.threshold ? 1000 : 0,
        peakRms: turnRms,
      };
    const risk = classifyHeardRisk(heard.text, evidence);
    const gateDiag = (decision: string) =>
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `v4 turn-gate leg=${heard.leg} rmsBucket=${rmsBucket(turnRms)} gate=${this.speechGate.threshold.toFixed(4)} speechMs=${evidence.speechMs} peakBucket=${rmsBucket(evidence.peakRms)} words=${wordCount(heard.text)} risk=${risk.risk}${risk.risk !== "none" ? `:${risk.reason}` : ""} decision=${decision}`,
      );
    if (risk.risk === "reject") {
      gateDiag("retracted");
      if (rec) {
        this.terminateTurn(rec, "dropped-no-speech-detected", `retract-invented: ${risk.reason}`);
      }
      return;
    }
    const quietSingleLeg = turnRms < this.speechGate.threshold && heard.leg === "live";
    if (quietSingleLeg || risk.risk === "confirm") {
      // All-502 chunked cooldown: do not re-probe dead legs on
      // every quiet turn (quota), unless Live is exhausted and
      // chunked is the only path left. Unconfirmed still never
      // stands — the drop/retract below applies either way.
      const confirmed =
        this.isChunkedCoolingDown() && this.liveExhaustion.health !== "exhausted"
          ? null
          : await this.transcribeChunked(audio, turnRms, { confirmOnly: true });
      const agrees =
        confirmed !== null && sameTurnText(confirmed.text, heard.text, this.sourceLang);
      if (!agrees) {
        const noEnergy = turnRms < V4_QUIET_SPEECH_MIN_RMS;
        // Dec 20: a correction that is itself confirm-risk
        // (e.g. an ambient stock phrase from the second leg)
        // is not corroborated speech — delivering it would
        // swap one invention for another. Risk must be none.
        if (confirmed && !noEnergy && hasSpeechText(confirmed.text) && classifyHeardRisk(confirmed.text, evidence).risk === "none") {
          // Correction: a second leg heard different real words
          // at real energy — deliver ITS text, not the invention.
          this.callbacks.onDiagEvent?.(
            "quiet-note",
            `v4 hallucination guard — quiet Live final corrected by ${confirmed.leg}: "${heard.text.slice(0, 40)}" -> "${confirmed.text.slice(0, 40)}" (rms ${turnRms.toFixed(3)})`,
          );
          heard = confirmed;
          gateDiag("corrected-by-confirm");
        } else {
          const retract = noEnergy || risk.risk === "confirm";
          this.callbacks.onDiagEvent?.(
            "quiet-note",
            `v4 hallucination guard — unconfirmed quiet single-leg final ${retract ? "retracted" : "dropped"}: "${heard.text.slice(0, 60)}" (rms ${turnRms.toFixed(3)}, confirm ${confirmed ? "disagreed" : "unavailable"})`,
          );
          gateDiag(retract ? "retracted-unconfirmed" : "dropped-unconfirmed");
          if (rec) {
            this.terminateTurn(
              rec,
              "dropped-quiet-speech",
              retract
                ? risk.risk === "confirm"
                  ? `retract-invented: unconfirmed ${risk.reason}`
                  : `retract-invented: unconfirmed rms~0 final (rms ${turnRms.toFixed(3)})`
                : `unconfirmed quiet final (rms ${turnRms.toFixed(3)})`,
            );
          }
          return;
        }
      } else {
        gateDiag("confirmed-agree");
      }
    } else {
      gateDiag("delivered");
    }

    // Same-language: the speaker spoke the TARGET language
    // already ("Thank you." → "Thank you."). Do NOT run the
    // translate leg — the passthrough is not a translation.
    // The turn is delivered heard-only (one line) and counted
    // delivered-original-only.
    // Dec 11 code-mix: a code-switched turn whose DOMINANT
    // language equals the target still translates — the mixed
    // words carry meaning the listener needs rendered (Roman
    // Hinglish dominant-en into an English target was passing
    // through untranslated). Same-language is pure target only.
    // Dec 11 fix round (D5): Roman Telugu/Gujarati markers
    // scattered through an English-dominant turn also exempt it
    // — scattered 1-word marker runs are absorbed by LID, so
    // codeSwitch alone missed them (QA case 8 shape).
    if (detectedLang !== null && detectedLang === this.targetLang && !lid.codeSwitch && !hasRomanTeGuMarkers(heard.text, this.targetLang)) {
      const displaySame = normalizeDisplayText(stripStrayTrailingToken(heard.text), this.sourceLang);
      const sameMeta: EngineTurnMeta = { ...meta, sameLanguage: true, patchSeq: this.nextPatchSeq() };
      this.translatedFinalIds.add(turnId);
      this.callbacks.onHeardText(displaySame, true, sameMeta);
      this.callbacks.onTranslatedText("", true, { ...sameMeta, patchSeq: this.nextPatchSeq() });
      this.processedTurns++;
      this.lastDeliveredHeard = { raw: heard.text, at: Date.now() };
      if (this.v5Mode) {
        const canonical = heard.text.trim().toLowerCase().replace(/\s+/g, " ");
        this.committedRegistry.record({
          segmentId: turnId,
          canonicalText: canonical,
          status: "committed",
          committedAt: Date.now(),
          audioStartMs: rec?.audioStartMs ?? null,
          audioEndMs: Date.now(),
        });
        this.committedCanonicals.add(canonical);
        this.otherSpeechSinceLastCommit = canonical;
      }
      if (rec) this.terminateTurn(rec, "delivered-original-only", "heard already in target language");
      this.consecutiveTurnFailures = 0;
      return;
    }

    // Display normalisation (digits→words in the source language):
    // display only — the translation leg receives the raw heard
    // text, so a digit on screen is never a meaning loss.
    const displayText = normalizeDisplayText(stripStrayTrailingToken(heard.text), this.sourceLang);
    this.callbacks.onHeardText(displayText, true, { ...meta, patchSeq: this.nextPatchSeq() });
    this.callbacks.onTurnState?.(turnId, "translating");
    if (rec) rec.lifecycle = "translating";
    // Dec 10 (Item 1): translation LEAVES the serial pump.
    // The translate leg (up to 10 s: 2 legs x 4 s + overhead)
    // plus the voice-over used to hold the pump, so every later
    // turn waited behind it — the compounding head-of-line
    // blocking behind the Dec 9 host-side 5–16 s turns (the
    // per-direction upstreams are symmetric — see the Dec 10
    // probe: hi->en 501–619 ms vs en->hi 343–466 ms upstream,
    // stt-live TTFT 760 vs 773 ms — so the lag was queueing,
    // not Hindi). The heard text is already on screen; the
    // translate tail runs detached, attaches its result by turn
    // id, and the pump moves on to the next turn's STT at once.
    // The page-level 6 s watchdog still rescues a translate
    // that never lands.
    void this.translateAndDeliver(turnId, heard, meta, audio, rec, route);
  }

  /**
   * Dec 10 (Item 1) — the post-heard half of a turn, detached
   * from the serial pump (see deliverHeardTurn). Runs translate,
   * delivers the translated text by turn id, then speaks it in
   * turn order through the ordered voice-over queue. Every exit
   * advances the queue gate (speak, skip, or fail) so a dead
   * translation can never wedge later speech.
   */
  private async translateAndDeliver(
    turnId: string,
    heard: { text: string; leg: V4SttLeg },
    meta: EngineTurnMeta,
    audio: Blob,
    record?: V5TurnRecord,
    route: ReturnType<typeof routeSttLegs> = routeSttLegs(this.sourceLang),
  ): Promise<void> {
    const rec = record ?? this.turnRecords.get(turnId);
    const seq = rec?.sequenceNumber ?? 0;
    const skipSpeech = (): void => {
      this.skipVoiceOverSeq(seq);
    };
    const translateStarted = Date.now();
    // D7: the final owns the turn from here — abort any
    // speculative call still in flight for it and drop its
    // result if it lands anyway (finalTranslateStartedIds).
    this.finalTranslateStartedIds.add(turnId);
    // Dec 16 finals priority + Dec 20: a final translation
    // aborts ANY speculative call in flight (not only its own
    // turn's) AND sheds speculation device-wide for a short
    // window — speculative is shed BEFORE finals compete for
    // the 10 RPM budget, never the other way round.
    this.shedSpeculative("final translate priority", FINAL_SPEC_SHED_MS);
    // Dec 11 (B+D): streaming final translation. Interim text
    // emits as it generates (throttled in translate()); the
    // first complete clause enqueues for speech immediately
    // (ordered queue — it cannot jump an earlier turn), later
    // clauses follow, and the final remainder completes the
    // entry. spokenPrefix tracks exactly what was voiced from
    // the stream so the remainder never double-speaks.
    let spokenPrefix = "";
    let clauseScanFrom = 0;
    const onInterim = (interim: string): void => {
      if (this.ended || this.failed) return;
      // Fix round 2 (D5): empty interim = stream reset with no
      // replacement (every leg rejected/failed). Clear the
      // abandoned streamed text from the row + sync; the heard
      // row stands for rescue/retry, never promotes invented
      // streamed text to a held final.
      if (!interim.trim()) {
        if (!this.translatedFinalIds.has(turnId)) {
          this.callbacks.onTranslatedText("", false, {
            ...meta, patchSeq: this.nextPatchSeq(), clearTranslated: true,
          });
        }
        return;
      }
      // Astra Dec 20 validation gateway on the streamed interim
      // (script leakage stripped/withheld, loop/credit withheld,
      // x2 deduped) — same rules as the final, before display,
      // sync, or clause TTS.
      const gateway = validateTranslatedText(interim, {
        isFinal: false,
        targetLang: this.targetLang,
      });
      if (gateway.action !== "pass" || !gateway.text.trim()) return;
      const shown = gateway.text;
      if (!this.translatedFinalIds.has(turnId)) {
        this.callbacks.onTranslatedText(shown, false, { ...meta, patchSeq: this.nextPatchSeq() });
      }
      if (!this.speakTranslation) return;
      for (;;) {
        const found = nextClause(shown, clauseScanFrom);
        if (!found) break;
        clauseScanFrom = found.endIndex;
        spokenPrefix = shown.slice(0, found.endIndex).trim();
        this.enqueueVoiceClause(seq, found.clause, turnId);
      }
    };
    // Dec 11 fix round (D4): stream reset (mid-stream failure
    // -> fallback replaces the partial whole) resets clause
    // state — the replacement's opening clause is voiced from
    // scratch, and queued abandoned clause parts are dropped
    // so they cannot speak ahead of it.
    const onStreamReset = (): void => {
      spokenPrefix = "";
      clauseScanFrom = 0;
      this.clearQueuedVoiceClauses(seq);
    };
    const translated = await this.translate(heard.text, rec, onInterim, onStreamReset);
    if (rec) rec.stageWaits.translateMs = Date.now() - translateStarted;
    // V5 Phase 3 (D2): `translate() === null` (legs failed) and
    // empty translation `""` (starvation) are BOTH full-weight
    // terminal failures — `""` is never treated as a delivered
    // translation.
    if (translated === null) {
      // Counted inside translate() (the record is already
      // terminated there); the speech gate still advances.
      skipSpeech();
      return;
    }
    if (!translated.trim()) {
      if (rec && rec.outcome === null) {
        this.terminateTurn(rec, "dropped-empty-translation", "translate() returned empty (starvation)");
        // Engine-side failure (the translate chain starved): fail
        // the session when the budget is exhausted. The
        // `translate() === null` path is counted inside
        // translate() → countTurnFailure; this empty-string path
        // is the only live engine-failure branch that was
        // terminating without the check (found by the V5-D2 gate
        // review).
        this.maybeFailOnBudget("translate");
      }
      skipSpeech();
      return;
    }
    if (this.ended || this.failed) {
      skipSpeech();
      return;
    }
    // Astra Dec 20 validation gateway on the final: all-foreign
    // script / loop / x2 / credit never delivers as the turn —
    // the heard-final row stands for page rescue re-translation.
    const finalGateway = validateTranslatedText(translated, {
      isFinal: true,
      targetLang: this.targetLang,
    });
    if (finalGateway.action !== "pass") {
      // QA Dec 20 D2: drop this turn's QUEUED streamed clauses
      // before terminate/skip — both complete the voice entry
      // and drain it, so a queued clause of the rejected final
      // would otherwise still speak (skipVoiceOverSeq completes
      // an entry, it does not clear it; cf. the 429-reset path).
      // Clear must precede terminateTurn: its skip drains
      // synchronously up to the first voiceOver await. A clause
      // already audible cannot be un-played.
      this.clearQueuedVoiceClauses(seq);
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `v4 final rejected by validation gateway (${finalGateway.reasons.join(",")}) — queued clauses cleared, rescue re-translates`,
      );
      if (rec && rec.outcome === null) {
        this.terminateTurn(rec, "dropped-translate-failed", `validation gateway: ${finalGateway.reasons.join(",")}`);
      }
      skipSpeech();
      return;
    }
    this.processedTurns++;
    this.lastDeliveredHeard = { raw: heard.text, at: Date.now() };
    if (this.v5Mode) {
      const canonical = heard.text.trim().toLowerCase().replace(/\s+/g, " ");
      this.committedRegistry.record({
        segmentId: turnId,
        canonicalText: canonical,
        status: "committed",
        committedAt: Date.now(),
        audioStartMs: rec?.audioStartMs ?? null,
        audioEndMs: Date.now(),
      });
      this.committedCanonicals.add(canonical);
      this.otherSpeechSinceLastCommit = canonical;
    }
    this.translatedFinalIds.add(turnId);
    this.callbacks.onTranslatedText(translated, true, { ...meta, patchSeq: this.nextPatchSeq() });
    this.callbacks.onTurnState?.(turnId, "speaking");
    if (rec) rec.lifecycle = "speaking";
    this.recentContext.push(`${heard.text.trim().slice(0, 120)} => ${translated.trim().slice(0, 120)}`);
    while (this.recentContext.length > 2) this.recentContext.shift();
    const ttsStarted = Date.now();
    if (this.speakTranslation) {
      // Ordered speech: the queue speaks turns in sequence
      // order and calls back when this turn's utterance ends
      // (or the session ends first) — that is when the turn
      // closes as delivered and the diag counts it played.
      // Speak only the unspoken remainder — clauses voiced from
      // the stream are never repeated. A REVISED final (D4)
      // voices its whole text incl. the opening clause; queued
      // abandoned clause parts are cleared first so the opening
      // is not spoken twice in two wordings.
      // QA D1: register the full played text at translated-
      // final, before the utterance sounds (clause onStarts
      // refresh it; registration is idempotent page-side).
      try {
        this.callbacks.onVoiceOverText?.(translated);
      } catch { /* echo registration only */ }
      if (finalRevisesSpokenPrefix(translated, spokenPrefix)) {
        this.clearQueuedVoiceClauses(seq);
      }
      const remainder = unspokenRemainder(translated, spokenPrefix);
      this.enqueueVoiceOver(seq, remainder, turnId, {
        ttsStarted,
        onPlayed: (voiced) => {
          if (voiced && !this.ended && !this.failed) this.callbacks.onTurnPlayed?.(translated);
          this.callbacks.onTurnState?.(turnId, "done");
          if (rec) rec.stageWaits.ttsMs = Date.now() - ttsStarted;
          if (rec && rec.outcome === null) this.terminateTurn(rec, "delivered");
          this.consecutiveTurnFailures = 0;
        },
      });
    } else {
      // Speak toggled off mid-stream: close any clause entry so
      // the ordered gate never wedges.
      this.skipVoiceOverSeq(seq);
      if (rec) rec.stageWaits.ttsMs = Date.now() - ttsStarted;
      this.callbacks.onTurnState?.(turnId, "done");
      if (rec && rec.outcome === null) this.terminateTurn(rec, "delivered");
      this.consecutiveTurnFailures = 0;
    }
    // Delayed Groq Whisper confirmatory (hi/en only — diag only).
    if (route.delayedConfirmatory === "groq-whisper") {
      this.scheduleWhisperConfirm(audio, heard.text);
    }
  }

  /** Dec 9: fold one LID-tagged segment into the rolling
   * context window (last 10) that the next tag scores against.
   * Memory-only; never logged, never sent anywhere. */
  private noteLidSegment(text: string, result: ReturnType<typeof tagStableSegment>): void {
    const langs: LidContextSegment["langs"] = [];
    const wordsByLang: LidContextSegment["wordsByLang"] = {};
    for (const span of result.spans) {
      if (span.lang === "unknown") continue;
      if (!langs.includes(span.lang)) langs.push(span.lang);
      const words = span.text.split(/\s+/).filter(Boolean);
      wordsByLang[span.lang] = [...(wordsByLang[span.lang] ?? []), ...words];
    }
    // The segment's own text may hold words the spans absorbed
    // (borrowings); the span words above are the scored ones.
    void text;
    this.lidPriorSegments.push({ dominant: result.dominant, codeSwitch: result.codeSwitch, langs, wordsByLang });
    while (this.lidPriorSegments.length > 10) this.lidPriorSegments.shift();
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
    record?: V5TurnRecord,
  ): Promise<{ text: string; leg: V4SttLeg } | null> {
    if (liveText) {
      // te/gu: OpenRouter confirms/corrects (behind the gate) —
      // but only inside V4_CONFIRM_BUDGET_MS (Dec 12 STT fix):
      // the correction used to gate every te/gu final for its
      // full roundtrip. Past the budget the Live final stands
      // and delivers now; the late correction is discarded.
      if (route.confirmatory === "openrouter") {
        let confirmSettled = false;
        // Dec 13 holding: abort the confirm fetch when the
        // budget expires — a discarded correction must not keep
        // burning upstream time behind the delivered final.
        const confirmAbort = new AbortController();
        const confirmed = await Promise.race([
          this.confirmWithOpenRouter(audio, turnRms, confirmAbort.signal).then((v) => {
            confirmSettled = true;
            return v;
          }),
          sleep(V4_CONFIRM_BUDGET_MS).then(() => {
            // Only report when the budget actually expired first
            // (QA Dec 12: the uncancelled sleep fired the note on
            // every te/gu turn, even when correction won fast).
            if (!confirmSettled) {
              confirmAbort.abort();
              this.callbacks.onDiagEvent?.(
                "quiet-note",
                `v4 confirm budget ${V4_CONFIRM_BUDGET_MS}ms spent — Live final stands`,
              );
            }
            return null;
          }),
        ]);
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
    if (turnRms < this.speechGate.threshold) {
      // Silent turn + no Live final = no speech. Live returns ""
      // honestly on silence — never send it to OpenRouter (the
      // gate) and never record it as a turn.
      return null;
    }
    // Speech happened but Live produced no final (degraded leg,
    // VAD miss, or a reconnect gap) — chunked fallback, in order:
    // Live-chunk (same model, per-turn POST) → OpenRouter →
    // Groq Whisper (hi/en only; never te/gu). Dec 9: when the
    // chunked legs are cooling down after an all-502 turn, do
    // NOT re-probe them — the turn still terminates (counted
    // below) but makes no provider calls, so a dead upstream
    // cannot burn quota or mint budget turn after turn.
    if (this.isChunkedCoolingDown() && this.liveExhaustion.health !== "exhausted") {
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        "v4 chunked legs cooling down — dead fallback, Live session stands, no re-probe",
      );
      return this.countTurnFailure("transcribe", record, false, true);
    }
    if (this.isChunkedCoolingDown()) {
      // Dec 16: Live exhausted + chunked-all cooldown = zero
      // legs. Probe the non-Groq chunked legs anyway (their own
      // per-leg cooldowns still respected inside
      // transcribeChunked) — OpenRouter/Gemini must actually run.
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        "v4 Live exhausted — probing OpenRouter/Gemini chunked legs despite chunked-all cooldown",
      );
    }
    // Dec 9 (P1): the decode-timeout flag is per-turn state,
    // not an instance field — the bounded-wait rescue runs
    // transcribeChunked concurrently with the head turn, and a
    // shared flag would misclassify the head turn's failure.
    const decodeState = { decodeTimedOut: false };
    const chunked = await this.transcribeChunked(audio, turnRms, { decodeState });
    if (chunked) return chunked;
    return this.countTurnFailure(
      "transcribe",
      record,
      decodeState.decodeTimedOut,
      this.lastChunkedUnavailable,
    );
  }

  /** te/gu confirmation: the turn blob through OpenRouter, behind
   * the silence gate. Returns the transcript, or null when the
   * gate blocks it / the leg fails (the Live text stands). */
  private async confirmWithOpenRouter(audio: Blob, turnRms: number, signal?: AbortSignal): Promise<string | null> {
    // Dec 13 parity: Live already heard this turn (confirm runs
    // only on a Live final) — the analyser-scale gate must not
    // strip the host confirm (13x host, 0x guest in the log).
    if (!shouldSendToOpenRouter(turnRms, this.speechGate.threshold, true)) {
      this.callbacks.onDiagEvent?.("quiet-note", "v4 silence gate: te/gu turn not sent to OpenRouter");
      return null;
    }
    if (isLegCooled("v4:openrouter")) return null;
    try {
      const wav = await this.wavForLegs(audio);
      if (!wav) return null;
      const form = buildSttFormData("openrouter", wav, this.effectiveContext(), this.sourceLang);
      const res = await fetchWithTimeoutAndSignal(
        this.fetchFn,
        "/api/v4/stt-openrouter",
        { method: "POST", body: form },
        V4_TRANSCRIBE_TIMEOUT_MS,
        signal,
      );
      if (res === null || !res.ok) {
        if (res) await this.noteLegResponse("openrouter", res);
        return null;
      }
      const data = (await res.json()) as { text?: string };
      const text = typeof data.text === "string" ? data.text : null;
      // Dec 13 QA D3: a wrong-script confirmation (Whisper-class
      // Tamil garbage on Telugu) must not override the Live
      // text — unusable means the Live final stands.
      if (text && text.trim() && !sttResultUsableForPair(text, this.sourceLang, this.targetLang)) {
        this.callbacks.onDiagEvent?.("quiet-note", "v4 openrouter confirm dropped — language-lock/unsupported-script transcript, Live text stands");
        return null;
      }
      return text;
    } catch {
      return null;
    }
  }

  /** Chunked fallback for a turn with no Live final.
   *
   * Dec 11 latency-first (C): for hi/en the two fast free legs —
   * live-chunk (Gemini Transcribe Live per-turn POST) and Groq
   * Whisper (~0.9 s, fastest healthy leg in the Dec 11 probe) —
   * run in PARALLEL, first success wins, loser aborted.
   * OpenRouter runs only if both fail (it is slower and burns
   * credit; the old serial order live-chunk -> OpenRouter ->
   * Whisper put the fastest leg last behind two 8 s timeouts —
   * with gemini-transcribe DOWN that was the guest-stall shape).
   * te/gu run serial OpenRouter -> live-chunk (Dec 12 STT fix,
   * inverted from live-chunk first): OpenRouter is the te/gu
   * quality authority (WER routing, §16.7) and measured ~4x
   * faster than the realtime-replay live-chunk leg on long
   * turns; Whisper cannot do te/gu at all, and racing a weaker
   * leg against the authority would either waste credit or
   * silently downgrade te/gu transcripts. confirmOnly (the
   * hallucination guard's confirmation probe) stays serial in
   * the old live-chunk-first order, so its same-text semantics
   * are unchanged.
   *
   * Code-mix (Dec 11): every leg sends language "auto" — never
   * the declared language — so mixed words are captured as
   * spoken whatever pair was selected. (Live client session is
   * already selected-first candidates; Whisper omits language on auto;
   * the OpenRouter prompt preserves code-mixed words. Pinning
   * did not rescue te in §16.2 — 0.433 pinned vs 0.445 auto —
   * so auto costs no WER.)
   *
   * V5 Phase 3 (S1): the decode is bounded (5 s). A hung decode
   * falls through; its late completion is discarded. If no leg
   * produces text after a decode timeout, the terminal outcome
   * is `dropped-decode-timeout`. */
  /** Dec 13 parity: the ONLY audio a chunked leg may send is
   * self-contained WAV. PCM-sliced turn audio already is;
   * a capture-dead recorder blob is decoded once — and if the
   * decode fails (headerless slice) the leg is unavailable,
   * never sent raw to 400 upstream. */
  private async wavForLegs(audio: Blob): Promise<Blob | null> {
    if ((audio.type || "").toLowerCase().includes("wav")) return audio;
    try {
      return await blobToWav16kBounded(audio, this.audioCtx, V4_DECODE_TIMEOUT_MS);
    } catch {
      return null;
    }
  }

  /** Record a leg response: deterministic shape refusal cools
   * the leg persistently (10 min, survives restart); 429 cools
   * 60 s; plain 502 cools 60 s (Dec 24 te/gu audit — a Google
   * leg's plain 502 also cools its Google sibling, so the
   * second Google leg is skipped while cooled instead of
   * burning a serial probe per turn). Returns nothing —
   * callers fail fast to the next leg. */
  private async noteLegResponse(name: string, res: Response | null): Promise<void> {
    if (!res || res.ok) return;
    let upstreamStatus: number | null = null;
    let detail = "";
    try {
      const data = (await res.clone().json()) as { upstreamStatus?: unknown; detail?: unknown };
      if (typeof data.upstreamStatus === "number") upstreamStatus = data.upstreamStatus;
      if (typeof data.detail === "string") detail = data.detail.slice(0, 160);
    } catch { /* non-JSON error body */ }
    if (isDeterministicShapeRefusal(res.status, upstreamStatus)) {
      coolLeg(`v4:${name}`, DETERMINISTIC_LEG_COOLDOWN_MS);
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `v4 ${name} leg deterministic ${upstreamStatus ?? res.status} — leg cooled 10 min (persistent), failing fast${detail ? ` — ${detail}` : ""}`,
      );
    } else if (res.status === 429 || upstreamStatus === 429) {
      // Dec 16: daily RPD exhausted (100/100) will not recover
      // in 60 s — cool 30 min so finals go straight to the
      // OpenRouter/Gemini legs instead of re-429ing every turn.
      const daily = /per day|\bRPD\b|\bTPD\b|daily/i.test(detail);
      coolLeg(`v4:${name}`, daily ? 30 * 60_000 : 60_000);
      this.callbacks.onDiagEvent?.("quiet-note", `v4 ${name} leg 429${daily ? " daily-limit" : ""} — cooled ${daily ? "30min" : "60s"}`);
      if (name.includes("groq")) this.shedSpeculative(`${name} 429`);
    } else {
      const cooled = coolLegOnPlain502(`v4:${name}`, res.status, upstreamStatus);
      if (cooled.length > 0) {
        this.callbacks.onDiagEvent?.(
          "quiet-note",
          `v4 ${name} leg plain 502 — cooled 60s${cooled.length > 1 ? " (+ Google sibling skipped while cooled)" : ""}, failing fast${detail ? ` — ${detail}` : ""}`,
        );
      }
    }
  }

  private async transcribeChunked(
    audio: Blob,
    turnRms: number,
    opts?: { confirmOnly?: boolean; decodeState?: { decodeTimedOut: boolean } },
  ): Promise<{ text: string; leg: V4SttLeg } | null> {
    if (opts?.decodeState) opts.decodeState.decodeTimedOut = false;
    // Per-leg HTTP statuses — an all-502 turn arms the 60 s
    // chunked backoff (tail of this function). Timeouts / network
    // errors are recorded as such, never as 502s. A race loser's
    // abort records "network", but the winner returns before the
    // cooldown check, so it can never arm or block the backoff.
    const legStatuses: Array<number | "timeout" | "network" | null> = [];
    // Dec 13 holding: deterministic upstream 400 (request
    // shape — e.g. mp4 bytes named .webm) will fail identically
    // every turn. Cool THAT leg for 10 min and fail fast to the
    // next leg instead of burning the retry budget re-asking.
    const legCooled = (name: string): boolean => isLegCooled(`v4:${name}`);
    const noteLegResponse = (name: string, res: Response | null): Promise<void> =>
      this.noteLegResponse(name, res);
    // Dec 13 parity: decode ONCE to WAV for every leg; a dead
    // decode = dead fallback (budget-safe), never raw slices.
    this.lastChunkedUnavailable = false;
    const wav = await this.wavForLegs(audio);
    if (!wav) {
      this.lastChunkedUnavailable = true;
      if (opts?.decodeState) opts.decodeState.decodeTimedOut = true;
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        "v4 chunked legs unavailable — turn audio not decodable to WAV, raw container never sent",
      );
      return null;
    }
    const confirmOnly = opts?.confirmOnly === true;
    const decodeTimeoutMs = v4TestOverrides().decodeTimeoutMs ?? V4_DECODE_TIMEOUT_MS;

    const liveChunkLeg = async (
      signal?: AbortSignal,
    ): Promise<{ text: string; leg: V4SttLeg } | null> => {
      if (legCooled("live-chunk")) return null;
      try {
        const form = buildSttFormData("live-chunk", wav, undefined, this.sourceLang);
        const res = await fetchWithTimeoutAndSignal(
          this.fetchFn,
          "/api/v4/stt-live",
          { method: "POST", body: form },
          V4_TRANSCRIBE_TIMEOUT_MS,
          signal,
        );
        legStatuses.push(res === null ? "timeout" : res.status);
        await noteLegResponse("live-chunk", res);
        if (res !== null && res.ok) {
          const data = (await res.json()) as { finalText?: string };
          if (typeof data.finalText === "string" && data.finalText.trim()) {
            // Dec 13 QA D3: wrong-script text is a failed leg,
            // never a race winner — fall through to the next leg
            // instead of vanishing at the page script guard.
            if (!sttResultUsableForPair(data.finalText, this.sourceLang, this.targetLang)) {
              this.callbacks.onDiagEvent?.("quiet-note", "v4 live-chunk leg dropped — language-lock/unsupported-script transcript");
              return null;
            }
            return { text: data.finalText, leg: "live-chunk" };
          }
        }
      } catch (err) {
        if ((err as Error & { code?: string })?.code === "V5_TIMEOUT") {
          if (opts?.decodeState) opts.decodeState.decodeTimedOut = true;
          this.callbacks.onDiagEvent?.(
            "quiet-note",
            `v4 decode timeout (${decodeTimeoutMs} ms) — falling through on the original blob`,
          );
        }
        legStatuses.push("network");
      }
      return null;
    };

    const openRouterLeg = async (
      signal?: AbortSignal,
    ): Promise<{ text: string; leg: V4SttLeg } | null> => {
      // Behind the silence gate (it hallucinates on pure
      // silence). Dec 16: confirmOnly probes may send quiet
      // audio — the server no-speech filter returns empty for
      // silence before OpenRouter ever sees it, and a quiet
      // final needs this second leg to stand or retract.
      if (!confirmOnly && !shouldSendToOpenRouter(turnRms, this.speechGate.threshold)) return null;
      if (legCooled("openrouter")) return null;
      try {
        const form = buildSttFormData("openrouter", wav, this.effectiveContext(), this.sourceLang);
        const res = await fetchWithTimeoutAndSignal(
          this.fetchFn,
          "/api/v4/stt-openrouter",
          { method: "POST", body: form },
          V4_TRANSCRIBE_TIMEOUT_MS,
          signal,
        );
        legStatuses.push(res === null ? "timeout" : res.status);
        await noteLegResponse("openrouter", res);
        if (res !== null && res.ok) {
          const data = (await res.json()) as { text?: string };
          if (typeof data.text === "string" && data.text.trim()) {
            if (!sttResultUsableForPair(data.text, this.sourceLang, this.targetLang)) {
              this.callbacks.onDiagEvent?.("quiet-note", "v4 openrouter leg dropped — language-lock/unsupported-script transcript");
              return null;
            }
            return { text: data.text, leg: "openrouter" };
          }
        }
      } catch {
        legStatuses.push("network");
      }
      return null;
    };

    const groqWhisperLeg = async (
      signal?: AbortSignal,
    ): Promise<{ text: string; leg: V4SttLeg } | null> => {
      // hi/en ONLY — Whisper cannot do te/gu (§3.2).
      if (this.sourceLang !== "hi" && this.sourceLang !== "en") return null;
      if (legCooled("groq-whisper")) return null;
      try {
        const form = buildSttFormData("groq-whisper", wav, undefined, this.sourceLang);
        const res = await fetchWithTimeoutAndSignal(
          this.fetchFn,
          "/api/groq-transcribe",
          { method: "POST", body: form },
          V4_TRANSCRIBE_TIMEOUT_MS,
          signal,
        );
        legStatuses.push(res === null ? "timeout" : res.status);
        await noteLegResponse("groq-whisper", res);
        if (res !== null && res.ok) {
          const data = (await res.json()) as { text?: string; stt?: { noSpeechBucket?: string; logprobBucket?: string; droppedSegments?: number } };
          if (data.stt) {
            this.callbacks.onDiagEvent?.(
              "quiet-note",
              `v4 groq-whisper confidence noSpeech=${data.stt.noSpeechBucket ?? "?"} logprob=${data.stt.logprobBucket ?? "?"} droppedSegments=${data.stt.droppedSegments ?? 0}`,
            );
          }
          if (typeof data.text === "string" && data.text.trim()) {
            // Dec 13 QA D3: the hi/en race — Whisper auto-detect
            // can return wrong-script garbage (Tamil on Telugu
            // code-mix) FASTER than the live-chunk leg; without
            // this check it wins the race, then vanishes at the
            // page guard. Unusable = failed leg; the other racer
            // / OpenRouter fallback serves the turn.
            if (!sttResultUsableForPair(data.text, this.sourceLang, this.targetLang)) {
              this.callbacks.onDiagEvent?.("quiet-note", "v4 groq-whisper leg dropped — language-lock/unsupported-script transcript");
              return null;
            }
            return { text: data.text, leg: "groq-whisper" };
          }
        }
      } catch {
        legStatuses.push("network");
      }
      return null;
    };

    // Dec 16: Gemini transcribe leg — actually invoked when
    // Live is exhausted and Groq/OpenRouter/live-chunk are
    // cooled or failed. Previously this route existed but the
    // V4 engine never called it, so a Groq cooldown + Live
    // exhaustion left zero chunked legs in the log.
    const geminiLeg = async (): Promise<{ text: string; leg: V4SttLeg } | null> => {
      if (legCooled("gemini-transcribe")) return null;
      try {
        const form = buildSttFormData("gemini-transcribe", wav, undefined, this.sourceLang);
        const res = await fetchWithTimeoutAndSignal(
          this.fetchFn,
          "/api/gemini-transcribe",
          { method: "POST", body: form },
          V4_TRANSCRIBE_TIMEOUT_MS,
        );
        legStatuses.push(res === null ? "timeout" : res.status);
        await noteLegResponse("gemini-transcribe", res);
        if (res !== null && res.ok) {
          const data = (await res.json()) as { text?: string; noSpeech?: boolean };
          if (typeof data.text === "string" && data.text.trim() && sttResultUsableForPair(data.text, this.sourceLang, this.targetLang)) {
            return { text: data.text, leg: "gemini-transcribe" };
          }
        }
      } catch {
        legStatuses.push("network");
      }
      return null;
    };

    const finish = (
      result: { text: string; leg: V4SttLeg } | null,
    ): { text: string; leg: V4SttLeg } | null => {
      if (result && !confirmOnly) this.setTranscribeLeg(result.leg);
      return result;
    };

    const hiEn = this.sourceLang === "hi" || this.sourceLang === "en";
    if (hiEn && !confirmOnly) {
      // Parallel race: first success wins, loser aborted.
      const winner = await raceFirstSuccess([
        { name: "live-chunk", run: (signal) => liveChunkLeg(signal) },
        { name: "groq-whisper", run: (signal) => groqWhisperLeg(signal) },
      ]);
      if (winner) return finish(winner.value);
      if (this.ended || this.failed) return null;
      const fallback = await openRouterLeg();
      if (fallback) return finish(fallback);
      if (this.ended || this.failed) return null;
      const gemini = await geminiLeg();
      if (gemini) return finish(gemini);
    } else {
      // Dec 12 STT fix — te/gu chunked order inverted:
      // OpenRouter (the quality authority AND the faster leg)
      // FIRST, live-chunk as fallback. The old serial order put
      // live-chunk first, and that leg replays the turn audio
      // into a fresh Live session — measured Dec 12 on the
      // Preview: an 8.3 s te turn took 15.4 s end-to-end
      // (realtime-paced replay) vs 3.8 s for OpenRouter on the
      // same audio, and any turn longer than the leg timeout
      // could never succeed there at all. confirmOnly (the
      // hallucination guard's same-text probe) keeps the old
      // order so its semantics are unchanged.
      if (!confirmOnly) {
        const openRouterFirst = await openRouterLeg();
        if (openRouterFirst) return finish(openRouterFirst);
        if (this.ended || this.failed) return null;
        const liveFallback = await liveChunkLeg();
        if (liveFallback) return finish(liveFallback);
      } else {
        const live = await liveChunkLeg();
        if (live) return finish(live);
        if (this.ended || this.failed) return null;
        const openRouter = await openRouterLeg();
        if (openRouter) return finish(openRouter);
      }
      if (this.ended || this.failed) return null;
      const whisper = await groqWhisperLeg();
      if (whisper) return finish(whisper);
      if (this.ended || this.failed) return null;
      const gemini = await geminiLeg();
      if (gemini) return finish(gemini);
    }
    // Every attempted chunked leg answered 502 — arm the
    // cooldown so the next turns do not re-probe a dead upstream
    // (and the failure loop cannot mint on every retry). The
    // turn itself is still counted by the caller.
    // No leg was even attempted (all cooled/gated): dead
    // fallback — the caller must not budget-kill Live for it.
    if (legStatuses.length === 0) this.lastChunkedUnavailable = true;
    if (allLegs502(legStatuses)) {
      const cooldownMs = v4TestOverrides().allLegs502CooldownMs ?? V4_ALL_LEGS_502_COOLDOWN_MS;
      this.chunked502CoolUntilMs = coolLeg("v4:chunked-all", cooldownMs);
      this.allLegs502Turns++;
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `v4 all STT legs 502 — chunked legs cooling down ${Math.round(cooldownMs / 1000)}s, no re-probe`,
      );
    }
    return null;
  }

  /**
   * Final translation (authoritative). Dec 11 (B): requests the
   * route's NDJSON stream mode — interim assembled text goes to
   * onInterim (throttled ~100 ms) as Groq generates, a reset
   * event (mid-stream failure -> OpenRouter fallback) keeps the
   * partial on screen until the replacement lands, and the
   * assembled final is returned exactly as the JSON mode did.
   * A JSON response (stubbed route / older deployment) is parsed
   * as before — backward compatible. Failure counting is
   * unchanged: timeout / 429 / 502 count once toward the budget,
   * 503 (no key) fails the session at once.
   */
  private async translate(
    text: string,
    record?: V5TurnRecord,
    onInterim?: (interim: string) => void,
    onStreamReset?: () => void,
  ): Promise<string | null> {
    // Dec 20 21:19: a final translate 429 (Groq gpt-oss-120b
    // RPM 10 exhausted, speculative had burned the budget) was
    // dropped on the spot and the turn stuck in "Translating…".
    // Finals now retry bounded with backoff, requesting the
    // ALTERNATE legs (route alternateLeg -> skipGroq:
    // OpenRouter/Gemini) from the first retry, speculation shed
    // for the whole window. Astra Dec 20: scheduler budget,
    // retry-after backoff, Delayed state, retry even after
    // streamed interim (clause state reset first).
    let interimEmitted = false;
    const trackingInterim = onInterim
      ? (interim: string): void => {
          if (interim.trim()) interimEmitted = true;
          onInterim(interim);
        }
      : undefined;
    for (let attempt = 0; attempt <= FINAL_429_RETRY_DELAYS_MS.length; attempt++) {
      const retryable = attempt < FINAL_429_RETRY_DELAYS_MS.length;
      // Astra Dec 20 final scheduler: first attempts draw the
      // 8/min finals budget, 429 retries the separate 2/min
      // retry budget, finals before queued retries, <=2 in
      // flight device-wide. Over-budget jobs wait, never drop.
      // Dec 24: alternate-leg retry is a DIFFERENT provider
      // (OpenRouter/Gemini) — queueing it behind the Groq
      // scheduler's 2/min retry budget parked TE->EN turns
      // Delayed for up to a minute. First attempt keeps budget.
      const runAttempt = () =>
        this.translateAttempt(
          text, record, trackingInterim, onStreamReset,
          { alternateLeg: attempt > 0, deferRateLimitFailure: retryable },
        );
      let result;
      try {
        result = attempt === 0
          ? await sharedFinalTranslateScheduler.run("final", runAttempt)
          : await runAttempt();
      } catch {
        return null; // scheduler deadline: rescue owns turn
      }
      if (!result.rateLimited || !retryable) return result.text;
      if (this.ended || this.failed) return result.text;
      // Never drop a final on 429 — even after streamed interim
      // (the old interimEmitted block abandoned it to rescue).
      // Reset clause state + clear the abandoned interim first,
      // so the alternate-leg retry cannot double-voice queued
      // clauses (an already-audible clause may repeat its
      // opening in the replacement wording — D4 trade-off).
      if (interimEmitted) {
        onStreamReset?.();
        trackingInterim?.("");
        interimEmitted = false;
      }
      // Dec 26: first retry goes to a DIFFERENT provider —
      // waiting out Groq retry-after before asking it only
      // adds delay. Later retries keep bounded backoff.
      const delayMs = attempt === 0 ? 0 : final429DelayMs(attempt, result.retryAfterMs);
      this.shedSpeculative("final translate 429 retry");
      // Visible Delayed job state, not stuck "Translating…".
      if (record?.turnId) {
        this.callbacks.onTranslatedText("", false, {
          turnId: record.turnId,
          delayed: true,
        });
      }
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        `v4 final translate 429 — retry ${attempt + 1}/${FINAL_429_RETRY_DELAYS_MS.length} via alternate leg after ${delayMs}ms (retry-after ${result.retryAfterMs ?? "none"}, speculative 0 RPM)`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
      if (this.ended || this.failed) return null;
    }
    return null;
  }

  private async translateAttempt(
    text: string,
    record: V5TurnRecord | undefined,
    onInterim: ((interim: string) => void) | undefined,
    onStreamReset: (() => void) | undefined,
    opts: { alternateLeg: boolean; deferRateLimitFailure: boolean },
  ): Promise<{ text: string | null; rateLimited: boolean; retryAfterMs?: number }> {
    const timeoutMs = v4TestOverrides().translateTimeoutMs ?? V4_TRANSLATE_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      // Dec 24: signal DIRECT to fetch, timer armed until body
      // fully read — wrapper disarmed abort at headers, stalled
      // NDJSON body hung forever holding scheduler slot.
      const res = await this.fetchFn(
        "/api/v4/translate",
        {
          signal: controller.signal,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text,
            from: "auto",
            speakerLang: this.sourceLang,
            to: this.targetLang,
            context: this.effectiveContext(),
            // Shared-route discipline (§1.3): the engine version
            // is carried as a parameter so a V5 change to a shared
            // route cannot silently change V4 behaviour. V4 calls
            // omit it; V5 calls send `engine=v5`. The route treats
            // both identically today.
            engine: this.v5Mode ? "v5" : "v4",
            stream: true,
            ...(opts.alternateLeg ? { alternateLeg: true } : {}),
          }),
        },
      );
      if (!res.ok) {
        if (res.status === 503) {
          this.fail("no-key", "v4 translate chain not configured", "translate");
          return { text: null, rateLimited: false };
        }
        // Dec 10 (guest-stall fix, item 7 — DEMOTED): a single
        // 429 is a TURN failure, not a session death (see the
        // pre-streaming history of this branch): the turn shows
        // "Translation unavailable — tap to retry", the rescue
        // can re-translate it, and the engine budget fails the
        // session only after three consecutive failures.
        if (res.status === 429) {
          this.shedSpeculative("final translate 429");
          const retryAfterMs =
            parseRetryAfterMs(res.headers?.get?.("retry-after")) ?? undefined;
          if (opts.deferRateLimitFailure) {
            return { text: null, rateLimited: true, retryAfterMs };
          }
          return {
            text: this.countTurnFailure("translate", record),
            rateLimited: true,
            retryAfterMs,
          };
        }
        return { text: this.countTurnFailure("translate", record), rateLimited: false };
      }
      const contentType = res.headers?.get?.("content-type") ?? "";
      if (!contentType.includes("ndjson") || !res.body) {
        // JSON mode (stub / older route): parse as before.
        const data = (await res.json()) as { translated?: string; via?: string };
        if (data.via === "groq-b" || data.via === "openrouter-d" || data.via === "gemini-lite") {
          this.lastTranslateLeg = data.via;
          this.callbacks.onLegUsed?.("translate", data.via);
        }
        return { text: typeof data.translated === "string" ? data.translated : "", rateLimited: false };
      }
      const parser = createNdjsonEventParser();
      const decoder = new TextDecoder();
      const reader = res.body.getReader();
      let assembled = "";
      let via: string | null = null;
      let streamError: { error: string; status?: number; retryAfterMs?: number } | null = null;
      let lastInterimAt = 0;
      let resetPending = false;
      const handleEvent = (event: ReturnType<typeof parser.push>[number]): void => {
        if (event.t === "delta") {
          assembled += event.text;
          const now = Date.now();
          if (onInterim && assembled.trim() && (resetPending || now - lastInterimAt >= 300)) {
            lastInterimAt = now;
            resetPending = false;
            onInterim(assembled);
          }
        } else if (event.t === "reset") {
          // Mid-stream failure: the fallback replaces the
          // partial whole. Keep the partial on screen (no
          // empty interim emit); assembly restarts. D4: the
          // caller resets clause state so the replacement
          // opening clause is voiced.
          assembled = "";
          resetPending = true;
          onStreamReset?.();
        } else if (event.t === "done") {
          via = event.via;
          // Dec 13: the route's guarded final (pure target
          // script, gender, no stray token) replaces the raw
          // streamed assembly.
          if (typeof event.translated === "string" && event.translated.trim()) {
            assembled = event.translated;
          }
        } else if (event.t === "error") {
          streamError = { error: event.error, status: event.status, retryAfterMs: event.retryAfterMs };
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of parser.push(decoder.decode(value, { stream: true }))) {
          handleEvent(event);
        }
      }
      // D7: a final event line without a trailing newline is
      // parsed, not dropped.
      for (const event of parser.push(decoder.decode())) handleEvent(event);
      for (const event of parser.flush()) handleEvent(event);
      // (cast: TS cannot see handleEvent's closure assignment)
      const finalStreamError = streamError as { error: string; status?: number; retryAfterMs?: number } | null;
      if (finalStreamError) {
        // D5: reset with no replacement delta — the streamed
        // partial was abandoned (all legs rejected/failed);
        // clear it from the row instead of leaving it shown.
        if (resetPending) onInterim?.("");
        if (finalStreamError.status === 503) {
          this.fail("no-key", "v4 translate chain not configured", "translate");
          return { text: null, rateLimited: false };
        }
        if (finalStreamError.status === 429) {
          this.shedSpeculative("final translate 429");
          if (opts.deferRateLimitFailure) {
            return { text: null, rateLimited: true, retryAfterMs: finalStreamError.retryAfterMs };
          }
        }
        return {
          text: this.countTurnFailure("translate", record),
          rateLimited: finalStreamError.status === 429,
          retryAfterMs: finalStreamError.retryAfterMs,
        };
      }
      if (via === "groq-b" || via === "openrouter-d" || via === "gemini-lite") {
        this.lastTranslateLeg = via;
        this.callbacks.onLegUsed?.("translate", via);
      }
      return { text: assembled, rateLimited: false };
    } catch {
      if (timedOut) {
        this.callbacks.onDiagEvent?.("quiet-note", "v4 translate timeout (10 s)");
      }
      return { text: this.countTurnFailure("translate", record), rateLimited: false };
    } finally {
      clearTimeout(timer);
    }
  }

  /** A turn-level failure: counts toward the weighted
   * 3-failure budget (D2 — the ledger, not a bare counter); the
   * session fails only when the budget is exhausted. The turn is
   * terminated in the ledger with its named `dropped-<reason>`
   * FIRST, then the session fails — so the terminal outcome is
   * never lost to the session failure. Returns null (the turn is
   * dropped either way) — the page's 6 s lag watchdog + rescue
   * still get their chance at the open turn, since the
   * heard-final was already emitted. */
  /**
   * V5 Phase 3 (D2): after an ENGINE-side terminal drop
   * (transcribe/translate failure), fail the session when the
   * weighted budget is exhausted. The ledger counts every
   * drop; only engine failures kill the session — an input
   * condition (silence, dedup) or a queue condition (shed)
   * must never fail a healthy engine, however many of them
   * accrue. countTurnFailure calls this too (via its own
   * budget check); this helper covers the engine-failure
   * branches that terminate directly in processTurn.
   */
  private maybeFailOnBudget(step: V4FailedStep): void {
    // Dec 13 parity QA D1: a transcribe-step budget check
    // while Live is healthy NEVER fails the session, whatever
    // weight earlier turns accrued — the chunked fallback is
    // not the engine, Live is. (Translate exhaustion still
    // can: nothing can translate then.)
    if (step === "transcribe" && this.liveHealthy()) return;
    // Dec 9 (P1): only the ENGINE budget fails the session —
    // quiet/no-speech drops accrue the total (diagnostic)
    // weight but never kill a healthy engine.
    if (this.ledger.snapshot().engineBudgetExhausted) {
      this.fail("unavailable", `v4 ${step} failed — budget exhausted`, step);
    }
  }

  private countTurnFailure(
    step: V4FailedStep,
    record?: V5TurnRecord,
    decodeTimedOut = false,
    fallbackDead = false,
  ): null {
    // Dec 13 parity QA D1: attempted-and-failed chunked legs
    // while Live is healthy accrue ZERO weight (dead-fallback
    // outcome), exactly like the all-cooled path — otherwise
    // three such turns exhaust the engine budget and a later
    // single translate failure inherits the kill.
    const fallbackOnly =
      step === "transcribe" && (fallbackDead || this.liveHealthy());
    const outcome: V5TurnOutcome = fallbackOnly
      ? "dropped-fallback-dead"
      : step === "transcribe"
        ? decodeTimedOut
          ? "dropped-decode-timeout"
          : "dropped-stt-all-legs-failed"
        : "dropped-translate-failed";
    if (record) {
      this.terminateTurn(record, outcome, `v4 ${step} failed`);
    } else {
      this.ledger.record(this.turnIdForSeq(this.turnSeq), outcome, `v4 ${step} failed`);
      this.consecutiveTurnFailures = this.ledger.snapshot().consecutiveDrops;
    }
    this.callbacks.onDiagEvent?.(
      "quiet-note",
      `v4 ${step} failed — consecutive weight ${this.ledger.snapshot().consecutiveWeight.toFixed(2)}/3`,
    );
    // Dec 13 parity: dead-fallback failures never kill a
    // healthy Live session — and neither do chunked-leg
    // failures while Live is up and delivering (the fallback
    // is not the engine; Live is). Translate-chain exhaustion
    // still fails the session (nothing can translate).
    if (fallbackOnly) {
      if (!fallbackDead) {
        this.callbacks.onDiagEvent?.(
          "quiet-note",
          "v4 chunked fallback failed while Live healthy — session stands, zero budget weight",
        );
      }
      return null;
    }
    if (step === "transcribe" && this.liveHealthy()) {
      this.callbacks.onDiagEvent?.(
        "quiet-note",
        "v4 chunked fallback failed while Live healthy — session stands",
      );
      return null;
    }
    if (this.ledger.snapshot().engineBudgetExhausted) {
      this.fail("unavailable", `v4 ${step} failed — budget exhausted`, step);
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
    // Dec 16: diag-only confirm never burns quota in a group
    // call or after a 429 — finals own the Whisper budget.
    if (this.participantCount() >= 3 || this.speculativeShed()) return;
    if (isLegCooled("v4:groq-whisper")) return;
    if (Date.now() - this.lastConfirmAt < V4_CONFIRM_MIN_GAP_MS) return;
    this.lastConfirmAt = Date.now();
    try {
      const wav = await this.wavForLegs(audio);
      if (!wav) return;
      const form = buildSttFormData("groq-whisper", wav, undefined, this.sourceLang);
      const res = await fetchWithTimeout(
        this.fetchFn,
        "/api/groq-transcribe",
        { method: "POST", body: form },
        V4_TRANSCRIBE_TIMEOUT_MS,
      );
      if (res === null || !res.ok) {
        if (res) await this.noteLegResponse("groq-whisper", res);
        return;
      }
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

  private async voiceOver(text: string, turnId?: string, skipGate = false): Promise<boolean> {
    // Dec 9 (P1): voice-overs SERIALIZE through the chain — the
    // bounded-wait rescue can deliver a turn while the head
    // turn is still speaking, and two concurrent utterances
    // would bracket the mic-mute signal wrong (the first end
    // unmutes the mic while the second still plays, and the
    // second's audio re-enters the mic as bleed). STT and
    // translate run concurrently; speech does not. Each caller
    // awaits its predecessor, then holds the chain until its
    // own utterance ends (its release fires in the finally).
    const predecessor = this.voiceOverChain;
    let release!: () => void;
    this.voiceOverChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await predecessor.catch(() => {});
    // D2: track the in-flight utterance + expected duration so
    // the watchdog exempts legitimate long speech and only
    // recovers a truly wedged utterance. The recovery promise
    // lets the watchdog release THIS await (single drain kept).
    const flightToken = ++this.voiceInFlightToken;
    this.voiceInFlight = {
      startedAt: Date.now(),
      expectedMs: estimateUtteranceMs(text),
      token: flightToken,
    };
    let recoveryResolve!: () => void;
    const recoveryPromise = new Promise<void>((resolve) => {
      recoveryResolve = resolve;
    });
    this.voiceRecoveryResolve = recoveryResolve;
    // Dec 4: the page mutes the mic while a voice-over plays —
    // the signal brackets the actual audio. The speechSynthesis
    // path stays non-blocking (the next turn's text must not wait
    // behind the utterance): its promise resolves when the
    // utterance actually ends, and that is what fires the end
    // signal.
    this.callbacks.onVoiceOverPlaying?.(true);
    this.setState("speaking");
    try {
      // Dec 10 (Item 2): race the utterance against the session
      // ending — end() cancels the synthesis, and on iOS the
      // utterance's onend often never fires after a cancel, so
      // without this race the await below (and the page's mic
      // mute bracket) would hang until speechSynthesis' up-to-
      // 60 s safety timeout. The finally still runs on either
      // outcome: onVoiceOverPlaying(false) + chain release.
      const gated = this.voiceOverGated(text, turnId, skipGate);
      const outcome = await Promise.race([
        gated.then((voiced) => ({ voiced })),
        this.endPromise.then(() => ({ voiced: false })),
        recoveryPromise.then(() => ({ voiced: false })),
      ]);
      return outcome.voiced;
    } finally {
      try {
        this.callbacks.onAudiblePlayback?.(false);
      } catch { /* signal only */ }
      if (this.voiceInFlight?.token === flightToken) this.voiceInFlight = null;
      if (this.voiceRecoveryResolve === recoveryResolve) this.voiceRecoveryResolve = null;
      this.callbacks.onVoiceOverPlaying?.(false);
      if (!this.ended && !this.failed) this.setState("listening");
      release();
    }
  }

  /** Hold the utterance until the peer pauses (>=300 ms of
   * silence) or the hold cap expires, then speak it with the
   * phone's own voices (V3's TTS — no Orpheus, no Gemini native
   * voice; that decision is still owed).
   *
   * V5 Phase 3 (D1): when the recipient policy marks playback
   * uninterruptible (translated/moderated modes), the hold gate
   * is skipped — the turn speaks at once.
   *
   * Dec 9: the `voice-over-started` diag event fires from the
   * utterance's own onStart — the audible proof that audio
   * actually began, counted by the page (turnsPlayed must be
   * > 0). It never fires on gate entry. */
  private async voiceOverGated(text: string, turnId?: string, skipGate = false): Promise<boolean> {
    const overrides = v4TestOverrides();
    const maxHoldMs = overrides.ttsMaxHoldMs ?? V4_TTS_MAX_HOLD_MS;
    // Dec 11 clause TTS: continuation parts of the same turn skip
    // the pause gate (the gate already released for part one).
    if (!this.uninterruptiblePlayback && !skipGate) {
      const started = Date.now();
      while (!this.ended && !this.failed && Date.now() - started < maxHoldMs) {
        if (this.isSilentNow()) {
          await sleep(V4_TTS_SILENCE_CONFIRM_MS);
          if (this.isSilentNow()) break;
        } else {
          await sleep(50);
        }
      }
      if (this.ended || this.failed) return false;
    }
    // Dec 26 fix round 2: claim the utterance's one voice at
    // the speak boundary — if the fan-out path already claimed
    // it, this copy stands down instead of double-voicing.
    let claimed = true;
    try {
      claimed = this.callbacks.onVoiceClaim?.(text, turnId) ?? true;
    } catch { claimed = true; }
    if (!claimed) return false;
    let started = false;
    const speakStartedAt = Date.now();
    await speakWithSpeechSynthesis(text, this.targetLang, {
      onStart: () => {
        started = true;
        this.callbacks.onDiagEvent?.("voice-over-started", `v4 voice-over started${turnId ? ` — turn ${turnId}` : ""}`);
        // QA D1/D4: this clause is sounding NOW — register its
        // text for echo and raise the audible-playback signal.
        try {
          this.callbacks.onVoiceOverText?.(text);
          this.callbacks.onAudiblePlayback?.(true);
        } catch { /* signal only */ }
      },
    });
    // TTS failure (no audio start, fast resolve): release the
    // claim so the fan-out copy can still speak. A long resolve
    // without onStart is treated as played (iOS onStart is not
    // guaranteed) and keeps the claim.
    if (!started && Date.now() - speakStartedAt < 1000) {
      try {
        this.callbacks.onVoiceClaimRelease?.(text, turnId);
      } catch { /* claim release only */ }
      return false;
    }
    return true;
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
    this.specInFlight?.abort();
    this.specInFlight = null;
    // Dec 9: remember whether this death happened while the
    // chunked legs were cooling down after all-502, so the
    // page can back the retry (and its fresh mint) off.
    this.lastFailureAll502 = this.isChunkedCoolingDown();
    this.stopCapture();
    this.stopStallWatchdog();
    if (this.liveReconnectTimer) {
      clearTimeout(this.liveReconnectTimer);
      this.liveReconnectTimer = null;
    }
    if (this.liveReprobeTimer) {
      clearTimeout(this.liveReprobeTimer);
      this.liveReprobeTimer = null;
    }
    if (this.liveStabilityTimer) {
      clearTimeout(this.liveStabilityTimer);
      this.liveStabilityTimer = null;
    }
    try {
      this.liveSession?.close();
    } catch {
      /* already closed */
    }
    this.liveSession = null;
    this.liveUp = false;
    // V5 Phase 3 (D3): a V4 death sets the per-peer translation
    // state through the single setter — `failed-over` (it starts
    // the Groq fallback; that is fail-over, audit §5.1 row 12),
    // never leaves the flag null. The `isPrimary` gate is deleted:
    // the page sets this for every peer, primary or not.
    this.setTranslationState("failed-over", "v4-failed", "v4");
    // Every still-open turn record reaches a terminal state —
    // no stranded turns on session failure.
    for (const record of this.turnRecords.values()) {
      if (record.outcome === null) {
        this.terminateTurn(record, "dropped-stale", `session failed: ${detail}`);
      }
    }
    this.setState("failed");
    this.callbacks.onDiagEvent?.("live-failed", `v4: ${detail}`);
    this.callbacks.onFailure(kind, step);
  }
}
