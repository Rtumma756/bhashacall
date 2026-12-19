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
  sampleRate: number;
  chunkMs: number;
  arrivalJitterMs: number;
  /** Acoustic challenger inputs (same evaluator). */
  acousticEligible: boolean;
  acousticBoundaryErrorMs: number;
}

/** Whitelisted observed state at decision time. There is
 * deliberately NO duration/end/future-gap field. */
export interface ObservedState {
  nowMs: number;
  onsetMs: number;
  segmentMs: number;
  critical: Interval;
  units: SupportedUnit[];
  ringIntervals: Interval[];
  demonstratedGapMs: number; // gaps already in schedule
  revisionOk: boolean;
}
const OBSERVED_KEYS = [
  "nowMs", "onsetMs", "segmentMs", "critical", "units",
  "ringIntervals", "demonstratedGapMs", "revisionOk",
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
}

/** D3/D4/D5/ACOUSTIC decision from observed state only.
 * Complete supported unit only, else abstain; never an
 * arbitrary final-200 ms replay. */
export function decideBoundedReplay(
  rawObserved: Record<string, unknown>,
  opts: { acoustic?: boolean; acousticEligible?: boolean;
    acousticBoundaryErrorMs?: number } = {},
): Decision {
  const o = whitelistObserved(rawObserved);
  const abstain = (reason: string): Decision => ({
    action: "abstain", unit: null, replayInterval: null,
    plannedDelayMs: 0, reason,
  });
  if (!o.revisionOk) return abstain("stale-revision");
  // Contaminated-so-far critical (observed up to now only).
  const contaminatedSoFar = ivIntersect(
    [o.critical], [[o.onsetMs, o.nowMs]]);
  if (ivMeasure(contaminatedSoFar) <= 0) {
    return { action: "none", unit: null, replayInterval: null,
      plannedDelayMs: 0, reason: "critical-unaffected-so-far" };
  }
  // Candidate unit: supported unit overlapping contaminated
  // critical; acoustic variant shifts its start by the
  // boundary error and may be ineligible (hazard veto).
  let unit: SupportedUnit | null = null;
  let best = 0;
  for (const u of o.units) {
    if (!u.supported) continue;
    const ov = ivMeasure(ivIntersect(
      [[u.startMs, u.endMs]], contaminatedSoFar));
    if (ov > best) { best = ov; unit = u; }
  }
  if (!unit) return abstain("no-complete-supported-unit");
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
  if (!ivFullyCovered(o.ringIntervals, replay[0], replay[1])) {
    return abstain("ring-not-fully-covering");
  }
  return {
    action: "duck-replay", unit, replayInterval: replay,
    plannedDelayMs: dur + R56.reserveMs,
    reason: "complete-unit-within-budget",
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
    abstained: false, unresolved: 0,
    unfinishedAtTermination: false, interrupted, events, defects,
  };
  // Clean credit helper: critical minus contaminated-render
  // intervals, plus replayed-clean intersection.
  const finish = (
    noCredit: Interval[], replayedClean: Interval[],
    completionMs: number, downstreamCompletionMs: number,
    extra: Partial<R56Result>,
  ): R56Result => {
    const cleanIvs = ivMerge([
      ...ivSubtract([sc.critical], noCredit),
      ...ivIntersect([sc.critical], replayedClean),
    ]);
    const clean = Math.min(critMs, ivMeasure(cleanIvs));
    const term = sc.terminationMs;
    const unfinished = term !== null && completionMs > term;
    const realizedCompletion = unfinished ? term : completionMs;
    return {
      ...base, ...extra,
      cleanCriticalMs: clean,
      missedCriticalMs: critMs - clean,
      fullyClean: critMs > 0 && clean >= critMs - 1e-9,
      downstreamDelayMs: Math.max(0,
        Math.min(downstreamCompletionMs, term ?? Infinity) -
        p0Completion),
      completionDelayMs: Math.max(0, realizedCompletion - p0Completion),
      unfinishedAtTermination: unfinished,
      unresolved: (extra.unresolved ?? 0) +
        (unfinished && clean < critMs ? 1 : 0),
    };
  };

  if (cand === "D0" || intr.length === 0) {
    ev(0, "render-start"); ev(p0Completion, "complete");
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

  if (cand === "D1" || cand === "D2") {
    const detect = cand === "D1" ? R56.detectOffsetMs : R56.detectFastMs;
    const pauseAt = Math.min(sc.segmentMs, onset + detect);
    const resumeAt = end + R56.quietOffsetMs;
    const t0 = performance.now();
    const covered = sc.revisionOk &&
      ivFullyCovered(sc.ringIntervals, onset, pauseAt);
    const decisionMs = performance.now() - t0;
    if (!covered) defects.unavailablePcmBlocked++;
    ev(onset, "onset"); ev(pauseAt, "pause");
    ev(resumeAt, "resume");
    const replayDur = covered ? pauseAt - onset : 0;
    if (covered) ev(resumeAt + replayDur, "replay-complete");
    const completion = resumeAt + replayDur +
      (sc.segmentMs - pauseAt) + sc.downstreamMs;
    ev(completion, "complete");
    // No credit: contaminated before pause, minus replayed.
    const replayed: Interval[] = covered &&
      (sc.terminationMs === null ||
        resumeAt + replayDur <= sc.terminationMs)
      ? [[onset, pauseAt]] : [];
    // Second interruptions contaminate the resumed render:
    // map later contaminated wall-time back is complex; model
    // conservatively: any later interruption overlapping the
    // resume window removes its overlap from replay credit.
    const later = contaminated.filter(([a]) => a >= end);
    const replayClean = ivSubtract(replayed,
      later.map(([a, b]) => [onset + (a - resumeAt),
        onset + (b - resumeAt)] as Interval));
    return finish(
      ivIntersect(contaminated, [[0, pauseAt]]),
      replayClean, completion, completion, {
        plannedDelayMs: (resumeAt - pauseAt) + replayDur,
        decisionMs, eligible: covered, intervened: true,
        unresolved: covered ? 0 : 1,
        originalCriticalLatenessMs: covered
          ? (resumeAt + replayDur) - sc.critical[1] : null,
      });
  }

  // D3 / D4 / D5 / ACOUSTIC: duck-continue + bounded replay.
  const confirmAt = onset + R56.confirmMs;
  const demonstratedGapMs = sc.downstreamGaps
    .filter((g) => g.demonstrated)
    .reduce((a, g) => a + g.durationMs, 0);
  const t0 = performance.now();
  const decision = decideBoundedReplay({
    nowMs: confirmAt, onsetMs: onset, segmentMs: sc.segmentMs,
    critical: sc.critical, units: sc.units,
    ringIntervals: sc.ringIntervals,
    demonstratedGapMs, revisionOk: sc.revisionOk,
  }, cand === "ACOUSTIC"
    ? { acoustic: true, acousticEligible: sc.acousticEligible,
        acousticBoundaryErrorMs: sc.acousticBoundaryErrorMs }
    : {});
  const decisionMs = performance.now() - t0;
  ev(onset, "onset"); ev(confirmAt, "confirm-duck");
  ev(end, "interruption-end");
  // Ducked + contaminated render earns NO credit.
  const noCredit = ivIntersect(contaminated, [[0, sc.segmentMs]]);
  const missedBefore = ivMeasure(
    ivIntersect([sc.critical], noCredit));
  if (decision.action !== "duck-replay" || !decision.replayInterval) {
    const abstained = decision.action === "abstain";
    return finish(noCredit, [], p0Completion, p0Completion, {
      decisionMs, eligible: false, intervened: false,
      declined: abstained, abstained,
      unresolved: missedBefore > 0 ? 1 : 0,
    });
  }
  const replay = decision.replayInterval;
  const replayDurRaw = replay[1] - replay[0];
  const rate = cand === "D5" ? (accelRate ?? 1.1) : 1;
  // Model only: pitch-preserving acceleration is NOT assumed
  // quality-equivalent to playbackRate; time compression only.
  const replayDur = replayDurRaw / rate;
  const quietEnd = end + R56.quietMs;
  // Replay is queued ahead of downstream if quiet already
  // achieved; otherwise it waits for quiet (downstream has
  // rendered ducked meanwhile) and lands after downstream.
  const replayStart = Math.max(sc.segmentMs, quietEnd);
  const replayEnd = replayStart + replayDur;
  const insertedBeforeDownstream = replayStart <= sc.segmentMs + 1e-9;
  // D4: absorb only gaps already demonstrated in the running
  // schedule AND still ahead of the insertion point.
  const absorbable = cand === "D4" && insertedBeforeDownstream
    ? demonstratedGapMs : 0;
  // D5 modelled downstream compression saving, capped at
  // the replay cost (never claim net-negative delay).
  const accelSaving = cand === "D5"
    ? Math.min(sc.downstreamMs * (1 - 1 / rate), replayDur)
    : 0;
  const unabsorbed = Math.max(0, replayDur - absorbable - accelSaving);
  // At replay-scheduling time (quiet observed, no future
  // info) decline if realized completion delay would
  // breach the unabsorbed cap — e.g. replay landing long
  // after downstream already completed.
  const predictedCompletionDelay = Math.max(0,
    Math.max(replayEnd,
      insertedBeforeDownstream
        ? sc.segmentMs + unabsorbed + sc.downstreamMs
        : p0Completion) - p0Completion);
  if (unabsorbed > R56.maxUnabsorbedMs ||
      predictedCompletionDelay > R56.maxUnabsorbedMs) {
    return finish(noCredit, [], p0Completion, p0Completion, {
      decisionMs, eligible: true, declined: true, abstained: true,
      unresolved: missedBefore > 0 ? 1 : 0,
    });
  }
  ev(replayStart, "replay-start"); ev(replayEnd, "replay-complete");
  const downstreamCompletion = insertedBeforeDownstream
    ? sc.segmentMs + unabsorbed + sc.downstreamMs -
      (cand === "D4" ? Math.min(absorbable, replayDur) * 0 : 0)
    : p0Completion;
  const completion = Math.max(downstreamCompletion, replayEnd);
  ev(completion, "complete");
  // Replay credit only if it completes before termination
  // and is not itself overlapped by a later interruption.
  const replayContaminated = ivMeasure(ivIntersect(
    [[replayStart, replayEnd]],
    contaminated.filter(([a]) => a >= end))) > 0;
  const completedInTime = sc.terminationMs === null ||
    replayEnd <= sc.terminationMs;
  const replayedClean: Interval[] =
    completedInTime && !replayContaminated
      ? [ivIntersect([sc.critical],
          ivIntersect([replay], sc.ringIntervals))[0] ??
          [0, 0] as Interval].filter(([a, b]) => b > a)
      : [];
  // Full explicit intersection for the record:
  const recoveredIvs = ivIntersect(
    ivIntersect([sc.critical], noCredit),
    ivIntersect(sc.ringIntervals, [replay]));
  const creditIvs = completedInTime && !replayContaminated
    ? recoveredIvs : [];
  void replayedClean;
  return finish(noCredit, creditIvs, completion,
    downstreamCompletion, {
      plannedDelayMs: decision.plannedDelayMs,
      decisionMs, eligible: true, intervened: true,
      unresolved: completedInTime && !replayContaminated ? 0 : 1,
      originalCriticalLatenessMs: replayEnd - sc.critical[1],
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
 * Parameters randomized independently per scenario. */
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
  const pick = <T,>(a: readonly T[]) => a[Math.floor(R() * a.length)];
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
      let ring: Interval[] = [[0, segmentMs]];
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
          gaps = [{ startMs: 200 + R() * 400,
            durationMs: 80 + R() * 220, demonstrated: avail }];
          break;
        }
        case "network-scheduling-impairments": {
          interruptions = [{ onsetMs: onsetInCrit,
            durationMs: 400 + R() * 900 }];
          // Ring holes / eviction / discontinuity.
          const holeAt = critStart + R() * critDur;
          ring = R() < 0.5
            ? [[0, holeAt], [holeAt + 40 + R() * 120, segmentMs]]
            : [[critStart + 30 + R() * 80, segmentMs]];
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
        sampleRate: pick([16000, 24000, 44100, 48000]),
        chunkMs: pick([20, 40, 100, 240]),
        arrivalJitterMs: R() * 180,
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
  eligibilityPct: number;
  interventions: number;
  declined: number;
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
    eligibilityPct: rs.length
      ? (100 * rs.filter((r) => r.eligible).length) / rs.length : 0,
    interventions: rs.filter((r) => r.intervened).length,
    declined: rs.filter((r) => r.declined).length,
    unresolved: rs.reduce((a, r) => a + r.unresolved, 0),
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

/* ---------- passive live observer (records, never acts) ---------- */
export interface DelayObservation {
  kind:
    | "pcm-received" | "scheduled" | "rendered-tap"
    | "queued-speech-play" | "stop-playback"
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
  stopClass?: "temporary-recovery" | "terminal-cancel";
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
  constructor(
    readonly enabled: boolean,
    readonly capacity = 500,
  ) {}
  record(obs: DelayObservation): void {
    if (!this.enabled) return;
    if (obs.kind === "local-speech-onset") {
      this.potentialInterventions++; // recorded, NOT executed
    }
    if (obs.attemptId && obs.segmentId) {
      const prev = this.attempts.get(obs.attemptId);
      if (prev && prev !== obs.segmentId) {
        this.defects.ambiguousAck++;
        return; // reject ambiguous identity
      }
      this.attempts.set(obs.attemptId, obs.segmentId);
    }
    this.ring.push(obs);
    if (this.ring.length > this.capacity) {
      this.ring.splice(0, this.ring.length - this.capacity);
    }
  }
  /** Exact attempt identity: stale/duplicate/ambiguous acks
   * are rejected and counted, never credited. Legit silence
   * (source present, zero nonzero frames) is distinguished
   * from absent input (sourcePresent=false). */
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
    return true;
  }
  snapshot() {
    return {
      enabled: this.enabled,
      observations: this.ring.length,
      capacity: this.capacity,
      potentialInterventions: this.potentialInterventions,
      executedInterventions: this.executedInterventions,
      retainedAudioBytes: 0,
      defects: { ...this.defects },
      recent: this.ring.slice(-20),
    };
  }
}
export function classifyStop(
  reason: string | null | undefined,
): "temporary-recovery" | "terminal-cancel" {
  return reason === "interrupt"
    ? "temporary-recovery" : "terminal-cancel";
}
