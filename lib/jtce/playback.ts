/**
 * JTCE-003 playback instrumentation + Astra Q1 evidence levels.
 * E0 none/unknown · E1 scheduled · E2 started · E3 rendered
 * ranges (sample-evidenced) · E4 completed (full range rendered)
 * · E5 human-confirmed heard (HUMAN-EVALUATED only, never
 * inferred). An API returning, a promise resolving, or an
 * `ended` event alone is NOT proof of rendered audio: such a
 * delivery closes `unknown` (or `partial` if some ranges were
 * evidenced), never rounded up to `completed`. "Heard" is only
 * ever set by an explicit human confirmation.
 *
 * QA fix round:
 *  - H3: `partial` only counts as delivered-evidenced at or
 *    above a minimum coverage of the total range — one rendered
 *    sample is not completeness. Unknown total ⇒ not evidenced.
 *  - H3: E5 human confirmation only from rendered/completed
 *    evidence (E3/E4); confirming an unevidenced delivery throws.
 *  - L8: rendered ranges overshooting the total are clamped to
 *    the total and the clamp is counted, never silently kept.
 *  - L8: superseding AFTER rendered evidence preserves the
 *    evidenced completeness instead of erasing it.
 *  - M5/M6: integer finite sample ranges only; rendered-range
 *    storage is merged/bounded.
 */
export type EvidenceLevel = "E0" | "E1" | "E2" | "E3" | "E4" | "E5";
export type PlaybackState =
  | "queued" | "scheduled" | "playing" | "paused"
  | "completed" | "partial" | "interrupted" | "unknown"
  | "superseded" | "cancelled" | "expired" | "undelivered" | "failed";

export interface SampleRange { start: number; end: number }

/** QA H3 minimum coverage for a partial to count as
 * delivered-evidenced. Below this it is accounted partial but
 * NOT completeness. */
export const MIN_PARTIAL_COVERAGE = 0.5;

const MAX_RENDERED_RANGES = 512;

function validRange(r: SampleRange, what: string): void {
  if (!r || !Number.isInteger(r.start) || !Number.isInteger(r.end) ||
      r.start < 0 || r.end < r.start)
    throw new Error(`jtce playback: ${what} must be integer samples with 0 <= start <= end`);
}

export function mergeRanges(ranges: SampleRange[]): SampleRange[] {
  const sorted = ranges
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .sort((a, b) => a.start - b.start);
  const out: SampleRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

export function rangeCoverage(rendered: SampleRange[], total: SampleRange): number {
  const len = total.end - total.start;
  if (!Number.isFinite(len) || len <= 0) return 0;
  let covered = 0;
  for (const r of mergeRanges(rendered)) {
    covered += Math.max(0, Math.min(r.end, total.end) - Math.max(r.start, total.start));
  }
  return covered / len;
}

const TERMINAL: ReadonlySet<PlaybackState> = new Set([
  "completed","partial","interrupted","unknown",
  "superseded","cancelled","expired","undelivered","failed",
]);

export class PlaybackDelivery {
  state: PlaybackState = "queued";
  evidence: EvidenceLevel = "E0";
  renderedRanges: SampleRange[] = [];
  outputRoute: string | null = null;
  pausedAtSample: number | null = null;
  /** Only ever true via humanConfirm(). Rendering ≠ heard. */
  heardConfirmed = false;
  interruptReason: string | null = null;
  /** QA L8: samples clamped off overshooting rendered ranges. */
  overshootClampedSamples = 0;
  /** QA L8: superseded after rendered evidence — completeness
   * evidenced before the supersede is preserved. */
  supersededAfterRender = false;

  constructor(
    readonly deliveryId: string,
    readonly revisionId: string,
    readonly listenerId: string,
    /** Full sample range this delivery should render, if known. */
    readonly totalRange: SampleRange | null,
    readonly sampleRate: number | null,
    readonly critical = false,
    /** Foreground at playback start (Gate A separates it). */
    readonly foreground = true,
  ) {
    if (!deliveryId || !revisionId || !listenerId)
      throw new Error("jtce playback: deliveryId/revisionId/listenerId required");
    if (totalRange) {
      validRange(totalRange, "totalRange");
      if (totalRange.end <= totalRange.start)
        throw new Error("jtce playback: totalRange must be non-empty");
    }
    if (sampleRate !== null &&
        (!Number.isInteger(sampleRate) || sampleRate <= 0))
      throw new Error("jtce playback: sampleRate must be null or a positive integer");
  }

  get terminal(): boolean { return TERMINAL.has(this.state); }

  /** Coverage of the total range actually evidenced, or null
   * when the total is unknown (completeness unknowable). */
  get coverage(): number | null {
    if (!this.totalRange) return null;
    return rangeCoverage(this.renderedRanges, this.totalRange);
  }

  private require(states: PlaybackState[], op: string): void {
    if (!states.includes(this.state))
      throw new Error(`jtce playback: illegal ${op} from ${this.state} (${this.deliveryId})`);
  }

  schedule(): void {
    this.require(["queued"], "schedule");
    this.state = "scheduled";
    this.evidence = "E1";
  }

  start(outputRoute?: string | null): void {
    this.require(["scheduled", "queued"], "start");
    this.state = "playing";
    this.evidence = "E2";
    if (outputRoute !== undefined) this.outputRoute = outputRoute;
  }

  /** Sample-evidenced rendered range — the only path to E3+.
   * Overshoot past the total range is clamped + counted (L8). */
  noteRendered(range: SampleRange, outputRoute?: string | null): void {
    this.require(["playing", "paused"], "noteRendered");
    validRange(range, "rendered range");
    let { start, end } = range;
    if (this.totalRange) {
      const clampedStart = Math.max(start, this.totalRange.start);
      const clampedEnd = Math.min(end, this.totalRange.end);
      const kept = Math.max(0, clampedEnd - clampedStart);
      this.overshootClampedSamples += (end - start) - kept;
      start = clampedStart;
      end = Math.max(clampedStart, clampedEnd);
    }
    if (end > start) {
      this.renderedRanges.push({ start, end });
      if (this.renderedRanges.length > MAX_RENDERED_RANGES)
        this.renderedRanges = mergeRanges(this.renderedRanges);
    }
    if (outputRoute !== undefined) this.outputRoute = outputRoute;
    if (this.renderedRanges.length && this.evidence !== "E5") this.evidence = "E3";
  }

  pause(atSample: number | null): void {
    this.require(["playing"], "pause");
    if (atSample !== null && (!Number.isInteger(atSample) || atSample < 0))
      throw new Error("jtce playback: pause offset must be null or a non-negative integer sample");
    this.state = "paused";
    // Verified offset only: null stays null (unknown offset),
    // it is never guessed from elapsed time.
    this.pausedAtSample = atSample;
  }

  resume(fromSample: number | null): void {
    this.require(["paused"], "resume");
    if (fromSample !== null && (!Number.isInteger(fromSample) || fromSample < 0))
      throw new Error("jtce playback: resume offset must be null or a non-negative integer sample");
    if (this.pausedAtSample !== null && fromSample !== null &&
        fromSample !== this.pausedAtSample)
      throw new Error("jtce playback: resume offset does not match verified pause offset");
    this.state = "playing";
    this.pausedAtSample = null;
  }

  /**
   * Close on an `ended`/completion signal. E4/completed ONLY if
   * rendered ranges evidence the full total range; otherwise
   * partial (some evidenced) or unknown (none evidenced).
   */
  finish(): PlaybackState {
    this.require(["playing", "paused", "scheduled", "queued"], "finish");
    if (this.totalRange && this.renderedRanges.length &&
        rangeCoverage(this.renderedRanges, this.totalRange) >= 1) {
      this.state = "completed";
      if (this.evidence !== "E5") this.evidence = "E4";
    } else if (this.renderedRanges.length) {
      this.state = "partial";
      if (this.evidence !== "E5") this.evidence = "E3";
    } else {
      this.state = "unknown";
      // Evidence stays at whatever was actually seen (E0–E2);
      // the outcome is unknown and never counts as delivered.
    }
    return this.state;
  }

  interrupt(reason: string): void {
    this.require(["queued", "scheduled", "playing", "paused"], "interrupt");
    this.state = this.renderedRanges.length ? "partial" : "interrupted";
    this.interruptReason = reason;
    if (this.renderedRanges.length && this.evidence !== "E5") this.evidence = "E3";
  }

  closeUnknown(reason: string): void {
    this.require(["queued", "scheduled", "playing", "paused"], "closeUnknown");
    this.state = this.renderedRanges.length ? "partial" : "unknown";
    this.interruptReason = reason;
    if (this.renderedRanges.length && this.evidence !== "E5") this.evidence = "E3";
  }

  supersede(): void {
    this.require(["queued","scheduled","playing","paused"], "supersede");
    // QA L8: evidence already rendered survives the supersede.
    this.supersededAfterRender = this.renderedRanges.length > 0;
    this.state = "superseded";
  }
  cancel(): void { this.require(["queued","scheduled","playing","paused"], "cancel"); this.state = "cancelled"; }
  expire(): void { this.require(["queued","scheduled","playing","paused"], "expire"); this.state = "expired"; }
  fail(): void { this.require(["queued","scheduled","playing","paused"], "fail"); this.state = "failed"; }

  /**
   * E5 — a human said they heard it. The ONLY path to heard,
   * and only from rendered/completed evidence (QA H3): a human
   * cannot confirm a delivery with no rendered ranges, and an
   * unevidenced unknown/interrupted delivery stays unconfirmed.
   */
  humanConfirm(): void {
    const rendered = this.renderedRanges.length > 0;
    const eligible =
      this.state === "completed" ||
      (this.state === "partial" && rendered) ||
      ((this.state === "playing" || this.state === "paused") && rendered) ||
      (this.state === "superseded" && this.supersededAfterRender);
    if (!eligible)
      throw new Error(
        `jtce playback: humanConfirm requires rendered/completed evidence (state=${this.state}, rendered=${rendered})`,
      );
    this.heardConfirmed = true;
    this.evidence = "E5";
  }

  /**
   * Delivered claim needs sample evidence at/above the minimum
   * coverage (QA H3): completed (full coverage by construction),
   * partial with coverage ≥ MIN_PARTIAL_COVERAGE, or superseded
   * after such rendering (L8). One sample, or an unknown total,
   * is never delivered-evidenced.
   */
  get deliveredEvidenced(): boolean {
    if (this.state === "completed") return true;
    const cov = this.coverage;
    if (cov === null || cov < MIN_PARTIAL_COVERAGE) return false;
    return this.state === "partial" ||
      (this.state === "superseded" && this.supersededAfterRender);
  }
}
