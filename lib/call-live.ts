/**
 * BhashaCall Live translation engine — one direction of a translated call.
 *
 * Forked from the proven IndiaInvest Genie Live engine
 * (~/workspace/indiainvest/lib/genie-live.ts, incl. the Nov 29 talk
 * cut-off fix 9c35c11). Same core mechanics:
 *  - ephemeral token from /api/live-token (bidiGenerateContentSetup +
 *    fieldMask — never liveConnectConstraints), model gemini-3.8-live;
 *  - audio in as 16 kHz PCM via an AudioWorklet resampler, model audio
 *    out as 24 kHz PCM played gaplessly through scheduled buffers;
 *  - mic gate: while the model is speaking (or for a 250 ms tail after
 *    its audio drains) incoming frames are DROPPED, not queued — on a
 *    phone the speaker's own voice reaches a mic and the server VAD
 *    reads it as an interruption, which cuts the reply mid-sentence;
 *  - proactive resumption reconnect at ~9 minutes so the server's
 *    ~15-min audio-session cap never ends a call mid-sentence;
 *  - one automatic reconnect on an unexpected drop.
 *
 * What is different from Genie:
 *  - INPUT IS THE REMOTE PEER'S AUDIO, not the local mic. The local
 *    mic goes to the peer over WebRTC; this engine only ever hears the
 *    remote stream, translates it, and plays the translation locally.
 *    Your own mic is never sent to the translation session.
 *  - NO idle auto-end: silence is normal on a call (listening). The
 *    call's End button governs the session lifetime.
 *  - NO function tools, NO snapshots, NO language switching mid-call:
 *    one session, one direction, one system instruction.
 *  - Transcripts are surfaced as captions: what the peer said (source
 *    language, small) and the translation (large).
 *
 * Test hook (no production effect): when `window.__CALL_LIVE_TEST__`
 * is set, `connect` is taken from there instead of the real SDK, and
 * `maxSessionMs` overrides the resumption timer — the Playwright
 * suite drives the whole engine through a mock transport this way.
 */
import {
  GoogleGenAI,
  Modality,
  type LiveServerMessage,
  type Session,
} from "@google/genai";
import { heardTextDroppedByScriptGuard, type Lang } from "./peer";
import type { DiagEngineEventKind } from "./call-diag";
import {
  buildGemini4Config,
  classifyGemini4Error,
  GEMINI4_MODEL,
  bargeInShouldCut,
  buildGemini4SystemInstruction,
  liveInputSendDecision,
  streamVoiceGateOpen,
} from "./gemini4-live-translate";
import { echoSimilarity, echoShouldSuppress } from "./echo-guard";
import type { RenderedSegmentEvent, SourceLedgerEvent } from "./jtce/index";
import {
  createRenderedTap, outputTimestampEstimate, preloadRenderedTap,
  type RenderedTapHandle,
} from "./jtce/rendered-tap";
import {
  classifyStop, type DelayObservation,
} from "./jtce/delay-recovery";
import {
  attachSourceTap, preloadSourceTap, type SourceTapHandle,
} from "./jtce/source-tap";
import {
  captureWorkletSource,
  appendFinalSegment,
  mergeInterimTranscript,
  Pcm16kResampler,
} from "./stt-capture";
import {
  engineTurnId,
  newEngineSessionEpoch,
  type EngineTurnMeta,
} from "./transcript-turns";

export const LIVE_MODEL = "gemini-3.8-live";
/** Remote audio in: 16 kHz 16-bit PCM mono. Model out: 24 kHz PCM mono. */
export const LIVE_INPUT_RATE = 16000;
export const LIVE_OUTPUT_RATE = 24000;
/** Lead time for scheduled model-audio buffers (Dec 16: 200 ->
 * 50 ms). The lead only applies when playback (re)starts — the
 * pending voice-over audio is already buffered behind the pause
 * gate by then, and within a run chunks schedule contiguously on
 * the cursor, so 50 ms does not reintroduce the choppiness the
 * old 20 ms streaming lead had. */
export const PLAYBACK_LEAD_S = 0.05;
/** If the scheduled cursor drifts this far ahead (e.g. after a stall
 * or a long turn), resync instead of letting latency grow. */
export const PLAYBACK_MAX_AHEAD_S = 1.0;
/** Proactive resumption reconnect before the server ends a long call. */
export const LIVE_MAX_SESSION_MS = 9 * 60 * 1000;
/** Server-VAD trailing silence before a turn is committed (Dec 2,
 * quality fix — was 800 ms since the Dec 1 missed-speech fix):
 * every turn's final text waits out this silence after the
 * speaker stops, so it is pure latency on every turn, for every
 * caller — host and guests alike. Dec 12 STT fix: 500 -> 350 ms,
 * matching Gemini 4 / V4 / Groq (rolling interim text now shows
 * while speaking; this wait only gates the final commit).
 * 350 ms still waits out a
 * mid-sentence breather (typically 200–400 ms) while cutting
 * 450 ms off every turn's finalisation; END_SENSITIVITY_LOW
 * below is the real breather protection (it needs a strong
 * silence signal, not just a pause). Pinned: see README
 * "Translation quality guardrails" — do not raise without
 * re-measuring turn latency (CallDiag translationLatenciesMs). */
export const TURN_SILENCE_MS = 500;
/** After the last model buffer drains, hold the input gate this long
 * so the speaker echo dies before frames flow again. */
export const MIC_GATE_TAIL_MS = 250;
/** Buffered model audio is held until its turn completes (display
 * first, then speak) — if turnComplete never arrives, flush after
 * this long rather than holding the speech forever. */
export const PENDING_AUDIO_FLUSH_MS = 8000;
/** A turn whose text never finalises is held at most this long in
 * total (the 8 s flush re-arms while the text is incomplete) — a
 * stale-turn escape hatch so audio is never held forever if the
 * server never marks the text final. In the normal case the turn
 * speaks as soon as its text is final AND turnComplete arrives.
 * 12 s (was 24 s): a stuck turn's voice was arriving a full
 * conversation later in group calls — the text is already on
 * screen by then, so holding its voice longer only adds lag. */
export const PENDING_AUDIO_MAX_HOLD_MS = 12000;
/** A queued voice-over waits at most this long for a pause before
 * it plays anyway (Translated-only group calls, Dec 1): in a
 * 4-person call a 900 ms all-quiet pause is rare, so turns sat
 * queued for many seconds and then read as lag. The raw voice is
 * muted in Translated mode, so playing over the peer's next
 * sentence costs nothing the listener hears — the peer's ongoing
 * speech is buffered by the input gate and translated next. Null
 * (default, 1:1) keeps the old wait-for-a-pause behaviour. */
export const GROUP_MAX_QUEUE_WAIT_MS = 5000;
/** Absolute ceiling on a queued voice-over's wait (Dec 4): past
 * this the voice-over plays even if both sides are still talking
 * — see maxQueueWaitAbsoluteMs. Twice the polite cap, so a normal
 * call (pause gate opens in ~1–2 s, polite cap at 5 s) never
 * reaches it. */
export const VOICE_OVER_MAX_WAIT_ABSOLUTE_MS = 10000;
/** A silence gap this long in the remote audio counts as a natural
 * pause — only then does a queued translation start speaking.
 * Dec 16: 900 -> 275 ms (gate+poll+lead was 900+250+200 =
 * ~1.35 s of dead air after every clause; now ~275+50+50 =
 * ~375 ms worst case). Echo/AEC guards unchanged; the local
 * mic is never held (#58). */
export const PAUSE_GATE_MS = 275;
/** How often the pause check runs while a translation is queued. */
export const PAUSE_CHECK_MS = 50;
/** Speech-onset latency-clock quiet gap — deliberately NOT the
 * pause gate: onset semantics (new utterance after a real
 * silence) stay at the Dec 13 900 ms so latency measurements
 * remain comparable across the Dec 16 gate change. */
export const SPEECH_ONSET_QUIET_MS = 900;
/** RMS above this counts as the remote person speaking (pause gate
 * + speech-onset latency clock). 0.02 (was 0.03, Dec 13 VAD
 * tuning): it was the outlier above every other speech threshold
 * in the app (page meter / Groq / V4 silence all 0.02, the bleed
 * band tops out at 0.019), and quiet Telugu — the FLEURS fixture
 * reads 0.0157 whole-file RMS, speech pieces 0.008–0.02 — could
 * speak a whole turn without ever registering as speech: the
 * pause gate thought the peer was paused (voice-over started
 * over them) and the onset clock never started. 0.02 stays above
 * the measured bleed band, below normal close-mic speech. */
export const SPEECH_RMS_THRESHOLD = 0.006; // Dec 13 holding: iOS capture scale (quiet speech 0.005 turn RMS, peaks above)
/** RMS above this counts as loud, clearly-real remote speech — the
 * interrupt threshold. Deliberately higher than the pause-gate
 * threshold so the echo of our own translation (attenuated twice
 * and echo-cancelled) does not cut the translation off. */
export const INTERRUPT_RMS_THRESHOLD = 0.08;
/** Loud remote speech must sustain this long before it interrupts
 * a spoken translation (a cough or a blip must not cut it off). */
export const INTERRUPT_SUSTAIN_MS = 150;
/** Cap on remote audio held while the input gate is closed (30 s
 * at 16 kHz — was 15 s). The gate is closed only while a
 * voice-over actually plays (see inputSendAllowed), so the buffer
 * normally holds a couple of seconds; the cap is a safety net for
 * back-to-back voice-overs in a group call. Past the cap the
 * OLDEST held audio is dropped — its turn would be stale by the
 * time it played anyway. Raised Dec 1: a long speech whose turns
 * queue back-to-back overflowed 15 s and lost its middle. */
export const INPUT_BUFFER_MAX_MS = 30000;
/** A held piece below this RMS is almost certainly the voice-over
 * echoing back through the peer's mic across the room (two phones
 * on one table), not the peer speaking into their mic — it is
 * dropped on flush so the model never re-translates its own
 * voice. 0.008 (was 0.05, then 0.02): Dec 13 overlap rule —
 * speech held while the voice-over played must complete, and
 * quiet/overlapping speech pieces read 0.008–0.02 (the FLEURS
 * Telugu fixture's whole-file RMS is 0.0157); at 0.02 those
 * pieces were dropped as "echo" and sentences lost words.
 * True silence is still dropped; echo residue is handled by
 * AEC + bleed/dedup guards, not by deleting quiet speech. */
export const INPUT_BUFFER_FLUSH_RMS = 0.003; // Dec 13 holding: quiet overlap pieces read ~0.005
/** Held audio is flushed in ~100 ms pieces. */
export const INPUT_BUFFER_FLUSH_CHUNK = 1600;
/** Most voice-overs that ever queue while the peer talks: past
 * this the OLDEST queued turn is dropped (its text is already on
 * screen). */
export const QUEUED_TURNS_MAX = 3;
/** Moderated floor grace: when I take the floor, the outgoing
 * turn's tail — audio still in flight, plus the holder's mic
 * hold landing after the take message — still enters the
 * pipeline for this long before the receiver-side gate closes.
 * The waiting side's mic is held on their side anyway, so the
 * grace only ever admits the tail, never a new turn. */
export const REMOTE_INPUT_CLOSE_GRACE_MS = 600;
/** One turn's voice-over, held for the next pause (its audio + the
 * text it speaks — the text is already on screen). */
export interface HeldTurn {
  audio: string[];
  text: string;
  /** Engine turn identity (Dec 12 M5): first-audio latency for a
   * pause-queued streamed turn is stamped when it actually
   * plays, against the same turn id the text carried. */
  turnMeta?: EngineTurnMeta;
}

/** Everything a dying session holds that the next session must
 * inherit, so an ICE-flap restart does not lose the peer's words:
 * the queued voice-overs + the remote audio buffered while the
 * input gate was closed. (Dec 1 missed-speech fix, drop point 7.) */
export interface HeldState {
  queue: HeldTurn[];
  input: Int16Array[];
}

/** A resumption held back because the model was speaking reconnects
 * no later than this after it fell due (server session cap). */
export const RESUMPTION_GRACE_MS = 60_000;
/** A failed proactive-resumption reconnect retries this many times
 * (backoff below) before the session fails: in a group call the
 * 9-minute timers of three sessions fire together, so the first
 * token fetch can 429 — retrying inside the engine keeps the
 * session alive instead of ending it and spending the page's
 * retry budget on the same collision. */
export const RESUMPTION_RETRY_DELAYS_MS = [5000, 15000];
/** Backoff when the failure was a free-tier rate limit (Dec 2):
 * retrying a 429 after 5 s just 429s again — the free tier needs
 * real time to recover. A rate-limited failure waits 15 s, then
 * 30 s, before the next attempt. */
export const RATE_LIMIT_RETRY_DELAYS_MS = [15000, 30000];
/** Token fetch + Live connect must reach "listening" within this —
 * otherwise the session fails loudly instead of hanging on
 * "Starting translation…" forever with no sound. */
export const LIVE_CONNECT_TIMEOUT_MS = 15_000;
/** Stall watchdog (Dec 2, 2026): a Live session that stops
 * producing ANY server output while the peer keeps speaking is
 * dead-but-not-dropped (half-open socket on a mobile network) —
 * the Dec 2 group call sat silent for 91 s and 137 s before
 * anyone noticed. If the peer spoke within the last
 * STALL_NO_OUTPUT_MS but the server produced nothing for that
 * long, the session reconnects proactively via the resumption
 * path. 20 s is long past normal model latency (a turn takes a
 * few seconds) and short against the minutes-long stalls seen
 * live. */
export const STALL_NO_OUTPUT_MS = 20000;
/** Grace after a (re)connect before the watchdog may fire — a
 * fresh session needs time for the first turn. */
export const STALL_GRACE_MS = 30000;
/** How often the watchdog checks. */
export const STALL_CHECK_MS = 5000;

export type CallLiveState = "connecting" | "listening" | "speaking" | "ended";
export type CallLiveFailureKind =
  | "no-key"
  | "rate-limited"
  | "unavailable"
  | "unsupported"
  | "session-unavailable"
  // Dec 12 (Gemini 4): the model is not available on this
  // key/tier (setup refused NOT_FOUND/PERMISSION). Permanent for
  // the call — the page keeps the speculative fallback primary
  // and labels it; retrying inside the call cannot fix a tier.
  | "model-unavailable";

export interface CallLiveCallbacks {
  onState: (state: CallLiveState) => void;
  /** What the peer said, in the peer's language (interim, then final). */
  onHeardText: (text: string, isFinal: boolean, meta?: EngineTurnMeta) => void;
  /** The translation, in my language (interim, then final). */
  onTranslatedText: (text: string, isFinal: boolean, meta?: EngineTurnMeta) => void;
  /** Dec 12 (Gemini 4): server usageMetadata (quota accounting —
   * totals as reported, never estimated) + GoAway/resumption
   * signals for instrumentation. */
  onUsage?: (usage: { totalTokens: number | null; sessionKey?: string }) => void;
  onGoAway?: () => void;
  onResumed?: () => void;
  /** First translated audio of a turn is about to be HEARD:
   * `firstAudioAt` includes the playback lead (M5), and the
   * stamp is taken at gate release / queue play, never at chunk
   * arrival while the voice is still held. */
  onFirstAudio?: (meta?: EngineTurnMeta, firstAudioAt?: number) => void;
  /** Speech onset seen by the capture RMS signal (M5): the
   * honest start of the latency clock, claimed by the next turn
   * on the page. Fires on a quiet→speech transition only. */
  onSpeechOnset?: (atMs: number) => void;
  /** Held remote input dropped at the buffer cap (M7): surfaced
   * with its size, never silent. */
  onHeldInputLost?: (lostMs: number) => void;
  /** Held remote input rescued on session failure (M7): the
   * page seeds it into the fallback engine so words spoken
   * during playback are translated, not discarded with the
   * dead session. Near-silence (echo) pieces are filtered out
   * exactly as on a normal flush. */
  onHeldInputRescue?: (input: Int16Array[]) => void;
  onFailure: (kind: CallLiveFailureKind) => void;
  /** A turn's voice-over just started playing (its text). The page
   * counts these across session restarts — a per-session counter
   * resets when the session does, this one does not. */
  onTurnPlayed?: (text: string) => void;
  /** QA Dec 13 D1: played text for echo registration, fired at
   * FIRST AUDIO (streamed gate release) and as the streamed
   * text grows while sounding — not only at finishTurn, when
   * an echo final during a long voice-over has already escaped.
   * May fire repeatedly for one turn; page registration is
   * idempotent. No counting side effects (onTurnPlayed owns
   * the count). */
  onVoiceOverText?: (text: string) => void;
  /** QA Dec 13 D4: audible playback actually sounding (first
   * scheduled buffer / last buffer drained), narrower than
   * state "speaking" (generation + queue + drain). The page's
   * playback-aware local-speech bar keys off this. */
  onAudiblePlayback?: (playing: boolean) => void;
  /** The peer started talking over the spoken translation — the
   * voice stopped at once (the text is already on screen). The page
   * uses this to snap the raw voice back to full volume immediately
   * instead of ramping it. */
  onInterrupted?: () => void;
  /** A turn's audio was queued for a pause (true) or is no longer
   * queued (false — it played, was dropped, or the mode flipped).
   * The page uses this for the pill ("Translation queued — speaks
   * at the next pause"). */
  onQueuedChange?: (queued: boolean) => void;
  /** JTCE-R1 (?jtce=1 only; absent = direct destination, unchanged):
   * rendered-range segment evidence from the actual playback path. */
  onRenderedSegment?: (ev: RenderedSegmentEvent) => void;
  jtceGeneration?: () => number;
  /** JTCE-R5.6 (?jtce=1 only; absent = zero behaviour change):
   * passive delay-budget observer. Records metadata only,
   * executes no intervention, retains no audio. */
  onDelayObservation?: (ev: DelayObservation) => void;
  /** JTCE-R5.7A (?jtce=1 + explicit research auth + consent
   * only; absent = zero behaviour change): ResearchObserver
   * metadata. Records only, executes no recovery, retains
   * no audio/transcripts. */
  onResearchObservation?: (ev: ResearchObservation) => void;
  /** JTCE-R2 (?jtce=1 only; absent = no source tap/marks,
   * unchanged behaviour): source capture/submission evidence. */
  onSourceLedger?: (ev: SourceLedgerEvent) => void;
  /** JTCE-R2 fix round 1 (HIGH 3): the real per-peer participant
   * id for source-ledger sessions. Absent = a unique per-engine
   * fallback id, never a shared "other" (two peers on the same
   * provider must not supersede each other's capture session). */
  jtceParticipantId?: string;
}

export interface ResearchObservation {
  kind: "queue" | "pcm-received" | "scheduled-range"
    | "rendered-quantum" | "chunk-end-ack" | "stop-playback"
    | "cancelled-range" | "boundary" | "revision"
    | "evidence-unavailable";
  monoMs: number;
  queueDepth?: number;
  queueAgeMs?: number;
  nativeStartSample?: number;
  nativeSamples?: number;
  nativeRate?: number;
  segmentId?: string;
  startSample?: number;
  endSample?: number;
  sampleRate?: number;
  durationMs?: number;
  provenance?: string;
  /** Boundary/revision evidence scope (chunk-edge/chunk
   * here — never complete-unit/source-turn). */
  scope?: "chunk-edge" | "source-turn" | "complete-unit"
    | "chunk" | "superseded-after-render" | "unspecified";
  available?: boolean;
  stale?: boolean;
  evidence?: string;
}

export interface CallLiveFetchTokenResult {
  token?: string;
  /** "no-key" | "rate-limited" | "unavailable" — mirrors the token route. */
  error?: string;
}

export interface LiveSessionLike {
  sendRealtimeInput: (params: { audio?: { data?: string; mimeType?: string } }) => void;
  close: () => void;
}

export interface LiveTransport {
  connect: (opts: {
    model: string;
    config: Record<string, unknown>;
    callbacks: {
      onopen: () => void;
      onmessage: (msg: LiveServerMessage) => void;
      onerror: (e: unknown) => void;
      // The close event carries the socket's code/reason (1011
      // server internal vs 1006 network vs 1000 clean) — the
      // diagnostics need it (Dec 2 round 2).
      onclose: (e?: unknown) => void;
    };
  }) => Promise<LiveSessionLike>;
}

interface TestHook {
  connect?: LiveTransport["connect"];
  /** Proactive-resumption override (tests only) — defaults to LIVE_MAX_SESSION_MS. */
  maxSessionMs?: number;
  /**
   * Stagger for the proactive-resumption timer, in ms (group
   * calls, Dec 1): the page gives each peer's session a different
   * offset (0 / 20 s / 40 s by peer order) so three sessions'
   * 9-minute timers do not fire together and 429 the token
   * endpoint at once — the collision that showed "free tier busy"
   * and, when the resumption failed, let the session run into
   * the server's 15-minute cap and die. Added to maxSessionMs;
   * 0 keeps the 1:1 timing. */
  resumptionJitterMs?: number;
  /**
   * Stagger for reconnects, in ms (group calls, Dec 2): the page
   * gives each peer's session a different offset (0 / 800 /
   * 1600 ms by peer order — the same stagger as session starts)
   * so three peers dropping at once do not fetch tokens at the
   * same instant and 429 the free tier. Added to the first
   * reconnect attempt's start and to every retry delay; 0 keeps
   * the 1:1 timing (immediate reconnect). */
  reconnectJitterMs?: number;
  /** Connect-timeout override (tests only) — defaults to LIVE_CONNECT_TIMEOUT_MS. */
  connectTimeoutMs?: number;
  /** Resumption-retry backoff override (tests only) — defaults to RESUMPTION_RETRY_DELAYS_MS. */
  resumptionRetryDelayMs?: number;
  /** Stall-watchdog override (tests only): no-output threshold — defaults to STALL_NO_OUTPUT_MS. */
  stallNoOutputMs?: number;
  /** Stall-watchdog override (tests only): grace after (re)connect — defaults to STALL_GRACE_MS. */
  stallGraceMs?: number;
}

function getTestHook(): TestHook | null {
  if (typeof window === "undefined") return null;
  const hook = (window as unknown as { __CALL_LIVE_TEST__?: TestHook }).__CALL_LIVE_TEST__;
  return hook && typeof hook === "object" ? hook : null;
}

/** AudioWorklet capture: windowed-sinc decimation to 16 kHz
 * PCM, coalesced into 20 ms frames (lib/stt-capture.ts — Dec 12
 * STT fix: anti-aliased resampling, 50 messages/s instead of
 * ~375 render-quantum slivers). */
const CAPTURE_WORKLET = captureWorkletSource("bhasha-capture");

function pcmToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
  }
  return btoa(binary);
}

function base64ToPcm(b64: string): Int16Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

function isRateLimitError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  return /429|RESOURCE_EXHAUSTED|quota|exceeded/i.test(msg);
}

/** Dec 5: the server refused a resume because the session is
 * still attached to the old client — "BidiGenerateContent
 * session is already connected to an existing client" (1008).
 * Transient: the old socket died client-side (1006) and the
 * server has not reaped it yet. Unlike a dead handle, this
 * must NOT drop the resumption handle — the retry presents it
 * again after the backoff. Checked BEFORE isSessionExpiredError
 * (the message carries the "1008" code, so the expired test
 * would match it too). */
function isAlreadyConnectedError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  return /already connected/i.test(msg);
}

/** Dec 2 round 2 (call mu6tvh): the server refused a session as
 * expired — "Live connection closed before setup completed
 * (code 1008): BidiGenerateContent session not found or
 * expired". Google's own forum documents this exact shape on
 * gemini-3.8-live: the server closes a session with 1011, and a
 * resume attempt seconds later is refused with 1008 — the
 * session is gone and cannot be resumed. A 1008 is therefore a
 * dead-handle signal, not a modality problem: retrying with the
 * same handle (or falling back to AUDIO with it) can never
 * succeed. */
function isSessionExpiredError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  return /1008|session not found|session expired/i.test(msg);
}

export interface CallLiveOptions {
  fetchToken: (modality?: Modality) => Promise<CallLiveFetchTokenResult>;
  systemInstruction: string;
  callbacks: CallLiveCallbacks;
  /** BCP-47 codes of the languages the peer may speak, the peer's
   * chosen language first — the Live ASR candidate list (mixed
   * speech, Dec 1, 2026: people mix languages mid-sentence, so
   * one pinned code under-recognises the mixed-in words).
   * A non-empty list biases recognition toward those languages;
   * empty means the field stays unset and the server auto-detects
   * (never used — auto-detect mis-detects on short utterances,
   * the "debería" case). */
  sourceLanguageCodes?: string[];
  /** BCP-47 code of my language — the same hint for the output
   * transcription. */
  targetLanguageCode?: string;
  /**
   * Is the LOCAL user speaking right now? The page supplies this
   * from its local-mic meter (same 0.02 threshold as the Moderated
   * floor tick). The voice-over never starts while I am speaking —
   * it waits for my pause too (Bug 7). Absent = not speaking
   * (falls back to the remote-only pause gate).
   */
  isLocalSpeaking?: () => boolean;
  /** Proactive-resumption override (tests only) — defaults to LIVE_MAX_SESSION_MS. */
  maxSessionMs?: number;
  /**
   * Stagger for the proactive-resumption timer, in ms (group
   * calls, Dec 1): the page gives each peer's session a different
   * offset (0 / 20 s / 40 s by peer order) so three sessions'
   * 9-minute timers do not fire together and 429 the token
   * endpoint at once — the collision that showed "free tier busy"
   * and, when the resumption failed, let the session run into
   * the server's 15-minute cap and die. Added to maxSessionMs;
   * 0 keeps the 1:1 timing. */
  resumptionJitterMs?: number;
  /**
   * Stagger for reconnects, in ms (group calls, Dec 2): the page
   * gives each peer's session a different offset (0 / 800 /
   * 1600 ms by peer order — the same stagger as session starts)
   * so three peers dropping at once do not fetch tokens at the
   * same instant and 429 the free tier. Added to the first
   * reconnect attempt's start and to every retry delay; 0 keeps
   * the 1:1 timing (immediate reconnect). */
  reconnectJitterMs?: number;
  /**
   * Translated-only / Moderated mode (user, Nov 30 — the bursts
   * fix): a spoken turn is NEVER cut off mid-sentence. While true,
   * the voice-over plays to completion — the peer resuming speech
   * neither stops it (local RMS interrupt) nor abandons its
   * buffered audio (server `interrupted`), and the peer's speech
   * during playback is held by the input gate and translated as
   * the next turn. False keeps the old interrupt behaviour.
   * Changeable mid-call via setUninterruptiblePlayback().
   */
  uninterruptiblePlayback?: boolean;
  /**
   * Moderated mode — the receiver-side half of the mic handover
   * (user, Nov 30): when false, remote frames never enter the
   * Live session at all — the waiting side's audio is gated out
   * of the translation pipeline at the source (the sender-side
   * mic track is held too; this is the defence in depth for a
   * raced floor message or a failed sender gate). Defaults to
   * true. Changeable mid-call via setRemoteInputAllowed().
   */
  remoteInputAllowed?: boolean;
  /**
   * Two translation modes (user, Nov 30): when false, the
   * translation is text-only — the Live session still produces the
   * text, but no translated audio is ever queued or played, the
   * state never goes "speaking" for a turn (so the raw voice is
   * never ducked while nothing speaks), and the mic gate never
   * closes for playback. When true (default), today's
   * display-first-then-speak behaviour. Changeable mid-call via
   * setSpeakTranslation(); audio dropped while off stays dropped —
   * its text is already on screen.
   */
  speakTranslation?: boolean;
  /**
   * AudioContext created during the Create/Join tap gesture (the page
   * owns it). The session MUST reuse it — creating a second context
   * seconds later, outside any gesture, leaves it suspended on iOS
   * and both capture and playback go silent. When absent, the session
   * creates (and owns) its own context as before.
   */
  audioCtx?: AudioContext;
  /** Connect-timeout override (tests only) — defaults to LIVE_CONNECT_TIMEOUT_MS. */
  connectTimeoutMs?: number;
  /**
   * Held state from a previous session for the same peer (an
   * ICE-flap restart): queued voice-overs + buffered remote audio
   * the old session held. Seeded into this session once it is live
   * (see start()) — the queued turns play at the next pause and
   * the buffered input is sent at once, so the restart loses
   * nothing the old session had already captured. (Dec 1
   * missed-speech fix, drop point 7.)
   */
  seedHeldState?: HeldState;
  /** Most voice-overs that ever queue while the peer talks: past
   * this the OLDEST queued turn is dropped (its text is already
   * on screen). Per-session override (below): group calls queue
   * more — three peers' turns interleave and a cap of 3 dropped
   * voices wholesale. */
  queuedTurnsMax?: number;
  /** A queued voice-over waits at most this long for a pause
   * before it plays anyway (see GROUP_MAX_QUEUE_WAIT_MS). Null =
   * wait for a pause forever (1:1 default). Changeable mid-call
   * via setMaxQueueWaitMs(). */
  maxQueueWaitMs?: number | null;
  /** Absolute ceiling on the queued wait (Dec 4): a voice-over
   * that has waited this long plays even if BOTH sides are still
   * talking. The polite cap above still requires my side to be
   * quiet in 1:1 — and in a two-phones-in-one-room test the local
   * mic hears the other phone's speaker, so "my side quiet"
   * never happens and the polite cap never fires (Dec 4 call:
   * voice-overs waited 53–185 s). A late translation is worthless;
   * a voice-over that briefly overlaps speech is not. Null =
   * no ceiling. Changeable mid-call via
   * setMaxQueueWaitAbsoluteMs(). */
  maxQueueWaitAbsoluteMs?: number | null;
  /** When the max-wait fires, still require MY side to be quiet
   * before playing (see the field). 1:1 spoken modes set this;
   * group calls leave it false (the old bypass). Changeable
   * mid-call via setMaxQueueWaitNeedsLocalQuiet(). */
  maxQueueWaitNeedsLocalQuiet?: boolean;
  /**
   * Silent call diagnostics (Dec 1): pipeline events the page
   * cannot see — a voice-over dropped from the FIFO queue, remote
   * audio dropped from the gated input buffer, a stale turn flushed
   * by the 12 s escape hatch, a session reconnect, a live failure.
   * Best-effort only: the page records them into the invisible
   * per-call log (lib/call-diag.ts). Never throws into the engine.
   */
  onDiagEvent?: (kind: DiagEngineEventKind, detail?: string) => void;
  /** Dec 12 (Gemini 4 Live Translate): run this session as the
   * speech-to-speech translate model instead of the dialogue
   * model. When set, config = buildGemini4Config (translationConfig
   * target = this language, echo off), model = gemini-4-live-translate,
   * and audio streams to playback as chunks arrive (see
   * streamPlayback). Capture / queue / barge-in / resumption /
   * GoAway mechanics are shared with the dialogue session. */
  translationTargetLang?: Lang;
  /** Dec 12 hero: non-core catalogue code for the Gemini 4
   * target (see buildGemini4Config). Only read when
   * translationTargetLang is set. */
  translationTargetCodeOverride?: string;
  /** Dec 13: compact glossary (participant names) folded into
   * the Gemini 4 setup instruction — names kept exact across
   * scripts. Sanitised/capped in buildGemini4SystemInstruction. */
  glossaryTerms?: string[];
  /** Preset voice for this speaker's session (Dec 13: preset
   * only, no cloning; distinct per speaker). */
  presetVoiceName?: string;
  /** Stream translated audio chunk-by-chunk once the H2 gate
   * opens (translated text displayed + pause/local-quiet gate,
   * with the legacy max-wait escapes) instead of holding the
   * whole turn for turnComplete. Chunks arriving before the
   * gate opens are buffered, never played blind and never
   * dropped; a turn that completes while still gated hands
   * over to the legacy pause queue. Input frames flow
   * continuously on Gemini 4, playback included (Dec 13 —
   * see liveInputSendDecision). */
  streamPlayback?: boolean;
  /** Another voice-over (conference fan-out TTS / repeat / a
   * fallback engine) is sounding on this phone right now — the
   * streamed voice must not start over it (H2). The page owns
   * the aggregate; this session's own playback is excluded. */
  isOtherVoiceOverPlaying?: () => boolean;
}

export class CallLiveSession {
  private opts: CallLiveOptions;
  private session: LiveSessionLike | null = null;
  private audioCtx: AudioContext | null = null;
  private inputStream: MediaStream | null = null;
  private captureNode: AudioWorkletNode | ScriptProcessorNode | null = null;
  /** The MediaStreamSource feeding captureNode — kept so retargetInput
   * can disconnect the dead stream's source and attach the
   * replacement stream to the SAME capture node (no worklet reload,
   * no new session). */
  private captureSource: MediaStreamAudioSourceNode | null = null;
  /** How many times this session's capture input was retargeted to
   * a replacement stream (ICE-flap initiator fix, Dec 1) — exposed
   * on the debug hook so the suite can prove a flap retargeted the
   * live session instead of restarting it (a fresh session reads 0). */
  private retargetCount = 0;
  private playSources = new Set<AudioBufferSourceNode>();
  /** Sounding window per scheduled source (Bug 6: the debug hook's
   * playingCount counts only sources whose window covers "now" —
   * scheduled-but-future buffers don't count). */
  private playSourceWindows = new Map<AudioBufferSourceNode, { startAt: number; endAt: number }>();
  private jtceSegmentSeq = 0;
  private readonly jtceSessionTag =
    `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  private jtceTaps = new Map<AudioBufferSourceNode, { handle: RenderedTapHandle | null; segmentId: string; startAt: number; totalSamples: number }>();
  // R5.7A research-only scheduled windows per source, so a
  // stop can emit the honestly-known cancelled range
  // (scheduled-but-not-yet-rendered graph frames) even when
  // the rendered tap is not wired.
  private researchSegments = new Map<AudioBufferSourceNode,
    { segmentId: string; startFrame: number; endFrame: number;
      sampleRate: number }>();
  private jtceSourceTap: SourceTapHandle | null = null;
  private jtceSourceSessionId: string | null = null;
  /** JTCE-R2 emit; no-op unless the page wired the callback. */
  private jtceSource(ev: SourceLedgerEvent): void {
    try { this.opts.callbacks.onSourceLedger?.(ev); } catch { /* evidence only */ }
  }
  private jtceSourceEnded = false;
  private jtceSourceSeq = 0;
  /** Mirrors the ledger session epoch; tap closures capture it
   * so a flush delivered after retarget/End lands in its own
   * epoch (MEDIUM 4). */
  private jtceSourceEpoch = 1;
  private jtceParticipantId(): string {
    return this.opts.callbacks.jtceParticipantId || `peer-${this.jtceSessionTag}`;
  }
  private jtceMark(outcome: "selected" | "submitted" | "suppressed" | "lost",
    reason: string, pcmSamples: number, windowKnown = true): void {
    if (!this.opts.callbacks.onSourceLedger || !this.jtceSourceSessionId) return;
    const now = performance.now();
    const durMs = (pcmSamples / LIVE_INPUT_RATE) * 1000;
    this.jtceSource({
      type: "mark", sessionId: this.jtceSourceSessionId, outcome, reason,
      provider: this.isGemini4 ? "gemini4-live" : "gemini-live", monoMs: now,
      ...(windowKnown ? { monoStartMs: now - durMs, monoEndMs: now } : {}),
    });
  }
  private playCursor = 0;
  private jtceNativePcmSamples = 0; // R5.6 24kHz coords
  private resumptionHandle: string | null = null;
  private state: CallLiveState = "connecting";
  private ended = false;
  private reconnectAttempts = 0;
  /** A reconnect loop is running (Dec 2): while true, a second
   * close event or a second trigger (watchdog, timer) must not
   * start another loop or fail the session — see reconnect(). */
  private reconnectInFlight = false;
  /** A Live connect is outstanding (Dec 2 outage): the socket's
   * onclose fires BEFORE the SDK's connect() promise rejects, so
   * without this a setup rejection would start a competing
   * reconnect loop while connectSession is still awaiting — the
   * fresh retry and the reconnect race each other. While true, a
   * close event is part of the connect's own failure and the
   * connect's catch handles it (fresh retry or rethrow). Set for
   * the whole connectSession, including the fresh retry's second
   * connect. */
  private connectInFlight = false;
  /** Response modality — ALWAYS AUDIO (Dec 2 round 3):
   * gemini-3.8-live supports ONLY the AUDIO response modality.
   * A TEXT setup is refused by the server at setup with close
   * code 1007 ("The requested combination of response
   * modalities (TEXT) is not supported by the model") — 80
   * times in a single call (room 73Y6SM, Dec 2), and TEXT never
   * translated a single turn in production: the morning call
   * that worked ran the pre-38795d0 AUDIO-only code, and TEXT
   * was introduced by 38795d0 (a25d241 then also added
   * outputAudioTranscription to the TEXT setup). Text only
   * therefore runs the known-good AUDIO session and suppresses
   * the voice-over client-side (speakTranslation=false) — the
   * translation text comes from outputAudioTranscription, the
   * same side channel every audio mode already uses. There is
   * no TEXT fallback: sending a setup the server refuses 80
   * times a call is not a recovery strategy. */
  private readonly RESPONSE_MODALITY = Modality.AUDIO;
  /** Fresh-setup failures in a row on THIS instance (a connect
   * with no resumption handle refused as expired — the server
   * will not create sessions at all right now). Reset when a
   * session reaches listening. At 2, the session fails visibly
   * as "session-unavailable" instead of looping the reconnect
   * + page retries for the whole call (Dec 2: 78 resume-1008s
   * in one call, zero turns). */
  private freshSetupFailures = 0;
  /** Stall watchdog (Dec 2): when the server last produced any
   * output (input/output transcription, turnComplete, setup) —
   * 0 means nothing yet from this session. */
  private lastServerOutputAt = 0;
  /** When the current session connected (onopen) — the watchdog
   * grace reads this. */
  private sessionConnectedAt = 0;
  /** Stall watchdog timer (STALL_CHECK_MS tick; started with the
   * session timers, cleared only at end). */
  private stallCheckTimer: ReturnType<typeof setInterval> | null = null;
  private maxSessionTimer: ReturnType<typeof setTimeout> | null = null;
  private heardTranscript = "";
  private translatedTranscript = "";
  /** Dec 12 STT fix: rolling interim transcripts
   * (interimInputTranscription / interimOutputTranscription).
   * The engine read ONLY the final-segment fields, so no text
   * appeared until the server VAD committed a segment —
   * "transcribing is slow" on the Dec 12 phone test, even
   * though the server streams partials the whole time (V4 and
   * the chunk route already read them). Interim text is
   * cumulative for the current segment; displayed merged after
   * the finals (mergeInterimTranscript), cleared when its
   * segment finalises. Display-only: finals, turn closing and
   * the text-final voice rule are unchanged. */
  private heardInterim = "";
  private translatedInterim = "";
  /** Input gate: while the model is speaking, the remote frames are
   * NOT sent — the speaker's own voice would otherwise reach the
   * peer's mic (or mine, via echo) and the server VAD would read it
   * as the peer interrupting, cutting the reply mid-sentence.
   * `gateUntil` is the earliest time frames may flow again after
   * playback drains (echo tail). */
  private gateUntil = 0;
  private resumptionPending = false;
  private resumptionDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPlaybackStopReason: "interrupt" | null = null;
  /** Model audio buffered for the current turn — held until the
   * turn's text is final and displayed (display first, then speak),
   * then played in order. The spoken turn is the displayed turn,
   * never an earlier or different version. */
  private pendingAudio: string[] = [];
  /** turnComplete arrived for the current turn; the session goes back
   * to "listening" only once its buffered audio has drained. */
  private turnCompleteSeen = false;
  /** Safety flush for buffered audio whose turnComplete never arrives. */
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Timestamp of the last remote chunk that read as speech — the
   * pause gate reads this. Updated on every capture chunk, BEFORE
   * the send gate, so the peer's speech is seen even while the gate
   * is closed for the server. */
  private lastRemoteSpeechAt = 0;
  /** The audio of the latest completed turns, waiting for a pause
   * in the remote speech. FIFO, cap QUEUED_TURNS_MAX: a newer turn
   * no longer deletes the older one — in a flowing conversation
   * that deleted voice-overs wholesale (Dec 1 missed-speech fix).
   * Past the cap the OLDEST queued turn is dropped; its text is
   * already on screen, so nothing is lost but its voice. */
  private queuedSpeech: HeldTurn[] = [];
  /** Empty/non-empty notification state for the queue (the pill
   * reads the transition, not the count). */
  private queuedNotified = false;
  /** Texts of the turns actually spoken, most recent last (suite
   * + diagnostics — proves the queue plays in order). Capped. */
  private playedTexts: string[] = [];
  /** Remote frames that arrived while the input gate was closed
   * for playback (voice-over speaking / draining) or while no
   * session was live (reconnecting). HELD, not dropped — the
   * peer keeps talking while the translation plays (they cannot
   * hear it), so dropping those frames deleted whole sentences
   * from the translation (Dec 1 missed-speech fix, drop point
   * 1). Flushed in order the moment the gate reopens. Never
   * filled while the Moderated floor gate is closed — that audio
   * is the waiting side's, and must not be translated. */
  private inputBuffer: Int16Array[] = [];
  private inputBufferSamples = 0;
  /** Retry timer for a flush held back by a closed gate. */
  private inputFlushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Frames sent to the session from the input buffer (suite +
   * diagnostics). */
  private inputFlushedFrames = 0;
  /** Moderated floor grace: the instant the gate is told to close,
   * the tail still enters the pipeline until this time (see
   * REMOTE_INPUT_CLOSE_GRACE_MS). 0 = no grace pending. */
  private remoteInputCloseAt = 0;
  /** Timer that watches for a pause while a translation is queued. */
  private pauseCheckTimer: ReturnType<typeof setInterval> | null = null;
  /** A queued translation is currently playing (state stays
   * "speaking" until it drains). */
  private queuedPlaybackActive = false;
  /** Cap on queued voice-overs for THIS session (default
   * QUEUED_TURNS_MAX; group calls pass more — see options). */
  private queuedTurnsMax = QUEUED_TURNS_MAX;
  /** A queued voice-over waits at most this long for a pause
   * before it plays anyway (GROUP_MAX_QUEUE_WAIT_MS in group
   * Translated calls; null = wait forever, 1:1 default). */
  private maxQueueWaitMs: number | null = null;
  /** Absolute ceiling on the queued wait (Dec 4) — see the
   * option above. Null = no ceiling. */
  private maxQueueWaitAbsoluteMs: number | null = null;
  /** When the max-wait fires, the voice-over still waits for MY
   * side to be quiet (Dec 3: in a 1:1 call the voice-over speaks
   * in MY ear, so playing it while I am talking talks over me —
   * group calls keep the old bypass, where several peers'
   * turns interleave and nobody's ear is the only one). */
  private maxQueueWaitNeedsLocalQuiet = false;
  /** When the head of the queue was enqueued (0 = queue empty) —
   * the max-wait clock reads this. */
  private queueSince = 0;
  /** Count of turn audio sets actually spoken (suite + diagnostics). */
  private playedTurnCount = 0;
  /** Text-only mode (two translation modes): when false, translated
   * audio is never queued or played — the text is the translation.
   * Defaults to true (today's text + voice). */
  private speakTranslation = true;
  /** Translated-only / Moderated: a spoken turn plays to
   * completion, never cut off mid-sentence (the bursts fix). */
  private uninterruptiblePlayback = false;
  /** Moderated floor gate: when false, remote frames never enter
   * the Live session (I hold the floor — the incoming audio is
   * the waiting side's, and must not be translated). */
  private remoteInputAllowed = true;
  /** The current turn's translated text has been marked final
   * (outputTranscription finished) — a turn is voiced only once
   * this AND turnComplete have both been seen. Reset per turn. */
  private turnTextFinal = false;
  /** The current turn's HEARD text has been marked final
   * (inputTranscription finished) — reset per turn. The heard
   * side had no turnComplete fallback (unlike the translated
   * side), so a turn whose input transcription never carried
   * `finished` streamed forever without ever counting as
   * final: the Dec 3 calls logged turnsHeard=0 with 44
   * translated turns and an empty translationLatenciesMs.
   * turnComplete now closes a pending heard turn too. */
  private heardTextFinal = false;
  /** When the current turn's first audio chunk was buffered — the
   * 8 s safety flush re-arms while the text is incomplete, but
   * only up to PENDING_AUDIO_MAX_HOLD_MS from here. */
  private pendingAudioSince = 0;
  /** First time of the current loud-speech burst (interrupt sustain). */
  private remoteSpeechBurstSince = 0;
  /** Dec 13 barge-in gate: when heard ASR words last arrived,
   * and when the current playback run started (wall clock).
   * Raw VAD energy alone never cuts a voice-over — see
   * bargeInShouldCut. */
  private asrWordsAt = 0;
  private playbackStartedAt = 0;
  /** Dec 13 echo-hardening: the latest heard ASR words, so
   * barge-in can tell genuine cut-in speech from the
   * voice-over's own echo returning through the peer's mic
   * (echo words never cut playback — see bargeInShouldCut). */
  private lastHeardAsrText = "";
  /** Test-only override for the remote-speech signal (null = real
   * RMS signal). The VM's fake mic tone never stops, so a real pause
   * cannot be produced here. */
  private testSpeechActive: boolean | null = null;
  /** Test-only override for the LOCAL-speech signal (null = the
   * page's isLocalSpeaking callback). Mirrors testSpeechActive for
   * the Bug 7 gate: the suite drives both sides of the pause. */
  private testLocalSpeechActive: boolean | null = null;
  /** False when the AudioContext was handed in (page-owned) — the
   * session must never close a context it does not own. */
  private ownsAudioCtx = true;
  /** Connect watchdog: token fetch + Live connect must reach
   * "listening" before this fires, or the session fails loudly. */
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Dec 12: engine turn ids (g4-epoch-seq) so heard/translated
   * patches pair BY ID and conference fan-out can dedup — the
   * legacy Live writer was id-less FIFO. Seq advances when a
   * turn closes (finishTurn). */
  private readonly turnEpoch = newEngineSessionEpoch();
  private turnSeq = 1;
  private patchSeqCounter = 0;
  private streamedTurnPlayed = false;
  /** H2: the current turn's streamed voice has passed the
   * display-first + pause gate and chunks now play as they
   * arrive. Reset per turn / on interrupt. */
  private streamReleased = false;
  private streamGateTimer: ReturnType<typeof setInterval> | null = null;
  /** M7: cumulative held input lost at the cap, this session. */
  private heldInputLostMsTotal = 0;
  private turnMeta(): EngineTurnMeta {
    return {
      turnId: engineTurnId("g4", this.turnEpoch, this.turnSeq),
      patchSeq: ++this.patchSeqCounter,
    };
  }
  private get isGemini4(): boolean {
    return Boolean(this.opts.translationTargetLang);
  }
  private get model(): string {
    return this.isGemini4 ? GEMINI4_MODEL : LIVE_MODEL;
  }

  constructor(opts: CallLiveOptions) {
    this.opts = opts;
    this.speakTranslation = opts.speakTranslation ?? true;
    this.uninterruptiblePlayback = opts.uninterruptiblePlayback ?? false;
    this.remoteInputAllowed = opts.remoteInputAllowed ?? true;
    this.queuedTurnsMax = opts.queuedTurnsMax ?? QUEUED_TURNS_MAX;
    this.maxQueueWaitMs = opts.maxQueueWaitMs ?? null;
    this.maxQueueWaitAbsoluteMs = opts.maxQueueWaitAbsoluteMs ?? null;
    this.maxQueueWaitNeedsLocalQuiet = opts.maxQueueWaitNeedsLocalQuiet ?? false;
    // The session always answers in AUDIO (see
    // RESPONSE_MODALITY): Text only suppresses the voice-over
    // via speakTranslation=false and reads the text from
    // outputAudioTranscription. A mid-call mode flip keeps the
    // running session's modality (see setSpeakTranslation).
  }

  /** Group calls queue more turns before dropping the oldest
   * (their turns interleave). Changeable mid-call — the page
   * re-applies it on mode switches and peer joins/leaves. */
  setQueuedTurnsMax(n: number) {
    this.queuedTurnsMax = Math.max(1, Math.floor(n) || QUEUED_TURNS_MAX);
    this.debug();
  }

  /** A queued voice-over's max wait for a pause (null = wait
   * forever). Changeable mid-call — the page sets it for group
   * Translated calls and clears it elsewhere. */
  setMaxQueueWaitMs(ms: number | null) {
    this.maxQueueWaitMs = ms;
    this.debug();
  }

  /** Absolute ceiling on the queued wait (Dec 4): a voice-over
   * that has waited this long plays even if both sides are still
   * talking. Changeable mid-call alongside setMaxQueueWaitMs. */
  setMaxQueueWaitAbsoluteMs(ms: number | null) {
    this.maxQueueWaitAbsoluteMs = ms;
    this.debug();
  }

  /** Whether the max-wait still requires MY side to be quiet
   * before playing (1:1 spoken modes: the voice-over speaks in
   * my ear). Changeable mid-call alongside setMaxQueueWaitMs. */
  setMaxQueueWaitNeedsLocalQuiet(v: boolean) {
    this.maxQueueWaitNeedsLocalQuiet = v;
    this.debug();
  }

  /** Test + diagnostics snapshot: queue depth, wait, caps, state.
   * The page exposes it per peer so the suite can prove the group
   * queue holds more turns and the max-wait fires. */
  snapshot() {
    return {
      state: this.state,
      queuedTurns: this.queuedSpeech.length,
      queuedTexts: this.queuedSpeech.map((t) => t.text),
      playedTurns: this.playedTurnCount,
      queuedTurnsMax: this.queuedTurnsMax,
      maxQueueWaitMs: this.maxQueueWaitMs,
      maxQueueWaitAbsoluteMs: this.maxQueueWaitAbsoluteMs,
      maxQueueWaitNeedsLocalQuiet: this.maxQueueWaitNeedsLocalQuiet,
      queueWaitMs: this.queueSince > 0 ? Date.now() - this.queueSince : 0,
      hasResumptionHandle: this.resumptionHandle !== null,
      resumptionPending: this.resumptionPending,
      resumptionJitterMs: this.opts.resumptionJitterMs ?? 0,
      responseModality: this.RESPONSE_MODALITY,
      reconnectJitterMs: this.opts.reconnectJitterMs ?? 0,
      gated: !this.inputSendAllowed(),
      inputBufferSamples: this.inputBufferSamples,
      streamGateHeld:
        Boolean(this.opts.streamPlayback) &&
        !this.streamReleased &&
        this.pendingAudio.length > 0,
      heldInputLostMs: this.heldInputLostMsTotal,
    };
  }

  /** Silent diagnostics: one engine event, never throwing. */
  private diagEvent(kind: DiagEngineEventKind, detail?: string) {
    try {
      this.opts.onDiagEvent?.(kind, detail);
    } catch {
      /* diagnostics only — never break the engine */
    }
  }

  /**
   * Switch the bursts fix on/off mid-call. Turning it on never
   * cuts a turn already playing; turning it off restores the old
   * interrupt behaviour for later turns.
   */
  setUninterruptiblePlayback(v: boolean) {
    if (this.uninterruptiblePlayback === v) return;
    this.uninterruptiblePlayback = v;
    this.debug();
  }

  /**
   * Moderated floor gate: false while I hold the floor (the
   * incoming audio is the waiting side's and must not enter the
   * translation pipeline), true otherwise. Frames dropped while
   * gated stay dropped — the waiting side's words are not
   * translated, by design. Closing the gate keeps a short grace
   * (REMOTE_INPUT_CLOSE_GRACE_MS): the outgoing turn's tail —
   * audio still in flight when the floor flips — still enters
   * the pipeline instead of being clipped at the handover (Dec 1
   * missed-speech fix, drop point 4).
   */
  setRemoteInputAllowed(v: boolean) {
    if (this.remoteInputAllowed === v) return;
    this.remoteInputAllowed = v;
    this.remoteInputCloseAt = v ? 0 : Date.now() + REMOTE_INPUT_CLOSE_GRACE_MS;
    this.debug();
  }

  /**
   * Test-only: feed one capture chunk through the real send site
   * and report whether it entered the pipeline (was sent to the
   * session). The VM's fake remote stream posts no frames, so
   * this is the only deterministic way to prove the Moderated
   * input gate holds: false while the gate is closed, true once
   * it reopens. The speech signal is still read off the chunk
   * either way (meters see speech even while gated).
   */
  testSendRemoteAudio(pcm: Int16Array): boolean {
    if (!this.session || !pcm.length) return false;
    const allowed = this.inputSendAllowed();
    this.sendRemoteAudio(pcm);
    return allowed;
  }

  /**
   * Hand this session's held state to its replacement (an ICE-flap
   * restart): the queued voice-overs + the remote audio buffered
   * while the input gate was closed. Drains both here, so the old
   * session never plays or sends them again. The replacement
   * session seeds them (see seedHeldState) — the restart loses
   * nothing the old session had already captured. (Dec 1
   * missed-speech fix, drop point 7.)
   */
  takeHeldState(): HeldState {
    const queue = this.queuedSpeech;
    this.queuedSpeech = [];
    // H2/M7: gated streamed chunks are held state too — hand
    // them over as a queued turn (text already displayed) so a
    // restart/failure handoff never silently drops the voice.
    if (this.pendingAudio.length > 0) {
      queue.unshift({
        audio: this.pendingAudio,
        text: this.translatedTranscript,
        turnMeta: this.turnMeta(),
      });
      this.pendingAudio = [];
      this.pendingAudioSince = 0;
    }
    this.streamReleased = false;
    this.clearStreamGateCheck();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.syncQueuedNotification();
    if (this.pauseCheckTimer) {
      clearInterval(this.pauseCheckTimer);
      this.pauseCheckTimer = null;
    }
    const input = this.inputBuffer;
    this.inputBuffer = [];
    this.inputBufferSamples = 0;
    if (this.inputFlushTimer) {
      clearTimeout(this.inputFlushTimer);
      this.inputFlushTimer = null;
    }
    this.debug();
    return { queue, input };
  }

  /**
   * Switch translation modes mid-call. Turning voice off stops any
   * spoken translation at once, drops queued/buffered audio (its
   * text is already on screen), and returns the state to "listening"
   * so the raw voice is never ducked while nothing speaks. Turning
   * it back on only affects later turns.
   */
  setSpeakTranslation(v: boolean) {
    if (this.speakTranslation === v) return;
    this.speakTranslation = v;
    if (!v) {
      this.stopPlayback();
      this.clearQueuedSpeech();
      if (this.state === "speaking") this.setState("listening");
    }
    this.debug();
  }

  private setState(s: CallLiveState) {
    if (this.state === s) return;
    this.state = s;
    // The session is live — the connect watchdog has done its job.
    if (s === "listening") this.clearConnectTimeout();
    this.opts.callbacks.onState(s);
    this.debug();
  }

  /** Test-only: expose state + playback activity when the test hook is
   * present. No production effect. */
  private debug() {
    if (typeof window === "undefined" || !getTestHook()) return;
    const self = this;
    (window as unknown as { __CALL_LIVE_DEBUG__?: unknown }).__CALL_LIVE_DEBUG__ = {
      state: this.state,
      playing: this.playSources.size > 0,
      // How many model buffers are SOUNDING at once (Bug 6: a
      // folded turn shows up to 7 here; a healthy turn shows 1).
      // playSources alone would count merely-scheduled buffers —
      // a batched turn schedules all its chunks up front, so that
      // number is the chunk count, not the overlap.
      playingCount: (() => {
        const now = this.audioCtx?.currentTime ?? 0;
        let n = 0;
        for (const w of this.playSourceWindows.values()) {
          if (now >= w.startAt && now < w.endAt) n++;
        }
        return n;
      })(),
      hasResumptionHandle: this.resumptionHandle !== null,
      gated: !this.inputSendAllowed(),
      resumptionPending: this.resumptionPending,
      ctxState: this.audioCtx?.state ?? null,
      playLeadS: PLAYBACK_LEAD_S,
      playedTurns: this.playedTurnCount,
      speakTranslation: this.speakTranslation,
      responseModality: this.RESPONSE_MODALITY,
      uninterruptible: this.uninterruptiblePlayback,
      turnTextFinal: this.turnTextFinal,
      heardTextFinal: this.heardTextFinal,
      // The Moderated floor gate (false = remote frames are gated
      // out of the pipeline because I hold the floor).
      inputGated: !this.remoteInputAllowed,
      // Live values (getters, so the suite reads them fresh):
      get remotePaused() {
        return self.isRemotePaused();
      },
      get localSpeaking() {
        return self.isLocalSpeaking();
      },
      get paused() {
        return self.isPaused();
      },
      get remoteSpeechMsAgo() {
        return Date.now() - self.lastRemoteSpeechAt;
      },
      get lastServerOutputMsAgo() {
        return self.lastServerOutputAt === 0 ? null : Date.now() - self.lastServerOutputAt;
      },
      get queuedSpeech() {
        return self.queuedSpeech.length > 0;
      },
      get queuedTurns() {
        return self.queuedSpeech.length;
      },
      get queuedTurnsMax() {
        return self.queuedTurnsMax;
      },
      get maxQueueWaitMs() {
        return self.maxQueueWaitMs;
      },
      get queueWaitMs() {
        return self.queueSince > 0 ? Date.now() - self.queueSince : 0;
      },
      get queuedTexts() {
        return self.queuedSpeech.map((t) => t.text);
      },
      get playedTexts() {
        return [...self.playedTexts];
      },
      get inputBufferedMs() {
        return Math.round((self.inputBufferSamples / LIVE_INPUT_RATE) * 1000);
      },
      get streamGateHeld() {
        return (
          Boolean(self.opts.streamPlayback) &&
          !self.streamReleased &&
          self.pendingAudio.length > 0
        );
      },
      get streamReleased() {
        return self.streamReleased;
      },
      get heldInputLostMs() {
        return self.heldInputLostMsTotal;
      },
      get inputFlushedFrames() {
        return self.inputFlushedFrames;
      },
      // ICE-flap initiator retarget (Dec 1): how many times this
      // session's capture input moved to a replacement stream, and
      // which stream it is capturing from now. A restarted session
      // reads retargetCount 0 — the suite uses the count to prove a
      // flap retargeted the live session instead of replacing it.
      retargetCount: this.retargetCount,
      get inputStreamId() {
        return self.inputStream?.id ?? null;
      },
      // Test-only: force the session into the failed state (the
      // suite's Bug 4/5 checks need a liveFailed banner to act on).
      forceEnd: () => self.fail("unavailable"),
    };
  }

  /** Arm the connect watchdog: if the session has not reached
   * "listening" within the timeout, fail loudly instead of hanging
   * on "Starting translation…" forever with no sound. */
  private armConnectTimeout() {
    this.clearConnectTimeout();
    const hook = getTestHook();
    const ms = this.opts.connectTimeoutMs ?? hook?.connectTimeoutMs ?? LIVE_CONNECT_TIMEOUT_MS;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ended) return;
      if (this.state === "connecting") this.fail("unavailable");
    }, ms);
  }

  private clearConnectTimeout() {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  /** May remote audio flow to the server right now?
   *
   * Dec 13 continuous streaming (user-approved architecture):
   * on Gemini 4 Live Translate, YES — continuously, silence
   * included, even while a voice-over plays (see
   * liveInputSendDecision: echoTargetLanguage:false + AEC +
   * bleed/dedup carry echo; buffering overlapping speech until
   * playback drained starved the overlapping turn's captions
   * and burst-flushed it through an RMS floor). Legacy Live
   * keeps the playback gate: closed ONLY while a voice-over is
   * actually playing (echo guard), plus a short tail after
   * playback drains — a dialogue model reads its own echoed
   * voice as an interruption. Dec 1 long-speech fix stands for
   * legacy: generation/queue state never closes the gate, only
   * audible playback does.
   *
   * Both engines: the Moderated floor gate (remoteInputAllowed
   * false — I hold the floor, so the incoming audio is the
   * waiting side's) closes once its tail grace expires, and an
   * ended session sends nothing. No live session is NOT
   * "allowed" here — sendRemoteAudio buffers instead. */
  private inputSendAllowed(): boolean {
    return (
      liveInputSendDecision({
        isGemini4: this.isGemini4,
        ended: this.ended,
        remoteInputAllowed: this.remoteInputAllowed,
        moderatedGraceExpired: Date.now() >= this.remoteInputCloseAt,
        voiceOverPlaying: this.playSources.size > 0,
        gateTailActive: Date.now() < this.gateUntil,
        sessionLive: this.session !== null,
      }) === "send"
    );
  }

  /** One send site for remote audio (worklet + ScriptProcessor paths):
   * the speech signal is read off every chunk BEFORE the gate, so
   * the pause gate and the mid-translation interrupt see the peer's
   * speech even while the gate is closed for the server. Gemini 4
   * frames flow continuously (silence included — the server VAD
   * endpoints on the real timeline, never on a compressed
   * flush). Legacy frames arriving while the gate is closed for
   * PLAYBACK — or any frames while no session is live
   * (reconnecting) — are BUFFERED and flushed in order once the
   * gate reopens, not dropped: the peer keeps talking while the
   * translation plays, and dropping those frames deleted whole
   * sentences from the translation (Dec 1 missed-speech fix,
   * drop point 1). Only the Moderated floor gate (past its tail
   * grace) still drops — that audio is the waiting side's, and
   * must not be translated, by design. */
  private sendRemoteAudio(pcm: Int16Array) {
    if (!pcm.length) return;
    this.noteRemoteAudioActivity(pcm);
    const decision = liveInputSendDecision({
      isGemini4: this.isGemini4,
      ended: this.ended,
      remoteInputAllowed: this.remoteInputAllowed,
      moderatedGraceExpired: Date.now() >= this.remoteInputCloseAt,
      voiceOverPlaying: this.playSources.size > 0,
      gateTailActive: Date.now() < this.gateUntil,
      sessionLive: this.session !== null,
    });
    if (decision === "drop") {
      // JTCE-R2: intentional suppression, range preserved in ledger.
      this.jtceMark("suppressed",
        this.ended ? "session-ended" : "moderated-floor-gate", pcm.length);
      return;
    }
    if (decision === "buffer") {
      this.jtceMark("selected",
        this.session ? "buffered-gate-closed" : "buffered-no-session", pcm.length);
      this.bufferInput(pcm);
      return;
    }
    // Gate open: flush anything held first (ordering), then send live.
    this.jtceMark("selected", "gate-open", pcm.length);
    this.flushInputBuffer();
    this.sendPcm(pcm);
  }

  /** Send one PCM chunk to the Live session (the session must be live). */
  private sendPcm(pcm: Int16Array, windowKnown = true) {
    if (!this.session || !pcm.length) return;
    try {
      this.session.sendRealtimeInput({
        audio: { data: pcmToBase64(pcm), mimeType: `audio/pcm;rate=${LIVE_INPUT_RATE}` },
      });
      // JTCE-R2: submitted ONLY here, at the actual hand-off.
      // Buffered-flush pieces pass windowKnown=false: their
      // position in the capture timeline is unresolved, and the
      // mark says so instead of painting the wrong spans.
      this.jtceMark("submitted",
        windowKnown ? "send-realtime-input" : "buffered-flush-send",
        pcm.length, windowKnown);
    } catch {
      this.jtceMark("lost", "send-realtime-input-threw", pcm.length, windowKnown);
      /* session closing */
    }
  }

  /** Hold one remote chunk for a later flush. Capped (FIFO): past
   * INPUT_BUFFER_MAX_MS the oldest held audio is dropped — its
   * turn would be stale by the time it played anyway. */
  private bufferInput(pcm: Int16Array) {
    this.inputBuffer.push(pcm);
    this.inputBufferSamples += pcm.length;
    const maxSamples = (INPUT_BUFFER_MAX_MS / 1000) * LIVE_INPUT_RATE;
    while (this.inputBufferSamples > maxSamples && this.inputBuffer.length > 0) {
      const dropped = this.inputBuffer.shift();
      this.inputBufferSamples -= dropped ? dropped.length : 0;
      if (dropped) {
        this.jtceMark("lost", "input-buffer-overflow", dropped.length, false);
        // M7: cap overflow is SURFACED, never silent — diag event
        // with the cumulative loss, a session counter on the
        // debug/snapshot hooks, and a page callback that lands
        // in the diagnostics strip the user reports back.
        const lostMs = Math.round((dropped.length / LIVE_INPUT_RATE) * 1000);
        this.heldInputLostMsTotal += lostMs;
        this.diagEvent(
          "buffer-drop",
          `${dropped.length} samples (${lostMs}ms, ${this.heldInputLostMsTotal}ms lost this session)`,
        );
        try {
          this.opts.callbacks.onHeldInputLost?.(lostMs);
        } catch { /* surfacing only */ }
      }
    }
    this.debug();
  }

  /** Send held remote audio to the session, in order, in ~100 ms
   * pieces. Pieces that read as near-silence are dropped: they are
   * the voice-over echoing back through the peer's mic, not speech
   * (see INPUT_BUFFER_FLUSH_RMS). A no-op unless the gate is open
   * — a flush attempted while a new voice-over started re-schedules
   * itself for the next reopening instead of sending into a closed
   * gate. */
  private flushInputBuffer() {
    if (this.inputFlushTimer) {
      clearTimeout(this.inputFlushTimer);
      this.inputFlushTimer = null;
    }
    if (this.ended || !this.session || this.inputBuffer.length === 0) return;
    if (!this.inputSendAllowed()) {
      this.scheduleInputFlush();
      return;
    }
    const total = this.inputBufferSamples;
    const merged = new Int16Array(total);
    let off = 0;
    for (const chunk of this.inputBuffer) {
      merged.set(chunk, off);
      off += chunk.length;
    }
    this.inputBuffer = [];
    this.inputBufferSamples = 0;
    for (let i = 0; i < merged.length; i += INPUT_BUFFER_FLUSH_CHUNK) {
      const piece = merged.subarray(i, Math.min(i + INPUT_BUFFER_FLUSH_CHUNK, merged.length));
      let sum = 0;
      for (let n = 0; n < piece.length; n++) {
        const s = piece[n] / 32768;
        sum += s * s;
      }
      const rms = Math.sqrt(sum / piece.length);
      if (rms < INPUT_BUFFER_FLUSH_RMS) {
        this.jtceMark("suppressed", "flush-silence-floor", piece.length, false);
        continue;
      }
      this.inputFlushedFrames++;
      this.sendPcm(piece, false);
    }
    this.debug();
  }

  /** Retry a held flush shortly after the gate reopens (the drain
   * handler schedules this at the echo-tail expiry; the live send
   * site flushes directly when the gate is already open). */
  private scheduleInputFlush(ms: number = MIC_GATE_TAIL_MS) {
    if (this.inputFlushTimer || this.ended) return;
    this.inputFlushTimer = setTimeout(() => {
      this.inputFlushTimer = null;
      if (this.ended) return;
      this.flushInputBuffer();
    }, ms);
  }

  /** Read the remote-speech signal out of one capture chunk. */
  private noteRemoteAudioActivity(pcm: Int16Array) {
    if (this.testSpeechActive !== null) return; // the suite drives it
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) {
      const s = pcm[i] / 32768;
      sum += s * s;
    }
    const rms = Math.sqrt(sum / pcm.length);
    if (rms >= SPEECH_RMS_THRESHOLD) {
      const now = Date.now();
      // M5 speech onset: a quiet→speech transition (no speech
      // for a full pause gate) is the start of an utterance —
      // the honest latency-clock start, earlier than the first
      // heard interim the server sends back.
      if (now - this.lastRemoteSpeechAt >= SPEECH_ONSET_QUIET_MS) {
        try {
          this.opts.callbacks.onSpeechOnset?.(now);
        } catch { /* instrumentation only */ }
      }
      this.lastRemoteSpeechAt = now;
    }
    this.noteRemoteSpeechBurst(rms >= INTERRUPT_RMS_THRESHOLD);
  }

  /** Track a burst of loud remote speech. Dec 13: loud RMS
   * alone never cuts a spoken translation — barge-in is gated
   * on real ASR words (bargeInShouldCut): a cough, a door, or
   * the voice-over's own echo through the peer's mic all read
   * as a loud burst. The burst arms here; the cut fires from
   * here or from the heard-words arrival, whichever completes
   * the evidence. Uninterruptible turns (Translated-only /
   * Moderated) still play to completion — that cut, firing
   * ~150 ms into every resumed sentence, is what chopped the
   * translation into bursts of gibberish; overlap speech is
   * retained in the transcript and voiced next in FIFO order. */
  private noteRemoteSpeechBurst(loud: boolean) {
    if (!loud) {
      this.remoteSpeechBurstSince = 0;
      return;
    }
    if (!this.remoteSpeechBurstSince) this.remoteSpeechBurstSince = Date.now();
    this.maybeBargeIn();
  }

  /** Cut stale TTS on a genuine cut-in: stopPlayback drops
   * playing + buffered + queued audio at once, so nothing
   * stale plays later out of order. */
  private maybeBargeIn() {
    const now = Date.now();
    // Echo words: heard text matching the translation being
    // played (current turn's text, else the last played turn).
    const playingText =
      this.translatedTranscript.trim() ||
      this.playedTexts[this.playedTexts.length - 1] ||
      "";
    // QA D5: stale ASR words (older than the barge-in age bar)
    // are not evidence either way — never judge echo on them.
    const asrFresh = this.asrWordsAt > 0 && now - this.asrWordsAt <= 2500;
    const asrWordsAreEcho =
      asrFresh &&
      playingText.length > 0 &&
      this.lastHeardAsrText.trim().length > 0 &&
      echoShouldSuppress(echoSimilarity(this.lastHeardAsrText, playingText), {
        isFinal: true,
        strongWindow: true,
      });
    const cut = bargeInShouldCut({
      asrWordsAreEcho,
      uninterruptible: this.uninterruptiblePlayback,
      playing: this.playSources.size > 0,
      loudSustainedMs: this.remoteSpeechBurstSince
        ? now - this.remoteSpeechBurstSince
        : 0,
      asrWordsAgeMs: this.asrWordsAt ? now - this.asrWordsAt : null,
      asrWordsAfterPlaybackStart:
        this.asrWordsAt > 0 && this.asrWordsAt >= this.playbackStartedAt,
    });
    if (!cut) return;
    this.remoteSpeechBurstSince = 0;
    this.interruptForRemoteSpeech();
  }

  /** The peer started talking over the spoken translation — stop it
   * at once and restore the raw voice. The text is already on
   * screen, so nothing is lost. */
  private interruptForRemoteSpeech() {
    if (this.ended) return;
    this.stopPlayback("interrupt");
    this.setState("listening");
    this.opts.callbacks.onInterrupted?.();
  }

  /** True when the remote side has been quiet for a natural pause. */
  private isRemotePaused(): boolean {
    if (this.testSpeechActive === true) return false;
    if (this.testSpeechActive === false) return true;
    return Date.now() - this.lastRemoteSpeechAt >= PAUSE_GATE_MS;
  }

  /** Am I speaking right now (page's local-mic meter, or the test
   * override)? The voice-over must never start over my own voice. */
  private isLocalSpeaking(): boolean {
    if (this.testLocalSpeechActive !== null) return this.testLocalSpeechActive;
    try {
      return this.opts.isLocalSpeaking?.() ?? false;
    } catch {
      return false;
    }
  }

  /** True when BOTH sides are quiet — the only moment a queued
   * translation may start speaking (Bug 7: the old gate read only
   * the remote side, so a queued voice-over fired into my ear
   * mid-sentence whenever the peer was silent — i.e. whenever I
   * was the one talking). */
  private isPaused(): boolean {
    return this.isRemotePaused() && !this.isLocalSpeaking();
  }

  /** Test-only: drive the local-speech signal directly (mirrors
   * testSetRemoteSpeechActive). Null hands it back to the page's
   * real local-mic meter. */
  testSetLocalSpeechActive(active: boolean | null) {
    this.testLocalSpeechActive = active;
    this.debug();
  }

  /** Test-only: drive the remote-speech signal directly. The VM's
   * fake mic tone never stops, so a real pause cannot be produced
   * here; null hands the signal back to the real RMS measurement. */
  testSetRemoteSpeechActive(active: boolean | null) {
    this.testSpeechActive = active;
    if (active === true) {
      if (Date.now() - this.lastRemoteSpeechAt >= PAUSE_GATE_MS) {
        try {
          this.opts.callbacks.onSpeechOnset?.(Date.now());
        } catch { /* instrumentation only */ }
      }
      this.lastRemoteSpeechAt = Date.now();
      this.noteRemoteSpeechBurst(true);
    } else if (active === false) {
      this.lastRemoteSpeechAt = 0;
      this.remoteSpeechBurstSince = 0;
    }
  }

  /** Test-only: feed capture PCM straight into the speech-signal
   * reader. The VM's remote stream is silent (0 RTP bytes — the
   * worklet posts zero frames), so the RMS path cannot be exercised
   * through real audio here; this is the only way to prove the
   * voice-activity measurement reads real levels. */
  testFeedRemoteAudio(pcm: Int16Array) {
    this.noteRemoteAudioActivity(pcm);
  }

  /** Start the session: token -> Live connect -> capture remote stream. */
  async start(inputStream: MediaStream): Promise<void> {
    if (this.ended) return;
    this.inputStream = inputStream;
    this.setState("connecting");
    if (
      typeof window === "undefined" ||
      !window.WebSocket ||
      !(window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
    ) {
      this.fail("unsupported");
      return;
    }
    // Resolve the AudioContext FIRST, from the gesture-created one the
    // page hands in. Creating a second context here, seconds after
    // the tap, leaves it suspended on iOS — capture receives no
    // frames and scheduled playback buffers never sound, while the UI
    // still says "Translating • Live". A closed handed-in context
    // (torn down by an earlier call) falls back to a fresh one.
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) {
      this.fail("unsupported");
      return;
    }
    const shared = this.opts.audioCtx;
    if (shared && shared.state !== "closed") {
      this.audioCtx = shared;
      this.ownsAudioCtx = false;
    } else {
      this.audioCtx = new AC();
      this.ownsAudioCtx = true;
    }
    // JTCE-R1: preload tap module early (flag-on callback only).
    if (this.opts.callbacks.onRenderedSegment) preloadRenderedTap(this.audioCtx);
    if (this.opts.callbacks.onSourceLedger) preloadSourceTap(this.audioCtx);
    if (this.audioCtx.state === "suspended") {
      try {
        await this.audioCtx.resume();
      } catch {
        /* resume on next gesture; diagnostics show the lock */
      }
    }
    const tokenResult = await this.opts.fetchToken(Modality.AUDIO);
    if (this.ended) return;
    if (!tokenResult.token) {
      this.fail(
        tokenResult.error === "rate-limited"
          ? "rate-limited"
          : tokenResult.error === "no-key"
            ? "no-key"
            : "unavailable",
      );
      return;
    }
    if (this.ended) return;
    try {
      await this.connectSession(tokenResult.token, null);
    } catch (e) {
      if (this.ended) return;
      if (this.isGemini4 && classifyGemini4Error(e) === "model-unavailable") {
        this.diagEvent("live-failed", `model-unavailable: ${String(e instanceof Error ? e.message : e).slice(0, 300)}`);
        this.fail("model-unavailable");
        return;
      }
      this.fail(isRateLimitError(e) ? "rate-limited" : "unavailable");
      return;
    }
    // Test-only: expose the session so Playwright can drive the engine
    // directly. No production effect.
    if (getTestHook()) {
      (window as unknown as { __CALL_LIVE_SESSION__?: CallLiveSession }).__CALL_LIVE_SESSION__ = this;
    }
    this.startCapture();
    this.applySeededHeldState();
    this.startTimers();
  }

  /** Seed held state from a previous session for the same peer (an
   * ICE-flap restart): the buffered input is sent at once (the
   * gate is open — this session is live and listening) and the
   * queued turns re-queue and play at the next pause. Runs once,
   * after connect + capture are up — never before, or a turn
   * could play before the session can hear (see playAudio's
   * audioCtx guard). */
  private applySeededHeldState() {
    const seed = this.opts.seedHeldState;
    if (!seed) return;
    this.opts.seedHeldState = undefined;
    for (const chunk of seed.input) this.bufferInput(chunk);
    this.flushInputBuffer();
    for (const turn of seed.queue) this.enqueueSpeech(turn.audio, turn.text, turn.turnMeta);
    if (seed.queue.length > 0) this.armPauseCheck();
    this.debug();
  }

  private async connectLive(token: string, resumptionHandle: string | null): Promise<void> {
    this.armConnectTimeout();
    const config: Record<string, unknown> = this.isGemini4
      ? buildGemini4Config({
          targetLang: this.opts.translationTargetLang!,
          targetLanguageCodeOverride: this.opts.translationTargetCodeOverride,
          sourceLanguageCodes: this.opts.sourceLanguageCodes,
          targetLanguageCode: this.opts.targetLanguageCode,
          resumptionHandle,
          systemInstruction: buildGemini4SystemInstruction(this.opts.glossaryTerms),
          voiceName: this.opts.presetVoiceName,
        })
      : {
      // AUDIO is the only response modality gemini-3.8-live
      // supports (see RESPONSE_MODALITY): the model always
      // generates speech, and the translation text arrives as
      // its output transcription. In Text only the phone never
      // plays that speech (speakTranslation=false) — the text
      // IS the translation there.
      responseModalities: [this.RESPONSE_MODALITY],
      systemInstruction: this.opts.systemInstruction,
      sessionResumption: resumptionHandle ? { handle: resumptionHandle } : {},
      // Mixed speech (Dec 1, 2026): the peer's words arrive in
      // several languages at once, so the session gets the full
      // candidate list, their chosen language first — not one
      // pinned code (which under-recognises the mixed-in words)
      // and never an empty list (auto-detect mis-detects on short
      // utterances, the "debería" case).
      inputAudioTranscription:
        this.opts.sourceLanguageCodes && this.opts.sourceLanguageCodes.length > 0
          ? { languageCodes: [...this.opts.sourceLanguageCodes] }
          : {},
      // The model's spoken translation is transcribed here, in
      // the target language — this is the text every mode
      // displays, including Text only (where the audio itself
      // is never played). Present in every setup: audio is
      // always generated, so there is always audio to
      // transcribe. (The Dec 2 outage's first suspect was this
      // field sitting in a TEXT setup — audio that never
      // exists — but the server's real refusal was the TEXT
      // modality itself, code 1007.)
      outputAudioTranscription: this.opts.targetLanguageCode
        ? { languageCodes: [this.opts.targetLanguageCode] }
        : {},
      // Server VAD tuning (Dec 1, 2026 — the missed-speech fix;
      // silence shortened Dec 2, see TURN_SILENCE_MS):
      // the defaults can miss a one-word reply and can end a turn
      // on a mid-sentence breather, clipping its tail. Start HIGH
      // + a short prefix commits short speech; end LOW + a longer
      // silence waits out breathers before the turn is committed.
      realtimeInputConfig: {
        automaticActivityDetection: {
          startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
          endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
          prefixPaddingMs: 300,
          silenceDurationMs: TURN_SILENCE_MS,
        },
      },
        };
    const callbacks = {
      onopen: () => {
        // Socket open, setup still pending — the session is NOT
        // listening yet. "Listening" means the server accepted
        // the setup (setupComplete, see handleMessage): a socket
        // that opens and then dies on setup used to flip to
        // "listening" here, which reset the page's retry budget
        // on every failed cycle, so a setup that can never
        // succeed retried forever on "Starting translation…"
        // (Dec 2 outage). The stall grace and the connect
        // watchdog therefore start at setupComplete, not here.
        // A reconnect (or a held flush) may have left remote
        // audio buffered — send it now that the socket is open.
        this.flushInputBuffer();
      },
      onmessage: (msg: LiveServerMessage) => this.handleMessage(msg),
      onerror: (e: unknown) => {
        if (this.ended) return;
        if (this.isGemini4 && classifyGemini4Error(e) === "model-unavailable") {
          this.diagEvent("live-failed", `model-unavailable: ${String(e instanceof Error ? e.message : e).slice(0, 300)}`);
          this.fail("model-unavailable");
          return;
        }
        if (isRateLimitError(e)) {
          this.fail("rate-limited");
          return;
        }
        this.handleUnexpectedClose();
      },
      onclose: (e: unknown) => {
        if (this.ended) return;
        // ROUND 2 (Dec 2, call mu6tvh): record the socket's own
        // close code/reason so triage can tell a server 1011
        // (Live internal error — the session is gone, a resume
        // will 1008) from a network 1006 from a clean 1000. The
        // close code was never captured, so the outage log could
        // not say WHY sessions died — only that they did.
        const code = (e as { code?: unknown } | null)?.code;
        const reason = (e as { reason?: unknown } | null)?.reason;
        this.diagEvent(
          "live-close",
          `code=${typeof code === "number" ? code : "?"}${typeof reason === "string" && reason ? ` reason=${reason.slice(0, 300)}` : ""}`,
        );
        this.handleUnexpectedClose();
      },
    };
    const hook = getTestHook();
    let session: LiveSessionLike;
    if (hook?.connect) {
      session = await hook.connect({ model: this.model, config, callbacks });
    } else {
      const ai = new GoogleGenAI({
        apiKey: token,
        httpOptions: { apiVersion: "v1beta" },
      });
      session = (await ai.live.connect({
        model: this.model,
        config: config as never,
        callbacks: callbacks as never,
      })) as unknown as LiveSessionLike;
    }
    if (this.ended) {
      // The connect watchdog already failed this session while
      // the socket was still setting up — close the late arrival
      // so it can never flip a failed session back to
      // "listening" or send into a dead call.
      try {
        session.close();
      } catch {
        /* ignore */
      }
      return;
    }
    this.session = session;
    // Setup complete (the SDK resolves connect() only on
    // setupComplete, and handleMessage already flipped the
    // state to "listening" on it): the session is genuinely
    // live now, so held remote audio buffered during setup
    // drains into it.
    this.flushInputBuffer();
  }

  /** Connect an AUDIO session (the only modality
   * gemini-3.8-live supports — see RESPONSE_MODALITY). The
   * token is single-use, so a retry mints a new one instead
   * of reusing the spent attempt.
   *
   * A 1008 ("session not found or expired") on a connect that
   * presented a resumption handle means the server already
   * discarded that session — the handle is dead and can never
   * succeed again, so it is dropped and the same AUDIO setup
   * is retried FRESH (new token, no handle), once. A 1008 on
   * a connect that never presented a handle is a different
   * beast (the server would not create the session at all):
   * it is logged distinctly as "fresh". Two fresh 1008s in a
   * row on one instance fail visibly as "session-unavailable"
   * instead of looping the reconnect + page retries for the
   * whole call — retrying a setup the server refuses to
   * create cannot help, and the old code looped exactly this
   * way (Dec 2, room 73Y6SM: 78 resume-1008s in one call,
   * zero turns). A rate limit is not setup-specific, so it
   * rethrows for the backoff path. */
  private async connectSession(token: string, resumptionHandle: string | null): Promise<void> {
    this.connectInFlight = true;
    try {
      try {
        await this.connectLive(token, resumptionHandle);
        return;
      } catch (e) {
        if (this.ended) throw e;
        let err: unknown = e;
        // ROUND 2 (Dec 2, call mu6tvh): a session the server
        // already discarded (1011 close, then 1008 "session not
        // found or expired") can NEVER be resumed — the handle is
        // dead, and every connect that presents it fails the same
        // way. A 1008 therefore drops the handle and retries the
        // same AUDIO setup FRESH (new token — a failed setup may
        // have consumed the single-use one), once. Only if the
        // fresh connect also fails does the error propagate to
        // the reconnect loop's backoff.
        //
        // ROUND 3 (Dec 2, call 73Y6SM): the loop that produced
        // 78 resume-1008s was a TEXT-1007 / resume-1008
        // ping-pong — the fresh retry after a dropped handle
        // sent TEXT again, the server refused it with 1007,
        // and the modality fallback fired once per instance
        // while the page kept creating new instances. TEXT is
        // gone now, so a fresh retry is AUDIO; a fresh retry
        // that itself 1008s is counted (see freshSetupFailures)
        // and the second consecutive one fails visibly.
        let freshExpired = false;
        // Dec 5: a resume refused with 1008 "already connected"
        // is NOT a dead handle — the server still has the old
        // connection attached (a 1006 is a client-side
        // observation; the server may not have noticed the dead
        // socket yet). Keep the handle and rethrow: the
        // reconnect loop retries the resume after its backoff,
        // by which time the server reaps the zombie. Dropping
        // the handle here (the old behaviour — every 1008
        // looked expired) forced a fresh session and lost the
        // turn context for a transient collision (Dec 5 call:
        // 1006 -> resume 1008 "already connected" -> handle
        // dropped).
        if (isAlreadyConnectedError(err)) {
          this.diagEvent(
            "session-busy",
            `resume: ${String(err instanceof Error ? err.message : err).slice(0, 300)}`,
          );
          throw err;
        }
        if (isSessionExpiredError(err)) {
          this.diagEvent(
            "session-expired",
            `${resumptionHandle !== null ? "resume" : "fresh"}: ${String(err instanceof Error ? err.message : err).slice(0, 300)}`,
          );
          if (resumptionHandle !== null) {
            this.resumptionHandle = null;
            const fresh = await this.opts.fetchToken(Modality.AUDIO);
            if (this.ended) return;
            if (!fresh.token) throw new Error(fresh.error ?? "token_unavailable");
            try {
              await this.connectLive(fresh.token, null);
              return;
            } catch (e2) {
              if (this.ended) throw e2;
              err = e2;
              if (isSessionExpiredError(err)) {
                this.diagEvent(
                  "session-expired",
                  `fresh: ${String(err instanceof Error ? err.message : err).slice(0, 300)}`,
                );
                freshExpired = true;
              }
            }
          } else {
            freshExpired = true;
          }
        }
        if (freshExpired) {
          this.freshSetupFailures += 1;
          if (this.freshSetupFailures >= 2) {
            // The server will not create sessions right now —
            // say so visibly (failure card, manual retry) instead
            // of burning the reconnect + page retry budgets on
            // setups that cannot succeed.
            this.fail("session-unavailable");
          }
        }
        throw err;
      }
    } finally {
      this.connectInFlight = false;
    }
  }

  private handleMessage(msg: LiveServerMessage) {
    if (this.ended) return;
    // Stall watchdog: ANY server message proves the socket is
    // alive and the model side is responding.
    this.lastServerOutputAt = Date.now();
    const content = msg.serverContent;
    if (msg.setupComplete) {
      // The server accepted the setup: the session is live NOW.
      // "Listening" is set here and nowhere earlier — socket
      // open (onopen) is not a live session, and a setup that
      // dies must never count as started (Dec 2 outage: the
      // premature flip reset the page's retry budget on every
      // failed cycle). The stall grace re-arms here, and the
      // connect watchdog clears with the state change. A live
      // session also clears the fresh-setup-failure count — the
      // server is creating sessions again.
      this.freshSetupFailures = 0;
      this.sessionConnectedAt = Date.now();
      this.setState("listening");
    }
    if (msg.sessionResumptionUpdate?.newHandle) {
      this.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.usageMetadata) {
      try {
        this.opts.callbacks.onUsage?.({
          totalTokens:
            typeof msg.usageMetadata.totalTokenCount === "number"
              ? msg.usageMetadata.totalTokenCount
              : null,
          // M5: per-session cumulative — the page keys usage by
          // session so conference totals sum, never mix.
          sessionKey: String(this.turnEpoch),
        });
      } catch { /* instrumentation only */ }
    }
    // M1 (QA Dec 12): GoAway is handled AFTER the content below.
    // A frame can bundle goAway with serverContent (transcription
    // / audio / turnComplete); the old early return discarded
    // that content, leaving turnSeq/transcripts un-reset so the
    // next turn merged into the previous turn id/row.
    // Dec 12 STT fix — rolling partials FIRST: the server streams
    // interimInputTranscription ("low latency transcription
    // updated while the user is speaking", SDK type) the whole
    // time; reading only inputTranscription meant the caption
    // waited for the VAD to commit a segment. Interim is
    // display-only (never final, never counted, never voiced
    // from) and merges after the finals so far.
    if (content?.interimInputTranscription?.text) {
      const interim = content.interimInputTranscription.text;
      if (!heardTextDroppedByScriptGuard(interim, { engine: this.isGemini4 ? "gemini4" : "live" })) {
        if (/\p{L}/u.test(interim)) {
          this.asrWordsAt = Date.now();
          this.lastHeardAsrText = mergeInterimTranscript(this.heardTranscript, interim);
          this.maybeBargeIn();
        }
        this.heardInterim = interim;
        this.opts.callbacks.onHeardText(
          mergeInterimTranscript(this.heardTranscript, this.heardInterim),
          false,
          this.turnMeta(),
        );
      }
    }
    if (content?.inputTranscription?.text) {
      const text = content.inputTranscription.text;
      // Mixed speech (Dec 1, 2026): the peer's sentence can hold
      // words in several of the app's languages at once, so the
      // chunk guard accepts any supported script — a chunk with
      // letters but none in a supported script is a
      // mis-transcription, not the peer's words, and is dropped
      // rather than shown as their words. (Script cannot tell
      // Spanish from English — both Latin — so a "debería"-class
      // word can pass this guard now; the multi-language ASR pin
      // plus the rewritten instruction carry that protection.)
      // Dec 12 hero + Dec 13 QA D3: on Gemini 4 the peer may
      // speak any of the 73 catalogue languages — the core-four
      // script guard would drop heard captions in Arabic/
      // Cyrillic/CJK/etc., and a wrong-script heard final
      // vanishing leaves a translation-only row. ONE rule
      // (heardTextDroppedByScriptGuard) governs engine + page:
      // Gemini 4 heard text is never script-dropped; the guard
      // stays for the legacy dialogue session (core four only).
      if (!heardTextDroppedByScriptGuard(text, { engine: this.isGemini4 ? "gemini4" : "live" })) {
        if (/\p{L}/u.test(text)) {
          this.asrWordsAt = Date.now();
          this.lastHeardAsrText = text;
          this.maybeBargeIn();
        }
        // A final segment may repeat the interim whole (cumulative
        // final) or be just the new segment — merge, don't double.
        this.heardTranscript = appendFinalSegment(this.heardTranscript, text, this.heardInterim);
        this.heardInterim = "";
        if (content.inputTranscription.finished) this.heardTextFinal = true;
        this.opts.callbacks.onHeardText(this.heardTranscript, !!content.inputTranscription.finished, this.turnMeta());
      }
    }
    // Rolling translated partials, if the server sends them
    // (not in the SDK type today — read defensively, display
    // only, same merge rule as the heard side).
    const interimOut = (
      content as { interimOutputTranscription?: { text?: string } } | undefined
    )?.interimOutputTranscription?.text;
    if (interimOut) {
      this.translatedInterim = interimOut;
      this.opts.callbacks.onTranslatedText(
        mergeInterimTranscript(this.translatedTranscript, this.translatedInterim),
        false,
        this.turnMeta(),
      );
      this.maybeReleaseStreamedVoice();
      this.noteStreamedVoiceText();
    }
    if (content?.outputTranscription?.text) {
      const text = content.outputTranscription.text;
      this.translatedTranscript = appendFinalSegment(this.translatedTranscript, text, this.translatedInterim);
      this.translatedInterim = "";
      // Complete turns only (the bursts fix): this turn's text is
      // final when the server marks its last chunk finished. The
      // 8 s safety flush (no turnComplete yet) is gated on this —
      // a turn whose text is still streaming is held, never
      // voiced. turnComplete itself is the completion signal for
      // the turn (the model finished generating it, so its full
      // text is on screen) and releases the audio regardless of
      // the flag — the flag may lag or be absent on the final
      // chunk, and holding on it would strand a finished turn.
      if (content.outputTranscription.finished) {
        this.turnTextFinal = true;
      }
      // Text-only mode: the text still flows, but the state never
      // goes "speaking" for it — nothing is spoken, so the raw
      // voice must never duck.
      if (this.speakTranslation) this.setState("speaking");
      this.opts.callbacks.onTranslatedText(this.translatedTranscript, !!content.outputTranscription.finished, this.turnMeta());
      // H2: the earliest translated chunk is now DISPLAYED —
      // buffered streamed voice may start if the pause gate is
      // also open (display first, then speak).
      this.maybeReleaseStreamedVoice();
      this.noteStreamedVoiceText();
    }
    const parts = content?.modelTurn?.parts ?? [];
    for (const part of parts) {
      const textPart = (part as { text?: string }).text;
      if (typeof textPart === "string" && textPart) {
        // Defensive path only: AUDIO sessions send no text
        // parts (the text comes from outputTranscription
        // above). If one ever arrives in a session whose audio
        // is never played, show it rather than drop it — the
        // deltas are raw token text, so they are concatenated
        // directly (no added space — the documented Live API
        // pattern). turnComplete below closes the turn
        // (final = true).
        if (!this.speakTranslation) {
          this.translatedTranscript += textPart;
          this.opts.callbacks.onTranslatedText(this.translatedTranscript, false, this.turnMeta());
        }
        continue;
      }
      const inline = (part as { inlineData?: { data?: string; mimeType?: string } }).inlineData;
      if (inline?.data && (inline.mimeType ?? "").startsWith("audio/")) {
        // Text-only mode: the audio is never buffered — the text is
        // the translation, and nothing is spoken.
        if (!this.speakTranslation) continue;
        this.setState("speaking");
        // Dec 12 (Gemini 4 streaming) + H2 gate (QA Dec 12):
        // chunks play as they arrive ONLY after this turn's
        // voice has passed the display-first + pause gate
        // (maybeReleaseStreamedVoice). Before that they buffer
        // in pendingAudio — never voiced before their translated
        // text is on screen, never over my voice or another
        // voice-over, and never dropped: turnComplete hands a
        // still-gated turn to the legacy pause queue. Once
        // released, playback is gapless at volume 1 (loudness-
        // matched with the TTS paths) and the input gate holds
        // remote frames while it sounds (echo guard).
        if (this.opts.streamPlayback) {
          if (this.streamReleased) {
            this.playAudio(inline.data);
            continue;
          }
          if (this.pendingAudio.length === 0) this.pendingAudioSince = Date.now();
          this.pendingAudio.push(inline.data);
          this.armStreamGateCheck();
          // Stale escape hatch stays armed: a turn whose
          // turnComplete/text never arrives flushes through the
          // legacy queue path instead of holding voice forever.
          this.armFlushTimer();
          this.maybeReleaseStreamedVoice();
          this.debug();
          continue;
        }
        // Display first, then speak: hold this turn's audio until
        // its text is final and on screen (turnComplete) instead of
        // playing it the instant it arrives. The spoken turn is the
        // displayed turn — never an earlier or different version.
        if (this.pendingAudio.length === 0) this.pendingAudioSince = Date.now();
        this.pendingAudio.push(inline.data);
        this.armFlushTimer();
        this.debug();
      }
    }
    if (content?.interrupted) {
      // Uninterruptible (Translated / Moderated): the peer talking
      // over the model's turn must NOT delete the turn. Its text
      // is already on screen and its audio plays — in order,
      // behind any turn already playing — once the turn
      // completes. The old behaviour dropped the buffered + queued
      // audio here, which silenced whole turns whenever the peer
      // kept talking while the model generated (the normal case in
      // Translated mode: the peer cannot hear the generation, so
      // they never pause for it). The FIFO queue keeps turns in
      // order, so nothing plays out of order (Dec 1 missed-speech
      // fix, drop point 3 — supersedes the round-12 Bug 2 drop).
      if (!this.uninterruptiblePlayback) {
        this.stopPlayback("interrupt");
        this.setState("listening");
        this.opts.callbacks.onInterrupted?.();
      }
    }
    if (content?.turnComplete) {
      this.turnCompleteSeen = true;
      // The translated side closes on turnComplete in EVERY mode
      // (Dec 5): turnComplete IS the final signal — the model
      // finished generating, so its full text is on screen — and
      // the finished flag is not guaranteed. Before this, the
      // close ran only when the audio was never played (Text
      // only), so in the spoken modes a turn whose output
      // transcription never carried `finished` stayed open
      // forever with interim text: counted heard, never counted
      // translated, its voice-over still played, and the lag
      // rescue skipped it because it already carried translated
      // text (Dec 5 call: 5 heard / 2 translated / 4 played).
      // ONLY if the turn is not already final: a stubbed or
      // real turn can also carry an output transcription
      // marked finished, which closed the turn already —
      // closing it again would open a SECOND turn with the
      // same text and no heard line, and the caption would
      // show the empty-heard copy. The flag, when it arrives,
      // precedes turnComplete, so spoken sessions never
      // double-close either.
      // Dec 12: an interim-only turn (partials streamed, no final
      // segment) closes on its merged interim text — the words
      // were on screen; dropping them at turnComplete would
      // blank a turn the user already read.
      const translatedDisplay = mergeInterimTranscript(
        this.translatedTranscript,
        this.translatedInterim,
      );
      if (translatedDisplay.trim() && !this.turnTextFinal) {
        this.turnTextFinal = true;
        this.translatedTranscript = translatedDisplay;
        this.translatedInterim = "";
        this.opts.callbacks.onTranslatedText(this.translatedTranscript, true, this.turnMeta());
      }
      // Heard side, same rule (Dec 3): the turn's heard text
      // arrived as input transcription with no finished flag —
      // turnComplete IS the final signal, so close the heard
      // turn on the caption now. In every mode (the translated
      // close above is text-only because spoken sessions close
      // on the finished flag; the heard side has no such
      // protection — a turn whose input transcription never
      // carried `finished` left turnsHeard at 0 and the
      // per-turn latency unmeasured). Guarded by
      // heardTextFinal so a turn already closed on its flag
      // is never double-closed.
      const heardDisplay = mergeInterimTranscript(this.heardTranscript, this.heardInterim);
      if (heardDisplay.trim() && !this.heardTextFinal) {
        this.heardTextFinal = true;
        this.heardTranscript = heardDisplay;
        this.heardInterim = "";
        this.opts.callbacks.onHeardText(this.heardTranscript, true, this.turnMeta());
      }
      // turnComplete is the completion signal: the model finished
      // this turn, so its full text is on screen and its buffered
      // audio may play — a turn is voiced only once complete.
      this.flushPendingAudio(true);
      this.finishTurn();
    }
    if (msg.goAway) {
      // M1: co-bundled content above is fully processed first
      // (turn closed, transcripts reset) — only now resume.
      try { this.opts.callbacks.onGoAway?.(); } catch { /* instrumentation only */ }
      // Server will end the call soon — resume proactively instead,
      // but not mid-reply: hold it until the turn completes.
      if (this.state === "speaking" || this.playSources.size > 0 || this.queuedSpeech.length > 0) {
        this.resumptionPending = true;
        this.armResumptionDeadline();
        this.debug();
      } else {
        void this.reconnectWithResumption();
      }
    }
  }

  /** H2 gate check: release this turn's buffered streamed voice
   * the moment translated text is displayed AND the pause gate
   * (remote quiet + local quiet + no other voice-over) is open,
   * or a legacy max-wait escape fires. First-audio is stamped
   * here — at release + playback lead — so measured latency
   * includes the gate wait honestly (M5). */
  private maybeReleaseStreamedVoice() {
    if (!this.opts.streamPlayback || this.streamReleased) return;
    if (this.ended || !this.speakTranslation) return;
    if (this.pendingAudio.length === 0) return;
    let otherVoice = false;
    try {
      otherVoice = this.opts.isOtherVoiceOverPlaying?.() ?? false;
    } catch {
      otherVoice = false;
    }
    const open = streamVoiceGateOpen({
      // Display-first: interim translated text IS displayed text
      // (it may still revise, but the user is reading it) — the
      // voice may follow it; never voiced blind.
      translatedTextDisplayed:
        this.translatedTranscript.trim().length > 0 ||
        this.translatedInterim.trim().length > 0,
      remotePaused: this.isRemotePaused(),
      localSpeaking: this.isLocalSpeaking(),
      otherVoiceOverPlaying: otherVoice,
      waitedMs: this.pendingAudioSince > 0 ? Date.now() - this.pendingAudioSince : 0,
      maxWaitMs: this.maxQueueWaitMs,
      maxWaitAbsoluteMs: this.maxQueueWaitAbsoluteMs,
      maxWaitNeedsLocalQuiet: this.maxQueueWaitNeedsLocalQuiet,
    });
    if (!open) return;
    this.streamReleased = true;
    this.clearStreamGateCheck();
    const chunks = this.pendingAudio;
    this.pendingAudio = [];
    this.pendingAudioSince = 0;
    if (!this.streamedTurnPlayed) {
      this.streamedTurnPlayed = true;
      this.playedTurnCount++;
      try {
        this.opts.callbacks.onFirstAudio?.(
          this.turnMeta(),
          Date.now() + PLAYBACK_LEAD_S * 1000,
        );
      } catch { /* instrumentation */ }
    }
    // QA D1: register the played text NOW, at first audio —
    // finishTurn registration left the whole streamed
    // voice-over unregistered while it sounded.
    this.noteStreamedVoiceText(true);
    for (const data of chunks) this.playAudio(data);
    this.debug();
  }

  /** Echo registration for a streamed turn whose voice has
   * been released: the text known so far (final-so-far merged
   * with the rolling interim). Fires at release and on every
   * text growth while sounding; page-side registration dedupes
   * prefix extensions idempotently. */
  private noteStreamedVoiceText(force = false) {
    if (!this.streamReleased && !force) return;
    const text = mergeInterimTranscript(
      this.translatedTranscript,
      this.translatedInterim,
    ).trim();
    if (!text) return;
    try {
      this.opts.callbacks.onVoiceOverText?.(text);
    } catch {
      /* echo registration only — never break playback */
    }
  }

  private armStreamGateCheck() {
    if (this.streamGateTimer) return;
    this.streamGateTimer = setInterval(() => {
      if (this.ended || this.streamReleased || this.pendingAudio.length === 0) {
        this.clearStreamGateCheck();
        return;
      }
      this.maybeReleaseStreamedVoice();
    }, PAUSE_CHECK_MS);
  }

  private clearStreamGateCheck() {
    if (this.streamGateTimer) {
      clearInterval(this.streamGateTimer);
      this.streamGateTimer = null;
    }
  }

  private finishTurn() {
    // QA D5: heard-ASR evidence belongs to its turn — clear it
    // so a later loud burst is never judged on stale words.
    this.lastHeardAsrText = "";
    this.asrWordsAt = 0;
    // Streamed turn: count it played once, with its final text
    // (at first chunk the text may not have arrived yet).
    if (this.streamedTurnPlayed) this.notePlayedText(this.translatedTranscript);
    this.heardTranscript = "";
    this.translatedTranscript = "";
    this.heardInterim = "";
    this.translatedInterim = "";
    this.turnSeq++;
    this.streamedTurnPlayed = false;
    // H2: the next turn's voice must pass the gate afresh.
    this.streamReleased = false;
    this.clearStreamGateCheck();
    // The next turn starts un-finalised: its text must be marked
    // final before any of its audio is voiced.
    this.turnTextFinal = false;
    this.heardTextFinal = false;
    // Display first: if the turn's audio is still queued or playing,
    // stay "speaking" until it drains — and hold any pending
    // resumption until then too, so the reconnect cannot drop speech
    // the user has not heard yet. The drain handler finishes the turn.
    // (Bug 1: a pause-queued turn counts too — without it the
    // session dropped to "listening" the moment turnComplete arrived
    // and the Moderated take fired ~1.3 s into a 6 s voice-over.)
    if (this.pendingAudio.length > 0 || this.playSources.size > 0 || this.queuedSpeech.length > 0) return;
    this.turnCompleteSeen = false;
    this.setState("listening");
    // If the turn's speech is queued for a pause, hold the
    // resumption until it has played; the drain handler runs it.
    if (this.queuedSpeech.length === 0) this.maybeResumeAfterTurn();
  }

  /** A resumption held back while the model spoke happens once the
   * turn (including its spoken audio) is fully done. */
  private maybeResumeAfterTurn() {
    if (!this.resumptionPending) return;
    this.resumptionPending = false;
    if (this.resumptionDeadlineTimer) {
      clearTimeout(this.resumptionDeadlineTimer);
      this.resumptionDeadlineTimer = null;
    }
    void this.reconnectWithResumption();
  }

  /** Play the buffered audio for the turn whose text is now final and
   * displayed — the spoken turn is the displayed turn, in order.
   * Pause-gated: the voice never starts while the remote person is
   * mid-sentence; it waits for a natural pause, and only the latest
   * queued turn ever speaks.
   *
   * Complete turns only (the bursts fix): a turn is voiced only
   * once it is complete. turnComplete is the completion signal
   * (fromTurnComplete) — the model's turn is done, its full text
   * is on screen, so its audio plays. The safety flush (no
   * turnComplete — fromTurnComplete false) is stricter: it voices
   * only when the turn's text is marked final, because without
   * turnComplete the turn may still be streaming — a partial or
   * garbled chunk is held, never voiced. While the text is
   * incomplete the flush re-arms, up to PENDING_AUDIO_MAX_HOLD_MS
   * from the first buffered chunk; past that, a stale turn flushes
   * rather than being held forever. */
  private flushPendingAudio(fromTurnComplete = false) {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingAudio.length === 0) return;
    if (!fromTurnComplete && !this.turnTextFinal) {
      if (Date.now() - this.pendingAudioSince < PENDING_AUDIO_MAX_HOLD_MS) {
        this.armFlushTimer(4000);
        this.debug();
        return;
      }
      // Stale escape hatch: the text never finalised in 12 s —
      // speak what is buffered rather than holding it forever.
      this.diagEvent("stale-flush", `${Date.now() - this.pendingAudioSince}ms held`);
    }
    const chunks = this.pendingAudio;
    this.pendingAudio = [];
    this.pendingAudioSince = 0;
    this.queueOrPlaySpeech(chunks);
  }

  /** Speak a turn's audio now if BOTH sides are paused, else queue
   * it for the next pause. FIFO, cap QUEUED_TURNS_MAX: a newer turn
   * no longer deletes the older one — in a flowing conversation
   * that deleted voice-overs wholesale (Dec 1 missed-speech fix,
   * drop point 2). The turn's text is captured with its audio so
   * the suite can prove the queue plays in order. */
  private queueOrPlaySpeech(chunks: string[]) {
    if (chunks.length === 0) return;
    // Belt and braces: the mode can flip while audio is buffered —
    // a turn that arrives after the switch stays text-only.
    if (!this.speakTranslation) return;
    const meta = this.turnMeta();
    if (this.isPaused()) {
      this.playedTurnCount++;
      this.notePlayedText(this.translatedTranscript);
      // M5: a gated streamed turn that plays via this path
      // stamps first-audio now (+ playback lead), once.
      if (this.opts.streamPlayback && !this.streamedTurnPlayed) {
        this.streamedTurnPlayed = true;
        try {
          this.opts.callbacks.onFirstAudio?.(meta, Date.now() + PLAYBACK_LEAD_S * 1000);
        } catch { /* instrumentation */ }
      }
      for (const data of chunks) this.playAudio(data);
      return;
    }
    this.enqueueSpeech(chunks, this.translatedTranscript, meta);
    this.armPauseCheck();
  }

  /** Queue one turn's audio + its text, in order. Past the
   * session's cap the OLDEST queued turn is dropped (its text is
   * already on screen). The max-wait clock starts when the queue
   * goes from empty to non-empty. */
  private enqueueSpeech(chunks: string[], text: string, turnMeta?: EngineTurnMeta) {
    if (this.queuedSpeech.length === 0) this.queueSince = Date.now();
    this.queuedSpeech.push({ audio: chunks, text, turnMeta });
    while (this.queuedSpeech.length > this.queuedTurnsMax) {
      const dropped = this.queuedSpeech.shift();
      // Silent diagnostics: a voice-over dropped from the queue —
      // its text is already on screen, but its voice is lost.
      if (dropped) this.diagEvent("queue-drop", dropped.text);
    }
    this.syncQueuedNotification();
    if (this.opts.callbacks.onResearchObservation) {
      try {
        this.opts.callbacks.onResearchObservation({
          kind: "queue", monoMs: performance.now(),
          queueDepth: this.queuedSpeech.length,
          queueAgeMs: this.queueSince > 0
            ? Math.max(0, Date.now() - this.queueSince) : 0,
        });
      } catch { /* evidence only */ }
    }
    this.debug();
  }

  /** Record a turn's text as spoken (suite + diagnostics) and tell
   * the page, which counts played turns across session restarts.
   * Capped. */
  private notePlayedText(text: string) {
    const t = (text ?? "").trim();
    if (!t) return;
    this.playedTexts.push(t);
    while (this.playedTexts.length > 10) this.playedTexts.shift();
    try {
      this.opts.callbacks.onTurnPlayed?.(t);
    } catch {
      /* counter only — never break playback */
    }
  }

  /** Watch for a pause while translations are queued; speak them
   * the moment one arrives, in order. Group Translated calls
   * also cap the wait (maxQueueWaitMs): a turn that has waited
   * that long plays at the next check even without a pause —
   * in a 4-person call a full pause is rare, and an unplayed
   * turn reads as lag. The raw voice is muted in Translated
   * mode, so nothing the listener hears collides. */
  private armPauseCheck() {
    if (this.pauseCheckTimer) return;
    this.pauseCheckTimer = setInterval(() => {
      if (this.ended || this.queuedSpeech.length === 0) {
        this.queueSince = 0;
        if (this.pauseCheckTimer) {
          clearInterval(this.pauseCheckTimer);
          this.pauseCheckTimer = null;
        }
        return;
      }
      const waitedLong =
        this.maxQueueWaitMs !== null &&
        this.queueSince > 0 &&
        Date.now() - this.queueSince >= this.maxQueueWaitMs &&
        // Dec 3 (1:1 spoken modes): the wait cap is an escape
        // hatch for a peer who never pauses — it must not talk
        // over ME. Group keeps the old full bypass.
        (!this.maxQueueWaitNeedsLocalQuiet || !this.isLocalSpeaking());
      // Dec 4 absolute ceiling: the polite cap above still needs
      // MY side quiet in 1:1, and in a two-phones-in-one-room test
      // the local mic hears the other phone's speaker, so "my side
      // quiet" never happens and the polite cap never fires (Dec 4
      // call: voice-overs waited 53–185 s). Past the ceiling the
      // voice-over plays anyway — a late translation is worthless,
      // a brief overlap is not. In a normal call the pause gate
      // opens in ~1–2 s, so the ceiling only fires when nothing
      // is ever quiet.
      const waitedAbsolute =
        this.maxQueueWaitAbsoluteMs !== null &&
        this.queueSince > 0 &&
        Date.now() - this.queueSince >= this.maxQueueWaitAbsoluteMs;
      if (this.isPaused() || waitedLong || waitedAbsolute) this.playQueuedSpeech();
    }, PAUSE_CHECK_MS);
  }

  /** Speak the head queued turn now that a pause has arrived. The
   * rest of the queue stays queued and plays in order at later
   * pauses (the drain handler re-arms the pause check). */
  private playQueuedSpeech() {
    if (this.queuedSpeech.length === 0) return;
    // The mode flipped while this turn was queued — it stays
    // text-only; its text is already on screen.
    if (!this.speakTranslation) {
      this.clearQueuedSpeech();
      return;
    }
    const turn = this.queuedSpeech.shift()!;
    this.syncQueuedNotification();
    if (this.pauseCheckTimer) {
      clearInterval(this.pauseCheckTimer);
      this.pauseCheckTimer = null;
    }
    this.queuedPlaybackActive = true;
    // R5.6 passive: queued-speech play point (metadata only).
    if (this.opts.callbacks.onDelayObservation) {
      try {
        this.opts.callbacks.onDelayObservation({
          kind: "queued-speech-play", monoMs: performance.now(),
          queueDepth: this.queuedSpeech.length,
        });
      } catch { /* evidence only */ }
    }
    if (this.opts.callbacks.onResearchObservation) {
      try {
        this.opts.callbacks.onResearchObservation({
          kind: "queue", monoMs: performance.now(),
          queueDepth: this.queuedSpeech.length,
          queueAgeMs: this.queueSince > 0
            ? Math.max(0, Date.now() - this.queueSince) : 0,
        });
      } catch { /* evidence only */ }
    }
    this.playedTurnCount++;
    this.notePlayedText(turn.text);
    this.setState("speaking");
    // M5: first-audio for a pause-queued turn stamps at actual
    // play (+ lead) against its own turn id — the gate/queue
    // wait is part of the latency the user felt.
    if (this.opts.streamPlayback && turn.turnMeta) {
      try {
        this.opts.callbacks.onFirstAudio?.(
          turn.turnMeta,
          Date.now() + PLAYBACK_LEAD_S * 1000,
        );
      } catch { /* instrumentation */ }
    }
    for (const data of turn.audio) this.playAudio(data);
  }

  /** Notify the page when the queued state changes (empty <->
   * non-empty) — the pill reads it. */
  private syncQueuedNotification() {
    const isQueued = this.queuedSpeech.length > 0;
    if (isQueued === this.queuedNotified) return;
    this.queuedNotified = isQueued;
    try {
      this.opts.callbacks.onQueuedChange?.(isQueued);
    } catch {
      /* pill only — never break playback */
    }
  }

  /** Drop all queued translations (end / reconnect / mode flip):
   * their text is already on screen, so nothing is lost. */
  private clearQueuedSpeech() {
    this.queuedSpeech = [];
    this.syncQueuedNotification();
    if (this.pauseCheckTimer) {
      clearInterval(this.pauseCheckTimer);
      this.pauseCheckTimer = null;
    }
  }

  /** Safety: a turn whose turnComplete never arrives must not hold
   * its audio forever — flush what is buffered so the user hears the
   * translation for the text already shown. The flush itself is
   * text-final-gated (see flushPendingAudio): while the text is
   * still streaming it re-arms instead of voicing a partial turn. */
  private armFlushTimer(ms: number = PENDING_AUDIO_FLUSH_MS) {
    if (this.flushTimer || this.pendingAudio.length === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.ended) return;
      this.flushPendingAudio();
    }, ms);
  }

  /** Drop buffered audio (interrupt / end / reconnect): the turn is
   * abandoned, its speech must not play later out of order. */
  private clearPendingAudio() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.clearStreamGateCheck();
    this.pendingAudio = [];
    this.pendingAudioSince = 0;
    this.turnCompleteSeen = false;
  }

  private async reconnectWithResumption() {
    // The designed path (server cap / goAway): always allowed — it
    // is not charged against the unexpected-drop retry below, or a
    // single mid-call drop would leave the session to run out its
    // server cap with no resumption left (Dec 1 missed-speech fix,
    // drop point 6).
    if (this.ended) return;
    await this.reconnect("resumption");
  }

  private async reconnect(reason: "unexpected-close" | "resumption") {
    if (this.ended) return;
    // A connect is outstanding (Dec 2 outage): its own catch
    // handles the failure (fresh retry or rethrow) — a reconnect
    // started beside it would race the retry for the same
    // drop and could fail a session the retry just revived.
    if (this.connectInFlight) return;
    // One loop at a time (Dec 2): a socket drop fires BOTH
    // onerror and onclose, and the stall watchdog / resumption
    // timer can fire while a loop is already running — without
    // this guard two loops fetched tokens at once (the free-tier
    // 429 collision, and retries that looked 0.1 s apart in the
    // log) and the second close event failed the session outright
    // while the first loop was still retrying. A call that
    // arrives mid-loop is a duplicate of the same drop, so it
    // is ignored — the running loop either revives the session
    // or fails it, and the page retries from there.
    if (this.reconnectInFlight) return;
    this.reconnectInFlight = true;
    try {
      await this.reconnectLoop(reason);
    } finally {
      this.reconnectInFlight = false;
    }
  }

  private async reconnectLoop(reason: "unexpected-close" | "resumption") {
    if (this.ended) return;
    this.diagEvent("reconnect", reason);
    this.resumptionPending = false;
    if (this.resumptionDeadlineTimer) {
      clearTimeout(this.resumptionDeadlineTimer);
      this.resumptionDeadlineTimer = null;
    }
    // Back to "connecting" — the watchdog applies to the reconnect
    // too, so a hung reconnect fails loudly instead of leaving the
    // UI on "Translating • Live" with no sound.
    this.setState("connecting");
    this.closeSessionOnly();
    this.stopPlayback();
    this.clearQueuedSpeech();
    // Stagger (Dec 2): three peers dropping at once used to fetch
    // tokens at the same instant and 429 the free tier — the same
    // 800 ms stagger as session starts (0 / 800 / 1600 ms by peer
    // order, 0 in 1:1).
    const jitterMs = this.opts.reconnectJitterMs ?? getTestHook()?.reconnectJitterMs ?? 0;
    if (jitterMs > 0) {
      await new Promise((r) => setTimeout(r, jitterMs));
      if (this.ended) return;
    }
    // A proactive resumption is the designed path, not a failure:
    // if its token fetch or connect fails, retry the reconnect
    // itself with backoff before failing the session. In a group
    // call the three sessions' 9-minute timers fire together, so
    // the first token fetch can 429 — ending here used to spend
    // the page's retry budget on the same collision and, once
    // exhausted, leave the session to run into the server's
    // 15-minute cap and die (the call "dropped after 15 minutes").
    // An unexpected-close gets the SAME retry loop as a
    // resumption (Dec 2): the Dec 2 call dropped mid-turn with
    // "live-failed / unavailable" right after the single
    // reconnect attempt — a network blip at the wrong moment is
    // not a dead session. Between attempts the failed attempt's
    // connect watchdog is cleared — it would otherwise fire
    // mid-retry and fail the session; each connectLive re-arms it.
    const attempts = RESUMPTION_RETRY_DELAYS_MS.length + 1;
    let lastRateLimited = false;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        this.clearConnectTimeout();
        this.diagEvent("resumption-retry", `attempt ${attempt + 1}/${attempts}`);
        const hookDelay = getTestHook()?.resumptionRetryDelayMs;
        // Rate-limited failures wait longer (Dec 2): retrying a
        // 429 after 5 s just 429s again — 15 s, then 30 s.
        const baseDelay = lastRateLimited
          ? (RATE_LIMIT_RETRY_DELAYS_MS[attempt - 1] ?? 30000)
          : (RESUMPTION_RETRY_DELAYS_MS[attempt - 1] ?? 15000);
        const delayMs = hookDelay ?? baseDelay + jitterMs;
        await new Promise((r) => setTimeout(r, delayMs));
        if (this.ended) return;
      }
      const tokenResult = await this.opts.fetchToken(Modality.AUDIO);
      if (this.ended) return;
      if (!tokenResult.token) {
        // No API key in the project is permanent, not transient:
        // fail at once instead of burning retries (and minutes)
        // on a token that can never arrive.
        if (tokenResult.error === "no-key") {
          this.fail("no-key");
          return;
        }
        lastRateLimited = tokenResult.error === "rate-limited";
        if (attempt + 1 < attempts) continue;
        this.fail(
          tokenResult.error === "rate-limited"
            ? "rate-limited"
            : tokenResult.error === "no-key"
              ? "no-key"
              : "unavailable",
        );
        return;
      }
      try {
        await this.connectSession(tokenResult.token, this.resumptionHandle);
      } catch (e) {
        if (this.ended) return;
        if (this.isGemini4 && classifyGemini4Error(e) === "model-unavailable") {
          this.fail("model-unavailable");
          return;
        }
        lastRateLimited = isRateLimitError(e);
        if (attempt + 1 < attempts) continue;
        this.fail(isRateLimitError(e) ? "rate-limited" : "unavailable");
        return;
      }
      // The new session gets its own 9-minute resumption window —
      // without this a reconnected session ran out its server cap
      // with no resumption left (Dec 1 missed-speech fix, drop
      // point 6). Held input flushes on the connect's onopen.
      if (reason === "resumption") {
        this.diagEvent("resumption-ok", `attempt ${attempt + 1}/${attempts}`);
        try { this.opts.callbacks.onResumed?.(); } catch { /* instrumentation */ }
      }
      this.startTimers();
      return;
    }
  }

  private handleUnexpectedClose() {
    if (this.ended) return;
    // A connect is outstanding (Dec 2 outage): the socket's
    // onclose fires BEFORE the SDK's connect() promise rejects,
    // so this close is part of the connect's own failure — the
    // connect's catch handles it (fresh retry or rethrow).
    // Starting a reconnect here would race it.
    if (this.connectInFlight) return;
    // A reconnect already in flight covers this drop too (see
    // reconnect()) — a second close event for the same drop must
    // not fail the session while the loop is still retrying.
    if (this.reconnectInFlight) return;
    // One automatic reconnect on an unexpected drop — even before
    // the first resumption handle arrives. The old code only
    // retried when a handle existed, so a drop early in the call
    // killed translation outright with no retry (Dec 1
    // missed-speech fix, drop point 6). The reconnect itself
    // carries no handle then, which is a plain fresh session.
    if (this.reconnectAttempts < 1) {
      this.reconnectAttempts++;
      void this.reconnect("unexpected-close");
      return;
    }
    this.fail("unavailable");
  }

  private startTimers() {
    const hook = getTestHook();
    // A successful (re)connect re-arms the one automatic
    // reconnect: the allowance is per drop, not per session
    // object — a second drop hours later deserves its own
    // retry, and a FAILED reconnect never reaches here, so a
    // persistently dead network cannot loop.
    this.reconnectAttempts = 0;
    if (this.maxSessionTimer) clearTimeout(this.maxSessionTimer);
    const maxSessionMs =
      (this.opts.maxSessionMs ?? hook?.maxSessionMs ?? LIVE_MAX_SESSION_MS) +
      (this.opts.resumptionJitterMs ?? hook?.resumptionJitterMs ?? 0);
    this.maxSessionTimer = setTimeout(() => {
      if (this.ended) return;
      // Never cut a reply to reconnect: if the model is speaking,
      // hold the resumption until the turn completes — with a hard
      // deadline so a very long turn cannot run past the server cap.
      if (this.state === "speaking" || this.playSources.size > 0) {
        this.resumptionPending = true;
        this.armResumptionDeadline();
        this.debug();
        return;
      }
      void this.reconnectWithResumption();
    }, maxSessionMs);
    // Stall watchdog (Dec 2): a session that goes quiet while the
    // peer keeps talking is reconnected proactively — see
    // checkStall(). Runs for the life of the session.
    if (this.stallCheckTimer) clearInterval(this.stallCheckTimer);
    this.stallCheckTimer = setInterval(() => this.checkStall(), STALL_CHECK_MS);
  }

  /** Stall watchdog (Dec 2): the server produced nothing while
   * the peer kept speaking — the session is dead-but-not-dropped
   * (a half-open socket on a mobile network never fires a close
   * event). The Dec 2 group call sat silent for 91 s and 137 s;
   * this reconnects after 20 s of silence instead. Guards: only
   * while a session is live and not already reconnecting; only
   * after the post-connect grace; and only while the peer has
   * spoken recently — a quiet call needs no translation and must
   * never trigger a reconnect. */
  private checkStall(): void {
    if (this.ended || !this.session) return;
    if (this.state === "connecting") return;
    if (this.resumptionPending) return;
    // A reconnect already in flight covers this stall — the
    // watchdog must not start a second loop beside it.
    if (this.reconnectInFlight) return;
    const hook = getTestHook();
    const noOutputMs = hook?.stallNoOutputMs ?? STALL_NO_OUTPUT_MS;
    const graceMs = hook?.stallGraceMs ?? STALL_GRACE_MS;
    const now = Date.now();
    if (now - this.sessionConnectedAt < graceMs) return;
    const sinceOutput =
      this.lastServerOutputAt === 0 ? now - this.sessionConnectedAt : now - this.lastServerOutputAt;
    if (sinceOutput < noOutputMs) return;
    if (now - this.lastRemoteSpeechAt >= noOutputMs) return;
    this.diagEvent("stall-detected", `${Math.round(sinceOutput / 1000)}s without server output`);
    // The state flips to "connecting" and the grace re-arms on
    // the new session's open, so the watchdog cannot refire
    // while this reconnect is in flight.
    void this.reconnectWithResumption();
  }

  /** Hard deadline for a held-back resumption: reconnect regardless
   * once it fires, so a very long turn cannot outrun the server cap. */
  private armResumptionDeadline() {
    if (this.resumptionDeadlineTimer) clearTimeout(this.resumptionDeadlineTimer);
    this.resumptionDeadlineTimer = setTimeout(() => {
      this.resumptionDeadlineTimer = null;
      if (this.ended || !this.resumptionPending) return;
      this.resumptionPending = false;
      void this.reconnectWithResumption();
    }, RESUMPTION_GRACE_MS);
  }

  /** Capture the REMOTE stream (never the local mic) into 16 kHz PCM.
   * Uses the session's AudioContext — the gesture-created one handed
   * in by the page, or the one start() created. Never creates a
   * second context here: on iOS it would start suspended and the
   * capture worklet would receive no frames at all. */
  private async startCapture(): Promise<void> {
    const stream = this.inputStream;
    if (!stream) return;
    const ctx = this.audioCtx;
    if (!ctx) {
      this.fail("unsupported");
      return;
    }
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        /* resume on next gesture */
      }
    }
    const source = ctx.createMediaStreamSource(stream);
    // JTCE-R2: non-blocking side-branch tap on the source path,
    // before VAD/suppression/submission. Flag-on callback only;
    // module not ready => tapInserted=false, graph untouched.
    if (this.opts.callbacks.onSourceLedger &&
        (!this.jtceSourceSessionId || this.jtceSourceEnded)) {
      this.jtceSourceEnded = false;
      this.jtceSourceEpoch = 1;
      const sessionId = `live-${this.jtceSessionTag}-src-${++this.jtceSourceSeq}`;
      this.jtceSourceSessionId = sessionId;
      const epoch = this.jtceSourceEpoch;
      this.jtceSourceTap = attachSourceTap(ctx, source, (q) =>
        this.jtceSource({ type: "quantum", sessionId, quantum: { ...q, epoch } }));
      this.jtceSource({
        type: "session-started",
        meta: {
          sessionId, roomId: null, participantId: this.jtceParticipantId(),
          generation: this.opts.callbacks.jtceGeneration?.() ?? 0,
          kind: "engine-input",
          provider: this.isGemini4 ? "gemini4-live" : "gemini-live",
          sampleRate: ctx.sampleRate, monoMs: performance.now(),
          tapInserted: this.jtceSourceTap !== null,
        },
      });
    }
    let node: AudioWorkletNode | ScriptProcessorNode | null = null;
    try {
      const blob = new Blob([CAPTURE_WORKLET], { type: "application/javascript" });
      const url = URL.createObjectURL(blob);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // AudioWorklet.addModule can hang forever in headless Chromium
        // (and on some devices): race it against a 5s timeout so a hung
        // load falls through to the ScriptProcessor path below instead
        // of stalling the session before it ever connects.
        await Promise.race([
          ctx.audioWorklet.addModule(url),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("AudioWorklet addModule timed out")), 5000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
      const worklet = new AudioWorkletNode(ctx, "bhasha-capture");
      worklet.port.onmessage = (e: MessageEvent) => {
        // Dec 12 STT fix: do NOT drop frames while no session is
        // live (connecting / reconnecting) — sendRemoteAudio
        // buffers them and flushes in order on setupComplete.
        // The old `!this.session` return silently ate the first
        // words of every (re)connect.
        if (this.ended) return;
        const pcm = new Int16Array(e.data as ArrayBuffer);
        this.sendRemoteAudio(pcm);
      };
      node = worklet;
    } catch {
      // AudioWorklet unavailable (older Safari) — ScriptProcessor fallback.
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const resampler = new Pcm16kResampler(ctx.sampleRate);
      proc.onaudioprocess = (e) => {
        if (this.ended) return; // buffer while connecting (above)
        const pcm = resampler.push(e.inputBuffer.getChannelData(0));
        if (pcm.length) this.sendRemoteAudio(pcm);
      };
      node = proc;
    }
    if (node) {
      source.connect(node);
      // ScriptProcessor needs a destination connection to run; the
      // worklet does not, but connecting a zero-gain node is harmless
      // for both and keeps one code path.
      const silent = ctx.createGain();
      silent.gain.value = 0;
      node.connect(silent);
      silent.connect(ctx.destination);
      this.captureSource = source;
      this.captureNode = node;
    }
  }

  /**
   * ICE-flap initiator retarget (Dec 1): swap the capture input to
   * a replacement remote stream WITHOUT ending the session. The old
   * stream is dead (its track ended when the connection flapped)
   * but the session was still capturing from it — the replacement
   * stream never fed the translator because the page dropped it
   * (see onRemoteStream in app/page.tsx). Retargeting in place
   * keeps the Live connection, the queued voice-overs and the gated
   * input buffer: the restart loses nothing the session had already
   * captured — the same held state the receiver-side restart
   * carries via takeHeldState / seedHeldState, except here it never
   * leaves the session. Returns false when there is nothing to
   * retarget: the session is ended, the stream is already the
   * input, or the new stream could not be attached (the caller
   * falls back to end + restart).
   */
  retargetInput(newStream: MediaStream): boolean {
    if (this.ended) return false;
    if (newStream === this.inputStream) return false;
    if (this.captureSource) {
      try {
        this.captureSource.disconnect();
      } catch {
        /* already disconnected */
      }
      this.captureSource = null;
    }
    this.inputStream = newStream;
    if (!this.captureNode || !this.audioCtx) {
      // Capture has not started yet (still connecting) — startCapture
      // reads this.inputStream when it runs, so the new stream is
      // picked up there.
      this.retargetCount += 1;
      this.debug();
      return true;
    }
    try {
      const source = this.audioCtx.createMediaStreamSource(newStream);
      source.connect(this.captureNode);
      this.captureSource = source;
      if (this.jtceSourceSessionId) {
        // Flush BEFORE the reconnect lifecycle bumps the epoch;
        // the flush quantum is epoch-tagged, so even delivered
        // async it lands in the old epoch (MEDIUM 4).
        this.jtceSourceTap?.flushAndDetach();
        this.jtceSource({
          type: "lifecycle", sessionId: this.jtceSourceSessionId,
          kind: "reconnect", monoMs: performance.now(),
          detail: "input-retargeted-new-stream",
        });
        this.jtceSourceEpoch += 1;
        const sessionId = this.jtceSourceSessionId;
        const epoch = this.jtceSourceEpoch;
        this.jtceSourceTap = attachSourceTap(this.audioCtx, source, (q) =>
          this.jtceSource({ type: "quantum", sessionId, quantum: { ...q, epoch } }));
      }
    } catch {
      return false;
    }
    this.retargetCount += 1;
    this.debug();
    return true;
  }

  private playAudio(base64: string) {
    if (!this.audioCtx || this.ended) return;
    const ctx = this.audioCtx;
    if (ctx.state === "suspended") {
      // iOS Safari: buffers scheduled while the context is suspended
      // never play. Resume first — the Create/Join tap already
      // unlocked audio on the page, so this normally resolves at once.
      void ctx.resume().catch(() => undefined);
    }
    let pcm: Int16Array;
    try {
      pcm = base64ToPcm(base64);
    } catch {
      return;
    }
    if (!pcm.length) return;
    // R5.6/R5.7A passive: PCM reception metadata (24 kHz
    // native coords, separate from AudioContext graph
    // frames). The chunk start is captured BEFORE the counter
    // advances and shared by both observers — the research
    // observer previously read the post-increment counter
    // (off by one chunk), and never advanced it alone.
    if (this.opts.callbacks.onDelayObservation ||
        this.opts.callbacks.onResearchObservation) {
      const nativeStartSample = this.jtceNativePcmSamples;
      if (this.opts.callbacks.onDelayObservation) {
        try {
          this.opts.callbacks.onDelayObservation({
            kind: "pcm-received", monoMs: performance.now(),
            nativeStartSample,
            nativeSamples: pcm.length, nativeRate: LIVE_OUTPUT_RATE,
            queueDepth: this.playSources.size,
          });
        } catch { /* evidence only */ }
      }
      if (this.opts.callbacks.onResearchObservation) {
        try {
          this.opts.callbacks.onResearchObservation({
            kind: "pcm-received", monoMs: performance.now(),
            nativeStartSample,
            nativeSamples: pcm.length, nativeRate: LIVE_OUTPUT_RATE,
            queueDepth: this.playSources.size,
          });
        } catch { /* evidence only */ }
      }
      this.jtceNativePcmSamples += pcm.length;
    }
    this.lastPlaybackStopReason = null;
    const buffer = ctx.createBuffer(1, pcm.length, LIVE_OUTPUT_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    // Jitter buffer: schedule ahead of "now" so chunks arriving late
    // over a mobile link still queue smoothly. The cursor is resynced
    // ONLY at the start of a playback run (nothing scheduled yet):
    // a turn is scheduled as one synchronous batch loop, and
    // resyncing mid-batch folds it — every chunk past ~1 s of audio
    // was re-stacked on top of already-scheduled ones, so a 6 s
    // turn drained in ~1.2 s with up to 7 chunks playing at once
    // (Bug 6, the "fast forward"). Within a run the cursor runs
    // purely contiguously; a batch's cursor running far ahead is
    // correct — the audio IS that long, and it must play over its
    // full duration.
    const now = ctx.currentTime;
    if (
      this.playSources.size === 0 &&
      (this.playCursor < now || this.playCursor - now > PLAYBACK_MAX_AHEAD_S)
    ) {
      this.playCursor = now + PLAYBACK_LEAD_S;
    }
    const startAt = this.playCursor;
    // JTCE-R1: flag-on only, route through the rendered-range tap
    // worklet; tap unavailable => direct + unknown evidence.
    let jtceSeg: { handle: RenderedTapHandle | null; segmentId: string; startAt: number; totalSamples: number } | null = null;
    // R5.6 QA: real unique attempt identity per scheduled
    // chunk attempt (one seq per AudioBufferSourceNode),
    // allocated whenever either JTCE observer is wired.
    let jtceAttemptId: string | undefined;
    let jtceSegmentId: string | undefined;
    if (this.opts.callbacks.onRenderedSegment ||
        this.opts.callbacks.onDelayObservation ||
        this.opts.callbacks.onResearchObservation) {
      const seq = ++this.jtceSegmentSeq;
      const segmentId = `live-${this.jtceSessionTag}-seg-${seq}`;
      jtceSegmentId = segmentId;
      jtceAttemptId = `live-${this.jtceSessionTag}-attempt-${seq}`;
      const revisionId = `live-${this.jtceSessionTag}-chunk-${seq}`;
      const generation = this.opts.callbacks.jtceGeneration?.() ?? 0;
      const totalSamples = Math.round(buffer.duration * ctx.sampleRate);
      const startFrame = Math.round(startAt * ctx.sampleRate);
      const endFrame = startFrame + totalSamples;
      let ackSent = false;
      const handle = this.opts.callbacks.onRenderedSegment
        ? createRenderedTap(ctx, { segmentId, revisionId, generation },
          (ack) => {
            this.opts.callbacks.onRenderedSegment?.({ type: "quantum", ack });
            if (this.opts.callbacks.onResearchObservation) {
              try {
                this.opts.callbacks.onResearchObservation({
                  kind: "rendered-quantum", monoMs: performance.now(),
                  segmentId, startSample: ack.graphStart,
                  endSample: ack.graphEnd, sampleRate: ctx.sampleRate,
                });
              } catch { /* evidence only */ }
            }
            // R5.6: exact-attempt ack from the rendered tap,
            // once, when rendered frames reach the chunk end.
            // No tap / stopped early => no ack is claimed.
            if (!ackSent && ack.graphEnd >= endFrame &&
                (this.opts.callbacks.onDelayObservation ||
                 this.opts.callbacks.onResearchObservation)) {
              ackSent = true;
              try {
                this.opts.callbacks.onDelayObservation?.({
                  kind: "rendered-ack", monoMs: performance.now(),
                  segmentId, attemptId: jtceAttemptId,
                  graphStartFrame: ack.graphStart,
                  graphFrames: ack.graphEnd - ack.graphStart,
                  graphRate: ctx.sampleRate,
                  sourcePresent: ack.sourcePresent,
                  sourceNonZeroFrames: ack.sourceNonZeroFrames,
                });
              } catch { /* evidence only */ }
              if (this.opts.callbacks.onResearchObservation) {
                try {
                  this.opts.callbacks.onResearchObservation({
                    kind: "chunk-end-ack", monoMs: performance.now(),
                    segmentId, startSample: startFrame,
                    endSample: endFrame, sampleRate: ctx.sampleRate,
                  });
                } catch { /* evidence only */ }
              }
            }
          },
          { startFrame, endFrame: startFrame + totalSamples })
        : null;
      jtceSeg = { handle, segmentId, startAt, totalSamples };
      if (this.opts.callbacks.onResearchObservation) {
        try {
          this.opts.callbacks.onResearchObservation({
            kind: "scheduled-range", monoMs: performance.now(),
            segmentId, startSample: startFrame, endSample: endFrame,
            sampleRate: ctx.sampleRate,
          });
          // Chunk boundary evidence (scheduled chunk edge,
          // labelled as such — NOT a complete-unit boundary)
          // and chunk revision currency at scheduling time.
          this.opts.callbacks.onResearchObservation({
            kind: "boundary", monoMs: performance.now(),
            segmentId, durationMs: (totalSamples / ctx.sampleRate) * 1000,
            scope: "chunk-edge",
            provenance: "live-chunk-scheduled-boundary",
            available: true, sampleRate: ctx.sampleRate,
          });
          this.opts.callbacks.onResearchObservation({
            kind: "revision", monoMs: performance.now(),
            segmentId, stale: false, scope: "chunk",
            provenance: "live-chunk-revision-at-scheduling",
          });
        } catch { /* evidence only */ }
      }
      if (this.opts.callbacks.onRenderedSegment) {
        this.jtceTaps.set(src, jtceSeg);
        try {
          this.opts.callbacks.onRenderedSegment({
            type: "scheduled", source: "live", segmentId, revisionId,
            generation, totalSamples, sampleRate: ctx.sampleRate,
            scheduledStartFrame: startFrame,
            tapInserted: handle !== null,
          });
        } catch { /* evidence only */ }
      }
      if (handle) { src.connect(handle.node); handle.node.connect(ctx.destination); }
      else src.connect(ctx.destination);
    } else {
      src.connect(ctx.destination);
    }
    try {
      src.start(startAt);
    } catch {
      if (jtceSeg) {
        this.jtceTaps.delete(src);
        jtceSeg.handle?.detach();
        try { this.opts.callbacks.onRenderedSegment?.({ type: "cancelled", segmentId: jtceSeg.segmentId, reason: "start-failed" }); } catch { /* ignore */ }
        if (this.opts.callbacks.onResearchObservation) {
          try {
            const startFrame = Math.round(startAt * ctx.sampleRate);
            this.opts.callbacks.onResearchObservation({
              kind: "cancelled-range", monoMs: performance.now(),
              segmentId: jtceSeg.segmentId, startSample: startFrame,
              endSample: startFrame + jtceSeg.totalSamples,
              sampleRate: ctx.sampleRate,
              provenance: "start-failed",
            });
          } catch { /* evidence only */ }
        }
      }
      return;
    }
    this.playCursor = startAt + buffer.duration;
    if (this.playSources.size === 0) {
      this.playbackStartedAt = Date.now();
      try {
        this.opts.callbacks.onAudiblePlayback?.(true);
      } catch { /* signal only */ }
    }
    this.playSources.add(src);
    this.playSourceWindows.set(src, { startAt, endAt: startAt + buffer.duration });
    if (jtceSegmentId && this.opts.callbacks.onResearchObservation) {
      this.researchSegments.set(src, {
        segmentId: jtceSegmentId,
        startFrame: Math.round(startAt * ctx.sampleRate),
        endFrame: Math.round((startAt + buffer.duration) * ctx.sampleRate),
        sampleRate: ctx.sampleRate,
      });
    }
    // R5.6 passive: scheduled window + rendered-tap presence.
    if (this.opts.callbacks.onDelayObservation) {
      try {
        this.opts.callbacks.onDelayObservation({
          kind: jtceSeg?.handle ? "rendered-tap" : "scheduled",
          monoMs: performance.now(),
          graphStartFrame: Math.round(startAt * ctx.sampleRate),
          graphFrames: Math.round(buffer.duration * ctx.sampleRate),
          graphRate: ctx.sampleRate,
          segmentId: jtceSegmentId,
          attemptId: jtceAttemptId,
          queueDepth: this.playSources.size,
        });
      } catch { /* evidence only */ }
    }
    this.debug();
    src.onended = () => {
      const seg = this.jtceTaps.get(src);
      if (seg) {
        this.jtceTaps.delete(src);
        const stopFrame = this.audioCtx
          ? Math.round(this.audioCtx.currentTime * this.audioCtx.sampleRate)
          : null;
        seg.handle?.flushAndDetach();
        // Flush reply lands async; finish after it so final quanta count.
        setTimeout(() => {
          try {
            this.opts.callbacks.onRenderedSegment?.({
              type: "finished", segmentId: seg.segmentId,
              estimate: outputTimestampEstimate(ctx, seg.startAt, seg.totalSamples),
            });
          } catch { /* evidence only */ }
        }, 150);
      }
      this.playSources.delete(src);
      this.playSourceWindows.delete(src);
      this.researchSegments.delete(src);
      if (this.playSources.size === 0) {
        try {
          this.opts.callbacks.onAudiblePlayback?.(false);
        } catch { /* signal only */ }
        // Last model buffer drained: hold the input gate a short tail
        // so the speaker echo dies before frames flow again. No tail
        // after an interruption stop — the peer is speaking now.
        this.gateUntil =
          Date.now() + (this.lastPlaybackStopReason === "interrupt" ? 0 : MIC_GATE_TAIL_MS);
        // Held input: the peer talked while this turn played — flush
        // what was buffered once the echo tail dies (Dec 1
        // missed-speech fix, drop point 1).
        if (this.inputBuffer.length > 0) this.scheduleInputFlush();
        if (this.queuedSpeech.length > 0) {
          // More queued turns: stay "speaking" — the Moderated floor
          // passes only once every queued turn has been heard — and
          // play the next one at the next pause.
          this.queuedPlaybackActive = false;
          this.armPauseCheck();
        } else if (
          (this.turnCompleteSeen || this.queuedPlaybackActive) &&
          this.pendingAudio.length === 0
        ) {
          // Display-first: the turn's spoken translation has finished
          // — only now does the session go back to listening (and any
          // held resumption runs). Covers both the immediate-play path
          // (turnCompleteSeen) and the pause-gated path
          // (queuedPlaybackActive).
          this.turnCompleteSeen = false;
          this.queuedPlaybackActive = false;
          this.setState("listening");
          this.maybeResumeAfterTurn();
        }
      }
      this.debug();
    };
  }

  /** Stop every scheduled playback buffer at once. Also drops any
   * buffered audio for the current turn: an interrupted / ended /
   * reconnecting turn is abandoned, and its speech must not play
   * later out of order. (Bug 2: the queued turn is dropped here
   * too — stopPlayback is the one stop site for every path.) */
  private stopPlayback(reason: "interrupt" | null = null) {
    // R5.6 passive: stopPlayback destructively clears
    // pending/queued audio on every path; classifyStop labels
    // it interrupt/terminal-destructive-clear, never
    // temporary-recovery. Record only.
    if (this.opts.callbacks.onDelayObservation) {
      try {
        this.opts.callbacks.onDelayObservation({
          kind: "stop-playback", monoMs: performance.now(),
          stopClass: classifyStop(reason),
          queueDepth: this.playSources.size,
        });
      } catch { /* evidence only */ }
    }
    if (this.opts.callbacks.onResearchObservation) {
      try {
        this.opts.callbacks.onResearchObservation({
          kind: "stop-playback", monoMs: performance.now(),
          queueDepth: this.playSources.size,
        });
        // Cancelled ranges: scheduled-but-not-yet-rendered
        // graph frames per segment, from the known scheduled
        // window and the context clock at stop. Segments with
        // no known window record explicit unavailable, never
        // a fabricated range.
        let cancelledEmitted = 0;
        if (this.audioCtx) {
          const nowFrame = Math.round(
            this.audioCtx.currentTime * this.audioCtx.sampleRate);
          for (const seg of this.researchSegments.values()) {
            const cancelStart = Math.min(seg.endFrame,
              Math.max(seg.startFrame, nowFrame));
            if (cancelStart < seg.endFrame) {
              cancelledEmitted++;
              this.opts.callbacks.onResearchObservation({
                kind: "cancelled-range", monoMs: performance.now(),
                segmentId: seg.segmentId, startSample: cancelStart,
                endSample: seg.endFrame, sampleRate: seg.sampleRate,
                provenance: reason ?? "playback-stopped",
              });
            }
          }
        }
        if (cancelledEmitted === 0 &&
            (this.queuedSpeech.length > 0 ||
             this.pendingAudio.length > 0)) {
          this.opts.callbacks.onResearchObservation({
            kind: "evidence-unavailable", monoMs: performance.now(),
            evidence: "cancelledRange",
            provenance: "stop-cleared-queued-or-pending-without-scheduled-range",
            available: false,
          });
        }
      } catch { /* evidence only */ }
    }
    this.researchSegments.clear();
    // H2: an interrupted/stopped turn's later chunks must pass
    // the gate again — release never carries over a stop.
    this.streamReleased = false;
    this.clearPendingAudio();
    this.clearQueuedSpeech();
    this.queuedPlaybackActive = false;
    this.lastPlaybackStopReason = reason;
    for (const src of this.playSources) {
      const seg = this.jtceTaps.get(src);
      if (seg) {
        this.jtceTaps.delete(src);
        const stopFrame = this.audioCtx
          ? Math.round(this.audioCtx.currentTime * this.audioCtx.sampleRate)
          : null;
        seg.handle?.flushAndDetach();
        setTimeout(() => {
          try {
            this.opts.callbacks.onRenderedSegment?.({
              type: "cancelled", segmentId: seg.segmentId,
              reason: reason ?? "playback-stopped",
              stopFrame,
              estimate: this.audioCtx
                ? outputTimestampEstimate(this.audioCtx, seg.startAt, seg.totalSamples)
                : null,
            });
          } catch { /* evidence only */ }
        }, 150);
      }
      try {
        src.stop();
      } catch {
        /* already stopped */
      }
      try {
        src.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.playSources.clear();
    this.playSourceWindows.clear();
    try {
      this.opts.callbacks.onAudiblePlayback?.(false);
    } catch { /* signal only */ }
    // QA D5: playback stopped — stale barge-in ASR evidence
    // must not judge the next burst.
    this.lastHeardAsrText = "";
    this.asrWordsAt = 0;
    if (this.audioCtx) this.playCursor = this.audioCtx.currentTime;
    // Playback stopped — the gate is open again, so held input is
    // flushed shortly (an interrupt means the peer is speaking
    // now; a reconnect flushes on its onopen instead, when a
    // session exists again).
    if (this.inputBuffer.length > 0) this.scheduleInputFlush();
    this.debug();
  }

  private closeSessionOnly() {
    const s = this.session;
    this.session = null;
    if (s) {
      try {
        s.close();
      } catch {
        /* ignore */
      }
    }
  }

  private fail(kind: CallLiveFailureKind) {
    if (this.ended) return;
    this.diagEvent("live-failed", kind);
    // M7 failure rescue: held remote input (words spoken while
    // the voice-over played / the session was down) is handed
    // to the page BEFORE teardown discards it, so the fallback
    // engine translates those words instead of starting from
    // live audio only. Near-silence pieces are filtered exactly
    // as on a normal flush (voice-over echo, not speech).
    if (this.inputBuffer.length > 0) {
      const total = this.inputBufferSamples;
      const merged = new Int16Array(total);
      let off = 0;
      for (const chunk of this.inputBuffer) {
        merged.set(chunk, off);
        off += chunk.length;
      }
      const rescued: Int16Array[] = [];
      for (let i = 0; i < merged.length; i += INPUT_BUFFER_FLUSH_CHUNK) {
        const piece = merged.slice(
          i,
          Math.min(i + INPUT_BUFFER_FLUSH_CHUNK, merged.length),
        );
        let sum = 0;
        for (let n = 0; n < piece.length; n++) {
          const v = piece[n] / 32768;
          sum += v * v;
        }
        if (Math.sqrt(sum / piece.length) < INPUT_BUFFER_FLUSH_RMS) {
          this.jtceMark("suppressed", "rescue-silence-floor", piece.length, false);
          continue;
        }
        this.jtceMark("selected", "held-input-rescued-to-fallback", piece.length, false);
        rescued.push(piece);
      }
      if (rescued.length > 0) {
        const rescuedMs = Math.round(
          (rescued.reduce((n, c) => n + c.length, 0) / LIVE_INPUT_RATE) * 1000,
        );
        this.diagEvent("quiet-note", `held input rescued on failure (${rescuedMs}ms)`);
        try {
          this.opts.callbacks.onHeldInputRescue?.(rescued);
        } catch { /* rescue is best-effort, failure path continues */ }
      }
    }
    this.end("failed");
    this.opts.callbacks.onFailure(kind);
  }

  /** End everything: session, audio, timers. One tap ends all voice. */
  end(_reason: "user" | "failed" = "user") {
    if (this.ended) {
      this.setState("ended");
      return;
    }
    this.ended = true;
    if (this.jtceSourceSessionId) {
      // Flush BEFORE lifecycle End (MEDIUM 4): the tap's final
      // partial batch must be accounted, not rejected-after-end.
      // It is epoch-tagged, so async delivery still resolves.
      this.jtceSourceTap?.flushAndDetach();
      this.jtceSourceTap = null;
      this.jtceSource({
        type: "lifecycle", sessionId: this.jtceSourceSessionId,
        kind: "end", monoMs: performance.now(), detail: `live-end-${_reason}`,
      });
      this.jtceSourceEnded = true;
    }
    this.clearConnectTimeout();
    if (this.maxSessionTimer) {
      clearTimeout(this.maxSessionTimer);
      this.maxSessionTimer = null;
    }
    if (this.resumptionDeadlineTimer) {
      clearTimeout(this.resumptionDeadlineTimer);
      this.resumptionDeadlineTimer = null;
    }
    if (this.inputFlushTimer) {
      clearTimeout(this.inputFlushTimer);
      this.inputFlushTimer = null;
    }
    if (this.stallCheckTimer) {
      clearInterval(this.stallCheckTimer);
      this.stallCheckTimer = null;
    }
    this.inputBuffer = [];
    this.inputBufferSamples = 0;
    this.resumptionPending = false;
    this.clearStreamGateCheck();
    this.stopPlayback();
    this.clearQueuedSpeech();
    this.closeSessionOnly();
    if (this.captureNode) {
      try {
        this.captureNode.disconnect();
      } catch {
        /* ignore */
      }
      this.captureNode = null;
    }
    if (this.captureSource) {
      try {
        this.captureSource.disconnect();
      } catch {
        /* ignore */
      }
      this.captureSource = null;
    }
    // NOTE: the input stream belongs to the WebRTC call — the call
    // teardown stops its tracks. Never stop them here.
    this.inputStream = null;
    if (this.audioCtx) {
      const ctx = this.audioCtx;
      this.audioCtx = null;
      // A page-owned (gesture-created) context outlives the session —
      // the page closes it on teardown. Only close one this session
      // created itself.
      if (this.ownsAudioCtx) void ctx.close().catch(() => undefined);
    }
    this.setState("ended");
  }
}
