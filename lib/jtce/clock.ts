/**
 * JTCE-001 clock model. Every timestamp is monotonic ms in a
 * named clock domain, with sample position/rate where the audio
 * stream provides them, plus a wall-clock anchor whose offset
 * method and uncertainty are stated — never hidden.
 * Astra Q2: combined cross-device uncertainty ≤80 ms target;
 * >100 ms is unsuitable for latency claims (report unmeasurable,
 * do not publish percentiles as ms truth). Logical ticks are
 * never presented as ms: `seq` on trace events is ordering only.
 */
export type ClockDomain =
  | "performance" // performance.now() on this device
  | "audio-context" // AudioContext.currentTime-derived
  | "capture-sample" // sample counter of a capture stream
  | "playback-sample" // sample counter of a playback stream
  | "wall"; // Date.now() only — weakest, labelled as such

export interface ClockAnchor {
  domain: ClockDomain;
  /** Monotonic ms in `domain` (never wall-clock ms). */
  monotonicMs: number;
  /** Wall-clock ms paired with monotonicMs at anchor time. */
  wallMs: number;
  samplePosition: number | null;
  sampleRate: number | null;
  /** How wallMs was paired: e.g. "performance.timeOrigin+now",
   * "date-now-at-capture", "server-anchored-offset". */
  offsetMethod: string;
  /** ± uncertainty of the wall pairing, ms. */
  uncertaintyMs: number;
}

export const CLOCK_TARGET_UNCERTAINTY_MS = 80;
export const CLOCK_MAX_UNCERTAINTY_MS = 100;

export type ClockSuitability = "ok" | "marginal" | "unsuitable";

export function clockSuitability(combinedUncertaintyMs: number): ClockSuitability {
  if (!Number.isFinite(combinedUncertaintyMs) || combinedUncertaintyMs < 0)
    return "unsuitable";
  if (combinedUncertaintyMs <= CLOCK_TARGET_UNCERTAINTY_MS) return "ok";
  if (combinedUncertaintyMs <= CLOCK_MAX_UNCERTAINTY_MS) return "marginal";
  return "unsuitable";
}

/** Conservative (linear sum, not RSS) combined uncertainty of two
 * anchors being compared across devices/domains. */
export function combinedUncertaintyMs(a: ClockAnchor, b: ClockAnchor): number {
  return Math.abs(a.uncertaintyMs) + Math.abs(b.uncertaintyMs);
}

export function latencyClaimAllowed(a: ClockAnchor, b: ClockAnchor): boolean {
  return clockSuitability(combinedUncertaintyMs(a, b)) !== "unsuitable";
}

export function samplesToMs(samples: number, sampleRate: number): number {
  if (!(sampleRate > 0)) throw new Error("jtce clock: sampleRate must be > 0");
  return (samples / sampleRate) * 1000;
}

export function msToSamples(ms: number, sampleRate: number): number {
  if (!(sampleRate > 0)) throw new Error("jtce clock: sampleRate must be > 0");
  return Math.round((ms / 1000) * sampleRate);
}

export interface ClockSources {
  monotonicNowMs: () => number;
  wallNowMs: () => number;
  /** e.g. performance.timeOrigin when available. */
  timeOriginMs?: number | null;
}

/** Monotonic clock that never goes backwards: a regressing source
 * is clamped to the last value and counted, not silently trusted. */
export class JtceClock {
  private lastMs = -Infinity;
  regressions = 0;
  constructor(private sources: ClockSources) {}

  nowMs(): number {
    const raw = this.sources.monotonicNowMs();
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
  }): ClockAnchor {
    const monotonicMs = this.nowMs();
    const origin = this.sources.timeOriginMs;
    const hasOrigin = typeof origin === "number" && Number.isFinite(origin);
    return {
      domain: opts?.domain ?? "performance",
      monotonicMs,
      wallMs: hasOrigin ? origin + monotonicMs : this.sources.wallNowMs(),
      samplePosition: opts?.samplePosition ?? null,
      sampleRate: opts?.sampleRate ?? null,
      offsetMethod: hasOrigin
        ? "performance.timeOrigin+now"
        : "date-now-paired-at-anchor",
      // Default is deliberately not optimistic: an unpaired
      // Date.now() pairing on a phone is tens of ms at best.
      uncertaintyMs: opts?.uncertaintyMs ?? (hasOrigin ? 25 : 50),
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
