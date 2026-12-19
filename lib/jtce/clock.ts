/**
 * JTCE-001 clock model. Every timestamp is monotonic ms in a
 * named clock domain, with sample position/rate where the audio
 * stream provides them, plus a wall-clock anchor whose offset
 * method and uncertainty are stated — never hidden.
 * Astra Q2: combined cross-device uncertainty ≤80 ms target;
 * >100 ms is unsuitable for latency claims (report unmeasurable,
 * do not publish percentiles as ms truth). Logical ticks are
 * never presented as ms: `seq` on trace events is ordering only.
 *
 * QA H1: the default uncertainty figures below are ASSERTED,
 * not measured. Every anchor carries `uncertaintyBasis`, and
 * latency claims are disallowed while either side is
 * asserted-unmeasured — however small the asserted number is.
 * Only an anchor whose uncertainty was actually measured (a
 * real offset-estimation procedure) may claim "measured".
 */
export type ClockDomain =
  | "performance" // performance.now() on this device
  | "audio-context" // AudioContext.currentTime-derived
  | "capture-sample" // sample counter of a capture stream
  | "playback-sample" // sample counter of a playback stream
  | "wall"; // Date.now() only — weakest, labelled as such

export const CLOCK_DOMAINS: readonly ClockDomain[] = [
  "performance", "audio-context", "capture-sample", "playback-sample", "wall",
];

/** Closed enum (QA M5): free-text offset methods are rejected. */
export type OffsetMethod =
  | "performance.timeOrigin+now"
  | "date-now-paired-at-anchor"
  | "server-anchored-offset";

export const OFFSET_METHODS: readonly OffsetMethod[] = [
  "performance.timeOrigin+now",
  "date-now-paired-at-anchor",
  "server-anchored-offset",
];

/** QA H1: asserted numbers are labelled, never passed off as
 * measured. Latency claims need "measured" on both sides. */
export type UncertaintyBasis = "asserted-unmeasured" | "measured";
export const UNCERTAINTY_BASES: readonly UncertaintyBasis[] = [
  "asserted-unmeasured", "measured",
];

export interface ClockAnchor {
  domain: ClockDomain;
  /** Monotonic ms in `domain` (never wall-clock ms). */
  monotonicMs: number;
  /** Wall-clock ms paired with monotonicMs at anchor time. */
  wallMs: number;
  samplePosition: number | null;
  sampleRate: number | null;
  offsetMethod: OffsetMethod;
  /** ± uncertainty of the wall pairing, ms. Always > 0. */
  uncertaintyMs: number;
  uncertaintyBasis: UncertaintyBasis;
}

export const CLOCK_TARGET_UNCERTAINTY_MS = 80;
export const CLOCK_MAX_UNCERTAINTY_MS = 100;
/** R4 is authoritative for benchmark eligibility (R5.5A):
 * combined uncertainty <=80 ms is benchmark-eligible,
 * 80-100 diagnostic only, >100 unsuitable. The 100 ms figure
 * is a diagnostic ceiling, never a claim threshold. */
export const CLOCK_BENCHMARK_UNCERTAINTY_MS = 80;
export type ClockBenchmarkEligibility =
  | "benchmark" | "diagnostic" | "unsuitable";
export function clockBenchmarkEligibility(
  combinedUncertaintyMs: number,
): ClockBenchmarkEligibility {
  if (!Number.isFinite(combinedUncertaintyMs) ||
      combinedUncertaintyMs <= 0) return "unsuitable";
  if (combinedUncertaintyMs <= CLOCK_BENCHMARK_UNCERTAINTY_MS)
    return "benchmark";
  if (combinedUncertaintyMs <= CLOCK_MAX_UNCERTAINTY_MS)
    return "diagnostic";
  return "unsuitable";
}

export type ClockSuitability = "ok" | "marginal" | "unsuitable";

export function clockSuitability(combinedUncertaintyMs: number): ClockSuitability {
  if (!Number.isFinite(combinedUncertaintyMs) || combinedUncertaintyMs <= 0)
    return "unsuitable";
  if (combinedUncertaintyMs <= CLOCK_TARGET_UNCERTAINTY_MS) return "ok";
  if (combinedUncertaintyMs <= CLOCK_MAX_UNCERTAINTY_MS) return "marginal";
  return "unsuitable";
}

/** Conservative (linear sum, not RSS) combined uncertainty of two
 * anchors being compared across devices/domains. NaN in ⇒ NaN
 * out (counted as unsuitable, never silently 0). */
export function combinedUncertaintyMs(a: ClockAnchor, b: ClockAnchor): number {
  if (!Number.isFinite(a.uncertaintyMs) || !Number.isFinite(b.uncertaintyMs))
    return NaN;
  return Math.abs(a.uncertaintyMs) + Math.abs(b.uncertaintyMs);
}

/**
 * QA H1: a latency claim needs BOTH uncertainties measured AND
 * the combined figure within bounds. An asserted-unmeasured
 * uncertainty disallows the claim outright, even at 1 ms.
 */
export function latencyClaimAllowed(a: ClockAnchor, b: ClockAnchor): boolean {
  if (a.uncertaintyBasis !== "measured" || b.uncertaintyBasis !== "measured")
    return false;
  return clockBenchmarkEligibility(combinedUncertaintyMs(a, b)) === "benchmark";
}

export function samplesToMs(samples: number, sampleRate: number): number {
  if (!Number.isFinite(samples)) throw new Error("jtce clock: samples must be finite");
  if (!Number.isFinite(sampleRate) || !(sampleRate > 0))
    throw new Error("jtce clock: sampleRate must be > 0");
  return (samples / sampleRate) * 1000;
}

export function msToSamples(ms: number, sampleRate: number): number {
  if (!Number.isFinite(ms)) throw new Error("jtce clock: ms must be finite");
  if (!Number.isFinite(sampleRate) || !(sampleRate > 0))
    throw new Error("jtce clock: sampleRate must be > 0");
  return Math.round((ms / 1000) * sampleRate);
}

export interface ClockSources {
  monotonicNowMs: () => number;
  wallNowMs: () => number;
  /** e.g. performance.timeOrigin when available. */
  timeOriginMs?: number | null;
}

/** Monotonic clock that never goes backwards: a regressing source
 * is clamped to the last value and counted, not silently trusted.
 * A non-finite source reading is counted and clamped too. */
export class JtceClock {
  private lastMs = -Infinity;
  regressions = 0;
  nonFiniteReadings = 0;
  constructor(private sources: ClockSources) {}

  nowMs(): number {
    const raw = this.sources.monotonicNowMs();
    if (!Number.isFinite(raw)) {
      this.nonFiniteReadings += 1;
      return Number.isFinite(this.lastMs) ? this.lastMs : 0;
    }
    if (raw < this.lastMs) {
      this.regressions += 1;
      return this.lastMs;
    }
    this.lastMs = raw;
    return raw;
  }

  anchor(opts?: {
    domain?: ClockDomain;
    samplePosition?: number | null;
    sampleRate?: number | null;
    uncertaintyMs?: number;
    uncertaintyBasis?: UncertaintyBasis;
  }): ClockAnchor {
    const monotonicMs = this.nowMs();
    const origin = this.sources.timeOriginMs;
    const hasOrigin = typeof origin === "number" && Number.isFinite(origin);
    const uncertaintyMs = opts?.uncertaintyMs ?? (hasOrigin ? 25 : 50);
    if (!Number.isFinite(uncertaintyMs) || uncertaintyMs <= 0)
      throw new Error("jtce clock: uncertaintyMs must be a finite number > 0");
    return {
      domain: opts?.domain ?? "performance",
      monotonicMs,
      wallMs: hasOrigin ? origin + monotonicMs : this.sources.wallNowMs(),
      samplePosition: opts?.samplePosition ?? null,
      sampleRate: opts?.sampleRate ?? null,
      offsetMethod: hasOrigin
        ? "performance.timeOrigin+now"
        : "date-now-paired-at-anchor",
      // Asserted, not measured (QA H1) — deliberately not
      // optimistic either: an unpaired Date.now() pairing on a
      // phone is tens of ms at best. Callers with a real
      // measurement must say so explicitly via uncertaintyBasis.
      uncertaintyMs,
      uncertaintyBasis: opts?.uncertaintyBasis ?? "asserted-unmeasured",
    };
  }
}

export function browserClock(): JtceClock {
  const perf = typeof performance !== "undefined" ? performance : null;
  return new JtceClock({
    monotonicNowMs: () => (perf ? perf.now() : Date.now()),
    wallNowMs: () => Date.now(),
    timeOriginMs: perf && typeof perf.timeOrigin === "number" ? perf.timeOrigin : null,
  });
}
