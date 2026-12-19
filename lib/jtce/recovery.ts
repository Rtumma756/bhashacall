/**
 * JTCE-R5 — controlled recovery comparison (Astra spec,
 * founder-approved 2026-12-19). Pure engine: no DOM, no
 * PeerJS, no provider calls, no inference, no raw audio.
 *
 * One executor per listener. Policies (P0–P5) return
 * DECISIONS only; the executor validates every decision
 * before applying it (no stale/superseded resume, no
 * cross-participant transfer, no playback acceleration, no
 * silent discard of critical/unknown content, no
 * meaning-changing reorder, cancelled ≠ completed).
 *
 * Hard gate: recovery is ACTIVE only with Preview deployment
 * + ?jtce=1 + test-harness session + explicit policy
 * selection. Production ignores overrides. Flag-off: the
 * facade never constructs an executor, so behaviour is
 * byte-identical and zero sync/recovery messages are sent.
 * This engine never drives live call audio by itself; the
 * page wiring is panel/snapshot only (see index.ts), and
 * "active Preview" means the executor runs inside a
 * test-harness session on Preview.
 *
 * Honest scope: deterministic simulation / cached replay /
 * shadow comparison on synthetic fixtures. Nothing here
 * proves recovered meaning, superiority over any provider,
 * or a live-call improvement. Physical-phone paired
 * benchmark (R6) + founder realtime verdict are still owed.
 *
 * Fix round 1 (independent QA NO SHIP, D1–D8 + lows):
 * stale playing/paused segments stop immediately under
 * P1–P5 (resume + render checks; P0 stale render counted
 * honestly, never heard); absent position evidence is
 * uncertain, never verified; executor validation covers
 * policy/action pairing, identity/state, offset/rewind
 * consistency, gain, correction evidence (incl. replay-
 * forced); facade honours one-policy registry rejection;
 * gate policy enum + forged-gate revalidation; P4 takes
 * only the replaced segment's queue position and no-op
 * supersessions are rejected/preserved; buffer caps
 * include the playing segment and overload exposes
 * unresolved; P1 duckUntil is maxed. P1 ducks acks too —
 * spec-silent, left as-is and noted in the increment doc.
 *
 * Fix round 2 (re-QA NO SHIP on R1–R3 only): facade
 * first-accepted-policy-selection wins (see index.ts);
 * P5 is logging-only in behaviour too — excluded from
 * backlog duplicate suppression and prioritization, so
 * P5 = P0 + stale sweep + decision logging only (gap
 * timing is baseline queue behaviour shared with P0,
 * never a P5-specific backlog action); validateDecision
 * re-checks phrase-replay eligibility (reliable boundary
 * + explicit/derived alignment + replayable + resume
 * exactly at phrase start) and rejects continue /
 * fallback-continue on terminal or stale segments.
 */

export type RecoveryPolicyId = "P0" | "P1" | "P2" | "P3" | "P4" | "P5";
export type RecoveryMode =
  | "deterministic-sim" | "cached-replay" | "shadow" | "active-preview";

export type SegmentTag =
  | "critical" | "negation" | "number" | "date" | "condition" | "unknown";

const CRITICAL_TAGS: ReadonlySet<string> = new Set([
  "critical", "negation", "number", "date", "condition", "unknown",
]);

export interface RecoverySegmentInput {
  id: string;
  speakerId: string;
  revisionId: string;
  /** When the segment becomes available to this listener. */
  arriveMs: number;
  durationMs: number;
  gapBeforeMs?: number;
  bytes?: number;
  tags?: SegmentTag[];
  /** P3 eligibility evidence. Absent = ineligible; alignment
   * is never inferred from provider chunk boundaries. */
  boundaryReliable?: boolean;
  alignment?: "explicit" | "derived" | "none";
  replayable?: boolean;
  /** Offset (ms into segment) of the current phrase start. */
  phraseStartOffsetMs?: number;
  /** P2: verified contiguous playback position available. */
  positionVerified?: boolean;
  /** This segment has been superseded by the named segment. */
  supersededById?: string;
  /** Confirmed duplicate of an already-delivered segment. */
  duplicateOfConfirmedId?: string;
  correction?: {
    replacesId: string;
    kind: "explicit" | "deterministic" | "suspected";
    verified: boolean;
    /** Ground truth for fixture scoring only; the policy
     * never sees this. A verified-looking correction can
     * still be wrong — that is the P4-harms case. */
    isTrue?: boolean;
  };
  /** May be reordered ahead under backlog without changing
   * meaning (independent of neighbours). */
  independent?: boolean;
}

export interface RecoveryInterruptionInput {
  id: string;
  speakerId: string;
  startMs: number;
  durationMs: number;
  kind: "ack" | "interruption" | "simultaneous";
}

export interface RecoveryScenarioInput {
  id: string;
  listenerId: string;
  segments: RecoverySegmentInput[];
  interruptions: RecoveryInterruptionInput[];
  /** Call End / participant drop: everything unfinished is
   * cancelled (never completed), unresolved exposed. */
  endAtMs?: number;
  dropAtMs?: number;
  horizonMs?: number;
}

export const R5 = {
  // P1 duck
  duckGain: 0.25, duckAttackMs: 25, duckReleaseMs: 100, quietResumeMs: 250,
  // P2 pause-offset
  pauseThresholdMs: 500, ackContinueMs: 350,
  // P3 phrase
  maxRewindMs: 800,
  // Backlog bands (ms of pending audio per listener)
  backlogNormalMs: 800, backlogGapRemoveMs: 1500,
  backlogPrioritizeMs: 3000, backlogOverloadMs: 5000,
  // Test buffer caps per listener
  bufferCapMs: 15_000, bufferByteCeiling: 2_000_000,
  // Bounded logs (soak): ring caps + counters, never growth
  decisionLogCap: 5000, outcomeCap: 5000,
  stepMs: 5,
} as const;

/** P0 production baseline, frozen + fingerprinted. Any change
 * to these values changes the fingerprint and breaks the
 * pinned suite check — P0 must not drift during R5. */
export const P0_BASELINE = Object.freeze({
  policy: "P0", onInterruption: "continue-overlap",
  onCorrection: "queue-in-order", onStale: "play-as-queued",
  gain: 1, playbackRate: 1, reorder: "none", discard: "none",
});

export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
export const P0_FINGERPRINT = fnv1a(JSON.stringify(P0_BASELINE));

export function scenarioFingerprint(s: RecoveryScenarioInput): string {
  return fnv1a(JSON.stringify(s));
}

export function isCriticalSegment(seg: RecoverySegmentInput): boolean {
  return (seg.tags ?? []).some((t) => CRITICAL_TAGS.has(t));
}

/* ---------------- gate ---------------- */

export interface RecoveryGateInput {
  deployment: "preview" | "production" | "local" | "unknown";
  jtceFlag: boolean;
  testHarnessSession: boolean;
  explicitPolicy: RecoveryPolicyId | null;
}
export interface RecoveryGateResult {
  active: boolean;
  loggingOnly: boolean;
  policy: RecoveryPolicyId | null;
  reason: string;
  /** Echo of the inputs this result was computed from, so a
   * consumer (runRecovery active-preview) can recompute and
   * revalidate instead of trusting a forged gate object. */
  deployment?: string;
  jtceFlag?: boolean;
  testHarnessSession?: boolean;
  explicitPolicy?: RecoveryPolicyId | null;
}

export const RECOVERY_POLICIES: readonly RecoveryPolicyId[] =
  ["P0", "P1", "P2", "P3", "P4", "P5"];
export function isRecoveryPolicy(x: unknown): x is RecoveryPolicyId {
  return typeof x === "string" &&
    (RECOVERY_POLICIES as readonly string[]).includes(x);
}

/** Active ONLY: Preview + ?jtce=1 + harness + explicit policy.
 * Production ignores overrides entirely. P5 is logging-only
 * even when the gate passes. An explicit policy outside the
 * P0–P5 enum ('PX', 'p2', '') is an invalid selection, never
 * an active policy; flags must be exactly true. */
export function recoveryGate(g: RecoveryGateInput): RecoveryGateResult {
  const echo = { deployment: g.deployment, jtceFlag: g.jtceFlag,
    testHarnessSession: g.testHarnessSession,
    explicitPolicy: g.explicitPolicy };
  if (g.deployment === "production")
    return { active: false, loggingOnly: false, policy: null,
      reason: "production-ignores-overrides", ...echo };
  if (g.deployment !== "preview")
    return { active: false, loggingOnly: false, policy: null,
      reason: "not-preview", ...echo };
  if (g.jtceFlag !== true)
    return { active: false, loggingOnly: false, policy: null,
      reason: "jtce-flag-off", ...echo };
  if (g.testHarnessSession !== true)
    return { active: false, loggingOnly: false, policy: null,
      reason: "no-test-harness-session", ...echo };
  if (g.explicitPolicy === null || g.explicitPolicy === undefined)
    return { active: false, loggingOnly: false, policy: null,
      reason: "no-explicit-policy-selection", ...echo };
  if (!isRecoveryPolicy(g.explicitPolicy))
    return { active: false, loggingOnly: false, policy: null,
      reason: "invalid-policy-selection", ...echo };
  if (g.explicitPolicy === "P5")
    return { active: false, loggingOnly: true, policy: "P5",
      reason: "p5-defer-logging-only", ...echo };
  return { active: true, loggingOnly: false, policy: g.explicitPolicy,
    reason: "preview-harness-explicit-policy", ...echo };
}

/** Revalidate a gate object by recomputing it from its echoed
 * inputs. A forged {active:true} without consistent inputs
 * fails; the object is never trusted as-is. */
export function revalidateRecoveryGate(
  g: RecoveryGateResult | null | undefined,
): RecoveryGateResult | null {
  if (!g || typeof g !== "object") return null;
  if (g.deployment === undefined || g.jtceFlag === undefined ||
      g.testHarnessSession === undefined ||
      g.explicitPolicy === undefined) return null;
  const fresh = recoveryGate({
    deployment: g.deployment as RecoveryGateInput["deployment"],
    jtceFlag: g.jtceFlag, testHarnessSession: g.testHarnessSession,
    explicitPolicy: g.explicitPolicy,
  });
  if (fresh.active !== g.active || fresh.loggingOnly !== g.loggingOnly ||
      fresh.policy !== g.policy || fresh.reason !== g.reason)
    return null;
  return fresh;
}

/** Parse explicit selection from a query string. Anything
 * malformed/absent = no selection (never a default policy). */
export function parseRecoverySelection(
  search: string | null | undefined,
): { policy: RecoveryPolicyId | null; harness: boolean } {
  if (!search) return { policy: null, harness: false };
  try {
    const q = new URLSearchParams(search);
    const p = q.get("jtce-recovery");
    const policy = (["P0","P1","P2","P3","P4","P5"] as const)
      .find((x) => x === p) ?? null;
    return { policy, harness: q.get("jtce-harness") === "1" };
  } catch {
    return { policy: null, harness: false };
  }
}

/* ---------------- decisions ---------------- */

export type RecoveryAction =
  | "continue" | "duck" | "pause-offset" | "phrase-replay"
  | "supersede-pending" | "prioritize-correction"
  | "fallback-continue" | "defer-log";

export interface RecoveryDecision {
  policy: RecoveryPolicyId;
  action: RecoveryAction;
  listenerId: string;
  segmentId: string | null;
  atMs: number;
  reason: string;
  gain?: number;
  playbackRate?: number;
  resumeOffsetMs?: number;
  rewindMs?: number;
  replacesId?: string;
}

/** Online view of an interruption: what is knowable at
 * decision time. Duration/end are FUTURE information and are
 * deliberately absent (Astra R5.5 correction A) — a policy
 * must never decide using how long the interruption will
 * last. The executor (environment) observes the end when it
 * happens and only then schedules resume/duck-release. */
export interface OnlineInterruption {
  id: string;
  speakerId: string;
  startMs: number;
  kind: "ack" | "interruption" | "simultaneous";
}
export const onlineInterruption = (
  i: RecoveryInterruptionInput,
): OnlineInterruption => ({
  id: i.id, speakerId: i.speakerId, startMs: i.startMs, kind: i.kind,
});

export interface DecisionContext {
  listenerId: string;
  segment: RecoverySegmentInput;
  offsetMs: number;
  interruption: OnlineInterruption;
  /** ms the interruption has persisted so far (observed,
   * never future knowledge). */
  persistedMs: number;
  segmentSuperseded: boolean;
}

/**
 * Pure policy decision at the moment the executor asks
 * (interruption onset, and again when it has persisted to
 * the P2/P3 threshold). Policies see only observed state.
 */
export function decideRecovery(
  policy: RecoveryPolicyId, ctx: DecisionContext,
): RecoveryDecision {
  const base = { policy, listenerId: ctx.listenerId,
    segmentId: ctx.segment.id, atMs: ctx.interruption.startMs + ctx.persistedMs };
  switch (policy) {
    case "P0":
      return { ...base, action: "continue", gain: 1, playbackRate: 1,
        reason: "p0-production-baseline-continue" };
    case "P5":
      return { ...base, action: "defer-log", reason: "p5-defer-interface-only" };
    case "P1":
      return { ...base, action: "duck", gain: R5.duckGain, playbackRate: 1,
        reason: `duck-100-to-25 attack${R5.duckAttackMs} release${R5.duckReleaseMs} quiet${R5.quietResumeMs}` };
    case "P4":
      // P4's domain is corrections, not overlap: continue.
      return { ...base, action: "continue", gain: 1, playbackRate: 1,
        reason: "p4-correction-priority-only-overlap-continues" };
    case "P2":
    case "P3": {
      if (ctx.persistedMs < R5.pauseThresholdMs)
        return { ...base, action: "continue", gain: 1, playbackRate: 1,
          reason: ctx.interruption.kind === "ack"
            ? "ack-continue" : "below-500-threshold-continue" };
      // Strict evidence: only positionVerified === true is
      // verified. Absent/unknown is uncertain, never treated
      // as verified (same strictness as P3 alignment).
      if (ctx.segment.positionVerified !== true)
        return { ...base, action: "fallback-continue", gain: 1,
          playbackRate: 1, reason: "uncertain-position-fallback-uncertainty" };
      if (policy === "P3") {
        const seg = ctx.segment;
        const eligible = seg.boundaryReliable === true &&
          (seg.alignment === "explicit" || seg.alignment === "derived") &&
          seg.replayable === true && !ctx.segmentSuperseded &&
          typeof seg.phraseStartOffsetMs === "number" &&
          Number.isFinite(seg.phraseStartOffsetMs) &&
          seg.phraseStartOffsetMs >= 0;
        if (!eligible)
          return { ...base, action: "pause-offset", playbackRate: 1,
            resumeOffsetMs: ctx.offsetMs,
            reason: "p3-ineligible-no-reliable-boundary-alignment-fallback-p2" };
        const rewind = ctx.offsetMs - (seg.phraseStartOffsetMs as number);
        if (rewind < 0 || rewind > R5.maxRewindMs)
          return { ...base, action: "pause-offset", playbackRate: 1,
            resumeOffsetMs: ctx.offsetMs,
            reason: `p3-rewind-${Math.round(rewind)}-over-800-fallback-p2` };
        return { ...base, action: "phrase-replay", playbackRate: 1,
          resumeOffsetMs: seg.phraseStartOffsetMs, rewindMs: rewind,
          reason: "p3-phrase-boundary-replay" };
      }
      return { ...base, action: "pause-offset", playbackRate: 1,
        resumeOffsetMs: ctx.offsetMs,
        reason: "p2-pause-verified-contiguous-boundary" };
    }
    default:
      throw new Error(`jtce recovery: unknown policy ${String(policy)}`);
  }
}

/** Correction-arrival decision (P4 restricted; others queue). */
export function decideCorrection(
  policy: RecoveryPolicyId, listenerId: string,
  correction: RecoverySegmentInput, atMs: number,
): RecoveryDecision {
  const base = { policy, listenerId, segmentId: correction.id, atMs,
    replacesId: correction.correction?.replacesId };
  if (!isRecoveryPolicy(policy))
    throw new Error(`jtce recovery: unknown policy ${String(policy)}`);
  if (policy === "P5")
    return { ...base, action: "defer-log", reason: "p5-defer-interface-only" };
  if (policy !== "P4")
    return { ...base, action: "continue", playbackRate: 1,
      reason: "correction-queued-in-order" };
  const c = correction.correction;
  // Restricted: explicit/deterministic + verified only.
  // Suspected/unverified never supersedes; history preserved.
  if (!c || (c.kind !== "explicit" && c.kind !== "deterministic") ||
      c.verified !== true)
    return { ...base, action: "continue", playbackRate: 1,
      reason: "p4-suspected-or-unverified-preserve-history-queue" };
  return { ...base, action: "supersede-pending", playbackRate: 1,
    reason: "p4-verified-explicit-correction-supersedes-pending" };
}

/** Policy → actions that policy may emit. Anything else is a
 * forged/mismatched decision (pause by P0, duck by P4,
 * defer by P2, prioritize by anyone — backlog prioritization
 * is executor-internal, never a policy decision). */
const POLICY_ACTIONS: Record<RecoveryPolicyId, readonly RecoveryAction[]> = {
  P0: ["continue"],
  P1: ["continue", "duck"],
  P2: ["continue", "pause-offset", "fallback-continue"],
  P3: ["continue", "pause-offset", "phrase-replay", "fallback-continue"],
  P4: ["continue", "supersede-pending"],
  P5: ["defer-log"],
};

/** Runtime states that are terminal for decision purposes.
 * A decision naming one of these is rejected even if the
 * caller forgot to set segmentTerminal (defense in depth). */
const TERMINAL_SEGMENT_STATES: ReadonlySet<string> = new Set([
  "completed", "partial", "cancelled", "superseded",
  "suppressed-duplicate", "undelivered-overflow",
  "rejected-duplicate", "unknown", "terminal",
]);

export interface ValidateDecisionState {
  listenerId: string;
  /** The segment the decision acts on. For supersede-pending
   * this is the TARGET segment; the correction segment is
   * passed separately as correctionSegment. */
  segment: RecoverySegmentInput | null;
  segmentSuperseded: boolean;
  segmentTerminal: boolean;
  /** Runtime state when known: pending/playing/paused/terminal. */
  segmentState?: string;
  segmentArrived?: boolean;
  /** Current playback offset when known: pause must resume
   * exactly here; phrase-replay rewind must be consistent. */
  offsetMs?: number;
  correctionSegment?: RecoverySegmentInput | null;
  correctionArrived?: boolean;
  /** The policy this run is executing; a decision from any
   * other policy (e.g. cached-replay forcing) is rejected. */
  runPolicy?: RecoveryPolicyId;
}

/** Executor-side validation. Returns rejection reason or null.
 * Validates policy/action pairing, segment identity + state,
 * offset/rewind consistency + finiteness + range, gain range,
 * correction kind/verified/target state, phrase-replay
 * eligibility evidence (fix round 2 R3: reliable boundary +
 * explicit/derived alignment + replayable + resume exactly
 * at the phrase start — the policy's own eligibility check
 * is never trusted), and continue / fallback-continue
 * terminal/stale state. Unsupported supersession executed
 * must be 0, including replay-forced decisions. */
export function validateDecision(
  d: RecoveryDecision,
  state: ValidateDecisionState,
): string | null {
  if (!d || typeof d !== "object") return "malformed-decision";
  if (!isRecoveryPolicy(d.policy)) return "unknown-policy";
  if (state.runPolicy !== undefined && d.policy !== state.runPolicy)
    return "decision-policy-mismatch";
  if (!POLICY_ACTIONS[d.policy].includes(d.action))
    return `action-not-allowed-for-${d.policy.toLowerCase()}`;
  if (d.listenerId !== state.listenerId) return "cross-participant-transfer";
  if (!Number.isFinite(d.atMs) || d.atMs < 0) return "decision-time-invalid";
  if (d.playbackRate !== undefined && d.playbackRate !== 1)
    return "playback-acceleration-forbidden";
  if (d.gain !== undefined) {
    if (!Number.isFinite(d.gain) || d.gain < 0 || d.gain > 1)
      return "gain-out-of-range";
    if (d.action === "duck" && d.gain !== R5.duckGain)
      return "duck-gain-must-be-25pct";
    if ((d.action === "continue" || d.action === "fallback-continue") &&
        d.gain !== 1)
      return "continue-gain-must-be-100pct";
    if (d.action !== "duck" && d.action !== "continue" &&
        d.action !== "fallback-continue")
      return "gain-not-allowed-for-action";
  }
  if (d.action === "duck" && d.gain !== R5.duckGain)
    return "duck-gain-must-be-25pct";

  if (d.action === "supersede-pending") {
    // Only P4 reaches here (pairing above).
    const corr = state.correctionSegment ?? null;
    const target = state.segment;
    if (!corr || !corr.correction)
      return "supersede-missing-correction-evidence";
    if (d.segmentId !== corr.id) return "segment-identity-mismatch";
    if (!target) return "supersede-target-missing";
    if (corr.id === target.id) return "supersede-self-replacement";
    if (d.replacesId !== target.id ||
        corr.correction.replacesId !== target.id)
      return "supersede-target-mismatch";
    if (corr.correction.kind !== "explicit" &&
        corr.correction.kind !== "deterministic")
      return "supersede-suspected-or-unknown-kind";
    if (corr.correction.verified !== true)
      return "supersede-unverified-correction";
    if (state.correctionArrived === false)
      return "supersede-correction-not-arrived";
    if (state.segmentTerminal) return "supersede-terminal-target";
    if (state.segmentSuperseded) return "supersede-already-superseded-target";
    if (state.segmentArrived === false)
      return "supersede-target-not-arrived";
    if (state.segmentState !== undefined &&
        state.segmentState !== "pending")
      return "supersede-target-not-pending";
    return null;
  }

  // Every other action acts on state.segment itself.
  if (!state.segment) return "no-segment";
  if (d.segmentId !== state.segment.id) return "segment-identity-mismatch";
  if (d.replacesId !== undefined && d.action !== "continue" &&
      d.action !== "defer-log")
    return "replaces-id-not-allowed-for-action";

  // Fix round 2 R3 (defense in depth; unreachable through the
  // executor's own paths, which stop stale segments before
  // asking and never ask about terminal ones): continue and
  // fallback-continue on a terminal or stale/superseded
  // segment are rejected, never silently accepted. This
  // covers every policy — P0's stale queue rendering is
  // executor baseline behaviour, not a validated recovery
  // decision, and rejecting the decision does not alter it.
  const segmentTerminal = state.segmentTerminal ||
    (state.segmentState !== undefined &&
     TERMINAL_SEGMENT_STATES.has(state.segmentState));
  if (d.action === "continue" || d.action === "fallback-continue") {
    if (state.segmentSuperseded)
      return `${d.action}-stale-or-superseded`;
    if (segmentTerminal) return `${d.action}-terminal-segment`;
    if (state.segmentArrived === false)
      return `${d.action}-segment-not-arrived`;
    if (d.action === "fallback-continue" &&
        state.segmentState !== undefined &&
        state.segmentState !== "playing")
      return "fallback-continue-segment-not-playing";
    if (d.action === "continue" && state.segmentState !== undefined &&
        state.segmentState !== "playing" &&
        state.segmentState !== "pending" &&
        state.segmentState !== "paused")
      return "continue-segment-not-live";
    if (d.resumeOffsetMs !== undefined || d.rewindMs !== undefined)
      return `${d.action}-must-not-resume-or-rewind`;
  }
  if (d.action === "duck") {
    if (state.segmentSuperseded) return "duck-stale-or-superseded";
    if (segmentTerminal) return "duck-terminal-segment";
    if (state.segmentState !== undefined &&
        state.segmentState !== "playing")
      return "duck-segment-not-playing";
  }
  if (d.action === "pause-offset" || d.action === "phrase-replay") {
    if (state.segmentSuperseded) return "resume-stale-or-superseded";
    if (segmentTerminal) return "resume-terminal-segment";
    if (state.segmentState !== undefined &&
        state.segmentState !== "playing")
      return "resume-segment-not-playing";
    // Strict position evidence, absent = uncertain (D2).
    if (state.segment.positionVerified !== true)
      return "resume-uncertain-position";
    const dur = state.segment.durationMs;
    if (d.resumeOffsetMs === undefined ||
        !Number.isFinite(d.resumeOffsetMs) ||
        d.resumeOffsetMs < 0 || d.resumeOffsetMs >= dur)
      return "resume-offset-out-of-range";
    if (d.action === "pause-offset") {
      if (d.rewindMs !== undefined && d.rewindMs !== 0)
        return "pause-offset-must-not-rewind";
      if (state.offsetMs !== undefined &&
          Math.abs(d.resumeOffsetMs - state.offsetMs) > 0.001)
        return "pause-offset-not-at-current-position";
    } else {
      if (d.rewindMs === undefined || !Number.isFinite(d.rewindMs) ||
          d.rewindMs < 0)
        return "rewind-invalid";
      if (d.rewindMs > R5.maxRewindMs) return "rewind-over-800";
      // Fix round 2 R3: phrase eligibility is re-checked
      // here, never trusted from the policy. Absent evidence
      // is ineligible (strict, like positionVerified): no
      // reliable boundary, alignment absent/"none", or not
      // replayable all reject; alignment is never inferred
      // from provider chunk boundaries.
      const seg = state.segment;
      if (seg.boundaryReliable !== true)
        return "phrase-replay-boundary-unreliable";
      if (seg.alignment !== "explicit" && seg.alignment !== "derived")
        return "phrase-replay-no-alignment";
      if (seg.replayable !== true)
        return "phrase-replay-not-replayable";
      if (typeof seg.phraseStartOffsetMs !== "number" ||
          !Number.isFinite(seg.phraseStartOffsetMs) ||
          seg.phraseStartOffsetMs < 0 ||
          seg.phraseStartOffsetMs >= dur)
        return "phrase-replay-no-phrase-start";
      // Resume must be exactly the phrase start — a resume
      // anywhere else is not a phrase replay.
      if (Math.abs(d.resumeOffsetMs - seg.phraseStartOffsetMs) > 0.001)
        return "phrase-replay-resume-not-phrase-start";
      // Implied current offset must be inside the segment:
      // resume-at-end / skip-ahead shapes are rejected.
      const impliedOffset = d.resumeOffsetMs + d.rewindMs;
      if (impliedOffset > dur) return "rewind-offset-inconsistent";
      if (state.offsetMs !== undefined &&
          Math.abs(impliedOffset - state.offsetMs) > 0.001)
        return "rewind-offset-inconsistent";
    }
  }
  return null;
}

/* ---------------- backlog ---------------- */

export type BacklogBand =
  | "normal" | "remove-gaps" | "prioritize-recovery"
  | "corrections-critical" | "overload";

export function backlogBand(backlogMs: number): BacklogBand {
  if (backlogMs <= R5.backlogNormalMs) return "normal";
  if (backlogMs <= R5.backlogGapRemoveMs) return "remove-gaps";
  if (backlogMs <= R5.backlogPrioritizeMs) return "prioritize-recovery";
  if (backlogMs <= R5.backlogOverloadMs) return "corrections-critical";
  return "overload";
}

/* ---------------- executor / simulation ---------------- */

export type SegmentOutcomeState =
  | "completed" | "partial" | "cancelled" | "superseded"
  | "suppressed-duplicate" | "undelivered-overflow" | "unknown"
  | "rejected-duplicate";

export interface SegmentOutcome {
  id: string;
  state: SegmentOutcomeState;
  critical: boolean;
  /** Clean rendered coverage: full-gain, non-overlapped,
   * unique, non-stale. NOT heard/understood by a human. */
  cleanRenderedMs: number;
  /** Historical alias of cleanRenderedMs (pre-R5.5 name). */
  heardMs: number;
  renderedMs: number;
  duckedMs: number;       // tracked, NOT counted heard
  overlappedMs: number;   // rendered under overlap, not heard
  repeatedMs: number;     // re-rendered range already heard (P3)
  rewindMs: number;       // full P3 rewind rendered (delay cost)
  staleRenderedMs: number; // rendered after supersession, not heard
  durationMs: number;
  fullyHeard: boolean;
}

export interface RecoveryRunResult {
  scenarioId: string;
  policy: RecoveryPolicyId;
  mode: RecoveryMode;
  inputFingerprint: string;
  outcomes: SegmentOutcome[];
  decisions: RecoveryDecision[];
  metrics: {
    criticalTotal: number;
    criticalFullyHeard: number;
    segmentsTotal: number;
    completed: number; partial: number; cancelled: number;
    superseded: number; suppressedDuplicates: number;
    overflowUndelivered: number; unknown: number;
    /** Clean rendered coverage (renamed from heardMs, R5.5A);
     * heardMs kept as labelled historical alias. */
    cleanRenderedMs: number;
    criticalCleanRenderedMs: number;
    criticalDurationMs: number;
    heardMs: number; duckedMs: number; overlappedMs: number;
    repeatedMs: number; rewindMs: number; pausedMs: number;
    /** Planned intervention cost: pause + full rewind as
     * decided. NOT realized mouth-to-ear delay. */
    plannedDelayMs: number;
    /** Historical alias of plannedDelayMs. */
    addedDelayMs: number;
    stalePlayed: number;        // segments with any stale render
    staleRenderedMs: number;    // total stale-rendered ms
    duplicateIdsRejected: number;
    wrongCorrectionSupersededOriginal: number; // P4 harm
    contradictionsPreserved: number;
    criticalSuperseded: number; // replaced, not lost-silently
    unresolvedExposed: number;  // overload / end / overflow
    uncertaintyFlags: number;
    p3Ineligible: number; p3FallbackP2: number;
    decisionsRejected: number;
    deferLogged: number; deferExecuted: number;
    maxBacklogMs: number; overloadEvents: number;
    gapsRemovedMs: number;
    completionMs: number | null;
    executedActions: number;
  };
  shadowOf?: RecoveryRunResult["metrics"];
}

interface Runtime {
  seg: RecoverySegmentInput;
  offsetMs: number;
  heard: Array<[number, number]>;
  renderedMs: number; duckedMs: number; overlappedMs: number;
  repeatedMs: number; rewindMs: number; staleRenderedMs: number;
  state: SegmentOutcomeState | "pending" | "playing" | "paused";
  gapConsumed: boolean;
  superseded: boolean;
  arrived: boolean;
  staleCounted: boolean;
  overloadExposed: boolean;
}

/** Overlap of [from,to) with already-heard ranges: the part
 * of a P3 rewind that is genuine repetition. The overlapped
 * (never-heard) part is first hearing, not repetition. */
function heardOverlapMs(
  heard: Array<[number, number]>, from: number, to: number,
): number {
  let total = 0;
  for (const [s, e] of heard) {
    const lo = Math.max(s, from), hi = Math.min(e, to);
    if (hi > lo) total += hi - lo;
  }
  return total;
}

function heardUniqueMs(heard: Array<[number, number]>): number {
  const sorted = [...heard].sort((a, b) => a[0] - b[0]);
  let total = 0, curEnd = -Infinity;
  for (const [s, e] of sorted) {
    const from = Math.max(s, curEnd);
    if (e > from) total += e - from;
    curEnd = Math.max(curEnd, e);
  }
  return total;
}

export interface RunOptions {
  mode?: RecoveryMode;
  gate?: RecoveryGateResult;
  /** cached-replay: decisions to force, in order. */
  replayDecisions?: RecoveryDecision[];
}

/**
 * Deterministic step simulation (5 ms). Identical input for
 * every policy; only the policy changes. Input is never
 * mutated (deep-cloned runtimes).
 */
export function runRecovery(
  scenario: RecoveryScenarioInput,
  policy: RecoveryPolicyId,
  opts: RunOptions = {},
): RecoveryRunResult {
  const mode = opts.mode ?? "deterministic-sim";
  if (!isRecoveryPolicy(policy))
    throw new Error(`jtce recovery: unknown policy ${String(policy)}`);
  if (!["deterministic-sim", "cached-replay", "shadow",
        "active-preview"].includes(mode))
    throw new Error(`jtce recovery: unknown mode ${String(mode)}`);
  if (mode === "active-preview") {
    // Never trust the gate object: recompute it from its
    // echoed inputs. A forged {active:true} is refused.
    const g = revalidateRecoveryGate(opts.gate);
    if (!g || !g.active || g.policy !== policy)
      throw new Error(
        `jtce recovery: active-preview refused (${opts.gate?.reason ?? "no-gate"})`);
  }
  if (mode === "shadow") {
    // Executed behaviour is P0; the candidate policy runs as
    // shadow on the identical input, decisions logged only.
    // Shadow-of-P0 is well-defined too (shadowOf = P0 metrics).
    const executed = runRecovery(scenario, "P0", { mode: "deterministic-sim" });
    const shadow = policy === "P0" ? executed
      : runRecovery(scenario, policy, { mode: "deterministic-sim" });
    return { ...executed, policy, mode, decisions: shadow.decisions,
      shadowOf: shadow.metrics };
  }

  const dt = R5.stepMs;
  const horizon = scenario.horizonMs ??
    Math.max(0, ...scenario.segments.map((s) => s.arriveMs + s.durationMs),
      ...scenario.interruptions.map((i) => i.startMs + i.durationMs)) + 30_000;
  const runtimes = new Map<string, Runtime>();
  const duplicateRuntimes: Runtime[] = [];
  const newRuntime = (seg: RecoverySegmentInput): Runtime => ({
    seg, offsetMs: 0, heard: [], renderedMs: 0, duckedMs: 0,
    overlappedMs: 0, repeatedMs: 0, rewindMs: 0, staleRenderedMs: 0,
    state: "pending", superseded: false, arrived: false,
    staleCounted: false, overloadExposed: false, gapConsumed: false });
  for (const seg of scenario.segments) {
    // Duplicate id: counted rejection with an explicit
    // outcome, never a throw and never silent loss. The
    // first segment with the id wins.
    if (runtimes.has(seg.id)) {
      const dup = newRuntime(seg);
      dup.state = "rejected-duplicate";
      duplicateRuntimes.push(dup);
      continue;
    }
    runtimes.set(seg.id, newRuntime(seg));
  }
  const decisions: RecoveryDecision[] = [];
  let decisionsDropped = 0;
  const logDecision = (d: RecoveryDecision) => {
    if (decisions.length >= R5.decisionLogCap) { decisions.shift(); decisionsDropped++; }
    decisions.push(d);
  };
  void decisionsDropped;
  const m: RecoveryRunResult["metrics"] = {
    criticalTotal: 0, criticalFullyHeard: 0, segmentsTotal: scenario.segments.length,
    completed: 0, partial: 0, cancelled: 0, superseded: 0,
    suppressedDuplicates: 0, overflowUndelivered: 0, unknown: 0,
    cleanRenderedMs: 0, criticalCleanRenderedMs: 0, criticalDurationMs: 0,
    heardMs: 0, duckedMs: 0, overlappedMs: 0, repeatedMs: 0, rewindMs: 0,
    pausedMs: 0,
    plannedDelayMs: 0, addedDelayMs: 0, stalePlayed: 0, staleRenderedMs: 0,
    duplicateIdsRejected: duplicateRuntimes.length,
    wrongCorrectionSupersededOriginal: 0,
    contradictionsPreserved: 0, criticalSuperseded: 0, unresolvedExposed: 0, uncertaintyFlags: 0,
    p3Ineligible: 0, p3FallbackP2: 0, decisionsRejected: 0,
    deferLogged: 0, deferExecuted: 0, maxBacklogMs: 0, overloadEvents: 0,
    gapsRemovedMs: 0, completionMs: null, executedActions: 0,
  };
  m.criticalTotal = scenario.segments.filter(isCriticalSegment).length;
  m.criticalDurationMs = scenario.segments
    .filter(isCriticalSegment).reduce((a, s2) => a + s2.durationMs, 0);
  // Fix round 2 R2: backlog recovery actions (confirmed-
  // duplicate suppression, corrections/critical
  // prioritization) belong to P1–P4 only. P5 is logging-only
  // in behaviour too: P5 = P0 + stale sweep + decision
  // logging, so it must not suppress, prioritize, or
  // otherwise reorder/remove backlog content. Gap timing
  // below is baseline queue behaviour shared identically
  // with P0 (wait in the normal band, gap removed above it)
  // — never a P5-specific backlog action — so P5
  // gapsRemovedMs equals P0's on identical input.
  const backlogRecoveryPolicy = policy !== "P0" && policy !== "P5";

  const pending: Runtime[] = [];
  const arrivalOrder = [...runtimes.values()]
    .sort((a, b) => a.seg.arriveMs - b.seg.arriveMs);
  let arrivalIdx = 0;
  let playing: Runtime | null = null;
  let pausedUntil = -Infinity;
  let pauseStartedAt: number | null = null;
  let duckUntil = -Infinity;
  let gapWaitUntil = -Infinity;
  const decidedOnset = new Set<string>();
  const decidedThreshold = new Set<string>();
  const endAt = Math.min(scenario.endAtMs ?? Infinity,
    scenario.dropAtMs ?? Infinity);
  let ended = false;
  let replayIdx = 0;

  const pendingMs = () => pending.reduce((a, r) => a + r.seg.durationMs, 0);
  const segBytes = (r: Runtime) => r.seg.bytes ?? r.seg.durationMs * 32;
  // Buffer caps include the playing/paused segment's remaining
  // audio — it is still buffered for this listener (D7).
  const bufferedMs = () => pendingMs() + (playing
    ? Math.max(0, playing.seg.durationMs - playing.offsetMs) : 0);
  const bufferedBytes = () =>
    pending.reduce((a, r) => a + segBytes(r), 0) + (playing
      ? segBytes(playing) * (playing.seg.durationMs > 0
          ? Math.max(0, playing.seg.durationMs - playing.offsetMs) /
            playing.seg.durationMs
          : 0)
      : 0);

  const applyDecision = (d: RecoveryDecision, rt: Runtime | null,
    interruption?: OnlineInterruption): boolean => {
    let reject = validateDecision(d, {
      listenerId: scenario.listenerId,
      segment: rt?.seg ?? null,
      segmentSuperseded: rt?.superseded ?? false,
      segmentTerminal: rt ? !["pending","playing","paused"].includes(rt.state) : false,
      segmentState: rt?.state,
      segmentArrived: rt?.arrived,
      offsetMs: rt?.offsetMs,
      runPolicy: policy,
    });
    // Actions that need an interruption context, and
    // supersede (handled by the correction path with full
    // target/correction state), never execute bare.
    if (!reject && (d.action === "duck" || d.action === "pause-offset" ||
        d.action === "phrase-replay") && !interruption)
      reject = "decision-missing-interruption-context";
    if (!reject && d.action === "supersede-pending")
      reject = "supersede-requires-correction-path";
    logDecision(d);
    if (reject) { m.decisionsRejected++; return false; }
    if (d.action === "defer-log") { m.deferLogged++; return true; }
    if (d.action !== "continue") m.executedActions++;
    if (d.action === "duck" && interruption)
      // Online: duck until the executor OBSERVES the
      // interruption end (+ quiet). Duration is future info
      // and is not available here (R5.5A). Max semantics: a
      // second interruption cannot release the duck early.
      duckUntil = Infinity;
    if ((d.action === "pause-offset" || d.action === "phrase-replay") &&
        rt && interruption) {
      rt.state = "paused";
      // Resume is scheduled by the executor when the end is
      // observed; pausedMs accrues actual paused steps.
      pausedUntil = Infinity;
      pauseStartedAt = d.atMs;
      if (d.action === "phrase-replay") {
        const resume = d.resumeOffsetMs ?? rt.offsetMs;
        const rewind = Math.max(0, rt.offsetMs - resume);
        // repeatedMs = re-rendered range already heard; the
        // never-heard overlapped part is first hearing.
        // rewindMs = full rewind (the delay cost).
        const repeated = heardOverlapMs(rt.heard, resume, rt.offsetMs);
        rt.repeatedMs += repeated; m.repeatedMs += repeated;
        rt.rewindMs += rewind; m.rewindMs += rewind;
      }
      rt.offsetMs = d.resumeOffsetMs ?? rt.offsetMs;
    }
    if (d.action === "fallback-continue") m.uncertaintyFlags++;
    if (d.reason.startsWith("p3-ineligible")) m.p3Ineligible++;
    if (d.reason.includes("fallback-p2")) m.p3FallbackP2++;
    return true;
  };

  // Bounded memory: terminal runtimes are folded into
  // aggregates + a capped outcome ring and pruned, so a
  // 60-min soak does not retain every segment runtime.
  const foldedOutcomes: SegmentOutcome[] = [];
  const terminalStates = new Map<string, SegmentOutcomeState>();
  const fold = (rt: Runtime): void => {
    let state = rt.state as SegmentOutcomeState;
    if (state === ("pending" as never) || state === ("playing" as never) ||
        state === ("paused" as never))
      state = ended ? "cancelled" : "unknown";
    const heard = heardUniqueMs(rt.heard);
    // Stale content is never counted heard: any stale-rendered
    // portion (or supersession) defeats fully-heard, including
    // critical-heard accounting (D1).
    const fullyHeard = heard >= rt.seg.durationMs &&
      rt.seg.durationMs > 0 && rt.staleRenderedMs === 0 &&
      state !== "superseded";
    if (state === "completed" && !fullyHeard) state = "partial";
    foldedOutcomes.push({ id: rt.seg.id, state,
      critical: isCriticalSegment(rt.seg),
      cleanRenderedMs: heard, heardMs: heard,
      renderedMs: rt.renderedMs, duckedMs: rt.duckedMs,
      overlappedMs: rt.overlappedMs, repeatedMs: rt.repeatedMs,
      rewindMs: rt.rewindMs, staleRenderedMs: rt.staleRenderedMs,
      durationMs: rt.seg.durationMs, fullyHeard });
    if (foldedOutcomes.length > R5.outcomeCap) foldedOutcomes.shift();
    if (state !== "rejected-duplicate")
      terminalStates.set(rt.seg.id, state);
    if (terminalStates.size > R5.outcomeCap) {
      const first = terminalStates.keys().next().value;
      if (first !== undefined) terminalStates.delete(first);
    }
    if (isCriticalSegment(rt.seg) && fullyHeard) m.criticalFullyHeard++;
    if (isCriticalSegment(rt.seg) && state === "superseded")
      m.criticalSuperseded++;
    m.heardMs += heard; m.cleanRenderedMs += heard;
    if (isCriticalSegment(rt.seg)) m.criticalCleanRenderedMs += heard;
    m.duckedMs += rt.duckedMs;
    m.overlappedMs += rt.overlappedMs;
    if (state === "completed") m.completed++;
    else if (state === "partial") m.partial++;
    else if (state === "cancelled") m.cancelled++;
    else if (state === "superseded") m.superseded++;
    else if (state === "suppressed-duplicate") m.suppressedDuplicates++;
    else if (state === "undelivered-overflow") m.overflowUndelivered++;
    else if (state === "rejected-duplicate") m.unresolvedExposed++;
    else { m.unknown++; m.unresolvedExposed++; }
  };
  const pruneTerminal = (): void => {
    for (const [id, rt] of runtimes) {
      if (rt === playing) continue;
      if (["completed","partial","superseded","suppressed-duplicate",
           "undelivered-overflow"].includes(rt.state) && rt.arrived) {
        fold(rt);
        runtimes.delete(id);
      }
    }
  };

  for (let t = 0; t <= horizon; t += dt) {
    if (t % 5000 === 0 && t > 0) pruneTerminal();
    // End / drop: cancel everything unfinished, expose unresolved.
    if (!ended && t >= endAt) {
      ended = true;
      if (pauseStartedAt !== null) {
        m.pausedMs += Math.max(0, Math.min(t, endAt) - pauseStartedAt);
        pauseStartedAt = null;
      }
      // Every unfinished segment is cancelled + unresolved
      // exposed — including not-yet-arrived segments, which
      // the old playing+pending sweep undercounted.
      for (const rt of runtimes.values()) {
        if (rt.state === "playing" || rt.state === "paused" ||
            rt.state === "pending") {
          rt.state = "cancelled"; // cancelled ≠ completed, ever
          m.unresolvedExposed++;
        }
      }
      playing = null; pending.length = 0;
      break;
    }
    // Arrivals.
    while (arrivalIdx < arrivalOrder.length &&
           arrivalOrder[arrivalIdx].seg.arriveMs <= t) {
      const rt = arrivalOrder[arrivalIdx++];
      rt.arrived = true;
      // Buffer caps include the playing/paused segment (D7).
      // Overflow is explicit undelivered, preserved in
      // outcomes — never silently discarded, critical included.
      if (bufferedMs() + rt.seg.durationMs > R5.bufferCapMs ||
          bufferedBytes() + segBytes(rt) > R5.bufferByteCeiling) {
        rt.state = "undelivered-overflow";
        m.unresolvedExposed++;
        if (rt.seg.correction) {
          // An overflowed correction cannot supersede: log
          // the decision as rejected/not-executed and preserve
          // the contradiction, never executed-but-no-op.
          const d = mode === "cached-replay" && opts.replayDecisions
            ? (opts.replayDecisions[replayIdx++] ??
               decideCorrection(policy, scenario.listenerId, rt.seg, t))
            : decideCorrection(policy, scenario.listenerId, rt.seg, t);
          logDecision(d);
          if (d.action === "supersede-pending") m.decisionsRejected++;
          else if (d.action === "defer-log") m.deferLogged++;
          m.contradictionsPreserved++;
        }
        continue;
      }
      pending.push(rt);
      if (rt.seg.correction) {
        const d = mode === "cached-replay" && opts.replayDecisions
          ? (opts.replayDecisions[replayIdx++] ?? decideCorrection(policy, scenario.listenerId, rt.seg, t))
          : decideCorrection(policy, scenario.listenerId, rt.seg, t);
        const target = runtimes.get(rt.seg.correction.replacesId);
        if (d.action === "supersede-pending") {
          // Full executor validation incl. replay-forced
          // decisions: correction kind/verified, target
          // identity/state/arrival, self-replacement (D3/D6).
          const reject = validateDecision(d, {
            listenerId: scenario.listenerId,
            segment: target?.seg ?? null,
            segmentSuperseded: target?.superseded ?? false,
            segmentTerminal: target
              ? !["pending","playing","paused"].includes(target.state)
              : terminalStates.has(rt.seg.correction.replacesId),
            segmentState: target?.state ??
              (terminalStates.has(rt.seg.correction.replacesId)
                ? "terminal" : undefined),
            segmentArrived: target?.arrived,
            correctionSegment: rt.seg,
            correctionArrived: rt.arrived,
            runPolicy: policy,
          });
          logDecision(d);
          if (reject || !target) {
            // No-op supersession: logged rejected, NOT
            // executed; contradiction preserved; correction
            // queues in order and the original is kept.
            m.decisionsRejected++;
            m.contradictionsPreserved++;
          } else {
            m.executedActions++;
            const targetIdx = pending.indexOf(target);
            target.state = "superseded"; target.superseded = true;
            if (targetIdx >= 0) pending.splice(targetIdx, 1);
            // P4 harm accounting (ground truth, policy-blind):
            // superseding a true original with a wrong
            // correction loses the original critical content.
            if (rt.seg.correction.isTrue === false &&
                isCriticalSegment(target.seg))
              m.wrongCorrectionSupersededOriginal++;
            // The correction takes ONLY the replaced
            // segment's queue position — never ahead of
            // unrelated pending segments (no meaning reorder).
            const ci = pending.indexOf(rt);
            if (ci >= 0) pending.splice(ci, 1);
            const insertAt = targetIdx >= 0
              ? Math.min(targetIdx, pending.length) : pending.length;
            pending.splice(insertAt, 0, rt);
          }
        } else {
          applyDecision(d, rt);
          if ((rt.seg.correction.kind !== "explicit" &&
               rt.seg.correction.kind !== "deterministic") ||
              rt.seg.correction.verified !== true)
            m.contradictionsPreserved++;
          else if (!target || target.state !== "pending" ||
                   !target.arrived)
            m.contradictionsPreserved++; // history kept / no target
        }
      }
    }
    // Mark stale segments whose replacement has arrived —
    // pending, playing AND paused (D1). P0 (frozen baseline)
    // still plays stale as queued, measured honestly below;
    // every other policy stops a stale playing/paused segment
    // immediately, so it can never resume or render stale.
    const refreshStale = (rt: Runtime): void => {
      if (rt.seg.supersededById && !rt.superseded) {
        const repl = runtimes.get(rt.seg.supersededById);
        if (repl?.arrived || terminalStates.has(rt.seg.supersededById))
          rt.superseded = true;
      }
    };
    for (const rt of pending) refreshStale(rt);
    if (policy !== "P0") {
      for (let i = pending.length - 1; i >= 0; i--) {
        if (pending[i].superseded) {
          pending[i].state = "superseded";
          pending.splice(i, 1);
        }
      }
    }
    if (playing) {
      refreshStale(playing);
      if (policy !== "P0" && playing.superseded &&
          (playing.state === "playing" || playing.state === "paused")) {
        playing.state = "superseded";
        playing = null;
      }
    }
    m.maxBacklogMs = Math.max(m.maxBacklogMs, pendingMs());
    // Overload exposes unresolved: every pending segment in
    // an overloaded backlog is counted once as exposed
    // (it may later resolve by playing; exposure is honest
    // accounting, not a loss claim) (D7).
    if (pendingMs() > R5.backlogOverloadMs &&
        (playing || pending.length > 1)) {
      for (const rt of pending) {
        if (!rt.overloadExposed) {
          rt.overloadExposed = true;
          m.unresolvedExposed++;
        }
      }
    }

    // Executor observes interruption end (environment, not
    // policy): only now schedule resume / duck release.
    {
      const activeNow = scenario.interruptions.some((i) =>
        t >= i.startMs && t < i.startMs + i.durationMs);
      if (!activeNow) {
        if (pausedUntil === Infinity) {
          pausedUntil = t + R5.quietResumeMs;
          // Planned pause cost, accounted when the end is
          // observed (never from future duration).
          if (pauseStartedAt !== null) {
            m.pausedMs += Math.max(0, pausedUntil - pauseStartedAt);
            pauseStartedAt = null;
          }
        }
        if (duckUntil === Infinity) duckUntil = t + R5.quietResumeMs;
      }
    }
    // Resume after pause/quiet — with a stale check at the
    // resume point as defense in depth (D1).
    if (playing && playing.state === "paused" && t >= pausedUntil) {
      refreshStale(playing);
      if (policy !== "P0" && playing.superseded) {
        playing.state = "superseded";
        playing = null;
      } else playing.state = "playing";
    }

    // Start next segment when idle.
    if (!playing && pending.length && t >= gapWaitUntil) {
      const band = backlogBand(pendingMs());
      if (band === "overload") { m.overloadEvents++; }
      // Suppress confirmed duplicates only above 1500 ms
      // backlog, and never critical/negation/number/date/
      // condition/unknown content. P1–P4 only: P0 baseline
      // and P5 logging-only never suppress (R2).
      if (backlogRecoveryPolicy &&
          (band === "prioritize-recovery" || band === "corrections-critical" ||
           band === "overload")) {
        for (let i = pending.length - 1; i >= 0; i--) {
          const rt = pending[i];
          if (rt.seg.duplicateOfConfirmedId && !isCriticalSegment(rt.seg)) {
            rt.state = "suppressed-duplicate";
            pending.splice(i, 1);
          }
        }
      }
      if (!pending.length) continue;
      let idx = 0;
      // Prioritization is P1–P4 backlog behaviour only;
      // P5 keeps P0 queue order exactly (R2).
      if (backlogRecoveryPolicy &&
          (band === "corrections-critical" || band === "overload")) {
        // Corrections / critical first — only segments flagged
        // independent or corrections; never reorder dependent
        // meaning-bearing sequence.
        const pri = pending.findIndex((rt) =>
          (rt.seg.correction && rt.seg.correction.verified) ||
          (isCriticalSegment(rt.seg) && rt.seg.independent));
        if (pri > 0) idx = pri;
      }
      const rt = pending[idx];
      // Executor never starts stale/superseded for recovery
      // policies. P0 baseline plays as queued (measured).
      if (policy !== "P0" && rt.superseded) {
        rt.state = "superseded";
        pending.splice(idx, 1);
        continue;
      }
      pending.splice(idx, 1);
      // Gap timing is baseline queue behaviour, identical
      // for P0 and P5 (R2): wait out the gap in the normal
      // band, remove it above the normal band. P5 gets no
      // gap removal beyond P0's, and no gap wait beyond
      // P0's either — P5 gapsRemovedMs == P0's.
      const gap = rt.seg.gapBeforeMs ?? 0;
      // Gap consumed exactly once (R5.5A defect fix): the
      // pre-fix code re-armed gapWaitUntil on every retry, so
      // a normal-band gap deadlocked the segment to unknown
      // with zero rendered.
      if (gap > 0 && !rt.gapConsumed) {
        rt.gapConsumed = true;
        if (band === "normal") { gapWaitUntil = t + gap; pending.unshift(rt); continue; }
        m.gapsRemovedMs += gap;
      }
      rt.state = "playing";
      playing = rt;
      // stalePlayed is counted at the render point, once per
      // segment with any stale-rendered portion (D1).
    }

    if (playing && playing.state === "playing") {
      const rt: Runtime = playing;
      // Render/continue-point stale check (D1): a stale
      // segment never renders another step under P1–P5.
      refreshStale(rt);
      if (policy !== "P0" && rt.superseded) {
        rt.state = "superseded";
        playing = null;
      }
      const active = playing ? scenario.interruptions.filter((i) =>
        i.speakerId !== rt.seg.speakerId &&
        t >= i.startMs && t < i.startMs + i.durationMs) : [];
      for (const intr of active) {
        const onsetKey = `${intr.id}:${rt.seg.id}`;
        if (!decidedOnset.has(onsetKey)) {
          decidedOnset.add(onsetKey);
          const d = decideRecovery(policy, { listenerId: scenario.listenerId,
            segment: rt.seg, offsetMs: rt.offsetMs, interruption: onlineInterruption(intr),
            persistedMs: 0, segmentSuperseded: rt.superseded });
          applyDecision(d, rt, onlineInterruption(intr));
        }
        if (t - intr.startMs >= R5.pauseThresholdMs &&
            !decidedThreshold.has(onsetKey) && rt.state === "playing") {
          decidedThreshold.add(onsetKey);
          const d = decideRecovery(policy, { listenerId: scenario.listenerId,
            segment: rt.seg, offsetMs: rt.offsetMs, interruption: onlineInterruption(intr),
            persistedMs: t - intr.startMs, segmentSuperseded: rt.superseded });
          applyDecision(d, rt, onlineInterruption(intr));
        }
      }
      if (rt.state === "playing" && playing === rt) {
        const overlapped = active.length > 0;
        const ducked = policy === "P1" && t < duckUntil;
        const from = rt.offsetMs;
        const step = Math.min(dt, rt.seg.durationMs - rt.offsetMs);
        rt.offsetMs += step;
        rt.renderedMs += step;
        if (rt.superseded && step > 0) {
          // Only P0 renders stale. Honest accounting: any
          // stale-rendered portion counts the segment in
          // stalePlayed, adds to staleRenderedMs, and is
          // never counted heard (D1).
          if (!rt.staleCounted) { rt.staleCounted = true; m.stalePlayed++; }
          rt.staleRenderedMs += step;
          m.staleRenderedMs += step;
        }
        else if (ducked) { rt.duckedMs += step; }       // not heard
        else if (overlapped) { rt.overlappedMs += step; } // not heard
        else rt.heard.push([from, rt.offsetMs]);
        if (rt.offsetMs >= rt.seg.durationMs) {
          const heard = heardUniqueMs(rt.heard);
          rt.state = heard >= rt.seg.durationMs ? "completed" : "partial";
          playing = null;
          m.completionMs = t + dt;
        }
      }
    }
    if (!playing && !pending.length &&
        arrivalIdx >= arrivalOrder.length) break;
  }

  for (const rt of [...runtimes.values()]) fold(rt);
  for (const rt of duplicateRuntimes) fold(rt);
  runtimes.clear();
  const outcomes = foldedOutcomes;
  m.plannedDelayMs = m.pausedMs + m.rewindMs;
  m.addedDelayMs = m.plannedDelayMs;
  return { scenarioId: scenario.id, policy, mode,
    inputFingerprint: scenarioFingerprint(scenario),
    outcomes, decisions, metrics: m };
}

/** Cached replay: re-run forcing the recorded correction
 * decisions; interruption decisions are deterministic from
 * the same input, so replay metrics must diff 0. */
export function replayRecovery(
  scenario: RecoveryScenarioInput, policy: RecoveryPolicyId,
  recorded: RecoveryRunResult,
): { result: RecoveryRunResult; metricsDiff: number } {
  const correctionDecisions = recorded.decisions.filter(
    (d) => d.replacesId !== undefined);
  const result = runRecovery(scenario, policy,
    { mode: "cached-replay", replayDecisions: correctionDecisions });
  let diff = 0;
  for (const k of Object.keys(recorded.metrics) as
       Array<keyof RecoveryRunResult["metrics"]>) {
    const a = recorded.metrics[k], b = result.metrics[k];
    if (typeof a === "number" && typeof b === "number") diff += Math.abs(a - b);
    else if (a !== b) diff += 1;
  }
  return { result, metricsDiff: diff };
}

/** One executor per listener; never multiple active policies
 * on the same listener. */
export class RecoveryExecutorRegistry {
  private active = new Map<string, RecoveryPolicyId>();
  rejected = 0;
  register(listenerId: string, policy: RecoveryPolicyId): boolean {
    if (!isRecoveryPolicy(policy)) { this.rejected++; return false; }
    const cur = this.active.get(listenerId);
    if (cur && cur !== policy) { this.rejected++; return false; }
    this.active.set(listenerId, policy);
    return true;
  }
  policyFor(listenerId: string): RecoveryPolicyId | null {
    return this.active.get(listenerId) ?? null;
  }
  release(listenerId: string): void { this.active.delete(listenerId); }
  snapshot(): object {
    return { active: Object.fromEntries(this.active), rejected: this.rejected };
  }
}

export function recoverySnapshot(
  gate: RecoveryGateResult | null,
  registry: RecoveryExecutorRegistry | null,
  lastRun: RecoveryRunResult | null,
): object {
  return {
    gate: gate ?? { active: false, loggingOnly: false, policy: null,
      reason: "not-selected" },
    p0Fingerprint: P0_FINGERPRINT,
    registry: registry?.snapshot() ?? { active: {}, rejected: 0 },
    lastRun: lastRun ? { scenarioId: lastRun.scenarioId,
      policy: lastRun.policy, mode: lastRun.mode,
      metrics: lastRun.metrics } : null,
    note: "simulation/shadow comparison only; no recovered-meaning or live claim",
  };
}

/* ---------------- R5.5A comparison metrics ---------------- */

export interface PolicyComparison {
  policy: RecoveryPolicyId;
  scenarios: number;
  /** Binary historical score, labelled as such. */
  criticalFullyCleanRendered: number;
  criticalTotal: number;
  /** Clean critical coverage (ms) — the metric binary hid. */
  criticalCleanRenderedMs: number;
  criticalDurationMs: number;
  cleanRenderedMs: number;
  duckedMs: number;
  /** Scenarios where not all critical content was cleanly
   * rendered (renamed from noRecovery: it never meant zero
   * recovery, it meant incomplete coverage). */
  incompleteCriticalCoverage: number;
  /** Vs P0 on critical clean coverage, per scenario. */
  winsVsP0: number; tiesVsP0: number; lossesVsP0: number;
  improvedScenariosVsP0: number;
  /** Planned intervention cost distribution. */
  plannedDelayTotalMs: number;
  plannedDelayAvgAllMs: number;
  plannedDelayAffectedScenarios: number;
  plannedDelayAvgAffectedMs: number;
  plannedDelayP95Ms: number;
  /** Realized delay: completion-time difference vs P0 on the
   * identical scenario (simulation clock, not mouth-to-ear). */
  realizedDelayAvgMs: number;
  realizedDelayP95Ms: number;
}

const p95Of = (a: number[]): number => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))];
};

/** Identical-input policy comparison with corrected metrics.
 * Historical binary scores are preserved and labelled; clean
 * coverage, wins/ties/losses, planned vs realized delay are
 * reported separately (Astra R5.5 correction A). */
export function compareRecoveryPolicies(
  scenarios: readonly RecoveryScenarioInput[],
  policies: readonly RecoveryPolicyId[],
): PolicyComparison[] {
  const runs = new Map<string, RecoveryRunResult[]>();
  for (const policy of policies) {
    runs.set(policy, scenarios.map((sc) =>
      runRecovery(sc, policy, { mode: "deterministic-sim" })));
  }
  const p0 = runs.get("P0") ?? scenarios.map((sc) =>
    runRecovery(sc, "P0", { mode: "deterministic-sim" }));
  return policies.map((policy) => {
    const rs = runs.get(policy)!;
    let wins = 0, ties = 0, losses = 0, incomplete = 0;
    const planned: number[] = [], realized: number[] = [];
    rs.forEach((r, i) => {
      const base = p0[i].metrics.criticalCleanRenderedMs;
      const mine = r.metrics.criticalCleanRenderedMs;
      if (mine > base) wins++; else if (mine < base) losses++;
      else ties++;
      if (r.metrics.criticalFullyHeard < r.metrics.criticalTotal) incomplete++;
      planned.push(r.metrics.plannedDelayMs);
      realized.push((r.metrics.completionMs ?? 0) -
        (p0[i].metrics.completionMs ?? 0));
    });
    const affected = planned.filter((x) => x > 0);
    const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
    return {
      policy, scenarios: scenarios.length,
      criticalFullyCleanRendered: sum(rs.map((r) => r.metrics.criticalFullyHeard)),
      criticalTotal: sum(rs.map((r) => r.metrics.criticalTotal)),
      criticalCleanRenderedMs: sum(rs.map((r) => r.metrics.criticalCleanRenderedMs)),
      criticalDurationMs: sum(rs.map((r) => r.metrics.criticalDurationMs)),
      cleanRenderedMs: sum(rs.map((r) => r.metrics.cleanRenderedMs)),
      duckedMs: sum(rs.map((r) => r.metrics.duckedMs)),
      incompleteCriticalCoverage: incomplete,
      winsVsP0: wins, tiesVsP0: ties, lossesVsP0: losses,
      improvedScenariosVsP0: wins,
      plannedDelayTotalMs: sum(planned),
      plannedDelayAvgAllMs: scenarios.length ? sum(planned) / scenarios.length : 0,
      plannedDelayAffectedScenarios: affected.length,
      plannedDelayAvgAffectedMs: affected.length ? sum(affected) / affected.length : 0,
      plannedDelayP95Ms: p95Of(planned),
      realizedDelayAvgMs: scenarios.length ? sum(realized) / scenarios.length : 0,
      realizedDelayP95Ms: p95Of(realized),
    };
  });
}
