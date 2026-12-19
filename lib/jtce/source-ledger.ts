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
 *  - After End, later quanta/marks/responses are rejected and
 *    counted, never appended.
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

export interface SubmissionMark {
  markId: string;
  sessionId: string;
  epoch: number;
  /** Graph-frame range in the session epoch; null = unresolved. */
  range: SourceRange | null;
  outcome: MarkOutcome;
  reason: string;
  provider: string | null;
  association: MarkAssociation;
  monoMs: number;
}

export interface ProviderResponse {
  responseId: string;
  provider: string;
  monoMs: number;
  kind: "heard" | "translated" | "empty" | "error";
  /** Length only — response text is never stored here. */
  textLength: number;
  /** Explicit code-level / annotation links only. Empty = unlinked. */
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

const overlap = (a: SourceRange, b: SourceRange): number =>
  Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

export class SourceLedger {
  private sessions = new Map<string, SessionState>();
  private spans: SourceSpan[] = [];
  private marks: SubmissionMark[] = [];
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
        s.endReason = "superseded-by-rejoin";
        this.marker("session-superseded", s.sessionId, meta.monoMs,
          `replaced by ${meta.sessionId} g${meta.generation}`);
      }
    }
    const s: SessionState = {
      ...meta, epoch: 1, state: "capturing", muted: false,
      lastGraphEnd: null, lastMonoMs: null, anchor: null,
      openSpan: null, quantaSeen: 0, samplesSeen: 0, endReason: null,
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

  private closeSpan(s: SessionState, reason: string): void {
    if (!s.openSpan) return;
    s.openSpan.closed = true;
    s.openSpan.closeReason = reason;
    this.spans.push(s.openSpan);
    s.openSpan = null;
    if (this.spans.length > this.maxSpans) {
      const evicted = this.spans.length - this.maxSpans;
      this.spans.splice(0, evicted);
      this.overflowSpans += evicted;
      this.marker("overflow", s.sessionId, s.lastMonoMs ?? 0,
        `span cap ${this.maxSpans}: evicted ${evicted} oldest span(s), total evicted ${this.overflowSpans}`);
    }
  }

  noteQuantum(sessionId: string, q: SourceQuantum): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) { this.rejectedInvalid += 1; return false; }
    if (s.state === "ended") { this.rejectedAfterEnd += 1; return false; }
    if (!Number.isInteger(q.graphStart) || !Number.isInteger(q.graphEnd) ||
        q.graphEnd <= q.graphStart || !Number.isFinite(q.rms) || q.rms < 0 ||
        !Number.isFinite(q.peak) || q.peak < 0 || !Number.isFinite(q.monoMs)) {
      this.rejectedInvalid += 1;
      return false;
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
      // A submission resolving after capture End is still real
      // (in-flight turn); only new capture is barred. Marks are
      // accepted but flagged when the session already ended.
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
    const mark: SubmissionMark = {
      markId: `${sessionId}-mark-${++this.markSeq}`,
      sessionId, epoch: s.epoch, range, outcome: input.outcome,
      reason: input.reason, provider: input.provider ?? s.provider,
      association, monoMs: input.monoMs,
    };
    // Coalesce adjacent identical marks (continuous streaming
    // would otherwise flood the ledger at chunk rate).
    const last = this.marks[this.marks.length - 1];
    if (last && last.sessionId === sessionId && last.epoch === s.epoch &&
        last.outcome === mark.outcome && last.reason === mark.reason &&
        last.provider === mark.provider && last.range && range &&
        range.start <= last.range.end && range.end >= last.range.start) {
      last.range = {
        start: Math.min(last.range.start, range.start),
        end: Math.max(last.range.end, range.end),
      };
      last.monoMs = input.monoMs;
      if (association === "time-window-estimated") last.association = association;
      return { ...last, range: { ...last.range } };
    }
    this.marks.push(mark);
    if (this.marks.length > this.maxMarks) {
      const evicted = this.marks.length - this.maxMarks;
      this.marks.splice(0, evicted);
      this.overflowMarks += evicted;
      this.marker("overflow", sessionId, input.monoMs,
        `mark cap ${this.maxMarks}: evicted ${evicted} oldest mark(s), total evicted ${this.overflowMarks}`);
    }
    return { ...mark, range: range ? { ...range } : null };
  }

  noteResponse(input: {
    responseId: string; provider: string; monoMs: number;
    kind: ProviderResponse["kind"]; textLength: number;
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
    const linked = [...new Set(input.linkedSpanIds ?? [])];
    const r: ProviderResponse = {
      responseId: input.responseId, provider: input.provider,
      monoMs: input.monoMs, kind: input.kind,
      textLength: Math.max(0, Math.floor(input.textLength) || 0),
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
    r.linkedSpanIds = [...new Set([...r.linkedSpanIds, ...input.linkedSpanIds])];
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

  private marksBySessionEpoch(): Map<string, SubmissionMark[]> {
    const map = new Map<string, SubmissionMark[]>();
    for (const m of this.marks) {
      const key = `${m.sessionId}:${m.epoch}`;
      const list = map.get(key);
      if (list) list.push(m); else map.set(key, [m]);
    }
    return map;
  }

  submissionFor(span: SourceSpan,
    grouped?: Map<string, SubmissionMark[]>): SpanSubmission {
    const len = span.range.end - span.range.start;
    let selected = 0, submitted = 0, suppressed = 0, lost = 0, unavailable = 0;
    const providers = new Set<string>();
    let reason: string | null = null;
    const candidates = grouped
      ? grouped.get(`${span.sessionId}:${span.epoch}`) ?? []
      : this.marks;
    for (const m of candidates) {
      if (m.sessionId !== span.sessionId || m.epoch !== span.epoch || !m.range) continue;
      const ov = overlap(span.range, m.range);
      if (!ov) continue;
      if (m.provider) providers.add(m.provider);
      if (m.outcome === "selected") selected += ov;
      else if (m.outcome === "submitted") { submitted += ov; reason = reason ?? m.reason; }
      else if (m.outcome === "suppressed") { suppressed += ov; reason = m.reason; }
      else if (m.outcome === "lost") { lost += ov; reason = m.reason; }
      else { unavailable += ov; reason = m.reason; }
    }
    const clamp = (n: number) => Math.min(len, n);
    selected = clamp(selected); submitted = clamp(submitted);
    suppressed = clamp(suppressed); lost = clamp(lost); unavailable = clamp(unavailable);
    const linked = this.responses.filter((r) => r.linkedSpanIds.includes(span.spanId));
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
    const grouped = this.marksBySessionEpoch();
    for (const sp of spans) {
      byClass[sp.spanClass] += 1;
      if (sp.spanClass === "speech" || sp.spanClass === "quiet")
        speechSamples += sp.range.end - sp.range.start;
      const sub = this.submissionFor(sp, grouped);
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
      responses: this.responses.length,
      unlinkedResponses: this.responses.filter((r) => r.association === "unlinked").length,
      unsupportedResponses: this.responses.filter((r) => r.annotation === "unsupported-output").length,
      gaps: this.gaps, gapSamples: this.gapSamples,
      rejectedAfterEnd: this.rejectedAfterEnd,
      rejectedInvalid: this.rejectedInvalid,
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
    const spans = this.allSpans();
    return {
      capture: spans.slice(-cap).map((sp) => ({
        ...sp, submission: this.submissionFor(sp, this.marksBySessionEpoch()),
      })),
      submission: this.marks.slice(-cap).map((m) => ({
        ...m, range: m.range ? { ...m.range } : null,
      })),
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
      spans: spans.slice(-spanCap).map((sp) => ({
        ...sp, submission: this.submissionFor(sp, this.marksBySessionEpoch()),
      })),
      spansTotal: spans.length,
      marks: this.marks.slice(-spanCap).map((m) => ({
        ...m, range: m.range ? { ...m.range } : null,
      })),
      responses: this.responses.slice(-spanCap).map((r) => ({
        ...r, linkedSpanIds: [...r.linkedSpanIds],
      })),
      markers: this.markers.slice(-spanCap).map((m) => ({ ...m })),
    };
  }
}
