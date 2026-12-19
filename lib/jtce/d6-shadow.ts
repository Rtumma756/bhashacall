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
 * property are never touched. Semantic confidence is null /
 * unavailable; the reported confidence is confidence in the
 * observable evidence only. Prompts are never specific or
 * factual: at most a generic template id is named, and
 * nothing is executed.
 *
 * Physical precision/recall are RESERVED for a future
 * physical-phone benchmark and are NOT claimed here; fixture
 * and randomized results below are mechanical invariants
 * only, not heard/understood and not human benefit.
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
  /** Observable range id (evidence ref), truncated. */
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
  /** Tombstone/revision memory: large, so stale segments
   * are not resurrected by eviction in a normal session. */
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
  dedupeKey: string;
  auditHash: string;
  prevAuditHash: string;
  label: "shadow-only-not-executed";
}

export interface D6AuditEntry {
  seq: number;
  prevHash: string;
  hash: string;
  /** Whitelisted input snapshot (replay source). */
  input: D6ShadowInput;
  kind: D6DecisionKind;
  decisionTimeMs: number;
}

interface Unresolved {
  key: string;
  listenerId: string;
  segmentId: string;
  eventId: string | null;
  firstSeenMs: number;
  lastSeenMs: number;
  lastActionableKind: D6DecisionKind | null;
  lastActionableAtMs: number | null;
  lastActionableSeq: number | null;
  revisionId: number | null;
  expiresAtMs: number;
}
interface Tombstone {
  key: string;
  atMs: number;
  reason: string;
  revisionId: number | null;
}

const REVISION_STATES: readonly string[] = [
  "current", "stale", "superseded", "conflict", "unknown"];
const LIFECYCLE_STATES: readonly string[] = [
  "active", "dropped", "backgrounded", "reconnecting",
  "reconnected", "ended", "terminated", "unknown"];
const DISRUPTIONS: readonly string[] = [
  "none", "drop", "background", "reconnect", "unknown"];
const MAX_RANGES = 64;

const fin = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const nonNeg = (v: unknown): number | undefined =>
  fin(v) ? Math.max(0, v) : undefined;
const idStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v.slice(0, 128)
    : undefined;

/** Read ONLY whitelisted fields, each by explicit name, so a
 * poisoned getter on any other property is never invoked.
 * Range objects likewise expose only id/startMs/endMs. */
export function whitelistD6ShadowInput(
  raw: unknown,
): D6ShadowInput {
  const src = (raw && typeof raw === "object")
    ? raw as Record<string, unknown> : {};
  const ranges = (v: unknown): D6Range[] | undefined => {
    if (!Array.isArray(v)) return undefined;
    const out: D6Range[] = [];
    for (const r of v.slice(0, MAX_RANGES)) {
      if (!r || typeof r !== "object") continue;
      const o = r as Record<string, unknown>;
      const startMs = o.startMs;
      const endMs = o.endMs;
      const id = o.id;
      if (!fin(startMs) || !fin(endMs)) continue;
      out.push({
        ...(idStr(id) ? { id: idStr(id) } : {}),
        startMs, endMs: Math.max(startMs, endMs),
      });
    }
    return out;
  };
  const rev = src.revisionState;
  const life = src.lifecycleState;
  const dis = src.disruption;
  const out: D6ShadowInput = {
    listenerId: idStr(src.listenerId) ?? "",
    segmentId: idStr(src.segmentId) ?? "",
    decisionTimeMs: fin(src.decisionTimeMs)
      ? src.decisionTimeMs : 0,
  };
  const put = <K extends keyof D6ShadowInput>(
    k: K, v: D6ShadowInput[K] | undefined,
  ) => { if (v !== undefined) out[k] = v; };
  put("attemptId", idStr(src.attemptId));
  put("eventId", idStr(src.eventId));
  put("eventTimeMs", fin(src.eventTimeMs)
    ? src.eventTimeMs : undefined);
  put("overlapMs", nonNeg(src.overlapMs));
  put("overlapStartMs", fin(src.overlapStartMs)
    ? src.overlapStartMs : undefined);
  put("overlapEndMs", fin(src.overlapEndMs)
    ? src.overlapEndMs : undefined);
  put("renderedMs", nonNeg(src.renderedMs));
  put("missingMs", nonNeg(src.missingMs));
  put("unknownMs", nonNeg(src.unknownMs));
  put("cancelledMs", nonNeg(src.cancelledMs));
  put("scheduledMs", nonNeg(src.scheduledMs));
  put("renderedRanges", ranges(src.renderedRanges));
  put("missingRanges", ranges(src.missingRanges));
  put("unknownRanges", ranges(src.unknownRanges));
  put("cancelledRanges", ranges(src.cancelledRanges));
  if (typeof src.replayEvidenceAvailable === "boolean") {
    out.replayEvidenceAvailable = src.replayEvidenceAvailable;
  }
  put("replayableMs", nonNeg(src.replayableMs));
  put("queueDepth", nonNeg(src.queueDepth));
  put("queueAgeMs", nonNeg(src.queueAgeMs));
  if (typeof rev === "string" && REVISION_STATES.includes(rev)) {
    out.revisionState = rev as D6RevisionState;
  }
  put("revisionId", fin(src.revisionId)
    ? Math.floor(src.revisionId) : undefined);
  if (typeof life === "string" &&
      LIFECYCLE_STATES.includes(life)) {
    out.lifecycleState = life as D6LifecycleState;
  }
  if (typeof dis === "string" && DISRUPTIONS.includes(dis)) {
    out.disruption = dis as D6Disruption;
  }
  if (typeof src.terminated === "boolean") {
    out.terminated = src.terminated;
  }
  if (typeof src.echoSuspected === "boolean") {
    out.echoSuspected = src.echoSuspected;
  }
  put("clockUncertaintyMs", nonNeg(src.clockUncertaintyMs));
  put("clockLimitMs", nonNeg(src.clockLimitMs));
  return out;
}

const rangeMeasure = (rs?: D6Range[]): number | undefined =>
  rs === undefined ? undefined
    : rs.reduce((s, r) => s + Math.max(0, r.endMs - r.startMs), 0);

/** Deterministic FNV-1a hash (audit chain; not security). */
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

const ACTIONABLE: ReadonlySet<D6DecisionKind> = new Set([
  "OFFER_REPLAY", "REQUEST_REPETITION",
  "REQUEST_CONFIRMATION",
]);

export class D6ClarificationShadow {
  readonly config: D6ShadowConfig;
  private seq = 0;
  private unresolved = new Map<string, Unresolved>();
  private tombstones = new Map<string, Tombstone>();
  private maxRevision = new Map<string, number>();
  private audit: D6AuditEntry[] = [];
  private lastHash = "00000000";
  private chainBaseHash = "00000000";
  private auditEvictions = 0;
  private counts: Record<string, number> = {};
  private checkpoint: D6ClarificationShadow | null = null;
  private checkpointSeq = 0;
  decisions = 0;
  suppressedDuplicates = 0;
  invalidations = 0;

  private auditEnabled = true;
  constructor(
    config: Partial<D6ShadowConfig> = {},
    internal: { auditEnabled?: boolean } = {},
  ) {
    this.auditEnabled = internal.auditEnabled !== false;
    const c = { ...D6_SHADOW_DEFAULTS };
    for (const k of Object.keys(c) as (keyof D6ShadowConfig)[]) {
      const v = config[k];
      if (fin(v) && v >= 0) c[k] = v;
    }
    c.auditCapacity = Math.max(1, Math.floor(c.auditCapacity));
    c.maxTrackedKeys = Math.max(1, Math.floor(c.maxTrackedKeys));
    c.maxUnresolvedKeys = Math.max(1,
      Math.floor(c.maxUnresolvedKeys));
    this.config = c;
  }

  private bound(
    map: Map<string, unknown>,
    cap = this.config.maxTrackedKeys,
  ): void {
    while (map.size > cap) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  private expire(nowMs: number): void {
    for (const [k, u] of this.unresolved) {
      if (nowMs > u.expiresAtMs) this.unresolved.delete(k);
    }
  }

  /** Observable resolution (e.g. replay rendered, listener
   * rejoined and caught up): clears unresolved tracking. */
  resolve(listenerId: string, segmentId: string): boolean {
    return this.unresolved.delete(`${listenerId}|${segmentId}`);
  }
  /** Lifecycle/revision invalidation for one listener, or one
   * segment of that listener. Later decisions for an
   * invalidated segment are NO_ACTION (never stale prompts). */
  invalidate(
    listenerId: string, segmentId: string | null,
    reason: string, atMs: number,
  ): number {
    let n = 0;
    for (const [k, u] of [...this.unresolved]) {
      if (u.listenerId !== listenerId) continue;
      if (segmentId !== null && u.segmentId !== segmentId) {
        continue;
      }
      this.unresolved.delete(k);
      this.tombstones.set(k, {
        key: k, atMs, reason: reason.slice(0, 64),
        revisionId: u.revisionId,
      });
      n++;
    }
    if (segmentId !== null) {
      const k = `${listenerId}|${segmentId}`;
      if (!this.tombstones.has(k)) {
        this.tombstones.set(k, {
          key: k, atMs, reason: reason.slice(0, 64),
          revisionId: null,
        });
      }
    }
    this.bound(this.tombstones as Map<string, unknown>);
    this.invalidations += n;
    return n;
  }
  clear(): void {
    this.unresolved.clear();
    this.tombstones.clear();
    this.maxRevision.clear();
    this.audit = [];
    this.counts = {};
    this.seq = 0;
    this.decisions = 0;
    this.suppressedDuplicates = 0;
    this.invalidations = 0;
    this.lastHash = "00000000";
    this.chainBaseHash = "00000000";
    this.auditEvictions = 0;
    this.checkpoint = null;
    this.checkpointSeq = 0;
  }

  evaluate(rawInput: unknown): D6ShadowEngineDecision {
    const input = whitelistD6ShadowInput(rawInput);
    const cfg = this.config;
    const now = input.decisionTimeMs;
    this.expire(now);
    const key = `${input.listenerId}|${input.segmentId}`;
    const reasons: string[] = [];
    const refs: D6EvidenceRef[] = [];
    const ref = (kind: string, r: string, atMs: number) => {
      if (atMs <= now) refs.push({ kind, ref: r.slice(0, 128), atMs });
    };

    const overlapMs = input.overlapMs ??
      (input.overlapStartMs !== undefined &&
        input.overlapEndMs !== undefined
        ? Math.max(0, input.overlapEndMs - input.overlapStartMs)
        : 0);
    const missingMs = input.missingMs ??
      rangeMeasure(input.missingRanges) ?? 0;
    const unknownMs = input.unknownMs ??
      rangeMeasure(input.unknownRanges) ?? 0;
    const renderedMs = input.renderedMs ??
      rangeMeasure(input.renderedRanges);
    const cancelledMs = input.cancelledMs ??
      rangeMeasure(input.cancelledRanges) ?? 0;
    const clockLimit = input.clockLimitMs ?? cfg.clockLimitMs;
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

    // Evidence refs (past/present only; future is rejected).
    if (overlapMs > 0) {
      ref("overlap", input.segmentId,
        input.overlapEndMs ?? input.eventTimeMs ?? now);
    }
    for (const r of input.missingRanges ?? []) {
      ref("missing-range", r.id ?? input.segmentId, r.endMs);
    }
    if (missingMs > 0 && !(input.missingRanges?.length)) {
      ref("missing", input.segmentId, input.eventTimeMs ?? now);
    }
    for (const r of input.unknownRanges ?? []) {
      ref("unknown-range", r.id ?? input.segmentId, r.endMs);
    }
    for (const r of input.renderedRanges ?? []) {
      ref("rendered-range", r.id ?? input.segmentId, r.endMs);
    }
    if (cancelledMs > 0) {
      ref("cancelled", input.segmentId, input.eventTimeMs ?? now);
    }
    if (input.queueDepth !== undefined ||
        input.queueAgeMs !== undefined) {
      ref("queue", input.listenerId, now);
    }
    if (input.revisionState !== undefined ||
        input.revisionId !== undefined) {
      ref("revision",
        `${input.segmentId}@${input.revisionId ?? "?"}` , now);
    }
    if (disrupted) ref("disruption", disruption, now);
    if (input.echoSuspected) ref("echo-suspected", input.segmentId, now);
    if (input.clockUncertaintyMs !== undefined) {
      ref("clock", input.listenerId, now);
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
    const evidenceAgeMs = input.overlapEndMs !== undefined
      ? now - input.overlapEndMs
      : input.eventTimeMs !== undefined
        ? now - input.eventTimeMs : 0;

    // Revision regression is observable staleness.
    const knownRev = this.maxRevision.get(key);
    const revisionRegressed = input.revisionId !== undefined &&
      knownRev !== undefined && input.revisionId < knownRev;
    if (input.revisionId !== undefined &&
        (knownRev === undefined || input.revisionId > knownRev)) {
      this.maxRevision.delete(key);
      this.maxRevision.set(key, input.revisionId);
      this.bound(this.maxRevision as Map<string, unknown>);
    }
    const tomb = this.tombstones.get(key);
    const tombstoned = tomb !== undefined &&
      !(input.revisionId !== undefined &&
        tomb.revisionId !== null &&
        input.revisionId > tomb.revisionId);

    let kind: D6DecisionKind;
    let suppressionReason: string | null = null;
    let invalidated = false;
    let priorDecisionSeq: number | null = null;

    const hasGap = missingMs >= cfg.missingMinMs;
    const hasUnknown = unknownMs >= cfg.unknownMinMs;
    const replayable =
      (input.replayEvidenceAvailable === true &&
        (input.replayableMs === undefined ||
          input.replayableMs >= cfg.missingMinMs)) ||
      (input.replayableMs !== undefined &&
        input.replayableMs >= Math.max(cfg.missingMinMs,
          Math.min(missingMs, cfg.missingMinMs * 4)));
    const queueBacklogged =
      (input.queueDepth ?? 0) >= cfg.queueDepthHigh ||
      (input.queueAgeMs ?? 0) >= cfg.queueAgeHighMs;

    if (!input.listenerId || !input.segmentId) {
      kind = "NO_ACTION";
      reasons.push("invalid-identity");
      suppressionReason = "invalid-identity";
    } else if (input.terminated === true ||
        input.lifecycleState === "terminated" ||
        input.lifecycleState === "ended") {
      kind = "NO_ACTION";
      invalidated = true;
      suppressionReason = "invalidated-terminated";
      reasons.push("session-terminated");
      this.invalidate(input.listenerId, input.segmentId,
        "terminated", now);
    } else if (input.revisionState === "stale" ||
        input.revisionState === "superseded" ||
        revisionRegressed) {
      kind = "NO_ACTION";
      invalidated = true;
      suppressionReason = "invalidated-stale-revision";
      reasons.push(revisionRegressed
        ? "revision-regressed" : "revision-stale-or-superseded");
      this.invalidate(input.listenerId, input.segmentId,
        "stale-revision", now);
    } else if (tombstoned) {
      kind = "NO_ACTION";
      invalidated = true;
      suppressionReason = "invalidated-tombstoned-segment";
      reasons.push(`previously-invalidated:${tomb?.reason}`);
    } else if (futureEvidence) {
      // Future information is never used to decide.
      kind = "OBSERVE_UNCERTAINTY";
      reasons.push("future-evidence-rejected");
    } else if (evidenceAgeMs > cfg.maxEvidenceAgeMs &&
        (overlapMs > 0 || hasGap)) {
      kind = "NO_ACTION";
      invalidated = true;
      suppressionReason = "invalidated-stale-evidence";
      reasons.push("evidence-too-old");
      this.unresolved.delete(key);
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
      } else if (input.revisionState === "conflict" &&
          overlapMs >= cfg.significantOverlapMs) {
        kind = "REQUEST_CONFIRMATION";
        reasons.push("significant-overlap", "unresolved-missing",
          "revision-conflict-observable");
      } else if (queueBacklogged) {
        kind = "OBSERVE_UNCERTAINTY";
        reasons.push("queue-backlogged", "unresolved-missing");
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
      // Brief, ack-like short overlap, low disruption, no gap.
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
    if (cancelledMs > 0 && kind !== "NO_ACTION") {
      reasons.push("cancellation-observed");
    }

    // Per-listener unresolved tracking + dedupe/cooldown.
    const existing = this.unresolved.get(key);
    const eventDup = input.eventId
      ? [...this.unresolved.values()].find((u) =>
          u.listenerId === input.listenerId &&
          u.eventId === input.eventId)
      : undefined;
    const prior = existing ?? eventDup;
    if (ACTIONABLE.has(kind) && prior &&
        prior.lastActionableAtMs !== null &&
        now - prior.lastActionableAtMs < cfg.cooldownMs &&
        now >= prior.lastActionableAtMs) {
      priorDecisionSeq = prior.lastActionableSeq;
      kind = "SUPPRESS_DUPLICATE";
      suppressionReason = "duplicate-unresolved-within-cooldown";
      reasons.push("duplicate-unresolved-within-cooldown");
      this.suppressedDuplicates++;
    }

    const stillUnresolved = !invalidated &&
      (ACTIONABLE.has(kind) || kind === "SUPPRESS_DUPLICATE" ||
        (kind === "OBSERVE_UNCERTAINTY" && (hasGap || hasUnknown)));
    if (stillUnresolved && input.listenerId && input.segmentId) {
      const u: Unresolved = existing ?? {
        key, listenerId: input.listenerId,
        segmentId: input.segmentId,
        eventId: input.eventId ?? null,
        firstSeenMs: now, lastSeenMs: now,
        lastActionableKind: null, lastActionableAtMs: null,
        lastActionableSeq: null,
        revisionId: input.revisionId ?? null,
        expiresAtMs: now + cfg.unresolvedTtlMs,
      };
      u.lastSeenMs = now;
      if (input.eventId) u.eventId = input.eventId;
      if (input.revisionId !== undefined) {
        u.revisionId = input.revisionId;
      }
      u.expiresAtMs = Math.max(u.expiresAtMs,
        now + cfg.unresolvedTtlMs);
      if (ACTIONABLE.has(kind)) {
        u.lastActionableKind = kind;
        u.lastActionableAtMs = now;
        u.lastActionableSeq = this.seq + 1;
      }
      this.unresolved.delete(key);
      this.unresolved.set(key, u);
      this.bound(this.unresolved as Map<string, unknown>,
        cfg.maxUnresolvedKeys);
    } else if (kind === "NO_ACTION" && !invalidated &&
        overlapMs <= 0 && !hasGap && !hasUnknown) {
      // Clean observation resolves any prior unresolved gap
      // for this segment (observable catch-up).
      this.unresolved.delete(key);
    }

    // Observable-evidence confidence: completeness of the
    // observable fields, penalized by echo/clock/unknown.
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
    conf = Math.round(Math.min(0.95, Math.max(0.05, conf)) * 1000) / 1000;

    this.seq++;
    this.decisions++;
    this.counts[kind] = (this.counts[kind] ?? 0) + 1;
    const prevHash = this.lastHash;
    const hash = d6Hash(canonical({
      seq: this.seq, prevHash, input, kind,
      decisionTimeMs: now,
    }));
    this.lastHash = hash;
    const entry: D6AuditEntry = {
      seq: this.seq, prevHash, hash,
      input: JSON.parse(JSON.stringify(input)) as D6ShadowInput,
      kind, decisionTimeMs: now,
    };
    if (this.auditEnabled) this.audit.push(entry);
    while (this.audit.length > cfg.auditCapacity) {
      const evicted = this.audit.shift() as D6AuditEntry;
      this.auditEvictions++;
      this.chainBaseHash = evicted.hash;
      // Fold evicted history into a checkpoint engine so a
      // replay of the retained suffix (from the checkpoint)
      // still reproduces decisions exactly.
      if (!this.checkpoint) {
        this.checkpoint = new D6ClarificationShadow(
          cfg, { auditEnabled: false });
      }
      this.checkpoint.evaluate(evicted.input);
      this.checkpointSeq = evicted.seq;
    }

    return {
      schemaVersion: D6_SHADOW_SCHEMA_VERSION,
      seq: this.seq,
      decisionId: `d6-${this.seq}`,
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
      auditHash: hash,
      prevAuditHash: prevHash,
      label: "shadow-only-not-executed",
    };
  }

  unresolvedFor(listenerId: string): {
    segmentId: string; eventId: string | null;
    firstSeenMs: number; lastSeenMs: number;
    lastActionableKind: D6DecisionKind | null;
    expiresAtMs: number;
  }[] {
    return [...this.unresolved.values()]
      .filter((u) => u.listenerId === listenerId)
      .map((u) => ({
        segmentId: u.segmentId, eventId: u.eventId,
        firstSeenMs: u.firstSeenMs, lastSeenMs: u.lastSeenMs,
        lastActionableKind: u.lastActionableKind,
        expiresAtMs: u.expiresAtMs,
      }));
  }

  auditLog(): D6AuditEntry[] {
    return JSON.parse(JSON.stringify(this.audit)) as D6AuditEntry[];
  }

  /** Replay retained audit entries from the eviction
   * checkpoint; reproduces retained decisions exactly. */
  replayAudit(): {
    exact: boolean; replayed: number; evictions: number;
    mismatches: number[]; chainValid: boolean;
  } {
    const chain = verifyD6AuditChain(this.audit,
      this.chainBaseHash);
    const engine = this.checkpoint
      ? cloneD6Shadow(this.checkpoint)
      : new D6ClarificationShadow(this.config);
    const mismatches: number[] = [];
    for (const e of this.audit) {
      const d = engine.evaluate(e.input);
      if (d.kind !== e.kind || d.seq !== e.seq ||
          d.auditHash !== e.hash) {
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
      audit: {
        size: this.audit.length,
        capacity: this.config.auditCapacity,
        evictions: this.auditEvictions,
        checkpointSeq: this.checkpointSeq,
        lastHash: this.lastHash,
        chainBaseHash: this.chainBaseHash,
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
  d.decisions = s.decisions;
  d.suppressedDuplicates = s.suppressedDuplicates;
  d.invalidations = s.invalidations;
  d.counts = { ...(s.counts as Record<string, number>) };
  d.lastHash = s.lastHash;
  d.chainBaseHash = s.chainBaseHash;
  d.auditEvictions = s.auditEvictions;
  d.checkpointSeq = s.checkpointSeq;
  d.unresolved = new Map(
    [...(s.unresolved as Map<string, Unresolved>)]
      .map(([k, v]) => [k, { ...v }]));
  d.tombstones = new Map(
    [...(s.tombstones as Map<string, Tombstone>)]
      .map(([k, v]) => [k, { ...v }]));
  d.maxRevision = new Map(s.maxRevision as Map<string, number>);
  d.audit = JSON.parse(JSON.stringify(s.audit));
  d.auditEnabled = s.auditEnabled;
  d.checkpoint = s.checkpoint
    ? cloneD6Shadow(s.checkpoint as D6ClarificationShadow)
    : null;
  return dst;
}

export function verifyD6AuditChain(
  entries: readonly D6AuditEntry[],
  chainBaseHash = "00000000",
): { valid: boolean; checked: number; brokenAtSeq: number | null } {
  let prev = chainBaseHash;
  for (const e of entries) {
    if (e.prevHash !== prev) {
      return { valid: false, checked: entries.length,
        brokenAtSeq: e.seq };
    }
    const hash = d6Hash(canonical({
      seq: e.seq, prevHash: e.prevHash, input: e.input,
      kind: e.kind, decisionTimeMs: e.decisionTimeMs,
    }));
    if (hash !== e.hash) {
      return { valid: false, checked: entries.length,
        brokenAtSeq: e.seq };
    }
    prev = e.hash;
  }
  return { valid: true, checked: entries.length,
    brokenAtSeq: null };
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
