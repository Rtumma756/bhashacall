/**
 * JTCE Week 1 observable facade (JTCE-001…004) — the only
 * surface app/page.tsx touches. Flag OFF: every method is a
 * no-op and nothing is recorded (existing behaviour preserved).
 * Flag ON: capture turns are source-anchored, voice-over
 * playback is evidenced honestly (browser aggregate signals
 * give E1/E2 at most — no sample ranges, so an `ended` signal
 * closes `unknown`, never `completed`), and disconnect/Leave/
 * End are recorded distinctly with generation + tombstone and
 * late-callback rejection. In-memory/session only; export is
 * explicit and user-initiated. PeerJS is untouched.
 *
 * QA fix round (H1–L8) summary:
 *  - H1 evidence rung defaults SIMULATED; LIVE/HUMAN-EVALUATED
 *    only with explicit physicalPhone. Source boundaries from
 *    the page's RMS threshold + 3 s peak-hold are derived
 *    provenance with the peak-hold stated. Clock uncertainty
 *    is asserted-unmeasured; latency claims disallowed.
 *  - H2 every facade entry after Leave/End (or any endCall)
 *    is rejected AND logged; endCall reasons map to the
 *    correct participant/outcome; ANY endCall finishes the
 *    generation so the next call spawns a fresh one.
 *  - H3 clearVoiceOverSources closes JTCE deliveries;
 *    duplicate voice-over starts are blocked + counted.
 *  - M6/M7 snapshot carries dropped/invalid counters, deep
 *    copies, bounded arrays, provider-generation wiring label
 *    (vacuous until wired), and the critical flag.
 */
import { browserClock, JtceClock, type ClockAnchor } from "./clock";
import { SessionLifecycle } from "./lifecycle";
import { PlaybackDelivery } from "./playback";
import { DeliveryLedger, deliveryIdFor, reconcile, type ReconciliationReport } from "./reconciliation";
import { SourceAnchorTracker } from "./source-anchor";
import { replayJtceTrace } from "./replay";
import {
  RenderedSegment, summarizeSegments,
  type GraphQuantumAck, type OutputTimestampEstimate,
} from "./rendered-range";
import { TraceRecorder, type EvidenceRung, type JtceEventKind, type JtceTraceExport } from "./trace";
import {
  TurnGraph, normalizeProviderEvent,
  type NormalizedProviderEvent,
} from "./turn-graph";
import {
  ClockSyncMesh, LatencyLedger, LocalClock, browserLocalClock,
  measureLatency as measureLatencyPure,
  type AssociationClass, type Interval, type LatencyDecision,
  type SyncMessage,
} from "./clock-sync";
import {
  RecoveryExecutorRegistry, parseRecoverySelection, recoveryGate,
  recoverySnapshot, revalidateRecoveryGate, runRecovery,
  type RecoveryGateInput, type RecoveryGateResult,
  type RecoveryPolicyId, type RecoveryRunResult,
  type RecoveryScenarioInput,
} from "./recovery";
import {
  AlignmentAnalyzer, alignmentGate, alignmentSnapshot,
  evaluateAlignmentCandidate, revalidateAlignmentGate,
  type AlignmentGateContext, type AlignmentGateInput,
  type AlignmentGateResult, type AlignmentPushMeta,
  type BoundaryCandidate,
} from "./alignment";
import {
  compareOffsetPolicies, simulateOffset,
  type OffsetPolicyId, type OffsetScenario,
} from "./offset-recovery";
import {
  SourceLedger, type CaptureSessionMeta, type MarkOutcome,
  type ProviderResponse, type SourceLifecycleKind, type SourceQuantum,
  type SourceRange,
} from "./source-ledger";
export {
  replayIdFor, replayJtceTrace,
  type ReplayReport, type ReplayViolation,
} from "./replay";

// Explicit re-exports (Turbopack does not statically resolve
// `export *` through .js-extension paths).
export {
  CLOCK_BENCHMARK_UNCERTAINTY_MS, CLOCK_DOMAINS, CLOCK_MAX_UNCERTAINTY_MS, CLOCK_TARGET_UNCERTAINTY_MS,
  JtceClock, OFFSET_METHODS, UNCERTAINTY_BASES,
  browserClock, clockBenchmarkEligibility, clockSuitability, combinedUncertaintyMs,
  latencyClaimAllowed, msToSamples, samplesToMs,
  type ClockAnchor, type ClockBenchmarkEligibility, type ClockDomain, type ClockSources, type ClockSuitability,
  type OffsetMethod, type UncertaintyBasis,
} from "./clock";
export {
  JTCE_FLAG_PARAM, JTCE_FLAG_STORAGE_KEY, jtceFlagParam, readJtceFlag, resolveJtceFlag, withJtceFlag,
} from "./flag";
export {
  SessionLifecycle,
  type Participant, type PresenceState, type RejectedCallback, type SessionState,
} from "./lifecycle";
export {
  MIN_PARTIAL_COVERAGE, PlaybackDelivery, mergeRanges, rangeCoverage,
  type EvidenceLevel, type PlaybackState, type SampleRange,
} from "./playback";
export {
  DeliveryLedger, accountedOutcome, deliveryIdFor, isAddressed, reconcile,
  type AccountedOutcome, type ReconciliationReport, type ShareSlice,
} from "./reconciliation";
export {
  SourceAnchorTracker,
  type SampleProvenance, type SourceTurnAnchor,
} from "./source-anchor";
export {
  RenderedSegment, summarizeSegments,
  type ClaimLevel, type GraphQuantumAck, type OutputTimestampEstimate,
  type SegmentMeta, type SegmentOutcome, type SegmentSummary,
} from "./rendered-range";
export {
  RENDERED_TAP_PROCESSOR, RENDERED_TAP_WORKLET, createRenderedTap,
  outputTimestampEstimate, preloadRenderedTap, renderedTapReady,
  type RenderedTapHandle,
} from "./rendered-tap";
export {
  SourceLedger, COALESCE_GAP_MS, MAX_INTERVALS_PER_MARK,
  MAX_LATE_FLUSH_QUANTA,
  type CaptureSessionMeta, type LedgerMarker, type MarkAssociation,
  type MarkOutcome, type ProviderResponse, type SourceCaptureKind,
  type SourceLifecycleKind, type SourceQuantum, type SourceRange,
  type SourceSpan, type SpanClass, type SpanSubmission,
  type SubmissionDisposition, type SubmissionMark, type SubmissionState,
} from "./source-ledger";
export {
  TurnGraph, normalizeProviderEvent, replayTurnGraph, canonicalProvider,
  type CorrectionKind, type EdgeDecision, type EdgeKind,
  type EvidenceClass, type GraphEdge, type GraphNode,
  type ListenerRevisionState, type NodeKind,
  type NormalizedProviderEvent, type ProviderEventKind,
  type RenderState, type RevisionRecord, type RevisionState,
  type TurnGraphOpts,
} from "./turn-graph";
export {
  SOURCE_TAP_PROCESSOR, SOURCE_TAP_WORKLET, attachSourceTap,
  preloadSourceTap, sourceTapReady,
  type SourceTapHandle, type SourceTapQuantum,
} from "./source-tap";
export {
  ClockSyncMesh, LatencyLedger, LocalClock, PairSync, R4,
  R4_BUDGET_TOTAL_MS, browserLocalClock, eligibilityFor,
  evaluateExchange, isInitiator, measureLatency, pairKey,
  type AssociationClass, type AudioClockLike, type Eligibility,
  type Exchange, type ExchangeResult, type Interval,
  type LatencyDecision, type LatencyInput, type LocalClockSources,
  type OffsetEstimate, type SyncMessage, type SyncState,
} from "./clock-sync";
export {
  P0_BASELINE, P0_FINGERPRINT, R5, RECOVERY_POLICIES,
  RecoveryExecutorRegistry,
  backlogBand, compareRecoveryPolicies, decideCorrection, decideRecovery, fnv1a,
  onlineInterruption,
  isCriticalSegment, isRecoveryPolicy, parseRecoverySelection,
  recoveryGate, recoverySnapshot, replayRecovery,
  revalidateRecoveryGate, runRecovery,
  scenarioFingerprint, validateDecision,
  type BacklogBand, type DecisionContext, type RecoveryAction,
  type RecoveryDecision, type RecoveryGateInput,
  type RecoveryGateResult, type RecoveryInterruptionInput,
  type RecoveryMode, type RecoveryPolicyId, type RecoveryRunResult,
  type RecoveryScenarioInput, type RecoverySegmentInput,
  type SegmentOutcome as RecoverySegmentOutcome, type SegmentOutcomeState, type SegmentTag,
  type ValidateDecisionState,
} from "./recovery";
export {
  ALIGNMENT_TAP_PROCESSOR, ALIGNMENT_TAP_WORKLET, ALIGNMENT_VARIANTS,
  AlignmentAnalyzer, BoundedAlignmentQueue, R55, R55_FINGERPRINT,
  alignmentGate, alignmentSnapshot, analyzeTranscriptHazard,
  computeFrameStats, estimatePitchHz, evaluateAlignmentCandidate,
  isAlignmentVariant, parseAlignmentQuery, parseAlignmentSelection,
  revalidateAlignmentGate, scoreBoundaries,
  type AlignmentDecision, type AlignmentEvidenceClass,
  type AlignmentGateContext, type AlignmentGateInput,
  type AlignmentGateResult, type AlignmentPushMeta,
  type AlignmentSnapshot, type AlignmentVariant,
  type BoundaryCandidate, type BoundaryScore, type FrameStats,
  type TranscriptHazard,
} from "./alignment";
export {
  OFFSET_POLICIES, PcmRing, R55B, compareOffsetPolicies, simulateOffset,
  type OffsetComparison, type OffsetPolicyId, type OffsetResult,
  type OffsetScenario,
} from "./offset-recovery";
export {
  R56, R56_CANDIDATES, R56_CATEGORIES, PassiveDelayObserver,
  R56Defects, absorbableGapMs, classifyStop, decideBoundedReplay,
  generateScenarios, ivFullyCovered, ivIntersect, ivMeasure,
  ivMerge, ivSubtract, qualify, retainedRingAt, rng56,
  simulateR56, summarize, whitelistObserved,
  type CandidateId, type CandidateSummary, type Decision,
  type DelayObservation, type Interval as R56Interval,
  type ObservedState, type Qualification, type R56Result,
  type R56Scenario, type StopClass, type SupportedUnit,
} from "./delay-recovery";
export {
  COALESCED_KINDS, MAX_PROVENANCE_KEYS, OBSERVER_SCHEMA_VERSION,
  PRODUCTION_HOSTS, ResearchObserver, boundaryScopeOf,
  isPseudonymousSessionId, revisionScopeOf,
  DECLINE_CODES, DECLINE_PRIORITY, DECLINE_TAXONOMY, HARD_DECLINES,
  evaluateShadow, mapDeclineReasons, parseResearchAuth,
  type BoundaryScope, type DeclineCode, type ObserverDescriptor,
  type ObserverEventKind, type ObserverSessionMeta,
  type RangeClassification, type ResearchAuth, type RevisionScope,
  type ShadowDecision, type ShadowInput,
} from "./observer";
export {
  D3_EQUIV_CONFIG, D7_CAPS, D8_CONFIG, D8_QUIET_CONFIRM_MS, D9_CONFIG,
  R57_DEV_SEEDS, R57_GATES, R57_HELDOUT_SEEDS, R57_SEEDS,
  adaptR56, clarificationShadow, compareR57, d7Config, qualifyR57,
  seedRobustness, selectD7CapOnDev, simulateV2, summarizeV2,
  summarizeV2Results,
  type GateResult, type R57Comparison, type R57Qualification,
  type SeedRobustness, type V2Config, type V2Result, type V2Summary,
} from "./delay-budget-v2";
export {
  CONVERSATION_CARDS, D6ShadowPrepTracker, D6_LIVE_REACHABLE_STATES,
  FEEDBACK_QUESTIONS, PREFLIGHT_EXPORT_MAX_BYTES, PREFLIGHT_PARAM,
  PREFLIGHT_SCHEMA_VERSION, PREFLIGHT_SEGMENT_OUTCOMES,
  PREFLIGHT_STORAGE_KEY, PreflightEvidenceAccumulator,
  PreflightSegmentLifecycle, SEMANTIC_ELIGIBILITY_UNAVAILABLE,
  SpeechSamplingLoop, buildPreflightDiagnostic,
  evaluateD6ShadowPrep, generatePseudonymousSessionId,
  hasPreflightParam, parsePreflightMode,
  preflightExportByteLength, resolvePageResearchAuth,
  resolvePreflightResearchAuth, samplingDelta,
  sanitizeCardProgress, sanitizeD6Summary, sanitizeFeedback,
  sanitizeObserverExport, sanitizeObserverSummary,
  sanitizeSamplingSummary, type CardProgress,
  type ConversationCard, type D6ShadowDecision,
  type D6ShadowState, type FeedbackAnswers,
  type FeedbackQuestion, type PreflightFinalizeResult,
  type PreflightMode, type PreflightSegmentInput,
  type SamplingSummary, type SpeechSample,
} from "./preflight";
export {
  D6ClarificationShadow, D6_DECISION_KINDS,
  D6_GENERIC_TEMPLATE_IDS, D6_SHADOW_DEFAULTS,
  D6_SHADOW_INPUT_FIELDS, D6_SHADOW_SCHEMA_VERSION,
  d6Hash, d6NoActionDecision, evaluateD6Shadow,
  isD6PseudonymousId, replayD6Shadow,
  verifyD6AuditChain, verifyD6AuditExport,
  whitelistD6ShadowInput,
  type D6AuditEntry, type D6AuditExport,
  type D6AuditLifecycle, type D6DecisionKind,
  type D6Disruption, type D6EvidenceRef,
  type D6GenericTemplateId, type D6LifecycleState,
  type D6Range, type D6RevisionState, type D6ShadowConfig,
  type D6ShadowEngineDecision, type D6ShadowInput,
} from "./d6-shadow";
export {
  EVIDENCE_RUNGS, JTCE_TRACE_SCHEMA, TraceRecorder, validateJtceEvent, validateJtceTrace,
  type EvidenceRung, type JtceEvent, type JtceEventKind, type JtceTraceExport,
} from "./trace";

/** Page speaking boundary: RMS threshold + 3 s peak-hold (H1). */
export const SPEAKING_PEAK_HOLD_MS = 3000;
export const SPEAKING_BOUNDARY_METHOD = "rms-threshold+peak-hold";

export type EndCallAction =
  | "end-for-all" | "host-ended" | "leave" | "other-left"
  | "dropped" | "replaced-by-other-tab" | "setup-failed" | "unknown-ended";

export interface EndCallMapping {
  action: EndCallAction;
  /** Whose outcome this is — never defaulted to "me" (QA H2). */
  participantId: string;
  outcome: "ended" | "left" | "disconnected";
}

/**
 * QA H2: map every page endCall reason to the correct
 * participant and outcome. "The other person left" is the
 * OTHER participant leaving — not me disconnecting; a drop is
 * the other side/connection disconnecting; only my own hang-up
 * is my Leave; host/end-for-all tombstone the generation.
 */
export function mapEndCallReason(
  reason: string,
  opts?: { quiet?: boolean; endForAll?: boolean },
): EndCallMapping {
  if (opts?.endForAll || /^You ended the call for everyone/.test(reason))
    return { action: "end-for-all", participantId: "me", outcome: "ended" };
  if (reason === "The host ended the call.")
    return { action: "host-ended", participantId: "host", outcome: "ended" };
  if (/^You (ended|left)/.test(reason))
    return { action: "leave", participantId: "me", outcome: "left" };
  if (reason === "The other person left the call.")
    return { action: "other-left", participantId: "other", outcome: "left" };
  if (reason === "This call moved to another tab.")
    return { action: "replaced-by-other-tab", participantId: "me", outcome: "disconnected" };
  if (/^The call dropped/.test(reason))
    return { action: "dropped", participantId: "other", outcome: "disconnected" };
  if (/^Couldn't connect/.test(reason))
    return { action: "setup-failed", participantId: "me", outcome: "disconnected" };
  return { action: "unknown-ended", participantId: "unknown", outcome: "disconnected" };
}

const SNAPSHOT_ARRAY_CAP = 500;

/** JTCE-R1 segment evidence events from the actual playback path
 * (Gemini Live / Groq Orpheus buffer sources via AudioWorklet tap).
 * speechSynthesis paths cannot be tapped: they emit nothing here
 * and their aggregate deliveries stay unknown — honest. */
export type RenderedSegmentEvent =
  | { type: "scheduled"; source: string; segmentId: string;
      revisionId: string; generation: number; totalSamples: number;
      sampleRate: number; scheduledStartFrame: number | null;
      tapInserted: boolean;
      /** Playback-attempt identity (R5.5A). */
      logicalSegmentId?: string; playbackAttemptId?: string;
      attemptSampleRange?: { start: number; end: number };
      attemptReason?: string }
  | { type: "quantum"; ack: GraphQuantumAck }
  | { type: "finished"; segmentId: string;
      estimate?: OutputTimestampEstimate | null }
  | { type: "cancelled"; segmentId: string; reason?: string;
      stopFrame?: number | null;
      estimate?: OutputTimestampEstimate | null };

/** JTCE-R2 source-ledger events (flag-on only; absent callback
 * in engines = no tap, no marks, unchanged behaviour). */
export type SourceLedgerEvent =
  | { type: "session-started"; meta: CaptureSessionMeta }
  | { type: "quantum"; sessionId: string; quantum: SourceQuantum }
  | { type: "lifecycle"; sessionId: string; kind: SourceLifecycleKind;
      monoMs: number; sampleRate?: number; detail?: string }
  | { type: "mark"; sessionId: string; outcome: MarkOutcome; reason: string;
      provider?: string | null; monoMs: number;
      range?: SourceRange; monoStartMs?: number; monoEndMs?: number }
  | { type: "response"; response: {
      responseId: string; provider: string; monoMs: number;
      kind: ProviderResponse["kind"]; textLength: number;
      sessionId?: string | null;
      linkedSpanIds?: string[]; annotation?: string | null } }
  | { type: "annotate"; responseId: string; linkedSpanIds: string[];
      annotation?: string | null };

/** JTCE-R3 turn/revision linking events (flag-on only). */
export type TurnGraphEvent =
  | { type: "provider-event"; event: NormalizedProviderEvent }
  | { type: "render"; outputId?: string | null;
      revisionId?: string | null; listenerId: string;
      state: "pending" | "partial" | "graph-rendered" | "cancelled" | "unknown";
      monoMs?: number | null; provider?: string | null }
  | { type: "lifecycle"; kind: "end" | "reconnect" | "cancel" | "telemetry-gap";
      participantId: string; provider: string; detail?: string };

export class JtceObservable {
  readonly lifecycle: SessionLifecycle;
  private trace: TraceRecorder;
  private source = new SourceAnchorTracker();
  private ledger = new DeliveryLedger();
  private openSourceTurn = new Map<string, string>(); // participant -> utteranceId
  private activePlayback = new Map<string, PlaybackDelivery>(); // source -> delivery
  private playbackSeq = 0;
  private started = false;
  /** ANY endCall finishes this generation locally (QA H2). */
  private localCallEnded = false;
  private endCallAction: EndCallAction | null = null;
  readonly evidenceRung: EvidenceRung;
  readonly physicalPhone: boolean;
  // Counted, never silent (QA H3/L8/M6).
  private segments = new Map<string, RenderedSegment>();
  private sourceLedger = new SourceLedger();
  private turnGraph = new TurnGraph();
  staleTurnGraphEvents = 0;
  // JTCE-R4 clock sync (flag-on only; mesh created lazily on
  // first peer attach, so flag-off sends zero sync messages).
  private clockMesh: ClockSyncMesh | null = null;
  // D1: per-remote send map. Each pair's probes/replies go
  // over THAT peer's connection; re-attach updates the entry.
  // (Capturing the first peer's send routed every pair's
  // probes over the first connection in 3-participant calls.)
  private clockSenders = new Map<string, (msg: SyncMessage) => void>();
  // Per-facade incarnation counter: every attach (first join,
  // reconnect, rejoin after departure) gets a fresh, never-
  // reused pair generation. Without it a rejoin after
  // departure recreated the pair at the lifecycle generation
  // with seq restarting at 1, so a stale reply from the
  // previous incarnation could match the new pair's pending
  // seq and be accepted as fresh evidence.
  private clockIncarnation = 0;
  private localClock: LocalClock | null = null;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private latencyLedger = new LatencyLedger();
  staleClockEvents = 0;
  // JTCE-R5 recovery (flag-on only; executor registry created
  // lazily on explicit harness selection, so flag-off and
  // production send zero recovery messages and never run it).
  private recoveryGateResult: RecoveryGateResult | null = null;
  private recoveryRegistry: RecoveryExecutorRegistry | null = null;
  private recoveryLastRun: RecoveryRunResult | null = null;
  recoveryRefused = 0;
  // JTCE-R5.5 alignment (flag-on only; analyzer created
  // lazily on explicit harness selection, so flag-off and
  // production never construct it and send zero messages).
  private alignmentGateResult: AlignmentGateResult | null = null;
  private alignmentAnalyzer: AlignmentAnalyzer | null = null;
  alignmentRefused = 0;
  staleSourceEvents = 0;
  private segmentTraceMarks = new Map<string, number>();
  private segmentStartedTraced = new Set<string>();
  staleSegmentEvents = 0;
  dedupedDisconnects = 0;
  duplicateStops = 0;
  rejectedEntries = 0;

  constructor(
    readonly enabled: boolean,
    private opts: {
      roomId: string | null;
      generation?: number;
      evidenceRung?: EvidenceRung;
      /** QA H1: LIVE/HUMAN-EVALUATED require an explicit
       * physical-phone run; default rung is SIMULATED. */
      physicalPhone?: boolean;
      clock?: JtceClock;
    },
  ) {
    this.lifecycle = new SessionLifecycle(opts.generation ?? 1);
    this.physicalPhone = opts.physicalPhone === true;
    this.evidenceRung = this.physicalPhone
      ? (opts.evidenceRung ?? "LIVE")
      : (opts.evidenceRung === "RECORDED" ? "RECORDED" : "SIMULATED");
    this.trace = new TraceRecorder({
      roomId: opts.roomId,
      roomGeneration: this.lifecycle.generation,
      evidenceRung: this.evidenceRung,
      physicalPhone: this.physicalPhone,
    });
    this.clock = opts.clock ?? browserClock();
  }
  private clock: JtceClock;

  private anchor(samplePosition?: number | null, sampleRate?: number | null): ClockAnchor {
    return this.clock.anchor({
      domain: samplePosition != null ? "audio-context" : "performance",
      samplePosition: samplePosition != null ? Math.round(samplePosition) : null,
      sampleRate: sampleRate != null ? Math.round(sampleRate) : null,
    });
  }

  private record(
    kind: JtceEventKind,
    extra?: Partial<{
      participantId: string; utteranceId: string; revisionId: string;
      deliveryId: string; sampleRange: { start: number; end: number };
      evidenceLevel: string; detail: string;
      samplePosition: number | null; sampleRate: number | null;
    }>,
  ): void {
    if (!this.enabled) return;
    try {
      this.trace.record({
        kind,
        participantId: extra?.participantId ?? null,
        utteranceId: extra?.utteranceId ?? null,
        revisionId: extra?.revisionId ?? null,
        deliveryId: extra?.deliveryId ?? null,
        // QA M7: null until a provider generation is wired.
        providerSessionGeneration: this.lifecycle.providerGenerationWired
          ? this.lifecycle.currentProviderGeneration
          : null,
        clock: this.anchor(extra?.samplePosition, extra?.sampleRate),
        sampleRange: extra?.sampleRange ?? null,
        evidenceLevel: extra?.evidenceLevel ?? null,
        detail: extra?.detail ?? null,
      });
    } catch {
      /* observability must never break the call */
    }
  }

  /** True when this observable's generation is finished (End
   * tombstone, the local participant left, or ANY endCall) — a
   * new call in the same tab must start a NEW generation, never
   * resurrect this one. A mere disconnect returns false. */
  get generationFinished(): boolean {
    if (!this.enabled) return false;
    if (this.lifecycle.tombstoned || this.localCallEnded) return true;
    const me = this.lifecycle.participant("me");
    return me?.presence === "left" || me?.presence === "ended";
  }

  /**
   * QA H2 guard: every mutating facade entry after Leave/End/
   * endCall is rejected AND logged (lifecycle rejection log +
   * trace event), never silently applied to a dead generation.
   * Returns true when the entry must not proceed.
   */
  private guard(entry: string): boolean {
    if (!this.generationFinished) return false;
    this.rejectedEntries += 1;
    const reason = this.lifecycle.tombstoned
      ? "entry-after-end-tombstone"
      : "entry-after-leave-or-endcall";
    this.lifecycle.noteRejected(reason, entry);
    this.record("callback.rejected-late", { detail: `${entry}:${reason}` });
    return true;
  }

  private ensurePresent(participantId: string): void {
    const p = this.lifecycle.participant(participantId);
    if (!p) {
      this.lifecycle.join(participantId);
      this.lifecycle.markPresent(participantId);
    } else if (p.presence === "joining" || p.presence === "disconnected") {
      this.lifecycle.markPresent(participantId);
    }
  }

  /** Call screen opened (flag on only). */
  start(participantId: string): void {
    if (!this.enabled) return;
    try {
      if (this.guard("start")) return;
      if (this.started) {
        this.rejectedEntries += 1;
        this.lifecycle.noteRejected("duplicate-start", participantId);
        this.record("transition.rejected", { participantId, detail: "duplicate-start" });
        return;
      }
      this.started = true;
      this.lifecycle.activate();
      this.lifecycle.join(participantId);
      this.lifecycle.markPresent(participantId);
      this.record("session.created", { participantId });
      this.record("session.active", { participantId });
      this.record("participant.present", { participantId });
    } catch { /* never break the call */ }
  }

  /** Capture point: local speaking transition (source anchor).
   * QA H1: the boundary is RMS-threshold + 3 s peak-hold, so
   * provenance is derived with the peak-hold stated — the
   * AudioContext position does not make it measured. */
  noteSpeaking(
    participantId: string,
    speaking: boolean,
    audio?: { samplePosition: number | null; sampleRate: number | null },
  ): void {
    if (!this.enabled) return;
    try {
      if (this.guard(`noteSpeaking:${speaking ? "start" : "stop"}`)) return;
      if (speaking) {
        if (this.openSourceTurn.has(participantId)) {
          this.record("transition.rejected", {
            participantId, detail: "duplicate-speaking-start",
          });
          return;
        }
        const turn = this.source.beginTurn({
          participantId,
          clock: this.anchor(audio?.samplePosition, audio?.sampleRate),
          boundaryMethod: SPEAKING_BOUNDARY_METHOD,
          peakHoldMs: SPEAKING_PEAK_HOLD_MS,
        });
        this.openSourceTurn.set(participantId, turn.utteranceId);
        this.record("source.turn-started", {
          participantId, utteranceId: turn.utteranceId,
          samplePosition: audio?.samplePosition, sampleRate: audio?.sampleRate,
          detail: `provenance=${turn.provenance};boundary=${SPEAKING_BOUNDARY_METHOD};peakHoldMs=${SPEAKING_PEAK_HOLD_MS}`,
        });
      } else {
        const id = this.openSourceTurn.get(participantId);
        if (!id) {
          this.duplicateStops += 1;
          this.record("transition.rejected", {
            participantId, detail: "speaking-stop-without-open-turn",
          });
          return;
        }
        this.openSourceTurn.delete(participantId);
        const turn = this.source.endTurn(id, this.anchor(audio?.samplePosition, audio?.sampleRate));
        this.record(turn.state === "anchored" ? "source.turn-ended" : "source.turn-unknown", {
          participantId, utteranceId: id,
          sampleRange: turn.sampleRange ?? undefined,
          samplePosition: audio?.samplePosition, sampleRate: audio?.sampleRate,
          detail: `provenance=${turn.provenance};boundary=${SPEAKING_BOUNDARY_METHOD};peakHoldMs=${SPEAKING_PEAK_HOLD_MS};audioRetained=false` +
            (turn.unknownReason ? `;unknownReason=${turn.unknownReason}` : ""),
        });
      }
    } catch { /* never break the call */ }
  }

  /**
   * Playback point: a voice-over source started/stopped on this
   * phone. The aggregate browser signal evidences start (E2)
   * only — no rendered sample ranges — so stop closes the
   * delivery `unknown`, never `completed`, and heard is never
   * inferred. Duplicate starts are blocked + counted (H3),
   * never merged silently; stops with no active delivery are
   * counted too. `critical` (translation voice-over) and
   * `foreground` are plumbed through to reconciliation (M7/H3).
   */
  noteVoiceOverSource(
    source: string,
    playing: boolean,
    listenerId = "me",
    opts?: { critical?: boolean; foreground?: boolean },
  ): void {
    if (!this.enabled) return;
    try {
      if (this.guard(`noteVoiceOverSource:${source}:${playing ? "start" : "stop"}`)) return;
      if (playing) {
        if (this.activePlayback.has(source)) {
          // QA H3: duplicate start blocked + counted + logged.
          this.ledger.noteBlockedDuplicate();
          this.record("delivery.duplicate-blocked", {
            detail: `duplicate-start:${source}`,
          });
          return;
        }
        const revisionId = `vo-${source}-${++this.playbackSeq}`;
        const d = new PlaybackDelivery(
          deliveryIdFor(this.lifecycle.generation, revisionId, listenerId),
          revisionId, listenerId, null, null,
          opts?.critical ?? true,
          opts?.foreground ?? true,
        );
        const { duplicate } = this.ledger.register(d);
        if (duplicate) {
          this.record("delivery.duplicate-blocked", { deliveryId: d.deliveryId });
          return;
        }
        d.schedule();
        this.record("playback.scheduled", { deliveryId: d.deliveryId, revisionId, evidenceLevel: "E1" });
        d.start();
        this.activePlayback.set(source, d);
        this.record("playback.started", { deliveryId: d.deliveryId, revisionId, evidenceLevel: "E2" });
      } else {
        const d = this.activePlayback.get(source);
        if (!d) {
          this.duplicateStops += 1;
          this.record("transition.rejected", {
            detail: `voice-over-stop-without-active:${source}`,
          });
          return;
        }
        this.activePlayback.delete(source);
        const outcome = d.finish(); // ended alone ⇒ unknown (no ranges)
        this.record(outcome === "completed" ? "playback.completed" : "playback.unknown", {
          deliveryId: d.deliveryId, revisionId: d.revisionId,
          evidenceLevel: d.evidence,
          detail: "ended-signal-only;no-rendered-sample-evidence",
        });
        this.record("delivery.accounted", { deliveryId: d.deliveryId, detail: outcome });
      }
    } catch { /* never break the call */ }
  }

  /**
   * QA H3: clearVoiceOverSources (mode switch / synthesis
   * cancel) closes every active JTCE delivery as interrupted
   * (partial if ranges were evidenced) — accounted, never left
   * dangling as playing. Returns how many were closed.
   */
  noteClearVoiceOverSources(reason = "voice-over-sources-cleared"): number {
    if (!this.enabled) return 0;
    try {
      if (this.guard("noteClearVoiceOverSources")) return 0;
      let closed = 0;
      for (const [source, d] of [...this.activePlayback]) {
        this.activePlayback.delete(source);
        if (d.terminal) continue;
        d.interrupt(reason);
        closed += 1;
        this.record("playback.interrupted", {
          deliveryId: d.deliveryId, revisionId: d.revisionId,
          evidenceLevel: d.evidence,
          detail: `${reason};source=${source};outcome=${d.state}`,
        });
        this.record("delivery.accounted", { deliveryId: d.deliveryId, detail: d.state });
      }
      return closed;
    } catch {
      return 0;
    }
  }

  /**
   * JTCE-R1: listener rendered-range evidence per scheduled
   * buffer segment. Generation must match this observable's
   * generation — stale-generation events are rejected + counted,
   * never applied (stale gen applied = 0). Completed only on
   * full contiguous graph-rendered coverage; estimate-only or
   * tap-missing segments close unknown/partial, never completed.
   */
  /** playback.started traced lazily at first rendered evidence or
   * close — never at schedule time for a future chunk (QA). */
  private traceSegmentStarted(seg: RenderedSegment): void {
    if (this.segmentStartedTraced.has(seg.meta.segmentId)) return;
    this.segmentStartedTraced.add(seg.meta.segmentId);
    this.record("playback.started", {
      deliveryId: seg.meta.segmentId, revisionId: seg.meta.revisionId,
      evidenceLevel: "E2", sampleRate: seg.meta.sampleRate,
      detail: "segment;first-evidence-or-close",
    });
  }

  noteRenderedSegment(ev: RenderedSegmentEvent): void {
    if (!this.enabled) return;
    try {
      if (ev.type === "scheduled") {
        if (this.guard("noteRenderedSegment:scheduled")) return;
        if (ev.generation !== this.lifecycle.generation) {
          this.staleSegmentEvents += 1;
          this.record("callback.rejected-late", {
            detail: `segment-stale-generation:${ev.segmentId}:g${ev.generation}!=g${this.lifecycle.generation}`,
          });
          return;
        }
        // Attempt identity: same logical segment with a NEW
        // playbackAttemptId is a distinct attempt, not a
        // duplicate. Same attempt id re-scheduled is blocked.
        if (ev.attemptSampleRange &&
            (!Number.isFinite(ev.attemptSampleRange.start) ||
             !Number.isFinite(ev.attemptSampleRange.end) ||
             ev.attemptSampleRange.start < 0 ||
             ev.attemptSampleRange.end <= ev.attemptSampleRange.start)) {
          this.staleSegmentEvents += 1;
          this.record("callback.rejected-late", {
            detail: `segment-attempt-range-invalid:${ev.segmentId}`,
          });
          return;
        }
        const attemptKey = ev.playbackAttemptId
          ? `${ev.logicalSegmentId ?? ev.segmentId}#${ev.playbackAttemptId}`
          : ev.segmentId;
        if (this.segments.has(attemptKey)) {
          this.ledger.noteBlockedDuplicate();
          this.record("delivery.duplicate-blocked", { deliveryId: attemptKey });
          return;
        }
        const seg = new RenderedSegment({
          segmentId: attemptKey, revisionId: ev.revisionId,
          logicalSegmentId: ev.logicalSegmentId ?? ev.segmentId,
          playbackAttemptId: ev.playbackAttemptId,
          attemptSampleRange: ev.attemptSampleRange,
          attemptReason: ev.attemptReason,
          generation: ev.generation, listenerId: "me", source: ev.source,
          totalSamples: ev.totalSamples, sampleRate: ev.sampleRate,
          scheduledStartFrame: ev.scheduledStartFrame,
          tapInserted: ev.tapInserted,
        });
        this.segments.set(attemptKey, seg);
        // JTCE-R3: output segment node. A Groq chunk revision id
        // "<turnId>-chunk-<seq>" is a code-level turn reference
        // (derived); Live local-seq revisions link to no turn.
        try {
          const chunk = /^(.+)-chunk-\d+$/.exec(ev.revisionId);
          const turnId = chunk
            ? this.turnGraph.turnIdForNative("groq", "other",
                this.lifecycle.generation, chunk[1]) ??
              [...this.turnGraph.allNodes()].find(
                (n) => n.kind === "provider-turn" &&
                  n.nativeId === chunk[1] &&
                  n.generation === this.lifecycle.generation)?.id ?? null
            : null;
          const turnNode = turnId ? this.turnGraph.node(turnId) : null;
          this.turnGraph.declareOutput({
            outputId: attemptKey,
            participantId: turnNode?.participantId ?? "other",
            generation: this.lifecycle.generation,
            provider: ev.source,
            turnIds: turnId ? [turnId] : [],
            listenerIds: ["me"],
            evidenceClass: "derived", basis: "code-turn-id",
          });
          this.turnGraph.noteRender({
            outputId: attemptKey, listenerId: "me",
            state: "pending", generation: this.lifecycle.generation,
            provider: ev.source,
          });
        } catch { /* never break the call */ }
        this.record("playback.scheduled", {
          deliveryId: attemptKey, revisionId: ev.revisionId,
          evidenceLevel: "E1",
          sampleRate: ev.sampleRate,
          detail: `segment;source=${ev.source};totalSamples=${ev.totalSamples};tap=${ev.tapInserted ? "worklet" : "none-unknown"};claim=scheduled`,
        });
        return;
      }
      const segId = ev.type === "quantum" ? ev.ack.segmentId : ev.segmentId;
      // Resolve by attempt key OR plain segmentId (latest
      // attempt for that logical segment).
      let seg = this.segments.get(segId);
      if (!seg) {
        for (const cand of this.segments.values()) {
          if (cand.meta.logicalSegmentId === segId ||
              cand.meta.segmentId.endsWith(`#${segId}`)) seg = cand;
        }
      }
      if (!seg) {
        this.staleSegmentEvents += 1;
        this.record("callback.rejected-late", {
          detail: `segment-unknown:${segId}:${ev.type}`,
        });
        return;
      }
      // One canonical trace id per attempt (re-QA4): plain id
      // would collide across attempts and split accounting.
      const canonicalId = seg.meta.segmentId;
      if (ev.type === "quantum") {
        const before = seg.contiguousAckSamples;
        const range = seg.noteGraphQuantum(
          { ...ev.ack, segmentId: seg.meta.segmentId });
        if (!range) {
          if (ev.ack.generation !== seg.meta.generation)
            this.staleSegmentEvents += 1;
          return;
        }
        // Trace at first evidence + each quarter of contiguous ack
        // (bounded; snapshot carries exact ranges).
        const mark = Math.floor(seg.contiguousAckSamples / Math.max(1, seg.meta.totalSamples / 4));
        this.traceSegmentStarted(seg);
        if (before === 0 || mark > (this.segmentTraceMarks.get(canonicalId) ?? 0)) {
          this.segmentTraceMarks.set(canonicalId, mark);
          this.record("playback.rendered", {
            deliveryId: canonicalId, revisionId: seg.meta.revisionId,
            evidenceLevel: "E3", sampleRange: range,
            sampleRate: seg.meta.sampleRate,
            detail: `claim=graph-rendered;contiguousAck=${seg.contiguousAckSamples}/${seg.meta.totalSamples}`,
          });
        }
        return;
      }
      if (seg.isTerminal) return;
      if (ev.estimate) seg.noteEstimate(ev.estimate);
      const outcome = ev.type === "cancelled"
        ? seg.cancel(ev.reason ?? "cancelled", ev.stopFrame ?? null)
        : seg.finish();
      // JTCE-R3 render evidence (own edge only; never upgrades
      // any source/provider association). Graph is frozen once
      // the generation finished (D2): late render evidence is
      // rejected + counted, dead generation never mutated.
      // (R1 segment accounting above is unchanged.)
      try {
        if (this.generationFinished) {
          this.staleTurnGraphEvents += 1;
        } else this.turnGraph.noteRender({
          outputId: canonicalId, listenerId: "me",
          state: outcome === "completed" ? "graph-rendered"
            : outcome === "partial" ? "partial"
            : outcome === "cancelled" ? "cancelled" : "unknown",
          generation: this.lifecycle.generation,
          provider: seg.meta.source,
        });
      } catch { /* never break the call */ }
      // Zero-rendered cancelled/unknown: no started/interrupted
      // overclaim; accounted withdrawal/unknown only (replay-clean).
      if (!seg.renderedRanges.length &&
          (outcome === "cancelled" || outcome === "unknown")) {
        if (outcome === "unknown") {
          this.record("playback.unknown", {
            deliveryId: canonicalId, revisionId: seg.meta.revisionId,
            evidenceLevel: "E1", sampleRate: seg.meta.sampleRate,
            detail: `segment;outcome=unknown;claim=${seg.claim}`,
          });
        }
        this.record("delivery.accounted", { deliveryId: canonicalId, detail: outcome });
        return;
      }
      this.traceSegmentStarted(seg);
      this.record(
        outcome === "completed" ? "playback.completed"
          : outcome === "unknown" ? "playback.unknown"
          : "playback.interrupted",
        {
          deliveryId: canonicalId, revisionId: seg.meta.revisionId,
          evidenceLevel: outcome === "completed" ? "E4"
            : seg.renderedRanges.length ? "E3" : "E1",
          sampleRate: seg.meta.sampleRate,
          detail: `segment;outcome=${outcome};claim=${seg.claim};coverage=${seg.coverage.toFixed(3)};gaps=${seg.gaps().length}` +
            (ev.estimate ? `;estimate=${ev.estimate.method}` : ""),
        },
      );
      this.record("delivery.accounted", { deliveryId: canonicalId, detail: outcome });
    } catch { /* observability must never break the call */ }
  }

  /**
   * JTCE-R2: source capture / submission / response evidence.
   * Generation must match this observable (stale rejected +
   * counted); after Leave/End the guard rejects new capture
   * sessions/quanta, while in-flight submission marks and
   * provider responses still resolve against the ledger —
   * BY DESIGN (LOW 6): they are resolution evidence for turns
   * captured before End, not new capture. Epoch-tagged tap
   * self-flush quanta likewise resolve into their epoch.
   */
  noteSourceEvent(ev: SourceLedgerEvent): void {
    if (!this.enabled) return;
    try {
      if (ev.type === "session-started") {
        if (this.guard("noteSourceEvent:session-started")) return;
        if (ev.meta.generation !== this.lifecycle.generation) {
          this.staleSourceEvents += 1;
          this.record("callback.rejected-late", {
            detail: `source-stale-generation:${ev.meta.sessionId}:g${ev.meta.generation}!=g${this.lifecycle.generation}`,
          });
          return;
        }
        this.sourceLedger.beginSession({
          ...ev.meta, roomId: ev.meta.roomId ?? this.opts.roomId,
        });
        return;
      }
      if (ev.type === "quantum") {
        // MEDIUM 4: an epoch-tagged self-flush quantum is the
        // tap's final partial batch resolving after End — let
        // the ledger account it into its epoch even when this
        // generation already finished. Untagged quanta after
        // Leave/End stay stale-rejected as before.
        if (this.generationFinished && ev.quantum.epoch === undefined) {
          this.staleSourceEvents += 1; return;
        }
        this.sourceLedger.noteQuantum(ev.sessionId, ev.quantum);
        return;
      }
      if (ev.type === "lifecycle") {
        this.sourceLedger.noteLifecycle(ev.sessionId, ev.kind, {
          monoMs: ev.monoMs, sampleRate: ev.sampleRate, detail: ev.detail,
        });
        return;
      }
      if (ev.type === "mark") {
        this.sourceLedger.markRange(ev.sessionId, {
          outcome: ev.outcome, reason: ev.reason, provider: ev.provider,
          monoMs: ev.monoMs, range: ev.range,
          monoStartMs: ev.monoStartMs, monoEndMs: ev.monoEndMs,
        });
        return;
      }
      if (ev.type === "response") {
        this.sourceLedger.noteResponse(ev.response);
        // JTCE-R3: a code-level turn window linking spans is
        // DERIVED evidence (window-estimated ranges), never
        // explicit semantic identity. Aggregate those spans into
        // a canonical utterance and link it to the provider turn
        // named in the response id when present; otherwise the
        // utterance stays unlinked to any turn.
        try {
          const linked = ev.response.linkedSpanIds ?? [];
          if (this.generationFinished && linked.length) {
            // R2 ledger resolution above still resolves by
            // design; the R3 graph is frozen after End (D2).
            this.staleTurnGraphEvents += 1;
            return;
          }
          if (linked.length && ev.response.sessionId) {
            const spans = this.sourceLedger.allSpans()
              .filter((sp) => linked.includes(sp.spanId) &&
                sp.sessionId === ev.response.sessionId);
            if (spans.length) {
              const participantId = spans[0].participantId;
              for (const sp of spans)
                this.turnGraph.declareSpan({
                  spanId: sp.spanId, participantId: sp.participantId,
                  generation: this.lifecycle.generation,
                  provider: ev.response.provider,
                  monoStartMs: sp.monoStartMs, monoEndMs: sp.monoEndMs,
                });
              const utteranceId = this.turnGraph.declareUtterance({
                participantId, generation: this.lifecycle.generation,
                provider: ev.response.provider,
                spanIds: spans.map((sp) => sp.spanId),
                evidenceClass: "derived", basis: "code-turn-window",
              });
              const m = /^groq-(.+)-heard$/.exec(ev.response.responseId);
              if (utteranceId && m) {
                const turnId = this.turnGraph.declareTurn({
                  nativeTurnId: m[1], participantId,
                  generation: this.lifecycle.generation,
                  provider: "groq", utteranceIds: [utteranceId],
                  evidenceClass: "derived", basis: "code-turn-window",
                });
                void turnId;
              }
            }
          }
        } catch { /* never break the call */ }
        return;
      }
      this.sourceLedger.annotateResponse(ev.responseId, {
        linkedSpanIds: ev.linkedSpanIds, annotation: ev.annotation,
      });
    } catch { /* observability must never break the call */ }
  }

  /**
   * JTCE-R3: semantic turn/revision linking. Generation must
   * match; stale rejected + counted. Live events arrive with no
   * utterance evidence and stay unlinked (unknown) — never
   * force-linked by timestamp/order/similarity. Render evidence
   * never upgrades a source/provider edge.
   */
  noteTurnGraphEvent(ev: TurnGraphEvent): void {
    if (!this.enabled) return;
    try {
      // D2: finished-generation rejection for ALL event types.
      // After Leave/End/endCall the graph is frozen; late
      // provider/render/lifecycle events — including an
      // in-flight final for a known turn (explicit decision) —
      // are rejected via guard() (logged) + counted here,
      // never applied to the dead generation.
      if (this.guard(`noteTurnGraphEvent:${ev.type}`)) {
        this.staleTurnGraphEvents += 1;
        return;
      }
      if (ev.type === "provider-event") {
        if (ev.event.generation !== this.lifecycle.generation) {
          this.staleTurnGraphEvents += 1;
          this.record("callback.rejected-late", {
            detail: `turn-graph-stale-generation:g${ev.event.generation}!=g${this.lifecycle.generation}`,
          });
          return;
        }
        this.turnGraph.noteProviderEvent(ev.event);
        return;
      }
      if (ev.type === "render") {
        this.turnGraph.noteRender({
          outputId: ev.outputId, revisionId: ev.revisionId,
          listenerId: ev.listenerId, state: ev.state,
          monoMs: ev.monoMs, generation: this.lifecycle.generation,
          provider: ev.provider,
        });
        return;
      }
      this.turnGraph.noteLifecycle({
        kind: ev.kind, participantId: ev.participantId,
        generation: this.lifecycle.generation,
        provider: ev.provider, detail: ev.detail,
      });
    } catch { /* observability must never break the call */ }
  }

  /** Span ids for a code-level turn window (explicit linking). */
  sourceSpanIdsInWindow(sessionId: string, monoStartMs: number, monoEndMs: number): string[] {
    if (!this.enabled) return [];
    try { return this.sourceLedger.spanIdsInWindow(sessionId, monoStartMs, monoEndMs); }
    catch { return []; }
  }

  /** E5 human confirmation — only from rendered/completed
   * evidence (QA H3); ineligible confirmations are rejected
   * and logged, returning false. */
  noteHumanConfirm(deliveryId: string): boolean {
    if (!this.enabled) return false;
    try {
      if (this.guard("noteHumanConfirm")) return false;
      const d = this.ledger.get(deliveryId);
      if (!d) {
        this.record("transition.rejected", { deliveryId, detail: "human-confirm-unknown-delivery" });
        return false;
      }
      d.humanConfirm(); // throws unless rendered/completed
      this.record("playback.human-confirmed", {
        deliveryId, revisionId: d.revisionId, evidenceLevel: "E5",
      });
      return true;
    } catch {
      this.record("transition.rejected", { deliveryId, detail: "human-confirm-without-render-evidence" });
      return false;
    }
  }

  /** QA M7: wire a real provider session generation. Until
   * this is called the snapshot labels the guard vacuous. */
  noteProviderSessionStarted(): number | null {
    if (!this.enabled) return null;
    if (this.guard("noteProviderSessionStarted")) return null;
    return this.lifecycle.nextProviderGeneration();
  }

  /** Back in foreground after a disconnect: same identity/epoch.
   * After a Leave, a return is a rejoin in a new epoch — but
   * only for other participants; my own Leave finished this
   * generation and the guard rejects it (QA H2). */
  notePresent(participantId: string): void {
    if (!this.enabled) return;
    try {
      if (this.guard("notePresent")) return;
      const p = this.lifecycle.participant(participantId);
      if (p?.presence === "present") return; // deduped return
      if (!p) { this.lifecycle.join(participantId); this.lifecycle.markPresent(participantId); }
      else if (p.presence === "left") {
        this.lifecycle.join(participantId); // new epoch
        this.lifecycle.markPresent(participantId);
        this.record("participant.present", { participantId, detail: "rejoin-new-epoch" });
        return;
      } else if (p.presence === "disconnected" || p.presence === "joining")
        this.lifecycle.markPresent(participantId);
      else return;
      this.record("participant.present", { participantId, detail: "returned" });
    } catch { /* never break the call */ }
  }

  /** Presence lost, intent unknown — call continues.
   * QA L8: repeat disconnects are deduped (visibilitychange +
   * pagehide double-fire) and counted, not re-recorded. */
  noteDisconnect(participantId: string, detail?: string): void {
    if (!this.enabled) return;
    try {
      if (this.guard("noteDisconnect")) return;
      const p = this.lifecycle.participant(participantId);
      if (p?.presence === "disconnected") {
        this.dedupedDisconnects += 1;
        return;
      }
      if (p && (p.presence === "left" || p.presence === "ended")) {
        this.rejectedEntries += 1;
        this.lifecycle.noteRejected("disconnect-after-leave-or-end", participantId);
        this.record("transition.rejected", { participantId, detail: "disconnect-after-leave-or-end" });
        return;
      }
      if (!p) this.ensurePresent(participantId);
      this.lifecycle.disconnect(participantId);
      this.record("participant.disconnected", { participantId, detail });
    } catch { /* never break the call */ }
  }

  /** Intentional departure of one participant; call continues
   * for everyone else. My own Leave finishes this generation
   * locally and accounts pending deliveries; another
   * participant's Leave does not close mine (QA H2). */
  noteLeave(participantId: string, detail?: string): void {
    if (!this.enabled) return;
    try {
      if (this.guard("noteLeave")) return;
      const p = this.lifecycle.participant(participantId);
      if (p?.presence === "left") {
        this.record("transition.rejected", { participantId, detail: "duplicate-leave" });
        return;
      }
      if (!p) this.ensurePresent(participantId);
      this.lifecycle.leave(participantId);
      this.record("participant.left", { participantId, detail });
      if (participantId === "me") {
        this.localCallEnded = true;
        this.closePending("leave");
      }
    } catch { /* never break the call */ }
  }

  /** End for all: tombstones the generation. A repeat End is
   * rejected + logged by the guard (QA H2), not silent. */
  noteEnd(participantId: string, detail?: string): void {
    if (!this.enabled) return;
    try {
      if (this.guard("noteEnd")) return;
      this.ensurePresent(participantId);
      const first = this.lifecycle.end();
      if (!first) return;
      this.localCallEnded = true;
      this.record("session.ended", { participantId, detail });
      this.closePending("end");
    } catch { /* never break the call */ }
  }

  /** Explicit Leave by ANOTHER participant: record their
   * departure WITHOUT finishing my generation — the survivors'
   * session (and trace) continues. */
  noteParticipantLeft(participantId = "other"): void {
    if (!this.enabled) return;
    try {
      if (this.guard("noteParticipantLeft")) return;
      this.ensurePresent(participantId);
      this.lifecycle.leave(participantId);
      this.record("participant.left", {
        participantId, detail: "explicit-leave:survivors-continue",
      });
    } catch { /* never break the call */ }
  }

  /**
   * QA H2: the page's single endCall entry. Maps the reason to
   * the correct participant/outcome, accounts everything
   * pending, and finishes the generation for ANY reason — the
   * next call in this tab always spawns a fresh generation.
   */
  noteEndCall(reason: string, opts?: { quiet?: boolean; endForAll?: boolean }): void {
    if (!this.enabled) return;
    try {
      if (this.guard("noteEndCall")) return;
      const m = mapEndCallReason(reason, opts);
      this.endCallAction = m.action;
      this.ensurePresent(m.participantId);
      if (m.outcome === "ended") {
        this.lifecycle.end();
        this.localCallEnded = true;
        this.record("session.ended", {
          participantId: m.participantId, detail: `${m.action}:${reason}`,
        });
        this.closePending("end");
      } else if (m.outcome === "left") {
        this.lifecycle.leave(m.participantId);
        this.record("participant.left", {
          participantId: m.participantId, detail: `${m.action}:${reason}`,
        });
        this.localCallEnded = true;
        this.closePending(m.participantId === "me" ? "leave" : "close");
      } else {
        this.lifecycle.disconnect(m.participantId);
        this.record("participant.disconnected", {
          participantId: m.participantId, detail: `${m.action}:${reason}`,
        });
        this.localCallEnded = true;
        this.closePending("close");
      }
    } catch { /* never break the call */ }
  }

  private closePending(reason: "leave" | "end" | "close"): void {
    // JTCE-R4: End/Leave cancels clock sync terminally — no
    // probes after End, late replies rejected + counted.
    try {
      this.clockMesh?.end();
      if (this.clockTimer) { clearInterval(this.clockTimer); this.clockTimer = null; }
    } catch { /* never break teardown */ }
    // JTCE-R2: capture sessions end with the generation; later
    // quanta are rejected+counted by the ledger, never appended.
    try {
      this.sourceLedger.endAll(
        typeof performance !== "undefined" ? performance.now() : Date.now(),
        `closed-at-${reason}`,
      );
    } catch { /* never break teardown */ }
    for (const turn of this.source.closeAllUnknown(this.anchor(), `closed-at-${reason}`)) {
      this.record("source.turn-unknown", {
        participantId: turn.participantId, utteranceId: turn.utteranceId,
        detail: `closed-at-${reason}`,
      });
    }
    this.openSourceTurn.clear();
    for (const d of this.ledger.closeAll(reason)) {
      this.record("delivery.accounted", {
        deliveryId: d.deliveryId, detail: `${d.state}:${d.interruptReason ?? reason}`,
      });
    }
    this.activePlayback.clear();
    for (const seg of this.segments.values()) {
      if (seg.isTerminal) continue;
      const outcome = seg.cancel(`closed-at-${reason}`);
      this.record("delivery.accounted", {
        deliveryId: seg.meta.segmentId, detail: `${outcome}:closed-at-${reason}`,
      });
    }
  }

  reconciliation(): ReconciliationReport | null {
    if (!this.enabled) return null;
    return reconcile(this.ledger.all(), {
      blockedDuplicateAttempts: this.ledger.blockedDuplicateAttempts,
      droppedDeliveries: this.ledger.droppedDeliveries,
    });
  }

  /* ---- JTCE-R4 clock sync + latency uncertainty ---- */

  /** Attach a PeerJS data peer for clock sync (flag-on only).
   * `send` wraps conn.send({type:"jtce-clock", msg}). The
   * deterministic initiator probes; the other side replies. */
  attachClockPeer(
    localId: string, remoteId: string,
    send: (msg: SyncMessage) => void,
    audio?: () => import("./clock-sync").AudioClockLike | null,
  ): void {
    if (!this.enabled || !localId || !remoteId || localId === remoteId) return;
    try {
      if (this.guard("attachClockPeer")) return;
      if (!this.localClock) this.localClock = browserLocalClock(audio);
      this.clockSenders.set(remoteId, send);
      if (!this.clockMesh || this.clockMesh.localId !== localId)
        this.clockMesh = new ClockSyncMesh(localId, this.localClock,
          (remote, msg) => this.clockSenders.get(remote)?.(msg));
      // Every attach = new incarnation generation for that
      // pair (reconnect / ID reuse / rejoin after departure):
      // the old estimate is never reused and a stale-incarnation
      // reply is rejected by generation, even though seq
      // restarts on the recreated pair.
      const now = this.localClock.nowMs();
      this.clockMesh.addPeer(remoteId, ++this.clockIncarnation, now);
      if (!this.clockTimer && typeof setInterval !== "undefined") {
        this.clockTimer = setInterval(() => {
          try { this.clockMesh?.tick(this.localClock?.nowMs() ?? 0); }
          catch { /* observer only */ }
        }, 100);
        (this.clockTimer as { unref?: () => void }).unref?.();
      }
      this.clockMesh.tick(now);
    } catch { /* observability must never break the call */ }
  }

  /** Inbound jtce-clock message from a data connection. After
   * End it is rejected + counted; no reply is ever sent. */
  handleClockMessage(remoteId: string, msg: SyncMessage): void {
    if (!this.enabled) return;
    try {
      if (this.generationFinished || !this.clockMesh || !this.localClock) {
        this.staleClockEvents += 1;
        return;
      }
      this.clockMesh.onMessage(remoteId, msg, this.localClock.nowMs());
    } catch { /* observer only */ }
  }

  /** Departure ends/removes only that peer's pair (D3) and
   * drops its sender, so nothing can be sent to it again
   * unless it explicitly re-attaches. */
  noteClockPeerGone(remoteId: string): void {
    if (!this.enabled) return;
    this.clockSenders.delete(remoteId);
    if (!this.clockMesh) return;
    try { this.clockMesh.noteDeparture(remoteId); } catch { /* noop */ }
  }

  /** Peer-id replacement (rejoin under a NEW PeerJS id, same
   * person): depart the OLD id (pair removed, slot freed,
   * sender dropped, departure counted once) AND re-attach the
   * new id if its data connection already opened. Attach order
   * must not matter: in a 3-party call the new id's first
   * attach is over-cap rejected while the old id still holds
   * the slot — but attachClockPeer stored its sender before
   * the rejection, so retrying here (after departing the old
   * id) gives the new id its pair + probes. If replacement
   * happens first, no sender exists yet and the later normal
   * attach succeeds into the freed slot. If the new id
   * already has a pair (1:1 rejoin under the cap), it is left
   * untouched — no incarnation reset. */
  noteClockPeerReplaced(oldId: string, newId: string): void {
    if (!this.enabled || !oldId || oldId === newId) return;
    try {
      const sender = newId ? this.clockSenders.get(newId) : undefined;
      const localId = this.clockMesh?.localId;
      const alreadyPaired = !!(newId && this.clockMesh?.pairFor(newId));
      this.noteClockPeerGone(oldId);
      if (sender && localId && newId && !alreadyPaired)
        this.attachClockPeer(localId, newId, sender);
    } catch { /* observability must never break the call */ }
  }

  /** Background/sleep: new local mapping epoch, pairs invalid. */
  noteClockBackground(): void {
    if (!this.enabled || !this.clockMesh) return;
    try {
      if (this.guard("noteClockBackground")) return;
      this.clockMesh.noteLocalBackground();
    } catch { /* noop */ }
  }

  /** Record a frozen latency decision (interval + eligibility;
   * association-gated, negative preserved, never clamped). */
  noteLatency(input: {
    id: string; source: Interval; sourceParticipant: string;
    render: Interval; listenerParticipant: string;
    association: AssociationClass; remoteId?: string;
    sourceEpoch?: number; renderEpoch?: number;
  }): LatencyDecision | null {
    if (!this.enabled) return null;
    try {
      if (this.guard("noteLatency")) return null;
      const now = this.localClock?.nowMs() ?? 0;
      const pair = input.remoteId ? this.clockMesh?.pairFor(input.remoteId) : null;
      // D4: pair.estimate() is null pre-sync (diagnostic-only
      // until synced at >=6 valid), so no benchmark/high
      // decision can be frozen from a pre-sync estimate.
      const decision = measureLatencyPure({
        id: input.id, source: input.source,
        sourceParticipant: input.sourceParticipant,
        render: input.render,
        listenerParticipant: input.listenerParticipant,
        association: input.association,
        estimate: pair ? pair.estimate(now) : null,
        sameClock: input.sourceParticipant === input.listenerParticipant,
        generation: this.lifecycle.generation,
        sourceEpoch: input.sourceEpoch ?? this.localClock?.epoch ?? 1,
        renderEpoch: input.renderEpoch ?? this.localClock?.epoch ?? 1,
        expectedEpoch: this.localClock?.epoch ?? 1,
      });
      return this.latencyLedger.record(decision);
    } catch { return null; }
  }

  clockSyncSnapshot(): object | null {
    if (!this.enabled) return null;
    const now = this.localClock?.nowMs() ?? 0;
    return {
      mesh: this.clockMesh ? this.clockMesh.snapshot(now) : null,
      latency: this.latencyLedger.summary(),
      latencyDecisions: this.latencyLedger.all().slice(-50),
      staleClockEvents: this.staleClockEvents,
      note: "offset intervals, not perfect sync; no mouth-to-ear claim",
    };
  }


  /** JTCE-R5: explicit policy selection. Active only when the
   * gate passes (Preview + ?jtce=1 + harness + explicit
   * policy); production ignores overrides. Returns the gate
   * result; never drives live call audio.
   *
   * Selection rule (fix round 2 R1, decided + documented):
   * the FIRST ACCEPTED policy selection wins for the life of
   * this facade — an active P0–P4 selection or a P5
   * logging-only selection, symmetrically (P5-then-P2 is
   * refused exactly like P2-then-P5). Once a policy is
   * established, ANY subsequent selection call is refused
   * and honoured as a refusal regardless of its gate shape:
   * different policy, same policy, P5, invalid policy, null
   * explicit policy, production, local/unknown deployment,
   * flag-off, or no harness — none of them overwrites the
   * stored gate, the registry, the snapshot, or what the
   * harness runs; the caller gets an explicit
   * `recovery-policy-already-active:<first>` refusal echoing
   * the attempted inputs. An inactive/refused shape BEFORE
   * any accepted selection (e.g. a production selection on
   * a fresh facade) establishes no policy: it stores that
   * gate, counts as refused, blocks the harness, and a
   * later valid selection can still establish the first
   * policy. There is no re-selection or policy switching
   * within a facade generation. */
  selectRecovery(input: RecoveryGateInput): RecoveryGateResult | null {
    if (!this.enabled) return null;
    try {
      const gate = recoveryGate({ ...input, jtceFlag: input.jtceFlag && this.enabled });
      const stored = this.recoveryGateResult;
      const existing = this.recoveryRegistry?.policyFor("me") ??
        (stored && (stored.active || stored.loggingOnly)
          ? stored.policy : null);
      if (existing) {
        this.recoveryRefused++;
        return { active: false, loggingOnly: false, policy: existing,
          reason: `recovery-policy-already-active:${existing}`,
          deployment: gate.deployment, jtceFlag: gate.jtceFlag,
          testHarnessSession: gate.testHarnessSession,
          explicitPolicy: gate.explicitPolicy };
      }
      if ((gate.active || gate.loggingOnly) && gate.policy) {
        // Register P5 too: the registry/snapshot must show
        // the established logging-only policy, so a later
        // active selection is refused against it (R1).
        this.recoveryRegistry ??= new RecoveryExecutorRegistry();
        if (!this.recoveryRegistry.register("me", gate.policy)) {
          this.recoveryRefused++;
          const cur = this.recoveryRegistry.policyFor("me");
          return { active: false, loggingOnly: false, policy: cur,
            reason: `recovery-policy-already-active:${cur}`,
            deployment: gate.deployment, jtceFlag: gate.jtceFlag,
            testHarnessSession: gate.testHarnessSession,
            explicitPolicy: gate.explicitPolicy };
        }
      }
      this.recoveryGateResult = gate;
      if (!gate.active && !gate.loggingOnly) this.recoveryRefused++;
      return gate;
    } catch { return null; }
  }

  /** JTCE-R5 test-harness run (simulation/shadow/logging).
   * Refused unless the gate passed for this policy. */
  runRecoveryHarness(
    scenario: RecoveryScenarioInput,
    mode: "deterministic-sim" | "shadow" | "active-preview" = "deterministic-sim",
  ): RecoveryRunResult | null {
    if (!this.enabled) return null;
    try {
      // Revalidate the stored gate; never trust the object.
      const gate = revalidateRecoveryGate(this.recoveryGateResult);
      if (!gate || (!gate.active && !gate.loggingOnly) || !gate.policy) {
        this.recoveryRefused++;
        return null;
      }
      // Registry must agree with the stored gate for active
      // AND P5 logging-only selections alike (R1).
      if (this.recoveryRegistry?.policyFor("me") !== gate.policy) {
        this.recoveryRefused++;
        return null;
      }
      const result = runRecovery(scenario, gate.policy,
        { mode: gate.loggingOnly ? "deterministic-sim" : mode, gate });
      this.recoveryLastRun = result;
      return result;
    } catch { this.recoveryRefused++; return null; }
  }

  recoverySnapshot(): object | null {
    if (!this.enabled) return null;
    return { ...recoverySnapshot(this.recoveryGateResult,
      this.recoveryRegistry, this.recoveryLastRun),
      refused: this.recoveryRefused };
  }

  /** JTCE-R5.5: explicit variant selection. Active only
   * Preview + ?jtce=1 + harness + explicit variant;
   * production ignores overrides. First accepted selection
   * wins (same rule as R5); never drives live call audio. */
  selectAlignment(input: AlignmentGateInput): AlignmentGateResult | null {
    if (!this.enabled) return null;
    try {
      const gate = alignmentGate({ ...input, jtceFlag: input.jtceFlag && this.enabled });
      const stored = this.alignmentGateResult;
      if (stored?.active && stored.variant) {
        this.alignmentRefused++;
        return { ...gate, active: false, variant: stored.variant,
          reason: `alignment-variant-already-active:${stored.variant}` };
      }
      this.alignmentGateResult = gate;
      if (gate.active && gate.variant) {
        this.alignmentAnalyzer = new AlignmentAnalyzer(gate.variant);
      } else {
        this.alignmentRefused++;
      }
      return gate;
    } catch { return null; }
  }

  /** JTCE-R5.5 harness: feed PCM chunks to the analyzer.
   * Refused unless the gate passed. PCM is consumed and
   * dropped by the analyzer; nothing is stored or sent. */
  runAlignmentHarness(
    chunks: readonly Float32Array[], meta: AlignmentPushMeta,
  ): BoundaryCandidate[] | null {
    if (!this.enabled) return null;
    try {
      const gate = revalidateAlignmentGate(this.alignmentGateResult);
      if (!gate?.active || !gate.variant || !this.alignmentAnalyzer ||
          this.alignmentAnalyzer.variant !== gate.variant) {
        this.alignmentRefused++;
        return null;
      }
      const out: BoundaryCandidate[] = [];
      for (const c of chunks) out.push(...this.alignmentAnalyzer.pushPcm(c, meta));
      return out;
    } catch { this.alignmentRefused++; return null; }
  }

  /** Evaluate a candidate against frozen eligibility.
   * Fallback is always P0. */
  evaluateAlignment(
    cand: BoundaryCandidate, ctx: AlignmentGateContext,
  ): object | null {
    if (!this.enabled) return null;
    try {
      const gate = revalidateAlignmentGate(this.alignmentGateResult);
      if (!gate?.active || !this.alignmentAnalyzer) {
        this.alignmentRefused++; return null;
      }
      // Provenance + variant binding (QA H1): only candidates
      // this analyzer issued, in the current epoch, under the
      // gated variant, may be evaluated through the facade.
      const canonical = cand
        ? this.alignmentAnalyzer.issuedCandidate(cand.id, cand.epoch)
        : null;
      if (!cand || cand.variant !== gate.variant || !canonical) {
        this.alignmentRefused++;
        return { accepted: false, fallbackPolicy: "P0",
          reasons: ["candidate-not-issued-by-analyzer"],
          rewindMs: null, evidenceClass: cand?.evidenceClass ?? "acoustic",
          acousticConfidence: cand?.acousticConfidence ?? 0,
          semanticConfidence: null, transcriptVetoed: false,
          transcriptConfirmed: false };
      }
      // Evaluate the canonical stored candidate, never
      // caller-mutated content (QA H1).
      return evaluateAlignmentCandidate(canonical,
        { ...ctx, epoch: this.alignmentAnalyzer.currentEpoch });
    } catch { this.alignmentRefused++; return null; }
  }

  alignmentSnapshot(): object | null {
    if (!this.enabled) return null;
    return alignmentSnapshot(this.alignmentGateResult,
      this.alignmentAnalyzer, this.alignmentRefused);
  }

  snapshot(): object | null {
    if (!this.enabled) return null;
    const deliveries = this.ledger.all();
    const turns = this.source.turns();
    return {
      schema: "jtce-trace/1",
      enabled: true,
      evidenceRung: this.evidenceRung,
      physicalPhone: this.physicalPhone,
      // QA H1: asserted until measured; no latency claims.
      clockUncertaintyBasis: "asserted-unmeasured",
      latencyClaimsAllowed: false,
      generation: this.lifecycle.generation,
      sessionState: this.lifecycle.state,
      tombstoned: this.lifecycle.tombstoned,
      generationFinished: this.generationFinished,
      localCallEnded: this.localCallEnded,
      endCallAction: this.endCallAction,
      // QA M7: wired or explicitly vacuous, never implied.
      providerGeneration: {
        current: this.lifecycle.providerGenerationWired
          ? this.lifecycle.currentProviderGeneration
          : null,
        wired: this.lifecycle.providerGenerationWired,
        label: this.lifecycle.providerGenerationWired
          ? "wired"
          : "vacuous-not-wired",
      },
      roster: this.lifecycle.roster(),
      sourceTurnsTotal: turns.length,
      sourceTurns: turns.slice(-SNAPSHOT_ARRAY_CAP).map((t) => ({
        utteranceId: t.utteranceId, participantId: t.participantId,
        state: t.state,
        sampleRange: t.sampleRange ? { ...t.sampleRange } : null,
        sampleRate: t.sampleRate, provenance: t.provenance,
        boundaryMethod: t.boundaryMethod, peakHoldMs: t.peakHoldMs,
        unknownReason: t.unknownReason,
        audioRetained: t.audioRetained,
      })),
      deliveriesTotal: deliveries.length,
      deliveries: deliveries.slice(-SNAPSHOT_ARRAY_CAP).map((d) => ({
        deliveryId: d.deliveryId, revisionId: d.revisionId,
        listenerId: d.listenerId, state: d.state, evidence: d.evidence,
        heardConfirmed: d.heardConfirmed,
        critical: d.critical, foreground: d.foreground,
        coverage: d.coverage, deliveredEvidenced: d.deliveredEvidenced,
        supersededAfterRender: d.supersededAfterRender,
        overshootClampedSamples: d.overshootClampedSamples,
        totalRange: d.totalRange ? { ...d.totalRange } : null,
        renderedRanges: d.renderedRanges.map((r) => ({ ...r })),
      })),
      reconciliation: this.reconciliation(),
      renderedSegments: summarizeSegments([...this.segments.values()]),
      sourceLedger: this.sourceLedger.snapshot(),
      fourTracks: this.sourceLedger.fourTracks(
        [...this.segments.values()].slice(-SNAPSHOT_ARRAY_CAP).map((s) => s.snapshot()),
      ),
      staleSourceEvents: this.staleSourceEvents,
      turnGraph: this.turnGraph.snapshot(),
      clockSync: this.clockSyncSnapshot(),
      recovery: this.recoverySnapshot(),
      alignment: this.alignmentSnapshot(),
      staleTurnGraphEvents: this.staleTurnGraphEvents,
      renderedSegmentList: [...this.segments.values()]
        .slice(-SNAPSHOT_ARRAY_CAP).map((s) => s.snapshot()),
      staleSegmentEvents: this.staleSegmentEvents,
      blockedDuplicateAttempts: this.ledger.blockedDuplicateAttempts,
      dedupedDisconnects: this.dedupedDisconnects,
      duplicateStops: this.duplicateStops,
      rejectedEntries: this.rejectedEntries,
      // QA M6: every drop/invalid is in the snapshot.
      droppedEvents: this.trace.droppedEvents,
      invalidEvents: this.trace.invalidEvents,
      droppedTurns: this.source.droppedTurns,
      droppedDeliveries: this.ledger.droppedDeliveries,
      droppedRejected: this.lifecycle.droppedRejected,
      rejectedCallbacks: this.lifecycle.rejected
        .slice(-SNAPSHOT_ARRAY_CAP).map((r) => ({ ...r })),
      replay: replayJtceTrace(this.trace.exportTrace(Date.now())),
      events: this.trace.snapshot(),
    };
  }

  /** Explicit, user-initiated export. No persistence, no send. */
  exportTrace(): JtceTraceExport | null {
    if (!this.enabled) return null;
    return this.trace.exportTrace(Date.now());
  }
}
