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
 */
export type EvidenceLevel = "E0" | "E1" | "E2" | "E3" | "E4" | "E5";
export type PlaybackState =
  | "queued" | "scheduled" | "playing" | "paused"
  | "completed" | "partial" | "interrupted" | "unknown"
  | "superseded" | "cancelled" | "expired" | "undelivered" | "failed";

export interface SampleRange { start: number; end: number }

export function mergeRanges(ranges: SampleRange[]): SampleRange[] {
  const sorted = ranges
    .filter((r) => r.end > r.start)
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
  if (len <= 0) return 0;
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

  constructor(
    readonly deliveryId: string,
    readonly revisionId: string,
    readonly listenerId: string,
    /** Full sample range this delivery should render, if known. */
    readonly totalRange: SampleRange | null,
    readonly sampleRate: number | null,
    readonly critical = false,
  ) {}

  get terminal(): boolean { return TERMINAL.has(this.state); }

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

  /** Sample-evidenced rendered range — the only path to E3+. */
  noteRendered(range: SampleRange, outputRoute?: string | null): void {
    this.require(["playing", "paused"], "noteRendered");
    if (!(range.end >= range.start) || range.start < 0)
      throw new Error("jtce playback: rendered range must satisfy 0 <= start <= end");
    if (range.end > range.start) this.renderedRanges.push({ ...range });
    if (outputRoute !== undefined) this.outputRoute = outputRoute;
    if (this.renderedRanges.length) this.evidence = "E3";
  }

  pause(atSample: number | null): void {
    this.require(["playing"], "pause");
    this.state = "paused";
    // Verified offset only: null stays null (unknown offset),
    // it is never guessed from elapsed time.
    this.pausedAtSample = atSample;
  }

  resume(fromSample: number | null): void {
    this.require(["paused"], "resume");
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
      this.evidence = "E4";
    } else if (this.renderedRanges.length) {
      this.state = "partial";
      this.evidence = "E3";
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
    if (this.renderedRanges.length) this.evidence = "E3";
  }

  closeUnknown(reason: string): void {
    this.require(["queued", "scheduled", "playing", "paused"], "closeUnknown");
    this.state = this.renderedRanges.length ? "partial" : "unknown";
    this.interruptReason = reason;
  }

  supersede(): void { this.require(["queued","scheduled","playing","paused"], "supersede"); this.state = "superseded"; }
  cancel(): void { this.require(["queued","scheduled","playing","paused"], "cancel"); this.state = "cancelled"; }
  expire(): void { this.require(["queued","scheduled","playing","paused"], "expire"); this.state = "expired"; }
  fail(): void { this.require(["queued","scheduled","playing","paused"], "fail"); this.state = "failed"; }

  /** E5 — a human said they heard it. The ONLY path to heard. */
  humanConfirm(): void {
    this.heardConfirmed = true;
    this.evidence = "E5";
  }

  /** Delivered claim needs E3/E4 sample evidence (Astra Q1). */
  get deliveredEvidenced(): boolean {
    return this.state === "completed" ||
      (this.state === "partial" && this.evidence === "E3");
  }
}
