/**
 * v5-outcome-ledger.ts — JusTalk V5 Phase 3 (architecture §7.2 D2/D3,
 * §7.3 S1/S2/S3, §7.5, §7.7, §7.8; §4.5 dedup; §5 segment record).
 *
 * Pure module (no DOM, no fetch, no provider calls) so it is
 * unit-testable in plain node. It owns:
 *  - the turn-outcome ledger: every terminal turn outcome is
 *    classified `delivered | delivered-original-only |
 *    dropped-<reason>`; every `dropped-*` increments the
 *    consecutive-failure counter with its weight (§7.2-D2).
 *  - the weighted failure budget (full weight 1,
 *    `dropped-no-speech-detected` 1/3, dedup 0 weight but a
 *    surfaced terminal event; empty translation full weight).
 *  - the per-peer translation state
 *    (`live | degraded | failed-over | paused | failed-open |
 *    off-by-mode | unknown` + cause + failedAt) and the single
 *    §7.5 derivation table for pill + diagnostics (exact strings, priority order,
 *    no `else` fallthrough — row 13 is the only no-match row).
 *  - the bounded-await helper (S1, design value 5 s decode bound)
 *    with generation guarding for late completions.
 *  - the live-exhaustion state machine (S3: `live-exhausted` on
 *    the 3rd Live failure, slow re-probe once per 60 s).
 *  - the bounded turn queue with shed-oldest policy (§7.8:
 *    cap 3 in 1:1, 5 in group) and stage-wait metrics.
 *  - the committed-text registry (§4.5 D1–D4): dedup by segment
 *    identity + canonical text, no time expiry within a
 *    conversation; failed turns arm dedup (D3).
 *
 * Nothing here calls a provider. No simulated success is
 * recorded as evidence anywhere in this file.
 */

/** §7.2-D2: every terminal turn outcome. */
export type V5TurnOutcome =
  | "delivered"
  | "delivered-original-only"
  | `dropped-${string}`;

/** Named drop reasons (§7.2-D2, §7.3, §7.4, §7.7, §7.8). */export const V5_DROP_REASONS = [
  "dropped-no-speech-detected",
  "dropped-quiet-speech",
  "dropped-duplicate",
  "dropped-translate-failed",
  "dropped-empty-translation",
  "dropped-stt-all-legs-failed",
  "dropped-decode-timeout",
  "dropped-no-audio-blobs",
  "dropped-queue-shed",
  "dropped-stale",
  "dropped-tab-killed",
  "dropped-empty-stt",
  // Dec 9 (V5 seamless fix): speaker bleed — the other peer's
  // voice re-entering this mic at bleed-level RMS, detected in
  // the other peer's language. Filtered, never shown, 0 weight:
  // it is an input condition, not an engine failure.
  "dropped-bleed",
  // Dec 13 parity: every chunked fallback leg is cooled/dead
  // (deterministic 400s) while the Live primary is healthy.
  // The turn drops, but it is a dead-FALLBACK condition, not
  // an engine failure — it must never exhaust the budget and
  // kill the healthy Live session (16:53 log: budget killed
  // the session 4x/device, each restart re-probed the 400s).
  "dropped-fallback-dead",
] as const;
export type V5DropReason = (typeof V5_DROP_REASONS)[number];

/**
 * §7.2-D2 weights. Full-weight failures consume 1; true silence
 * (`dropped-no-speech-detected`) consumes 1/3 — three consecutive
 * truly-silent turns equal one full failure, so a silent room
 * must not kill a healthy session but a dead mic must not hide
 * forever either. Dedup consumes 0 (a genuine repeat the user
 * already heard is not a failure) but is still a surfaced
 * terminal event.
 *
 * Dec 9 (phone-test #2, P1): ENGINE failures are tracked
 * separately from input conditions. Quiet speech and true
 * silence are input conditions, not engine failures — they
 * accrue the total weight (the diagnostic number) but must
 * never fail a healthy session on their own: the Dec 9 call
 * showed the weight at 11.00/3 on the guest side, i.e. a
 * budget "exhausted" many times over by quiet turns while the
 * engine itself was still serving. Only engine-side drops
 * (all STT legs failed, decode timeout, translate failed,
 * empty translation, no audio blobs, empty STT) accrue the
 * engine weight, and only the engine budget fails the session.
 * Queue sheds and stale drops are queue/session conditions,
 * not engine failures, so they stay out of the engine budget
 * too. */
// dropped-fallback-dead is deliberately NOT an engine reason.
export const V5_ENGINE_DROP_REASONS: ReadonlySet<V5DropReason> = new Set([
  "dropped-stt-all-legs-failed",
  "dropped-decode-timeout",
  "dropped-translate-failed",
  "dropped-empty-translation",
  "dropped-no-audio-blobs",
  "dropped-empty-stt",
]);
export const V5_DROP_WEIGHTS: Record<V5DropReason, number> = {
  "dropped-no-speech-detected": 1 / 3,
  "dropped-quiet-speech": 1,
  "dropped-duplicate": 0,
  "dropped-translate-failed": 1,
  "dropped-empty-translation": 1,
  "dropped-stt-all-legs-failed": 1,
  "dropped-decode-timeout": 1,
  "dropped-no-audio-blobs": 1,
  "dropped-queue-shed": 1,
  "dropped-stale": 1,
  "dropped-tab-killed": 1,
  "dropped-empty-stt": 1,
  "dropped-bleed": 0,
  // Dec 13 parity QA D1: zero TOTAL weight too, not just zero
  // engine weight — three dead-fallback turns on a healthy Live
  // session read 3.00/3 in diag, indistinguishable from a dying
  // engine. The drop is still counted (byReason/consecutiveDrops).
  "dropped-fallback-dead": 0,
};

/** §7.2-D2: the V4 3-consecutive-failure session budget, kept as
 * the shape but made explicit and weighted. `budgetExhausted` is
 * a COUNTING signal (3.0 weight accrued) — it is not itself the
 * session-fail trigger: the engine fails the session only on
 * engine-side exhaustion (see `maybeFailOnBudget` in
 * lib/call-v4.ts). Nine consecutive true silences accrue 3.0 and
 * trip the flag while the session correctly stays live — a silent
 * room is not an engine failure. */
export const V5_FAILURE_BUDGET = 3;

/**
 * §7.2-D2: classify a turn whose heard text resolved to null —
 * silence vs quiet speech vs all-legs-failed — by AUDIO ENERGY,
 * never by blob presence. The recorder emits blobs of encoded
 * silence on a silent stream (and the MediaRecorder timeslice
 * keeps them coming), so "blobs exist" must never count as
 * "audio was present": a silence-flush turn with RMS ~0 is
 * no-speech (1/3 weight), or a silent room exhausts the
 * full-weight budget in seconds with nobody speaking (found by
 * the V5-D2 Playwright gate: 8 flush turns at RMS 0 counted as
 * full-weight `dropped-quiet-speech`). Quiet speech is real
 * energy below the silence gate (a whisper, a far mic) or a Live
 * partial with no final. Speech-level audio with no text means
 * every STT leg failed — a full-weight engine failure.
 */
export function classifyNoHeard(
  turnRms: number,
  livePartial: string,
  silenceRms: number,
  quietMinRms: number,
): V5TurnOutcome {
  if (turnRms >= silenceRms) return "dropped-stt-all-legs-failed";
  if (turnRms > quietMinRms || livePartial.trim() !== "") return "dropped-quiet-speech";
  return "dropped-no-speech-detected";
}

export interface V5LedgerEntry {
  turnId: string;
  outcome: V5TurnOutcome;
  weight: number;
  atMs: number;
  detail?: string;
}

export interface V5LedgerSnapshot {
  consecutiveWeight: number;
  /** Dec 9 (P1): weight accrued by ENGINE failures only
   * (V5_ENGINE_DROP_REASONS) — the session-fail budget. Quiet
   * speech, silence, dedup, bleed, queue sheds and stale drops
   * never accrue here, so a bad minute of quiet input cannot
   * kill a healthy engine. */
  consecutiveEngineWeight: number;
  consecutiveDrops: number;
  delivered: number;
  deliveredOriginalOnly: number;
  dropped: number;
  byReason: Record<string, number>;
  budgetExhausted: boolean;
  /** Dec 9 (P1): the engine budget (3.0 engine weight) is
   * exhausted — the only budget that fails the session. */
  engineBudgetExhausted: boolean;
  entries: V5LedgerEntry[];
}

/**
 * Outcome ledger (§7.2-D2). One exit ledger for the turn
 * pipeline: there is no code path from "turn started" to "turn
 * ended" that bypasses `record`. A delivered outcome resets the
 * consecutive counter; a dropped outcome adds its weight.
 */
export class V5OutcomeLedger {
  private entries: V5LedgerEntry[] = [];
  private consecutiveWeight = 0;
  /** Dec 9 (P1): engine-failure weight only — see
   * V5_ENGINE_DROP_REASONS. Capped at the budget like the
   * total weight, so the diag never reports 11.00/3 again. */
  private consecutiveEngineWeight = 0;
  private consecutiveDrops = 0;
  private delivered = 0;
  private deliveredOriginalOnly = 0;
  private dropped = 0;
  private byReason: Record<string, number> = {};

  record(turnId: string, outcome: V5TurnOutcome, detail?: string, atMs = Date.now()): V5LedgerEntry {
    const weight =
      outcome === "delivered" || outcome === "delivered-original-only"
        ? 0
        : (V5_DROP_WEIGHTS[outcome as V5DropReason] ?? 1);
    const entry: V5LedgerEntry = { turnId, outcome, weight, atMs, detail };
    this.entries.push(entry);
    if (outcome === "delivered") {
      this.delivered++;
      this.consecutiveWeight = 0;
      this.consecutiveEngineWeight = 0;
      this.consecutiveDrops = 0;
    } else if (outcome === "delivered-original-only") {
      this.deliveredOriginalOnly++;
      this.consecutiveWeight = 0;
      this.consecutiveEngineWeight = 0;
      this.consecutiveDrops = 0;
    } else {
      this.dropped++;
      this.consecutiveDrops++;
      // Dec 9 (P1): the total weight is CAPPED at the budget —
      // it is a diagnostic ("how far behind is the pipeline"),
      // and 11.00/3 told triage nothing the 3.00/3 did not.
      // Capping preserves every existing budget assertion
      // (9 silences still read exactly 3.0; 8 silences 2.67).
      this.consecutiveWeight = Math.min(
        V5_FAILURE_BUDGET,
        this.consecutiveWeight + weight,
      );
      if (V5_ENGINE_DROP_REASONS.has(outcome as V5DropReason)) {
        this.consecutiveEngineWeight = Math.min(
          V5_FAILURE_BUDGET,
          this.consecutiveEngineWeight + weight,
        );
      }
      this.byReason[outcome] = (this.byReason[outcome] ?? 0) + 1;
    }
    return entry;
  }

  get budgetExhausted(): boolean {
    return this.consecutiveWeight >= V5_FAILURE_BUDGET;
  }

  /** Dec 9 (P1): the session-fail budget — engine failures only. */
  get engineBudgetExhausted(): boolean {
    return this.consecutiveEngineWeight >= V5_FAILURE_BUDGET;
  }

  snapshot(): V5LedgerSnapshot {
    return {
      consecutiveWeight: this.consecutiveWeight,
      consecutiveEngineWeight: this.consecutiveEngineWeight,
      consecutiveDrops: this.consecutiveDrops,
      delivered: this.delivered,
      deliveredOriginalOnly: this.deliveredOriginalOnly,
      dropped: this.dropped,
      byReason: { ...this.byReason },
      budgetExhausted: this.budgetExhausted,
      engineBudgetExhausted: this.engineBudgetExhausted,
      entries: [...this.entries],
    };
  }
}

// -- Segment / turn record (§5.1 subset, §5.2 lifecycle) --------

export type V5TurnLifecycle =
  | "listening"
  | "transcribing"
  | "translating"
  | "speaking"
  | "done"
  | "failed"
  | "failed-open"
  | "duplicate-suppressed"
  | "no-speech";

/** A turn record is created at segmentation (§7.2-D2: "turns
 * exist before heard text does"), so the watchdog watches turn
 * records, not heard-finals. */
export interface V5TurnRecord {
  turnId: string;
  segmentId: string;
  sequenceNumber: number;
  createdAt: number;
  audioStartMs: number;
  audioEndMs: number | null;
  audioRms: number;
  hadAudio: boolean;
  lifecycle: V5TurnLifecycle;
  outcome: V5TurnOutcome | null;
  outcomeAtMs: number | null;
  outcomeDetail: string | null;
  /** Per-stage waits (ms): stt / translate / tts. The stage-wait
   * metric (§7.8) proves STT of turn N+1 proceeds while turn N's
   * voice-over plays when stt wait stays ~0 during playback. */
  stageWaits: { sttMs: number | null; translateMs: number | null; ttsMs: number | null };
  /** Queue wait: created → processing started. */
  queueWaitMs: number | null;
  diagnostics: Array<{ atMs: number; code: string; detail: string }>;
}

export function createV5TurnRecord(opts: {
  turnId: string;
  sequenceNumber: number;
  audioRms: number;
  hadAudio: boolean;
  createdAt?: number;
}): V5TurnRecord {
  const now = opts.createdAt ?? Date.now();
  return {
    turnId: opts.turnId,
    segmentId: opts.turnId,
    sequenceNumber: opts.sequenceNumber,
    createdAt: now,
    audioStartMs: now,
    audioEndMs: null,
    audioRms: opts.audioRms,
    hadAudio: opts.hadAudio,
    lifecycle: "listening",
    outcome: null,
    outcomeAtMs: null,
    outcomeDetail: null,
    stageWaits: { sttMs: null, translateMs: null, ttsMs: null },
    queueWaitMs: null,
    diagnostics: [],
  };
}

export function terminalLifecycleForOutcome(outcome: V5TurnOutcome): V5TurnLifecycle {
  if (outcome === "delivered") return "done";
  if (outcome === "delivered-original-only") return "failed-open";
  if (outcome === "dropped-duplicate") return "duplicate-suppressed";
  if (outcome === "dropped-no-speech-detected") return "no-speech";
  return "failed";
}

// -- Per-peer translation state (§7.2-D3) ------------------------

export type V5TranslationState =
  | "live"
  | "degraded"
  | "failed-over"
  // Dec 12 hero re-QA: Gemini 4 failed for a NON-CORE pair and
  // NO backup engine was started (it covers hi/te/gu/en only) —
  // translation is paused while Gemini 4 retries. Distinct from
  // `failed-over`, which means a fallback IS serving; conflating
  // the two made the pill claim "Translation via fallback" above
  // the paused engine label when nothing was serving.
  | "paused"
  | "failed-open"
  | "off-by-mode"
  | "unknown";

export interface V5PeerTranslationState {
  state: V5TranslationState;
  cause: string | null;
  failedAt: number | null;
  engine: string | null;
}

export function newPeerTranslationState(): V5PeerTranslationState {
  return { state: "unknown", cause: null, failedAt: null, engine: null };
}

// -- §7.5 derivation table (the single derivation function) -----
//
// Priority is top-to-bottom; the first matching row wins. Every
// row names the flag(s) that produce it. There is no `else`.
// If no row matches, row 13 renders the mode name and logs
// `translation: unknown — no flag set (bug)`.

export type V5SttLegLabel =
  | "Transcribe Live"
  | "OpenRouter"
  | "Transcribe Live (chunked)"
  | "Groq Whisper";

export interface V5DerivationInput {
  mode: "call" | "text" | "translated" | "moderated";
  modeName: string;
  /** True when no remote peer is connected yet (waiting room). */
  noPeerConnected: boolean;
  peers: Array<{
    state: V5TranslationState;
    cause: string | null;
    engine: string | null;
    /** The leg that died (row 5), if known. */
    deadLeg: string | null;
    servingLeg: V5SttLegLabel | null;
    reProbeInSec: number | null;
  }>;
  /** Aggregate live state (speaking/listening/connecting/ended). */
  liveState: "speaking" | "listening" | "connecting" | "ended";
  /** Seconds the current turn has been translating (>1 s rows). */
  translatingSecs: number;
  translatingTurnId: string | null;
  speakingTurnId: string | null;
  queueDepth: number;
  /** Seconds since the session started (row 10 vs 11 split). */
  sessionAgeSec: number;
  /** True while a translation session is actually starting —
   * a session object exists, or a live remote stream exists
   * for one to start from (the Dec 5 fix, ported verbatim from
   * the old `translationStarting`: liveState "connecting" AND
   * a session or a stream). Rows 10/11 ("starting") MUST NOT
   * fire without it: a call with no session and no stream names
   * the mode (row 13), never "Starting translation…" (1aa) and
   * never "Translation paused — tap Retry" (1ae). The page-age
   * clock alone cannot tell "starting" from "never started". */
  sessionStarting: boolean;
  /** Media dropped for all peers (signalling/media down). */
  mediaDown: boolean;
}

export interface V5DerivedDisplay {
  row: number;
  pill: string;
  pillTone: "ok" | "warn" | "bad" | "idle";
  diagnostics: string;
}

export function deriveTranslationDisplay(input: V5DerivationInput): V5DerivedDisplay {
  const any = (s: V5TranslationState) => input.peers.some((p) => p.state === s);
  const none = (s: V5TranslationState) => !input.peers.some((p) => p.state === s);
  const first = (s: V5TranslationState) => input.peers.find((p) => p.state === s);
  const livePeer = first("live") ?? first("degraded");
  const leg = (p: { servingLeg: V5SttLegLabel | null } | undefined) =>
    p?.servingLeg ?? "Transcribe Live";
  // H1 (QA Dec 12): the pill/diagnostics name the engine ACTUALLY
  // serving this peer (QUALITY-BAR Translation-28) — never a
  // hardcoded "V4" while Gemini 4 (or Live/Groq/Web Speech)
  // serves. Only the V4 engine carries an STT-leg suffix; the
  // others are named plainly. Unknown/null keeps the V4 wording
  // (the speculative pipeline is the historical default).
  const engineName = (
    p: { engine: string | null; servingLeg: V5SttLegLabel | null } | undefined,
  ): string => {
    switch (p?.engine) {
      case "gemini4":
        return "Gemini 4 Live Translate";
      case "live":
        return "Gemini Live";
      case "groq":
        return "Groq";
      case "webspeech":
        return "Web Speech";
      default:
        return `V4 · ${leg(p)}`;
    }
  };
  const failedName = (p: { engine: string | null } | undefined): string => {
    switch (p?.engine) {
      case "gemini4":
        return "Gemini 4 Live Translate";
      case "live":
        return "Gemini Live";
      case "groq":
        return "Groq";
      case "webspeech":
        return "Web Speech";
      default:
        return "V4";
    }
  };

  // Row 1 — mode is `call` (Original voice).
  if (input.mode === "call") {
    return {
      row: 1,
      pill: "Original voice",
      pillTone: "idle",
      diagnostics: "Translation off by mode — Original voice selected",
    };
  }
  // Row 2 — no remote peer connected yet (waiting room).
  if (input.noPeerConnected) {
    return {
      row: 2,
      pill: "Waiting for someone to join…",
      pillTone: "idle",
      diagnostics: "Translation idle — no peer connected",
    };
  }
  // Row 3 — any peer failed-open and no peer live.
  if (any("failed-open") && none("live")) {
    const p = first("failed-open")!;
    return {
      row: 3,
      pill: "Original audio only — translation unavailable",
      pillTone: "bad",
      diagnostics: `Translation failed-open — all engines failed (${p.cause ?? "unknown"}) • re-probe in ${p.reProbeInSec ?? 60}s`,
    };
  }
  // Row 4a — any peer paused (non-core pair, Gemini 4 down, no
  // backup started) and none live. Beats row 4: a peer with NO
  // translation at all outranks one being served by a fallback,
  // and the pill must never claim a fallback for the paused
  // peer. Same row number as 4 so the §7.5 numbering (and every
  // reference to rows 5–13) stays stable.
  if (any("paused") && none("live")) {
    const p = first("paused")!;
    return {
      row: 4,
      pill: "Translation paused — retrying",
      pillTone: "warn",
      diagnostics: `Translation paused — retrying ${failedName(p)} • ${failedName(p)} failed (${p.cause ?? "unknown"}) • no backup engine for this language pair`,
    };
  }
  // Row 4 — any peer failed-over and none live.
  if (any("failed-over") && none("live")) {
    const p = first("failed-over")!;
    return {
      row: 4,
      pill: "Translation via fallback",
      pillTone: "warn",
      diagnostics: `Translation via fallback • ${failedName(p)} failed (${p.cause ?? "unknown"})`,
    };
  }
  // Row 5 — any peer degraded (a leg dead, serving leg working).
  if (any("degraded")) {
    const p = first("degraded")!;
    return {
      row: 5,
      pill: `Listening via ${engineName(p)}`,
      pillTone: "warn",
      diagnostics: `Translation degraded — ${p.deadLeg ?? p.cause ?? "leg"} dead (${p.cause ?? "unknown"}) • serving: ${engineName(p)}`,
    };
  }
  // Row 6 — any peer live and a turn is being translated > 1 s.
  if (any("live") && input.translatingSecs > 1) {
    const p = livePeer!;
    return {
      row: 6,
      pill: `Translating (${input.translatingSecs}s)`,
      pillTone: "ok",
      diagnostics: `Translation live via ${engineName(p)} • turn ${input.translatingTurnId ?? "?"} translating ${input.translatingSecs}s`,
    };
  }
  // Row 7 — any peer live and a voice-over is playing.
  if (any("live") && input.liveState === "speaking") {
    const p = livePeer!;
    return {
      row: 7,
      pill: "Speaking",
      pillTone: "ok",
      diagnostics: `Translation live via ${engineName(p)} • speaking turn ${input.speakingTurnId ?? "?"}`,
    };
  }
  // Row 8 — any peer live, queue depth > 0.
  if (any("live") && input.queueDepth > 0) {
    const p = livePeer!;
    return {
      row: 8,
      pill: "Translation queued…",
      pillTone: "warn",
      diagnostics: `Translation live via ${engineName(p)} • queue depth ${input.queueDepth}`,
    };
  }
  // Row 9 — any peer live, otherwise.
  if (any("live")) {
    const p = livePeer!;
    return {
      row: 9,
      pill: `Listening via ${engineName(p)}`,
      pillTone: "ok",
      diagnostics: `Translation live via ${engineName(p)}`,
    };
  }
  // Row 10 — session starting (no peer flag yet, < 10 s since start).
  // Gated on sessionStarting: with no session and no stream the
  // call is NOT starting — it falls through to row 13 (mode name).
  if (input.sessionStarting && input.sessionAgeSec < 10) {
    return {
      row: 10,
      pill: "Starting translation…",
      pillTone: "warn",
      diagnostics: "Translation starting — session connecting",
    };
  }
  // Row 11 — session starting, ≥ 10 s with no peer flag.
  if (input.sessionStarting && input.sessionAgeSec >= 10) {
    return {
      row: 11,
      pill: "Translation paused — tap Retry",
      pillTone: "bad",
      diagnostics: "Translation stalled at start — no session flag in 10s (bug if repeated)",
    };
  }
  // Row 12 — media dropped for all peers.
  if (input.mediaDown) {
    return {
      row: 12,
      pill: "Connection lost — tap to rejoin",
      pillTone: "bad",
      diagnostics: "Translation paused — connection lost",
    };
  }
  // Row 13 — no row matched (must not happen).
  return {
    row: 13,
    pill: input.modeName,
    pillTone: "idle",
    diagnostics: "Translation unknown — no flag set (bug)",
  };
}

// -- Bounded await (S1) ------------------------------------------

export const V5_DECODE_TIMEOUT_MS = 5000;

/**
 * Bound every decode/transcode await (design value 5 s) with a
 * timeout + fall-through. The timed-out promise keeps running in
 * the background but its late completion is discarded: the
 * caller must check `isCurrent(generation)` before using any
 * result that arrives after the timeout.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`v5 timeout after ${timeoutMs}ms: ${label}`);
      (err as Error & { code?: string }).code = "V5_TIMEOUT";
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

// -- Live exhaustion (S3) ----------------------------------------

export const V5_LIVE_MAX_FAILURES = 3;
export const V5_LIVE_REPROBE_INTERVAL_MS = 60_000;

export type V5LiveHealth = "up" | "degraded" | "exhausted";

export interface V5LiveExhaustion {
  failures: number;
  health: V5LiveHealth;
  /** Next re-probe due at (ms epoch), or null when not exhausted. */
  reProbeAtMs: number | null;
  reProbesAttempted: number;
  reProbesSucceeded: number;
}

export function newLiveExhaustion(): V5LiveExhaustion {
  return { failures: 0, health: "up", reProbeAtMs: null, reProbesAttempted: 0, reProbesSucceeded: 0 };
}

/**
 * Record one Live failure. On the 3rd failure the engine enters
 * `live-exhausted`: Live is not retried immediately, the chunked
 * legs serve, and a slow re-probe is scheduled once per 60 s
 * (single attempt, no budget reset on failure — re-probe success
 * is the only way back to `up`).
 */
export function recordLiveFailure(
  prev: V5LiveExhaustion,
  nowMs = Date.now(),
): V5LiveExhaustion {
  const failures = prev.failures + 1;
  if (failures >= V5_LIVE_MAX_FAILURES) {
    return {
      failures,
      health: "exhausted",
      reProbeAtMs: nowMs + V5_LIVE_REPROBE_INTERVAL_MS,
      reProbesAttempted: prev.reProbesAttempted,
      reProbesSucceeded: prev.reProbesSucceeded,
    };
  }
  return { ...prev, failures, health: "degraded" };
}

export function recordLiveReprobeAttempt(prev: V5LiveExhaustion, nowMs = Date.now()): V5LiveExhaustion {
  return {
    ...prev,
    reProbesAttempted: prev.reProbesAttempted + 1,
    reProbeAtMs: nowMs + V5_LIVE_REPROBE_INTERVAL_MS,
  };
}

export function recordLiveReprobeSuccess(prev: V5LiveExhaustion): V5LiveExhaustion {
  return { failures: 0, health: "up", reProbeAtMs: null, reProbesAttempted: prev.reProbesAttempted, reProbesSucceeded: prev.reProbesSucceeded + 1 };
}

// -- Watchdog thresholds (§7.7) ---------------------------------

export const V5_WATCHDOG = {
  /** Turn with no terminal event. Dec 12 STT fix: 6000 -> 3500
   * so the head-turn rescue fires BEFORE the 6 s chunked-leg
   * timeout terminates the turn (at 6000 = timeout, the pump
   * counted the turn failed before the rescue could deliver —
   * v5-phonetest3 caught it). A healthy turn terminates in
   * ~1-3 s; 3.5 s is already a stall. */
  turnNoTerminalMs: 3500,
  /** Live socket with no final while audio present. */
  liveStallMs: 8000,
  /** Leg with no response. */
  legTimeoutMs: 4000,
  /** Engine timeout. */
  engineTimeoutMs: 10000,
  /** Decode/transcode step with no completion (S1). */
  decodeTimeoutMs: 5000,
  /** Queue caps (§7.8): 3 in 1:1, 5 in group. */
  queueCapOneToOne: 3,
  queueCapGroup: 5,
} as const;

// -- Bounded turn queue (§7.8) -----------------------------------

export interface V5QueuedTurn<T> {
  turnId: string;
  createdAt: number;
  payload: T;
}

export interface V5QueueSnapshot {
  depth: number;
  shed: number;
  oldestTurnAgeMs: number | null;
}

/**
 * Bounded turn queue per peer. Exceeding the cap sheds the
 * oldest *unstarted* turn as `dropped-queue-shed` (counted,
 * diagnosed, feed marker — never silently vanished). The turn
 * being spoken / translated is never shed: only queued (not yet
 * started) turns are sheddable, and the caller removes the head
 * before starting it.
 */
export class V5TurnQueue<T> {
  private items: Array<V5QueuedTurn<T>> = [];
  private shedCount = 0;
  private shedTurnIds: string[] = [];

  constructor(private cap: number) {}

  setCap(cap: number): void {
    this.cap = cap;
  }

  get depth(): number {
    return this.items.length;
  }

  get shed(): number {
    return this.shedCount;
  }

  get shedIds(): string[] {
    return [...this.shedTurnIds];
  }

  /**
   * Enqueue a turn. Returns the shed turn (if any) so the caller
   * can ledger it as `dropped-queue-shed`.
   */
  enqueue(turn: V5QueuedTurn<T>): V5QueuedTurn<T> | null {
    this.items.push(turn);
    if (this.items.length > this.cap) {
      const shed = this.items.shift()!;
      this.shedCount++;
      this.shedTurnIds.push(shed.turnId);
      return shed;
    }
    return null;
  }

  /** Take the head for processing (it is no longer sheddable). */
  dequeue(): V5QueuedTurn<T> | undefined {
    return this.items.shift();
  }

  /** Dec 9 (P1): is this turn still queued (not yet started)? */
  has(turnId: string): boolean {
    return this.items.some((t) => t.turnId === turnId);
  }

  /** Dec 9 (P1): remove a queued turn WITHOUT processing it —
   * the bounded-wait rescue takes a stalled turn out of the
   * queue and runs its STT immediately, so the pump must never
   * process it again later. Returns the removed entry, if any. */
  remove(turnId: string): V5QueuedTurn<T> | null {
    const idx = this.items.findIndex((t) => t.turnId === turnId);
    if (idx < 0) return null;
    return this.items.splice(idx, 1)[0];
  }

  /** Dec 9 (P1): the queued turns, oldest first — the
   * bounded-wait check scans them for a turn that has waited
   * past the stall threshold while the head is still busy. */
  queued(): Array<V5QueuedTurn<T>> {
    return [...this.items];
  }

  peek(): V5QueuedTurn<T> | undefined {
    return this.items[0];
  }

  snapshot(nowMs = Date.now()): V5QueueSnapshot {
    const oldest = this.items[0];
    return {
      depth: this.items.length,
      shed: this.shedCount,
      oldestTurnAgeMs: oldest ? nowMs - oldest.createdAt : null,
    };
  }
}

// -- Committed-text registry (§4.5 D1–D4) ------------------------

export interface V5RegistryEntry {
  segmentId: string;
  canonicalText: string;
  status: "committed" | "failed" | "interrupted";
  committedAt: number;
  audioStartMs: number | null;
  audioEndMs: number | null;
}

/**
 * Dedup by segment identity + committed-text registry, with no
 * time expiry within a conversation (D1). A newly committing
 * segment whose canonical text matches an already-committed
 * segment is a *system re-delivery* (same segment ID, or same
 * canonical text + same speaker + overlapping audio timestamps)
 * — suppressed as a duplicate — or a *genuine speaker repeat*
 * (different segment ID, non-overlapping audio timestamps,
 * separated by other speech) — delivered normally (D2). Failed
 * turns arm dedup (D3): a retry of the same segment can still
 * succeed, and a late original is recognised by segment ID and
 * suppressed.
 */
export class V5CommittedRegistry {
  private byId = new Map<string, V5RegistryEntry>();
  private byText = new Map<string, V5RegistryEntry[]>();

  record(entry: V5RegistryEntry): void {
    this.byId.set(entry.segmentId, entry);
    const list = this.byText.get(entry.canonicalText) ?? [];
    list.push(entry);
    this.byText.set(entry.canonicalText, list);
  }

  /**
   * Classify a candidate segment before commit. Returns
   * "duplicate" (suppress), "genuine-repeat" (deliver), or
   * "new" (deliver). `otherSpeechSince` is true when another
   * segment committed between this text's last commit and now.
   */
  classify(opts: {
    segmentId: string;
    canonicalText: string;
    audioStartMs: number | null;
    audioEndMs: number | null;
    otherSpeechSince: boolean;
  }): "duplicate" | "genuine-repeat" | "new" {
    // D1: same segment ID is a duplicate by definition.
    if (this.byId.has(opts.segmentId)) return "duplicate";
    const prior = this.byText.get(opts.canonicalText);
    if (!prior || prior.length === 0) return "new";
    // D2(a): same canonical text + overlapping audio timestamps
    // is a system re-delivery.
    for (const p of prior) {
      if (
        opts.audioStartMs !== null &&
        p.audioStartMs !== null &&
        opts.audioEndMs !== null &&
        p.audioEndMs !== null &&
        opts.audioStartMs < p.audioEndMs &&
        p.audioStartMs < opts.audioEndMs
      ) {
        return "duplicate";
      }
    }
    // D3: a failed-then-retried segment shares its segment ID —
    // already handled by the byId check above. A failed entry
    // with the same text but a *new* segment ID is a retry, not
    // a duplicate: it may still succeed.
    const failedOnly = prior.every((p) => p.status !== "committed");
    if (failedOnly) return "new";
    // D2(b): same text, different segment, non-overlapping audio,
    // separated by other speech — the speaker really said it twice.
    if (opts.otherSpeechSince) return "genuine-repeat";
    // Dec 11 hold round: dedup expires. The registry had NO time
    // expiry, so saying "yes please" again minutes later (no
    // other committed speech in between on this direction) was
    // dropped as a duplicate forever — a missed turn. A system
    // re-delivery arrives within seconds; after the same 10s
    // window the V4 path uses, it is a genuine repeat.
    const nowMs = opts.audioEndMs ?? Date.now();
    const latestPrior = Math.max(...prior.map((e) => e.committedAt));
    if (nowMs - latestPrior > 10_000) return "genuine-repeat";
    return "duplicate";
  }
}
