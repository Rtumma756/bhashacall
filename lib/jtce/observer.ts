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
import {
  D6ClarificationShadow, d6NoActionDecision,
  whitelistD6ShadowInput,
  type D6ShadowEngineDecision, type D6ShadowInput,
} from "./d6-shadow";

export const OBSERVER_SCHEMA_VERSION = "jtce-observer/1";
export const RESEARCH_PARAM = "jtce-research";
export const CONSENT_PARAM = "jtce-consent";
/** Hosts that never authorize research collection. */
export const PRODUCTION_HOSTS: readonly string[] = [
  "bhashacall-one.vercel.app",
];
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** Pseudonymous session id: shape-valid AND not phone-shaped
 * (all-digit / digit-group ids and long embedded digit runs
 * are rejected — a phone number is not a pseudonym). */
export function isPseudonymousSessionId(id: unknown): boolean {
  if (typeof id !== "string" || !SESSION_ID_RE.test(id)) return false;
  const digits = id.replace(/\D/g, "");
  if (/^[0-9_-]+$/.test(id) && digits.length >= 7) return false;
  if (/\d{10,}/.test(id)) return false;
  return true;
}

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
  // Duplicate auth parameters deny outright (never first- or
  // last-wins): ?jtce=1&jtce=0 must not authorize on the
  // first value, and ?jtce=0&jtce=1 must not on the last.
  for (const [k, reason] of [
    ["jtce", "duplicate-jtce-param-denied"],
    [RESEARCH_PARAM, "duplicate-research-param-denied"],
    [CONSENT_PARAM, "duplicate-consent-param-denied"],
  ] as const) {
    if (p && p.getAll(k).length > 1) reasons.push(reason);
  }
  if (get("jtce") !== "1" && get("jtce") !== "true") {
    reasons.push("jtce-flag-not-on");
  }
  const sessionId = get(RESEARCH_PARAM);
  if (!sessionId) reasons.push("research-session-missing");
  else if (!isPseudonymousSessionId(sessionId)) {
    reasons.push("research-session-id-not-pseudonymous");
  }
  if (get(CONSENT_PARAM) !== "1" && get(CONSENT_PARAM) !== "true") {
    reasons.push("explicit-consent-missing");
  }
  const host = (hostname ?? "").trim().toLowerCase();
  if (!host) {
    // Empty/null host never authorizes (no silent default).
    reasons.push("host-missing");
  } else if (host.includes(":")) {
    // host:port denied outright: window.location.hostname
    // never carries a port, and "production:443" must not
    // bypass the production-host check.
    reasons.push("host-port-denied");
    if (PRODUCTION_HOSTS.includes(host.split(":")[0])) {
      reasons.push("production-host-never-authorizes");
    }
  } else if (/[^a-z0-9.-]/.test(host)) {
    reasons.push("host-invalid-denied");
  } else if (host.endsWith(".")) {
    // Trailing-dot host denied outright: it must not bypass
    // the production-host check (bhashacall-one.vercel.app.).
    reasons.push("host-trailing-dot-denied");
    if (PRODUCTION_HOSTS.includes(host.slice(0, -1))) {
      reasons.push("production-host-never-authorizes");
    }
  } else if (PRODUCTION_HOSTS.includes(host)) {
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
    // Exact-token fallback for compound reason strings:
    // tokens are whole hyphen/underscore-separated words, so
    // "related" never matches E10 (late) and "capacity" never
    // matches E09 (cap). Substring matching is forbidden here.
    let matched = false;
    const tokens = new Set(
      r.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
    const has = (...ts: string[]) => ts.every((t) => tokens.has(t));
    const any = (...ts: string[]) => ts.some((t) => tokens.has(t));
    const tokenRules: [boolean, DeclineCode][] = [
      [any("echo") || has("false", "speech"), "E16"],
      [any("criticality"), "E15"],
      [has("replay", "interrupted"), "E14"],
      [any("clock"), "E13"],
      [any("unsafe", "partial"), "E12"],
      [has("uncertain", "position"), "E11"],
      [any("late"), "E10"],
      [any("cap"), "E09"],
      [any("terminated", "termination", "terminating"), "E08"],
      [any("stale"), "E07"],
      [any("ring", "pcm"), "E06"],
      [any("incomplete"), "E05"],
      [any("boundary"), "E04"],
      [any("budget"), "E03"],
      [any("outside"), "E02"],
      [any("overlap", "unaffected"), "E01"],
    ];
    for (const [hit, code] of tokenRules) {
      if (hit) { found.add(code); matched = true; }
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
  const inp: ShadowInput = input && typeof input === "object" ? input : {};
  const num = (v: number | undefined): v is number =>
    typeof v === "number" && Number.isFinite(v);
  // Empty / evidence-free input is INELIGIBLE, never eligible
  // by omission: boundary and criticality evidence are
  // mandatory (E04/E15 when absent, false, or non-finite).
  if (inp.boundaryAvailable !== true) found.add("E04");
  if (inp.criticalityAvailable !== true) found.add("E15");
  if (inp.overlapMs !== undefined && !num(inp.overlapMs)) found.add("E01");
  else if ((inp.overlapMs ?? 1) <= 0) found.add("E01");
  if (inp.criticalInsideUnit === false) found.add("E02");
  if (inp.replayMs !== undefined && inp.budgetMs !== undefined &&
      inp.replayMs > inp.budgetMs) found.add("E03");
  if (inp.boundaryAvailable === false) found.add("E04");
  if (inp.unitComplete === false) found.add("E05");
  if (inp.pcmCoverageMs !== undefined && inp.pcmNeededMs !== undefined &&
      inp.pcmCoverageMs < inp.pcmNeededMs) found.add("E06");
  if (inp.revisionStale) found.add("E07");
  if (inp.terminated) found.add("E08");
  if (inp.predictedDelayMs !== undefined && inp.delayCapMs !== undefined &&
      inp.predictedDelayMs > inp.delayCapMs) found.add("E09");
  if (inp.latenessMs !== undefined && inp.lateLimitMs !== undefined &&
      inp.latenessMs > inp.lateLimitMs) found.add("E10");
  if (inp.positionUncertain) found.add("E11");
  if (inp.unsafePartial) found.add("E12");
  if (inp.clockUncertaintyMs !== undefined &&
      inp.clockLimitMs !== undefined &&
      inp.clockUncertaintyMs > inp.clockLimitMs) found.add("E13");
  if (inp.replayInterrupted) found.add("E14");
  if (inp.criticalityAvailable === false) found.add("E15");
  if (inp.echoOrFalseSpeech) found.add("E16");
  // Non-finite numeric evidence declines under its own code.
  const nonFinite: [number | undefined, DeclineCode][] = [
    [inp.replayMs, "E03"], [inp.budgetMs, "E03"],
    [inp.pcmCoverageMs, "E06"], [inp.pcmNeededMs, "E06"],
    [inp.predictedDelayMs, "E09"], [inp.delayCapMs, "E09"],
    [inp.latenessMs, "E10"], [inp.lateLimitMs, "E10"],
    [inp.clockUncertaintyMs, "E13"], [inp.clockLimitMs, "E13"],
  ];
  for (const [v, code] of nonFinite) {
    if (v !== undefined && !num(v)) found.add(code);
  }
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
/** Boundary evidence scope. A scheduled chunk edge is NOT a
 * source-turn boundary and NOT a complete-unit boundary;
 * the three are aggregated separately, never conflated. */
export type BoundaryScope =
  | "chunk-edge" | "source-turn" | "complete-unit" | "unspecified";
/** Revision evidence scope. Chunk currency at scheduling is
 * NOT source-turn / superseded-after-render revision
 * evidence; aggregated separately, never conflated. */
export type RevisionScope =
  | "chunk" | "superseded-after-render" | "source-turn"
  | "unspecified";
export type ObserverEventKind =
  | "speech-frame" | "speech-onset" | "speech-quiet"
  | "overlap" | "queue" | "ring-coverage" | "boundary"
  | "revision" | "shadow-decision" | "clock"
  | "scheduled-range" | "rendered-quantum" | "chunk-end-ack"
  | "cancelled-range" | "observer-gap" | "outcome" | "generic"
  | "evidence-unavailable" | "pcm-received";

/** Whitelisted metadata descriptor. No audio/transcript fields
 * exist here by construction; unknown input fields are stripped
 * and counted, never stored. */
export interface ObserverDescriptor {
  seq: number;
  /** Internal seqs are negative and in a separate namespace
   * from external (caller-supplied) seqs — never conflated. */
  seqSource?: "internal" | "external";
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
  scope?: BoundaryScope | RevisionScope;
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
  /** Evidence field name for evidence-unavailable records. */
  evidence?: string;
}
const DESCRIPTOR_KEYS = new Set([
  "kind", "monoMs", "active", "confidence", "durationMs",
  "startMs", "endMs", "nativeStartSample", "nativeEndSample",
  "nativeRate", "queueDepth", "queueAgeMs", "queueGapMs",
  "coverageMs", "capacityMs", "evictedMs", "discontinuity",
  "provenance", "scope", "available", "stale", "uncertaintyMs",
  "rangeId", "startSample", "endSample", "sampleRate",
  "codes", "primary", "outcome", "seq", "evidence",
]);
/** Kinds aggregated incrementally and NOT retained as
 * descriptors (coalesced into counters/ranges/histograms;
 * zero retained samples per kind). A live session emits,
 * per scheduled chunk, a boundary + revision +
 * scheduled-range + chunk-end-ack (+ queue events) on top
 * of rendered quanta / PCM / speech frames / clock polls:
 * at 1,400 segments that is 5,600+ retained descriptors
 * against capacity 5,000, guaranteeing eviction and an
 * incomplete completeness verdict for a healthy session.
 * Coalescing is exact aggregation, not loss: counts,
 * histograms, ranges, per-scope boundary/revision
 * availability and queue/scheduled/ack aggregates stay
 * complete (see summary().aggregates). */
export const COALESCED_KINDS: ReadonlySet<ObserverEventKind> = new Set([
  "speech-frame", "rendered-quantum", "pcm-received",
  "clock", "evidence-unavailable",
  "boundary", "revision", "queue",
  "scheduled-range", "chunk-end-ack",
]);
/** Provenance breakdowns are bounded: at most this many
 * distinct provenance strings per kind are retained as
 * counters; further distinct strings count exactly into
 * provenanceOverflow (totals stay exact, retention bounded). */
export const MAX_PROVENANCE_KEYS = 16;
const BOUNDARY_SCOPES: readonly BoundaryScope[] = [
  "chunk-edge", "source-turn", "complete-unit", "unspecified"];
const REVISION_SCOPES: readonly RevisionScope[] = [
  "chunk", "superseded-after-render", "source-turn", "unspecified"];
/** Classify boundary scope. Known provenance wins over a
 * caller-supplied scope (a chunk edge cannot relabel itself
 * a complete unit); explicit scope applies otherwise. */
export function boundaryScopeOf(
  provenance?: string, scope?: string,
): BoundaryScope {
  const prov = (provenance ?? "").toLowerCase();
  if (prov.includes("chunk")) return "chunk-edge";
  if (prov.startsWith("source-turn")) return "source-turn";
  if (prov.includes("complete-unit") ||
      prov.includes("complete-supported-unit")) return "complete-unit";
  return (BOUNDARY_SCOPES as readonly string[]).includes(scope ?? "")
    ? scope as BoundaryScope : "unspecified";
}
export function revisionScopeOf(
  provenance?: string, scope?: string,
): RevisionScope {
  const prov = (provenance ?? "").toLowerCase();
  if (prov.includes("chunk")) return "chunk";
  if (prov.includes("superseded")) return "superseded-after-render";
  if (prov.startsWith("source-turn")) return "source-turn";
  return (REVISION_SCOPES as readonly string[]).includes(scope ?? "")
    ? scope as RevisionScope : "unspecified";
}
const trunc = (v: unknown, max: number): string | undefined =>
  typeof v === "string" ? v.slice(0, max) : undefined;
const clampOpt = (v: number | undefined, dflt: number,
  min: number, max: number): number =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.min(max, Math.max(min, Math.floor(v))) : dflt;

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
  renderedSamples: number;
  cancelledSamples: number;
  /** Samples both rendered and cancelled (explicit, never
   * silently resolved to one side). */
  renderedCancelledSamples: number;
  classification: "rendered" | "partial-unknown" | "cancelled"
    | "unknown" | "rendered-cancelled";
}

interface RangeTrack {
  scheduled: Interval[];
  quanta: Interval[];
  cancelled: Interval[];
  acked: boolean;
  sampleRate: number | null;
}

const bucket = (v: number, edges: number[]): number => {
  if (!Number.isFinite(v)) return 0;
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
  // Evidence availability (available vs explicitly
  // unavailable per field) — rates, never fabricated values.
  private availCounts: Record<string,
    { available: number; unavailable: number }> = {};
  private coalescedCounts: Record<string, number> = {};
  // Exact coalesced aggregates for the per-chunk live mix
  // (boundary/revision/queue/scheduled-range/chunk-end-ack):
  // counters + availability only, zero retained samples.
  private boundaryAgg: Record<BoundaryScope, {
    total: number; available: number; unavailable: number;
    durationCount: number; durationSumMs: number;
    durationMaxMs: number;
  }> = {
    "chunk-edge": { total: 0, available: 0, unavailable: 0,
      durationCount: 0, durationSumMs: 0, durationMaxMs: 0 },
    "source-turn": { total: 0, available: 0, unavailable: 0,
      durationCount: 0, durationSumMs: 0, durationMaxMs: 0 },
    "complete-unit": { total: 0, available: 0, unavailable: 0,
      durationCount: 0, durationSumMs: 0, durationMaxMs: 0 },
    unspecified: { total: 0, available: 0, unavailable: 0,
      durationCount: 0, durationSumMs: 0, durationMaxMs: 0 },
  };
  private revisionAgg: Record<RevisionScope, {
    total: number; stale: number; current: number; unknown: number;
  }> = {
    chunk: { total: 0, stale: 0, current: 0, unknown: 0 },
    "superseded-after-render":
      { total: 0, stale: 0, current: 0, unknown: 0 },
    "source-turn": { total: 0, stale: 0, current: 0, unknown: 0 },
    unspecified: { total: 0, stale: 0, current: 0, unknown: 0 },
  };
  /** Complete-unit boundary evidence from shadow decisions
   * (kept apart from boundary events so denominators are
   * auditable; availability merges both sources). */
  private completeUnitShadow = { available: 0, unavailable: 0 };
  private queueAgg = { total: 0, depthSum: 0, depthMax: 0,
    depthLast: 0, ageCount: 0, ageSumMs: 0, ageMaxMs: 0,
    gapCount: 0, gapSumMs: 0, gapMaxMs: 0 };
  private scheduledAgg = { total: 0, samples: 0 };
  private ackAgg = { total: 0 };
  private provenanceCounts: Record<string, Record<string, number>> = {};
  private provenanceOverflow: Record<string, number> = {};
  renderedQuanta = 0;
  renderedQuantumSamples = 0;
  pcmChunks = 0;
  pcmNativeSamples = 0;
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
  /** Mutator attempts after finalize: collect nothing,
   * counted exactly; the finalized dataset is unchanged. */
  postFinalizeAttempts = 0;
  speechOnsets = 0;
  speechQuiets = 0;
  totalSpeechMs = 0;
  overlapEvents = 0;
  totalOverlapMs = 0;
  shadowDecisions = 0;
  shadowEligible = 0;
  d6ShadowDecisions = 0;
  private d6ShadowEngine = new D6ClarificationShadow();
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
      isPseudonymousSessionId(meta.sessionId);
    // Negative/NaN capacity options are clamped, never a hang
    // (a negative capacity made the eviction loop spin).
    this.capacity = clampOpt(opts.capacity, 1000, 0, 100000);
    this.gapThresholdMs = clampOpt(opts.gapThresholdMs, 1000, 0, 3600000);
    this.checkpointEvery = clampOpt(opts.checkpointEvery, 100, 0, 100000);
    this.maxCheckpoints = clampOpt(opts.maxCheckpoints, 50, 0, 10000);
    this.maxRanges = clampOpt(opts.maxRanges, 500, 1, 100000);
    if (!this.authorized) return; // collects nothing at all
    if (!meta.buildCommit || meta.buildCommit === "unknown") {
      this.noteMissing("buildCommit");
    }
    if (!meta.languagePair) this.noteMissing("languagePair");
    if (!meta.deviceClass) this.noteMissing("deviceClass");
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
  /** Guard for EVERY mutator: unauthorized collects nothing,
   * attempts are counted. Returns true when denied. */
  private deny(): boolean {
    if (this.authorized) return false;
    this.unauthorizedAttempts++;
    return true;
  }
  /** Mutator guard: unauthorized OR post-finalize collects
   * nothing (no counts, descriptors, ranges, availability,
   * missing-metadata or outcome change); the attempt is
   * counted in exactly one of unauthorizedAttempts /
   * postFinalizeAttempts. Read-only summary/snapshot/
   * export/classify stay available after finalize. */
  private denyMutator(): boolean {
    if (this.deny()) return true;
    if (this.finalized) { this.postFinalizeAttempts++; return true; }
    return false;
  }
  private noteProvenance(kind: string, provenance?: string): void {
    if (!provenance) return;
    const map = this.provenanceCounts[kind] ??
      (this.provenanceCounts[kind] = {});
    if (map[provenance] !== undefined) { map[provenance]++; return; }
    if (Object.keys(map).length < MAX_PROVENANCE_KEYS) {
      map[provenance] = 1; return;
    }
    this.provenanceOverflow[kind] =
      (this.provenanceOverflow[kind] ?? 0) + 1;
  }
  private noteAvail(field: string, available: boolean): void {
    const a = this.availCounts[field] ??
      (this.availCounts[field] = { available: 0, unavailable: 0 });
    if (available) a.available++; else a.unavailable++;
  }
  availability(): Record<string, {
    available: number; unavailable: number;
    rate: number | null; unavailableRate: number | null;
  }> {
    const out: Record<string, {
      available: number; unavailable: number;
      rate: number | null; unavailableRate: number | null;
    }> = {};
    // Separated boundary/revision availability is ALWAYS
    // explicit (0/0 with null rates when no evidence of that
    // scope arrived) — chunk-edge availability can never
    // mask the complete-unit unavailable rate, and chunk
    // revision currency can never mask decision/superseded
    // revision evidence. There is deliberately NO generic
    // "boundary"/"revision" availability aggregate.
    for (const k of ["chunkEdgeBoundary", "sourceTurnBoundary",
      "completeUnitBoundary", "unspecifiedBoundary",
      "chunkRevision", "supersededRevision",
      "sourceTurnRevision", "unspecifiedRevision",
      "decisionRevision"]) {
      out[k] = { available: 0, unavailable: 0,
        rate: null, unavailableRate: null };
    }
    for (const [k, v] of Object.entries(this.availCounts)) {
      const n = v.available + v.unavailable;
      out[k] = { ...v,
        rate: n ? v.available / n : null,
        unavailableRate: n ? v.unavailable / n : null };
    }
    return out;
  }
  /** Explicit unavailable evidence: recorded as unavailable
   * (availability denominator), never fabricated, never
   * silently omitted. Coalesced descriptor. */
  noteUnavailable(monoMs: number, field: string,
    reason?: string): boolean {
    if (this.denyMutator()) return false;
    const f = trunc(field, 64) ?? "unknown-field";
    this.noteAvail(f, false);
    return this.ingest({ kind: "evidence-unavailable", monoMs,
      evidence: f, available: false,
      ...(reason ? { provenance: trunc(reason, 96) } : {}) });
  }

  /** Core ingest. Returns false (counted) when unauthorized
   * or post-finalize (collects nothing either way).
   * Non-monotonic timestamps are clamped + counted; sequence
   * gaps increment missingEvents; observer gaps over threshold
   * are recorded as gap events. */
  ingest(raw: Record<string, unknown> & { kind: ObserverEventKind; monoMs: number }): boolean {
    if (this.denyMutator()) return false;
    const clean: Record<string, unknown> = {};
    for (const k of Object.keys(raw)) {
      if (DESCRIPTOR_KEYS.has(k)) clean[k] = raw[k];
      else this.strippedFields++;
    }
    // Sanitize retained values: strings truncated, codes
    // validated, non-finite numbers dropped (counted missing
    // only for monoMs below) — export stays hard-bounded.
    for (const k of ["provenance", "rangeId", "outcome", "evidence"]) {
      if (clean[k] !== undefined) {
        const t = trunc(clean[k], k === "rangeId" ? 128 : 96);
        if (t === undefined) delete clean[k]; else clean[k] = t;
      }
    }
    if (Array.isArray(clean.codes)) {
      clean.codes = clean.codes.filter((c) =>
        (DECLINE_CODES as string[]).includes(c as string));
    } else if (clean.codes !== undefined) delete clean.codes;
    if (clean.scope !== undefined &&
        ![...BOUNDARY_SCOPES, ...REVISION_SCOPES]
          .includes(clean.scope as never)) {
      delete clean.scope; // invalid scope => unspecified
      this.strippedFields++;
    }
    if (clean.primary !== undefined && clean.primary !== null &&
        !(DECLINE_CODES as string[]).includes(clean.primary as string)) {
      clean.primary = null;
    }
    for (const k of Object.keys(clean)) {
      if (typeof clean[k] === "number" && !Number.isFinite(clean[k])) {
        delete clean[k];
      }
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
          seq: this.assignSeq(undefined), seqSource: "internal",
          kind: "observer-gap",
          monoMs: this.lastMono, durationMs: mono - this.lastMono,
          startMs: this.lastMono, endMs: mono,
        };
        this.aggregate(gapDescriptor);
        this.pushDescriptor(gapDescriptor);
      }
    }
    const seqIn = typeof clean.seq === "number" ? clean.seq : undefined;
    const seq = this.assignSeq(seqIn);
    const d = { ...clean, seq,
      seqSource: seqIn === undefined ? "internal" : "external",
      monoMs: mono, ...(clamped ? { clamped } : {}) } as unknown as ObserverDescriptor;
    this.lastMono = mono;
    this.aggregate(d);
    if (COALESCED_KINDS.has(d.kind)) {
      // Aggregated exactly above; not retained (see
      // COALESCED_KINDS) so long sessions cannot guarantee
      // descriptor eviction.
      this.coalescedCounts[d.kind] =
        (this.coalescedCounts[d.kind] ?? 0) + 1;
    } else {
      this.pushDescriptor(d);
      // Checkpoints keyed to RETAINED descriptors, so
      // coalesced volume cannot guarantee checkpoint eviction.
      if (this.checkpointEvery > 0 && this.descriptors.length > 0 &&
          this.totalRetained() % this.checkpointEvery === 0) {
        this.checkpointInternal(mono);
      }
    }
    return true;
  }

  private totalRetainedCount = 0;
  private totalRetained(): number { return this.totalRetainedCount; }
  private assignSeq(seqIn: number | undefined): number {
    if (seqIn === undefined) {
      // Internal seqs live in a separate NEGATIVE namespace:
      // they never pollute external sequence tracking
      // (missing-event detection stays exact) and can never
      // be confused with a caller-supplied seq.
      return -(this.internalSeq++);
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
    this.totalRetainedCount++;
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
      this.noteAvail("confidence", true);
    } else if (d.kind === "speech-frame" || d.kind === "boundary" ||
               d.kind === "overlap") {
      // Confidence is genuinely unavailable from the live RMS
      // threshold — availability evidence, not a fabricated
      // value and not a per-frame missing-metadata defect.
      this.noteAvail("confidence", false);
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
    // Coalesced live-mix aggregates (exact, zero retained
    // samples). Centralized here so direct ingest() and the
    // note* wrappers count identically, exactly once.
    if (d.kind === "boundary") {
      const scope = boundaryScopeOf(d.provenance, d.scope);
      const a = this.boundaryAgg[scope];
      a.total++;
      if (d.available === true) a.available++; else a.unavailable++;
      if (d.durationMs !== undefined &&
          Number.isFinite(d.durationMs)) {
        a.durationCount++;
        a.durationSumMs += Math.max(0, d.durationMs);
        a.durationMaxMs = Math.max(a.durationMaxMs, d.durationMs);
      }
      if (!d.provenance) this.noteMissing("boundaryProvenance");
      if (d.available === undefined) {
        this.noteMissing("boundaryAvailability");
      }
      this.noteProvenance("boundary", d.provenance);
      // Separated availability: chunk-edge / source-turn /
      // complete-unit / unspecified never merge.
      this.noteAvail({
        "chunk-edge": "chunkEdgeBoundary",
        "source-turn": "sourceTurnBoundary",
        "complete-unit": "completeUnitBoundary",
        unspecified: "unspecifiedBoundary",
      }[scope], d.available === true);
    } else if (d.kind === "revision") {
      const scope = revisionScopeOf(d.provenance, d.scope);
      const a = this.revisionAgg[scope];
      a.total++;
      if (d.stale === true) a.stale++;
      else if (d.stale === false) a.current++;
      else { a.unknown++; this.noteMissing("revisionStaleFlag"); }
      this.noteProvenance("revision", d.provenance);
      // Availability = stale-flag known, per scope; stale
      // rate itself is in aggregates.revision.byScope.
      this.noteAvail({
        chunk: "chunkRevision",
        "superseded-after-render": "supersededRevision",
        "source-turn": "sourceTurnRevision",
        unspecified: "unspecifiedRevision",
      }[scope], d.stale !== undefined);
    } else if (d.kind === "queue") {
      const a = this.queueAgg;
      a.total++;
      if (d.queueDepth !== undefined &&
          Number.isFinite(d.queueDepth)) {
        a.depthSum += d.queueDepth;
        a.depthMax = Math.max(a.depthMax, d.queueDepth);
        a.depthLast = d.queueDepth;
      }
      if (d.queueAgeMs !== undefined &&
          Number.isFinite(d.queueAgeMs)) {
        a.ageCount++;
        a.ageSumMs += Math.max(0, d.queueAgeMs);
        a.ageMaxMs = Math.max(a.ageMaxMs, d.queueAgeMs);
      } else this.noteMissing("queueAgeMs");
      this.noteAvail("queueAge", d.queueAgeMs !== undefined);
      if (d.queueGapMs !== undefined &&
          Number.isFinite(d.queueGapMs)) {
        a.gapCount++;
        a.gapSumMs += Math.max(0, d.queueGapMs);
        a.gapMaxMs = Math.max(a.gapMaxMs, d.queueGapMs);
      }
    } else if (d.kind === "scheduled-range") {
      this.scheduledAgg.total++;
      if (d.startSample !== undefined && d.endSample !== undefined) {
        this.scheduledAgg.samples +=
          Math.max(0, d.endSample - d.startSample);
      }
      this.noteAvail("scheduledRange", true);
    } else if (d.kind === "chunk-end-ack") {
      this.ackAgg.total++;
      this.noteAvail("chunkEndAck", true);
    }
  }

  /** Continuous bounded speech observation: frames are ingested
   * continuously (not demand-driven); onset/quiet transitions
   * and durations are derived incrementally. */
  ingestSpeechFrame(f: {
    monoMs: number; active: boolean; confidence?: number; seq?: number;
  }): boolean {
    if (this.denyMutator()) return false;
    const monoMs = Number.isFinite(f.monoMs)
      ? f.monoMs : (this.lastMono ?? 0);
    const prevFrame = this.lastFrameMono;
    this.lastFrameMono = monoMs;
    void prevFrame;
    const ok = this.ingest({
      kind: "speech-frame", monoMs, active: f.active,
      ...(f.confidence !== undefined ? { confidence: f.confidence } : {}),
      ...(f.seq !== undefined ? { seq: f.seq } : {}),
    });
    if (!ok) return false;
    if (this.speechActive === null && !f.active) {
      this.speechActive = false; // initial quiet is not a transition
    } else if (this.speechActive !== f.active) {
      if (f.active) {
        this.speechOnsets++;
        this.speechSince = monoMs;
        this.ingest({ kind: "speech-onset", monoMs,
          ...(f.confidence !== undefined ? { confidence: f.confidence } : {}) });
      } else {
        this.speechQuiets++;
        const dur = this.speechSince !== null
          ? Math.max(0, monoMs - this.speechSince) : 0;
        this.totalSpeechMs += dur;
        this.speechSince = null;
        this.ingest({ kind: "speech-quiet", monoMs, durationMs: dur });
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
    if (this.denyMutator()) return false;
    this.overlapEvents++;
    const overlapDur = Number.isFinite(o.endMs - o.startMs)
      ? Math.max(0, o.endMs - o.startMs) : 0;
    this.totalOverlapMs += overlapDur;
    this.noteAvail("overlap", true);
    this.noteAvail("nativeOverlapCoordinates",
      o.nativeStartSample !== undefined &&
      o.nativeEndSample !== undefined);
    return this.ingest({ kind: "overlap", ...o,
      durationMs: overlapDur });
  }
  /** Coalesced: exact queue aggregate, no descriptor. */
  noteQueue(q: { monoMs: number; queueDepth: number;
    queueAgeMs?: number; queueGapMs?: number }): boolean {
    if (this.denyMutator()) return false;
    return this.ingest({ kind: "queue", ...q });
  }
  noteRingCoverage(r: { monoMs: number; coverageMs: number;
    capacityMs?: number; evictedMs?: number;
    discontinuity?: boolean }): boolean {
    if (this.denyMutator()) return false;
    this.noteAvail("ringCoverage", true);
    return this.ingest({ kind: "ring-coverage", ...r });
  }
  /** Coalesced: exact per-scope boundary aggregate, no
   * descriptor. Scope separates chunk-edge from source-turn
   * from complete-unit evidence (see BoundaryScope). */
  noteBoundary(b: { monoMs: number; durationMs?: number;
    provenance?: string; scope?: BoundaryScope;
    confidence?: number; available?: boolean }): boolean {
    if (this.denyMutator()) return false;
    return this.ingest({ kind: "boundary", ...b });
  }
  /** Coalesced: exact per-scope revision aggregate, no
   * descriptor. Chunk currency never merges with
   * superseded-after-render / source-turn revision. */
  noteRevision(r: { monoMs: number; stale?: boolean;
    provenance?: string; scope?: RevisionScope }): boolean {
    if (this.denyMutator()) return false;
    return this.ingest({ kind: "revision", ...r });
  }
  noteClock(c: { monoMs: number; uncertaintyMs?: number }): boolean {
    if (this.denyMutator()) return false;
    if (c.uncertaintyMs === undefined) this.noteMissing("clockUncertaintyMs");
    this.noteAvail("clock", c.uncertaintyMs !== undefined);
    return this.ingest({ kind: "clock", ...c });
  }
  noteShadowDecision(monoMs: number, input: ShadowInput): ShadowDecision {
    const decision = evaluateShadow(input);
    if (this.denyMutator()) return decision; // counted, collects nothing
    this.shadowDecisions++;
    if (decision.mechanicallyEligible) this.shadowEligible++;
    // Availability of the evidence the decision needed —
    // unavailable fields are explicit, never fabricated.
    this.noteAvail("shadowDecision", true);
    this.noteAvail("completeUnitBoundary",
      input?.boundaryAvailable === true);
    if (input?.boundaryAvailable === true) {
      this.completeUnitShadow.available++;
    } else this.completeUnitShadow.unavailable++;
    this.noteAvail("criticality",
      input?.criticalityAvailable === true);
    this.noteAvail("ringCoverage",
      input?.pcmCoverageMs !== undefined);
    this.noteAvail("clock",
      input?.clockUncertaintyMs !== undefined);
    // Decision-input revision evidence, separate from chunk
    // revision currency at scheduling time.
    this.noteAvail("decisionRevision",
      input?.revisionStale !== undefined);
    this.ingest({ kind: "shadow-decision", monoMs,
      codes: decision.codes, primary: decision.primary });
    return decision;
  }
  /** D6 clarification shadow (full engine, shadow only):
   * observable-only input, executed prompts 0, provider
   * calls 0. Unauthorized/post-finalize returns NO_ACTION
   * WITHOUT reading the input at all (no getter on it is
   * touched), collects nothing and does not mutate engine
   * state. Summary/export carry the engine summary under
   * `d6Shadow`. */
  noteD6ShadowDecision(
    monoMs: number, input: D6ShadowInput,
  ): D6ShadowEngineDecision {
    if (this.denyMutator()) {
      return d6NoActionDecision(
        "unauthorized-or-finalized", monoMs);
    }
    const clean = whitelistD6ShadowInput(input);
    clean.decisionTimeMs = monoMs;
    const decision = this.d6ShadowEngine.evaluate(clean);
    this.d6ShadowDecisions++;
    this.noteAvail("shadowDecision", true);
    this.ingest({ kind: "shadow-decision", monoMs,
      durationMs: clean.overlapMs ?? 0 });
    return decision;
  }
  d6ShadowSummary(): Record<string, unknown> {
    return this.d6ShadowEngine.summary();
  }
  noteOutcome(monoMs: number, outcome = "unknown"): boolean {
    if (this.denyMutator()) return false;
    const value = trunc(outcome, 64) ?? "unknown";
    this.outcomeValue = value;
    this.noteAvail("outcome", value !== "unknown");
    return this.ingest({ kind: "outcome", monoMs, outcome: value });
  }
  /** PCM chunk reception (native coordinates). Coalesced:
   * counters only, no descriptor retained per chunk. */
  notePcmReceived(o: { monoMs: number; nativeStartSample: number;
    nativeSamples: number; nativeRate?: number;
    queueDepth?: number }): boolean {
    if (this.denyMutator()) return false;
    this.pcmChunks++;
    const nativeSamples = Number.isFinite(o.nativeSamples)
      ? Math.max(0, o.nativeSamples) : 0;
    this.pcmNativeSamples += nativeSamples;
    this.noteAvail("nativeChunkReceived", true);
    return this.ingest({ kind: "pcm-received", monoMs: o.monoMs,
      nativeStartSample: o.nativeStartSample,
      nativeEndSample: (Number.isFinite(o.nativeStartSample)
        ? o.nativeStartSample : 0) + nativeSamples,
      ...(o.nativeRate ? { nativeRate: o.nativeRate } : {}),
      ...(o.queueDepth !== undefined ? { queueDepth: o.queueDepth } : {}) });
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
    if (this.denyMutator()) return false;
    rangeId = trunc(rangeId, 128) ?? "range";
    const t = this.rangeTrack(rangeId);
    t.scheduled = ivMerge([...t.scheduled, [startSample, endSample]]);
    if (sampleRate) t.sampleRate = sampleRate;
    return this.ingest({ kind: "scheduled-range", monoMs, rangeId,
      startSample, endSample, ...(sampleRate ? { sampleRate } : {}) });
  }
  noteRenderedQuantum(monoMs: number, rangeId: string,
    startSample: number, endSample: number): boolean {
    if (this.denyMutator()) return false;
    rangeId = trunc(rangeId, 128) ?? "range";
    // Quanta coalesce into the range's merged intervals +
    // counters; no descriptor is retained per quantum.
    this.renderedQuanta++;
    this.renderedQuantumSamples += Number.isFinite(endSample - startSample)
      ? Math.max(0, endSample - startSample) : 0;
    const t = this.rangeTrack(rangeId);
    t.quanta = ivMerge([...t.quanta, [startSample, endSample]]);
    return this.ingest({ kind: "rendered-quantum", monoMs, rangeId,
      startSample, endSample });
  }
  /** Chunk-end ack ALONE does not prove contiguous rendering. */
  noteChunkEndAck(monoMs: number, rangeId: string): boolean {
    if (this.denyMutator()) return false;
    rangeId = trunc(rangeId, 128) ?? "range";
    this.rangeTrack(rangeId).acked = true;
    return this.ingest({ kind: "chunk-end-ack", monoMs, rangeId });
  }
  noteCancelledRange(monoMs: number, rangeId: string,
    startSample: number, endSample: number): boolean {
    if (this.denyMutator()) return false;
    rangeId = trunc(rangeId, 128) ?? "range";
    this.noteAvail("cancelledRange", true);
    const t = this.rangeTrack(rangeId);
    t.cancelled = ivMerge([...t.cancelled, [startSample, endSample]]);
    return this.ingest({ kind: "cancelled-range", monoMs, rangeId,
      startSample, endSample });
  }
  classifyRange(rangeId: string): RangeClassification {
    rangeId = trunc(rangeId, 128) ?? "range";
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
    // Holes are UNKNOWN samples only — rendered-but-not-
    // contiguous samples are rendered, not holes.
    const holes = unknown;
    const schedMs = ivMeasure(t.scheduled);
    const renderedSamples = ivMeasure(renderedAll);
    const cancelledSamples = ivMeasure(
      ivIntersect(t.cancelled, t.scheduled));
    const renderedCancelledSamples = ivMeasure(
      ivIntersect(renderedAll, t.cancelled));
    const classification: RangeClassification["classification"] =
      renderedSamples > 0 && cancelledSamples > 0
        ? "rendered-cancelled"
        : schedMs > 0 && ivMeasure(contiguous) >= schedMs - 1e-9
          ? "rendered"
          : schedMs > 0 && cancelledSamples >= schedMs - 1e-9
            ? "cancelled"
            : renderedSamples > 0 ? "partial-unknown" : "unknown";
    return {
      rangeId, scheduled: t.scheduled,
      renderedContiguous: contiguous, renderedAll,
      cancelled: t.cancelled, unknown, holes,
      chunkEndAcked: t.acked,
      contiguousSamples: ivMeasure(contiguous),
      renderedSamples, cancelledSamples,
      renderedCancelledSamples,
      classification,
    };
  }

  checkpoint(monoMs: number): void {
    if (this.denyMutator()) return;
    this.checkpointInternal(monoMs);
  }
  private checkpointInternal(monoMs: number): void {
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
  noteEnded(): void {
    if (this.denyMutator()) return;
    this.ended = true;
  }

  completeness(): { state: "complete" | "incomplete"; reasons: string[] } {
    const reasons: string[] = [];
    if (!this.authorized) reasons.push("not-authorized");
    if (!this.finalized) reasons.push("ended-without-finalize");
    if (this.missingEvents > 0) reasons.push("missing-events");
    if (this.duplicateSeq > 0) reasons.push("duplicate-sequence");
    if (this.gapCount > 0) reasons.push("observer-gaps");
    if (this.nonMonotonic > 0) reasons.push("non-monotonic-timestamps");
    if (this.evictions > 0) reasons.push("descriptor-evictions");
    if (this.checkpointEvictions > 0) {
      reasons.push("checkpoint-evictions");
    }
    if (this.rangeEvictions > 0) reasons.push("range-evictions");
    if (this.strippedFields > 0) reasons.push("stripped-fields");
    if (Object.keys(this.missingCounts).length > 0) {
      reasons.push("missing-metadata");
    }
    if (this.speechActive === true || this.speechSince !== null) {
      reasons.push("open-speech-at-finalize");
    }
    return { state: reasons.length ? "incomplete" : "complete", reasons };
  }

  finalize(monoMs: number): Record<string, unknown> {
    if (this.deny()) return this.summary();
    if (this.finalized) {
      // Re-finalize collects nothing (no extra checkpoint).
      this.postFinalizeAttempts++;
      return this.summary();
    }
    this.finalized = true;
    this.ended = true;
    this.checkpointInternal(monoMs);
    return this.summary();
  }

  /** Exact coalesced aggregates for the per-chunk live mix.
   * Zero retained samples per kind; provenance breakdowns
   * bounded (MAX_PROVENANCE_KEYS + exact overflow). */
  aggregates(): Record<string, unknown> {
    const rate = (n: number, d: number) => d ? n / d : null;
    const boundaryByScope: Record<string, unknown> = {};
    for (const scope of BOUNDARY_SCOPES) {
      const a = this.boundaryAgg[scope];
      boundaryByScope[scope] = { ...a,
        availabilityRate: rate(a.available, a.total),
        unavailableRate: rate(a.unavailable, a.total) };
    }
    const revisionByScope: Record<string, unknown> = {};
    for (const scope of REVISION_SCOPES) {
      const a = this.revisionAgg[scope];
      const known = a.stale + a.current;
      revisionByScope[scope] = { ...a,
        knownRate: rate(known, a.total),
        unavailableRate: rate(a.unknown, a.total),
        staleRate: rate(a.stale, known) };
    }
    let ackedRangesTracked = 0;
    for (const t of this.ranges.values()) if (t.acked) ackedRangesTracked++;
    return {
      boundary: {
        total: this.counts.boundary ?? 0, retainedSamples: 0,
        byScope: boundaryByScope,
        // Complete-unit denominator auditable by source:
        // boundary events vs shadow-decision opportunities.
        completeUnitSources: {
          boundaryEvents: this.boundaryAgg["complete-unit"].total,
          shadowDecisions: this.completeUnitShadow.available +
            this.completeUnitShadow.unavailable,
          shadowAvailable: this.completeUnitShadow.available,
          shadowUnavailable: this.completeUnitShadow.unavailable,
        },
        provenanceCounts: { ...(this.provenanceCounts.boundary ?? {}) },
        provenanceOverflow: this.provenanceOverflow.boundary ?? 0,
      },
      revision: {
        total: this.counts.revision ?? 0, retainedSamples: 0,
        byScope: revisionByScope,
        provenanceCounts: { ...(this.provenanceCounts.revision ?? {}) },
        provenanceOverflow: this.provenanceOverflow.revision ?? 0,
      },
      queue: {
        ...this.queueAgg, retainedSamples: 0,
        depthHistogram: [...this.queueDepthHist],
        depthMean: rate(this.queueAgg.depthSum, this.queueAgg.total),
        ageMeanMs: rate(this.queueAgg.ageSumMs, this.queueAgg.ageCount),
        gapMeanMs: rate(this.queueAgg.gapSumMs, this.queueAgg.gapCount),
      },
      "scheduled-range": {
        ...this.scheduledAgg, retainedSamples: 0,
        rangesTracked: this.ranges.size,
      },
      "chunk-end-ack": {
        ...this.ackAgg, retainedSamples: 0, ackedRangesTracked,
        // An ack alone never proves contiguous rendering.
        ackAloneProvesRendered: false,
      },
    };
  }

  summary(): Record<string, unknown> {
    if (!this.authorized) {
      // Unauthorized: collects nothing, reveals no session meta.
      return {
        schemaVersion: OBSERVER_SCHEMA_VERSION,
        authorized: false,
        completeness: "incomplete",
        incompleteReasons: ["not-authorized", "ended-without-finalize"],
        outcome: "unknown",
        label: "mechanical-not-semantic; passive-not-heard",
        executedInterventions: 0, providerCalls: 0,
        mediaBytesRetained: 0, totalEvents: 0, counts: {},
        counters: { unauthorizedAttempts: this.unauthorizedAttempts,
          postFinalizeAttempts: this.postFinalizeAttempts },
        missing: [], availability: {},
        descriptorsRetained: 0, rangesTracked: 0,
        d6Shadow: new D6ClarificationShadow().summary(),
      };
    }
    const comp = this.completeness();
    return {
      schemaVersion: OBSERVER_SCHEMA_VERSION,
      sessionId: trunc(this.meta.sessionId, 96),
      buildCommit: trunc(this.meta.buildCommit, 96) ?? null,
      languagePair: trunc(this.meta.languagePair, 96) ?? null,
      deviceClass: trunc(this.meta.deviceClass, 96) ?? null,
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
      d6Shadow: this.d6ShadowEngine.summary(),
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
        postFinalizeAttempts: this.postFinalizeAttempts,
      },
      missing: Object.entries(this.missingCounts)
        .map(([field, count]) => ({ field, count })),
      availability: this.availability(),
      aggregates: this.aggregates(),
      coalesced: { ...this.coalescedCounts },
      coalescedRetainedSamples: 0,
      renderedQuanta: this.renderedQuanta,
      renderedQuantumSamples: this.renderedQuantumSamples,
      nativeChunks: { chunks: this.pcmChunks,
        nativeSamples: this.pcmNativeSamples },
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

  /** HARD-bounded JSON export with provenance. The final
   * UTF-8 byte length is <= maxBytes INCLUDING ranges,
   * intervals, metadata and strings: descriptors, ranges and
   * intervals are capped/omitted (counted), strings are
   * truncated, and a final byte-check loop shrinks the
   * payload until it fits (minimal denied/truncated object
   * for tiny budgets). Missing metadata and availability
   * are explicitly listed, never silently ignored. */
  exportJson(opts: { generatedAtMonoMs: number; maxBytes?: number }):
    Record<string, unknown> {
    if (this.deny()) {
      const denied: Record<string, unknown> = {
        authorized: false, completeness: "incomplete",
        incompleteReasons: ["not-authorized"],
        descriptors: [], descriptorsOmitted: 0,
        ranges: [], rangesOmitted: 0, intervalsOmitted: 0,
      };
      return fitBytes(denied, clampMaxBytes(opts.maxBytes));
    }
    const maxBytes = clampMaxBytes(opts.maxBytes);
    const comp = this.completeness();
    const capIntervals = (
      r: RangeClassification, cap: number,
    ): { range: Record<string, unknown>; omitted: number } => {
      let omitted = 0;
      const take = (ivs: Interval[]) => {
        if (ivs.length > cap) omitted += ivs.length - cap;
        return ivs.slice(0, cap);
      };
      return {
        omitted,
        range: {
          ...r,
          rangeId: trunc(r.rangeId, 64),
          scheduled: take(r.scheduled),
          renderedContiguous: take(r.renderedContiguous),
          renderedAll: take(r.renderedAll),
          cancelled: take(r.cancelled),
          unknown: take(r.unknown),
          holes: take(r.holes),
        },
      };
    };
    const allRangeIds = [...this.ranges.keys()];
    let rangeCap = Math.min(allRangeIds.length, 100);
    let intervalCap = 20;
    let descriptors = [...this.descriptors];
    let descriptorsOmitted = 0;
    let stringCap = 96;
    for (;;) {
      let intervalsOmitted = 0;
      const ranges = allRangeIds.slice(0, rangeCap).map((id) => {
        const c = capIntervals(this.classifyRange(id), intervalCap);
        intervalsOmitted += c.omitted;
        return c.range;
      });
      const payload: Record<string, unknown> = {
        provenance: {
          schemaVersion: OBSERVER_SCHEMA_VERSION,
          buildCommit: trunc(this.meta.buildCommit, stringCap) ?? null,
          generatedAtMonoMs: opts.generatedAtMonoMs,
          completeness: comp.state,
          incompleteReasons: comp.reasons,
          sessionId: trunc(this.meta.sessionId, stringCap),
          languagePair: trunc(this.meta.languagePair, stringCap) ?? null,
          deviceClass: trunc(this.meta.deviceClass, stringCap) ?? null,
          label: "mechanical-not-semantic; simulation/passive-not-live-or-heard",
        },
        summary: this.summary(),
        ranges,
        rangesOmitted: allRangeIds.length - rangeCap,
        intervalsOmitted,
        descriptors,
        descriptorsOmitted,
        maxBytes,
      };
      if (byteLength(payload) <= maxBytes) return payload;
      // Shrink in order: descriptors, ranges, intervals,
      // strings — then fall through to the minimal fit.
      if (descriptors.length > 0) {
        const drop = Math.max(1, Math.ceil(descriptors.length / 2));
        descriptors = descriptors.slice(drop);
        descriptorsOmitted += drop;
        continue;
      }
      if (rangeCap > 0) {
        rangeCap = Math.floor(rangeCap / 2);
        continue;
      }
      if (intervalCap > 0) {
        intervalCap = Math.floor(intervalCap / 2);
        continue;
      }
      if (stringCap > 8) {
        stringCap = Math.floor(stringCap / 2);
        continue;
      }
      return fitBytes(payload, maxBytes);
    }
  }
}

const clampMaxBytes = (v: number | undefined): number =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.max(2, Math.floor(v)) : 65536;
const byteLength = (v: unknown): number =>
  new TextEncoder().encode(JSON.stringify(v)).length;
/** Last-resort fit: drop summary detail, then provenance
 * detail, until the payload fits the hard byte bound. */
function fitBytes(
  payload: Record<string, unknown>, maxBytes: number,
): Record<string, unknown> {
  let cur: Record<string, unknown> = { ...payload, truncated: true };
  if (byteLength(cur) <= maxBytes) return cur;
  const summary = cur.summary as Record<string, unknown> | undefined;
  cur = { ...cur, summary: summary ? {
    completeness: summary.completeness,
    incompleteReasons: summary.incompleteReasons,
    totalEvents: summary.totalEvents,
    missing: summary.missing,
    availability: summary.availability,
    counters: summary.counters,
  } : undefined };
  if (byteLength(cur) <= maxBytes) return cur;
  cur = { ...cur, summary: summary ? {
    completeness: summary.completeness,
    totalEvents: summary.totalEvents,
  } : undefined, ranges: [], descriptors: [] };
  if (byteLength(cur) <= maxBytes) return cur;
  const prov = cur.provenance as Record<string, unknown> | undefined;
  cur = {
    provenance: prov ? {
      schemaVersion: prov.schemaVersion,
      completeness: prov.completeness,
      incompleteReasons: prov.incompleteReasons,
    } : undefined,
    authorized: cur.authorized,
    completeness: cur.completeness,
    incompleteReasons: cur.incompleteReasons,
    descriptorsOmitted: cur.descriptorsOmitted ?? 0,
    rangesOmitted: cur.rangesOmitted ?? 0,
    intervalsOmitted: cur.intervalsOmitted ?? 0,
    truncated: true,
  };
  if (byteLength(cur) <= maxBytes) return cur;
  cur = { truncated: true,
    descriptorsOmitted: cur.descriptorsOmitted ?? 0,
    rangesOmitted: cur.rangesOmitted ?? 0 };
  if (byteLength(cur) <= maxBytes) return cur;
  cur = { truncated: true };
  if (byteLength(cur) <= maxBytes) return cur;
  return {};
}
