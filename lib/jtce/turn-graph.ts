/**
 * JTCE-R3 — semantic turn / revision linking (evidence graph).
 *
 * Flag-on only (?jtce=1). A directed many-to-many evidence graph
 * over canonical IDs that are independent of buffer boundaries:
 *   source-span -> utterance -> provider-turn -> revision
 *     -> output-segment -> listener
 * Many spans may aggregate into one utterance; one utterance may
 * split into many provider turns; many utterances may combine
 * into one response/output; one turn carries many revisions /
 * output segments; one output may render to many listeners.
 *
 * Honesty rules (never rounded up):
 *  - Every association edge carries an evidence class
 *    (explicit / derived / estimated / ambiguous / unknown) and
 *    a per-edge confidence capped by its class. "Verified" means
 *    explicit only, and explicit requires an explicit basis
 *    (provider native id, code-level turn id, explicit
 *    annotation, render ack for output->listener). Timestamp
 *    proximity, arrival order, and transcript similarity are
 *    NEVER identity: claims on those bases are downgraded to
 *    ambiguous and counted. There is no nearest-timestamp
 *    force-link anywhere in this module.
 *  - A verified output-render edge never upgrades an uncertain
 *    source->provider edge; render evidence lives on its own
 *    edges/records.
 *  - Estimated/ambiguous edges are never promoted by repetition:
 *    a repeated same-or-weaker claim is deduplicated and the
 *    confidence does not move. Later resolution requires
 *    genuinely stronger evidence and APPENDS to the edge's
 *    decision history — prior decisions are retained, never
 *    overwritten.
 *  - Edges never cross participant or generation (output ->
 *    listener is the one directed exception: a listener is by
 *    definition a different participant). Cross attempts are
 *    rejected and counted.
 *  - Live (continuous-stream) turns with no explicit evidence
 *    stay unlinked (unknown). Unlinked is a first-class,
 *    reported state, not a gap to paper over. Coverage is
 *    reported by class per path with NO minimum verified %.
 *  - Revision ledger is immutable: revision records are frozen;
 *    provisional -> committed -> superseded (or cancelled)
 *    transitions append history. A newer revision never erases
 *    rendering evidence for an older one. Corrections are
 *    distinct kinds (recognition-revision /
 *    speaker-self-correction / translation-regeneration) and
 *    commit only on explicit or deterministic evidence;
 *    ambiguous/estimated corrections stay uncommitted
 *    candidates. No auto cancel/replay/prioritize (that is R5):
 *    this module only records state, including per-listener
 *    superseded-before-render / superseded-after-partial /
 *    correction-required / pending / graph-rendered /
 *    unresolved.
 *  - No semantic inference, no transcript text (length only),
 *    no raw audio, no telemetry, no provider calls.
 *  - Bounded memory: node/edge/revision/render/edge-history/
 *    marker/event/pending-lineage caps reject-and-mark on
 *    overflow, never silent loss. Overflow counters are in the
 *    summary and the panel line.
 *  - QA fix round (2026-12-19, independent QA NO SHIP):
 *    explicit claims on weak bases (ambiguous-window /
 *    unspecified / code-turn-window / invented / empty) are
 *    downgraded to ambiguous/unknown UNCOMMITTED, never to
 *    committed derived; supersession admissibility checks the
 *    basis, not just class+deterministic. Error/empty provider
 *    events create no revision. After End, late events for the
 *    ended scope are rejected + counted — including an
 *    in-flight final (explicit decision: a finished generation
 *    is immutable; resolution evidence must arrive before End).
 *    Out-of-order lineage is queued in a bounded pending set
 *    and retried when the missing node/revision is declared.
 *    ID collisions across kind/participant/generation/provider
 *    are rejected + counted; listener nodes are per-generation.
 *    Partial render never upgrades output->listener to
 *    explicit; ghost renders (unknown output/revision) are
 *    rejected + counted and never yield graph-rendered.
 *    Consecutive partials for one turn/channel coalesce into
 *    one provisional revision (page-shaped traffic bound).
 *    Replay identity is claimed ONLY within the event-log cap:
 *    past it, snapshot/summary carry replayFaithful=false and
 *    an event-log-overflow marker — mismatch is explicit,
 *    never silent. Provider path naming is canonicalized
 *    (groq-transcribe -> groq) so coverage is one path.
 */

export type EvidenceClass =
  | "explicit" | "derived" | "estimated" | "ambiguous" | "unknown";
export type NodeKind =
  | "source-span" | "utterance" | "provider-turn" | "revision"
  | "output-segment" | "listener";
export type EdgeKind =
  | "span-in-utterance" | "utterance-in-turn" | "turn-has-revision"
  | "revision-in-output" | "turn-in-output" | "output-to-listener"
  | "revision-supersedes" | "utterance-in-output";
export type RevisionState =
  | "provisional" | "committed" | "superseded" | "cancelled";
export type CorrectionKind =
  | "recognition-revision" | "speaker-self-correction"
  | "translation-regeneration";
export type ListenerRevisionState =
  | "superseded-before-render" | "superseded-after-partial"
  | "correction-required" | "pending" | "graph-rendered"
  | "unresolved";
export type ProviderEventKind =
  | "partial" | "final" | "cancelled" | "error" | "empty";
export type RenderState =
  | "pending" | "partial" | "graph-rendered" | "cancelled" | "unknown";

const CLASS_RANK: Record<EvidenceClass, number> = {
  unknown: 0, ambiguous: 1, estimated: 2, derived: 3, explicit: 4,
};
const CONFIDENCE_CAP: Record<EvidenceClass, number> = {
  explicit: 1, derived: 0.95, estimated: 0.6, ambiguous: 0.4, unknown: 0,
};
const CONFIDENCE_DEFAULT: Record<EvidenceClass, number> = {
  explicit: 0.99, derived: 0.9, estimated: 0.5, ambiguous: 0.3, unknown: 0,
};
/** Bases that can carry an explicit (verified) claim. */
const EXPLICIT_BASES = new Set([
  "provider-native-id", "code-turn-id", "explicit-annotation",
  "render-ack", "provider-supersedes-id",
]);
/** Bases that can never establish identity, whatever is claimed. */
const NON_IDENTITY_BASES = new Set([
  "timestamp-proximity", "arrival-order", "transcript-similarity",
  "nearest-timestamp", "order-equals-speech-order",
]);
/** Weak bases: cap at ambiguous, never committed, whatever is
 * claimed (explicit/derived/estimated all downgrade). */
const AMBIGUOUS_CAP_BASES = new Set([
  ...NON_IDENTITY_BASES, "ambiguous-window",
]);
/** Bases that can carry a deterministic-derived correction.
 * code-turn-window is window-estimated, NOT deterministic
 * identity, so it is deliberately absent. */
const DETERMINISTIC_BASES = new Set([
  "provider-native-id", "code-turn-id", "explicit-annotation",
  "provider-supersedes-id",
]);
/** Every recognized basis. Anything else (unspecified / empty /
 * invented) caps at unknown, uncommitted. */
const KNOWN_BASES = new Set([
  ...EXPLICIT_BASES, ...AMBIGUOUS_CAP_BASES, "code-turn-window",
]);
/** Canonical provider/path label: the Groq transcribe leg and
 * the Groq engine are one coverage path ("groq"), never split
 * as groq vs groq-transcribe. */
export function canonicalProvider(provider: string | null | undefined): string {
  const v = (provider ?? "unknown").trim().toLowerCase() || "unknown";
  if (v === "groq-transcribe" || v === "groq-translate" || v === "groq-tts")
    return "groq";
  return v;
}
function normalizeBasis(basis: string | null | undefined): string {
  return (basis ?? "").trim().toLowerCase();
}

export interface GraphNode {
  id: string;
  kind: NodeKind;
  participantId: string;
  generation: number;
  /** Provider/path label, e.g. "live", "groq", "groq-transcribe". */
  provider: string | null;
  /** Native provider id preserved verbatim, when one exists. */
  nativeId: string | null;
  monoStartMs: number | null;
  monoEndMs: number | null;
  state: string;
  arrivalSeq: number;
}

export interface EdgeDecision {
  seq: number;
  evidenceClass: EvidenceClass;
  confidence: number;
  basis: string;
  monoMs: number | null;
  outcome: "created" | "resolved" | "repetition-deduped" | "downgraded";
  /** Coalesced repetition count (bounded history). */
  count: number;
}

export interface GraphEdge {
  key: string;
  kind: EdgeKind;
  fromId: string;
  toId: string;
  evidenceClass: EvidenceClass;
  confidence: number;
  basis: string;
  provider: string | null;
  /** True only for explicit class. Never set by render evidence
   * on a different edge. */
  verified: boolean;
  /** Ambiguous/unknown associations are candidates, not links. */
  committed: boolean;
  history: EdgeDecision[];
}

export interface RevisionRecord {
  revisionId: string;
  turnId: string;
  participantId: string;
  generation: number;
  provider: string | null;
  channel: "heard" | "translated" | "unknown";
  state: RevisionState;
  correctionKind: CorrectionKind | null;
  supersedesRevisionId: string | null;
  nativeEventId: string | null;
  /** Length only — transcript text is never stored. */
  textLength: number;
  providerMonoMs: number | null;
  arrivalSeq: number;
  history: { seq: number; from: string; to: string; reason: string; count?: number }[];
}

export interface NormalizedProviderEvent {
  provider: string;
  participantId: string;
  generation: number;
  kind: ProviderEventKind;
  channel: "heard" | "translated" | "unknown";
  nativeTurnId: string | null;
  nativeEventId: string | null;
  /** Canonical turn id when code already knows the grouping. */
  turnId: string | null;
  utteranceIds: string[];
  evidenceClass: EvidenceClass;
  basis: string;
  confidence?: number;
  textLength: number;
  providerMonoMs: number | null;
  monoMs: number | null;
  correctionKind: CorrectionKind | null;
  supersedesNativeEventId: string | null;
  /** >1 only in a replay log entry whose live partials were
   * coalesced into one provisional revision. */
  coalescedCount?: number;
}

/** Normalize a raw provider-shaped event, preserving native ids,
 * partial/final/cancel distinction and provider timestamps.
 * Unknown fields are dropped; nothing is inferred. */
export function normalizeProviderEvent(
  raw: Record<string, unknown>,
): NormalizedProviderEvent {
  const str = (v: unknown): string | null =>
    typeof v === "string" && v.length ? v : null;
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const rawKind = String(raw.kind ?? raw.type ?? "").toLowerCase();
  const isFinal = raw.isFinal === true || raw.finished === true ||
    raw.final === true || rawKind === "final";
  const kind: ProviderEventKind =
    rawKind === "cancelled" || rawKind === "canceled" || raw.cancelled === true
      ? "cancelled"
      : rawKind === "error" ? "error"
      : rawKind === "empty" ? "empty"
      : isFinal ? "final" : "partial";
  const channelRaw = String(raw.channel ?? raw.stream ?? "").toLowerCase();
  return {
    provider: canonicalProvider(str(raw.provider) ?? "unknown"),
    participantId: str(raw.participantId) ?? "unknown",
    generation: num(raw.generation) ?? 0,
    kind,
    channel: channelRaw === "heard" || channelRaw === "input"
      ? "heard"
      : channelRaw === "translated" || channelRaw === "output"
        ? "translated" : "unknown",
    nativeTurnId: str(raw.nativeTurnId) ?? str(raw.turnIdNative) ??
      str(raw.providerTurnId),
    nativeEventId: str(raw.nativeEventId) ?? str(raw.eventId) ??
      str(raw.id),
    turnId: str(raw.turnId),
    utteranceIds: Array.isArray(raw.utteranceIds)
      ? raw.utteranceIds.filter((x): x is string => typeof x === "string")
      : [],
    evidenceClass: (["explicit", "derived", "estimated", "ambiguous",
      "unknown"].includes(String(raw.evidenceClass))
      ? raw.evidenceClass : "unknown") as EvidenceClass,
    basis: normalizeBasis(str(raw.basis) ?? "unspecified") || "unspecified",
    confidence: num(raw.confidence) ?? undefined,
    textLength: Math.max(0, Math.floor(num(raw.textLength) ?? 0)),
    providerMonoMs: num(raw.providerMonoMs) ?? num(raw.providerTimestampMs),
    monoMs: num(raw.monoMs),
    correctionKind: (["recognition-revision", "speaker-self-correction",
      "translation-regeneration"].includes(String(raw.correctionKind))
      ? raw.correctionKind : null) as CorrectionKind | null,
    supersedesNativeEventId: str(raw.supersedesNativeEventId),
    coalescedCount: Math.max(1, Math.floor(num(raw.coalescedCount) ?? 1)),
  };
}

export interface TurnGraphOpts {
  nodeCap?: number;
  edgeCap?: number;
  revisionCap?: number;
  markerCap?: number;
  eventCap?: number;
  renderCap?: number;
  edgeHistoryCap?: number;
  pendingCap?: number;
}

interface RenderRecord {
  revisionId: string | null;
  outputId: string | null;
  listenerId: string;
  generation: number;
  state: RenderState;
  monoMs: number | null;
  history: { seq: number; state: RenderState; monoMs: number | null; count: number }[];
}

type AssociateInput = {
  kind: EdgeKind; fromId: string; toId: string;
  evidenceClass: EvidenceClass; basis: string;
  confidence?: number; provider?: string | null;
  monoMs?: number | null; deterministic?: boolean;
};
type SupersedeInput = {
  newRevisionId: string; oldRevisionId: string;
  correctionKind: CorrectionKind;
  evidenceClass: EvidenceClass; basis: string;
  confidence?: number; deterministic?: boolean;
};

export class TurnGraph {
  private nodes = new Map<string, GraphNode>();
  private edges = new Map<string, GraphEdge>();
  private revisions = new Map<string, RevisionRecord>();
  private renders = new Map<string, RenderRecord>();
  private pendingAssocByNode = new Map<string, AssociateInput[]>();
  private pendingAssocKeys = new Set<string>();
  private pendingAssocCount = 0;
  private pendingSupersedeByKey = new Map<string, SupersedeInput[]>();
  private pendingSupersedeKeys = new Set<string>();
  private pendingSupersedeCount = 0;
  private uncommittedCorrectionKeys = new Set<string>();
  private lastRevisionByTurnChannel = new Map<string, string>();
  private revisionLogIndex = new Map<string, number>();
  private seenNonRevisionEvents = new Set<string>();
  private nativeTurnIndex = new Map<string, string>(); // scope|native -> turnId
  private nativeEventIndex = new Map<string, string>(); // scope|nativeEvent -> revisionId
  private endedScopes = new Set<string>(); // participant|generation|provider
  private markers: { seq: number; kind: string; detail: string }[] = [];
  private eventLog: { op: string; input: Record<string, unknown> }[] = [];
  private seq = 0;
  private utteranceSeq = 0;
  private turnSeq = 0;
  private revisionSeq = 0;
  private outputSeq = 0;
  readonly caps: Required<TurnGraphOpts>;
  // Counters — every rejection/dedup is counted, never silent.
  duplicateAssociationsBlocked = 0;
  duplicateEventsBlocked = 0;
  crossParticipantRejected = 0;
  crossGenerationRejected = 0;
  falseVerifiedBlocked = 0;
  estimatedPromotionsBlocked = 0;
  unsupportedCorrectionsUncommitted = 0;
  rejectedAfterEnd = 0;
  rejectedInvalid = 0;
  overflowNodes = 0;
  overflowEdges = 0;
  overflowRevisions = 0;
  overflowMarkers = 0;
  overflowEvents = 0;
  overflowRenders = 0;
  overflowEdgeHistory = 0;
  overflowPending = 0;
  idCollisionsRejected = 0;
  ghostRendersRejected = 0;
  providerErrorEvents = 0;
  providerEmptyEvents = 0;
  coalescedPartials = 0;
  pendingLineageQueued = 0;
  pendingLineageResolved = 0;
  telemetryGaps = 0;
  /** By construction: history entries are append-only. */
  readonly historyOverwritten = 0;
  readonly unsupportedCorrectionsCommitted = 0;

  constructor(opts: TurnGraphOpts = {}) {
    this.caps = {
      nodeCap: opts.nodeCap ?? 20000,
      edgeCap: opts.edgeCap ?? 40000,
      revisionCap: opts.revisionCap ?? 20000,
      markerCap: opts.markerCap ?? 2000,
      eventCap: opts.eventCap ?? 40000,
      renderCap: opts.renderCap ?? 20000,
      edgeHistoryCap: opts.edgeHistoryCap ?? 64,
      pendingCap: opts.pendingCap ?? 4000,
    };
  }

  private marker(kind: string, detail: string): void {
    if (this.markers.length >= this.caps.markerCap) {
      this.overflowMarkers += 1; return;
    }
    this.markers.push({ seq: ++this.seq, kind, detail });
  }

  /** Returns the log index, or -1 past the cap. Past the cap
   * replay is explicitly NOT faithful (summary/snapshot
   * replayFaithful=false + this marker), never silently so. */
  private log(op: string, input: Record<string, unknown>): number {
    if (this.eventLog.length >= this.caps.eventCap) {
      this.overflowEvents += 1;
      if (this.overflowEvents === 1)
        this.marker("event-log-overflow",
          "replay log capped; replay identity NOT claimed past cap");
      return -1;
    }
    this.eventLog.push({ op, input: JSON.parse(JSON.stringify(input)) });
    return this.eventLog.length - 1;
  }

  private scopeEnded(provider: string | null, participantId: string,
    generation: number): boolean {
    return this.endedScopes.has(
      `${canonicalProvider(provider)}|${participantId}|g${generation}`);
  }
  private rejectAfterEnd(what: string, scope: string): void {
    this.rejectedAfterEnd += 1;
    this.marker("rejected-after-end", `${what}:${scope}`);
  }

  private addNode(node: Omit<GraphNode, "arrivalSeq">): GraphNode | null {
    const provider = node.provider ? canonicalProvider(node.provider) : null;
    const existing = this.nodes.get(node.id);
    if (existing) {
      // ID collision across kind/participant/generation/provider
      // is rejected + counted, never silently merged.
      if (existing.kind !== node.kind ||
          existing.participantId !== node.participantId ||
          existing.generation !== node.generation ||
          (existing.provider && provider &&
            existing.provider !== provider)) {
        this.idCollisionsRejected += 1;
        this.marker("id-collision-rejected",
          `${node.id}:${existing.kind}/${existing.participantId}/g${existing.generation}` +
          `!=${node.kind}/${node.participantId}/g${node.generation}`);
        return null;
      }
      return existing;
    }
    if (this.nodes.size >= this.caps.nodeCap) {
      this.overflowNodes += 1;
      this.marker("node-overflow", node.id);
      return null;
    }
    const full: GraphNode = { ...node, provider, arrivalSeq: ++this.seq };
    this.nodes.set(node.id, full);
    this.retryPendingForNode(node.id);
    return full;
  }

  /** Bounded pending lineage (D6): associations/supersessions
   * whose target is declared later are queued by missing id
   * and retried on declaration; overflow reject-and-mark. */
  private queuePendingAssoc(input: AssociateInput, missingId: string): boolean {
    const key = `${input.kind}|${input.fromId}|${input.toId}|` +
      `${input.evidenceClass}|${normalizeBasis(input.basis)}`;
    if (this.pendingAssocKeys.has(key)) return true;
    if (this.pendingAssocCount >= this.caps.pendingCap) {
      this.overflowPending += 1;
      this.marker("pending-overflow", key);
      return false;
    }
    this.pendingAssocKeys.add(key);
    const list = this.pendingAssocByNode.get(missingId) ?? [];
    list.push(input);
    this.pendingAssocByNode.set(missingId, list);
    this.pendingAssocCount += 1;
    this.pendingLineageQueued += 1;
    return true;
  }
  private queuePendingSupersede(
    input: SupersedeInput, missingKey: string,
  ): boolean {
    const key = `${input.newRevisionId}->${input.oldRevisionId}|` +
      `${input.evidenceClass}|${normalizeBasis(input.basis)}|${input.deterministic}`;
    if (this.pendingSupersedeKeys.has(key)) return true;
    if (this.pendingSupersedeCount >= this.caps.pendingCap) {
      this.overflowPending += 1;
      this.marker("pending-overflow", `supersede:${key}`);
      return false;
    }
    this.pendingSupersedeKeys.add(key);
    const list = this.pendingSupersedeByKey.get(missingKey) ?? [];
    list.push(input);
    this.pendingSupersedeByKey.set(missingKey, list);
    this.pendingSupersedeCount += 1;
    this.pendingLineageQueued += 1;
    return true;
  }
  private retryPendingForNode(nodeId: string): void {
    const assoc = this.pendingAssocByNode.get(nodeId);
    if (assoc) {
      this.pendingAssocByNode.delete(nodeId);
      for (const input of assoc) {
        this.pendingAssocCount -= 1;
        this.pendingAssocKeys.delete(
          `${input.kind}|${input.fromId}|${input.toId}|` +
          `${input.evidenceClass}|${normalizeBasis(input.basis)}`);
        const edge = this.associateInner(input, true);
        if (edge) this.pendingLineageResolved += 1;
        // Null with both nodes present = counted rejection
        // (cross-participant/generation/cap) inside associateInner.
      }
    }
    this.retryPendingSupersede(nodeId);
  }
  private retryPendingSupersede(key: string): void {
    const list = this.pendingSupersedeByKey.get(key);
    if (!list) return;
    this.pendingSupersedeByKey.delete(key);
    for (const input of list) {
      this.pendingSupersedeCount -= 1;
      this.pendingSupersedeKeys.delete(
        `${input.newRevisionId}->${input.oldRevisionId}|` +
        `${input.evidenceClass}|${normalizeBasis(input.basis)}|${input.deterministic}`);
      const r = this.supersedeInner(input, true);
      if (r.committed) this.pendingLineageResolved += 1;
    }
  }

  /** Downgrade non-identity / unbased explicit claims. Returns the
   * class that may actually be recorded. */
  private admissibleClass(
    claimed: EvidenceClass, basisRaw: string, kind: EdgeKind,
  ): { cls: EvidenceClass; downgraded: boolean; basis: string } {
    const basis = normalizeBasis(basisRaw);
    const cap = (max: EvidenceClass) => {
      if (CLASS_RANK[claimed] > CLASS_RANK[max]) {
        this.falseVerifiedBlocked += 1;
        return { cls: max, downgraded: true, basis };
      }
      return { cls: claimed, downgraded: false, basis };
    };
    // Unspecified / empty / invented basis: unknown, uncommitted.
    if (!KNOWN_BASES.has(basis)) return cap("unknown");
    // Ambiguous-window / non-identity: ambiguous, uncommitted —
    // an explicit claim here NEVER becomes committed derived.
    if (AMBIGUOUS_CAP_BASES.has(basis)) return cap("ambiguous");
    // Render evidence can never verify a source/provider edge.
    if (basis === "render-ack" && kind !== "output-to-listener")
      return cap("ambiguous");
    // A supersedes pointer only speaks to supersession edges.
    if (basis === "provider-supersedes-id" &&
        kind !== "revision-supersedes")
      return cap("ambiguous");
    // Explicit without an explicit basis: ambiguous uncommitted,
    // NEVER committed derived (D1) — including code-turn-window.
    if (claimed === "explicit" && !EXPLICIT_BASES.has(basis))
      return cap("ambiguous");
    // Window-estimated code aggregation: derived at most.
    if (basis === "code-turn-window") return cap("derived");
    return { cls: claimed, downgraded: false, basis };
  }

  /**
   * The one association entry point. Validates participant /
   * generation, dedupes repetitions without promotion, appends
   * decision history on genuine resolution.
   */
  associate(input: AssociateInput): GraphEdge | null {
    this.log("associate", input as unknown as Record<string, unknown>);
    return this.associateInner(input);
  }

  /** Append a decision with bounded history: consecutive
   * repetitions coalesce into a count; past the cap the
   * decision is reject-and-marked (overflowEdgeHistory). */
  private appendDecision(edge: GraphEdge, d: Omit<EdgeDecision, "count">): boolean {
    const last = edge.history[edge.history.length - 1];
    if (last && d.outcome === "repetition-deduped" &&
        last.outcome === "repetition-deduped" &&
        last.evidenceClass === d.evidenceClass && last.basis === d.basis) {
      last.count += 1;
      return true;
    }
    if (edge.history.length >= this.caps.edgeHistoryCap) {
      this.overflowEdgeHistory += 1;
      if (this.overflowEdgeHistory === 1)
        this.marker("edge-history-overflow", edge.key);
      return false;
    }
    edge.history.push({ ...d, count: 1 });
    return true;
  }

  private associateInner(
    input: AssociateInput, fromPending = false,
  ): GraphEdge | null {
    const from = this.nodes.get(input.fromId);
    const to = this.nodes.get(input.toId);
    if (!from || !to) {
      // Out-of-order lineage: queue bounded pending, retry when
      // the missing node is declared (D6) — not a silent drop.
      const missing = !from ? input.fromId : input.toId;
      if (!this.queuePendingAssoc(input, missing))
        this.rejectedInvalid += 1;
      else if (fromPending) {
        // Re-queued under the other missing id by queuePendingAssoc.
      }
      return null;
    }
    if (input.kind !== "output-to-listener" &&
        from.participantId !== to.participantId) {
      this.crossParticipantRejected += 1;
      this.marker("cross-participant-rejected",
        `${input.kind}:${input.fromId}->${input.toId}`);
      return null;
    }
    if (from.generation !== to.generation) {
      this.crossGenerationRejected += 1;
      this.marker("cross-generation-rejected",
        `${input.kind}:${input.fromId}->${input.toId}`);
      return null;
    }
    const { cls, downgraded, basis } = this.admissibleClass(
      input.evidenceClass, input.basis, input.kind);
    const confidence = Math.min(
      CONFIDENCE_CAP[cls],
      Math.max(0, input.confidence ?? CONFIDENCE_DEFAULT[cls]));
    const key = `${input.kind}|${input.fromId}|${input.toId}`;
    const existing = this.edges.get(key);
    if (existing) {
      if (CLASS_RANK[cls] > CLASS_RANK[existing.evidenceClass]) {
        // Genuine later resolution: append decision, keep history.
        // If history is capped full, reject-and-mark the
        // resolution rather than overwrite prior decisions.
        if (!this.appendDecision(existing, {
          seq: ++this.seq, evidenceClass: cls, confidence,
          basis, monoMs: input.monoMs ?? null,
          outcome: downgraded ? "downgraded" : "resolved",
        })) return existing;
        existing.evidenceClass = cls;
        existing.confidence = confidence;
        existing.basis = basis;
        existing.verified = cls === "explicit";
        existing.committed = cls !== "ambiguous" && cls !== "unknown";
        if (input.provider)
          existing.provider = canonicalProvider(input.provider);
        return existing;
      }
      // Repetition never promotes (estimated stays estimated).
      this.duplicateAssociationsBlocked += 1;
      if (existing.evidenceClass === "estimated" ||
          existing.evidenceClass === "ambiguous")
        this.estimatedPromotionsBlocked += 1;
      this.appendDecision(existing, {
        seq: ++this.seq, evidenceClass: cls, confidence,
        basis, monoMs: input.monoMs ?? null,
        outcome: "repetition-deduped",
      });
      return existing;
    }
    if (this.edges.size >= this.caps.edgeCap) {
      this.overflowEdges += 1;
      this.marker("edge-overflow", key);
      return null;
    }
    const edge: GraphEdge = {
      key, kind: input.kind, fromId: input.fromId, toId: input.toId,
      evidenceClass: cls, confidence, basis,
      provider: input.provider ? canonicalProvider(input.provider)
        : from.provider ?? to.provider,
      verified: cls === "explicit",
      committed: cls !== "ambiguous" && cls !== "unknown",
      history: [{
        seq: ++this.seq, evidenceClass: cls, confidence,
        basis, monoMs: input.monoMs ?? null,
        outcome: downgraded ? "downgraded" : "created", count: 1,
      }],
    };
    this.edges.set(key, edge);
    return edge;
  }

  declareSpan(input: {
    spanId: string; participantId: string; generation: number;
    provider?: string | null; monoStartMs?: number | null;
    monoEndMs?: number | null;
  }): string | null {
    this.log("declareSpan", input as unknown as Record<string, unknown>);
    if (input.provider && this.scopeEnded(input.provider,
        input.participantId, input.generation) &&
        !this.nodes.has(input.spanId)) {
      this.rejectAfterEnd("declareSpan",
        `${canonicalProvider(input.provider)}|${input.participantId}|g${input.generation}`);
      return null;
    }
    const n = this.addNode({
      id: input.spanId, kind: "source-span",
      participantId: input.participantId, generation: input.generation,
      provider: input.provider ?? null, nativeId: input.spanId,
      monoStartMs: input.monoStartMs ?? null,
      monoEndMs: input.monoEndMs ?? null, state: "captured",
    });
    return n ? n.id : null;
  }

  /** Canonical utterance id is minted here, independent of any
   * buffer/span boundary; caller may supply a stable id. */
  declareUtterance(input: {
    utteranceId?: string; participantId: string; generation: number;
    provider?: string | null; spanIds?: string[];
    evidenceClass?: EvidenceClass; basis?: string; confidence?: number;
    monoStartMs?: number | null; monoEndMs?: number | null;
  }): string | null {
    this.log("declareUtterance", input as unknown as Record<string, unknown>);
    if (input.provider && this.scopeEnded(input.provider,
        input.participantId, input.generation) &&
        !(input.utteranceId && this.nodes.has(input.utteranceId))) {
      this.rejectAfterEnd("declareUtterance",
        `${canonicalProvider(input.provider)}|${input.participantId}|g${input.generation}`);
      return null;
    }
    const id = input.utteranceId ??
      `utt-g${input.generation}-${input.participantId}-${++this.utteranceSeq}`;
    const n = this.addNode({
      id, kind: "utterance", participantId: input.participantId,
      generation: input.generation, provider: input.provider ?? null,
      nativeId: null, monoStartMs: input.monoStartMs ?? null,
      monoEndMs: input.monoEndMs ?? null, state: "declared",
    });
    if (!n) return null;
    for (const spanId of input.spanIds ?? []) {
      this.associateInner({
        kind: "span-in-utterance", fromId: spanId, toId: id,
        evidenceClass: input.evidenceClass ?? "derived",
        basis: input.basis ?? "code-turn-window",
        confidence: input.confidence, provider: input.provider,
      });
    }
    return id;
  }

  declareTurn(input: {
    turnId?: string; nativeTurnId?: string | null;
    participantId: string; generation: number; provider: string;
    utteranceIds?: string[]; evidenceClass?: EvidenceClass;
    basis?: string; confidence?: number;
    monoStartMs?: number | null; monoEndMs?: number | null;
  }): string | null {
    this.log("declareTurn", input as unknown as Record<string, unknown>);
    return this.declareTurnInner(input);
  }

  private declareTurnInner(input: {
    turnId?: string; nativeTurnId?: string | null;
    participantId: string; generation: number; provider: string;
    utteranceIds?: string[]; evidenceClass?: EvidenceClass;
    basis?: string; confidence?: number;
    monoStartMs?: number | null; monoEndMs?: number | null;
  }): string | null {
    const provider = canonicalProvider(input.provider);
    const scope = `${provider}|${input.participantId}|g${input.generation}`;
    let id = input.turnId ?? null;
    if (!id && input.nativeTurnId)
      id = this.nativeTurnIndex.get(`${scope}|${input.nativeTurnId}`) ?? null;
    if (this.endedScopes.has(scope) && !(id && this.nodes.has(id))) {
      this.rejectAfterEnd("declareTurn", scope);
      return null;
    }
    if (id && input.nativeTurnId) {
      const mapped = this.nativeTurnIndex.get(`${scope}|${input.nativeTurnId}`);
      if (mapped && mapped !== id) {
        this.idCollisionsRejected += 1;
        this.marker("id-collision-rejected",
          `native-turn:${scope}|${input.nativeTurnId}:${mapped}!=${id}`);
        return null;
      }
      const existingNode = this.nodes.get(id);
      if (existingNode?.nativeId && existingNode.nativeId !== input.nativeTurnId) {
        this.idCollisionsRejected += 1;
        this.marker("id-collision-rejected",
          `turn-native:${id}:${existingNode.nativeId}!=${input.nativeTurnId}`);
        return null;
      }
    }
    if (!id)
      id = `turn-g${input.generation}-${input.participantId}-${++this.turnSeq}`;
    const n = this.addNode({
      id, kind: "provider-turn", participantId: input.participantId,
      generation: input.generation, provider,
      nativeId: input.nativeTurnId ?? null,
      monoStartMs: input.monoStartMs ?? null,
      monoEndMs: input.monoEndMs ?? null, state: "open",
    });
    if (!n) return null;
    if (input.nativeTurnId && !n.nativeId) n.nativeId = input.nativeTurnId;
    if (input.nativeTurnId)
      this.nativeTurnIndex.set(`${scope}|${input.nativeTurnId}`, id);
    for (const utteranceId of input.utteranceIds ?? []) {
      this.associateInner({
        kind: "utterance-in-turn", fromId: utteranceId, toId: id,
        evidenceClass: input.evidenceClass ?? "unknown",
        basis: input.basis ?? "unspecified",
        confidence: input.confidence, provider,
      });
    }
    return id;
  }

  turnIdForNative(provider: string, participantId: string,
    generation: number, nativeTurnId: string): string | null {
    return this.nativeTurnIndex.get(
      `${canonicalProvider(provider)}|${participantId}|g${generation}|${nativeTurnId}`) ?? null;
  }

  /**
   * Provider event intake. Partials create provisional revisions,
   * finals committed revisions, cancellations cancel the turn's
   * provisional revisions. Duplicate native event ids dedupe.
   * No utterance evidence => the turn stays unlinked (unknown),
   * however close in time a span may be. Arrival order is
   * recorded as arrivalSeq only; speech order is never assumed.
   */
  noteProviderEvent(rawIn: NormalizedProviderEvent): {
    turnId: string | null; revisionId: string | null; duplicate: boolean;
    coalesced?: boolean;
  } {
    const raw: NormalizedProviderEvent = {
      ...rawIn, provider: canonicalProvider(rawIn.provider),
      basis: normalizeBasis(rawIn.basis) || "unspecified",
    };
    const scope = `${raw.provider}|${raw.participantId}|g${raw.generation}`;
    // Partial coalescing (D4): consecutive partials for the same
    // turn/channel with no distinct native event id (page-shaped
    // traffic) fold into the one provisional revision instead
    // of minting a revision+node+edge per interim update. The
    // replay log entry for the creating partial is updated in
    // place (coalescedCount), so replay stays identical and
    // the log stays bounded per turn.
    const knownTurnId = raw.turnId ??
      (raw.nativeTurnId
        ? this.nativeTurnIndex.get(`${scope}|${raw.nativeTurnId}`)
        : undefined);
    if (raw.kind === "partial" && !raw.nativeEventId &&
        !raw.correctionKind && !raw.supersedesNativeEventId &&
        !raw.utteranceIds.length &&
        knownTurnId && !this.endedScopes.has(scope)) {
      const lastId = this.lastRevisionByTurnChannel.get(
        `${knownTurnId}|${raw.channel}`);
      const last = lastId ? this.revisions.get(lastId) : undefined;
      if (last && last.state === "provisional" && !last.nativeEventId &&
          last.provider === raw.provider &&
          last.participantId === raw.participantId &&
          last.generation === raw.generation) {
        last.textLength = raw.textLength;
        last.providerMonoMs = raw.providerMonoMs;
        const h = last.history[last.history.length - 1];
        if (h) h.count = (h.count ?? 1) + 1;
        this.coalescedPartials += 1;
        const logIdx = this.revisionLogIndex.get(last.revisionId);
        if (logIdx !== undefined && this.eventLog[logIdx]) {
          const inp = this.eventLog[logIdx].input;
          inp.textLength = raw.textLength;
          inp.providerMonoMs = raw.providerMonoMs;
          inp.monoMs = raw.monoMs;
          inp.coalescedCount = (Number(inp.coalescedCount) || 1) + 1;
        } else {
          // Creating entry past the log cap: log this partial so
          // overflow is counted/marked, never silent.
          this.log("noteProviderEvent",
            raw as unknown as Record<string, unknown>);
        }
        return { turnId: knownTurnId, revisionId: last.revisionId,
          duplicate: false, coalesced: true };
      }
    }
    const logIndex = this.log("noteProviderEvent",
      raw as unknown as Record<string, unknown>);
    if (raw.nativeEventId &&
        this.nativeEventIndex.has(`${scope}|${raw.nativeEventId}`)) {
      this.duplicateEventsBlocked += 1;
      const revisionId =
        this.nativeEventIndex.get(`${scope}|${raw.nativeEventId}`)!;
      return { turnId: this.revisions.get(revisionId)?.turnId ?? null,
        revisionId, duplicate: true };
    }
    if (raw.nativeEventId &&
        this.seenNonRevisionEvents.has(`${scope}|${raw.nativeEventId}`)) {
      this.duplicateEventsBlocked += 1;
      return { turnId: knownTurnId ?? null, revisionId: null,
        duplicate: true };
    }
    // After End the ended scope is immutable (D2): late events
    // are rejected + counted, INCLUDING an in-flight final for
    // a known turn (explicit decision, documented in header).
    if (this.endedScopes.has(scope)) {
      this.rejectAfterEnd(`provider-event-${raw.kind}`, scope);
      return { turnId: null, revisionId: null, duplicate: false };
    }
    // Error/empty events create NO revision (D3) and no ghost
    // turn; a known turn is marked, the event is counted.
    if (raw.kind === "error" || raw.kind === "empty") {
      if (raw.kind === "error") this.providerErrorEvents += 1;
      else this.providerEmptyEvents += 1;
      this.marker(`provider-${raw.kind}`, scope);
      if (raw.nativeEventId)
        this.seenNonRevisionEvents.add(`${scope}|${raw.nativeEventId}`);
      const turnNode = knownTurnId ? this.nodes.get(knownTurnId) : undefined;
      if (turnNode && turnNode.state === "open")
        turnNode.state = raw.kind;
      return { turnId: knownTurnId ?? null, revisionId: null,
        duplicate: false };
    }
    const turnId = this.declareTurnInner({
      turnId: raw.turnId ?? undefined,
      nativeTurnId: raw.nativeTurnId,
      participantId: raw.participantId, generation: raw.generation,
      provider: raw.provider, utteranceIds: raw.utteranceIds,
      evidenceClass: raw.evidenceClass, basis: raw.basis,
      confidence: raw.confidence,
    });
    if (!turnId) return { turnId: null, revisionId: null, duplicate: false };
    const turnNode = this.nodes.get(turnId)!;
    if (raw.kind === "cancelled") {
      turnNode.state = "cancelled";
      for (const rev of this.revisions.values()) {
        if (rev.turnId === turnId && rev.state === "provisional")
          this.transitionRevision(rev, "cancelled", "provider-cancelled");
      }
    } else if (raw.kind === "final" && turnNode.state === "open") {
      turnNode.state = "final";
    }
    if (this.revisions.size >= this.caps.revisionCap) {
      this.overflowRevisions += 1;
      this.marker("revision-overflow", turnId);
      return { turnId, revisionId: null, duplicate: false };
    }
    const revisionId =
      `rev-g${raw.generation}-${raw.participantId}-${++this.revisionSeq}`;
    const state: RevisionState = raw.kind === "partial"
      ? "provisional"
      : raw.kind === "cancelled" ? "cancelled" : "committed";
    const coalescedCount = Math.max(1, raw.coalescedCount ?? 1);
    if (coalescedCount > 1) this.coalescedPartials += coalescedCount - 1;
    const rev: RevisionRecord = {
      revisionId, turnId, participantId: raw.participantId,
      generation: raw.generation, provider: raw.provider,
      channel: raw.channel, state,
      correctionKind: raw.correctionKind,
      supersedesRevisionId: null,
      nativeEventId: raw.nativeEventId,
      textLength: raw.textLength,
      providerMonoMs: raw.providerMonoMs,
      arrivalSeq: ++this.seq,
      history: [{ seq: this.seq, from: "none", to: state,
        reason: `provider-${raw.kind}`, count: coalescedCount }],
    };
    this.revisions.set(revisionId, rev);
    this.lastRevisionByTurnChannel.set(
      `${turnId}|${raw.channel}`, revisionId);
    if (logIndex >= 0) this.revisionLogIndex.set(revisionId, logIndex);
    this.addNode({
      id: revisionId, kind: "revision",
      participantId: raw.participantId, generation: raw.generation,
      provider: raw.provider, nativeId: raw.nativeEventId,
      monoStartMs: raw.providerMonoMs, monoEndMs: raw.providerMonoMs,
      state,
    });
    this.associateInner({
      kind: "turn-has-revision", fromId: turnId, toId: revisionId,
      evidenceClass: raw.nativeTurnId || raw.turnId ? "explicit" : "derived",
      basis: raw.nativeTurnId ? "provider-native-id" : "code-turn-id",
      provider: raw.provider, monoMs: raw.monoMs,
    });
    if (raw.nativeEventId)
      this.nativeEventIndex.set(`${scope}|${raw.nativeEventId}`, revisionId);
    // Pending lineage: a supersession queued earlier may target
    // this revision by native event id or revision id (D6).
    if (raw.nativeEventId)
      this.retryPendingSupersede(`native:${scope}|${raw.nativeEventId}`);
    this.retryPendingSupersede(revisionId);
    // Explicit supersession pointer from the provider. If the
    // target is not declared yet, queue bounded pending (D6).
    if (raw.supersedesNativeEventId) {
      const oldId = this.nativeEventIndex.get(
        `${scope}|${raw.supersedesNativeEventId}`);
      if (oldId && oldId !== revisionId) {
        this.supersedeInner({
          newRevisionId: revisionId, oldRevisionId: oldId,
          correctionKind: raw.correctionKind ?? "recognition-revision",
          evidenceClass: "explicit", basis: "provider-supersedes-id",
        });
      } else if (!oldId) {
        this.marker("supersedes-target-pending",
          raw.supersedesNativeEventId);
        this.queuePendingSupersede({
          newRevisionId: revisionId,
          oldRevisionId: `native:${scope}|${raw.supersedesNativeEventId}`,
          correctionKind: raw.correctionKind ?? "recognition-revision",
          evidenceClass: "explicit", basis: "provider-supersedes-id",
        }, `native:${scope}|${raw.supersedesNativeEventId}`);
      }
    }
    return { turnId, revisionId, duplicate: false };
  }

  private transitionRevision(
    rev: RevisionRecord, to: RevisionState, reason: string,
  ): void {
    if (rev.state === to) return;
    rev.history.push({ seq: ++this.seq, from: rev.state, to, reason });
    rev.state = to;
    const node = this.nodes.get(rev.revisionId);
    if (node) node.state = to;
  }

  /** Commit a provisional revision (final arrived for it). */
  commitRevision(revisionId: string): boolean {
    this.log("commitRevision", { revisionId });
    const rev = this.revisions.get(revisionId);
    if (!rev || rev.state !== "provisional") return false;
    if (this.scopeEnded(rev.provider, rev.participantId, rev.generation)) {
      this.rejectAfterEnd("commitRevision", revisionId);
      return false;
    }
    this.transitionRevision(rev, "committed", "final");
    return true;
  }

  /**
   * Correction / supersession. Commits ONLY on explicit or
   * deterministic-derived evidence; ambiguous/estimated/unknown
   * (or non-identity bases) leave an uncommitted candidate edge
   * and the old revision untouched. Never cancels/replays
   * anything — per-listener state is derived, action is R5.
   */
  supersede(input: SupersedeInput): { committed: boolean; pending?: boolean } {
    this.log("supersede", input as unknown as Record<string, unknown>);
    return this.supersedeInner(input);
  }

  private resolveRevisionRef(ref: string): string {
    // Pending provider supersession placeholder: native:<scope>|<eventId>
    if (ref.startsWith("native:"))
      return this.nativeEventIndex.get(ref.slice("native:".length)) ?? ref;
    return ref;
  }

  private supersedeInner(
    inputIn: SupersedeInput, fromPending = false,
  ): { committed: boolean; pending?: boolean } {
    const input: SupersedeInput = {
      ...inputIn,
      newRevisionId: this.resolveRevisionRef(inputIn.newRevisionId),
      oldRevisionId: this.resolveRevisionRef(inputIn.oldRevisionId),
      basis: normalizeBasis(inputIn.basis),
    };
    const next = this.revisions.get(input.newRevisionId);
    const prev = this.revisions.get(input.oldRevisionId);
    if (!next || !prev) {
      // Out-of-order lineage (D6): queue bounded pending keyed
      // by the missing revision/native ref; retried on declare.
      const missing = !next ? inputIn.newRevisionId : inputIn.oldRevisionId;
      if (this.queuePendingSupersede(inputIn, missing))
        return { committed: false, pending: true };
      this.rejectedInvalid += 1;
      return { committed: false };
    }
    if (next.revisionId === prev.revisionId) {
      this.rejectedInvalid += 1;
      return { committed: false };
    }
    if (this.scopeEnded(next.provider, next.participantId, next.generation) ||
        this.scopeEnded(prev.provider, prev.participantId, prev.generation)) {
      this.rejectAfterEnd("supersede",
        `${input.newRevisionId}->${input.oldRevisionId}`);
      return { committed: false };
    }
    const edge = this.associateInner({
      kind: "revision-supersedes",
      fromId: input.newRevisionId, toId: input.oldRevisionId,
      evidenceClass: input.evidenceClass, basis: input.basis,
      confidence: input.confidence, provider: next.provider,
    });
    if (!edge) {
      // Edge queued pending (node not yet declared) or rejected
      // counted inside associateInner; queue the correction so
      // the state transition is retried, not lost (D6).
      if (!this.nodes.has(input.newRevisionId) ||
          !this.nodes.has(input.oldRevisionId)) {
        const missing = !this.nodes.has(input.newRevisionId)
          ? input.newRevisionId : input.oldRevisionId;
        if (this.queuePendingSupersede(input, missing))
          return { committed: false, pending: true };
      }
      return { committed: false };
    }
    // Admissibility checks the BASIS, not just class +
    // deterministic (D1): explicit needs an explicit basis;
    // deterministic-derived needs a deterministic basis
    // (code-turn-window / ambiguous-window / unspecified /
    // invented never commit, deterministic flag or not).
    const basis = edge.basis;
    const admissible =
      (edge.evidenceClass === "explicit" &&
        EXPLICIT_BASES.has(basis) && basis !== "render-ack") ||
      (edge.evidenceClass === "derived" &&
        input.deterministic === true && DETERMINISTIC_BASES.has(basis));
    // A cancelled revision supersedes nothing; a provisional
    // revision cannot supersede a committed one (D8); a
    // cancelled revision cannot be superseded.
    const stateAdmissible = next.state !== "cancelled" &&
      prev.state !== "cancelled" &&
      !(next.state === "provisional" && prev.state === "committed") &&
      !(next.state === "provisional" && prev.state === "superseded");
    if (!admissible || !stateAdmissible) {
      this.unsupportedCorrectionsUncommitted += 1;
      this.uncommittedCorrectionKeys.add(edge.key);
      this.marker("correction-uncommitted",
        `${input.correctionKind}:${input.newRevisionId}->${input.oldRevisionId}:` +
        `${edge.evidenceClass}/${basis}/${next.state}->${prev.state}`);
      return { committed: false };
    }
    next.correctionKind = input.correctionKind;
    next.supersedesRevisionId = input.oldRevisionId;
    this.uncommittedCorrectionKeys.delete(edge.key);
    if (prev.state !== "superseded")
      this.transitionRevision(prev, "superseded",
        `${input.correctionKind}:${input.newRevisionId}`);
    void fromPending;
    return { committed: true };
  }

  /** Output segment: many revisions/turns/utterances may combine
   * into one output; one output may go to many listeners. */
  declareOutput(input: {
    outputId?: string; participantId: string; generation: number;
    provider: string; revisionIds?: string[]; turnIds?: string[];
    utteranceIds?: string[]; listenerIds?: string[];
    evidenceClass?: EvidenceClass; basis?: string; confidence?: number;
  }): string | null {
    this.log("declareOutput", input as unknown as Record<string, unknown>);
    const provider = canonicalProvider(input.provider);
    if (this.scopeEnded(provider, input.participantId, input.generation) &&
        !(input.outputId && this.nodes.has(input.outputId))) {
      this.rejectAfterEnd("declareOutput",
        `${provider}|${input.participantId}|g${input.generation}`);
      return null;
    }
    const id = input.outputId ??
      `out-g${input.generation}-${input.participantId}-${++this.outputSeq}`;
    const n = this.addNode({
      id, kind: "output-segment", participantId: input.participantId,
      generation: input.generation, provider,
      nativeId: input.outputId ?? null,
      monoStartMs: null, monoEndMs: null, state: "declared",
    });
    if (!n) return null;
    const cls = input.evidenceClass ?? "derived";
    const basis = input.basis ?? "code-turn-id";
    for (const revisionId of input.revisionIds ?? [])
      this.associateInner({ kind: "revision-in-output",
        fromId: revisionId, toId: id, evidenceClass: cls, basis,
        confidence: input.confidence, provider });
    for (const turnId of input.turnIds ?? [])
      this.associateInner({ kind: "turn-in-output",
        fromId: turnId, toId: id, evidenceClass: cls, basis,
        confidence: input.confidence, provider });
    for (const utteranceId of input.utteranceIds ?? [])
      this.associateInner({ kind: "utterance-in-output",
        fromId: utteranceId, toId: id, evidenceClass: cls, basis,
        confidence: input.confidence, provider });
    for (const listenerId of input.listenerIds ?? [])
      this.declareListenerEdge(id, listenerId, input.generation,
        provider);
    return id;
  }

  /** Listener nodes are PER-GENERATION (D7): a reconnect in a
   * new generation gets its own listener node, so its
   * output->listener edges work instead of colliding with /
   * cross-linking the dead generation's listener. */
  listenerNodeId(listenerId: string, generation: number): string {
    return `listener:g${generation}:${listenerId}`;
  }

  private declareListenerEdge(outputId: string, listenerId: string,
    generation: number, provider: string): void {
    const lid = this.listenerNodeId(listenerId, generation);
    const n = this.addNode({
      id: lid, kind: "listener", participantId: listenerId,
      generation, provider: null, nativeId: listenerId,
      monoStartMs: null, monoEndMs: null, state: "declared",
    });
    if (!n) return;
    this.associateInner({
      kind: "output-to-listener", fromId: outputId, toId: lid,
      evidenceClass: "derived", basis: "code-turn-id", provider,
    });
  }

  /**
   * Render evidence for one listener. Recorded on its own
   * record/edge; it NEVER upgrades any source/provider edge.
   * Newer revisions never erase this record. Ghost renders
   * (unknown output/revision, or revision not in the output)
   * are rejected + counted and never yield graph-rendered;
   * partial render never upgrades output->listener to
   * explicit/verified — only a full graph-rendered ack does.
   */
  noteRender(input: {
    outputId?: string | null; revisionId?: string | null;
    listenerId: string; state: RenderState; monoMs?: number | null;
    generation?: number; provider?: string | null;
  }): void {
    this.log("noteRender", input as unknown as Record<string, unknown>);
    const out = input.outputId ? this.nodes.get(input.outputId) : undefined;
    const rev = input.revisionId
      ? this.revisions.get(input.revisionId) : undefined;
    const ghost =
      (!input.outputId && !input.revisionId) ||
      (input.outputId != null && (!out || out.kind !== "output-segment")) ||
      (input.revisionId != null && !rev) ||
      (input.outputId != null && input.revisionId != null && !!out && !!rev &&
        !this.edges.has(
          `revision-in-output|${input.revisionId}|${input.outputId}`));
    if (ghost) {
      this.ghostRendersRejected += 1;
      this.marker("ghost-render-rejected",
        `${input.outputId ?? "-"}|${input.revisionId ?? "-"}|${input.listenerId}`);
      return;
    }
    const generation = input.generation ?? out?.generation ??
      rev?.generation ?? 0;
    if ((out && this.scopeEnded(out.provider, out.participantId,
          out.generation)) ||
        (rev && this.scopeEnded(rev.provider, rev.participantId,
          rev.generation))) {
      this.rejectAfterEnd("noteRender",
        input.outputId ?? input.revisionId ?? "");
      return;
    }
    const key = `${generation}|${input.revisionId ?? ""}|` +
      `${input.outputId ?? ""}|${input.listenerId}`;
    let rec = this.renders.get(key);
    if (!rec) {
      if (this.renders.size >= this.caps.renderCap) {
        this.overflowRenders += 1;
        if (this.overflowRenders === 1)
          this.marker("render-overflow", key);
        return;
      }
      rec = { revisionId: input.revisionId ?? null,
        outputId: input.outputId ?? null, listenerId: input.listenerId,
        generation, state: input.state,
        monoMs: input.monoMs ?? null, history: [] };
      this.renders.set(key, rec);
    }
    // Rendered evidence is monotonic: a later weaker signal does
    // not erase a graph-rendered record.
    const rank: Record<RenderState, number> = {
      unknown: 0, pending: 1, cancelled: 2, partial: 3, "graph-rendered": 4,
    };
    if (rank[input.state] >= rank[rec.state] || rec.state === "pending")
      rec.state = input.state;
    rec.monoMs = input.monoMs ?? rec.monoMs;
    const lastH = rec.history[rec.history.length - 1];
    if (lastH && lastH.state === input.state) lastH.count += 1;
    else if (rec.history.length >= this.caps.edgeHistoryCap) {
      this.overflowEdgeHistory += 1;
      if (this.overflowEdgeHistory === 1)
        this.marker("edge-history-overflow", `render:${key}`);
    } else {
      rec.history.push({ seq: ++this.seq, state: input.state,
        monoMs: input.monoMs ?? null, count: 1 });
    }
    if (input.outputId && out) {
      this.declareListenerEdge(input.outputId, input.listenerId,
        generation, input.provider ?? out.provider ?? "unknown");
      if (input.state === "graph-rendered") {
        // Verified render lives ONLY on output->listener, and
        // only on a full render ack — partial stays derived.
        this.associateInner({
          kind: "output-to-listener", fromId: input.outputId,
          toId: this.listenerNodeId(input.listenerId, generation),
          evidenceClass: "explicit", basis: "render-ack",
          provider: input.provider ?? out.provider,
          monoMs: input.monoMs,
        });
      }
    }
  }

  /** Ambiguous candidate set: edges recorded as ambiguous,
   * uncommitted — never silently resolved to the nearest. */
  declareAmbiguous(input: {
    kind: EdgeKind; fromId: string; candidateToIds: string[];
    basis: string; provider?: string | null;
  }): number {
    this.log("declareAmbiguous", input as unknown as Record<string, unknown>);
    let n = 0;
    for (const toId of input.candidateToIds) {
      if (this.associateInner({ kind: input.kind, fromId: input.fromId,
        toId, evidenceClass: "ambiguous", basis: input.basis,
        provider: input.provider })) n += 1;
    }
    return n;
  }

  noteLifecycle(input: {
    kind: "end" | "reconnect" | "cancel" | "telemetry-gap";
    participantId: string; generation: number; provider: string;
    detail?: string;
  }): void {
    this.log("noteLifecycle", input as unknown as Record<string, unknown>);
    const scope = `${canonicalProvider(input.provider)}|${input.participantId}|g${input.generation}`;
    if (input.kind === "end") this.endedScopes.add(scope);
    if (input.kind === "telemetry-gap") this.telemetryGaps += 1;
    this.marker(`lifecycle-${input.kind}`,
      `${scope}${input.detail ? `:${input.detail}` : ""}`);
  }

  // ---- read side -------------------------------------------------

  node(id: string): GraphNode | null {
    const n = this.nodes.get(id);
    return n ? { ...n } : null;
  }
  edge(kind: EdgeKind, fromId: string, toId: string): GraphEdge | null {
    const e = this.edges.get(`${kind}|${fromId}|${toId}`);
    return e ? { ...e, history: e.history.map((h) => ({ ...h })) } : null;
  }
  revision(id: string): RevisionRecord | null {
    const r = this.revisions.get(id);
    return r ? { ...r, history: r.history.map((h) => ({ ...h })) } : null;
  }
  allEdges(): GraphEdge[] {
    return [...this.edges.values()]
      .map((e) => ({ ...e, history: e.history.map((h) => ({ ...h })) }));
  }
  allNodes(): GraphNode[] {
    return [...this.nodes.values()].map((n) => ({ ...n }));
  }
  allRevisions(): RevisionRecord[] {
    return [...this.revisions.values()]
      .map((r) => ({ ...r, history: r.history.map((h) => ({ ...h })) }));
  }

  private renderFor(revisionId: string, listenerId: string): RenderRecord | null {
    let best: RenderRecord | null = null;
    const outputs = new Set<string>();
    for (const e of this.edges.values())
      if (e.kind === "revision-in-output" && e.fromId === revisionId)
        outputs.add(e.toId);
    const rev = this.revisions.get(revisionId);
    const rank: Record<RenderState, number> = {
      unknown: 0, pending: 1, cancelled: 2, partial: 3, "graph-rendered": 4,
    };
    for (const rec of this.renders.values()) {
      if (rec.listenerId !== listenerId) continue;
      if (rev && rec.generation !== rev.generation) continue;
      if (rec.revisionId === revisionId ||
          (rec.outputId && outputs.has(rec.outputId))) {
        if (!best || rank[rec.state] > rank[best.state]) best = rec;
      }
    }
    return best;
  }

  listenerState(revisionId: string, listenerId: string): ListenerRevisionState {
    const rev = this.revisions.get(revisionId);
    if (!rev) return "unresolved";
    const rec = this.renderFor(revisionId, listenerId);
    const rendered = rec?.state === "graph-rendered";
    const partial = rec?.state === "partial";
    if (rev.state === "superseded") {
      if (rendered) return "correction-required";
      if (partial) return "superseded-after-partial";
      return "superseded-before-render";
    }
    if (rendered) return "graph-rendered";
    if (partial) return "pending";
    const hasOutput = [...this.edges.values()].some(
      (e) => e.kind === "revision-in-output" && e.fromId === revisionId);
    return hasOutput || rec ? "pending" : "unresolved";
  }

  /** Coverage by evidence class per path (canonical provider).
   * Class counts sum EXACTLY to totalEdges; unlinked turns/
   * utterances are reported separately, never folded into the
   * unknown class count (D8 arithmetic). No minimum verified %. */
  coverageByPath(): Record<string, {
    edgesByClass: Record<EvidenceClass, number>;
    turns: number; unlinkedTurns: number;
    utterances: number; unlinkedUtterances: number;
    verifiedEdges: number; totalEdges: number;
  }> {
    const out: Record<string, ReturnType<TurnGraph["coverageByPath"]>[string]> = {};
    const ensure = (path: string) => (out[path] ??= {
      edgesByClass: { explicit: 0, derived: 0, estimated: 0,
        ambiguous: 0, unknown: 0 },
      turns: 0, unlinkedTurns: 0, utterances: 0,
      unlinkedUtterances: 0, verifiedEdges: 0, totalEdges: 0,
    });
    for (const e of this.edges.values()) {
      const c = ensure(e.provider ?? "unknown");
      c.edgesByClass[e.evidenceClass] += 1;
      c.totalEdges += 1;
      if (e.verified) c.verifiedEdges += 1;
    }
    const linkedTurns = new Set<string>();
    const linkedUtterances = new Set<string>();
    for (const e of this.edges.values()) {
      if (e.kind === "utterance-in-turn" && e.committed) {
        linkedTurns.add(e.toId); linkedUtterances.add(e.fromId);
      }
    }
    for (const n of this.nodes.values()) {
      if (n.kind === "provider-turn") {
        const c = ensure(n.provider ?? "unknown");
        c.turns += 1;
        if (!linkedTurns.has(n.id)) c.unlinkedTurns += 1;
      } else if (n.kind === "utterance") {
        const c = ensure(n.provider ?? "unknown");
        c.utterances += 1;
        if (!linkedUtterances.has(n.id)) c.unlinkedUtterances += 1;
      }
    }
    return out;
  }

  gaps(): {
    unlinkedTurns: string[]; unlinkedUtterances: string[];
    spansWithoutUtterance: string[]; revisionsWithoutOutput: string[];
    ambiguousEdges: string[]; uncommittedCorrections: string[];
  } {
    const committed = (kind: EdgeKind, from?: string, to?: string) =>
      [...this.edges.values()].some((e) => e.kind === kind && e.committed &&
        (from === undefined || e.fromId === from) &&
        (to === undefined || e.toId === to));
    const nodes = [...this.nodes.values()];
    return {
      unlinkedTurns: nodes.filter((n) => n.kind === "provider-turn" &&
        !committed("utterance-in-turn", undefined, n.id)).map((n) => n.id),
      unlinkedUtterances: nodes.filter((n) => n.kind === "utterance" &&
        !committed("utterance-in-turn", n.id)).map((n) => n.id),
      spansWithoutUtterance: nodes.filter((n) => n.kind === "source-span" &&
        !committed("span-in-utterance", n.id)).map((n) => n.id),
      revisionsWithoutOutput: [...this.revisions.values()]
        .filter((r) => !committed("revision-in-output", r.revisionId))
        .map((r) => r.revisionId),
      ambiguousEdges: [...this.edges.values()]
        .filter((e) => e.evidenceClass === "ambiguous").map((e) => e.key),
      // Tracked at decision time (estimated edges are committed
      // as edges yet uncommitted as corrections — D8).
      uncommittedCorrections: [...this.uncommittedCorrectionKeys],
    };
  }

  summary(): Record<string, unknown> {
    const byKind: Record<string, number> = {};
    for (const n of this.nodes.values())
      byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;
    const byClass: Record<EvidenceClass, number> = {
      explicit: 0, derived: 0, estimated: 0, ambiguous: 0, unknown: 0,
    };
    for (const e of this.edges.values()) byClass[e.evidenceClass] += 1;
    const revByState: Record<string, number> = {};
    for (const r of this.revisions.values())
      revByState[r.state] = (revByState[r.state] ?? 0) + 1;
    const g = this.gaps();
    return {
      nodes: this.nodes.size, nodesByKind: byKind,
      edges: this.edges.size, edgesByClass: byClass,
      verifiedEdges: [...this.edges.values()].filter((e) => e.verified).length,
      revisions: this.revisions.size, revisionsByState: revByState,
      renders: this.renders.size,
      unlinkedTurns: g.unlinkedTurns.length,
      unlinkedUtterances: g.unlinkedUtterances.length,
      ambiguousEdges: g.ambiguousEdges.length,
      // Reported from the decision counter (D8), not derived
      // from edge committed flags.
      uncommittedCorrections: this.unsupportedCorrectionsUncommitted,
      duplicateAssociationsBlocked: this.duplicateAssociationsBlocked,
      duplicateEventsBlocked: this.duplicateEventsBlocked,
      crossParticipantRejected: this.crossParticipantRejected,
      crossGenerationRejected: this.crossGenerationRejected,
      falseVerifiedBlocked: this.falseVerifiedBlocked,
      estimatedPromotionsBlocked: this.estimatedPromotionsBlocked,
      unsupportedCorrectionsUncommitted:
        this.unsupportedCorrectionsUncommitted,
      unsupportedCorrectionsCommitted: this.unsupportedCorrectionsCommitted,
      historyOverwritten: this.historyOverwritten,
      rejectedAfterEnd: this.rejectedAfterEnd,
      rejectedInvalid: this.rejectedInvalid,
      idCollisionsRejected: this.idCollisionsRejected,
      ghostRendersRejected: this.ghostRendersRejected,
      providerErrorEvents: this.providerErrorEvents,
      providerEmptyEvents: this.providerEmptyEvents,
      coalescedPartials: this.coalescedPartials,
      pendingLineage: this.pendingAssocCount + this.pendingSupersedeCount,
      pendingLineageQueued: this.pendingLineageQueued,
      pendingLineageResolved: this.pendingLineageResolved,
      telemetryGaps: this.telemetryGaps,
      // Replay identity claimed only within the event-log cap.
      replayFaithful: this.overflowEvents === 0,
      loggedEvents: this.eventLog.length,
      overflow: {
        nodes: this.overflowNodes, edges: this.overflowEdges,
        revisions: this.overflowRevisions,
        markers: this.overflowMarkers, events: this.overflowEvents,
        renders: this.overflowRenders,
        edgeHistory: this.overflowEdgeHistory,
        pending: this.overflowPending,
      },
      caps: { ...this.caps },
      audioRetained: false, textRetained: false,
      claim: "association-evidence-not-semantic-ground-truth",
    };
  }

  snapshot(cap = 500): Record<string, unknown> {
    const listenerStates: Record<string, string> = {};
    const listeners = [...new Set([...this.nodes.values()]
      .filter((n) => n.kind === "listener").map((n) => n.participantId))];
    for (const rev of [...this.revisions.values()].slice(-cap))
      for (const l of listeners)
        listenerStates[`${rev.revisionId}@${l}`] =
          this.listenerState(rev.revisionId, l);
    return {
      summary: this.summary(),
      replay: {
        faithful: this.overflowEvents === 0,
        loggedEvents: this.eventLog.length,
        overflowEvents: this.overflowEvents,
        scope: this.overflowEvents === 0
          ? "replay-identical-within-event-cap"
          : "NOT-replay-faithful-past-event-cap",
      },
      coverageByPath: this.coverageByPath(),
      gaps: this.gaps(),
      nodes: this.allNodes().slice(-cap),
      edges: this.allEdges().slice(-cap),
      revisions: this.allRevisions().slice(-cap),
      listenerStates,
      markers: this.markers.slice(-cap).map((m) => ({ ...m })),
    };
  }

  /** Deterministic export of the accepted-input log for replay.
   * Identity is claimed only when exportLogMeta().faithful. */
  exportLog(): { op: string; input: Record<string, unknown> }[] {
    return JSON.parse(JSON.stringify(this.eventLog));
  }
  exportLogMeta(): {
    faithful: boolean; loggedEvents: number; overflowEvents: number;
    caps: Required<TurnGraphOpts>; scope: string;
  } {
    return {
      faithful: this.overflowEvents === 0,
      loggedEvents: this.eventLog.length,
      overflowEvents: this.overflowEvents,
      caps: { ...this.caps },
      scope: this.overflowEvents === 0
        ? "replay-identical-within-event-cap"
        : "NOT-replay-faithful-past-event-cap",
    };
  }
}

/** Replay an exported log into a fresh graph. Deterministic
 * WITHIN the event-log cap (exportLogMeta().faithful, same caps
 * passed via opts): same log => identical snapshot. Past the
 * cap the source snapshot marks replayFaithful=false — the
 * mismatch is explicit, never silent (D5). */
export function replayTurnGraph(
  log: { op: string; input: Record<string, unknown> }[],
  opts: TurnGraphOpts = {},
): TurnGraph {
  const g = new TurnGraph(opts);
  for (const { op, input } of log) {
    const anyG = g as unknown as Record<string, (i: unknown) => unknown>;
    if (typeof anyG[op] === "function") anyG[op](input);
  }
  return g;
}
