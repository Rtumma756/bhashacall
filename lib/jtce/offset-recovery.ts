/**
 * JTCE-R5.5B — interruption-onset recovery (C2-Offset),
 * Astra course correction 2026-12-19. Pure simulation, no
 * provider calls, no raw audio storage beyond a bounded
 * in-memory PCM ring model (capacity-accounted, evicting).
 *
 * Why before acoustic alignment: Astra's counterfactual on
 * R5 fixtures showed onset rewind 184/235 vs fixture-P3
 * 138/235 (+966 ms avg planned cost). The onset is OBSERVED
 * (interruption start), so recovery needs no phrase-boundary
 * inference: pause at onset, replay from onset minus a small
 * pre-roll out of a bounded PCM ring after the interruption.
 * Acoustic alignment (C2-A/B/C) must outperform THIS
 * comparator, not P0, to justify itself.
 *
 * Online discipline: decisions use only observed state at
 * decision time (onset, persisted duration, ring coverage,
 * revision). Interruption end/duration are future info and
 * are never inputs to a decision; the environment reveals
 * the end when it happens. Future-info use = 0 by type.
 *
 * Honest scope: deterministic simulation on synthetic
 * scenarios. Clean rendered coverage is not heard/understood.
 * No superiority/Gate/funding claim.
 */

export type OffsetPolicyId =
  | "P0" | "P2" | "C1" | "C2-Offset" | "C2-Offset+100" | "C2-Offset-250";

export const OFFSET_POLICIES: readonly OffsetPolicyId[] = [
  "P0", "P2", "C1", "C2-Offset", "C2-Offset+100", "C2-Offset-250",
];

export const R55B = Object.freeze({
  /** Bounded PCM ring: 4 s at 16 kHz mono Float32 = 256 KB. */
  ringCapacityMs: 4000,
  ringSampleRate: 16000,
  ringCapacityBytes: 4000 * 16 * 4,
  detectLatencyMs: 20,
  quietResumeMs: 250,
  preRollMs: 100,
  maxRewindMs: 800,
});

/** Bounded PCM ring model: tracks coverage window only;
 * samples are accounted, not retained beyond capacity. */
export class PcmRing {
  /** Written intervals only — coverage is never fabricated
   * over holes (QA re-QA #5). Bounded by capacity eviction. */
  private intervals: Array<[number, number]> = [];
  evictions = 0;
  constructor(readonly capacityMs: number = R55B.ringCapacityMs) {}

  write(startMs: number, durationMs: number): void {
    if (!Number.isFinite(startMs) || !Number.isFinite(durationMs) ||
        durationMs < 0 || startMs < 0) return;
    const end = startMs + durationMs;
    this.intervals.push([startMs, end]);
    this.intervals.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const iv of this.intervals) {
      const last = merged[merged.length - 1];
      if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
      else merged.push([...iv]);
    }
    this.intervals = merged;
    // Evict beyond capacity from the oldest end.
    while (this.retainedMs > this.capacityMs && this.intervals.length) {
      const excess = this.retainedMs - this.capacityMs;
      const first = this.intervals[0];
      if (first[1] - first[0] <= excess) this.intervals.shift();
      else first[0] += excess;
      this.evictions++;
    }
  }

  covers(fromMs: number, toMs: number): boolean {
    if (fromMs > toMs) return false;
    return this.intervals.some(([a, b]) => fromMs >= a && toMs <= b);
  }

  get retainedMs(): number {
    return this.intervals.reduce((a, [x, y]) => a + (y - x), 0);
  }
  get retainedBytes(): number {
    return Math.round(this.retainedMs * (R55B.ringSampleRate / 1000) * 4);
  }
  clear(): void { this.intervals = []; }
}

export interface OffsetScenario {
  id: string;
  /** Critical phrase range in segment-local ms. */
  criticalStartMs: number;
  criticalEndMs: number;
  segmentDurationMs: number;
  /** Interruption onset (segment-local ms) — observed. */
  onsetMs: number;
  /** Environment-only: revealed when it happens, never a
   * decision input. */
  interruptionDurationMs: number;
  /** PCM ring coverage at onset. */
  ringOldestMs: number;
  ringNewestMs: number;
  /** C1 alignment eligibility (fixture-supplied). */
  alignmentEligible?: boolean;
  phraseStartMs?: number;
  revisionId: string;
  /** Revision at replay time; mismatch = stale, no replay. */
  replayRevisionId?: string;
  terminal?: boolean;
  /** Duplicate recovery attempt for same onset. */
  duplicateAttempt?: boolean;
  /** Onset detection error (ms, signed): replay starts this
   * late/early relative to true onset. */
  detectErrorMs?: number;
  /** A second interruption overlaps this much of the replay. */
  replayOverlapMs?: number;
}

export interface OffsetResult {
  policy: OffsetPolicyId;
  /** Critical ms cleanly rendered (unique, non-overlapped). */
  criticalCleanMs: number;
  criticalDurationMs: number;
  fullyClean: boolean;
  /** Planned intervention cost (pause + replay). */
  plannedDelayMs: number;
  /** Realized completion delay vs uninterrupted segment. */
  realizedDelayMs: number;
  recovered: boolean;
  fallback: string | null;
  defects: {
    futureInfoUsed: 0;
    falseSourceAck: number;
    duplicateRecovery: number;
    duplicateAttemptBlocked: number;
    staleReplay: number;
    noPcmRecovery: number;
  };
}

const clamp = (x: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, x));

/**
 * Simulate one interruption scenario under one policy.
 * Timeline (segment-local): segment renders from 0; at onset
 * the interrupter overlaps. Policies:
 *  P0 continue: overlapped range lost.
 *  P2 pause at onset+500, resume after end+quiet: first
 *     500 ms of overlap lost.
 *  C1: P2, or phrase replay from phraseStart when alignment
 *     eligible (fixture-supplied, as in R5).
 *  C2-Offset: pause at onset+detect, replay from onset
 *     (ring permitting) after end+quiet.
 *  C2-Offset+100: replay from onset-100 pre-roll.
 *  C2-Offset-250: shorter threshold — pause at onset+250,
 *     replay from onset (ring permitting).
 * Replay requires ring coverage of [replayFrom, onset] and
 * matching revision; otherwise fallback, never fabricated.
 */
export function simulateOffset(
  sc: OffsetScenario, policy: OffsetPolicyId,
): OffsetResult {
  const defects = {
    futureInfoUsed: 0 as const, falseSourceAck: 0,
    duplicateRecovery: 0, duplicateAttemptBlocked: 0,
    staleReplay: 0, noPcmRecovery: 0,
  };
  const numeric = [sc.criticalStartMs, sc.criticalEndMs,
    sc.segmentDurationMs, sc.onsetMs, sc.interruptionDurationMs,
    sc.ringOldestMs, sc.ringNewestMs,
    sc.detectErrorMs ?? 0, sc.replayOverlapMs ?? 0,
    sc.phraseStartMs ?? 0];
  if (!numeric.every(Number.isFinite) || sc.segmentDurationMs <= 0) {
    return finish(sc, policy, 0, 0, 0, 0, false,
      "invalid-scenario", defects);
  }
  if (sc.duplicateAttempt) defects.duplicateAttemptBlocked++;
  const critDur = Math.max(0, sc.criticalEndMs - sc.criticalStartMs);
  const onset = clamp(sc.onsetMs, 0, sc.segmentDurationMs);
  const end = onset + Math.max(0, sc.interruptionDurationMs);
  // Critical ms overlapped if rendering continues through.
  const overlapCrit = Math.max(0,
    Math.min(sc.criticalEndMs, Math.min(end, sc.segmentDurationMs)) -
    Math.max(sc.criticalStartMs, onset));
  const baseClean = critDur - overlapCrit;
  let clean = baseClean;
  let planned = 0;
  let recovered = false;
  let fallback: string | null = null;

  const pauseAt = policy === "P2" || policy === "C1"
    ? onset + 500
    : policy === "C2-Offset-250" ? onset + 250
    : onset + R55B.detectLatencyMs;
  const resumeAt = end + R55B.quietResumeMs;

  if (policy === "P0") {
    return finish(sc, policy, clean, critDur, 0, 0, false, null, defects);
  }
  if (sc.terminal) {
    return finish(sc, policy, baseClean, critDur, 0, 0, false,
      "terminal-no-recovery", defects);
  }
  // Overlap lost before the pause takes effect.
  const lostBeforePause = Math.max(0,
    Math.min(sc.criticalEndMs, Math.min(pauseAt, sc.segmentDurationMs)) -
    Math.max(sc.criticalStartMs, onset));
  clean = critDur - lostBeforePause;
  planned = Math.max(0, resumeAt - pauseAt);

  const replayFrom = policy === "C1"
    ? (sc.alignmentEligible ? (sc.phraseStartMs ?? null) : null)
    : policy === "C2-Offset+100" ? Math.max(0, onset - R55B.preRollMs)
    : policy.startsWith("C2-Offset") ? onset
    : null;

  if (replayFrom !== null) {
    const rewind = pauseAt - replayFrom;
    const stale = sc.replayRevisionId !== undefined &&
      sc.replayRevisionId !== sc.revisionId;
    const ring = new PcmRing();
    ring.write(sc.ringOldestMs,
      Math.max(0, sc.ringNewestMs - sc.ringOldestMs));
    if (stale) {
      fallback = "stale-revision-no-replay";
    } else if (rewind > R55B.maxRewindMs + R55B.preRollMs) {
      fallback = "rewind-over-cap-no-replay";
    } else if (!ring.covers(replayFrom, onset)) {
      fallback = "pcm-ring-not-covering-no-replay";
      // No-PCM recovery must be 0: we do not recover here.
    } else if (sc.duplicateAttempt) {
      // Second attempt for the same onset: counted, not run.
      fallback = "duplicate-attempt-blocked";
    } else {
      // Replay [replayFrom, pauseAt] cleanly after resume:
      // recovers the critical ms lost before the pause that
      // lie inside the replay range.
      const err = Math.max(0, sc.detectErrorMs ?? 0);
      const recFrom = Math.max(sc.criticalStartMs, replayFrom + err);
      const recTo = Math.min(sc.criticalEndMs, pauseAt);
      const rec = Math.max(0, Math.min(recTo, onset + lostBeforePause) - recFrom);
      const replayLost = Math.min(rec, Math.max(0, sc.replayOverlapMs ?? 0));
      clean = Math.min(critDur,
        clean + Math.min(rec, lostBeforePause) - replayLost);
      planned += Math.max(0, pauseAt - replayFrom);
      recovered = clean > critDur - lostBeforePause;
    }
  } else if (policy === "C1") {
    fallback = "c1-alignment-ineligible-p2-fallback";
  }
  const realized = planned;
  return finish(sc, policy, clean, critDur, planned, realized,
    recovered, fallback, defects);
}

function finish(
  _sc: OffsetScenario, policy: OffsetPolicyId, clean: number,
  critDur: number, planned: number, realized: number,
  recovered: boolean, fallback: string | null,
  defects: OffsetResult["defects"],
): OffsetResult {
  return {
    policy,
    criticalCleanMs: Math.round(clean),
    criticalDurationMs: critDur,
    fullyClean: critDur > 0 && clean >= critDur,
    plannedDelayMs: Math.round(planned),
    realizedDelayMs: Math.round(realized),
    recovered, fallback, defects,
  };
}

export interface OffsetComparison {
  policy: OffsetPolicyId;
  scenarios: number;
  criticalCleanMs: number;
  criticalDurationMs: number;
  missedCriticalMs: number;
  fullyClean: number;
  plannedAvgMs: number;
  plannedP95Ms: number;
  realizedP95Ms: number;
  fallbacks: number;
  defectsTotal: number;
}

export function compareOffsetPolicies(
  scenarios: readonly OffsetScenario[],
  policies: readonly OffsetPolicyId[] = OFFSET_POLICIES,
): OffsetComparison[] {
  const p95 = (a: number[]) => {
    if (!a.length) return 0;
    const s = [...a].sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))];
  };
  return policies.map((policy) => {
    const rs = scenarios.map((sc) => simulateOffset(sc, policy));
    const sum = (f: (r: OffsetResult) => number) =>
      rs.reduce((a, r) => a + f(r), 0);
    return {
      policy, scenarios: scenarios.length,
      criticalCleanMs: sum((r) => r.criticalCleanMs),
      criticalDurationMs: sum((r) => r.criticalDurationMs),
      missedCriticalMs: sum((r) => r.criticalDurationMs - r.criticalCleanMs),
      fullyClean: rs.filter((r) => r.fullyClean).length,
      plannedAvgMs: scenarios.length
        ? sum((r) => r.plannedDelayMs) / scenarios.length : 0,
      plannedP95Ms: p95(rs.map((r) => r.plannedDelayMs)),
      realizedP95Ms: p95(rs.map((r) => r.realizedDelayMs)),
      fallbacks: rs.filter((r) => r.fallback).length,
      defectsTotal: sum((r) => r.defects.falseSourceAck +
        r.defects.duplicateRecovery + r.defects.staleReplay +
        r.defects.noPcmRecovery),
    };
  });
}
