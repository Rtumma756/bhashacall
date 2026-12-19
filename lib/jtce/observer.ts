/**
 * JTCE-R5.7A — ResearchObserver completeness (founder-directed
 * 2026-12-19). Preview flag-off default; collection additionally
 * requires explicit research authorization (see parseResearchAuth)
 * — `?jtce=1` alone NEVER authorizes collection, and the
 * production host never authorizes regardless of parameters.
 * Active recovery remains DISABLED: this observer executes NONE,
 * makes zero provider calls, and retains no audio/transcripts
 * (metadata descriptors only, whitelisted by construction).
 * Free only. Honest labels: mechanical eligibility is NOT
 * semantic eligibility; simulation/passive observation is NOT
 * live/heard/understood and not human benefit.
 */
import { ivIntersect, ivMeasure, ivMerge, ivSubtract, type Interval } from "./delay-recovery";

export const OBSERVER_SCHEMA_VERSION = "jtce-observer/1";
export const RESEARCH_PARAM = "jtce-research";
export const CONSENT_PARAM = "jtce-consent";
/** Hosts that never authorize research collection. */
export const PRODUCTION_HOSTS: readonly string[] = [
  "bhashacall-one.vercel.app",
];
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export interface ResearchAuth {
  authorized: boolean;
  sessionId: string | null;
  reasons: string[];
}

/**
 * Research-session authorization (pure). Requires ALL of:
 * jtce=1, jtce-research=<pseudonymous session id>,
 * jtce-consent=1, and a non-production host. Any missing piece
 * denies with the reason named — never silently authorized.
 */
export function parseResearchAuth(
  searchParams?: string | null,
  hostname?: string | null,
): ResearchAuth {
  const reasons: string[] = [];
  let p: URLSearchParams | null = null;
  try { p = new URLSearchParams(searchParams ?? ""); } catch { p = null; }
  const get = (k: string) => (p ? p.get(k) : null);
  if (get("jtce") !== "1" && get("jtce") !== "true") {
    reasons.push("jtce-flag-not-on");
  }
  const sessionId = get(RESEARCH_PARAM);
  if (!sessionId) reasons.push("research-session-missing");
  else if (!SESSION_ID_RE.test(sessionId)) {
    reasons.push("research-session-id-not-pseudonymous");
  }
  if (get(CONSENT_PARAM) !== "1" && get(CONSENT_PARAM) !== "true") {
    reasons.push("explicit-consent-missing");
  }
  const host = (hostname ?? "").toLowerCase();
  if (PRODUCTION_HOSTS.includes(host)) {
    reasons.push("production-host-never-authorizes");
  }
  const authorized = reasons.length === 0;
  return { authorized, sessionId: authorized ? sessionId : null, reasons };
}

/* ---------- decline taxonomy E01–E16 ---------- */
export const DECLINE_TAXONOMY = Object.freeze({
  E01: "no overlap",
  E02: "outside unit",
  E03: "over budget",
  E04: "no boundary",
  E05: "incomplete unit",
  E06: "PCM insufficient",
  E07: "stale revision",
  E08: "terminated",
  E09: "delay cap",
  E10: "too late",
  E11: "uncertain position",
  E12: "unsafe partial",
  E13: "clock uncertainty",
  E14: "replay interrupted",
  E15: "criticality unavailable",
  E16: "echo/false speech",
} as const);
export type DeclineCode = keyof typeof DECLINE_TAXONOMY;
export const DECLINE_CODES = Object.keys(DECLINE_TAXONOMY) as DeclineCode[];
/** Deterministic primary-reason priority (hard declines first). */
export const DECLINE_PRIORITY: readonly DeclineCode[] = [
  "E08", "E07", "E06", "E11", "E12", "E10",
  "E09", "E13", "E14", "E16", "E15", "E05",
  "E04", "E03", "E02", "E01",
];
/** E07–E12 are hard declines: never weakened by any other signal. */
export const HARD_DECLINES: ReadonlySet<DeclineCode> = new Set([
  "E07", "E08", "E09", "E10", "E11", "E12",
]);

const REASON_MAP: Record<string, DeclineCode[]> = {
  "critical-unaffected-so-far": ["E01"],
  "no-overlap": ["E01"],
  "outside-unit": ["E02"],
  "critical-outside-unit": ["E02"],
  "unit-over-replay-budget": ["E03"],
  "over-budget": ["E03"],
  "no-complete-supported-unit": ["E04"],
  "no-boundary": ["E04"],
  "unit-incomplete-at-decision-time": ["E05"],
  "incomplete-unit": ["E05"],
  "ring-not-fully-covering": ["E06"],
  "ring-not-fully-covering-at-replay": ["E06"],
  "pcm-insufficient": ["E06"],
  "stale-revision": ["E07"],
  "termination-before-confirm": ["E08"],
  "termination-before-scheduling": ["E08"],
  "termination-before-pause": ["E08"],
  "terminated": ["E08"],
  "cap-declined-at-scheduling": ["E09"],
  "delay-cap": ["E09"],
  "too-late": ["E10"],
  "uncertain-position": ["E11"],
  "acoustic-ineligible-hazard": ["E12"],
  "unsafe-partial": ["E12"],
  "clock-uncertainty": ["E13"],
  "replay-interrupted": ["E14"],
  "criticality-unavailable": ["E15"],
  "echo": ["E16"],
  "false-speech": ["E16"],
};

/** Map delay-recovery decline reasons to E-codes, preserving
 * ALL applicable codes (never dropping one). Unknown reasons
 * are returned in `unmapped`, never silently ignored. */
export function mapDeclineReasons(reasons: readonly string[]): {
  codes: DeclineCode[]; primary: DeclineCode | null; unmapped: string[];
} {
  const found = new Set<DeclineCode>();
  const unmapped: string[] = [];
  for (const r of reasons) {
    const direct = REASON_MAP[r];
    if (direct) { for (const c of direct) found.add(c); continue; }
    if ((DECLINE_CODES as string[]).includes(r)) {
      found.add(r as DeclineCode); continue;
    }
    // Keyword fallback for compound reason strings.
    let matched = false;
    const kw: [RegExp, DeclineCode][] = [
      [/echo|false-speech/, "E16"], [/criticality/, "E15"],
      [/replay-interrupted/, "E14"], [/clock/, "E13"],
      [/unsafe|partial/, "E12"], [/uncertain.*position|position.*uncertain/, "E11"],
      [/too-late|late/, "E10"], [/cap/, "E09"],
      [/terminat/, "E08"], [/stale/, "E07"],
      [/ring|pcm/, "E06"], [/incomplete/, "E05"],
      [/boundary|no-complete/, "E04"], [/budget/, "E03"],
      [/outside/, "E02"], [/overlap|unaffected/, "E01"],
    ];
    for (const [re, code] of kw) {
      if (re.test(r)) { found.add(code); matched = true; }
    }
    if (!matched) unmapped.push(r);
  }
  const codes = DECLINE_PRIORITY.filter((c) => found.has(c));
  return { codes, primary: codes[0] ?? null, unmapped };
}

export interface ShadowInput {
  overlapMs?: number;
  criticalInsideUnit?: boolean;
  replayMs?: number;
  budgetMs?: number;
  boundaryAvailable?: boolean;
  unitComplete?: boolean;
  pcmCoverageMs?: number;
  pcmNeededMs?: number;
  revisionStale?: boolean;
  terminated?: boolean;
  predictedDelayMs?: number;
  delayCapMs?: number;
  latenessMs?: number;
  lateLimitMs?: number;
  positionUncertain?: boolean;
  unsafePartial?: boolean;
  clockUncertaintyMs?: number;
  clockLimitMs?: number;
  replayInterrupted?: boolean;
  criticalityAvailable?: boolean;
  echoOrFalseSpeech?: boolean;
}
export interface ShadowDecision {
  /** Mechanical eligibility only — NOT semantic eligibility. */
  mechanicallyEligible: boolean;
  label: "mechanical-not-semantic";
  codes: DeclineCode[];
  primary: DeclineCode | null;
  hardDecline: boolean;
  executed: false;
}

/** Shadow evaluator: every applicable decline is preserved;
 * E07–E12 hard declines are never weakened. Executes nothing. */
export function evaluateShadow(input: ShadowInput): ShadowDecision {
  const found = new Set<DeclineCode>();
  if ((input.overlapMs ?? 1) <= 0) found.add("E01");
  if (input.criticalInsideUnit === false) found.add("E02");
  if (input.replayMs !== undefined && input.budgetMs !== undefined &&
      input.replayMs > input.budgetMs) found.add("E03");
  if (input.boundaryAvailable === false) found.add("E04");
  if (input.unitComplete === false) found.add("E05");
  if (input.pcmCoverageMs !== undefined && input.pcmNeededMs !== undefined &&
      input.pcmCoverageMs < input.pcmNeededMs) found.add("E06");
  if (input.revisionStale) found.add("E07");
  if (input.terminated) found.add("E08");
  if (input.predictedDelayMs !== undefined && input.delayCapMs !== undefined &&
      input.predictedDelayMs > input.delayCapMs) found.add("E09");
  if (input.latenessMs !== undefined && input.lateLimitMs !== undefined &&
      input.latenessMs > input.lateLimitMs) found.add("E10");
  if (input.positionUncertain) found.add("E11");
  if (input.unsafePartial) found.add("E12");
  if (input.clockUncertaintyMs !== undefined &&
      input.clockLimitMs !== undefined &&
      input.clockUncertaintyMs > input.clockLimitMs) found.add("E13");
  if (input.replayInterrupted) found.add("E14");
  if (input.criticalityAvailable === false) found.add("E15");
  if (input.echoOrFalseSpeech) found.add("E16");
  const codes = DECLINE_PRIORITY.filter((c) => found.has(c));
  return {
    mechanicallyEligible: codes.length === 0,
    label: "mechanical-not-semantic",
    codes, primary: codes[0] ?? null,
    hardDecline: codes.some((c) => HARD_DECLINES.has(c)),
    executed: false,
  };
}

/* ---------- observer ---------- */
export interface ObserverSessionMeta {
  /** Caller-supplied pseudonym; no PII (validated shape). */
  sessionId: string;
  buildCommit?: string;
  languagePair?: string;
  deviceClass?: string;
}
export type ObserverEventKind =
  | "speech-frame" | "speech-onset" | "speech-quiet"
  | "overlap" | "queue" | "ring-coverage" | "boundary"
  | "revision" | "shadow-decision" | "clock"
  | "scheduled-range" | "rendered-quantum" | "chunk-end-ack"
  | "cancelled-range" | "observer-gap" | "outcome" | "generic";

/** Whitelisted metadata descriptor. No audio/transcript fields
 * exist here by construction; unknown input fields are stripped
 * and counted, never stored. */
export interface ObserverDescriptor {
  seq: number;
  kind: ObserverEventKind;
  monoMs: number;
  clamped?: boolean;
  active?: boolean;
  confidence?: number;
  durationMs?: number;
  startMs?: number;
  endMs?: number;
  nativeStartSample?: number;
  nativeEndSample?: number;
  nativeRate?: number;
  queueDepth?: number;
  queueAgeMs?: number;
  queueGapMs?: number;
  coverageMs?: number;
  capacityMs?: number;
  evictedMs?: number;
  discontinuity?: boolean;
  provenance?: string;
  available?: boolean;
  stale?: boolean;
  uncertaintyMs?: number;
  rangeId?: string;
  startSample?: number;
  endSample?: number;
  sampleRate?: number;
  codes?: DeclineCode[];
  primary?: DeclineCode | null;
  outcome?: string;
}
const DESCRIPTOR_KEYS = new Set([
  "kind", "monoMs", "active", "confidence", "durationMs",
  "startMs", "endMs", "nativeStartSample", "nativeEndSample",
  "nativeRate", "queueDepth", "queueAgeMs", "queueGapMs",
  "coverageMs", "capacityMs", "evictedMs", "discontinuity",
  "provenance", "available", "stale", "uncertaintyMs",
  "rangeId", "startSample", "endSample", "sampleRate",
  "codes", "primary", "outcome", "seq",
]);

export interface RangeClassification {
  rangeId: string;
  scheduled: Interval[];
  /** Contiguous-from-start rendered coverage only. */
  renderedContiguous: Interval[];
  renderedAll: Interval[];
  cancelled: Interval[];
  /** Scheduled but neither rendered nor cancelled: unknown.
   * A chunk-end ack alone never moves samples out of unknown. */
  unknown: Interval[];
  holes: Interval[];
  chunkEndAcked: boolean;
  contiguousSamples: number;
  classification: "rendered" | "partial-unknown" | "cancelled" | "unknown";
}

interface RangeTrack {
  scheduled: Interval[];
  quanta: Interval[];
  cancelled: Interval[];
  acked: boolean;
  sampleRate: number | null;
}

const bucket = (v: number, edges: number[]): number => {
  let i = 0;
  while (i < edges.length && v >= edges[i]) i++;
  return i;
};

export class ResearchObserver {
  readonly authorized: boolean;
  private descriptors: ObserverDescriptor[] = [];
  private lastMono: number | null = null;
  private internalSeq = 1;
  private lastSeq: number | null = null;
  private speechActive: boolean | null = null;
  private speechSince: number | null = null;
  private lastFrameMono: number | null = null;
  private ranges = new Map<string, RangeTrack>();
  private checkpoints: Record<string, unknown>[] = [];
  private finalized = false;
  private ended = false;
  private outcomeValue = "unknown";
  // Incremental aggregates (updated per event, never recomputed
  // from raw descriptors).
  private counts: Record<string, number> = {};
  private declineCounts: Record<string, number> = {};
  private primaryCounts: Record<string, number> = {};
  private durationHist = new Array(8).fill(0) as number[];
  private confidenceHist = new Array(5).fill(0) as number[];
  private queueDepthHist = new Array(6).fill(0) as number[];
  private uncertaintyHist = new Array(6).fill(0) as number[];
  private missingCounts: Record<string, number> = {};
  // Counters (all explicit, never silent).
  evictions = 0;
  checkpointEvictions = 0;
  missingEvents = 0;
  duplicateSeq = 0;
  nonMonotonic = 0;
  gapCount = 0;
  totalGapMs = 0;
  strippedFields = 0;
  unauthorizedAttempts = 0;
  speechOnsets = 0;
  speechQuiets = 0;
  totalSpeechMs = 0;
  overlapEvents = 0;
  totalOverlapMs = 0;
  shadowDecisions = 0;
  shadowEligible = 0;
  executedInterventions = 0;
  providerCalls = 0;

  constructor(
    readonly meta: ObserverSessionMeta,
    opts: {
      authorized?: boolean;
      capacity?: number;
      gapThresholdMs?: number;
      checkpointEvery?: number;
      maxCheckpoints?: number;
      maxRanges?: number;
    } = {},
  ) {
    this.authorized = opts.authorized === true &&
      SESSION_ID_RE.test(meta.sessionId ?? "");
    this.capacity = opts.capacity ?? 1000;
    this.gapThresholdMs = opts.gapThresholdMs ?? 1000;
    this.checkpointEvery = opts.checkpointEvery ?? 100;
    this.maxCheckpoints = opts.maxCheckpoints ?? 50;
    this.maxRanges = opts.maxRanges ?? 500;
    if (!meta.buildCommit) this.noteMissing("buildCommit");
    if (!meta.languagePair) this.noteMissing("languagePair");
    if (!meta.deviceClass) this.noteMissing("deviceClass");
    if (!SESSION_ID_RE.test(meta.sessionId ?? "")) {
      this.noteMissing("pseudonymousSessionId");
    }
  }
  readonly capacity: number;
  readonly gapThresholdMs: number;
  readonly checkpointEvery: number;
  readonly maxCheckpoints: number;
  readonly maxRanges: number;
  rangeEvictions = 0;

  private noteMissing(field: string): void {
    this.missingCounts[field] = (this.missingCounts[field] ?? 0) + 1;
  }

  /** Core ingest. Returns false (counted) when unauthorized.
   * Non-monotonic timestamps are clamped + counted; sequence
   * gaps increment missingEvents; observer gaps over threshold
   * are recorded as gap events. */
  ingest(raw: Record<string, unknown> & { kind: ObserverEventKind; monoMs: number }): boolean {
    if (!this.authorized) { this.unauthorizedAttempts++; return false; }
    const clean: Record<string, unknown> = {};
    for (const k of Object.keys(raw)) {
      if (DESCRIPTOR_KEYS.has(k)) clean[k] = raw[k];
      else this.strippedFields++;
    }
    let mono = Number(clean.monoMs);
    if (!Number.isFinite(mono)) { this.noteMissing("monoMs"); mono = this.lastMono ?? 0; }
    let clamped = false;
    if (this.lastMono !== null) {
      if (mono < this.lastMono) {
        this.nonMonotonic++;
        mono = this.lastMono;
        clamped = true;
      } else if (mono - this.lastMono > this.gapThresholdMs) {
        this.gapCount++;
        this.totalGapMs += mono - this.lastMono;
        const gapDescriptor: ObserverDescriptor = {
          seq: this.assignSeq(undefined), kind: "observer-gap",
          monoMs: this.lastMono, durationMs: mono - this.lastMono,
          startMs: this.lastMono, endMs: mono,
        };
        this.aggregate(gapDescriptor);
        this.pushDescriptor(gapDescriptor);
      }
    }
    const seqIn = typeof clean.seq === "number" ? clean.seq : undefined;
    const seq = this.assignSeq(seqIn);
    const d = { ...clean, seq, monoMs: mono, ...(clamped ? { clamped } : {}) } as unknown as ObserverDescriptor;
    this.lastMono = mono;
    this.aggregate(d);
    this.pushDescriptor(d);
    if (this.checkpointEvery > 0 &&
        this.totalEvents() % this.checkpointEvery === 0) {
      this.checkpoint(mono);
    }
    return true;
  }

  private assignSeq(seqIn: number | undefined): number {
    if (seqIn === undefined) {
      // Internal descriptors never pollute external sequence
      // tracking (missing-event detection stays exact).
      return this.internalSeq++;
    }
    if (this.lastSeq !== null) {
      if (seqIn <= this.lastSeq) this.duplicateSeq++;
      else if (seqIn > this.lastSeq + 1) {
        this.missingEvents += seqIn - this.lastSeq - 1;
      }
    }
    this.lastSeq = Math.max(this.lastSeq ?? seqIn, seqIn);
    return seqIn;
  }

  private pushDescriptor(d: ObserverDescriptor): void {
    this.descriptors.push(d);
    while (this.descriptors.length > this.capacity) {
      this.descriptors.shift();
      this.evictions++;
    }
  }

  private totalEvents(): number {
    return Object.values(this.counts).reduce((a, b) => a + b, 0);
  }

  private aggregate(d: ObserverDescriptor): void {
    this.counts[d.kind] = (this.counts[d.kind] ?? 0) + 1;
    if (d.durationMs !== undefined) {
      this.durationHist[bucket(d.durationMs, [50, 100, 175, 250, 500, 1000, 2000])]++;
    }
    if (d.confidence !== undefined) {
      this.confidenceHist[bucket(d.confidence, [0.25, 0.5, 0.75, 0.9])]++;
    } else if (d.kind === "speech-frame" || d.kind === "boundary" ||
               d.kind === "overlap") {
      this.noteMissing("confidence");
    }
    if (d.queueDepth !== undefined) {
      this.queueDepthHist[bucket(d.queueDepth, [1, 2, 3, 5, 8])]++;
    }
    if (d.uncertaintyMs !== undefined) {
      this.uncertaintyHist[bucket(d.uncertaintyMs, [5, 15, 30, 60, 120])]++;
    }
    if (d.codes) {
      for (const c of d.codes) {
        this.declineCounts[c] = (this.declineCounts[c] ?? 0) + 1;
      }
    }
    if (d.primary) {
      this.primaryCounts[d.primary] =
        (this.primaryCounts[d.primary] ?? 0) + 1;
    }
  }

  /** Continuous bounded speech observation: frames are ingested
   * continuously (not demand-driven); onset/quiet transitions
   * and durations are derived incrementally. */
  ingestSpeechFrame(f: {
    monoMs: number; active: boolean; confidence?: number; seq?: number;
  }): boolean {
    if (!this.authorized) { this.unauthorizedAttempts++; return false; }
    const prevFrame = this.lastFrameMono;
    this.lastFrameMono = f.monoMs;
    void prevFrame;
    const ok = this.ingest({
      kind: "speech-frame", monoMs: f.monoMs, active: f.active,
      ...(f.confidence !== undefined ? { confidence: f.confidence } : {}),
      ...(f.seq !== undefined ? { seq: f.seq } : {}),
    });
    if (!ok) return false;
    if (this.speechActive === null && !f.active) {
      this.speechActive = false; // initial quiet is not a transition
    } else if (this.speechActive !== f.active) {
      if (f.active) {
        this.speechOnsets++;
        this.speechSince = f.monoMs;
        this.ingest({ kind: "speech-onset", monoMs: f.monoMs,
          ...(f.confidence !== undefined ? { confidence: f.confidence } : {}) });
      } else {
        this.speechQuiets++;
        const dur = this.speechSince !== null
          ? Math.max(0, f.monoMs - this.speechSince) : 0;
        this.totalSpeechMs += dur;
        this.speechSince = null;
        this.ingest({ kind: "speech-quiet", monoMs: f.monoMs, durationMs: dur });
      }
      this.speechActive = f.active;
    }
    return true;
  }

  noteOverlap(o: {
    monoMs: number; startMs: number; endMs: number;
    nativeStartSample?: number; nativeEndSample?: number;
    nativeRate?: number; confidence?: number;
  }): boolean {
    this.overlapEvents++;
    this.totalOverlapMs += Math.max(0, o.endMs - o.startMs);
    return this.ingest({ kind: "overlap", ...o,
      durationMs: Math.max(0, o.endMs - o.startMs) });
  }
  noteQueue(q: { monoMs: number; queueDepth: number;
    queueAgeMs?: number; queueGapMs?: number }): boolean {
    if (q.queueAgeMs === undefined) this.noteMissing("queueAgeMs");
    return this.ingest({ kind: "queue", ...q });
  }
  noteRingCoverage(r: { monoMs: number; coverageMs: number;
    capacityMs?: number; evictedMs?: number;
    discontinuity?: boolean }): boolean {
    return this.ingest({ kind: "ring-coverage", ...r });
  }
  noteBoundary(b: { monoMs: number; durationMs?: number;
    provenance?: string; confidence?: number;
    available?: boolean }): boolean {
    if (!b.provenance) this.noteMissing("boundaryProvenance");
    if (b.available === undefined) this.noteMissing("boundaryAvailability");
    return this.ingest({ kind: "boundary", ...b });
  }
  noteRevision(r: { monoMs: number; stale?: boolean }): boolean {
    if (r.stale === undefined) this.noteMissing("revisionStaleFlag");
    return this.ingest({ kind: "revision", ...r });
  }
  noteClock(c: { monoMs: number; uncertaintyMs?: number }): boolean {
    if (c.uncertaintyMs === undefined) this.noteMissing("clockUncertaintyMs");
    return this.ingest({ kind: "clock", ...c });
  }
  noteShadowDecision(monoMs: number, input: ShadowInput): ShadowDecision {
    const decision = evaluateShadow(input);
    this.shadowDecisions++;
    if (decision.mechanicallyEligible) this.shadowEligible++;
    this.ingest({ kind: "shadow-decision", monoMs,
      codes: decision.codes, primary: decision.primary });
    return decision;
  }
  noteOutcome(monoMs: number, outcome = "unknown"): boolean {
    this.outcomeValue = outcome;
    return this.ingest({ kind: "outcome", monoMs, outcome });
  }

  /* --- contiguous rendered-range evidence --- */
  private rangeTrack(id: string): RangeTrack {
    let t = this.ranges.get(id);
    if (!t) {
      t = { scheduled: [], quanta: [], cancelled: [], acked: false,
        sampleRate: null };
      this.ranges.set(id, t);
      while (this.ranges.size > this.maxRanges) {
        const oldest = this.ranges.keys().next().value;
        if (oldest === undefined) break;
        this.ranges.delete(oldest);
        this.rangeEvictions++;
      }
    }
    return t;
  }
  noteScheduledRange(monoMs: number, rangeId: string,
    startSample: number, endSample: number, sampleRate?: number): boolean {
    const t = this.rangeTrack(rangeId);
    t.scheduled = ivMerge([...t.scheduled, [startSample, endSample]]);
    if (sampleRate) t.sampleRate = sampleRate;
    return this.ingest({ kind: "scheduled-range", monoMs, rangeId,
      startSample, endSample, ...(sampleRate ? { sampleRate } : {}) });
  }
  noteRenderedQuantum(monoMs: number, rangeId: string,
    startSample: number, endSample: number): boolean {
    const t = this.rangeTrack(rangeId);
    t.quanta = ivMerge([...t.quanta, [startSample, endSample]]);
    return this.ingest({ kind: "rendered-quantum", monoMs, rangeId,
      startSample, endSample });
  }
  /** Chunk-end ack ALONE does not prove contiguous rendering. */
  noteChunkEndAck(monoMs: number, rangeId: string): boolean {
    this.rangeTrack(rangeId).acked = true;
    return this.ingest({ kind: "chunk-end-ack", monoMs, rangeId });
  }
  noteCancelledRange(monoMs: number, rangeId: string,
    startSample: number, endSample: number): boolean {
    const t = this.rangeTrack(rangeId);
    t.cancelled = ivMerge([...t.cancelled, [startSample, endSample]]);
    return this.ingest({ kind: "cancelled-range", monoMs, rangeId,
      startSample, endSample });
  }
  classifyRange(rangeId: string): RangeClassification {
    const t = this.ranges.get(rangeId) ?? {
      scheduled: [], quanta: [], cancelled: [], acked: false,
      sampleRate: null,
    };
    const renderedAll = ivIntersect(t.quanta, t.scheduled);
    // Contiguous from each scheduled start, no holes allowed.
    const contiguous: Interval[] = [];
    for (const [s, e] of t.scheduled) {
      let cur = s;
      for (const [qs, qe] of renderedAll) {
        if (qs <= cur && qe > cur) cur = Math.min(qe, e);
      }
      if (cur > s) contiguous.push([s, cur]);
    }
    const unknown = ivSubtract(
      ivSubtract(t.scheduled, renderedAll), t.cancelled);
    const holes = ivSubtract(
      ivSubtract(t.scheduled, contiguous), t.cancelled);
    const schedMs = ivMeasure(t.scheduled);
    const classification: RangeClassification["classification"] =
      schedMs > 0 && ivMeasure(contiguous) >= schedMs - 1e-9
        ? "rendered"
        : schedMs > 0 && ivMeasure(t.cancelled) >= schedMs - 1e-9
          ? "cancelled"
          : ivMeasure(renderedAll) > 0 ? "partial-unknown" : "unknown";
    return {
      rangeId, scheduled: t.scheduled,
      renderedContiguous: contiguous, renderedAll,
      cancelled: t.cancelled, unknown, holes,
      chunkEndAcked: t.acked,
      contiguousSamples: ivMeasure(contiguous),
      classification,
    };
  }

  checkpoint(monoMs: number): void {
    this.checkpoints.push({
      monoMs, totalEvents: this.totalEvents(),
      counts: { ...this.counts },
      missingEvents: this.missingEvents,
      gapCount: this.gapCount, evictions: this.evictions,
    });
    while (this.checkpoints.length > this.maxCheckpoints) {
      this.checkpoints.shift();
      this.checkpointEvictions++;
    }
  }

  /** Mark ended WITHOUT finalize => incomplete classification. */
  noteEnded(): void { this.ended = true; }

  completeness(): { state: "complete" | "incomplete"; reasons: string[] } {
    const reasons: string[] = [];
    if (!this.finalized) reasons.push("ended-without-finalize");
    if (this.missingEvents > 0) reasons.push("missing-events");
    if (this.gapCount > 0) reasons.push("observer-gaps");
    if (this.nonMonotonic > 0) reasons.push("non-monotonic-timestamps");
    if (this.evictions > 0) reasons.push("descriptor-evictions");
    if (!this.authorized) reasons.push("not-authorized");
    return { state: reasons.length ? "incomplete" : "complete", reasons };
  }

  finalize(monoMs: number): Record<string, unknown> {
    this.finalized = true;
    this.ended = true;
    this.checkpoint(monoMs);
    return this.summary();
  }

  summary(): Record<string, unknown> {
    const comp = this.completeness();
    return {
      schemaVersion: OBSERVER_SCHEMA_VERSION,
      sessionId: this.meta.sessionId,
      buildCommit: this.meta.buildCommit ?? null,
      languagePair: this.meta.languagePair ?? null,
      deviceClass: this.meta.deviceClass ?? null,
      authorized: this.authorized,
      completeness: comp.state,
      incompleteReasons: comp.reasons,
      outcome: this.outcomeValue, // default "unknown"
      label: "mechanical-not-semantic; passive-not-heard",
      executedInterventions: this.executedInterventions,
      providerCalls: this.providerCalls,
      mediaBytesRetained: 0,
      totalEvents: this.totalEvents(),
      counts: { ...this.counts },
      declineCounts: { ...this.declineCounts },
      primaryCounts: { ...this.primaryCounts },
      histograms: {
        durationMs: [...this.durationHist],
        confidence: [...this.confidenceHist],
        queueDepth: [...this.queueDepthHist],
        uncertaintyMs: [...this.uncertaintyHist],
      },
      speech: {
        onsets: this.speechOnsets, quiets: this.speechQuiets,
        totalSpeechMs: this.totalSpeechMs,
      },
      overlap: { events: this.overlapEvents, totalMs: this.totalOverlapMs },
      shadow: {
        decisions: this.shadowDecisions,
        mechanicallyEligible: this.shadowEligible,
      },
      counters: {
        evictions: this.evictions,
        checkpointEvictions: this.checkpointEvictions,
        rangeEvictions: this.rangeEvictions,
        missingEvents: this.missingEvents,
        duplicateSeq: this.duplicateSeq,
        nonMonotonic: this.nonMonotonic,
        gapCount: this.gapCount, totalGapMs: this.totalGapMs,
        strippedFields: this.strippedFields,
        unauthorizedAttempts: this.unauthorizedAttempts,
      },
      missing: Object.entries(this.missingCounts)
        .map(([field, count]) => ({ field, count })),
      checkpoints: this.checkpoints.length,
      descriptorsRetained: this.descriptors.length,
      descriptorCapacity: this.capacity,
      rangesTracked: this.ranges.size,
    };
  }

  snapshot(): Record<string, unknown> {
    return {
      ...this.summary(),
      recent: this.descriptors.slice(-20),
    };
  }

  /** Bounded JSON export with provenance. Missing metadata is
   * explicitly listed, never silently ignored. Descriptors are
   * truncated (counted) to respect maxBytes; aggregates stay. */
  exportJson(opts: { generatedAtMonoMs: number; maxBytes?: number }):
    Record<string, unknown> {
    const maxBytes = opts.maxBytes ?? 65536;
    const comp = this.completeness();
    const base: Record<string, unknown> = {
      provenance: {
        schemaVersion: OBSERVER_SCHEMA_VERSION,
        buildCommit: this.meta.buildCommit ?? null,
        generatedAtMonoMs: opts.generatedAtMonoMs,
        completeness: comp.state,
        incompleteReasons: comp.reasons,
        sessionId: this.meta.sessionId,
        languagePair: this.meta.languagePair ?? null,
        deviceClass: this.meta.deviceClass ?? null,
        label: "mechanical-not-semantic; simulation/passive-not-live-or-heard",
      },
      summary: this.summary(),
      ranges: [...this.ranges.keys()].slice(0, 100)
        .map((id) => this.classifyRange(id)),
      descriptors: [] as ObserverDescriptor[],
      descriptorsOmitted: 0,
    };
    let included = [...this.descriptors];
    let omitted = 0;
    for (;;) {
      base.descriptors = included;
      base.descriptorsOmitted = omitted;
      const size = JSON.stringify(base).length;
      if (size <= maxBytes || included.length === 0) break;
      const drop = Math.max(1, Math.ceil(included.length / 4));
      included = included.slice(drop);
      omitted += drop;
    }
    return base;
  }
}
