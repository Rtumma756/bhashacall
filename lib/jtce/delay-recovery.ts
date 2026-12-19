/**
 * JTCE-R5.6 — delay-budgeted recovery (founder-approved
 * 2026-12-19). Pure simulation/model + passive observer.
 * Preview flag-off only (?jtce=1), production untouched,
 * zero provider calls, no persistent PCM, free only.
 * Active C2-Offset remains DISABLED: nothing here drives
 * live audio; the live wiring only RECORDS potential
 * interventions. No Gate/superiority/funding claim.
 * Synthetic/model numbers are not heard/understood and
 * not human benefit.
 *
 * R5.5 audit fixes encoded here:
 *  - Event-driven timeline: planned (budget reserved at
 *    decision time) != realized (actual pause/duck/replay/
 *    queue/completion events vs matched P0 completion on
 *    the SAME scenario). Unfinished recovery at
 *    termination is accounted (censored, no credit for an
 *    incomplete unit, unresolved record emitted).
 *  - Replay eligibility requires FULL coverage of the
 *    replay interval by retained ring intervals: holes,
 *    eviction and discontinuity all fail; a ring ending
 *    1 ms before onset fails.
 *  - Explicit range intersections:
 *    critical ∩ contaminated ∩ retained ∩ replayed.
 *    Regression: critical [onset+10, onset+510],
 *    interruption [onset, onset+500] => contaminated
 *    critical = 490 ms, NOT 500.
 *  - Fixture-bias controls in the evaluator categories:
 *    unaffected critical, short ack, interruption after
 *    critical, abstain cases; denominators are critical
 *    ms actually at risk, never inflated by clean calls
 *    (clean reported separately, conditional p95 is
 *    interrupted-only).
 *  - Acoustic vs offset run through the SAME evaluator,
 *    same scenarios, same outcome measures (candidate
 *    ACOUSTIC below). The R5.5 definitive acoustic-loss
 *    conclusion is WITHDRAWN until held-out/real audio;
 *    here it is a like-for-like model comparison only.
 *  - Defect counters are real: incremented on the actual
 *    guard paths and proven by fault-injection tests.
 *  - Future-info: decisions read a whitelisted observed
 *    state only. Poisoned-getter / Proxy tests prove the
 *    decision never reads duration/end/future gaps.
 *    QA fix round: observed units/critical/ring/segment are
 *    TRUNCATED at nowMs inside the decision (a unit ending
 *    after now is incomplete and abstains at confirm time);
 *    eligibility is re-decided at replay-scheduling time
 *    (both timestamps modelled), where the unit is complete
 *    and ring retention is checked as of the replay start.
 *  - D4 absorbs only demonstrated gaps that start at/after
 *    the insertion point and overlap the downstream window;
 *    identical/overlapping gaps are merged (counted once).
 *    Upstream gaps (the old fixture leak) absorb nothing:
 *    on old upstream-gap fixtures D4 == D3 exactly.
 *  - Ring capacity (4000 ms) is enforced by eviction as of
 *    replay time in fixtures and eligibility.
 *  - Unresolved is a single per-scenario count (0/1) and is
 *    1 whenever missed critical remains after intervention.
 *  - Termination censors clean credit, bars intervention
 *    starting at/after termination, and unfinished recovery
 *    earns no credit.
 *  - Acoustic replay is boundary-shifted PARTIAL-unit replay
 *    (labelled as such), not complete-unit replay.
 *  - Cosmetic randomized sampleRate/chunk/jitter parameters
 *    were REMOVED (they did not affect the simulation).
 *
 * Realized-delay definitions (like-for-like, all vs the
 * matched P0 run of the same scenario):
 *  - addedInitialLatencyMs: delay before first rendered
 *    audio vs P0 (startup buffering; D3/D4/D5 = 0).
 *  - downstreamDelayMs: downstream segment completion
 *    minus matched P0 downstream completion.
 *  - completionDelayMs: whole-timeline completion (incl.
 *    any replay) minus matched P0 completion; censored
 *    at termination when unfinished (flagged).
 *  - originalCriticalLatenessMs: recovered-critical
 *    completion minus the ORIGINAL critical end time —
 *    reported separately, never folded into downstream.
 *  - plannedDelayMs: budget reserved at decision time.
 *    Planned != realized by construction.
 */

export type Interval = readonly [number, number];

export const R56 = Object.freeze({
  confirmMs: 100,          // 80–120
  quietMs: 100,            // 80–120
  duckGain: 0.5,           // 0.40–0.60; ducked = NO credit
  replayBudgetMs: 175,     // 150–200
  reserveMs: 50,
  maxUnabsorbedMs: 300,
  startupBufferingMs: 0,
  detectFastMs: 20,        // D2 diagnostic
  detectOffsetMs: 100,     // D1 reference confirm
  quietOffsetMs: 250,      // D1/D2 resume quiet
  accelRates: [1.05, 1.1, 1.15] as readonly number[],
  ringCapacityMs: 4000,
  nativePcmRate: 24000,    // model-out PCM coordinates
});

/* ---------- interval algebra (explicit intersections) ---------- */
export const ivMeasure = (ivs: readonly Interval[]): number =>
  ivs.reduce((a, [x, y]) => a + Math.max(0, y - x), 0);

export function ivIntersect(
  a: readonly Interval[], b: readonly Interval[],
): Interval[] {
  const out: Interval[] = [];
  for (const [a0, a1] of a) for (const [b0, b1] of b) {
    const lo = Math.max(a0, b0), hi = Math.min(a1, b1);
    if (hi > lo) out.push([lo, hi]);
  }
  return ivMerge(out);
}
export function ivMerge(ivs: readonly Interval[]): Interval[] {
  const s = ivs.filter(([x, y]) => y > x)
    .map(([x, y]) => [x, y] as [number, number])
    .sort((p, q) => p[0] - q[0]);
  const out: [number, number][] = [];
  for (const iv of s) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
    else out.push(iv);
  }
  return out;
}
export function ivSubtract(
  a: readonly Interval[], b: readonly Interval[],
): Interval[] {
  let cur = ivMerge(a);
  for (const [b0, b1] of ivMerge(b)) {
    const next: Interval[] = [];
    for (const [x, y] of cur) {
      if (b1 <= x || b0 >= y) { next.push([x, y]); continue; }
      if (b0 > x) next.push([x, Math.min(b0, y)]);
      if (b1 < y) next.push([Math.max(b1, x), y]);
    }
    cur = next;
  }
  return ivMerge(cur);
}
/** Full coverage: every ms of [from,to] retained. Holes,
 * eviction, discontinuity, or ending 1 ms early all fail. */
export function ivFullyCovered(
  retained: readonly Interval[], from: number, to: number,
): boolean {
  if (!(to > from)) return false;
  return ivMeasure(ivIntersect([[from, to]], retained)) >= to - from - 1e-9;
}

/* ---------- defect counters (real, fault-injectable) ---------- */
export class R56Defects {
  futureInfoAccess = 0;
  unavailablePcmReplay = 0;   // replay executed w/o coverage
  unavailablePcmBlocked = 0;  // attempts correctly blocked
  staleAck = 0;
  duplicateAck = 0;
  ambiguousAck = 0;
  unexplainedSampleLoss = 0;
  providerCalls = 0;
  persistentPcmWrites = 0;
  destructiveResetsInTempRecovery = 0;
  flagOffBehaviorChanges = 0;
  /** Fault-injection / guard paths: each increments. */
  noteProviderCall(): never {
    this.providerCalls++;
    throw new Error("R56: provider calls forbidden");
  }
  notePersistentPcm(): never {
    this.persistentPcmWrites++;
    throw new Error("R56: persistent PCM forbidden");
  }
  noteDestructiveReset(kind: string): void {
    if (kind === "temporary-recovery") {
      this.destructiveResetsInTempRecovery++;
    }
  }
  total(): number {
    return this.futureInfoAccess + this.unavailablePcmReplay +
      this.staleAck + this.duplicateAck + this.ambiguousAck +
      this.unexplainedSampleLoss + this.providerCalls +
      this.persistentPcmWrites +
      this.destructiveResetsInTempRecovery +
      this.flagOffBehaviorChanges;
  }
}

/* ---------- scenario (environment) vs observed (decision) ---------- */
export interface SupportedUnit {
  startMs: number; endMs: number; supported: boolean;
  id: string;
}
export interface R56Scenario {
  id: string;
  category: string;
  segmentMs: number;
  downstreamMs: number;
  critical: Interval;
  units: SupportedUnit[];
  /** Environment only — duration/end are FUTURE info and
   * are never passed to a decision function. */
  interruptions: { onsetMs: number; durationMs: number }[];
  ringIntervals: Interval[];
  /** Gaps in the ALREADY-SCHEDULED downstream audio.
   * demonstrated=false = merely hoped-for future gap:
   * D4 must never absorb against it. */
  downstreamGaps: { startMs: number; durationMs: number;
    demonstrated: boolean }[];
  terminationMs: number | null;
  revisionOk: boolean;
  /** Acoustic challenger inputs (same evaluator). */
  acousticEligible: boolean;
  acousticBoundaryErrorMs: number;
}

/** Whitelisted observed state at decision time. There is
 * deliberately NO duration/end/future-gap field. */
export interface ObservedState {
  nowMs: number;
  onsetMs: number;
  /** Contamination intervals OBSERVED so far (truncated at
   * nowMs inside the decision). Never onset..now: critical
   * rendering after an interruption ended is not contaminated. */
  contaminatedIntervals: Interval[];
  segmentMs: number;
  critical: Interval;
  units: SupportedUnit[];
  ringIntervals: Interval[];
  demonstratedGapMs: number; // gaps already in schedule
  revisionOk: boolean;
}
const OBSERVED_KEYS = [
  "nowMs", "onsetMs", "contaminatedIntervals", "segmentMs",
  "critical", "units", "ringIntervals", "demonstratedGapMs",
  "revisionOk",
] as const;
/** Copy ONLY whitelisted fields; poisoned future fields on
 * the input object are never read (getter never fires). */
export function whitelistObserved(
  raw: Record<string, unknown>,
): ObservedState {
  const out: Record<string, unknown> = {};
  for (const k of OBSERVED_KEYS) out[k] = raw[k];
  return out as unknown as ObservedState;
}

export type CandidateId =
  "D0" | "D1" | "D2" | "D3" | "D4" | "D5" | "ACOUSTIC";
export const R56_CANDIDATES: readonly CandidateId[] =
  ["D0", "D1", "D2", "D3", "D4", "D5", "ACOUSTIC"];

export interface Decision {
  action: "none" | "pause-replay" | "duck-replay" | "abstain";
  unit: SupportedUnit | null;
  replayInterval: Interval | null;
  plannedDelayMs: number;
  reason: string;
  /** Acoustic boundary-shifted replay is partial-unit. */
  completeness: "complete-unit" | "partial-acoustic-boundary" | null;
  /** Decision timestamp the observed state was truncated at. */
  decidedAtMs: number;
}

/** Ring retention as of a replay/decision time: capacity
 * eviction (last ringCapacityMs) and nothing beyond atMs. */
export function retainedRingAt(
  ring: readonly Interval[], atMs: number,
): Interval[] {
  return ivIntersect(ring,
    [[atMs - R56.ringCapacityMs, atMs]]);
}

/** D4 absorbable gap ms: demonstrated gaps only, starting
 * at/after the insertion point, overlapping the downstream
 * window [insertion, insertion+downstreamMs]; identical or
 * overlapping gaps merged so each ms counts once. */
export function absorbableGapMs(
  gaps: R56Scenario["downstreamGaps"],
  insertionMs: number, downstreamMs: number,
): number {
  const ivs: Interval[] = gaps
    .filter((g) => g.demonstrated && g.durationMs > 0 &&
      g.startMs >= insertionMs)
    .map((g) => [g.startMs, g.startMs + g.durationMs] as Interval);
  return ivMeasure(ivIntersect(ivs,
    [[insertionMs, insertionMs + downstreamMs]]));
}

/** D3/D4/D5/ACOUSTIC decision from observed state only.
 * Complete supported unit only, else abstain; never an
 * arbitrary final-200 ms replay. QA fix: everything is
 * truncated at nowMs — critical beyond now, a unit ending
 * after now (incomplete), ring beyond now / older than the
 * 4000 ms capacity window, and segment duration beyond now
 * are never used. Eligibility therefore abstains at confirm
 * time for a not-yet-complete unit and is re-decided at
 * replay-scheduling time (see simulate). */
export function decideBoundedReplay(
  rawObserved: Record<string, unknown>,
  opts: { acoustic?: boolean; acousticEligible?: boolean;
    acousticBoundaryErrorMs?: number } = {},
): Decision {
  const o = whitelistObserved(rawObserved);
  const now = o.nowMs;
  const abstain = (reason: string): Decision => ({
    action: "abstain", unit: null, replayInterval: null,
    plannedDelayMs: 0, reason, completeness: null,
    decidedAtMs: now,
  });
  if (!o.revisionOk) return abstain("stale-revision");
  // Segment end beyond now is future info: clamp, never use.
  const observedSegmentEnd = Math.min(o.segmentMs, now);
  void observedSegmentEnd;
  // Contaminated-so-far critical (observed up to now only;
  // critical end beyond now is truncated away).
  const criticalSoFar = ivIntersect([o.critical], [[0, now]]);
  const contaminatedSoFar = ivIntersect(criticalSoFar,
    ivIntersect(o.contaminatedIntervals ?? [], [[0, now]]));
  if (ivMeasure(contaminatedSoFar) <= 0) {
    return { action: "none", unit: null, replayInterval: null,
      plannedDelayMs: 0, reason: "critical-unaffected-so-far",
      completeness: null, decidedAtMs: now };
  }
  // Candidate unit: COMPLETE (endMs <= now) supported unit
  // overlapping contaminated-so-far critical. A unit still
  // rendering at now is incomplete: abstain at confirm time
  // even if its (future) end/ring coverage would pass later.
  let unit: SupportedUnit | null = null;
  let best = 0;
  let incompleteOverlap = false;
  for (const u of o.units) {
    if (!u.supported || u.startMs > now) continue;
    const ov = ivMeasure(ivIntersect(
      [[u.startMs, Math.min(u.endMs, now)]], contaminatedSoFar));
    if (ov <= 0) continue;
    if (u.endMs > now) { incompleteOverlap = true; continue; }
    if (ov > best) { best = ov; unit = u; }
  }
  if (!unit) {
    return abstain(incompleteOverlap
      ? "unit-incomplete-at-decision-time"
      : "no-complete-supported-unit");
  }
  if (opts.acoustic && !opts.acousticEligible) {
    return abstain("acoustic-ineligible-hazard");
  }
  const start = opts.acoustic
    ? unit.startMs + (opts.acousticBoundaryErrorMs ?? 0)
    : unit.startMs;
  const replay: Interval = [start, unit.endMs];
  const dur = replay[1] - replay[0];
  if (dur <= 0) return abstain("empty-replay-interval");
  if (dur > R56.replayBudgetMs) {
    return abstain("unit-over-replay-budget");
  }
  // Ring as retained at decision/replay time: truncated at
  // now and capacity-evicted (4000 ms). Ring beyond now or
  // evicted before replay can never make this pass.
  if (!ivFullyCovered(retainedRingAt(o.ringIntervals, now),
      replay[0], replay[1])) {
    return abstain("ring-not-fully-covering");
  }
  return {
    action: "duck-replay", unit, replayInterval: replay,
    plannedDelayMs: dur + R56.reserveMs,
    reason: opts.acoustic
      ? "partial-acoustic-boundary-within-budget"
      : "complete-unit-within-budget",
    completeness: opts.acoustic
      ? "partial-acoustic-boundary" : "complete-unit",
    decidedAtMs: now,
  };
}

/* ---------- event-driven simulation ---------- */
export interface R56Result {
  candidate: CandidateId;
  accelRate: number | null;
  criticalMs: number;
  missedCriticalMs: number;
  cleanCriticalMs: number;
  fullyClean: boolean;
  plannedDelayMs: number;
  addedInitialLatencyMs: number;
  downstreamDelayMs: number;
  completionDelayMs: number;
  originalCriticalLatenessMs: number | null;
  decisionMs: number;
  eligible: boolean;
  intervened: boolean;
  declined: boolean;
  abstained: boolean;
  /** Declined at replay-scheduling by the unabsorbed cap;
   * plannedDelayMs still reports the reserved budget. */
  capDeclined: boolean;
  /** Critical ms actually contaminated (denominator subset). */
  contaminatedCriticalMs: number;
  decisionReason: string;
  confirmAtMs: number | null;
  schedulingAtMs: number | null;
  completeness: Decision["completeness"];
  /** Single per-scenario count: 0 or 1, never double-counted. */
  unresolved: number;
  unfinishedAtTermination: boolean;
  interrupted: boolean;
  events: { tMs: number; kind: string }[];
  defects: R56Defects;
}

function simulate(
  sc: R56Scenario, cand: CandidateId, accelRate: number | null,
  defects: R56Defects,
): R56Result {
  const events: { tMs: number; kind: string }[] = [];
  const ev = (tMs: number, kind: string) => events.push({ tMs, kind });
  const critMs = Math.max(0, sc.critical[1] - sc.critical[0]);
  const p0Completion = sc.segmentMs + sc.downstreamMs;
  const intr = sc.interruptions
    .filter((i) => i.durationMs > 0)
    .sort((a, b) => a.onsetMs - b.onsetMs);
  const contaminated: Interval[] = ivMerge(intr.map(
    (i) => [i.onsetMs, i.onsetMs + i.durationMs] as Interval));
  const interrupted = ivMeasure(ivIntersect(
    [[0, sc.segmentMs]], contaminated)) > 0;
  const base: R56Result = {
    candidate: cand, accelRate, criticalMs: critMs,
    missedCriticalMs: 0, cleanCriticalMs: 0, fullyClean: false,
    plannedDelayMs: 0, addedInitialLatencyMs: 0,
    downstreamDelayMs: 0, completionDelayMs: 0,
    originalCriticalLatenessMs: null, decisionMs: 0,
    eligible: false, intervened: false, declined: false,
    abstained: false, capDeclined: false,
    contaminatedCriticalMs: ivMeasure(ivIntersect([sc.critical], contaminated)), decisionReason: "none",
    confirmAtMs: null, schedulingAtMs: null, completeness: null,
    unresolved: 0,
    unfinishedAtTermination: false, interrupted, events, defects,
  };
  // Clean credit helper. Termination censoring (QA MED-5):
  // original-render clean credit only for critical rendered
  // at/before termination (originalCensorMs maps wall-clock
  // termination into content coordinates; D1 pause shifts
  // it); replayedClean is passed only when the replay itself
  // completed at/before termination, so unfinished recovery
  // earns no credit. Unresolved (QA MED-4) is a single
  // per-scenario count: 1 iff missed critical remains.
  const finish = (
    noCredit: Interval[], replayedClean: Interval[],
    completionMs: number, downstreamCompletionMs: number,
    extra: Partial<R56Result>,
    originalCensorMs: number = sc.terminationMs ?? Infinity,
  ): R56Result => {
    const term = sc.terminationMs;
    const originalClean = ivIntersect(
      ivSubtract([sc.critical], noCredit),
      [[0, originalCensorMs]]);
    // replayedClean is caller-gated on replay completion
    // at/before termination (unfinished replay passes []).
    const cleanIvs = ivMerge([
      ...originalClean,
      ...ivIntersect([sc.critical], replayedClean),
    ]);
    const clean = Math.min(critMs, ivMeasure(cleanIvs));
    const missed = critMs - clean;
    const unfinished = term !== null && completionMs > term;
    const realizedCompletion = unfinished ? term : completionMs;
    return {
      ...base, ...extra,
      cleanCriticalMs: clean,
      missedCriticalMs: missed,
      fullyClean: critMs > 0 && clean >= critMs - 1e-9,
      downstreamDelayMs: Math.max(0,
        Math.min(downstreamCompletionMs, term ?? Infinity) -
        p0Completion),
      completionDelayMs: Math.max(0, realizedCompletion - p0Completion),
      unfinishedAtTermination: unfinished,
      unresolved: missed > 1e-9 ? 1 : 0,
    };
  };

  if (cand === "D0" || intr.length === 0) {
    ev(0, "render-start");
    if (sc.terminationMs === null || p0Completion <= sc.terminationMs) {
      ev(p0Completion, "complete");
    } else ev(sc.terminationMs, "terminated-unfinished");
    return finish(contaminated, [], p0Completion, p0Completion, {});
  }

  // Event-driven per onset: bounded candidates decide at
  // the first onset that actually contaminates critical
  // (earlier acks elsewhere do not consume the decision).
  const first = (cand === "D1" || cand === "D2")
    ? intr[0]
    : (intr.find((i) => ivMeasure(ivIntersect(
        [sc.critical],
        [[i.onsetMs, i.onsetMs + R56.confirmMs]])) > 0) ?? intr[0]);
  const onset = first.onsetMs;
  const end = onset + first.durationMs;

  const term = sc.terminationMs;
  const noCreditAll = ivIntersect(contaminated, [[0, sc.segmentMs]]);

  if (cand === "D1" || cand === "D2") {
    const detect = cand === "D1" ? R56.detectOffsetMs : R56.detectFastMs;
    const pauseAt = Math.min(sc.segmentMs, onset + detect);
    const resumeAt = end + R56.quietOffsetMs;
    // No intervention at/after termination (QA MED-5).
    if (term !== null && pauseAt >= term) {
      ev(onset, "onset"); ev(term, "terminated-no-intervention");
      return finish(noCreditAll, [], p0Completion, p0Completion, {
        decisionReason: "termination-before-pause",
        confirmAtMs: pauseAt, schedulingAtMs: null,
        abstained: true, declined: true,
      });
    }
    const t0 = performance.now();
    // Ring retention as of replay (resume) time: capacity
    // eviction applies, not just coverage at pause time.
    const covered = sc.revisionOk &&
      ivFullyCovered(retainedRingAt(sc.ringIntervals, resumeAt),
        onset, pauseAt);
    const decisionMs = performance.now() - t0;
    if (!covered) defects.unavailablePcmBlocked++;
    ev(onset, "onset"); ev(pauseAt, "pause");
    const replayDur = covered ? pauseAt - onset : 0;
    const replayEnd = resumeAt + replayDur;
    const completion = resumeAt + replayDur +
      (sc.segmentMs - pauseAt) + sc.downstreamMs;
    if (term === null || resumeAt < term) ev(resumeAt, "resume");
    if (covered && (term === null || replayEnd <= term)) {
      ev(replayEnd, "replay-complete");
    }
    if (term === null || completion <= term) ev(completion, "complete");
    else ev(term, "terminated-unfinished");
    // Replay credit only if it completes at/before termination.
    const replayed: Interval[] = covered &&
      (term === null || replayEnd <= term)
      ? [[onset, pauseAt]] : [];
    const later = contaminated.filter(([a]) => a >= end);
    const replayClean = ivSubtract(replayed,
      later.map(([a, b]) => [onset + (a - resumeAt),
        onset + (b - resumeAt)] as Interval));
    // Wall-clock termination -> content censor: content after
    // pauseAt renders only after resume+replay.
    const censor = term === null ? Infinity
      : term <= pauseAt ? term
      : term < replayEnd ? pauseAt
      : pauseAt + (term - replayEnd);
    return finish(
      ivIntersect(contaminated, [[0, pauseAt]]),
      replayClean, completion, completion, {
        plannedDelayMs: (resumeAt - pauseAt) + replayDur,
        decisionMs, eligible: covered, intervened: true,
        decisionReason: covered ? "pause-replay-covered"
          : "ring-not-fully-covering-at-replay",
        confirmAtMs: pauseAt, schedulingAtMs: resumeAt,
        originalCriticalLatenessMs: covered &&
            (term === null || replayEnd <= term)
          ? replayEnd - sc.critical[1] : null,
      }, censor);
  }

  // D3 / D4 / D5 / ACOUSTIC: duck-continue + bounded replay.
  // Two modelled timestamps (QA HIGH-2): confirm (duck only;
  // unit usually incomplete => eligibility abstains there)
  // and replay-scheduling (eligibility decided with observed
  // state truncated at that time, ring retained as of replay).
  const confirmAt = onset + R56.confirmMs;
  const quietEnd = end + R56.quietMs;
  const replayStart = Math.max(sc.segmentMs, quietEnd);
  const schedulingAt = replayStart;
  const acousticOpts = cand === "ACOUSTIC"
    ? { acoustic: true, acousticEligible: sc.acousticEligible,
        acousticBoundaryErrorMs: sc.acousticBoundaryErrorMs }
    : {};
  const observedAt = (nowMs: number) => ({
    nowMs, onsetMs: onset,
    contaminatedIntervals: ivIntersect(contaminated, [[0, nowMs]]),
    segmentMs: sc.segmentMs,
    critical: sc.critical, units: sc.units,
    ringIntervals: sc.ringIntervals,
    // Gap absorption is computed at scheduling from the
    // demonstrated schedule; the decision itself uses none.
    demonstratedGapMs: 0, revisionOk: sc.revisionOk,
  });
  if (term !== null && confirmAt >= term) {
    ev(onset, "onset"); ev(term, "terminated-no-intervention");
    return finish(noCreditAll, [], p0Completion, p0Completion, {
      decisionReason: "termination-before-confirm",
      confirmAtMs: confirmAt, schedulingAtMs: null,
      abstained: true, declined: true,
    });
  }
  const t0 = performance.now();
  const confirmDecision = decideBoundedReplay(
    observedAt(confirmAt), acousticOpts);
  ev(onset, "onset"); ev(confirmAt, "confirm-duck");
  if (term === null || end <= term) ev(end, "interruption-end");
  void confirmDecision; // provisional only; never eligibility
  if (term !== null && schedulingAt >= term) {
    ev(term, "terminated-no-intervention");
    return finish(noCreditAll, [], p0Completion, p0Completion, {
      decisionMs: performance.now() - t0,
      decisionReason: "termination-before-scheduling",
      confirmAtMs: confirmAt, schedulingAtMs: schedulingAt,
      abstained: true, declined: true,
    });
  }
  const decision = decideBoundedReplay(
    observedAt(schedulingAt), acousticOpts);
  const decisionMs = performance.now() - t0;
  if (decision.action !== "duck-replay" || !decision.replayInterval) {
    const abstained = decision.action === "abstain";
    return finish(noCreditAll, [], p0Completion, p0Completion, {
      decisionMs, eligible: false, intervened: false,
      declined: abstained, abstained,
      decisionReason: decision.reason,
      confirmAtMs: confirmAt, schedulingAtMs: schedulingAt,
      completeness: decision.completeness,
    });
  }
  const replay = decision.replayInterval;
  const replayDurRaw = replay[1] - replay[0];
  const rate = cand === "D5" ? (accelRate ?? 1.1) : 1;
  // Model only: pitch-preserving acceleration is NOT assumed
  // quality-equivalent to playbackRate; time compression only.
  const replayDur = replayDurRaw / rate;
  const replayEnd = replayStart + replayDur;
  const insertedBeforeDownstream = replayStart <= sc.segmentMs + 1e-9;
  // D4 (QA HIGH-1): absorb only demonstrated gaps starting
  // at/after the insertion point within the downstream
  // window, identical/overlapping gaps merged once. Upstream
  // gaps absorb nothing (D4 == D3 on old upstream fixtures).
  const absorbable = cand === "D4" && insertedBeforeDownstream
    ? absorbableGapMs(sc.downstreamGaps, replayStart,
        sc.downstreamMs)
    : 0;
  const accelSaving = cand === "D5"
    ? Math.min(sc.downstreamMs * (1 - 1 / rate), replayDur)
    : 0;
  const unabsorbed = Math.max(0, replayDur - absorbable - accelSaving);
  const predictedCompletionDelay = Math.max(0,
    Math.max(replayEnd,
      insertedBeforeDownstream
        ? sc.segmentMs + unabsorbed + sc.downstreamMs
        : p0Completion) - p0Completion);
  if (unabsorbed > R56.maxUnabsorbedMs ||
      predictedCompletionDelay > R56.maxUnabsorbedMs) {
    // Cap-declined: planned budget still reported (QA LOW-7).
    return finish(noCreditAll, [], p0Completion, p0Completion, {
      plannedDelayMs: decision.plannedDelayMs,
      decisionMs, eligible: true, declined: true, abstained: true,
      capDeclined: true,
      decisionReason: "cap-declined-at-scheduling",
      confirmAtMs: confirmAt, schedulingAtMs: schedulingAt,
      completeness: decision.completeness,
    });
  }
  ev(replayStart, "replay-start");
  const downstreamCompletion = insertedBeforeDownstream
    ? sc.segmentMs + unabsorbed + sc.downstreamMs
    : p0Completion;
  const completion = Math.max(downstreamCompletion, replayEnd);
  if (term === null || replayEnd <= term) {
    ev(replayEnd, "replay-complete");
  }
  if (term === null || completion <= term) ev(completion, "complete");
  else ev(term, "terminated-unfinished");
  // Replay credit only if it completes at/before termination
  // and is not itself overlapped by a later interruption.
  // Explicit intersection with ring retained as of replay.
  const replayContaminated = ivMeasure(ivIntersect(
    [[replayStart, replayEnd]],
    contaminated.filter(([a]) => a >= end))) > 0;
  const completedInTime = term === null || replayEnd <= term;
  const recoveredIvs = ivIntersect(
    ivIntersect([sc.critical], noCreditAll),
    ivIntersect(retainedRingAt(sc.ringIntervals, replayStart),
      [replay]));
  const creditIvs = completedInTime && !replayContaminated
    ? recoveredIvs : [];
  return finish(noCreditAll, creditIvs, completion,
    downstreamCompletion, {
      plannedDelayMs: decision.plannedDelayMs,
      decisionMs, eligible: true, intervened: true,
      decisionReason: decision.reason,
      confirmAtMs: confirmAt, schedulingAtMs: schedulingAt,
      completeness: decision.completeness,
      originalCriticalLatenessMs: completedInTime
        ? replayEnd - sc.critical[1] : null,
    });
}

export function simulateR56(
  sc: R56Scenario, cand: CandidateId,
  accelRate: number | null = null,
  defects: R56Defects = new R56Defects(),
): R56Result {
  return simulate(sc, cand, accelRate, defects);
}

/* ---------- evaluator: 400 = 10 categories x 40 ----------
 * 11 named categories reconciled: gaps-available and
 * gaps-unavailable merged into one "gaps" category (20/20).
 * Parameters randomized independently per scenario.
 * Gap fixtures are DOWNSTREAM of the insertion point
 * (segment end); ring fixtures are capacity-truncated
 * (4000 ms as of segment end). No cosmetic parameters. */
export const R56_CATEGORIES = [
  "clean", "brief-ack", "short-interruption",
  "long-interruption", "frequent-alternating",
  "critical-outside-overlap", "critical-inside-overlap",
  "gaps", "network-scheduling-impairments",
  "lifecycle-cancel-identity",
] as const;

export function rng56(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateScenarios(
  countPerCategory = 40, seed = 0x5600,
): R56Scenario[] {
  const R = rng56(seed);
  const out: R56Scenario[] = [];
  for (const cat of R56_CATEGORIES) {
    for (let i = 0; i < countPerCategory; i++) {
      const segmentMs = 2400 + R() * 2400;
      const downstreamMs = 1200 + R() * 1600;
      const critDur = 90 + R() * 130;
      const critStart = 400 + R() * (segmentMs - 900);
      const critical: Interval = [critStart, critStart + critDur];
      // Supported unit: usually the critical unit itself
      // (sometimes over-budget / unsupported => abstain).
      const unitPad = R() * 30;
      const overBudget = R() < 0.18;
      const units: SupportedUnit[] = [{
        id: "u-critical",
        startMs: Math.max(0, critStart - unitPad),
        endMs: critStart + critDur + (overBudget ? 220 : R() * 30),
        supported: R() >= 0.08,
      }, {
        id: "u-other", startMs: 0, endMs: 300, supported: true,
      }];
      let interruptions: R56Scenario["interruptions"] = [];
      let gaps: R56Scenario["downstreamGaps"] = [];
      let terminationMs: number | null = null;
      let revisionOk = true;
      // Ring fixture already capacity-truncated as of
      // segment end; eligibility re-evicts as of replay time.
      let ring: Interval[] = [[
        Math.max(0, segmentMs - R56.ringCapacityMs), segmentMs]];
      const onsetInCrit = critStart + R() * critDur * 0.6;
      switch (cat) {
        case "clean": break;
        case "brief-ack":
          interruptions = [{ onsetMs: onsetInCrit,
            durationMs: 80 + R() * 220 }]; break;
        case "short-interruption":
          interruptions = [{ onsetMs: onsetInCrit,
            durationMs: 300 + R() * 500 }]; break;
        case "long-interruption":
          interruptions = [{ onsetMs: onsetInCrit,
            durationMs: 1200 + R() * 2200 }]; break;
        case "frequent-alternating": {
          let t = Math.max(0, critStart - 200);
          for (let k = 0; k < 3 + Math.floor(R() * 3); k++) {
            interruptions.push({ onsetMs: t,
              durationMs: 150 + R() * 350 });
            t += 500 + R() * 500;
          }
          break;
        }
        case "critical-outside-overlap":
          interruptions = R() < 0.5
            ? [{ onsetMs: Math.max(0, critStart - 900),
                durationMs: 300 + R() * 300 }]
            : [{ onsetMs: critStart + critDur + 200 + R() * 400,
                durationMs: 300 + R() * 600 }];
          break;
        case "critical-inside-overlap":
          interruptions = [{ onsetMs: critStart - R() * 100,
            durationMs: critDur + 200 + R() * 800 }]; break;
        case "gaps": {
          interruptions = [{ onsetMs: onsetInCrit,
            durationMs: 400 + R() * 700 }];
          const avail = i % 2 === 0; // 20 available / 20 not
          // Downstream of insertion (segment end), inside
          // the downstream window (QA HIGH-1 regeneration).
          gaps = [{ startMs: segmentMs +
              R() * Math.max(0, downstreamMs - 300),
            durationMs: 80 + R() * 220, demonstrated: avail }];
          break;
        }
        case "network-scheduling-impairments": {
          interruptions = [{ onsetMs: onsetInCrit,
            durationMs: 400 + R() * 900 }];
          // Ring holes / eviction / discontinuity.
          const holeAt = critStart + R() * critDur;
          ring = (R() < 0.5
            ? [[Math.max(0, segmentMs - R56.ringCapacityMs), holeAt],
               [holeAt + 40 + R() * 120, segmentMs]]
            : [[critStart + 30 + R() * 80, segmentMs]]
          ).filter(([x, y]) => y > x) as unknown as Interval[];
          break;
        }
        case "lifecycle-cancel-identity": {
          interruptions = [{ onsetMs: onsetInCrit,
            durationMs: 400 + R() * 900 }];
          if (R() < 0.5) {
            terminationMs = segmentMs + R() * downstreamMs;
          } else revisionOk = false;
          break;
        }
      }
      out.push({
        id: `${cat}-${i}`, category: cat, segmentMs,
        downstreamMs, critical, units, interruptions,
        ringIntervals: ring, downstreamGaps: gaps,
        terminationMs, revisionOk,
        acousticEligible: R() >= 0.35,
        acousticBoundaryErrorMs: Math.round((R() - 0.3) * 120),
      });
    }
  }
  return out;
}

export interface CandidateSummary {
  candidate: CandidateId;
  accelRate: number | null;
  scenarios: number;
  criticalMs: number;
  missedCriticalMs: number;
  missedPctOfCritical: number;
  fullyClean: number;
  /** Eligibility denominator labelled (QA LOW-7): pct of all
   * scenarios AND pct of the contaminated-critical subset. */
  eligibleCount: number;
  eligibilityDenominator: number;
  eligibilityPct: number;
  contaminatedScenarios: number;
  eligibleContaminatedCount: number;
  eligibilityPctContaminated: number;
  interventions: number;
  declined: number;
  capDeclined: number;
  capDeclinedPlannedP95Ms: number;
  unresolved: number;
  unfinished: number;
  plannedP95Ms: number;
  decisionP95Ms: number;
  addedInitialP95Ms: number;
  downstreamP95Ms: number;
  completionP95Ms: number;
  completionP95InterruptedMs: number;
  completionP95IntervenedMs: number;
  originalLatenessP95Ms: number | null;
  cleanMissedMs: number;
  cleanCompletionP95Ms: number;
}
const p95 = (a: number[]) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))];
};
export function summarize(
  scenarios: readonly R56Scenario[], cand: CandidateId,
  accelRate: number | null = null,
  defects: R56Defects = new R56Defects(),
): CandidateSummary {
  const rs = scenarios.map((sc) => simulate(sc, cand, accelRate, defects));
  const crit = rs.reduce((a, r) => a + r.criticalMs, 0);
  const missed = rs.reduce((a, r) => a + r.missedCriticalMs, 0);
  const clean = rs.filter((r) => !r.interrupted);
  const intr = rs.filter((r) => r.interrupted);
  const lat = rs.map((r) => r.originalCriticalLatenessMs)
    .filter((x): x is number => x !== null);
  return {
    candidate: cand, accelRate, scenarios: rs.length,
    criticalMs: Math.round(crit),
    missedCriticalMs: Math.round(missed),
    missedPctOfCritical: crit ? (100 * missed) / crit : 0,
    fullyClean: rs.filter((r) => r.fullyClean).length,
    eligibleCount: rs.filter((r) => r.eligible).length,
    eligibilityDenominator: rs.length,
    eligibilityPct: rs.length
      ? (100 * rs.filter((r) => r.eligible).length) / rs.length : 0,
    contaminatedScenarios:
      rs.filter((r) => r.contaminatedCriticalMs > 0).length,
    eligibleContaminatedCount: rs.filter(
      (r) => r.eligible && r.contaminatedCriticalMs > 0).length,
    eligibilityPctContaminated: (() => {
      const sub = rs.filter((r) => r.contaminatedCriticalMs > 0);
      return sub.length
        ? (100 * sub.filter((r) => r.eligible).length) / sub.length
        : 0;
    })(),
    interventions: rs.filter((r) => r.intervened).length,
    declined: rs.filter((r) => r.declined).length,
    capDeclined: rs.filter((r) => r.capDeclined).length,
    capDeclinedPlannedP95Ms: Math.round(p95(
      rs.filter((r) => r.capDeclined).map((r) => r.plannedDelayMs))),
    // Unique per-scenario count (each result is 0/1).
    unresolved: rs.filter((r) => r.unresolved > 0).length,
    unfinished: rs.filter((r) => r.unfinishedAtTermination).length,
    plannedP95Ms: Math.round(p95(rs.map((r) => r.plannedDelayMs))),
    decisionP95Ms: p95(rs.map((r) => r.decisionMs)),
    addedInitialP95Ms: Math.round(p95(rs.map((r) => r.addedInitialLatencyMs))),
    downstreamP95Ms: Math.round(p95(rs.map((r) => r.downstreamDelayMs))),
    completionP95Ms: Math.round(p95(rs.map((r) => r.completionDelayMs))),
    completionP95InterruptedMs: Math.round(
      p95(intr.map((r) => r.completionDelayMs))),
    completionP95IntervenedMs: Math.round(p95(
      rs.filter((r) => r.intervened)
        .map((r) => r.completionDelayMs))),
    originalLatenessP95Ms: lat.length ? Math.round(p95(lat)) : null,
    cleanMissedMs: Math.round(
      clean.reduce((a, r) => a + r.missedCriticalMs, 0)),
    cleanCompletionP95Ms: Math.round(
      p95(clean.map((r) => r.completionDelayMs))),
  };
}

export interface Qualification {
  candidate: CandidateId;
  relMissedCutPct: number;
  absMissedCutPp: number;
  completionP95Ms: number;
  criticalCorruption: number;
  cleanRegression: boolean;
  pass: boolean;
  reasons: string[];
}
export function qualify(
  base: CandidateSummary, cand: CandidateSummary,
  criticalCorruption = 0,
): Qualification {
  const rel = base.missedCriticalMs > 0
    ? (100 * (base.missedCriticalMs - cand.missedCriticalMs)) /
      base.missedCriticalMs : 0;
  const absPp = base.missedPctOfCritical - cand.missedPctOfCritical;
  const cleanRegression =
    cand.cleanMissedMs > base.cleanMissedMs ||
    cand.cleanCompletionP95Ms > base.cleanCompletionP95Ms + 1;
  const reasons: string[] = [];
  if (rel < 20) reasons.push(`rel cut ${rel.toFixed(1)}% < 20%`);
  if (absPp < 3) reasons.push(`abs cut ${absPp.toFixed(2)}pp < 3pp`);
  if (cand.completionP95Ms > 300) {
    reasons.push(`completion p95 ${cand.completionP95Ms} > 300`);
  }
  if (criticalCorruption !== 0) reasons.push("critical corruption != 0");
  if (cleanRegression) reasons.push("clean regression");
  return {
    candidate: cand.candidate, relMissedCutPct: rel,
    absMissedCutPp: absPp, completionP95Ms: cand.completionP95Ms,
    criticalCorruption, cleanRegression,
    pass: reasons.length === 0, reasons,
  };
}

/* ---------- passive live observer (records, never acts) ----------
 * Scope: CallLiveSession playback path only (?jtce=1).
 * Attempt IDs are real and unique per scheduled chunk attempt
 * (allocated in playAudio, one per AudioBufferSourceNode).
 * The rendered-tap quantum that reaches the chunk end frame
 * emits one "rendered-ack" for that exact attempt; no ack is
 * claimed when the tap is absent. stopPlayback destructively
 * clears queues, so its class is labelled destructive-clear,
 * never temporary-recovery. All maps are bounded/evicted. */
export type StopClass =
  | "interrupt-destructive-clear"
  | "terminal-destructive-clear";
export interface DelayObservation {
  kind:
    | "pcm-received" | "scheduled" | "rendered-tap"
    | "rendered-ack" | "queued-speech-play" | "stop-playback"
    | "local-speech-onset" | "local-speech-quiet";
  monoMs: number;
  /** 24 kHz native PCM coordinates (separate from graph). */
  nativeStartSample?: number;
  nativeSamples?: number;
  nativeRate?: number;
  /** AudioContext graph frames (separate coordinate space). */
  graphStartFrame?: number;
  graphFrames?: number;
  graphRate?: number;
  segmentId?: string;
  attemptId?: string;
  stopClass?: StopClass;
  sourcePresent?: boolean;
  sourceNonZeroFrames?: number;
  queueDepth?: number;
}
/** Bounded metadata-only ring descriptors. No audio retained,
 * no intervention executed, no queue reset ever issued. */
export class PassiveDelayObserver {
  readonly defects = new R56Defects();
  private ring: DelayObservation[] = [];
  private attempts = new Map<string, string>(); // attemptId->segmentId
  private acked = new Set<string>();
  potentialInterventions = 0;
  executedInterventions = 0;
  renderedAcks = 0;
  constructor(
    readonly enabled: boolean,
    readonly capacity = 500,
  ) {}
  private evictBounded(): void {
    while (this.attempts.size > this.capacity) {
      const oldest = this.attempts.keys().next().value;
      if (oldest === undefined) break;
      this.attempts.delete(oldest);
      this.acked.delete(oldest);
    }
    while (this.acked.size > this.capacity) {
      const oldest = this.acked.values().next().value;
      if (oldest === undefined) break;
      this.acked.delete(oldest);
    }
  }
  record(obs: DelayObservation): void {
    if (!this.enabled) return;
    if (obs.kind === "local-speech-onset") {
      this.potentialInterventions++; // recorded, NOT executed
    }
    if (obs.kind === "rendered-ack") {
      // Ack wired from the rendered-tap path (exact attempt).
      if (obs.attemptId && obs.segmentId &&
          this.ack(obs.attemptId, obs.segmentId,
            obs.sourcePresent === true,
            obs.sourceNonZeroFrames ?? 0)) {
        this.renderedAcks++;
      }
    } else if (obs.attemptId && obs.segmentId) {
      const prev = this.attempts.get(obs.attemptId);
      if (prev && prev !== obs.segmentId) {
        this.defects.ambiguousAck++;
        return; // reject ambiguous identity
      }
      this.attempts.set(obs.attemptId, obs.segmentId);
      this.evictBounded();
    }
    this.ring.push(obs);
    if (this.ring.length > this.capacity) {
      this.ring.splice(0, this.ring.length - this.capacity);
    }
  }
  /** Exact attempt identity: stale/duplicate/ambiguous acks
   * are rejected and counted, never credited. Legit silence
   * (source present, zero nonzero frames) is distinguished
   * from absent input (sourcePresent=false). Evicted attempts
   * ack as stale (bounded memory, honest). */
  ack(attemptId: string, segmentId: string,
    sourcePresent: boolean, sourceNonZeroFrames: number): boolean {
    if (!this.enabled) return false;
    if (this.attempts.get(attemptId) !== segmentId) {
      this.defects.staleAck++;
      return false;
    }
    if (this.acked.has(attemptId)) {
      this.defects.duplicateAck++;
      return false;
    }
    if (!sourcePresent) {
      this.defects.unexplainedSampleLoss++;
      return false;
    }
    void sourceNonZeroFrames; // 0 = legit silence, still acked
    this.acked.add(attemptId);
    this.evictBounded();
    return true;
  }
  snapshot() {
    return {
      enabled: this.enabled,
      observations: this.ring.length,
      capacity: this.capacity,
      attemptsTracked: this.attempts.size,
      ackedTracked: this.acked.size,
      renderedAcks: this.renderedAcks,
      potentialInterventions: this.potentialInterventions,
      executedInterventions: this.executedInterventions,
      retainedAudioBytes: 0,
      defects: { ...this.defects },
      recent: this.ring.slice(-20),
    };
  }
}
/** stopPlayback always destructively clears pending/queued
 * audio; label it as such, never temporary-recovery. */
export function classifyStop(
  reason: string | null | undefined,
): StopClass {
  return reason === "interrupt"
    ? "interrupt-destructive-clear"
    : "terminal-destructive-clear";
}
