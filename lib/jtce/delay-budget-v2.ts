/**
 * JTCE-R5.7A — D7/D8/D9/D6 delay-budget variants (simulation
 * only; active recovery DISABLED, zero provider calls, no
 * persisted audio/transcripts, free only, production untouched).
 * Reuses the R5.6 evaluator scenarios unchanged — no fixture
 * tuning to pass. Mechanical eligibility != semantic
 * eligibility; simulation != live/heard/human benefit.
 *
 * D7 dynamic complete-unit budget:
 *   budget = min(prespecified cap, 175 + demonstrated
 *   downstream slack), slack = demonstrated downstream gaps
 *   absorbable at the insertion point (future/hoped gaps never
 *   count). Caps 175/200/225/250 are prespecified variants.
 *   Selection rule (prespecified, in code): choose the cap on
 *   DEV seeds only (57001–57010) maximizing pooled relative
 *   missed-critical cut subject to completion p95 <= 300 and
 *   corruption 0, ties to the smallest cap; evaluate the chosen
 *   cap on HELD-OUT seeds (57011–57030). The winner is never
 *   selected on the final evaluation set.
 * D8 earliest safe recovery opportunity: replay scheduled at
 *   the earliest safe point — minimal quiet+confirm (50 ms
 *   after interruption end) and complete-unit availability,
 *   whichever is later (event-driven; eligibility re-decided
 *   at scheduling time with state truncated there) — instead
 *   of waiting for segment end. Targets original lateness
 *   p95 (R5.6 D4: 3226 ms) provisional <= 1500 ms.
 * D9 meaningful subunits: EXPLORATORY ONLY, labelled, not a
 *   qualification candidate.
 * D6 clarification shadow: frequency/eligibility estimated
 *   only; never activated or executed (executed = 0 always).
 *
 * SUCCESS (unified, ALL candidates D3/D4/D7/D8/D9): intervened
 * AND finished (not unfinished at termination) AND missed
 * critical strictly below the matched D0 scenario. The
 * earlier v2-only definition (any recovered credit) is
 * retired; D8 success under the unified definition fails
 * the >=95% gate — reported corrected, not tuned.
 */
import {
  R56, absorbableGapMs, generateScenarios, ivIntersect,
  ivMeasure, ivMerge, ivSubtract, retainedRingAt, rng56,
  simulateR56, summarize,
  type CandidateSummary, type Interval, type R56Scenario,
} from "./delay-recovery";
import { mapDeclineReasons, type DeclineCode } from "./observer";

export const R57_SEEDS: readonly number[] = Array.from(
  { length: 30 }, (_, i) => 57001 + i);
export const R57_DEV_SEEDS: readonly number[] = R57_SEEDS.slice(0, 10);
export const R57_HELDOUT_SEEDS: readonly number[] = R57_SEEDS.slice(10);
export const D7_CAPS: readonly number[] = [175, 200, 225, 250];
export const D8_QUIET_CONFIRM_MS = 50;
export const R57_GATES = Object.freeze({
  relCutPctMin: 20,
  absCutPpMin: 3,
  p95MaxMs: 300,
  latenessP95MaxMs: 1500, // provisional
  corruptionMax: 0,
  cleanRegressionPpMax: 1,
  attemptedEligibleSuccessMinPct: 95,
  seedQualifyMin: 27, // of 30 precommitted seeds
});

export interface V2Config {
  id: string;
  capMs: number;
  dynamicSlack?: boolean;
  earliest?: boolean;
  subunit?: boolean;
  gapAbsorb?: boolean;
  exploratory?: boolean;
}
export const d7Config = (capMs: number): V2Config => ({
  id: `D7@${capMs}`, capMs, dynamicSlack: true, gapAbsorb: true,
});
export const D8_CONFIG: V2Config = {
  id: "D8", capMs: R56.replayBudgetMs, earliest: true, gapAbsorb: true,
};
export const D9_CONFIG: V2Config = {
  id: "D9-exploratory", capMs: R56.replayBudgetMs,
  subunit: true, exploratory: true,
};
/** Internal equivalence config: must reproduce R5.6 D3 exactly. */
export const D3_EQUIV_CONFIG: V2Config = {
  id: "D3-equivalent", capMs: R56.replayBudgetMs,
};

export interface V2Result {
  candidate: string;
  exploratory: boolean;
  criticalMs: number;
  missedCriticalMs: number;
  contaminatedCriticalMs: number;
  eligible: boolean;
  intervened: boolean;
  declined: boolean;
  capDeclined: boolean;
  success: boolean;
  corruption: number;
  completionDelayMs: number;
  downstreamDelayMs: number;
  intervenedDelayMs: number | null;
  originalLatenessMs: number | null;
  plannedDelayMs: number;
  budgetMs: number;
  slackMs: number;
  replayStartMs: number | null;
  schedulingAtMs: number | null;
  confirmAtMs: number | null;
  decisionReason: string;
  declineReasons: string[];
  declineCodes: DeclineCode[];
  primaryDecline: DeclineCode | null;
  interrupted: boolean;
  cleanScenario: boolean;
  unresolved: number;
  unfinished: boolean;
}

export function simulateV2(sc: R56Scenario, cfg: V2Config): V2Result {
  const critMs = Math.max(0, sc.critical[1] - sc.critical[0]);
  const p0Completion = sc.segmentMs + sc.downstreamMs;
  const intr = sc.interruptions.filter((i) => i.durationMs > 0)
    .sort((a, b) => a.onsetMs - b.onsetMs);
  const contaminated: Interval[] = ivMerge(intr.map(
    (i) => [i.onsetMs, i.onsetMs + i.durationMs] as Interval));
  const contaminatedCriticalMs = ivMeasure(
    ivIntersect([sc.critical], contaminated));
  const interrupted = ivMeasure(ivIntersect(
    [[0, sc.segmentMs]], contaminated)) > 0;
  const term = sc.terminationMs;
  const base: V2Result = {
    candidate: cfg.id, exploratory: cfg.exploratory === true,
    criticalMs: critMs, missedCriticalMs: 0,
    contaminatedCriticalMs, eligible: false, intervened: false,
    declined: false, capDeclined: false, success: false,
    corruption: 0, completionDelayMs: 0, downstreamDelayMs: 0,
    intervenedDelayMs: null, originalLatenessMs: null,
    plannedDelayMs: 0,
    budgetMs: cfg.dynamicSlack ? R56.replayBudgetMs : cfg.capMs,
    slackMs: 0,
    replayStartMs: null, schedulingAtMs: null, confirmAtMs: null,
    decisionReason: "none", declineReasons: [], declineCodes: [],
    primaryDecline: null, interrupted,
    cleanScenario: !interrupted, unresolved: 0, unfinished: false,
  };
  const finish = (
    credit: Interval[], completionMs: number,
    downstreamCompletionMs: number, extra: Partial<V2Result>,
  ): V2Result => {
    const noCredit = ivIntersect(contaminated, [[0, sc.segmentMs]]);
    const originalClean = ivIntersect(
      ivSubtract([sc.critical], noCredit),
      [[0, term ?? Infinity]]);
    const clean = Math.min(critMs, ivMeasure(ivMerge([
      ...originalClean,
      ...ivIntersect([sc.critical], credit),
    ])));
    const missed = critMs - clean;
    const unfinished = term !== null && completionMs > term;
    const realized = unfinished ? term : completionMs;
    const completionDelayMs = Math.max(0, realized - p0Completion);
    // Unified success: intervened + finished + missed below
    // matched D0 (same definition as adaptR56 D3/D4).
    const success = extra.intervened === true && !unfinished &&
      missed < simulateR56(sc, "D0").missedCriticalMs - 1e-9;
    return {
      ...base, ...extra,
      success,
      missedCriticalMs: missed,
      completionDelayMs,
      downstreamDelayMs: Math.max(0,
        Math.min(downstreamCompletionMs, term ?? Infinity) -
        p0Completion),
      intervenedDelayMs: extra.intervened ? completionDelayMs : null,
      unfinished,
      unresolved: missed > 1e-9 ? 1 : 0,
    };
  };
  if (intr.length === 0) {
    return finish([], p0Completion, p0Completion, {});
  }
  const first = intr.find((i) => ivMeasure(ivIntersect(
    [sc.critical], [[i.onsetMs, i.onsetMs + R56.confirmMs]])) > 0)
    ?? intr[0];
  const onset = first.onsetMs;
  const end = onset + first.durationMs;
  const confirmAt = onset + R56.confirmMs;

  // Scheduling point. D8: earliest safe (minimal quiet+confirm
  // and complete-unit availability); others: segment end /
  // quiet end, exactly as R5.6 D3.
  let schedulingAt = Math.max(sc.segmentMs, end + R56.quietMs);
  if (cfg.earliest) {
    const candidate = end + D8_QUIET_CONFIRM_MS;
    const overlapping = sc.units.filter((u) => u.supported &&
      ivMeasure(ivIntersect([[u.startMs, u.endMs]],
        ivIntersect([sc.critical], contaminated))) > 0);
    const unitEnd = overlapping.length
      ? Math.min(...overlapping.map((u) => u.endMs)) : candidate;
    schedulingAt = Math.max(candidate, unitEnd);
  }
  const replayStart = schedulingAt;
  const slackMs = cfg.dynamicSlack
    ? absorbableGapMs(sc.downstreamGaps, replayStart, sc.downstreamMs)
    : 0;
  const budgetMs = cfg.dynamicSlack
    ? Math.min(cfg.capMs, R56.replayBudgetMs + slackMs)
    : cfg.capMs;

  // Collect ALL applicable decline reasons (shadow taxonomy);
  // eligibility itself remains sequential and hard declines
  // (stale/terminated/cap/…) are never weakened.
  const reasons: string[] = [];
  const contaminatedSoFar = ivIntersect(
    ivIntersect([sc.critical], [[0, schedulingAt]]),
    ivIntersect(contaminated, [[0, schedulingAt]]));
  if (!sc.revisionOk) reasons.push("stale-revision");
  if (term !== null && confirmAt >= term) {
    reasons.push("termination-before-confirm");
  } else if (term !== null && schedulingAt >= term) {
    reasons.push("termination-before-scheduling");
  }
  if (ivMeasure(contaminatedSoFar) <= 0) {
    reasons.push("critical-unaffected-so-far");
  }
  let unit: R56Scenario["units"][number] | null = null;
  let best = 0;
  let incompleteOverlap = false;
  for (const u of sc.units) {
    if (!u.supported || u.startMs > schedulingAt) continue;
    const ov = ivMeasure(ivIntersect(
      [[u.startMs, Math.min(u.endMs, schedulingAt)]],
      contaminatedSoFar));
    if (ov <= 0) continue;
    if (u.endMs > schedulingAt) { incompleteOverlap = true; continue; }
    if (ov > best) { best = ov; unit = u; }
  }
  if (!unit) {
    reasons.push(incompleteOverlap
      ? "unit-incomplete-at-decision-time"
      : "no-complete-supported-unit");
  }
  let replay: Interval | null = null;
  if (unit) {
    if (cfg.subunit) {
      // Exploratory meaningful subunit: contiguous subsegment
      // of the complete unit covering contaminated critical,
      // clipped to budget. Labelled partial, never qualification.
      const s = Math.max(unit.startMs, sc.critical[0]);
      replay = [s, Math.min(unit.endMs, s + budgetMs)];
    } else {
      replay = [unit.startMs, unit.endMs];
    }
    if (replay[1] - replay[0] > budgetMs) {
      reasons.push("unit-over-replay-budget");
    }
    if (!ivMeasure(ivIntersect([replay],
        retainedRingAt(sc.ringIntervals, schedulingAt))) ||
        ivMeasure(ivIntersect([replay],
          retainedRingAt(sc.ringIntervals, schedulingAt))) <
          replay[1] - replay[0] - 1e-9) {
      reasons.push("ring-not-fully-covering");
    }
  }
  const mapped = mapDeclineReasons(reasons);
  const declineFields = {
    declineReasons: reasons, declineCodes: mapped.codes,
    primaryDecline: mapped.primary, budgetMs, slackMs,
    confirmAtMs: confirmAt, schedulingAtMs: schedulingAt,
  };

  if (term !== null && confirmAt >= term) {
    return finish([], p0Completion, p0Completion, {
      ...declineFields, declined: true,
      decisionReason: "termination-before-confirm",
    });
  }
  if (term !== null && schedulingAt >= term) {
    return finish([], p0Completion, p0Completion, {
      ...declineFields, declined: true,
      decisionReason: "termination-before-scheduling",
    });
  }
  if (ivMeasure(contaminatedSoFar) <= 0) {
    return finish([], p0Completion, p0Completion, {
      ...declineFields, decisionReason: "critical-unaffected-so-far",
    });
  }
  if (!sc.revisionOk || !unit || !replay ||
      replay[1] - replay[0] > budgetMs ||
      reasons.includes("ring-not-fully-covering")) {
    return finish([], p0Completion, p0Completion, {
      ...declineFields, declined: true,
      decisionReason: reasons[0] ?? "abstain",
    });
  }
  const replayDur = replay[1] - replay[0];
  const replayEnd = replayStart + replayDur;
  const insertedBeforeDownstream = replayStart <= sc.segmentMs + 1e-9;
  const absorbable = cfg.gapAbsorb
    ? absorbableGapMs(sc.downstreamGaps, replayStart,
        Math.max(sc.downstreamMs, p0Completion - replayStart))
    : 0;
  const unabsorbed = Math.max(0, replayDur - absorbable);
  const downstreamCompletion = insertedBeforeDownstream
    ? sc.segmentMs + unabsorbed + sc.downstreamMs
    : p0Completion;
  const completion = Math.max(downstreamCompletion, replayEnd);
  const predictedDelay = Math.max(0, completion - p0Completion);
  if (unabsorbed > R56.maxUnabsorbedMs ||
      predictedDelay > R56.maxUnabsorbedMs) {
    const capReasons = [...reasons, "cap-declined-at-scheduling"];
    const capMapped = mapDeclineReasons(capReasons);
    return finish([], p0Completion, p0Completion, {
      ...declineFields, declineReasons: capReasons,
      declineCodes: capMapped.codes,
      primaryDecline: capMapped.primary,
      eligible: true, declined: true, capDeclined: true,
      plannedDelayMs: replayDur + R56.reserveMs,
      decisionReason: "cap-declined-at-scheduling",
    });
  }
  const replayContaminated = ivMeasure(ivIntersect(
    [[replayStart, replayEnd]],
    contaminated.filter(([a]) => a >= end))) > 0;
  const completedInTime = term === null || replayEnd <= term;
  const recovered = ivIntersect(
    ivIntersect([sc.critical], contaminated),
    ivIntersect(retainedRingAt(sc.ringIntervals, replayStart),
      [replay]));
  const credit = completedInTime && !replayContaminated ? recovered : [];
  return finish(credit, completion, downstreamCompletion, {
    ...declineFields,
    eligible: true, intervened: true,
    // success computed in finish() (unified definition).
    corruption: 0, // ring coverage was a hard eligibility gate
    plannedDelayMs: replayDur + R56.reserveMs,
    replayStartMs: replayStart,
    originalLatenessMs: completedInTime
      ? replayEnd - sc.critical[1] : null,
    decisionReason: cfg.subunit
      ? "exploratory-subunit-within-budget"
      : cfg.earliest
        ? "earliest-safe-complete-unit-within-budget"
        : "complete-unit-within-budget",
  });
}

/* ---------- summaries + qualification gates ---------- */
const p95 = (a: number[]) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))];
};

export interface V2Summary {
  candidate: string;
  exploratory: boolean;
  scenarios: number;
  criticalMs: number;
  missedCriticalMs: number;
  missedPctOfCritical: number;
  eligible: number;
  interventions: number;
  declined: number;
  capDeclined: number;
  unresolved: number;
  corruption: number;
  completionP95Ms: number;
  downstreamP95Ms: number;
  intervenedP95Ms: number;
  latenessP95Ms: number | null;
  cleanMissedMs: number;
  cleanCriticalMs: number;
  cleanMissedPct: number;
  attemptedEligible: number;
  attemptedEligibleSuccess: number;
  attemptedEligibleSuccessPct: number | null;
}

export function summarizeV2Results(
  candidate: string, exploratory: boolean, rs: readonly V2Result[],
): V2Summary {
  const crit = rs.reduce((a, r) => a + r.criticalMs, 0);
  const missed = rs.reduce((a, r) => a + r.missedCriticalMs, 0);
  const clean = rs.filter((r) => r.cleanScenario);
  const cleanCrit = clean.reduce((a, r) => a + r.criticalMs, 0);
  const cleanMissed = clean.reduce((a, r) => a + r.missedCriticalMs, 0);
  const lat = rs.map((r) => r.originalLatenessMs)
    .filter((x): x is number => x !== null);
  const attempted = rs.filter((r) => r.eligible).length;
  const success = rs.filter((r) => r.success).length;
  return {
    candidate, exploratory, scenarios: rs.length,
    criticalMs: Math.round(crit),
    missedCriticalMs: Math.round(missed),
    missedPctOfCritical: crit ? (100 * missed) / crit : 0,
    eligible: attempted,
    interventions: rs.filter((r) => r.intervened).length,
    declined: rs.filter((r) => r.declined).length,
    capDeclined: rs.filter((r) => r.capDeclined).length,
    unresolved: rs.filter((r) => r.unresolved > 0).length,
    corruption: rs.reduce((a, r) => a + r.corruption, 0),
    completionP95Ms: Math.round(p95(rs.map((r) => r.completionDelayMs))),
    downstreamP95Ms: Math.round(p95(rs.map((r) => r.downstreamDelayMs))),
    intervenedP95Ms: Math.round(p95(
      rs.filter((r) => r.intervened).map((r) => r.completionDelayMs))),
    latenessP95Ms: lat.length ? Math.round(p95(lat)) : null,
    cleanMissedMs: Math.round(cleanMissed),
    cleanCriticalMs: Math.round(cleanCrit),
    cleanMissedPct: cleanCrit ? (100 * cleanMissed) / cleanCrit : 0,
    attemptedEligible: attempted,
    attemptedEligibleSuccess: success,
    attemptedEligibleSuccessPct: attempted
      ? (100 * success) / attempted : null,
  };
}

export function summarizeV2(
  scenarios: readonly R56Scenario[], cfg: V2Config,
): V2Summary {
  return summarizeV2Results(cfg.id, cfg.exploratory === true,
    scenarios.map((sc) => simulateV2(sc, cfg)));
}

/** Adapt an R5.6 result (D0/D3/D4) to the common shape. Success
 * = intervened, finished, and missed strictly below matched D0. */
export function adaptR56(
  scenarios: readonly R56Scenario[], cand: "D0" | "D3" | "D4",
): V2Result[] {
  return scenarios.map((sc) => {
    const r = simulateR56(sc, cand);
    const d0 = cand === "D0" ? r : simulateR56(sc, "D0");
    const reasons = r.decisionReason && r.decisionReason !== "none"
      ? [r.decisionReason] : [];
    const mapped = mapDeclineReasons(reasons);
    return {
      candidate: cand, exploratory: false,
      criticalMs: r.criticalMs, missedCriticalMs: r.missedCriticalMs,
      contaminatedCriticalMs: r.contaminatedCriticalMs,
      eligible: r.eligible, intervened: r.intervened,
      declined: r.declined, capDeclined: r.capDeclined,
      success: r.intervened && !r.unfinishedAtTermination &&
        r.missedCriticalMs < d0.missedCriticalMs - 1e-9,
      corruption: r.missedCriticalMs > d0.missedCriticalMs + 1e-9 ? 1 : 0,
      completionDelayMs: r.completionDelayMs,
      downstreamDelayMs: r.downstreamDelayMs,
      intervenedDelayMs: r.intervened ? r.completionDelayMs : null,
      originalLatenessMs: r.originalCriticalLatenessMs,
      plannedDelayMs: r.plannedDelayMs,
      budgetMs: R56.replayBudgetMs, slackMs: 0,
      replayStartMs: r.schedulingAtMs,
      schedulingAtMs: r.schedulingAtMs, confirmAtMs: r.confirmAtMs,
      decisionReason: r.decisionReason,
      declineReasons: reasons, declineCodes: mapped.codes,
      primaryDecline: mapped.primary,
      interrupted: r.interrupted, cleanScenario: !r.interrupted,
      unresolved: r.unresolved, unfinished: r.unfinishedAtTermination,
    };
  });
}

export interface GateResult {
  name: string; pass: boolean; value: number | null; threshold: string;
}
export interface R57Qualification {
  candidate: string;
  exploratory: boolean;
  pass: boolean;
  gates: GateResult[];
  relCutPct: number;
  absCutPp: number;
}

export function qualifyR57(
  base: V2Summary, cand: V2Summary,
): R57Qualification {
  const rel = base.missedCriticalMs > 0
    ? (100 * (base.missedCriticalMs - cand.missedCriticalMs)) /
      base.missedCriticalMs : 0;
  const absPp = base.missedPctOfCritical - cand.missedPctOfCritical;
  const cleanPp = cand.cleanMissedPct - base.cleanMissedPct;
  const gates: GateResult[] = [
    { name: "relative-missed-cut", pass: rel >= R57_GATES.relCutPctMin,
      value: rel, threshold: `>=${R57_GATES.relCutPctMin}%` },
    { name: "absolute-missed-cut", pass: absPp >= R57_GATES.absCutPpMin,
      value: absPp, threshold: `>=${R57_GATES.absCutPpMin}pp` },
    { name: "completion-p95", pass: cand.completionP95Ms <= R57_GATES.p95MaxMs,
      value: cand.completionP95Ms, threshold: `<=${R57_GATES.p95MaxMs}ms` },
    { name: "downstream-p95", pass: cand.downstreamP95Ms <= R57_GATES.p95MaxMs,
      value: cand.downstreamP95Ms, threshold: `<=${R57_GATES.p95MaxMs}ms` },
    { name: "intervened-p95", pass: cand.intervenedP95Ms <= R57_GATES.p95MaxMs,
      value: cand.intervenedP95Ms, threshold: `<=${R57_GATES.p95MaxMs}ms` },
    { name: "lateness-p95-provisional",
      pass: cand.latenessP95Ms !== null &&
        cand.latenessP95Ms <= R57_GATES.latenessP95MaxMs,
      value: cand.latenessP95Ms,
      threshold: `<=${R57_GATES.latenessP95MaxMs}ms provisional` },
    { name: "corruption", pass: cand.corruption <= R57_GATES.corruptionMax,
      value: cand.corruption, threshold: "0" },
    { name: "clean-regression",
      pass: cleanPp <= R57_GATES.cleanRegressionPpMax,
      value: cleanPp, threshold: `<=${R57_GATES.cleanRegressionPpMax}pp` },
    { name: "attempted-eligible-success",
      pass: cand.attemptedEligibleSuccessPct !== null &&
        cand.attemptedEligibleSuccessPct >=
          R57_GATES.attemptedEligibleSuccessMinPct,
      value: cand.attemptedEligibleSuccessPct,
      threshold: `>=${R57_GATES.attemptedEligibleSuccessMinPct}%` },
  ];
  return {
    candidate: cand.candidate, exploratory: cand.exploratory,
    // Exploratory D9 can never qualify, whatever the numbers.
    pass: !cand.exploratory && gates.every((g) => g.pass),
    gates, relCutPct: rel, absCutPp: absPp,
  };
}

/** D6 clarification shadow: estimate only, never executed. */
export function clarificationShadow(
  scenarios: readonly R56Scenario[],
): {
  label: "shadow-estimate-only-never-activated";
  executed: 0;
  scenarios: number;
  contaminatedScenarios: number;
  eligibleForClarification: number;
  frequencyPctOfAll: number;
  frequencyPctOfContaminated: number;
} {
  const d3 = adaptR56(scenarios, "D3");
  const contaminated = d3.filter((r) => r.contaminatedCriticalMs > 0);
  // Clarification would be considered only where contaminated
  // critical remains missed after bounded replay abstained or
  // declined — a shadow eligibility estimate, nothing sent.
  const eligible = d3.filter((r) =>
    r.contaminatedCriticalMs > 0 && r.missedCriticalMs > 0 &&
    !r.success).length;
  return {
    label: "shadow-estimate-only-never-activated",
    executed: 0,
    scenarios: scenarios.length,
    contaminatedScenarios: contaminated.length,
    eligibleForClarification: eligible,
    frequencyPctOfAll: scenarios.length
      ? (100 * eligible) / scenarios.length : 0,
    frequencyPctOfContaminated: contaminated.length
      ? (100 * eligible) / contaminated.length : 0,
  };
}

export interface R57Comparison {
  scenarios: number;
  d0: V2Summary; d3: V2Summary; d4: V2Summary;
  d7: V2Summary[]; d8: V2Summary; d9: V2Summary;
  d6: ReturnType<typeof clarificationShadow>;
  qualifications: R57Qualification[];
  r56Summaries: { d3: CandidateSummary; d4: CandidateSummary };
}

/** Same 400 evaluator for every candidate (seed = R5.6 seed
 * by default, retained in regression). */
export function compareR57(
  scenarios: readonly R56Scenario[] = generateScenarios(40, 0x5600),
): R57Comparison {
  const d0 = summarizeV2Results("D0", false, adaptR56(scenarios, "D0"));
  const d3 = summarizeV2Results("D3", false, adaptR56(scenarios, "D3"));
  const d4 = summarizeV2Results("D4", false, adaptR56(scenarios, "D4"));
  const d7 = D7_CAPS.map((cap) => summarizeV2(scenarios, d7Config(cap)));
  const d8 = summarizeV2(scenarios, D8_CONFIG);
  const d9 = summarizeV2(scenarios, D9_CONFIG);
  return {
    scenarios: scenarios.length, d0, d3, d4, d7, d8, d9,
    d6: clarificationShadow(scenarios),
    qualifications: [d3, d4, ...d7, d8, d9].map(
      (c) => qualifyR57(d0, c)),
    r56Summaries: {
      d3: summarize(scenarios, "D3"), d4: summarize(scenarios, "D4"),
    },
  };
}

/* ---------- seed robustness (30 precommitted seeds) ---------- */
function pooledForSeeds(
  seeds: readonly number[],
  run: (scenarios: R56Scenario[]) => V2Result[],
  candidate: string, exploratory = false,
): V2Summary {
  const all: V2Result[] = [];
  for (const seed of seeds) {
    all.push(...run(generateScenarios(40, seed)));
  }
  return summarizeV2Results(candidate, exploratory, all);
}

/** Prespecified D7 selection on DEV seeds only. */
export function selectD7CapOnDev(): {
  capMs: number;
  rule: string;
  devBase: V2Summary;
  devVariants: V2Summary[];
  devQualifications: R57Qualification[];
} {
  const devBase = pooledForSeeds(R57_DEV_SEEDS,
    (sc) => adaptR56(sc, "D0"), "D0");
  const devVariants = D7_CAPS.map((cap) => pooledForSeeds(
    R57_DEV_SEEDS,
    (sc) => sc.map((s) => simulateV2(s, d7Config(cap))),
    `D7@${cap}`));
  let bestCap = D7_CAPS[0];
  let bestRel = -Infinity;
  for (let i = 0; i < D7_CAPS.length; i++) {
    const v = devVariants[i];
    if (v.completionP95Ms > R57_GATES.p95MaxMs || v.corruption !== 0) {
      continue;
    }
    const rel = devBase.missedCriticalMs > 0
      ? (100 * (devBase.missedCriticalMs - v.missedCriticalMs)) /
        devBase.missedCriticalMs : 0;
    if (rel > bestRel + 1e-9) { bestRel = rel; bestCap = D7_CAPS[i]; }
  }
  return {
    capMs: bestCap,
    rule: "dev-seeds-only (57001-57010): max pooled relative " +
      "missed cut s.t. completion p95<=300 and corruption 0; " +
      "ties to smallest cap; held-out 57011-57030 untouched " +
      "by selection",
    devBase, devVariants,
    devQualifications: devVariants.map((v) => qualifyR57(devBase, v)),
  };
}

export interface SeedRobustness {
  seeds: readonly number[];
  devSeeds: readonly number[];
  heldOutSeeds: readonly number[];
  d7SelectedCapMs: number;
  selectionRule: string;
  perSeed: {
    seed: number;
    qualify: Record<string, boolean>;
    relCutPct: Record<string, number>;
  }[];
  qualifyCounts: Record<string, number>;
  qualifyCountsHeldOut: Record<string, number>;
  seedGateMin: number;
  pooledAll: Record<string, V2Summary>;
  pooledHeldOut: Record<string, V2Summary>;
  pooledQualifications: Record<string, R57Qualification>;
  heldOutQualifications: Record<string, R57Qualification>;
  clusterBootstrapRelCutCi: Record<string,
    { lo: number; hi: number; reps: number; cluster: "seed" }>;
}

export function seedRobustness(): SeedRobustness {
  const selection = selectD7CapOnDev();
  const cap = selection.capMs;
  const runners: Record<string, (sc: R56Scenario[]) => V2Result[]> = {
    D3: (sc) => adaptR56(sc, "D3"),
    D4: (sc) => adaptR56(sc, "D4"),
    [`D7@${cap}`]: (sc) => sc.map((s) => simulateV2(s, d7Config(cap))),
    D8: (sc) => sc.map((s) => simulateV2(s, D8_CONFIG)),
  };
  const names = Object.keys(runners);
  const perSeed: SeedRobustness["perSeed"] = [];
  const allResults: Record<string, V2Result[]> = { D0: [] };
  const heldResults: Record<string, V2Result[]> = { D0: [] };
  for (const n of names) { allResults[n] = []; heldResults[n] = []; }
  // Per-seed aggregates for cluster bootstrap (cluster = seed).
  const seedAgg: Record<string,
    { baseMissed: number; candMissed: number }[]> = {};
  for (const n of names) seedAgg[n] = [];
  for (const seed of R57_SEEDS) {
    const scenarios = generateScenarios(40, seed);
    const baseRs = adaptR56(scenarios, "D0");
    const base = summarizeV2Results("D0", false, baseRs);
    allResults.D0.push(...baseRs);
    const held = R57_HELDOUT_SEEDS.includes(seed);
    if (held) heldResults.D0.push(...baseRs);
    const qualify: Record<string, boolean> = {};
    const relCutPct: Record<string, number> = {};
    for (const n of names) {
      const rs = runners[n](scenarios);
      allResults[n].push(...rs);
      if (held) heldResults[n].push(...rs);
      const sum = summarizeV2Results(n, false, rs);
      const q = qualifyR57(base, sum);
      qualify[n] = q.pass;
      relCutPct[n] = q.relCutPct;
      seedAgg[n].push({
        baseMissed: base.missedCriticalMs,
        candMissed: sum.missedCriticalMs,
      });
    }
    perSeed.push({ seed, qualify, relCutPct });
  }
  const qualifyCounts: Record<string, number> = {};
  const qualifyCountsHeldOut: Record<string, number> = {};
  for (const n of names) {
    qualifyCounts[n] = perSeed.filter((p) => p.qualify[n]).length;
    qualifyCountsHeldOut[n] = perSeed
      .filter((p) => R57_HELDOUT_SEEDS.includes(p.seed) && p.qualify[n])
      .length;
  }
  const pooledAll: Record<string, V2Summary> = {};
  const pooledHeldOut: Record<string, V2Summary> = {};
  const pooledQualifications: Record<string, R57Qualification> = {};
  const heldOutQualifications: Record<string, R57Qualification> = {};
  pooledAll.D0 = summarizeV2Results("D0", false, allResults.D0);
  pooledHeldOut.D0 = summarizeV2Results("D0", false, heldResults.D0);
  for (const n of names) {
    pooledAll[n] = summarizeV2Results(n, false, allResults[n]);
    pooledHeldOut[n] = summarizeV2Results(n, false, heldResults[n]);
    pooledQualifications[n] = qualifyR57(pooledAll.D0, pooledAll[n]);
    heldOutQualifications[n] =
      qualifyR57(pooledHeldOut.D0, pooledHeldOut[n]);
  }
  // Deterministic cluster bootstrap by seed for relative cut.
  const clusterBootstrapRelCutCi: SeedRobustness[
    "clusterBootstrapRelCutCi"] = {};
  for (const n of names) {
    const R = rng56(57099);
    const reps = 1000;
    const vals: number[] = [];
    const agg = seedAgg[n];
    for (let r = 0; r < reps; r++) {
      let b = 0, c = 0;
      for (let k = 0; k < agg.length; k++) {
        const pick = agg[Math.floor(R() * agg.length)];
        b += pick.baseMissed; c += pick.candMissed;
      }
      vals.push(b > 0 ? (100 * (b - c)) / b : 0);
    }
    vals.sort((a, b) => a - b);
    clusterBootstrapRelCutCi[n] = {
      lo: vals[Math.floor(0.025 * reps)],
      hi: vals[Math.min(reps - 1, Math.floor(0.975 * reps))],
      reps, cluster: "seed",
    };
  }
  return {
    seeds: R57_SEEDS, devSeeds: R57_DEV_SEEDS,
    heldOutSeeds: R57_HELDOUT_SEEDS,
    d7SelectedCapMs: cap, selectionRule: selection.rule,
    perSeed, qualifyCounts, qualifyCountsHeldOut,
    seedGateMin: R57_GATES.seedQualifyMin,
    pooledAll, pooledHeldOut, pooledQualifications,
    heldOutQualifications, clusterBootstrapRelCutCi,
  };
}
