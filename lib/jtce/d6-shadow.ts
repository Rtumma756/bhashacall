/**
 * JTCE D6 clarification shadow — full engine (2026-12-19).
 *
 * Shadow only: executed prompts 0, provider calls 0, no
 * persisted audio/transcript, Preview flag-off by default,
 * production untouched. The engine decides what a
 * clarification step *would* have done from observable
 * evidence only: overlap duration/timing, rendered / missing
 * / unknown ranges, cancellation, queue depth/age, revision
 * state, disruption (drop/background/reconnect), echo
 * suspicion, clock uncertainty, listener/segment/attempt ids
 * and timestamps.
 *
 * It never reads fixture truth, future information, human
 * labels, or assumed semantics/criticality/boundary: the
 * input is rebuilt field-by-field from a whitelist (see
 * D6_SHADOW_INPUT_FIELDS), so poisoned getters on any other
 * property are never touched, and a throwing getter on a
 * whitelisted property is treated as missing evidence, never
 * propagated. Semantic confidence is null / unavailable; the
 * reported confidence is confidence in the observable
 * evidence only. Prompts are never specific or factual: at
 * most a generic template id is named, and nothing is
 * executed.
 *
 * Fail-closed invariants (QA fix round): future or
 * non-monotonic evidence mutates no evidence state
 * (max-revision, tombstones, unresolved, cooldown);
 * actionable decisions require fresh, timestamped evidence;
 * cooldown history is separate from unresolved tracking and
 * is not erased by stale/clean/observe observations;
 * bounded memories (cooldown, tombstone, revision,
 * unresolved, listener clock) suppress explicitly when
 * saturated instead of evicting live entries and
 * resurrecting duplicates/stale segments; terminated
 * tombstones are permanent.
 *
 * The audit chain is tamper-evident, not security: it is a
 * deterministic FNV-1a chain over every decision field plus
 * a length/head commitment in the export, so edits,
 * reordering and tail truncation are detectable by a holder
 * of the commitment — it is not a signature and proves
 * nothing against an attacker who can rewrite the whole log
 * and commitment.
 *
 * Physical precision/recall are RESERVED for a future
 * physical-phone benchmark and are NOT claimed here; fixture
 * and randomized results are mechanical invariants only, not
 * heard/understood and not human benefit.
 */

export const D6_SHADOW_SCHEMA_VERSION = "jtce-d6-shadow/1";

export type D6DecisionKind =
  | "NO_ACTION"
  | "OBSERVE_UNCERTAINTY"
  | "OFFER_REPLAY"
  | "REQUEST_REPETITION"
  | "REQUEST_CONFIRMATION"
  | "SUPPRESS_DUPLICATE";

export const D6_DECISION_KINDS: readonly D6DecisionKind[] = [
  "NO_ACTION", "OBSERVE_UNCERTAINTY", "OFFER_REPLAY",
  "REQUEST_REPETITION", "REQUEST_CONFIRMATION",
  "SUPPRESS_DUPLICATE",
];

/** Generic-only template ids. There is deliberately no way
 * to express a specific/factual prompt in this engine. */
export type D6GenericTemplateId =
  | "generic-replay-offer"
  | "generic-repetition-request"
  | "generic-confirmation-request";

export const D6_GENERIC_TEMPLATE_IDS:
  readonly D6GenericTemplateId[] = [
    "generic-replay-offer", "generic-repetition-request",
    "generic-confirmation-request",
  ];

export type D6RevisionState =
  | "current" | "stale" | "superseded" | "conflict"
  | "unknown";
export type D6LifecycleState =
  | "active" | "dropped" | "backgrounded" | "reconnecting"
  | "reconnected" | "ended" | "terminated" | "unknown";
export type D6Disruption =
  | "none" | "drop" | "background" | "reconnect" | "unknown";

export interface D6Range {
  /** Observable range id (evidence ref), format-validated. */
  id?: string;
  startMs: number;
  endMs: number;
}

/** Observable-only input. No semantic/criticality/boundary
 * fields exist here by construction. */
export interface D6ShadowInput {
  listenerId: string;
  segmentId: string;
  attemptId?: string;
  eventId?: string;
  /** Monotonic decision time; evidence after this is future
   * information and is rejected, never used. */
  decisionTimeMs: number;
  eventTimeMs?: number;
  overlapMs?: number;
  overlapStartMs?: number;
  overlapEndMs?: number;
  renderedMs?: number;
  missingMs?: number;
  unknownMs?: number;
  cancelledMs?: number;
  scheduledMs?: number;
  renderedRanges?: D6Range[];
  missingRanges?: D6Range[];
  unknownRanges?: D6Range[];
  cancelledRanges?: D6Range[];
  /** Observable retained-replay evidence (e.g. a retained
   * rendered range covering the gap), never content. */
  replayEvidenceAvailable?: boolean;
  replayableMs?: number;
  queueDepth?: number;
  queueAgeMs?: number;
  revisionState?: D6RevisionState;
  revisionId?: number;
  lifecycleState?: D6LifecycleState;
  disruption?: D6Disruption;
  terminated?: boolean;
  echoSuspected?: boolean;
  clockUncertaintyMs?: number;
  clockLimitMs?: number;
}

/** The ONLY top-level fields the engine reads. Anything else
 * on the input object (truth, labels, semantics, audio,
 * transcript, future fields) is never accessed. */
export const D6_SHADOW_INPUT_FIELDS: readonly string[] = [
  "listenerId", "segmentId", "attemptId", "eventId",
  "decisionTimeMs", "eventTimeMs", "overlapMs",
  "overlapStartMs", "overlapEndMs", "renderedMs",
  "missingMs", "unknownMs", "cancelledMs", "scheduledMs",
  "renderedRanges", "missingRanges", "unknownRanges",
  "cancelledRanges", "replayEvidenceAvailable",
  "replayableMs", "queueDepth", "queueAgeMs",
  "revisionState", "revisionId", "lifecycleState",
  "disruption", "terminated", "echoSuspected",
  "clockUncertaintyMs", "clockLimitMs",
];

export interface D6ShadowConfig {
  briefOverlapMs: number;
  significantOverlapMs: number;
  missingMinMs: number;
  unknownMinMs: number;
  cooldownMs: number;
  unresolvedTtlMs: number;
  clockLimitMs: number;
  queueDepthHigh: number;
  queueAgeHighMs: number;
  maxEvidenceAgeMs: number;
  auditCapacity: number;
  /** Tombstone/revision/cooldown memory: large, so stale
   * segments and duplicates are not resurrected by eviction
   * in a normal session; saturation suppresses explicitly
   * instead of evicting live entries. */
  maxTrackedKeys: number;
  maxUnresolvedKeys: number;
}

export const D6_SHADOW_DEFAULTS: D6ShadowConfig = {
  briefOverlapMs: 300,
  significantOverlapMs: 800,
  missingMinMs: 200,
  unknownMinMs: 200,
  cooldownMs: 15000,
  unresolvedTtlMs: 120000,
  clockLimitMs: 60,
  queueDepthHigh: 8,
  queueAgeHighMs: 10000,
  maxEvidenceAgeMs: 30000,
  auditCapacity: 1000,
  maxTrackedKeys: 16384,
  maxUnresolvedKeys: 512,
};

export interface D6EvidenceRef {
  kind: string;
  ref: string;
  atMs: number;
}

export interface D6ShadowEngineDecision {
  schemaVersion: typeof D6_SHADOW_SCHEMA_VERSION;
  /** Audit epoch; clear() starts a new epoch. */
  epoch: number;
  seq: number;
  decisionId: string;
  kind: D6DecisionKind;
  listenerId: string;
  segmentId: string;
  attemptId: string | null;
  eventId: string | null;
  decisionTimeMs: number;
  evidenceRefs: D6EvidenceRef[];
  reasons: string[];
  /** Confidence in the OBSERVABLE evidence only (0..1). */
  observableConfidence: number;
  /** Semantic confidence does not exist in this engine. */
  semanticConfidence: null;
  semanticEligibility: "unavailable";
  basis: "observable-evidence-only";
  /** Shadow only: nothing is ever executed or sent. */
  executedPrompts: 0;
  unsupportedSpecificPrompts: 0;
  providerCalls: 0;
  prompt: null;
  promptTemplateId: D6GenericTemplateId | null;
  suppressionReason: string | null;
  priorDecisionSeq: number | null;
  invalidated: boolean;
  unresolved: boolean;
  /** Collision-proof JSON-tuple key [listenerId, segmentId]. */
  dedupeKey: string;
  auditHash: string;
  prevAuditHash: string;
  label: "shadow-only-not-executed";
}

export interface D6AuditLifecycle {
  action: "invalidate" | "resolve";
  listenerId: string;
  segmentId: string | null;
  reason: string;
  atMs: number;
}

export interface D6AuditEntry {
  seq: number;
  epoch: number;
  type: "decision" | "lifecycle";
  prevHash: string;
  hash: string;
  /** Whitelisted input snapshot (replay source); lifecycle
   * entries carry an empty-identity snapshot at atMs. */
  input: D6ShadowInput;
  kind: D6DecisionKind;
  decisionTimeMs: number;
  /** Full decision snapshot (all fields except auditHash),
   * committed by the hash; null for lifecycle entries. */
  decision: Omit<D6ShadowEngineDecision, "auditHash"> | null;
  lifecycle: D6AuditLifecycle | null;
}

export interface D6AuditExport {
  schemaVersion: typeof D6_SHADOW_SCHEMA_VERSION;
  epoch: number;
  /** Length + head commitment: tail truncation or extension
   * of `entries` breaks verification against these. */
  length: number;
  headHash: string;
  chainBaseHash: string;
  evictions: number;
  checkpointSeq: number;
  commitmentHash: string;
  entries: D6AuditEntry[];
  label: "tamper-evident-not-security";
}

interface Unresolved {
  key: string;
  listenerId: string;
  segmentId: string;
  eventId: string | null;
  eventIds: string[];
  firstSeenMs: number;
  lastSeenMs: number;
  lastActionableKind: D6DecisionKind | null;
  lastActionableAtMs: number | null;
  lastActionableSeq: number | null;
  revisionId: number | null;
  expiresAtMs: number;
}
type TombstoneCategory =
  | "terminated" | "stale-revision" | "explicit";
interface Tombstone {
  key: string;
  listenerId: string;
  segmentId: string;
  atMs: number;
  reason: string;
  category: TombstoneCategory;
  permanent: boolean;
  revisionId: number | null;
}
interface Cooldown {
  key: string;
  listenerId: string;
  segmentId: string;
  eventId: string | null;
  lastActionableAtMs: number;
  lastActionableSeq: number;
  kind: D6DecisionKind;
  cooldownUntilMs: number;
}
interface RevisionMark { rev: number; atMs: number }

const REVISION_STATES: readonly string[] = [
  "current", "stale", "superseded", "conflict", "unknown"];
const LIFECYCLE_STATES: readonly string[] = [
  "active", "dropped", "backgrounded", "reconnecting",
  "reconnected", "ended", "terminated", "unknown"];
const DISRUPTIONS: readonly string[] = [
  "none", "drop", "background", "reconnect", "unknown"];
const MAX_RANGES = 64;
const MAX_DURATION_MS = 86400000;
const MAX_CLOCK_LIMIT_MS = 1000;

const fin = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const cappedNonNeg = (v: unknown, cap: number):
  number | undefined =>
  fin(v) ? Math.min(cap, Math.max(0, v)) : undefined;
const timestamp = (v: unknown): number | undefined =>
  fin(v) ? Math.max(-4e12, Math.min(4e12, v)) : undefined;

/** Getter-safe property read: a throwing getter / proxy trap
 * is missing evidence, never an exception. */
const safeGet = (obj: unknown, key: string): unknown => {
  try {
    if (!obj || typeof obj !== "object") return undefined;
    return (obj as Record<string, unknown>)[key];
  } catch { return undefined; }
};

const D6_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Pseudonymous id format: bounded token shape, never
 * phone-shaped (all-digit/digit-group ids and long embedded
 * digit runs rejected), never truncated — an over-long id is
 * rejected outright so two distinct ids cannot collide by
 * truncation. */
export function isD6PseudonymousId(id: unknown): boolean {
  if (typeof id !== "string" || !D6_ID_RE.test(id)) return false;
  const digits = id.replace(/\D/g, "");
  if (/^[0-9_-]+$/.test(id) && digits.length >= 7) return false;
  if (/\d{10,}/.test(id)) return false;
  return true;
}
const idStr = (v: unknown): string | undefined =>
  isD6PseudonymousId(v) ? v as string : undefined;

/** Collision-proof composite keys (JSON tuples, never a
 * separator join that crafted ids could collide across). */
const segmentKey = (listenerId: string, segmentId: string) =>
  JSON.stringify([listenerId, segmentId]);
const eventKey = (listenerId: string, eventId: string) =>
  JSON.stringify([listenerId, eventId]);

/** Read ONLY whitelisted fields, each by explicit name, so a
 * poisoned getter on any other property is never invoked
 * and a throwing whitelisted getter never propagates.
 * Range objects likewise expose only id/startMs/endMs. */
export function whitelistD6ShadowInput(
  raw: unknown,
): D6ShadowInput {
  const src = (raw && typeof raw === "object") ? raw : {};
  const get = (k: string) => safeGet(src, k);
  const ranges = (v: unknown): D6Range[] | undefined => {
    let isArr = false;
    try { isArr = Array.isArray(v); } catch { return undefined; }
    if (!isArr) return undefined;
    const lenRaw = safeGet(v, "length");
    const len = fin(lenRaw)
      ? Math.min(MAX_RANGES, Math.max(0, Math.floor(lenRaw)))
      : 0;
    const out: D6Range[] = [];
    for (let i = 0; i < len; i++) {
      const r = safeGet(v, String(i));
      if (!r || typeof r !== "object") continue;
      const startMs = timestamp(safeGet(r, "startMs"));
      const endMs = timestamp(safeGet(r, "endMs"));
      if (startMs === undefined || endMs === undefined) continue;
      const id = idStr(safeGet(r, "id"));
      out.push({
        ...(id ? { id } : {}),
        startMs, endMs: Math.max(startMs, endMs),
      });
    }
    return out;
  };
  const rev = get("revisionState");
  const life = get("lifecycleState");
  const dis = get("disruption");
  const decisionRaw = timestamp(get("decisionTimeMs"));
  const out: D6ShadowInput = {
    listenerId: idStr(get("listenerId")) ?? "",
    segmentId: idStr(get("segmentId")) ?? "",
    decisionTimeMs: decisionRaw !== undefined &&
      decisionRaw >= 0 ? decisionRaw : 0,
  };
  const put = <K extends keyof D6ShadowInput>(
    k: K, v: D6ShadowInput[K] | undefined,
  ) => { if (v !== undefined) out[k] = v; };
  put("attemptId", idStr(get("attemptId")));
  put("eventId", idStr(get("eventId")));
  put("eventTimeMs", timestamp(get("eventTimeMs")));
  put("overlapMs", cappedNonNeg(get("overlapMs"),
    MAX_DURATION_MS));
  put("overlapStartMs", timestamp(get("overlapStartMs")));
  put("overlapEndMs", timestamp(get("overlapEndMs")));
  put("renderedMs", cappedNonNeg(get("renderedMs"),
    MAX_DURATION_MS));
  put("missingMs", cappedNonNeg(get("missingMs"),
    MAX_DURATION_MS));
  put("unknownMs", cappedNonNeg(get("unknownMs"),
    MAX_DURATION_MS));
  put("cancelledMs", cappedNonNeg(get("cancelledMs"),
    MAX_DURATION_MS));
  put("scheduledMs", cappedNonNeg(get("scheduledMs"),
    MAX_DURATION_MS));
  put("renderedRanges", ranges(get("renderedRanges")));
  put("missingRanges", ranges(get("missingRanges")));
  put("unknownRanges", ranges(get("unknownRanges")));
  put("cancelledRanges", ranges(get("cancelledRanges")));
  const replayAvail = get("replayEvidenceAvailable");
  if (typeof replayAvail === "boolean") {
    out.replayEvidenceAvailable = replayAvail;
  }
  put("replayableMs", cappedNonNeg(get("replayableMs"),
    MAX_DURATION_MS));
  put("queueDepth", cappedNonNeg(get("queueDepth"), 100000));
  put("queueAgeMs", cappedNonNeg(get("queueAgeMs"),
    MAX_DURATION_MS));
  if (typeof rev === "string" && REVISION_STATES.includes(rev)) {
    out.revisionState = rev as D6RevisionState;
  }
  const revisionId = get("revisionId");
  if (fin(revisionId) && revisionId >= 0) {
    out.revisionId = Math.min(1e9, Math.floor(revisionId));
  }
  if (typeof life === "string" &&
      LIFECYCLE_STATES.includes(life)) {
    out.lifecycleState = life as D6LifecycleState;
  }
  if (typeof dis === "string" && DISRUPTIONS.includes(dis)) {
    out.disruption = dis as D6Disruption;
  }
  const terminated = get("terminated");
  if (typeof terminated === "boolean") out.terminated = terminated;
  const echo = get("echoSuspected");
  if (typeof echo === "boolean") out.echoSuspected = echo;
  put("clockUncertaintyMs",
    cappedNonNeg(get("clockUncertaintyMs"), MAX_DURATION_MS));
  // A caller-supplied clock limit can never widen the gate
  // beyond a hard cap (and the engine further caps it at the
  // configured limit).
  put("clockLimitMs",
    cappedNonNeg(get("clockLimitMs"), MAX_CLOCK_LIMIT_MS));
  return out;
}

/** Union measure: overlapping/duplicate ranges are counted
 * once, never summed. */
const unionMeasure = (rs?: D6Range[]): number | undefined => {
  if (rs === undefined) return undefined;
  if (rs.length === 0) return 0;
  const sorted = [...rs].sort((a, b) =>
    a.startMs - b.startMs || a.endMs - b.endMs);
  let total = 0;
  let curStart = sorted[0].startMs;
  let curEnd = sorted[0].endMs;
  for (let i = 1; i < sorted.length; i++) {
    const r = sorted[i];
    if (r.startMs > curEnd) {
      total += curEnd - curStart;
      curStart = r.startMs; curEnd = r.endMs;
    } else if (r.endMs > curEnd) curEnd = r.endMs;
  }
  return total + (curEnd - curStart);
};
/** Scalar/range consistency: the larger observable measure
 * wins — a small/zero scalar can never mask range evidence,
 * and ranges can never mask a larger scalar. */
const measure = (scalar: number | undefined,
  rs?: D6Range[]): number =>
  Math.max(scalar ?? 0, unionMeasure(rs) ?? 0);

/** Deterministic FNV-1a hash (audit chain; tamper-evident,
 * not security). */
export function d6Hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
const canonical = (v: unknown): string => {
  if (v === null || typeof v !== "object") {
    return JSON.stringify(v) ?? "null";
  }
  if (Array.isArray(v)) {
    return `[${v.map(canonical).join(",")}]`;
  }
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
};
const genesisHash = (epoch: number) =>
  d6Hash(`jtce-d6-shadow:epoch:${epoch}`);
const entryHash = (e: Omit<D6AuditEntry, "hash">) => d6Hash(
  canonical({
    seq: e.seq, epoch: e.epoch, type: e.type,
    prevHash: e.prevHash, input: e.input, kind: e.kind,
    decisionTimeMs: e.decisionTimeMs, decision: e.decision,
    lifecycle: e.lifecycle,
  }));
const commitmentHash = (epoch: number, length: number,
  headHash: string, chainBaseHash: string, evictions: number,
  checkpointSeq: number) => d6Hash(canonical({
    epoch, length, headHash, chainBaseHash, evictions,
    checkpointSeq,
  }));

/** Stateless NO_ACTION for unauthorized/consent-denied
 * callers: constructed without reading any caller input and
 * without touching engine state. */
export function d6NoActionDecision(
  reason: string, decisionTimeMs = 0,
): D6ShadowEngineDecision {
  const safeReason = typeof reason === "string" &&
    /^[a-z0-9-]{1,64}$/.test(reason) ? reason : "no-action";
  return {
    schemaVersion: D6_SHADOW_SCHEMA_VERSION,
    epoch: 0, seq: 0, decisionId: "d6-unauthorized",
    kind: "NO_ACTION", listenerId: "", segmentId: "",
    attemptId: null, eventId: null,
    decisionTimeMs: fin(decisionTimeMs) && decisionTimeMs >= 0
      ? decisionTimeMs : 0,
    evidenceRefs: [], reasons: [safeReason],
    observableConfidence: 0.05, semanticConfidence: null,
    semanticEligibility: "unavailable",
    basis: "observable-evidence-only",
    executedPrompts: 0, unsupportedSpecificPrompts: 0,
    providerCalls: 0, prompt: null, promptTemplateId: null,
    suppressionReason: safeReason, priorDecisionSeq: null,
    invalidated: false, unresolved: false,
    dedupeKey: segmentKey("", ""),
    auditHash: "00000000", prevAuditHash: "00000000",
    label: "shadow-only-not-executed",
  };
}

const ACTIONABLE: ReadonlySet<D6DecisionKind> = new Set([
  "OFFER_REPLAY", "REQUEST_REPETITION",
  "REQUEST_CONFIRMATION",
]);

export class D6ClarificationShadow {
  readonly config: D6ShadowConfig;
  private seq = 0;
  private epoch = 1;
  private unresolved = new Map<string, Unresolved>();
  private tombstones = new Map<string, Tombstone>();
  private maxRevision = new Map<string, RevisionMark>();
  private segmentCooldown = new Map<string, Cooldown>();
  private eventCooldown = new Map<string, Cooldown>();
  private listenerLastDecision = new Map<string, number>();
  private audit: D6AuditEntry[] = [];
  private lastHash = genesisHash(1);
  private chainBaseHash = genesisHash(1);
  private auditEvictions = 0;
  private counts: Record<string, number> = {};
  private checkpoint: D6ClarificationShadow | null = null;
  private checkpointSeq = 0;
  /** Set when a tombstone could not be stored because the
   * bounded map is full of live entries: actionable
   * candidates fail closed (explicit saturation suppression)
   * rather than resurrecting the unrecorded segment.
   * Infinity = a permanent tombstone was lost. */
  private tombstoneSaturatedUntil: number | null = null;
  decisions = 0;
  suppressedDuplicates = 0;
  invalidations = 0;

  private auditEnabled = true;
  constructor(
    config: Partial<D6ShadowConfig> = {},
    internal: { auditEnabled?: boolean; epoch?: number } = {},
  ) {
    this.auditEnabled = safeGet(internal, "auditEnabled") !== false;
    const epochRaw = safeGet(internal, "epoch");
    if (fin(epochRaw) && epochRaw >= 1) {
      this.epoch = Math.floor(epochRaw);
      this.lastHash = genesisHash(this.epoch);
      this.chainBaseHash = genesisHash(this.epoch);
    }
    const caps: Record<keyof D6ShadowConfig, number> = {
      briefOverlapMs: MAX_DURATION_MS,
      significantOverlapMs: MAX_DURATION_MS,
      missingMinMs: MAX_DURATION_MS,
      unknownMinMs: MAX_DURATION_MS,
      cooldownMs: 3600000,
      unresolvedTtlMs: MAX_DURATION_MS,
      clockLimitMs: MAX_CLOCK_LIMIT_MS,
      queueDepthHigh: 100000,
      queueAgeHighMs: MAX_DURATION_MS,
      maxEvidenceAgeMs: MAX_DURATION_MS,
      auditCapacity: 100000,
      maxTrackedKeys: 262144,
      maxUnresolvedKeys: 65536,
    };
    const c = { ...D6_SHADOW_DEFAULTS };
    for (const k of Object.keys(c) as (keyof D6ShadowConfig)[]) {
      const v = safeGet(config, k);
      if (fin(v) && v >= 0) c[k] = Math.min(caps[k], v);
    }
    c.auditCapacity = Math.max(1, Math.floor(c.auditCapacity));
    c.maxTrackedKeys = Math.max(1, Math.floor(c.maxTrackedKeys));
    c.maxUnresolvedKeys = Math.max(1,
      Math.floor(c.maxUnresolvedKeys));
    this.config = c;
  }

  /** Can `key` be inserted into a bounded map without
   * evicting a live entry? Expired oldest entries may be
   * evicted; live ones never are (fail-closed saturation). */
  private canInsert<V>(
    map: Map<string, V>, key: string, cap: number,
    nowMs: number, expired: (v: V, nowMs: number) => boolean,
  ): boolean {
    if (map.has(key) || map.size < cap) return true;
    const oldest = map.values().next().value as V | undefined;
    return oldest !== undefined && expired(oldest, nowMs);
  }
  private insertBounded<V>(
    map: Map<string, V>, key: string, value: V, cap: number,
    nowMs: number, expired: (v: V, nowMs: number) => boolean,
  ): boolean {
    if (!map.has(key)) {
      while (map.size >= cap) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = map.get(oldestKey) as V;
        if (!expired(oldest, nowMs)) return false;
        map.delete(oldestKey);
      }
    }
    map.delete(key);
    map.set(key, value);
    return true;
  }
  private expireUnresolved(nowMs: number): void {
    for (const [k, u] of this.unresolved) {
      if (nowMs > u.expiresAtMs) this.unresolved.delete(k);
    }
  }
  private cooldownExpired = (c: Cooldown, nowMs: number) =>
    c.cooldownUntilMs <= nowMs;
  private revisionExpired = (r: RevisionMark, nowMs: number) =>
    r.atMs + this.config.unresolvedTtlMs <= nowMs;
  private tombstoneExpired = (t: Tombstone, nowMs: number) =>
    !t.permanent &&
    t.atMs + this.config.unresolvedTtlMs <= nowMs;
  private listenerExpired = (atMs: number, nowMs: number) =>
    atMs + this.config.unresolvedTtlMs <= nowMs;

  /** Merge a tombstone: revision is the max ever seen,
   * terminated is permanent and outranks other reasons. */
  private applyTombstone(
    listenerId: string, segmentId: string,
    category: TombstoneCategory, reason: string,
    atMs: number, revisionId: number | null,
  ): void {
    const key = segmentKey(listenerId, segmentId);
    const existing = this.tombstones.get(key);
    const knownRev = this.maxRevision.get(key)?.rev ?? null;
    const rev = Math.max(
      existing?.revisionId ?? -1, knownRev ?? -1,
      revisionId ?? -1);
    const permanent = category === "terminated" ||
      existing?.permanent === true;
    const merged: Tombstone = {
      key, listenerId, segmentId,
      atMs: Math.max(atMs, existing?.atMs ?? atMs),
      reason: permanent ? "terminated"
        : category === "stale-revision" ? "stale-revision"
        : existing && existing.category !== "explicit"
          ? existing.reason : reason,
      category: permanent ? "terminated"
        : category === "stale-revision" ||
            existing?.category === "stale-revision"
          ? "stale-revision" : "explicit",
      permanent,
      revisionId: rev >= 0 ? rev : null,
    };
    const stored = this.insertBounded(
      this.tombstones, key, merged,
      this.config.maxTrackedKeys, atMs,
      this.tombstoneExpired);
    if (!stored) {
      // Fail closed: the unrecorded segment must not
      // resurrect. Permanent loss saturates permanently.
      this.tombstoneSaturatedUntil = permanent
        ? Infinity
        : Math.max(this.tombstoneSaturatedUntil ?? 0,
            atMs + this.config.unresolvedTtlMs);
    }
  }

  /** Observable resolution (e.g. replay rendered, listener
   * rejoined and caught up): clears unresolved tracking AND
   * the cooldown history for this segment (explicit
   * resolution is the one path that ends a cooldown early).
   * Audited as a lifecycle entry so replay stays exact.
   * Never throws on malformed arguments. */
  resolve(listenerId: string, segmentId: string): boolean {
    if (!isD6PseudonymousId(listenerId) ||
        !isD6PseudonymousId(segmentId)) return false;
    const atMs = this.listenerLastDecision.get(listenerId) ?? 0;
    const cleared = this.applyResolve(listenerId, segmentId);
    this.recordLifecycle({
      action: "resolve", listenerId, segmentId,
      reason: "resolved", atMs,
    });
    return cleared;
  }
  private applyResolve(
    listenerId: string, segmentId: string,
  ): boolean {
    const key = segmentKey(listenerId, segmentId);
    let cleared = this.unresolved.delete(key);
    if (this.segmentCooldown.delete(key)) cleared = true;
    for (const [k, c] of [...this.eventCooldown]) {
      if (c.listenerId === listenerId &&
          c.segmentId === segmentId) {
        this.eventCooldown.delete(k);
        cleared = true;
      }
    }
    return cleared;
  }
  /** Lifecycle/revision invalidation for one listener, or one
   * segment of that listener. Later decisions for an
   * invalidated segment are NO_ACTION (never stale prompts);
   * a terminated segment never revives, a stale/explicit
   * tombstone revives only on a revision above the max seen.
   * Audited as a lifecycle entry. Never throws. */
  invalidate(
    listenerId: string, segmentId: string | null,
    reason: string, atMs: number,
  ): number {
    if (!isD6PseudonymousId(listenerId)) return 0;
    if (segmentId !== null && !isD6PseudonymousId(segmentId)) {
      return 0;
    }
    const safeReason = typeof reason === "string" &&
      /^[a-z0-9-]{1,64}$/i.test(reason)
      ? reason.toLowerCase() : "explicit-invalidate";
    const safeAt = fin(atMs) && atMs >= 0 ? atMs
      : this.listenerLastDecision.get(listenerId) ?? 0;
    const n = this.applyInvalidate(
      listenerId, segmentId, safeReason, safeAt);
    this.recordLifecycle({
      action: "invalidate", listenerId, segmentId,
      reason: safeReason, atMs: safeAt,
    });
    return n;
  }
  private applyInvalidate(
    listenerId: string, segmentId: string | null,
    reason: string, atMs: number,
  ): number {
    const category: TombstoneCategory =
      /terminat|ended|session-end/.test(reason)
        ? "terminated"
        : /stale|superseded|revision/.test(reason)
          ? "stale-revision" : "explicit";
    let n = 0;
    for (const [k, u] of [...this.unresolved]) {
      if (u.listenerId !== listenerId) continue;
      if (segmentId !== null && u.segmentId !== segmentId) {
        continue;
      }
      this.unresolved.delete(k);
      this.applyTombstone(listenerId, u.segmentId, category,
        reason, atMs, u.revisionId);
      n++;
    }
    if (segmentId !== null) {
      this.applyTombstone(listenerId, segmentId, category,
        reason, atMs, null);
    }
    this.invalidations += n;
    return n;
  }
  /** Withdraw: delete all state and start a new audit epoch
   * (new genesis hash), so pre-clear decisions can never be
   * replayed or confused with post-clear ones. */
  clear(): void {
    this.unresolved.clear();
    this.tombstones.clear();
    this.maxRevision.clear();
    this.segmentCooldown.clear();
    this.eventCooldown.clear();
    this.listenerLastDecision.clear();
    this.audit = [];
    this.counts = {};
    this.seq = 0;
    this.epoch++;
    this.decisions = 0;
    this.suppressedDuplicates = 0;
    this.invalidations = 0;
    this.lastHash = genesisHash(this.epoch);
    this.chainBaseHash = genesisHash(this.epoch);
    this.auditEvictions = 0;
    this.checkpoint = null;
    this.checkpointSeq = 0;
    this.tombstoneSaturatedUntil = null;
  }

  private recordLifecycle(lifecycle: D6AuditLifecycle): void {
    this.seq++;
    const prevHash = this.lastHash;
    const entry: Omit<D6AuditEntry, "hash"> = {
      seq: this.seq, epoch: this.epoch, type: "lifecycle",
      prevHash,
      input: {
        listenerId: "", segmentId: "",
        decisionTimeMs: lifecycle.atMs,
      },
      kind: "NO_ACTION", decisionTimeMs: lifecycle.atMs,
      decision: null, lifecycle,
    };
    const hash = entryHash(entry);
    this.lastHash = hash;
    if (this.auditEnabled) {
      this.audit.push({ ...entry, hash });
      this.evictAudit();
    }
  }
  private evictAudit(): void {
    while (this.audit.length > this.config.auditCapacity) {
      const evicted = this.audit.shift() as D6AuditEntry;
      this.auditEvictions++;
      this.chainBaseHash = evicted.hash;
      // Fold evicted history into a checkpoint engine so a
      // replay of the retained suffix (from the checkpoint)
      // still reproduces decisions exactly, lifecycle
      // entries included.
      if (!this.checkpoint) {
        this.checkpoint = new D6ClarificationShadow(
          this.config,
          { auditEnabled: false, epoch: this.epoch });
      }
      this.checkpoint.applyAuditEntry(evicted);
      this.checkpointSeq = evicted.seq;
    }
  }
  /** Apply one audit entry to this engine (checkpoint fold /
   * replay). Returns the reproduced hash. */
  private applyAuditEntry(entry: D6AuditEntry): string {
    if (entry.type === "lifecycle" && entry.lifecycle) {
      const l = entry.lifecycle;
      if (l.action === "resolve" && l.segmentId !== null) {
        this.applyResolve(l.listenerId, l.segmentId);
      } else if (l.action === "invalidate") {
        this.applyInvalidate(l.listenerId, l.segmentId,
          l.reason, l.atMs);
      }
      const before = this.seq;
      this.recordLifecycle(l);
      void before;
      return this.lastHash;
    }
    return this.evaluate(entry.input).auditHash;
  }

  evaluate(rawInput: unknown): D6ShadowEngineDecision {
    const input = whitelistD6ShadowInput(rawInput);
    const cfg = this.config;
    const now = input.decisionTimeMs;
    const key = segmentKey(input.listenerId, input.segmentId);
    const reasons: string[] = [];
    const refs: D6EvidenceRef[] = [];
    const ref = (kind: string, r: string, atMs: number) => {
      if (atMs <= now) refs.push({ kind, ref: r, atMs });
    };

    const overlapWindowMs = input.overlapStartMs !== undefined &&
        input.overlapEndMs !== undefined
      ? Math.max(0, input.overlapEndMs - input.overlapStartMs)
      : 0;
    const overlapMs = Math.max(input.overlapMs ?? 0,
      overlapWindowMs);
    const missingMs = measure(input.missingMs,
      input.missingRanges);
    const unknownMs = measure(input.unknownMs,
      input.unknownRanges);
    const renderedMeasure = measure(input.renderedMs,
      input.renderedRanges);
    const renderedMs = input.renderedMs !== undefined ||
        input.renderedRanges !== undefined
      ? renderedMeasure : undefined;
    const cancelledMs = measure(input.cancelledMs,
      input.cancelledRanges);
    // Caller clock limit is capped at the configured limit.
    const clockLimit = Math.min(
      input.clockLimitMs ?? cfg.clockLimitMs, cfg.clockLimitMs);
    const clockUncertain = input.clockUncertaintyMs !== undefined &&
      input.clockUncertaintyMs > clockLimit;
    const disruption = input.disruption ??
      (input.lifecycleState === "dropped" ? "drop"
        : input.lifecycleState === "backgrounded" ? "background"
        : input.lifecycleState === "reconnecting" ||
            input.lifecycleState === "reconnected" ? "reconnect"
        : "none");
    const disrupted = disruption !== "none" &&
      disruption !== "unknown";
    const currentlyDisrupted =
      input.lifecycleState === "dropped" ||
      input.lifecycleState === "backgrounded" ||
      input.lifecycleState === "reconnecting";

    // Evidence timestamps: event time, overlap end, and every
    // range end (missing, unknown, rendered, cancelled).
    const rangeEnds: number[] = [];
    for (const rs of [input.missingRanges, input.unknownRanges,
      input.renderedRanges, input.cancelledRanges]) {
      for (const r of rs ?? []) rangeEnds.push(r.endMs);
    }
    const futureEvidence =
      (input.eventTimeMs !== undefined && input.eventTimeMs > now) ||
      (input.overlapEndMs !== undefined &&
        input.overlapEndMs > now) ||
      (input.overlapStartMs !== undefined &&
        input.overlapStartMs > now) ||
      [...(input.missingRanges ?? []),
        ...(input.unknownRanges ?? []),
        ...(input.renderedRanges ?? []),
        ...(input.cancelledRanges ?? [])]
        .some((r) => r.endMs > now || r.startMs > now);
    const evidenceEnds = [
      ...(input.eventTimeMs !== undefined
        ? [input.eventTimeMs] : []),
      ...(input.overlapEndMs !== undefined
        ? [input.overlapEndMs] : []),
      ...rangeEnds,
    ];
    const hasEvidenceTimestamp = evidenceEnds.length > 0;
    // Age is driven by the OLDEST relevant evidence end: an
    // ancient range cannot hide behind a fresh scalar/event.
    const evidenceAgeMs = hasEvidenceTimestamp
      ? now - Math.min(...evidenceEnds) : null;

    const hasGap = missingMs >= cfg.missingMinMs;
    const hasUnknown = unknownMs >= cfg.unknownMinMs;
    // Actionable evidence must be timestamped for the gap /
    // unknown / overlap it rests on.
    const gapTimestamped = !hasGap ||
      input.eventTimeMs !== undefined ||
      (input.missingRanges?.length ?? 0) > 0;
    const unknownTimestamped = !hasUnknown ||
      input.eventTimeMs !== undefined ||
      (input.unknownRanges?.length ?? 0) > 0;
    const overlapTimestamped = overlapMs <= cfg.briefOverlapMs ||
      input.eventTimeMs !== undefined ||
      input.overlapEndMs !== undefined;
    const timestampMissing = !gapTimestamped ||
      !unknownTimestamped || !overlapTimestamped;
    const ancientEvidence = evidenceAgeMs !== null &&
      evidenceAgeMs > cfg.maxEvidenceAgeMs &&
      (overlapMs > 0 || hasGap || hasUnknown);

    // Evidence refs (past/present only, actual timestamps
    // only for gap/overlap evidence; future is rejected).
    if (overlapMs > 0 &&
        (input.overlapEndMs !== undefined ||
          input.eventTimeMs !== undefined)) {
      ref("overlap", input.segmentId,
        input.overlapEndMs ?? input.eventTimeMs as number);
    }
    for (const r of input.missingRanges ?? []) {
      ref("missing-range", r.id ?? input.segmentId, r.endMs);
    }
    if (missingMs > 0 && !(input.missingRanges?.length) &&
        input.eventTimeMs !== undefined) {
      ref("missing", input.segmentId, input.eventTimeMs);
    }
    for (const r of input.unknownRanges ?? []) {
      ref("unknown-range", r.id ?? input.segmentId, r.endMs);
    }
    if (unknownMs > 0 && !(input.unknownRanges?.length) &&
        input.eventTimeMs !== undefined) {
      ref("unknown", input.segmentId, input.eventTimeMs);
    }
    for (const r of input.renderedRanges ?? []) {
      ref("rendered-range", r.id ?? input.segmentId, r.endMs);
    }
    if (cancelledMs > 0 && input.eventTimeMs !== undefined) {
      ref("cancelled", input.segmentId, input.eventTimeMs);
    }
    if (input.queueDepth !== undefined ||
        input.queueAgeMs !== undefined) {
      ref("queue", input.listenerId, now);
    }
    if (input.revisionState !== undefined ||
        input.revisionId !== undefined) {
      ref("revision",
        `${input.segmentId}@${input.revisionId ?? "?"}`, now);
    }
    if (disrupted) ref("disruption", disruption, now);
    if (input.echoSuspected) {
      ref("echo-suspected", input.segmentId, now);
    }
    if (input.clockUncertaintyMs !== undefined) {
      ref("clock", input.listenerId, now);
    }

    const validIdentity = input.listenerId !== "" &&
      input.segmentId !== "";
    const lastListenerDecision = validIdentity
      ? this.listenerLastDecision.get(input.listenerId)
      : undefined;
    const nonMonotonic = lastListenerDecision !== undefined &&
      now < lastListenerDecision;

    // Cooldown candidates: BOTH the segment history and the
    // event history are checked; neither masks the other.
    const segmentPrior = this.segmentCooldown.get(key);
    const eventPrior = input.eventId
      ? this.eventCooldown.get(
          eventKey(input.listenerId, input.eventId))
      : undefined;
    const priors = [segmentPrior, eventPrior]
      .filter((c): c is Cooldown => c !== undefined);
    const cooldownPrior = priors
      .filter((c) => now < c.cooldownUntilMs)
      .sort((a, b) =>
        b.lastActionableAtMs - a.lastActionableAtMs)[0];

    let kind: D6DecisionKind;
    let suppressionReason: string | null = null;
    let invalidated = false;
    let priorDecisionSeq: number | null = null;
    // Evidence-state mutations are applied only after the
    // future / non-monotonic gates, via these deferred ops.
    let deferred: (() => void) | null = null;
    let gated = false;

    const knownRev = this.maxRevision.get(key)?.rev;
    const revisionRegressed = input.revisionId !== undefined &&
      knownRev !== undefined && input.revisionId < knownRev;
    const tomb = this.tombstones.get(key);
    const tombstoned = tomb !== undefined &&
      (tomb.permanent ||
        !(input.revisionId !== undefined &&
          tomb.revisionId !== null &&
          input.revisionId > tomb.revisionId));

    // Replay must cover the whole missing measure; a bare
    // availability flag or a partial replayable amount is
    // not enough.
    const replayable = input.replayableMs !== undefined &&
      input.replayableMs >= missingMs &&
      input.replayableMs >= cfg.missingMinMs;
    const queueBacklogged =
      (input.queueDepth ?? 0) >= cfg.queueDepthHigh ||
      (input.queueAgeMs ?? 0) >= cfg.queueAgeHighMs;

    if (!validIdentity) {
      kind = "NO_ACTION";
      reasons.push("invalid-identity");
      suppressionReason = "invalid-identity";
      gated = true;
    } else if (futureEvidence) {
      // Future information is never used and mutates NO
      // evidence state: no max-revision raise, no tombstone,
      // no unresolved/cooldown change, no expiry.
      kind = "OBSERVE_UNCERTAINTY";
      reasons.push("future-evidence-rejected");
      gated = true;
    } else if (nonMonotonic) {
      // Backdated decision time cannot resurrect a duplicate
      // or rewrite state.
      gated = true;
      if (cooldownPrior || priors.length > 0) {
        kind = "SUPPRESS_DUPLICATE";
        suppressionReason = "non-monotonic-decision-time";
        reasons.push("non-monotonic-decision-time",
          "duplicate-unresolved-within-cooldown");
        const prior = cooldownPrior ?? priors.sort((a, b) =>
          b.lastActionableAtMs - a.lastActionableAtMs)[0];
        priorDecisionSeq = prior.lastActionableSeq;
        this.suppressedDuplicates++;
      } else {
        kind = "OBSERVE_UNCERTAINTY";
        reasons.push("non-monotonic-decision-time");
      }
    } else if (input.terminated === true ||
        input.lifecycleState === "terminated" ||
        input.lifecycleState === "ended") {
      kind = "NO_ACTION";
      invalidated = true;
      suppressionReason = "invalidated-terminated";
      reasons.push("session-terminated");
      deferred = () => {
        this.unresolved.delete(key);
        this.applyTombstone(input.listenerId, input.segmentId,
          "terminated", "terminated", now,
          input.revisionId ?? null);
      };
    } else if (input.revisionState === "stale" ||
        input.revisionState === "superseded" ||
        revisionRegressed) {
      kind = "NO_ACTION";
      invalidated = true;
      suppressionReason = "invalidated-stale-revision";
      reasons.push(revisionRegressed
        ? "revision-regressed" : "revision-stale-or-superseded");
      deferred = () => {
        this.unresolved.delete(key);
        this.applyTombstone(input.listenerId, input.segmentId,
          "stale-revision", "stale-revision", now,
          input.revisionId ?? null);
      };
    } else if (tombstoned) {
      kind = "NO_ACTION";
      invalidated = true;
      suppressionReason = "invalidated-tombstoned-segment";
      reasons.push(`previously-invalidated:${tomb?.reason}`);
    } else if (ancientEvidence) {
      // Ancient evidence is not actionable. Unresolved and
      // cooldown history are preserved (stale observations
      // never erase a cooldown).
      kind = "NO_ACTION";
      invalidated = true;
      suppressionReason = "invalidated-stale-evidence";
      reasons.push("evidence-too-old");
    } else if (timestampMissing &&
        (hasGap || hasUnknown ||
          overlapMs > cfg.briefOverlapMs)) {
      kind = "OBSERVE_UNCERTAINTY";
      reasons.push("evidence-timestamp-missing");
    } else if (overlapMs <= 0 && !hasGap && !hasUnknown) {
      kind = "NO_ACTION";
      reasons.push("no-overlap-observed");
      if (cancelledMs > 0) reasons.push("cancelled-without-gap");
    } else if (input.echoSuspected === true) {
      kind = "OBSERVE_UNCERTAINTY";
      reasons.push("echo-or-false-speech-suspected");
    } else if (clockUncertain) {
      kind = "OBSERVE_UNCERTAINTY";
      reasons.push("clock-uncertainty-over-limit");
    } else if (currentlyDisrupted && (hasGap || hasUnknown)) {
      kind = "OBSERVE_UNCERTAINTY";
      reasons.push("listener-currently-disrupted");
    } else if (hasGap) {
      if (overlapMs <= 0 && !disrupted && cancelledMs <= 0) {
        kind = "OBSERVE_UNCERTAINTY";
        reasons.push("missing-without-overlap-or-disruption");
      } else if (queueBacklogged) {
        // Queue backlog blocks every actionable kind,
        // confirmation included.
        kind = "OBSERVE_UNCERTAINTY";
        reasons.push("queue-backlogged", "unresolved-missing");
      } else if (input.revisionState === "conflict" &&
          overlapMs >= cfg.significantOverlapMs) {
        kind = "REQUEST_CONFIRMATION";
        reasons.push("significant-overlap", "unresolved-missing",
          "revision-conflict-observable");
      } else if (replayable) {
        kind = "OFFER_REPLAY";
        reasons.push("unresolved-missing",
          "replayable-evidence-available");
        if (overlapMs > 0) reasons.push("overlap-observed");
        if (disrupted) reasons.push("disruption-observed");
      } else {
        kind = "REQUEST_REPETITION";
        reasons.push("unresolved-missing",
          "no-replayable-evidence");
        if (overlapMs > 0) reasons.push("overlap-observed");
        if (disrupted) reasons.push("disruption-observed");
      }
    } else if (hasUnknown) {
      kind = "OBSERVE_UNCERTAINTY";
      reasons.push("rendered-state-unknown");
      if (overlapMs > 0) reasons.push("overlap-observed");
    } else if (overlapMs <= cfg.briefOverlapMs) {
      kind = disrupted || queueBacklogged
        ? "OBSERVE_UNCERTAINTY" : "NO_ACTION";
      reasons.push("brief-overlap-no-gap");
      if (disrupted) reasons.push("disruption-observed");
      if (queueBacklogged) reasons.push("queue-backlogged");
    } else if (renderedMs !== undefined && renderedMs > 0 &&
        missingMs < cfg.missingMinMs &&
        unknownMs < cfg.unknownMinMs) {
      kind = "NO_ACTION";
      reasons.push("rendered-complete-no-gap");
    } else {
      kind = "OBSERVE_UNCERTAINTY";
      reasons.push("overlap-without-rendered-evidence");
    }
    if (cancelledMs > 0 && kind !== "NO_ACTION" && !gated) {
      reasons.push("cancellation-observed");
    }

    // Dedupe / saturation for actionable candidates.
    let saturationReason: string | null = null;
    if (ACTIONABLE.has(kind)) {
      if (cooldownPrior) {
        priorDecisionSeq = cooldownPrior.lastActionableSeq;
        kind = "SUPPRESS_DUPLICATE";
        suppressionReason =
          "duplicate-unresolved-within-cooldown";
        reasons.push("duplicate-unresolved-within-cooldown");
        this.suppressedDuplicates++;
      } else if (this.tombstoneSaturatedUntil !== null &&
          now < this.tombstoneSaturatedUntil) {
        saturationReason = "tombstone-saturated-fail-closed";
      } else if (!this.canInsert(this.segmentCooldown, key,
          cfg.maxTrackedKeys, now, this.cooldownExpired) ||
          (input.eventId !== undefined &&
            !this.canInsert(this.eventCooldown,
              eventKey(input.listenerId, input.eventId),
              cfg.maxTrackedKeys, now, this.cooldownExpired))) {
        saturationReason = "dedupe-saturated-fail-closed";
      } else if (input.revisionId !== undefined &&
          !this.canInsert(this.maxRevision, key,
            cfg.maxTrackedKeys, now, this.revisionExpired)) {
        saturationReason = "revision-memory-saturated-fail-closed";
      } else if (!this.canInsert(this.listenerLastDecision,
          input.listenerId, cfg.maxTrackedKeys, now,
          this.listenerExpired)) {
        saturationReason = "tracking-saturated-fail-closed";
      } else if (!this.unresolved.has(key) &&
          !this.canInsert(this.unresolved, key,
            cfg.maxUnresolvedKeys, now,
            (u, t) => t > u.expiresAtMs)) {
        saturationReason = "unresolved-saturated-fail-closed";
      }
      if (saturationReason) {
        kind = "SUPPRESS_DUPLICATE";
        suppressionReason = saturationReason;
        reasons.push(saturationReason);
        this.suppressedDuplicates++;
      }
    }

    const stillUnresolved = !gated && !invalidated &&
      (ACTIONABLE.has(kind) ||
        (kind === "SUPPRESS_DUPLICATE" && !saturationReason) ||
        (kind === "OBSERVE_UNCERTAINTY" && (hasGap || hasUnknown)));

    if (!gated) {
      // Past the future/monotonic gates: evidence state may
      // now mutate.
      this.expireUnresolved(now);
      this.insertBounded(this.listenerLastDecision,
        input.listenerId, now, cfg.maxTrackedKeys, now,
        this.listenerExpired);
      if (input.revisionId !== undefined &&
          (knownRev === undefined || input.revisionId > knownRev)) {
        this.insertBounded(this.maxRevision, key,
          { rev: input.revisionId, atMs: now },
          cfg.maxTrackedKeys, now, this.revisionExpired);
      } else if (input.revisionId !== undefined &&
          knownRev !== undefined && input.revisionId === knownRev) {
        const mark = this.maxRevision.get(key);
        if (mark) mark.atMs = Math.max(mark.atMs, now);
      }
      if (deferred) deferred();

      if (stillUnresolved) {
        const existing = this.unresolved.get(key);
        const u: Unresolved = existing ?? {
          key, listenerId: input.listenerId,
          segmentId: input.segmentId,
          eventId: input.eventId ?? null,
          eventIds: input.eventId ? [input.eventId] : [],
          firstSeenMs: now, lastSeenMs: now,
          lastActionableKind: null, lastActionableAtMs: null,
          lastActionableSeq: null,
          revisionId: input.revisionId ?? null,
          expiresAtMs: now + cfg.unresolvedTtlMs,
        };
        u.lastSeenMs = Math.max(u.lastSeenMs, now);
        // Event history accumulates; the first event id is
        // never overwritten.
        if (input.eventId) {
          if (u.eventId === null) u.eventId = input.eventId;
          if (!u.eventIds.includes(input.eventId) &&
              u.eventIds.length < 16) {
            u.eventIds.push(input.eventId);
          }
        }
        if (input.revisionId !== undefined) {
          u.revisionId = Math.max(u.revisionId ?? -1,
            input.revisionId);
        }
        u.expiresAtMs = Math.max(u.expiresAtMs,
          now + cfg.unresolvedTtlMs);
        if (ACTIONABLE.has(kind)) {
          u.lastActionableKind = kind;
          u.lastActionableAtMs = now;
          u.lastActionableSeq = this.seq + 1;
        }
        this.insertBounded(this.unresolved, key, u,
          cfg.maxUnresolvedKeys, now,
          (x, t) => t > x.expiresAtMs);
      } else if (kind === "NO_ACTION" && !invalidated &&
          overlapMs <= 0 && !hasGap && !hasUnknown) {
        // Clean observation resolves unresolved tracking for
        // this segment — but never the cooldown history.
        this.unresolved.delete(key);
      }

      if (ACTIONABLE.has(kind)) {
        const cooldown: Cooldown = {
          key, listenerId: input.listenerId,
          segmentId: input.segmentId,
          eventId: input.eventId ?? null,
          lastActionableAtMs: now,
          lastActionableSeq: this.seq + 1,
          kind, cooldownUntilMs: now + cfg.cooldownMs,
        };
        this.insertBounded(this.segmentCooldown, key, cooldown,
          cfg.maxTrackedKeys, now, this.cooldownExpired);
        if (input.eventId) {
          this.insertBounded(this.eventCooldown,
            eventKey(input.listenerId, input.eventId),
            { ...cooldown }, cfg.maxTrackedKeys, now,
            this.cooldownExpired);
        }
      }
    }

    // Observable-evidence confidence: completeness of the
    // observable fields, penalized by echo/clock/unknown/
    // future/stale/untimestamped evidence.
    let conf = 0.35;
    if (overlapMs > 0 || input.overlapMs !== undefined) conf += 0.15;
    if (renderedMs !== undefined) conf += 0.1;
    if (input.missingMs !== undefined ||
        input.missingRanges !== undefined) conf += 0.1;
    if (input.unknownMs !== undefined ||
        input.unknownRanges !== undefined) conf += 0.05;
    if (input.revisionState !== undefined) conf += 0.05;
    if (input.clockUncertaintyMs !== undefined) conf += 0.05;
    if (input.queueDepth !== undefined) conf += 0.05;
    if (input.echoSuspected) conf -= 0.25;
    if (clockUncertain) conf -= 0.2;
    if (hasUnknown) conf -= 0.1;
    if (futureEvidence) conf -= 0.2;
    if (ancientEvidence) conf -= 0.2;
    if (timestampMissing) conf -= 0.15;
    if (nonMonotonic) conf -= 0.15;
    conf = Math.round(
      Math.min(0.95, Math.max(0.05, conf)) * 1000) / 1000;

    this.seq++;
    this.decisions++;
    this.counts[kind] = (this.counts[kind] ?? 0) + 1;
    const prevHash = this.lastHash;
    const snapshot: Omit<D6ShadowEngineDecision, "auditHash"> = {
      schemaVersion: D6_SHADOW_SCHEMA_VERSION,
      epoch: this.epoch,
      seq: this.seq,
      decisionId: `d6-${this.epoch}-${this.seq}`,
      kind,
      listenerId: input.listenerId,
      segmentId: input.segmentId,
      attemptId: input.attemptId ?? null,
      eventId: input.eventId ?? null,
      decisionTimeMs: now,
      evidenceRefs: refs,
      reasons,
      observableConfidence: conf,
      semanticConfidence: null,
      semanticEligibility: "unavailable",
      basis: "observable-evidence-only",
      executedPrompts: 0,
      unsupportedSpecificPrompts: 0,
      providerCalls: 0,
      prompt: null,
      promptTemplateId: kind === "OFFER_REPLAY"
        ? "generic-replay-offer"
        : kind === "REQUEST_REPETITION"
          ? "generic-repetition-request"
          : kind === "REQUEST_CONFIRMATION"
            ? "generic-confirmation-request" : null,
      suppressionReason,
      priorDecisionSeq,
      invalidated,
      unresolved: stillUnresolved,
      dedupeKey: key,
      prevAuditHash: prevHash,
      label: "shadow-only-not-executed",
    };
    const entry: Omit<D6AuditEntry, "hash"> = {
      seq: this.seq, epoch: this.epoch, type: "decision",
      prevHash,
      input: JSON.parse(JSON.stringify(input)) as D6ShadowInput,
      kind, decisionTimeMs: now,
      decision: JSON.parse(JSON.stringify(snapshot)) as
        Omit<D6ShadowEngineDecision, "auditHash">,
      lifecycle: null,
    };
    const hash = entryHash(entry);
    this.lastHash = hash;
    if (this.auditEnabled) {
      this.audit.push({ ...entry, hash });
      this.evictAudit();
    }
    return { ...snapshot, auditHash: hash };
  }

  unresolvedFor(listenerId: string): {
    segmentId: string; eventId: string | null;
    eventIds: string[];
    firstSeenMs: number; lastSeenMs: number;
    lastActionableKind: D6DecisionKind | null;
    expiresAtMs: number;
  }[] {
    if (!isD6PseudonymousId(listenerId)) return [];
    return [...this.unresolved.values()]
      .filter((u) => u.listenerId === listenerId)
      .map((u) => ({
        segmentId: u.segmentId, eventId: u.eventId,
        eventIds: [...u.eventIds],
        firstSeenMs: u.firstSeenMs, lastSeenMs: u.lastSeenMs,
        lastActionableKind: u.lastActionableKind,
        expiresAtMs: u.expiresAtMs,
      }));
  }

  auditLog(): D6AuditEntry[] {
    return JSON.parse(JSON.stringify(this.audit)) as D6AuditEntry[];
  }
  /** Audit export with length/head commitment
   * (tamper-evident, not security). */
  auditExport(): D6AuditExport {
    return {
      schemaVersion: D6_SHADOW_SCHEMA_VERSION,
      epoch: this.epoch,
      length: this.audit.length,
      headHash: this.lastHash,
      chainBaseHash: this.chainBaseHash,
      evictions: this.auditEvictions,
      checkpointSeq: this.checkpointSeq,
      commitmentHash: commitmentHash(this.epoch,
        this.audit.length, this.lastHash, this.chainBaseHash,
        this.auditEvictions, this.checkpointSeq),
      entries: this.auditLog(),
      label: "tamper-evident-not-security",
    };
  }

  /** Replay retained audit entries (decisions and lifecycle)
   * from the eviction checkpoint; reproduces retained
   * decisions exactly, evictions included. */
  replayAudit(): {
    exact: boolean; replayed: number; evictions: number;
    mismatches: number[]; chainValid: boolean;
  } {
    const chain = verifyD6AuditChain(this.audit,
      this.chainBaseHash);
    const engine = this.checkpoint
      ? cloneD6Shadow(this.checkpoint)
      : new D6ClarificationShadow(this.config,
          { epoch: this.epoch });
    const mismatches: number[] = [];
    for (const e of this.audit) {
      const hash = engine.applyAuditEntry(
        JSON.parse(JSON.stringify(e)) as D6AuditEntry);
      if (hash !== e.hash || engine.seq !== e.seq) {
        mismatches.push(e.seq);
      }
    }
    return {
      exact: mismatches.length === 0 && chain.valid,
      replayed: this.audit.length,
      evictions: this.auditEvictions,
      mismatches, chainValid: chain.valid,
    };
  }

  summary(): Record<string, unknown> {
    const byDecision: Record<string, number> = {};
    for (const k of D6_DECISION_KINDS) {
      byDecision[k] = this.counts[k] ?? 0;
    }
    return {
      schemaVersion: D6_SHADOW_SCHEMA_VERSION,
      epoch: this.epoch,
      decisions: this.decisions,
      byDecision,
      basis: "observable-evidence-only",
      semanticEligibility: "unavailable",
      semanticConfidence: null,
      executedPrompts: 0,
      unsupportedSpecificPrompts: 0,
      providerCalls: 0,
      suppressedDuplicates: this.suppressedDuplicates,
      invalidations: this.invalidations,
      unresolvedCount: this.unresolved.size,
      unresolvedListeners: new Set(
        [...this.unresolved.values()].map((u) => u.listenerId),
      ).size,
      tracked: {
        cooldownSegments: this.segmentCooldown.size,
        cooldownEvents: this.eventCooldown.size,
        tombstones: this.tombstones.size,
        revisions: this.maxRevision.size,
        listeners: this.listenerLastDecision.size,
      },
      saturation: {
        tombstoneSaturated:
          this.tombstoneSaturatedUntil !== null,
      },
      audit: {
        epoch: this.epoch,
        length: this.audit.length,
        size: this.audit.length,
        capacity: this.config.auditCapacity,
        evictions: this.auditEvictions,
        checkpointSeq: this.checkpointSeq,
        headHash: this.lastHash,
        lastHash: this.lastHash,
        chainBaseHash: this.chainBaseHash,
        commitmentHash: commitmentHash(this.epoch,
          this.audit.length, this.lastHash, this.chainBaseHash,
          this.auditEvictions, this.checkpointSeq),
        label: "tamper-evident-not-security",
      },
      // Reserved for physical-phone benchmark; not claimed.
      physicalPrecisionRecall: "reserved-not-claimed",
      label: "shadow-only-not-executed",
    };
  }
}

function cloneD6Shadow(
  src: D6ClarificationShadow,
): D6ClarificationShadow {
  const dst = new D6ClarificationShadow(src.config);
  const s = src as unknown as Record<string, unknown>;
  const d = dst as unknown as Record<string, unknown>;
  d.seq = s.seq;
  d.epoch = s.epoch;
  d.decisions = s.decisions;
  d.suppressedDuplicates = s.suppressedDuplicates;
  d.invalidations = s.invalidations;
  d.counts = { ...(s.counts as Record<string, number>) };
  d.lastHash = s.lastHash;
  d.chainBaseHash = s.chainBaseHash;
  d.auditEvictions = s.auditEvictions;
  d.checkpointSeq = s.checkpointSeq;
  d.tombstoneSaturatedUntil = s.tombstoneSaturatedUntil;
  const cloneMap = <V>(m: Map<string, V>) => new Map(
    [...m].map(([k, v]) => [k,
      v && typeof v === "object"
        ? JSON.parse(JSON.stringify(v)) as V : v]));
  d.unresolved = cloneMap(s.unresolved as Map<string, Unresolved>);
  d.tombstones = cloneMap(s.tombstones as Map<string, Tombstone>);
  d.maxRevision = cloneMap(
    s.maxRevision as Map<string, RevisionMark>);
  d.segmentCooldown = cloneMap(
    s.segmentCooldown as Map<string, Cooldown>);
  d.eventCooldown = cloneMap(
    s.eventCooldown as Map<string, Cooldown>);
  d.listenerLastDecision = new Map(
    s.listenerLastDecision as Map<string, number>);
  d.audit = JSON.parse(JSON.stringify(s.audit));
  d.auditEnabled = s.auditEnabled;
  d.checkpoint = s.checkpoint
    ? cloneD6Shadow(s.checkpoint as D6ClarificationShadow)
    : null;
  return dst;
}

/** Verify chain linkage and that every entry hash commits to
 * all entry/decision fields. Tamper-evident, not security.
 * Never throws on malformed entries. */
export function verifyD6AuditChain(
  entries: readonly D6AuditEntry[],
  chainBaseHash = genesisHash(1),
): { valid: boolean; checked: number; brokenAtSeq: number | null } {
  try {
    if (!Array.isArray(entries)) {
      return { valid: false, checked: 0, brokenAtSeq: null };
    }
    let prev = chainBaseHash;
    let prevSeq: number | null = null;
    for (const e of entries) {
      if (!e || typeof e !== "object" || e.prevHash !== prev ||
          (prevSeq !== null && e.seq !== prevSeq + 1) ||
          entryHash(e) !== e.hash) {
        return { valid: false, checked: entries.length,
          brokenAtSeq: fin(safeGet(e, "seq"))
            ? safeGet(e, "seq") as number : null };
      }
      prev = e.hash;
      prevSeq = e.seq;
    }
    return { valid: true, checked: entries.length,
      brokenAtSeq: null };
  } catch {
    return { valid: false, checked: 0, brokenAtSeq: null };
  }
}

/** Verify an audit export against its length/head
 * commitment: tail truncation, extension, reordering and
 * field edits all break verification. Tamper-evident, not
 * security. Never throws. */
export function verifyD6AuditExport(
  exp: unknown,
): { valid: boolean; checked: number } {
  try {
    if (!exp || typeof exp !== "object") {
      return { valid: false, checked: 0 };
    }
    const e = exp as Record<string, unknown>;
    const entries = safeGet(e, "entries");
    if (!Array.isArray(entries)) return { valid: false, checked: 0 };
    const epoch = safeGet(e, "epoch");
    const length = safeGet(e, "length");
    const headHash = safeGet(e, "headHash");
    const chainBaseHash = safeGet(e, "chainBaseHash");
    const evictions = safeGet(e, "evictions");
    const checkpointSeq = safeGet(e, "checkpointSeq");
    const commitment = safeGet(e, "commitmentHash");
    if (!fin(epoch) || !fin(length) || !fin(evictions) ||
        !fin(checkpointSeq) ||
        typeof headHash !== "string" ||
        typeof chainBaseHash !== "string" ||
        typeof commitment !== "string" ||
        length !== entries.length ||
        commitment !== commitmentHash(epoch, length, headHash,
          chainBaseHash, evictions, checkpointSeq)) {
      return { valid: false, checked: entries.length };
    }
    const chain = verifyD6AuditChain(
      entries as D6AuditEntry[], chainBaseHash);
    const head = entries.length > 0
      ? (entries[entries.length - 1] as D6AuditEntry).hash
      : chainBaseHash;
    return {
      valid: chain.valid && head === headHash &&
        entries.every((x) =>
          (x as D6AuditEntry).epoch === epoch),
      checked: entries.length,
    };
  } catch {
    return { valid: false, checked: 0 };
  }
}

/** Deterministic replay of an input sequence on a fresh
 * engine; same inputs always reproduce the same decisions. */
export function replayD6Shadow(
  inputs: readonly unknown[],
  config: Partial<D6ShadowConfig> = {},
): D6ShadowEngineDecision[] {
  const engine = new D6ClarificationShadow(config);
  return inputs.map((i) => engine.evaluate(i));
}

/** One-shot stateless evaluation (fresh engine; no dedupe
 * history). Prefer a shared engine for live shadow use. */
export function evaluateD6Shadow(
  input: unknown,
  config: Partial<D6ShadowConfig> = {},
): D6ShadowEngineDecision {
  return new D6ClarificationShadow(config).evaluate(input);
}
