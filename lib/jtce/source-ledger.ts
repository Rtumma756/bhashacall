/**
 * JTCE-R2 — source-side speech anchor / audio evidence ledger.
 *
 * Flag-on only (?jtce=1). Records, per capture session, the
 * contiguous sample ranges a non-blocking tap actually saw on
 * the source path BEFORE app VAD / suppression / provider
 * submission, partitioned into speech/quiet/silence/muted spans
 * by local energy detection, plus what the app then did with
 * each range (selected / submitted / intentionally suppressed /
 * technically lost / evidence unavailable) and what the provider
 * returned (explicitly linked only — semantic alignment is R3
 * and is NEVER inferred here).
 *
 * Honesty rules:
 *  - Captured-source evidence is NOT semantic ground truth: a
 *    span proves audio energy existed in a range, not what was
 *    said, by whom, or that it was intelligible.
 *  - VAD never determines whether audio existed: silence and
 *    quiet/VAD-rejected ranges are spans too, on the same
 *    capture timeline.
 *  - `submitted` is recorded only where code actually hands
 *    audio to a provider path; everything else stays
 *    captured/selected/unknown with a stated disposition.
 *  - No raw audio is retained or emitted: ranges, energy
 *    aggregates and counters only. Provider response text is
 *    never stored (length only).
 *  - Bounded memory: span/mark/response caps evict oldest with
 *    an explicit overflow marker + counters — never silent loss.
 *  - After End (BY DESIGN, fix round 1 / LOW 6): new capture
 *    quanta are rejected and counted, never appended — except an
 *    epoch-tagged self-flush quantum (the tap's final partial
 *    batch, flushed before End but delivered async), which is
 *    accounted into its own epoch. Submission marks and provider
 *    responses after End are ACCEPTED by design: an in-flight
 *    turn legitimately resolves after capture ends, and dropping
 *    its submitted/recognized evidence would falsify the ledger.
 *    Marks after End carry a `mark-after-session-end` marker.
 *    The spec fixtures cover quanta/lifecycle rejection; this
 *    paragraph is the explicit record for marks/responses.
 *  - Gap-tolerant coalescing (fix round 2 / HIGH 1): Live marks
 *    are mono windows converted via the last tap quantum's
 *    receipt anchor, so bounded receipt jitter shifts each
 *    converted range and consecutive ranges gap on ~half the
 *    frames. Same-key marks therefore merge across a small gap
 *    (COALESCE_GAP_MS), BUT the mark stores the EXACT disjoint
 *    interval list internally: the exported `range` is only the
 *    envelope, `unionSamples` is the exact marked total, and
 *    `bridgedGapSamples` (= envelope - union) is the jitter-gap
 *    total that was bridged for coalescing and is NEVER counted
 *    as selected/submitted/suppressed. Per-span accounting
 *    unions the exact intervals, so bridging cannot overclaim
 *    across a real gap either. A mark seals at
 *    MAX_INTERVALS_PER_MARK intervals (next gapped range starts
 *    a fresh mark for the key), bounding mark size, snapshot
 *    cost and memory; the interval list itself is not exported
 *    in snapshot/fourTracks (bounded projection, like spanCap)
 *    — envelope + union + bridged-gap stats are.
 */

export type SourceCaptureKind = "local-mic" | "engine-input";
export type SpanClass = "speech" | "quiet" | "silence" | "muted";
export type SubmissionState =
  | "captured" | "selected" | "submitted"
  | "recognized" | "unrecognized" | "unknown";
export type SubmissionDisposition =
  | "pending" | "none" | "intentional-suppression"
  | "technical-loss" | "unavailable";
export type MarkOutcome =
  | "selected" | "submitted" | "suppressed" | "lost" | "unavailable";
export type MarkAssociation =
  | "exact-range" | "time-window-estimated" | "unresolved";
export type SourceLifecycleKind =
  | "mute" | "unmute" | "suspend" | "resume" | "reconnect"
  | "end" | "rate-change" | "telemetry-gap" | "unavailable";

export interface SourceRange { start: number; end: number }

export interface SourceQuantum {
  graphStart: number;
  graphEnd: number;
  /** RMS of the quantum batch, 0..1. Energy only, no audio. */
  rms: number;
  peak: number;
  /** Monotonic timestamp (ms) at graphEnd. */
  monoMs: number;
  /** Capture epoch this quantum belongs to (fix round 1 /
   * MEDIUM 4). The tap closure captures it at attach time, so a
   * flush delivered after a retarget/End still lands in the
   * epoch it was captured in. Absent = current epoch, and
   * untagged quanta after End are rejected as before. */
  epoch?: number;
}

export interface CaptureSessionMeta {
  sessionId: string;
  roomId: string | null;
  participantId: string;
  generation: number;
  kind: SourceCaptureKind;
  /** Engine/provider path this capture feeds, when known. */
  provider: string | null;
  sampleRate: number;
  monoMs: number;
  /** False = tap module unavailable; evidence is unknown. */
  tapInserted: boolean;
}

export interface SourceSpan {
  spanId: string;
  sessionId: string;
  participantId: string;
  generation: number;
  epoch: number;
  sampleRate: number;
  range: SourceRange;
  monoStartMs: number;
  monoEndMs: number;
  spanClass: SpanClass;
  peakRms: number;
  peak: number;
  quanta: number;
  closed: boolean;
  closeReason: string | null;
  audioRetained: false;
}

/** Gap tolerance for same-key mark coalescing (fix round 2 /
 * HIGH 1), in ms of capture time, converted to samples via the
 * session sampleRate. 50 ms ≈ 2.5 Live frames (20 ms) and
 * >2 tap quanta @48 kHz (1024f ≈ 21.3 ms): it absorbs the
 * differential receipt-anchor jitter between consecutive
 * frames (each anchor error is bounded by tap delivery delay;
 * QA showed even ±0.05 ms jitter defeats touch-only merging)
 * while staying well below any semantically real suppression /
 * loss interval. Exactness does not depend on this bound —
 * bridged gaps are excluded from union accounting (see header)
 * — it only decides envelope grouping. */
export const COALESCE_GAP_MS = 50;
/** Seal a coalesced mark once it holds this many exact
 * intervals; the next gapped same-key range starts a fresh
 * mark. Bounds per-mark memory/snapshot cost: at Live rate
 * with a gap on every frame that is ~1 mark per 512 frames
 * (~10 s) per key, far under the mark cap. */
export const MAX_INTERVALS_PER_MARK = 512;
/** Bound on epoch-tagged late-flush quanta accepted per flush
 * episode (after a retarget, and again after End; LOW). A tap
 * flush is ONE partial batch (<=1024f); 4 tolerates split
 * batches while barring a stale tap streaming into a dead
 * epoch indefinitely. Excess is rejected + counted + marked. */
export const MAX_LATE_FLUSH_QUANTA = 4;

export interface SubmissionMark {
  markId: string;
  sessionId: string;
  epoch: number;
  /** Envelope of the exact intervals in the session epoch
   * (first interval start .. last interval end); null =
   * unresolved. The envelope may span bridged jitter gaps —
   * use unionSamples, never envelope length, as the marked
   * total. */
  range: SourceRange | null;
  outcome: MarkOutcome;
  reason: string;
  provider: string | null;
  association: MarkAssociation;
  monoMs: number;
  /** How many raw marks coalesced into this one (>= 1). */
  count: number;
  /** Exact marked samples: union length of the mark's
   * intervals. Bridged gaps are excluded. */
  unionSamples: number;
  /** Number of exact disjoint intervals coalesced here. */
  intervalCount: number;
  /** Gaps bridged for coalescing (receipt-jitter artifact). */
  bridgedGapCount: number;
  /** Samples inside bridged gaps: envelope - unionSamples.
   * Never counted toward any outcome total. */
  bridgedGapSamples: number;
}

/** Internal mark: exact disjoint sorted intervals behind the
 * exported envelope. Not serialized (bounded projection). */
interface InternalMark extends SubmissionMark {
  intervals: SourceRange[];
}

export interface ProviderResponse {
  responseId: string;
  provider: string;
  monoMs: number;
  kind: "heard" | "translated" | "empty" | "error";
  /** Length only — response text is never stored here. */
  textLength: number;
  /** Capture session this response belongs to, when the caller
   * knows it. Link targets are validated against it (LOW 5):
   * a span from another session/participant never paints. */
  sessionId: string | null;
  /** Explicit code-level / annotation links only. Empty = unlinked.
   * Invalid targets (nonexistent / other session) are stripped
   * at record time and counted, never painted. */
  linkedSpanIds: string[];
  association: "explicit" | "unlinked";
  /** Fixture/annotation label, e.g. "unsupported-output", "omits". */
  annotation: string | null;
}

export interface LedgerMarker {
  seq: number;
  kind: string;
  sessionId: string | null;
  monoMs: number;
  detail: string;
  range: SourceRange | null;
}

export interface SpanSubmission {
  state: SubmissionState;
  disposition: SubmissionDisposition;
  reason: string | null;
  partial: boolean;
  selectedSamples: number;
  submittedSamples: number;
  suppressedSamples: number;
  lostSamples: number;
  unavailableSamples: number;
  providers: string[];
  linkedResponseIds: string[];
}

interface SessionState extends CaptureSessionMeta {
  epoch: number;
  state: "capturing" | "suspended" | "ended";
  muted: boolean;
  lastGraphEnd: number | null;
  lastMonoMs: number | null;
  anchor: { graphEnd: number; monoMs: number } | null;
  openSpan: SourceSpan | null;
  quantaSeen: number;
  samplesSeen: number;
  endReason: string | null;
  /** Late-flush quanta accepted in the current flush episode
   * (reset on retarget/End); bounded, see MAX_LATE_FLUSH_QUANTA. */
  lateFlushUsed: number;
}

export interface SourceLedgerOpts {
  maxSpans?: number;
  maxMarks?: number;
  maxResponses?: number;
  maxMarkers?: number;
  /** RMS at/above = speech (aligns app silence gates ~0.004). */
  speechRms?: number;
  /** RMS at/above = quiet (below app VAD, still preserved). */
  quietRms?: number;
  /** Long spans split so submission painting stays granular. */
  maxSpanMs?: number;
}

/** Union length of clipped intervals (HIGH 2): overlapping or
 * duplicate marks for one outcome must never double-count. */
function unionLength(intervals: SourceRange[]): number {
  if (!intervals.length) return 0;
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  let total = 0, curStart = sorted[0].start, curEnd = sorted[0].end;
  for (let i = 1; i < sorted.length; i++) {
    const iv = sorted[i];
    if (iv.start > curEnd) { total += curEnd - curStart; curStart = iv.start; curEnd = iv.end; }
    else if (iv.end > curEnd) curEnd = iv.end;
  }
  return total + (curEnd - curStart);
}

interface SubmissionContext {
  /** Marks grouped `sessionId:epoch`, ranged only, sorted by start. */
  marksByKey: Map<string, InternalMark[]>;
  responsesBySpan: Map<string, ProviderResponse[]>;
}

export class SourceLedger {
  private sessions = new Map<string, SessionState>();
  private spans: SourceSpan[] = [];
  private marks: InternalMark[] = [];
  private responses: ProviderResponse[] = [];
  private markers: LedgerMarker[] = [];
  private seq = 0;
  private spanSeq = 0;
  private markSeq = 0;
  readonly maxSpans: number;
  readonly maxMarks: number;
  readonly maxResponses: number;
  readonly maxMarkers: number;
  readonly speechRms: number;
  readonly quietRms: number;
  readonly maxSpanMs: number;
  // Counted, never silent.
  rejectedAfterEnd = 0;
  rejectedInvalid = 0;
  overflowSpans = 0;
  overflowMarks = 0;
  overflowResponses = 0;
  overflowMarkers = 0;
  unresolvedMarks = 0;
  gaps = 0;
  gapSamples = 0;
  /** Response links stripped as nonexistent/other-session (LOW 5). */
  invalidResponseLinks = 0;
  /** Epoch-tagged flush quanta accounted after retarget/End. */
  lateFlushQuanta = 0;
  /** Latest mark per session|epoch|outcome|reason|provider, for
   * interleaving-proof coalescing (HIGH 1). Entries are dropped
   * when their mark is evicted by the cap. */
  private lastMarkByKey = new Map<string, InternalMark>();

  constructor(opts: SourceLedgerOpts = {}) {
    this.maxSpans = opts.maxSpans ?? 4000;
    this.maxMarks = opts.maxMarks ?? 8000;
    this.maxResponses = opts.maxResponses ?? 1000;
    this.maxMarkers = opts.maxMarkers ?? 2000;
    this.speechRms = opts.speechRms ?? 0.004;
    this.quietRms = opts.quietRms ?? 0.0005;
    this.maxSpanMs = opts.maxSpanMs ?? 15000;
  }

  private marker(kind: string, sessionId: string | null, monoMs: number,
    detail: string, range: SourceRange | null = null): void {
    this.markers.push({ seq: ++this.seq, kind, sessionId, monoMs, detail, range });
    if (this.markers.length > this.maxMarkers) {
      this.markers.splice(0, this.markers.length - this.maxMarkers);
      this.overflowMarkers += 1;
    }
  }

  beginSession(meta: CaptureSessionMeta): boolean {
    if (!meta.sessionId || !meta.participantId ||
        !Number.isFinite(meta.sampleRate) || meta.sampleRate <= 0 ||
        !Number.isFinite(meta.monoMs)) {
      this.rejectedInvalid += 1;
      return false;
    }
    if (this.sessions.has(meta.sessionId)) {
      this.rejectedInvalid += 1;
      this.marker("duplicate-session-rejected", meta.sessionId, meta.monoMs,
        "sessionId already exists");
      return false;
    }
    // Drop/rejoin: a fresh session for the same participant+kind
    // supersedes a still-open one (separate generations stay
    // separate sessions; the old one is closed, not merged).
    for (const s of this.sessions.values()) {
      if (s.state !== "ended" && s.participantId === meta.participantId &&
          s.kind === meta.kind && s.provider === meta.provider) {
        this.closeSpan(s, "superseded-by-rejoin");
        s.state = "ended";
        s.lateFlushUsed = 0; // its tap flush may still land
        s.endReason = "superseded-by-rejoin";
        this.marker("session-superseded", s.sessionId, meta.monoMs,
          `replaced by ${meta.sessionId} g${meta.generation}`);
      }
    }
    const s: SessionState = {
      ...meta, epoch: 1, state: "capturing", muted: false,
      lastGraphEnd: null, lastMonoMs: null, anchor: null,
      openSpan: null, quantaSeen: 0, samplesSeen: 0, endReason: null,
      lateFlushUsed: 0,
    };
    this.sessions.set(meta.sessionId, s);
    this.marker("session-started", meta.sessionId, meta.monoMs,
      `${meta.kind} participant=${meta.participantId} g=${meta.generation} ` +
      `rate=${meta.sampleRate} tap=${meta.tapInserted ? "worklet" : "none-unknown"}`);
    if (!meta.tapInserted) {
      this.marker("evidence-unavailable", meta.sessionId, meta.monoMs,
        "tap-not-inserted: capture evidence unknown, audio path untouched");
    }
    return true;
  }

  private classify(s: SessionState, rms: number): SpanClass {
    if (s.muted) return "muted";
    if (rms >= this.speechRms) return "speech";
    if (rms >= this.quietRms) return "quiet";
    return "silence";
  }

  private evictSpans(s: SessionState, monoMs: number): void {
    if (this.spans.length > this.maxSpans) {
      const evicted = this.spans.length - this.maxSpans;
      this.spans.splice(0, evicted);
      this.overflowSpans += evicted;
      this.marker("overflow", s.sessionId, monoMs,
        `span cap ${this.maxSpans}: evicted ${evicted} oldest span(s), total evicted ${this.overflowSpans}`);
    }
  }

  private closeSpan(s: SessionState, reason: string): void {
    if (!s.openSpan) return;
    s.openSpan.closed = true;
    s.openSpan.closeReason = reason;
    this.spans.push(s.openSpan);
    s.openSpan = null;
    this.evictSpans(s, s.lastMonoMs ?? 0);
  }

  /** Account an epoch-tagged flush quantum into its own epoch
   * (MEDIUM 4): extends the epoch's last span when contiguous
   * and same class, else appends a closed `late-flush` span.
   * A quantum already fully covered is a duplicate flush —
   * counted invalid, never double-counted, never after-end. */
  private noteLateFlushQuantum(s: SessionState, q: SourceQuantum, epoch: number): boolean {
    const cls = this.classify(s, q.rms);
    let last: SourceSpan | null = null;
    for (let i = this.spans.length - 1; i >= 0; i--) {
      const sp = this.spans[i];
      if (sp.sessionId === s.sessionId && sp.epoch === epoch) { last = sp; break; }
    }
    if (last && q.graphEnd <= last.range.end) {
      this.rejectedInvalid += 1;
      this.marker("late-flush-duplicate", s.sessionId, q.monoMs,
        `epoch ${epoch} range ${q.graphStart}-${q.graphEnd} already covered`);
      return false;
    }
    if (s.lateFlushUsed >= MAX_LATE_FLUSH_QUANTA) {
      // LOW bound: one flush batch is legitimate; a stale tap
      // streaming into a dead epoch is not.
      if (s.state === "ended") this.rejectedAfterEnd += 1;
      else this.rejectedInvalid += 1;
      this.marker("late-flush-bound-exceeded", s.sessionId, q.monoMs,
        `epoch ${epoch} range ${q.graphStart}-${q.graphEnd} rejected: ` +
        `>${MAX_LATE_FLUSH_QUANTA} late-flush quanta in this episode`);
      return false;
    }
    if (last && last.spanClass === cls &&
        q.graphStart <= last.range.end && q.graphEnd > last.range.end) {
      last.range.end = q.graphEnd;
      last.monoEndMs = Math.max(last.monoEndMs, q.monoMs);
      last.peakRms = Math.max(last.peakRms, q.rms);
      last.peak = Math.max(last.peak, q.peak);
      last.quanta += 1;
    } else {
      this.spans.push({
        spanId: `${s.sessionId}-span-${++this.spanSeq}`,
        sessionId: s.sessionId, participantId: s.participantId,
        generation: s.generation, epoch, sampleRate: s.sampleRate,
        range: { start: q.graphStart, end: q.graphEnd },
        monoStartMs: q.monoMs - ((q.graphEnd - q.graphStart) / s.sampleRate) * 1000,
        monoEndMs: q.monoMs, spanClass: cls,
        peakRms: q.rms, peak: q.peak, quanta: 1,
        closed: true, closeReason: "late-flush", audioRetained: false,
      });
      this.evictSpans(s, q.monoMs);
    }
    s.quantaSeen += 1;
    s.samplesSeen += q.graphEnd - q.graphStart;
    s.lateFlushUsed += 1;
    this.lateFlushQuanta += 1;
    this.marker("late-flush-quantum", s.sessionId, q.monoMs,
      `epoch ${epoch} range ${q.graphStart}-${q.graphEnd} accounted after ` +
      (s.state === "ended" ? "end" : "retarget"));
    return true;
  }

  noteQuantum(sessionId: string, q: SourceQuantum): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) { this.rejectedInvalid += 1; return false; }
    if (!Number.isInteger(q.graphStart) || !Number.isInteger(q.graphEnd) ||
        q.graphEnd <= q.graphStart || !Number.isFinite(q.rms) || q.rms < 0 ||
        !Number.isFinite(q.peak) || q.peak < 0 || !Number.isFinite(q.monoMs) ||
        (q.epoch !== undefined && (!Number.isInteger(q.epoch) || q.epoch < 1))) {
      this.rejectedInvalid += 1;
      return false;
    }
    // MEDIUM 4: an epoch-tagged quantum from an earlier epoch is
    // a tap flush delivered async after a retarget (or after End
    // when a retarget immediately preceded it). Account it into
    // ITS epoch; never disturb the current epoch's state, and
    // never count it rejected-after-end. Untagged quanta after
    // End, and future-epoch quanta, stay rejected.
    if (q.epoch !== undefined && q.epoch > s.epoch) {
      this.rejectedInvalid += 1;
      return false;
    }
    if (s.state === "ended") {
      if (q.epoch !== undefined) return this.noteLateFlushQuantum(s, q, q.epoch);
      this.rejectedAfterEnd += 1;
      return false;
    }
    if (q.epoch !== undefined && q.epoch < s.epoch) {
      return this.noteLateFlushQuantum(s, q, q.epoch);
    }
    if (s.state === "suspended") {
      // Graph clock must not advance while suspended; if quanta
      // arrive anyway they are a discontinuity, not evidence.
      this.rejectedInvalid += 1;
      this.marker("quantum-while-suspended", sessionId, q.monoMs,
        `range ${q.graphStart}-${q.graphEnd} rejected`);
      return false;
    }
    let start = q.graphStart;
    if (s.lastGraphEnd !== null) {
      if (q.graphStart > s.lastGraphEnd) {
        this.gaps += 1;
        this.gapSamples += q.graphStart - s.lastGraphEnd;
        this.closeSpan(s, "gap");
        this.marker("gap", sessionId, q.monoMs,
          `missing ${q.graphStart - s.lastGraphEnd} samples (telemetry/capture discontinuity)`,
          { start: s.lastGraphEnd, end: q.graphStart });
      } else if (q.graphStart < s.lastGraphEnd) {
        // Overlap/regression: never double-count samples.
        this.marker("overlap-clamped", sessionId, q.monoMs,
          `quantum ${q.graphStart}-${q.graphEnd} overlaps accounted end ${s.lastGraphEnd}`);
        if (q.graphEnd <= s.lastGraphEnd) { this.rejectedInvalid += 1; return false; }
        start = s.lastGraphEnd;
      }
    }
    if (s.lastMonoMs !== null && q.monoMs < s.lastMonoMs) {
      this.marker("monotonic-regression", sessionId, q.monoMs,
        `mono ${q.monoMs} < last ${s.lastMonoMs}; range kept, clock flagged`);
    }
    const cls = this.classify(s, q.rms);
    const maxSpanSamples = Math.round((this.maxSpanMs / 1000) * s.sampleRate);
    if (s.openSpan && (s.openSpan.spanClass !== cls ||
        s.openSpan.range.end - s.openSpan.range.start >= maxSpanSamples)) {
      this.closeSpan(s, s.openSpan.spanClass !== cls ? "class-change" : "max-span-split");
    }
    if (!s.openSpan) {
      s.openSpan = {
        spanId: `${sessionId}-span-${++this.spanSeq}`,
        sessionId, participantId: s.participantId, generation: s.generation,
        epoch: s.epoch, sampleRate: s.sampleRate,
        range: { start, end: q.graphEnd },
        monoStartMs: q.monoMs - ((q.graphEnd - start) / s.sampleRate) * 1000,
        monoEndMs: q.monoMs, spanClass: cls,
        peakRms: q.rms, peak: q.peak, quanta: 0,
        closed: false, closeReason: null, audioRetained: false,
      };
    }
    const span = s.openSpan;
    span.range.end = q.graphEnd;
    span.monoEndMs = q.monoMs;
    span.peakRms = Math.max(span.peakRms, q.rms);
    span.peak = Math.max(span.peak, q.peak);
    span.quanta += 1;
    s.lastGraphEnd = q.graphEnd;
    s.lastMonoMs = q.monoMs;
    s.anchor = { graphEnd: q.graphEnd, monoMs: q.monoMs };
    s.quantaSeen += 1;
    s.samplesSeen += q.graphEnd - start;
    return true;
  }

  noteLifecycle(sessionId: string, kind: SourceLifecycleKind,
    opts: { monoMs: number; sampleRate?: number; detail?: string }): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) { this.rejectedInvalid += 1; return false; }
    if (s.state === "ended") {
      if (kind === "end") return true; // idempotent repeat End
      this.rejectedAfterEnd += 1;
      return false;
    }
    const monoMs = Number.isFinite(opts.monoMs) ? opts.monoMs : (s.lastMonoMs ?? 0);
    switch (kind) {
      case "mute":
        if (!s.muted) { this.closeSpan(s, "mute"); s.muted = true; }
        break;
      case "unmute":
        if (s.muted) { this.closeSpan(s, "unmute"); s.muted = false; }
        break;
      case "suspend":
        this.closeSpan(s, "suspend");
        s.state = "suspended";
        break;
      case "resume":
        if (s.state === "suspended") {
          s.state = "capturing";
          // Samples during suspension are unknown, not silence.
          this.marker("discontinuity", sessionId, monoMs,
            "resume after suspend: suspended interval is unavailable evidence, not silence");
          s.lastGraphEnd = null; // next quantum re-anchors; no fabricated gap size
        }
        break;
      case "reconnect":
        this.closeSpan(s, "reconnect");
        s.epoch += 1;
        s.lateFlushUsed = 0; // old tap's flush episode
        s.lastGraphEnd = null;
        s.anchor = null;
        break;
      case "rate-change": {
        this.closeSpan(s, "rate-change");
        const rate = opts.sampleRate;
        if (rate && Number.isFinite(rate) && rate > 0 && rate !== s.sampleRate) {
          s.sampleRate = rate;
        }
        s.epoch += 1; // ranges restart in a new epoch, never mixed
        s.lateFlushUsed = 0; // old tap's flush episode
        s.lastGraphEnd = null;
        s.anchor = null;
        break;
      }
      case "telemetry-gap":
        this.closeSpan(s, "telemetry-gap");
        s.lastGraphEnd = null;
        break;
      case "unavailable":
        break;
      case "end":
        this.closeSpan(s, "end");
        s.state = "ended";
        s.lateFlushUsed = 0; // final flush episode
        s.endReason = opts.detail ?? "end";
        break;
    }
    this.marker(`lifecycle-${kind}`, sessionId, monoMs,
      opts.detail ?? kind);
    return true;
  }

  /** Convert a monotonic window to graph frames via the last
   * quantum anchor. Estimated by construction — labelled so. */
  private monoToRange(s: SessionState, monoStartMs: number, monoEndMs: number): SourceRange | null {
    if (!s.anchor || monoEndMs < monoStartMs) return null;
    const toGraph = (mono: number) =>
      Math.round(s.anchor!.graphEnd + ((mono - s.anchor!.monoMs) / 1000) * s.sampleRate);
    const start = toGraph(monoStartMs);
    const end = Math.max(start, toGraph(monoEndMs));
    return { start, end };
  }

  /**
   * Record what the app did with a captured range. Callers mark
   * `submitted` ONLY at the actual provider hand-off site.
   */
  markRange(sessionId: string, input: {
    range?: SourceRange;
    monoStartMs?: number;
    monoEndMs?: number;
    outcome: MarkOutcome;
    reason: string;
    provider?: string | null;
    monoMs: number;
  }): SubmissionMark | null {
    const s = this.sessions.get(sessionId);
    if (!s) { this.rejectedInvalid += 1; return null; }
    if (s.state === "ended" && input.outcome !== "unavailable") {
      // BY DESIGN (LOW 6): a submission resolving after capture
      // End is still real (in-flight turn); only new capture
      // quanta are barred. Marks are accepted but flagged when
      // the session already ended. Same for provider responses
      // in noteResponse — see the header honesty rules.
      this.marker("mark-after-session-end", sessionId, input.monoMs,
        `${input.outcome}:${input.reason} (in-flight resolution)`);
    }
    let range: SourceRange | null = null;
    let association: MarkAssociation = "unresolved";
    if (input.range && Number.isInteger(input.range.start) &&
        Number.isInteger(input.range.end) && input.range.end > input.range.start) {
      range = { ...input.range };
      association = "exact-range";
    } else if (input.monoStartMs !== undefined && input.monoEndMs !== undefined) {
      range = this.monoToRange(s, input.monoStartMs, input.monoEndMs);
      association = range ? "time-window-estimated" : "unresolved";
    }
    if (!range) this.unresolvedMarks += 1;
    const provider = input.provider ?? s.provider;
    // HIGH 1: coalesce per outcome+reason+provider within the
    // session epoch, NOT just against the previous mark. Live
    // alternates selected/submitted every ~20 ms frame; checking
    // only the last mark defeated coalescing (~100 marks/s, cap
    // in ~80 s). Fix round 2: merging is also gap-tolerant —
    // mono-window ranges converted via a jittered receipt anchor
    // gap on ~half the frames even at ±0.05 ms jitter, which
    // re-minted ~50 marks/s/key and hit the cap in minutes.
    // Same-key ranges merge across a gap <= COALESCE_GAP_MS
    // (samples via sampleRate), but the EXACT intervals are
    // stored: bridged gap samples are excluded from union
    // accounting, so coalescing never overclaims. A mark seals
    // at MAX_INTERVALS_PER_MARK intervals. Unresolved marks
    // (buffered-flush pieces) coalesce by key too, raw count
    // preserved.
    const key = `${sessionId}|${s.epoch}|${input.outcome}|${input.reason}|${provider ?? ""}`;
    const prev = this.lastMarkByKey.get(key);
    if (prev && prev.epoch === s.epoch) {
      if (!range && !prev.range) {
        prev.count += 1;
        prev.monoMs = input.monoMs;
        return this.projectMark(prev);
      }
      if (range && prev.range) {
        const tol = Math.round((COALESCE_GAP_MS / 1000) * s.sampleRate);
        const gapAfter = range.start - prev.range.end;
        const gapBefore = prev.range.start - range.end;
        if (gapAfter <= tol && gapBefore <= tol &&
            !(this.wouldAddInterval(prev, range) &&
              prev.intervals.length >= MAX_INTERVALS_PER_MARK)) {
          this.insertInterval(prev, range);
          prev.count += 1;
          prev.monoMs = input.monoMs;
          if (association === "time-window-estimated") prev.association = association;
          return this.projectMark(prev);
        }
        // Gap beyond tolerance (a real interval between marks)
        // or prev sealed at the interval cap: fall through and
        // mint a fresh mark for the key. Union accounting stays
        // exact across marks either way.
      }
    }
    const mark: InternalMark = {
      markId: `${sessionId}-mark-${++this.markSeq}`,
      sessionId, epoch: s.epoch, range, outcome: input.outcome,
      reason: input.reason, provider,
      association, monoMs: input.monoMs, count: 1,
      unionSamples: range ? range.end - range.start : 0,
      intervalCount: range ? 1 : 0,
      bridgedGapCount: 0, bridgedGapSamples: 0,
      intervals: range ? [{ ...range }] : [],
    };
    this.marks.push(mark);
    this.lastMarkByKey.set(key, mark);
    if (this.marks.length > this.maxMarks) {
      const evicted = this.marks.length - this.maxMarks;
      const gone = this.marks.splice(0, evicted);
      for (const g of gone) {
        const gk = `${g.sessionId}|${g.epoch}|${g.outcome}|${g.reason}|${g.provider ?? ""}`;
        if (this.lastMarkByKey.get(gk) === g) this.lastMarkByKey.delete(gk);
      }
      this.overflowMarks += evicted;
      this.marker("overflow", sessionId, input.monoMs,
        `mark cap ${this.maxMarks}: evicted ${evicted} oldest mark(s), total evicted ${this.overflowMarks}`);
    }
    return this.projectMark(mark);
  }

  /** Exported mark shape: envelope + exact union/bridged-gap
   * stats, without the internal interval list (bounded
   * projection; per-span accounting uses the intervals). */
  private projectMark(m: InternalMark): SubmissionMark {
    return {
      markId: m.markId, sessionId: m.sessionId, epoch: m.epoch,
      range: m.range ? { ...m.range } : null,
      outcome: m.outcome, reason: m.reason, provider: m.provider,
      association: m.association, monoMs: m.monoMs, count: m.count,
      unionSamples: m.unionSamples, intervalCount: m.intervalCount,
      bridgedGapCount: m.bridgedGapCount,
      bridgedGapSamples: m.bridgedGapSamples,
    };
  }

  /** Would inserting `range` add a new disjoint interval (vs
   * merging into / filling between existing ones)? Intervals
   * are sorted, disjoint, non-touching (canonical form). */
  private wouldAddInterval(mark: InternalMark, range: SourceRange): boolean {
    const ivs = mark.intervals;
    // First interval that could overlap/touch: end >= range.start.
    let lo = 0, hi = ivs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ivs[mid].end < range.start) lo = mid + 1; else hi = mid;
    }
    return lo >= ivs.length || ivs[lo].start > range.end;
  }

  /** Insert an exact range into a coalesced mark, merging
   * overlapping/touching intervals (a later mark can fill a
   * previously bridged gap). Refreshes envelope + union +
   * bridged-gap stats from the intervals, so stats are exact
   * by construction. O(intervals), capped by sealing. */
  private insertInterval(mark: InternalMark, range: SourceRange): void {
    const ivs = mark.intervals;
    let lo = 0, hi = ivs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ivs[mid].end < range.start) lo = mid + 1; else hi = mid;
    }
    let start = range.start, end = range.end, j = lo;
    while (j < ivs.length && ivs[j].start <= end) {
      start = Math.min(start, ivs[j].start);
      end = Math.max(end, ivs[j].end);
      j += 1;
    }
    ivs.splice(lo, j - lo, { start, end });
    mark.range = { start: ivs[0].start, end: ivs[ivs.length - 1].end };
    let union = 0;
    for (const iv of ivs) union += iv.end - iv.start;
    mark.unionSamples = union;
    mark.intervalCount = ivs.length;
    mark.bridgedGapCount = Math.max(0, ivs.length - 1);
    mark.bridgedGapSamples =
      (mark.range.end - mark.range.start) - union;
  }

  /** LOW 5 + fix round 2 LOW: keep only link targets that
   * exist AND belong to the response's capture session (hence
   * the same participant). A response with no sessionId links
   * nothing — every span belongs to some session, and an
   * unattributed link could paint another participant's span.
   * Stripped links are counted + marked; the response stays,
   * honestly unlinked. */
  private validLinks(sessionId: string | null, ids: string[],
    responseId: string, monoMs: number): string[] {
    if (!ids.length) return [];
    const byId = new Map(this.allSpans().map((sp) => [sp.spanId, sp]));
    const kept: string[] = [];
    for (const id of ids) {
      const sp = byId.get(id);
      if (sp && sessionId !== null && sp.sessionId === sessionId) kept.push(id);
      else {
        this.invalidResponseLinks += 1;
        this.marker("invalid-response-link", sessionId, monoMs,
          `${responseId} -> ${id} stripped (${!sp ? "nonexistent span"
            : sessionId === null ? "response has no session"
            : `other session ${sp.sessionId}`})`);
      }
    }
    return kept;
  }

  noteResponse(input: {
    responseId: string; provider: string; monoMs: number;
    kind: ProviderResponse["kind"]; textLength: number;
    sessionId?: string | null;
    linkedSpanIds?: string[]; annotation?: string | null;
  }): ProviderResponse | null {
    if (!input.responseId || !input.provider || !Number.isFinite(input.monoMs)) {
      this.rejectedInvalid += 1;
      return null;
    }
    if (this.responses.some((r) => r.responseId === input.responseId)) {
      this.rejectedInvalid += 1;
      return null;
    }
    // BY DESIGN (LOW 6): responses after End are accepted —
    // in-flight provider turns resolve after capture ends.
    const sessionId = input.sessionId ?? null;
    const linked = this.validLinks(sessionId,
      [...new Set(input.linkedSpanIds ?? [])], input.responseId, input.monoMs);
    const r: ProviderResponse = {
      responseId: input.responseId, provider: input.provider,
      monoMs: input.monoMs, kind: input.kind,
      textLength: Math.max(0, Math.floor(input.textLength) || 0),
      sessionId,
      linkedSpanIds: linked,
      association: linked.length ? "explicit" : "unlinked",
      annotation: input.annotation ?? null,
    };
    this.responses.push(r);
    if (this.responses.length > this.maxResponses) {
      const evicted = this.responses.length - this.maxResponses;
      this.responses.splice(0, evicted);
      this.overflowResponses += evicted;
      this.marker("overflow", null, input.monoMs,
        `response cap ${this.maxResponses}: evicted ${evicted} oldest response(s)`);
    }
    return { ...r, linkedSpanIds: [...linked] };
  }

  /** Explicit annotation link (fixtures / code-level turn ids).
   * This is the ONLY way recognized/unrecognized is assigned;
   * temporal proximity alone never links (R3). */
  annotateResponse(responseId: string, input: {
    linkedSpanIds: string[];
    annotation?: string | null;
  }): boolean {
    const r = this.responses.find((x) => x.responseId === responseId);
    if (!r) { this.rejectedInvalid += 1; return false; }
    const valid = this.validLinks(r.sessionId,
      [...new Set(input.linkedSpanIds)], responseId, r.monoMs);
    r.linkedSpanIds = [...new Set([...r.linkedSpanIds, ...valid])];
    r.association = r.linkedSpanIds.length ? "explicit" : "unlinked";
    if (input.annotation !== undefined) r.annotation = input.annotation;
    return true;
  }

  endAll(monoMs: number, reason: string): void {
    for (const s of this.sessions.values()) {
      if (s.state !== "ended") this.noteLifecycle(s.sessionId, "end", { monoMs, detail: reason });
    }
  }

  allSpans(): SourceSpan[] {
    const open = [...this.sessions.values()]
      .map((s) => s.openSpan).filter((x): x is SourceSpan => x !== null);
    return [...this.spans, ...open].map((sp) => ({ ...sp, range: { ...sp.range } }));
  }

  /** Spans overlapping a mono window in one session (for
   * code-level turn linking, e.g. Groq turnId → response). */
  spanIdsInWindow(sessionId: string, monoStartMs: number, monoEndMs: number): string[] {
    return this.allSpans()
      .filter((sp) => sp.sessionId === sessionId &&
        sp.monoEndMs >= monoStartMs && sp.monoStartMs <= monoEndMs &&
        (sp.spanClass === "speech" || sp.spanClass === "quiet"))
      .map((sp) => sp.spanId);
  }

  /** HIGH 1: grouping computed ONCE per snapshot/summary, not
   * per span. Marks sorted by range start for the sweep. */
  private buildContext(): SubmissionContext {
    const marksByKey = new Map<string, InternalMark[]>();
    for (const m of this.marks) {
      if (!m.range) continue;
      const key = `${m.sessionId}:${m.epoch}`;
      const list = marksByKey.get(key);
      if (list) list.push(m); else marksByKey.set(key, [m]);
    }
    for (const list of marksByKey.values())
      list.sort((a, b) => a.range!.start - b.range!.start || a.range!.end - b.range!.end);
    const responsesBySpan = new Map<string, ProviderResponse[]>();
    for (const r of this.responses) {
      for (const id of r.linkedSpanIds) {
        const list = responsesBySpan.get(id);
        if (list) list.push(r); else responsesBySpan.set(id, [r]);
      }
    }
    return { marksByKey, responsesBySpan };
  }

  submissionFor(span: SourceSpan, ctx?: SubmissionContext): SpanSubmission {
    const context = ctx ?? this.buildContext();
    const candidates = context.marksByKey.get(`${span.sessionId}:${span.epoch}`) ?? [];
    return this.submissionFrom(span, candidates,
      context.responsesBySpan.get(span.spanId) ?? []);
  }

  /** Submissions for many spans in one sweep per session-epoch:
   * O(spans + marks + actual overlaps), not O(spans x marks). */
  private submissionsFor(spans: SourceSpan[], ctx: SubmissionContext):
      Map<string, SpanSubmission> {
    const out = new Map<string, SpanSubmission>();
    const byKey = new Map<string, SourceSpan[]>();
    for (const sp of spans) {
      const key = `${sp.sessionId}:${sp.epoch}`;
      const list = byKey.get(key);
      if (list) list.push(sp); else byKey.set(key, [sp]);
    }
    for (const [key, group] of byKey) {
      const marks = ctx.marksByKey.get(key) ?? [];
      const sorted = [...group].sort((a, b) => a.range.start - b.range.start);
      let ptr = 0;
      let active: InternalMark[] = [];
      for (const sp of sorted) {
        while (ptr < marks.length && marks[ptr].range!.start < sp.range.end) {
          active.push(marks[ptr]); ptr += 1;
        }
        if (active.length) active = active.filter((m) => m.range!.end > sp.range.start);
        out.set(sp.spanId, this.submissionFrom(sp, active,
          ctx.responsesBySpan.get(sp.spanId) ?? []));
      }
    }
    return out;
  }

  private submissionFrom(span: SourceSpan, candidates: InternalMark[],
      linked: ProviderResponse[]): SpanSubmission {
    const len = span.range.end - span.range.start;
    // HIGH 2: interval-union per outcome — duplicate/overlapping
    // marks clip to the span, then union; never summed+clamped.
    const intervals: Record<MarkOutcome, SourceRange[]> = {
      selected: [], submitted: [], suppressed: [], lost: [], unavailable: [],
    };
    const providers = new Set<string>();
    let reason: string | null = null;
    for (const m of candidates) {
      if (!m.range) continue;
      // Exact intervals only (fix round 2): the envelope may
      // span bridged jitter gaps, which must never count.
      // Binary-search to the first interval ending after the
      // span starts, then walk only overlapping intervals —
      // O(log n + overlaps) per mark, so a sealed 512-interval
      // mark active across many spans stays cheap.
      const ivs = m.intervals;
      let lo = 0, hi = ivs.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ivs[mid].end <= span.range.start) lo = mid + 1; else hi = mid;
      }
      let touched = false;
      for (let i = lo; i < ivs.length && ivs[i].start < span.range.end; i++) {
        const start = Math.max(span.range.start, ivs[i].start);
        const end = Math.min(span.range.end, ivs[i].end);
        if (end <= start) continue;
        intervals[m.outcome].push({ start, end });
        touched = true;
      }
      if (!touched) continue;
      if (m.provider) providers.add(m.provider);
      if (m.outcome === "submitted") reason = reason ?? m.reason;
      else if (m.outcome !== "selected") reason = m.reason;
    }
    const selected = unionLength(intervals.selected);
    const submitted = unionLength(intervals.submitted);
    const suppressed = unionLength(intervals.suppressed);
    const lost = unionLength(intervals.lost);
    const unavailable = unionLength(intervals.unavailable);
    const base: SpanSubmission = {
      state: "captured", disposition: "pending", reason,
      partial: false, selectedSamples: selected, submittedSamples: submitted,
      suppressedSamples: suppressed, lostSamples: lost,
      unavailableSamples: unavailable, providers: [...providers],
      linkedResponseIds: linked.map((r) => r.responseId),
    };
    if (linked.length) {
      const heard = linked.some((r) => r.kind === "heard" || r.kind === "translated");
      return { ...base, state: heard ? "recognized" : "unrecognized",
        disposition: "none", partial: submitted < len };
    }
    if (submitted > 0) {
      return { ...base, state: "submitted", disposition: "none",
        partial: submitted < len };
    }
    if (suppressed >= len && len > 0) {
      return { ...base, disposition: "intentional-suppression" };
    }
    if (lost >= len && len > 0) {
      return { ...base, disposition: "technical-loss" };
    }
    if (unavailable > 0) {
      return { ...base, state: "unknown", disposition: "unavailable",
        partial: unavailable < len };
    }
    if (suppressed > 0 || lost > 0) {
      return { ...base, partial: true,
        disposition: suppressed >= lost ? "intentional-suppression" : "technical-loss" };
    }
    if (selected > 0) {
      return { ...base, state: "selected", partial: selected < len };
    }
    const s = this.sessions.get(span.sessionId);
    if (s?.kind === "local-mic") {
      // Submission for local speech happens on the peer device
      // (or inside WebSpeech): unavailable here by construction.
      return { ...base, state: "unknown", disposition: "unavailable",
        reason: reason ?? "provider-submission-on-peer-device-or-webspeech-internal" };
    }
    if (s && !s.tapInserted) {
      return { ...base, state: "unknown", disposition: "unavailable",
        reason: "tap-not-inserted" };
    }
    if (s?.state === "ended") {
      // Capture ended with no submission evidence for this range:
      // unknown, never assumed submitted or suppressed.
      return { ...base, state: "unknown", disposition: "unavailable",
        reason: reason ?? "no-submission-evidence" };
    }
    return base;
  }

  summary(): Record<string, unknown> {
    const spans = this.allSpans();
    const byClass: Record<SpanClass, number> = { speech: 0, quiet: 0, silence: 0, muted: 0 };
    const byState: Record<SubmissionState, number> = {
      captured: 0, selected: 0, submitted: 0,
      recognized: 0, unrecognized: 0, unknown: 0,
    };
    let suppressed = 0, lost = 0, submittedUnanswered = 0, speechSamples = 0;
    const subs = this.submissionsFor(spans, this.buildContext());
    for (const sp of spans) {
      byClass[sp.spanClass] += 1;
      if (sp.spanClass === "speech" || sp.spanClass === "quiet")
        speechSamples += sp.range.end - sp.range.start;
      const sub = subs.get(sp.spanId)!;
      byState[sub.state] += 1;
      if (sub.disposition === "intentional-suppression") suppressed += 1;
      if (sub.disposition === "technical-loss") lost += 1;
      if (sub.state === "submitted" && !sub.linkedResponseIds.length &&
          (sp.spanClass === "speech" || sp.spanClass === "quiet"))
        submittedUnanswered += 1;
    }
    return {
      sessions: this.sessions.size,
      spans: spans.length, byClass, byState,
      suppressedSpans: suppressed, lostSpans: lost,
      submittedUnansweredSpeechSpans: submittedUnanswered,
      speechSamples,
      marks: this.marks.length, unresolvedMarks: this.unresolvedMarks,
      bridgedGaps: this.marks.reduce((a, m) => a + m.bridgedGapCount, 0),
      bridgedGapSamples: this.marks.reduce((a, m) => a + m.bridgedGapSamples, 0),
      responses: this.responses.length,
      unlinkedResponses: this.responses.filter((r) => r.association === "unlinked").length,
      unsupportedResponses: this.responses.filter((r) => r.annotation === "unsupported-output").length,
      gaps: this.gaps, gapSamples: this.gapSamples,
      rejectedAfterEnd: this.rejectedAfterEnd,
      rejectedInvalid: this.rejectedInvalid,
      invalidResponseLinks: this.invalidResponseLinks,
      lateFlushQuanta: this.lateFlushQuanta,
      overflow: {
        spans: this.overflowSpans, marks: this.overflowMarks,
        responses: this.overflowResponses, markers: this.overflowMarkers,
      },
      audioRetained: false,
      claim: "captured-source-evidence-not-semantic-ground-truth",
    };
  }

  /**
   * Four-track replay projection. Associations between tracks
   * exist ONLY where explicitly linked; everything else is
   * labelled unlinked (semantic alignment = R3, deferred).
   */
  fourTracks(renderedSegments: unknown[] = [], cap = 200): Record<string, unknown> {
    const spans = this.allSpans().slice(-cap);
    const subs = this.submissionsFor(spans, this.buildContext());
    return {
      capture: spans.map((sp) => ({
        ...sp, submission: subs.get(sp.spanId)!,
      })),
      submission: this.marks.slice(-cap).map((m) => this.projectMark(m)),
      response: this.responses.slice(-cap).map((r) => ({
        ...r, linkedSpanIds: [...r.linkedSpanIds],
      })),
      rendered: renderedSegments,
      unlinked: {
        responses: this.responses
          .filter((r) => r.association === "unlinked").map((r) => r.responseId),
        note: "unresolved associations are explicitly unlinked; semantic alignment is R3",
      },
    };
  }

  snapshot(spanCap = 200): Record<string, unknown> {
    const spans = this.allSpans();
    const shown = spans.slice(-spanCap);
    const subs = this.submissionsFor(shown, this.buildContext());
    return {
      summary: this.summary(),
      sessions: [...this.sessions.values()].map((s) => ({
        sessionId: s.sessionId, roomId: s.roomId,
        participantId: s.participantId, generation: s.generation,
        kind: s.kind, provider: s.provider, sampleRate: s.sampleRate,
        epoch: s.epoch, state: s.state, muted: s.muted,
        tapInserted: s.tapInserted, quantaSeen: s.quantaSeen,
        samplesSeen: s.samplesSeen, endReason: s.endReason,
      })),
      spans: shown.map((sp) => ({
        ...sp, submission: subs.get(sp.spanId)!,
      })),
      spansTotal: spans.length,
      marks: this.marks.slice(-spanCap).map((m) => this.projectMark(m)),
      responses: this.responses.slice(-spanCap).map((r) => ({
        ...r, linkedSpanIds: [...r.linkedSpanIds],
      })),
      markers: this.markers.slice(-spanCap).map((m) => ({ ...m })),
    };
  }
}
