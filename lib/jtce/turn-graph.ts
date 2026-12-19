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
 *  - Bounded memory: node/edge/revision/history/marker/event
 *    caps reject-and-mark on overflow, never silent loss.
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
  history: { seq: number; from: string; to: string; reason: string }[];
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
    provider: str(raw.provider) ?? "unknown",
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
    basis: str(raw.basis) ?? "unspecified",
    confidence: num(raw.confidence) ?? undefined,
    textLength: Math.max(0, Math.floor(num(raw.textLength) ?? 0)),
    providerMonoMs: num(raw.providerMonoMs) ?? num(raw.providerTimestampMs),
    monoMs: num(raw.monoMs),
    correctionKind: (["recognition-revision", "speaker-self-correction",
      "translation-regeneration"].includes(String(raw.correctionKind))
      ? raw.correctionKind : null) as CorrectionKind | null,
    supersedesNativeEventId: str(raw.supersedesNativeEventId),
  };
}

export interface TurnGraphOpts {
  nodeCap?: number;
  edgeCap?: number;
  revisionCap?: number;
  markerCap?: number;
  eventCap?: number;
}

interface RenderRecord {
  revisionId: string | null;
  outputId: string | null;
  listenerId: string;
  state: RenderState;
  monoMs: number | null;
  history: { seq: number; state: RenderState; monoMs: number | null }[];
}

export class TurnGraph {
  private nodes = new Map<string, GraphNode>();
  private edges = new Map<string, GraphEdge>();
  private revisions = new Map<string, RevisionRecord>();
  private renders = new Map<string, RenderRecord>();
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
    };
  }

  private marker(kind: string, detail: string): void {
    if (this.markers.length >= this.caps.markerCap) {
      this.overflowMarkers += 1; return;
    }
    this.markers.push({ seq: ++this.seq, kind, detail });
  }

  private log(op: string, input: Record<string, unknown>): void {
    if (this.eventLog.length >= this.caps.eventCap) {
      this.overflowEvents += 1;
      if (this.overflowEvents === 1)
        this.marker("event-log-overflow", "replay log capped; graph state still bounded");
      return;
    }
    this.eventLog.push({ op, input: JSON.parse(JSON.stringify(input)) });
  }

  private addNode(node: Omit<GraphNode, "arrivalSeq">): GraphNode | null {
    const existing = this.nodes.get(node.id);
    if (existing) return existing;
    if (this.nodes.size >= this.caps.nodeCap) {
      this.overflowNodes += 1;
      this.marker("node-overflow", node.id);
      return null;
    }
    const full: GraphNode = { ...node, arrivalSeq: ++this.seq };
    this.nodes.set(node.id, full);
    return full;
  }

  /** Downgrade non-identity / unbased explicit claims. Returns the
   * class that may actually be recorded. */
  private admissibleClass(
    claimed: EvidenceClass, basis: string, kind: EdgeKind,
  ): { cls: EvidenceClass; downgraded: boolean } {
    if (NON_IDENTITY_BASES.has(basis) &&
        CLASS_RANK[claimed] > CLASS_RANK.ambiguous) {
      this.falseVerifiedBlocked += 1;
      return { cls: "ambiguous", downgraded: true };
    }
    if (claimed === "explicit" && !EXPLICIT_BASES.has(basis)) {
      this.falseVerifiedBlocked += 1;
      return { cls: "derived", downgraded: true };
    }
    if (basis === "render-ack" && kind !== "output-to-listener") {
      // Render evidence can never verify a source/provider edge.
      this.falseVerifiedBlocked += 1;
      return { cls: "ambiguous", downgraded: true };
    }
    return { cls: claimed, downgraded: false };
  }

  /**
   * The one association entry point. Validates participant /
   * generation, dedupes repetitions without promotion, appends
   * decision history on genuine resolution.
   */
  associate(input: {
    kind: EdgeKind; fromId: string; toId: string;
    evidenceClass: EvidenceClass; basis: string;
    confidence?: number; provider?: string | null;
    monoMs?: number | null; deterministic?: boolean;
  }): GraphEdge | null {
    this.log("associate", input as unknown as Record<string, unknown>);
    return this.associateInner(input);
  }

  private associateInner(input: {
    kind: EdgeKind; fromId: string; toId: string;
    evidenceClass: EvidenceClass; basis: string;
    confidence?: number; provider?: string | null;
    monoMs?: number | null; deterministic?: boolean;
  }): GraphEdge | null {
    const from = this.nodes.get(input.fromId);
    const to = this.nodes.get(input.toId);
    if (!from || !to) {
      this.rejectedInvalid += 1;
      this.marker("associate-unknown-node", `${input.fromId}->${input.toId}`);
      return null;
    }
    // Cross-participant / cross-generation are hard rejects,
    // except output->listener (listener differs by definition)
    // and revision-supersedes within same speaker (checked same).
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
    const { cls, downgraded } = this.admissibleClass(
      input.evidenceClass, input.basis, input.kind);
    const confidence = Math.min(
      CONFIDENCE_CAP[cls],
      Math.max(0, input.confidence ?? CONFIDENCE_DEFAULT[cls]));
    const key = `${input.kind}|${input.fromId}|${input.toId}`;
    const existing = this.edges.get(key);
    if (existing) {
      if (CLASS_RANK[cls] > CLASS_RANK[existing.evidenceClass]) {
        // Genuine later resolution: append decision, keep history.
        existing.history.push({
          seq: ++this.seq, evidenceClass: cls, confidence,
          basis: input.basis, monoMs: input.monoMs ?? null,
          outcome: downgraded ? "downgraded" : "resolved",
        });
        existing.evidenceClass = cls;
        existing.confidence = confidence;
        existing.basis = input.basis;
        existing.verified = cls === "explicit";
        existing.committed = cls !== "ambiguous" && cls !== "unknown";
        if (input.provider) existing.provider = input.provider;
        return existing;
      }
      // Repetition never promotes (estimated stays estimated).
      this.duplicateAssociationsBlocked += 1;
      if (existing.evidenceClass === "estimated" ||
          existing.evidenceClass === "ambiguous")
        this.estimatedPromotionsBlocked += 1;
      existing.history.push({
        seq: ++this.seq, evidenceClass: cls, confidence,
        basis: input.basis, monoMs: input.monoMs ?? null,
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
      evidenceClass: cls, confidence, basis: input.basis,
      provider: input.provider ?? from.provider ?? to.provider,
      verified: cls === "explicit",
      committed: cls !== "ambiguous" && cls !== "unknown",
      history: [{
        seq: ++this.seq, evidenceClass: cls, confidence,
        basis: input.basis, monoMs: input.monoMs ?? null,
        outcome: downgraded ? "downgraded" : "created",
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
    const scope = `${input.provider}|${input.participantId}|g${input.generation}`;
    let id = input.turnId ?? null;
    if (!id && input.nativeTurnId)
      id = this.nativeTurnIndex.get(`${scope}|${input.nativeTurnId}`) ?? null;
    if (!id)
      id = `turn-g${input.generation}-${input.participantId}-${++this.turnSeq}`;
    const n = this.addNode({
      id, kind: "provider-turn", participantId: input.participantId,
      generation: input.generation, provider: input.provider,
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
        confidence: input.confidence, provider: input.provider,
      });
    }
    return id;
  }

  turnIdForNative(provider: string, participantId: string,
    generation: number, nativeTurnId: string): string | null {
    return this.nativeTurnIndex.get(
      `${provider}|${participantId}|g${generation}|${nativeTurnId}`) ?? null;
  }

  /**
   * Provider event intake. Partials create provisional revisions,
   * finals committed revisions, cancellations cancel the turn's
   * provisional revisions. Duplicate native event ids dedupe.
   * No utterance evidence => the turn stays unlinked (unknown),
   * however close in time a span may be. Arrival order is
   * recorded as arrivalSeq only; speech order is never assumed.
   */
  noteProviderEvent(raw: NormalizedProviderEvent): {
    turnId: string | null; revisionId: string | null; duplicate: boolean;
  } {
    this.log("noteProviderEvent", raw as unknown as Record<string, unknown>);
    const scope = `${raw.provider}|${raw.participantId}|g${raw.generation}`;
    if (raw.nativeEventId &&
        this.nativeEventIndex.has(`${scope}|${raw.nativeEventId}`)) {
      this.duplicateEventsBlocked += 1;
      const revisionId =
        this.nativeEventIndex.get(`${scope}|${raw.nativeEventId}`)!;
      return { turnId: this.revisions.get(revisionId)?.turnId ?? null,
        revisionId, duplicate: true };
    }
    const knownTurn = raw.turnId ??
      (raw.nativeTurnId
        ? this.nativeTurnIndex.get(`${scope}|${raw.nativeTurnId}`)
        : undefined);
    if (this.endedScopes.has(scope) && !knownTurn) {
      // New turns after End are rejected; in-flight turns may
      // still resolve (R2 LOW-6 analogue).
      this.rejectedAfterEnd += 1;
      this.marker("provider-event-after-end", scope);
      return { turnId: null, revisionId: null, duplicate: false };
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
        reason: `provider-${raw.kind}` }],
    };
    this.revisions.set(revisionId, rev);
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
    // Explicit supersession pointer from the provider.
    if (raw.supersedesNativeEventId) {
      const oldId = this.nativeEventIndex.get(
        `${scope}|${raw.supersedesNativeEventId}`);
      if (oldId && oldId !== revisionId) {
        this.supersedeInner({
          newRevisionId: revisionId, oldRevisionId: oldId,
          correctionKind: raw.correctionKind ?? "recognition-revision",
          evidenceClass: "explicit", basis: "provider-supersedes-id",
        });
      } else {
        this.marker("supersedes-target-unknown",
          raw.supersedesNativeEventId);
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
  supersede(input: {
    newRevisionId: string; oldRevisionId: string;
    correctionKind: CorrectionKind;
    evidenceClass: EvidenceClass; basis: string;
    confidence?: number; deterministic?: boolean;
  }): { committed: boolean } {
    this.log("supersede", input as unknown as Record<string, unknown>);
    return this.supersedeInner(input);
  }

  private supersedeInner(input: {
    newRevisionId: string; oldRevisionId: string;
    correctionKind: CorrectionKind;
    evidenceClass: EvidenceClass; basis: string;
    confidence?: number; deterministic?: boolean;
  }): { committed: boolean } {
    const next = this.revisions.get(input.newRevisionId);
    const prev = this.revisions.get(input.oldRevisionId);
    if (!next || !prev || next.revisionId === prev.revisionId) {
      this.rejectedInvalid += 1;
      return { committed: false };
    }
    const edge = this.associateInner({
      kind: "revision-supersedes",
      fromId: input.newRevisionId, toId: input.oldRevisionId,
      evidenceClass: input.evidenceClass, basis: input.basis,
      confidence: input.confidence, provider: next.provider,
    });
    if (!edge) return { committed: false };
    const admissible = edge.evidenceClass === "explicit" ||
      (edge.evidenceClass === "derived" && input.deterministic === true);
    if (!admissible) {
      this.unsupportedCorrectionsUncommitted += 1;
      this.marker("correction-uncommitted",
        `${input.correctionKind}:${input.newRevisionId}->${input.oldRevisionId}:${edge.evidenceClass}`);
      return { committed: false };
    }
    next.correctionKind = input.correctionKind;
    next.supersedesRevisionId = input.oldRevisionId;
    if (prev.state !== "cancelled")
      this.transitionRevision(prev, "superseded",
        `${input.correctionKind}:${input.newRevisionId}`);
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
    const id = input.outputId ??
      `out-g${input.generation}-${input.participantId}-${++this.outputSeq}`;
    const n = this.addNode({
      id, kind: "output-segment", participantId: input.participantId,
      generation: input.generation, provider: input.provider,
      nativeId: input.outputId ?? null,
      monoStartMs: null, monoEndMs: null, state: "declared",
    });
    if (!n) return null;
    const cls = input.evidenceClass ?? "derived";
    const basis = input.basis ?? "code-turn-id";
    for (const revisionId of input.revisionIds ?? [])
      this.associateInner({ kind: "revision-in-output",
        fromId: revisionId, toId: id, evidenceClass: cls, basis,
        confidence: input.confidence, provider: input.provider });
    for (const turnId of input.turnIds ?? [])
      this.associateInner({ kind: "turn-in-output",
        fromId: turnId, toId: id, evidenceClass: cls, basis,
        confidence: input.confidence, provider: input.provider });
    for (const utteranceId of input.utteranceIds ?? [])
      this.associateInner({ kind: "utterance-in-output",
        fromId: utteranceId, toId: id, evidenceClass: cls, basis,
        confidence: input.confidence, provider: input.provider });
    for (const listenerId of input.listenerIds ?? [])
      this.declareListenerEdge(id, listenerId, input.generation,
        input.provider);
    return id;
  }

  private declareListenerEdge(outputId: string, listenerId: string,
    generation: number, provider: string): void {
    const lid = `listener:${listenerId}`;
    this.addNode({
      id: lid, kind: "listener", participantId: listenerId,
      generation, provider: null, nativeId: listenerId,
      monoStartMs: null, monoEndMs: null, state: "declared",
    });
    this.associateInner({
      kind: "output-to-listener", fromId: outputId, toId: lid,
      evidenceClass: "derived", basis: "code-turn-id", provider,
    });
  }

  /**
   * Render evidence for one listener. Recorded on its own
   * record/edge; it NEVER upgrades any source/provider edge.
   * Newer revisions never erase this record.
   */
  noteRender(input: {
    outputId?: string | null; revisionId?: string | null;
    listenerId: string; state: RenderState; monoMs?: number | null;
    generation?: number; provider?: string | null;
  }): void {
    this.log("noteRender", input as unknown as Record<string, unknown>);
    const key = `${input.revisionId ?? ""}|${input.outputId ?? ""}|${input.listenerId}`;
    let rec = this.renders.get(key);
    if (!rec) {
      rec = { revisionId: input.revisionId ?? null,
        outputId: input.outputId ?? null, listenerId: input.listenerId,
        state: input.state, monoMs: input.monoMs ?? null, history: [] };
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
    rec.history.push({ seq: ++this.seq, state: input.state,
      monoMs: input.monoMs ?? null });
    if (input.outputId && this.nodes.has(input.outputId)) {
      const out = this.nodes.get(input.outputId)!;
      this.declareListenerEdge(input.outputId, input.listenerId,
        input.generation ?? out.generation,
        input.provider ?? out.provider ?? "unknown");
      if (input.state === "graph-rendered" || input.state === "partial") {
        // Verified render lives ONLY on output->listener.
        this.associateInner({
          kind: "output-to-listener", fromId: input.outputId,
          toId: `listener:${input.listenerId}`,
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
    const scope = `${input.provider}|${input.participantId}|g${input.generation}`;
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
    for (const rec of this.renders.values()) {
      if (rec.listenerId !== listenerId) continue;
      if (rec.revisionId === revisionId ||
          (rec.outputId && outputs.has(rec.outputId))) {
        if (!best || rec.history.length > best.history.length) best = rec;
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

  /** Coverage by evidence class per path (provider). Unlinked
   * turns/utterances count as unknown. No minimum verified %. */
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
        if (!linkedTurns.has(n.id)) {
          c.unlinkedTurns += 1;
          c.edgesByClass.unknown += 1;
        }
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
      uncommittedCorrections: [...this.edges.values()]
        .filter((e) => e.kind === "revision-supersedes" && !e.committed)
        .map((e) => e.key),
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
      uncommittedCorrections: g.uncommittedCorrections.length,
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
      telemetryGaps: this.telemetryGaps,
      overflow: {
        nodes: this.overflowNodes, edges: this.overflowEdges,
        revisions: this.overflowRevisions,
        markers: this.overflowMarkers, events: this.overflowEvents,
      },
      caps: { ...this.caps },
      audioRetained: false, textRetained: false,
      claim: "association-evidence-not-semantic-ground-truth",
    };
  }

  snapshot(cap = 500): Record<string, unknown> {
    const listenerStates: Record<string, string> = {};
    const listeners = [...this.nodes.values()]
      .filter((n) => n.kind === "listener").map((n) => n.participantId);
    for (const rev of [...this.revisions.values()].slice(-cap))
      for (const l of listeners)
        listenerStates[`${rev.revisionId}@${l}`] =
          this.listenerState(rev.revisionId, l);
    return {
      summary: this.summary(),
      coverageByPath: this.coverageByPath(),
      gaps: this.gaps(),
      nodes: this.allNodes().slice(-cap),
      edges: this.allEdges().slice(-cap),
      revisions: this.allRevisions().slice(-cap),
      listenerStates,
      markers: this.markers.slice(-cap).map((m) => ({ ...m })),
    };
  }

  /** Deterministic export of the accepted-input log for replay. */
  exportLog(): { op: string; input: Record<string, unknown> }[] {
    return JSON.parse(JSON.stringify(this.eventLog));
  }
}

/** Replay an exported log into a fresh graph. Deterministic:
 * same log => identical snapshot (auto ids are sequence-based). */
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
