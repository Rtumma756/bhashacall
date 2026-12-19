/**
 * JTCE-R1 listener rendered-range evidence (Astra Q1 completion).
 *
 * Honest claim ladder — never rounded up:
 *  - "unknown":        no evidence beyond existence.
 *  - "scheduled":      buffer handed to the audio graph (E1).
 *  - "estimated":      elapsed-time / getOutputTimestamp inference
 *                      only. NEVER completes a segment.
 *  - "graph-rendered": an AudioWorklet in the actual playback path
 *                      reported rendering quanta intersecting this
 *                      segment's scheduled graph window (E3, or E4
 *                      only when the contiguous ack covers the
 *                      WHOLE segment). Graph-rendered ≠ acoustic:
 *                      the graph can render into a muted route.
 *  - "acoustic":       only via an explicit external acoustic
 *                      method (mic capture); never inferred here.
 *  - "understood":     only via explicit human confirmation (E5).
 *
 * A segment is one scheduled AudioBufferSourceNode chunk, keyed by
 * segmentId + revisionId + room generation + listener. Acks with a
 * stale generation / mismatched revision are rejected and counted,
 * never applied. Cancellation freezes evidence; gaps stay gaps;
 * partial stays partial. Unknown stays unknown.
 */
import { mergeRanges, type SampleRange } from "./playback";

export type ClaimLevel =
  | "unknown" | "scheduled" | "estimated"
  | "graph-rendered" | "acoustic" | "understood";

export type SegmentOutcome =
  | "scheduled" | "rendering" | "completed" | "partial"
  | "cancelled" | "unknown";

export interface SegmentMeta {
  segmentId: string;
  /** Playback-attempt identity (R5.5A): a logical segment may
   * be attempted more than once (replay/recovery); each
   * attempt is distinct evidence, never a duplicate block. */
  logicalSegmentId?: string;
  playbackAttemptId?: string;
  /** Segment-local sample range this attempt covers. */
  attemptSampleRange?: { start: number; end: number };
  attemptReason?: string;
  revisionId: string;
  generation: number;
  listenerId: string;
  source: string; // engine path, e.g. "live" | "groq-orpheus"
  /** Segment length in graph (AudioContext) samples. */
  totalSamples: number;
  sampleRate: number;
  /** Graph frame at which the segment was scheduled to start
   * (round(startAtCtxTime * sampleRate)); null if unknowable —
   * then quantum acks cannot be mapped and stay unapplied. */
  scheduledStartFrame: number | null;
  /** False when the worklet tap could not be inserted (module not
   * ready / unsupported): outcome can only be unknown/estimated. */
  tapInserted: boolean;
}

export interface GraphQuantumAck {
  segmentId: string;
  revisionId: string;
  generation: number;
  /** Graph frames [start, end) the worklet rendered. */
  graphStart: number;
  graphEnd: number;
  /** Source-backed validation (R5.5A): frames in this batch
   * whose input source was present and non-silent. A batch
   * rendered from absent/zero input is graph-clock passage,
   * not rendering evidence. Absent = unvalidated legacy ack,
   * rejected for new evidence (never rounded up). */
  sourceNonZeroFrames?: number;
  sourcePresent?: boolean;
}

export interface OutputTimestampEstimate {
  method: "getOutputTimestamp" | "currentTime-elapsed";
  contextTime: number | null;
  outputTimestamp: number | null;
  estimatedRenderedSamples: number | null;
}

const MAX_RANGES = 1024;

export class RenderedSegment {
  outcome: SegmentOutcome = "scheduled";
  claim: ClaimLevel = "scheduled";
  renderedRanges: SampleRange[] = []; // segment-local [0,total)
  rejectedAcks = 0;
  zeroSourceAcks = 0;
  staleGenerationAcks = 0;
  unmappedAcks = 0;
  cancelReason: string | null = null;
  /** Graph frame at which rendering was stopped, if known: acks
   * at/after it are silence, never evidence (QA B1). */
  stopFrame: number | null = null;
  estimate: OutputTimestampEstimate | null = null;
  acousticMethod: string | null = null;
  understoodConfirmed = false;
  private terminal = false;

  constructor(readonly meta: SegmentMeta) {
    if (!meta.segmentId || !meta.revisionId || !meta.listenerId)
      throw new Error("jtce segment: segmentId/revisionId/listenerId required");
    if (!Number.isInteger(meta.generation) || meta.generation < 1)
      throw new Error("jtce segment: generation must be a positive integer");
    if (!Number.isInteger(meta.totalSamples) || meta.totalSamples <= 0)
      throw new Error("jtce segment: totalSamples must be a positive integer");
    if (!Number.isInteger(meta.sampleRate) || meta.sampleRate <= 0)
      throw new Error("jtce segment: sampleRate must be a positive integer");
    if (meta.scheduledStartFrame !== null &&
        (!Number.isInteger(meta.scheduledStartFrame) || meta.scheduledStartFrame < 0))
      throw new Error("jtce segment: scheduledStartFrame must be null or >= 0 integer");
  }

  get isTerminal(): boolean { return this.terminal; }

  /** Contiguous rendered prefix [0, n) — the ack that matters. */
  get contiguousAckSamples(): number {
    let ack = 0;
    for (const r of mergeRanges(this.renderedRanges)) {
      if (r.start > ack) break;
      ack = Math.max(ack, r.end);
    }
    return Math.min(ack, this.meta.totalSamples);
  }

  get renderedSamples(): number {
    return mergeRanges(this.renderedRanges)
      .reduce((s, r) => s + Math.max(0, Math.min(r.end, this.meta.totalSamples) - r.start), 0);
  }

  get coverage(): number { return this.renderedSamples / this.meta.totalSamples; }

  /** Unrendered intervals inside [0,total) — gaps stay visible. */
  gaps(): SampleRange[] {
    const out: SampleRange[] = [];
    let cursor = 0;
    for (const r of mergeRanges(this.renderedRanges)) {
      if (r.start > cursor) out.push({ start: cursor, end: Math.min(r.start, this.meta.totalSamples) });
      cursor = Math.max(cursor, r.end);
      if (cursor >= this.meta.totalSamples) return out;
    }
    if (cursor < this.meta.totalSamples) out.push({ start: cursor, end: this.meta.totalSamples });
    return out;
  }

  get fullyRendered(): boolean {
    return this.contiguousAckSamples >= this.meta.totalSamples && this.gaps().length === 0;
  }

  /**
   * Apply one worklet quantum ack. Returns the segment-local range
   * newly evidenced, or null when rejected/unmapped/empty.
   * Stale generation or revision mismatch: rejected + counted.
   */
  noteGraphQuantum(ack: GraphQuantumAck): SampleRange | null {
    if (ack.generation !== this.meta.generation) {
      this.staleGenerationAcks += 1; this.rejectedAcks += 1; return null;
    }
    if (ack.segmentId !== this.meta.segmentId || ack.revisionId !== this.meta.revisionId) {
      this.rejectedAcks += 1; return null;
    }
    if (ack.sourcePresent !== true ||
        typeof ack.sourceNonZeroFrames !== "number" ||
        !Number.isFinite(ack.sourceNonZeroFrames) ||
        ack.sourceNonZeroFrames <= 0) {
      this.zeroSourceAcks++; this.rejectedAcks++; return null;
    }
    if (!Number.isInteger(ack.graphStart) || !Number.isInteger(ack.graphEnd) ||
        ack.graphStart < 0 || ack.graphEnd <= ack.graphStart) {
      this.rejectedAcks += 1; return null;
    }
    if (this.terminal) { this.rejectedAcks += 1; return null; }
    if (!this.meta.tapInserted || this.meta.scheduledStartFrame === null) {
      this.unmappedAcks += 1; return null;
    }
    const base = this.meta.scheduledStartFrame;
    const graphEnd = this.stopFrame === null
      ? ack.graphEnd : Math.min(ack.graphEnd, this.stopFrame);
    const start = Math.max(0, ack.graphStart - base);
    // Source-backed credit: only source-nonzero frames are
    // credited, never the whole graph range on 1 frame of
    // source; impossible counts are rejected.
    const rangeLen = Math.max(0, graphEnd - ack.graphStart);
    if ((ack.sourceNonZeroFrames as number) > rangeLen) {
      this.zeroSourceAcks++; this.rejectedAcks++; return null;
    }
    const creditedEnd = ack.graphStart +
      Math.min(rangeLen, ack.sourceNonZeroFrames as number);
    const end = Math.min(this.meta.totalSamples,
      Math.min(graphEnd, creditedEnd) - base);
    if (end <= start) { this.unmappedAcks += 1; return null; }
    this.renderedRanges.push({ start, end });
    if (this.renderedRanges.length > MAX_RANGES)
      this.renderedRanges = mergeRanges(this.renderedRanges);
    if (this.claim !== "acoustic" && this.claim !== "understood")
      this.claim = "graph-rendered";
    if (this.outcome === "scheduled") this.outcome = "rendering";
    return { start, end };
  }

  /** Elapsed/output-timestamp inference. Raises claim to
   * "estimated" at most; NEVER completes, never graph evidence. */
  noteEstimate(est: OutputTimestampEstimate): void {
    this.estimate = est;
    if (this.claim === "scheduled" || this.claim === "unknown")
      this.claim = "estimated";
  }

  /** Acoustic claim: explicit external method only. */
  noteAcoustic(method: string): void {
    if (!method) throw new Error("jtce segment: acoustic method required");
    this.acousticMethod = method;
    if (this.claim !== "understood") this.claim = "acoustic";
  }

  /** Understood: explicit human confirmation only (E5). */
  noteUnderstood(): void {
    this.understoodConfirmed = true;
    this.claim = "understood";
  }

  /**
   * Source ended. Completed ONLY on full contiguous graph-rendered
   * coverage; some ranges => partial; none => unknown (an ended
   * signal / estimate never completes). False-completed = 0 by
   * construction.
   */
  finish(): SegmentOutcome {
    if (this.terminal) return this.outcome;
    this.terminal = true;
    if (this.fullyRendered) this.outcome = "completed";
    else if (this.renderedRanges.length) this.outcome = "partial";
    else {
      this.outcome = "unknown";
      if (this.claim === "scheduled") this.claim = "unknown";
      // estimated claim survives as estimated; outcome unknown.
    }
    return this.outcome;
  }

  /** Cancelled/stopped before natural end: evidence freezes.
   * Fully rendered before cancel stays completed-evidence but the
   * outcome is cancelled unless it had already finished. */
  cancel(reason: string, stopFrame?: number | null): SegmentOutcome {
    if (this.terminal) return this.outcome;
    this.terminal = true;
    this.cancelReason = reason;
    if (stopFrame != null && Number.isInteger(stopFrame) && stopFrame >= 0) {
      this.stopFrame = stopFrame;
      // Clamp any already-applied ranges to the stop frame: post-stop
      // silence quanta that raced in are not rendering evidence.
      if (this.meta.scheduledStartFrame !== null) {
        const localStop = Math.max(0, stopFrame - this.meta.scheduledStartFrame);
        this.renderedRanges = this.renderedRanges
          .map((r) => ({ start: r.start, end: Math.min(r.end, localStop) }))
          .filter((r) => r.end > r.start);
      }
    }
    this.outcome = this.renderedRanges.length && !this.fullyRendered
      ? "partial" : "cancelled";
    if (!this.renderedRanges.length &&
        (this.claim === "scheduled" || this.claim === "graph-rendered"))
      this.claim = "unknown";
    return this.outcome;
  }

  snapshot(): Record<string, unknown> {
    return {
      segmentId: this.meta.segmentId, revisionId: this.meta.revisionId,
      logicalSegmentId: this.meta.logicalSegmentId ?? null,
      playbackAttemptId: this.meta.playbackAttemptId ?? null,
      attemptSampleRange: this.meta.attemptSampleRange ?? null,
      attemptReason: this.meta.attemptReason ?? null,
      generation: this.meta.generation, listenerId: this.meta.listenerId,
      source: this.meta.source, totalSamples: this.meta.totalSamples,
      sampleRate: this.meta.sampleRate,
      scheduledStartFrame: this.meta.scheduledStartFrame,
      tapInserted: this.meta.tapInserted,
      outcome: this.outcome, claim: this.claim,
      contiguousAckSamples: this.contiguousAckSamples,
      renderedSamples: this.renderedSamples, coverage: this.coverage,
      gaps: this.gaps(), renderedRanges: mergeRanges(this.renderedRanges),
      rejectedAcks: this.rejectedAcks,
      staleGenerationAcks: this.staleGenerationAcks,
      unmappedAcks: this.unmappedAcks,
      cancelReason: this.cancelReason, stopFrame: this.stopFrame,
      estimate: this.estimate,
      acousticMethod: this.acousticMethod,
      understoodConfirmed: this.understoodConfirmed,
    };
  }
}

export interface SegmentSummary {
  total: number;
  byOutcome: Record<SegmentOutcome, number>;
  byClaim: Record<ClaimLevel, number>;
  /** Completed without full contiguous coverage — must be 0. */
  falseCompleted: number;
  staleGenerationAcks: number;
  rejectedAcks: number;
  unknownShare: number | null; // null when no terminal segments
}

export function summarizeSegments(segments: RenderedSegment[]): SegmentSummary {
  const byOutcome: Record<SegmentOutcome, number> = {
    scheduled: 0, rendering: 0, completed: 0, partial: 0, cancelled: 0, unknown: 0,
  };
  const byClaim: Record<ClaimLevel, number> = {
    unknown: 0, scheduled: 0, estimated: 0,
    "graph-rendered": 0, acoustic: 0, understood: 0,
  };
  let falseCompleted = 0, stale = 0, rejected = 0, terminal = 0;
  for (const s of segments) {
    byOutcome[s.outcome] += 1;
    byClaim[s.claim] += 1;
    if (s.outcome === "completed" && !s.fullyRendered) falseCompleted += 1;
    stale += s.staleGenerationAcks;
    rejected += s.rejectedAcks;
    if (s.isTerminal) terminal += 1;
  }
  return {
    total: segments.length, byOutcome, byClaim, falseCompleted,
    staleGenerationAcks: stale, rejectedAcks: rejected,
    unknownShare: terminal ? byOutcome.unknown / terminal : null,
  };
}
