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
 */
import { browserClock, JtceClock, type ClockAnchor } from "./clock";
import { SessionLifecycle } from "./lifecycle";
import { PlaybackDelivery } from "./playback";
import { DeliveryLedger, deliveryIdFor, reconcile, type ReconciliationReport } from "./reconciliation";
import { SourceAnchorTracker } from "./source-anchor";
import { TraceRecorder, type EvidenceRung, type JtceEventKind, type JtceTraceExport } from "./trace";

// Explicit re-exports (Turbopack does not statically resolve
// `export *` through .js-extension paths).
export {
  CLOCK_MAX_UNCERTAINTY_MS, CLOCK_TARGET_UNCERTAINTY_MS, JtceClock,
  browserClock, clockSuitability, combinedUncertaintyMs,
  latencyClaimAllowed, msToSamples, samplesToMs,
  type ClockAnchor, type ClockDomain, type ClockSources, type ClockSuitability,
} from "./clock";
export {
  JTCE_FLAG_PARAM, JTCE_FLAG_STORAGE_KEY, readJtceFlag, resolveJtceFlag,
} from "./flag";
export {
  SessionLifecycle,
  type Participant, type PresenceState, type RejectedCallback, type SessionState,
} from "./lifecycle";
export {
  PlaybackDelivery, mergeRanges, rangeCoverage,
  type EvidenceLevel, type PlaybackState, type SampleRange,
} from "./playback";
export {
  DeliveryLedger, accountedOutcome, deliveryIdFor, reconcile,
  type AccountedOutcome, type ReconciliationReport,
} from "./reconciliation";
export {
  SourceAnchorTracker,
  type SampleProvenance, type SourceTurnAnchor,
} from "./source-anchor";
export {
  JTCE_TRACE_SCHEMA, TraceRecorder, validateJtceEvent,
  type EvidenceRung, type JtceEvent, type JtceEventKind, type JtceTraceExport,
} from "./trace";

export class JtceObservable {
  readonly lifecycle: SessionLifecycle;
  private trace: TraceRecorder;
  private source = new SourceAnchorTracker();
  private ledger = new DeliveryLedger();
  private openSourceTurn = new Map<string, string>(); // participant -> utteranceId
  private activePlayback = new Map<string, PlaybackDelivery>(); // source -> delivery
  private playbackSeq = 0;

  constructor(
    readonly enabled: boolean,
    private opts: {
      roomId: string | null;
      generation?: number;
      evidenceRung?: EvidenceRung;
      clock?: JtceClock;
    },
  ) {
    this.lifecycle = new SessionLifecycle(opts.generation ?? 1);
    this.trace = new TraceRecorder({
      roomId: opts.roomId,
      roomGeneration: this.lifecycle.generation,
      evidenceRung: opts.evidenceRung ?? "LIVE",
    });
    this.clock = opts.clock ?? browserClock();
  }
  private clock: JtceClock;

  private anchor(samplePosition?: number | null, sampleRate?: number | null): ClockAnchor {
    return this.clock.anchor({
      domain: samplePosition != null ? "audio-context" : "performance",
      samplePosition: samplePosition ?? null,
      sampleRate: sampleRate ?? null,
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
        providerSessionGeneration: this.lifecycle.currentProviderGeneration || null,
        clock: this.anchor(extra?.samplePosition, extra?.sampleRate),
        sampleRange: extra?.sampleRange ?? null,
        evidenceLevel: extra?.evidenceLevel ?? null,
        detail: extra?.detail ?? null,
      });
    } catch {
      /* observability must never break the call */
    }
  }

  /** Call screen opened (flag on only). */
  start(participantId: string): void {
    if (!this.enabled) return;
    try {
      this.lifecycle.activate();
      this.lifecycle.join(participantId);
      this.lifecycle.markPresent(participantId);
      this.record("session.created", { participantId });
      this.record("session.active", { participantId });
      this.record("participant.present", { participantId });
    } catch { /* never break the call */ }
  }

  /** Capture point: local speaking transition (source anchor). */
  noteSpeaking(
    participantId: string,
    speaking: boolean,
    audio?: { samplePosition: number | null; sampleRate: number | null },
  ): void {
    if (!this.enabled) return;
    try {
      if (speaking) {
        if (this.openSourceTurn.has(participantId)) return;
        const turn = this.source.beginTurn({
          participantId,
          clock: this.anchor(audio?.samplePosition, audio?.sampleRate),
        });
        this.openSourceTurn.set(participantId, turn.utteranceId);
        this.record("source.turn-started", {
          participantId, utteranceId: turn.utteranceId,
          samplePosition: audio?.samplePosition, sampleRate: audio?.sampleRate,
          detail: `provenance=${turn.provenance}`,
        });
      } else {
        const id = this.openSourceTurn.get(participantId);
        if (!id) return;
        this.openSourceTurn.delete(participantId);
        const turn = this.source.endTurn(id, this.anchor(audio?.samplePosition, audio?.sampleRate));
        this.record(turn.state === "anchored" ? "source.turn-ended" : "source.turn-unknown", {
          participantId, utteranceId: id,
          sampleRange: turn.sampleRange ?? undefined,
          samplePosition: audio?.samplePosition, sampleRate: audio?.sampleRate,
          detail: `provenance=${turn.provenance};audioRetained=false`,
        });
      }
    } catch { /* never break the call */ }
  }

  /**
   * Playback point: a voice-over source started/stopped on this
   * phone. The aggregate browser signal evidences start (E2)
   * only — no rendered sample ranges — so stop closes the
   * delivery `unknown`, never `completed`, and heard is never
   * inferred. A start arriving after End is a late callback:
   * rejected + logged, page behaviour unchanged.
   */
  noteVoiceOverSource(source: string, playing: boolean, listenerId = "me"): void {
    if (!this.enabled) return;
    try {
      if (playing) {
        if (!this.lifecycle.acceptCallback({
          roomGeneration: this.lifecycle.generation,
          detail: `voice-over-start:${source}`,
        })) {
          this.record("callback.rejected-late", { detail: `voice-over-start:${source}` });
          return;
        }
        if (this.activePlayback.has(source)) return;
        const revisionId = `vo-${source}-${++this.playbackSeq}`;
        const d = new PlaybackDelivery(
          deliveryIdFor(this.lifecycle.generation, revisionId, listenerId),
          revisionId, listenerId, null, null,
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
        if (!d) return;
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

  /** Back in foreground after a disconnect: same identity/epoch. */
  notePresent(participantId: string): void {
    if (!this.enabled) return;
    try {
      const p = this.lifecycle.participant(participantId);
      if (!p) { this.lifecycle.join(participantId); this.lifecycle.markPresent(participantId); }
      else if (p.presence === "disconnected" || p.presence === "joining")
        this.lifecycle.markPresent(participantId);
      else return;
      this.record("participant.present", { participantId, detail: "returned" });
    } catch { /* never break the call */ }
  }

  /** True when this observable's generation is finished (End
   * tombstone, or the local participant left) — a new call in
   * the same tab must start a NEW generation, never resurrect
   * this one. A mere disconnect returns false (rejoin resumes). */
  get generationFinished(): boolean {
    if (!this.enabled) return false;
    if (this.lifecycle.tombstoned) return true;
    const me = this.lifecycle.participant("me");
    return me?.presence === "left" || me?.presence === "ended";
  }

  /** Presence lost, intent unknown — call continues. */
  noteDisconnect(participantId: string, detail?: string): void {
    if (!this.enabled) return;
    try {
      if (!this.lifecycle.participant(participantId)) {
        this.lifecycle.join(participantId);
        this.lifecycle.markPresent(participantId);
      }
      this.lifecycle.disconnect(participantId);
      this.record("participant.disconnected", { participantId, detail });
    } catch { /* never break the call */ }
  }

  /** Intentional departure of one participant; call continues
   * for everyone else. Pending deliveries accounted. */
  noteLeave(participantId: string, detail?: string): void {
    if (!this.enabled) return;
    try {
      if (!this.lifecycle.participant(participantId)) {
        this.lifecycle.join(participantId);
        this.lifecycle.markPresent(participantId);
      }
      this.lifecycle.leave(participantId);
      this.record("participant.left", { participantId, detail });
      this.closePending("leave");
    } catch { /* never break the call */ }
  }

  /** End for all: tombstones the generation. Idempotent. */
  noteEnd(participantId: string, detail?: string): void {
    if (!this.enabled) return;
    try {
      const first = this.lifecycle.end();
      if (!first) return;
      this.record("session.ended", { participantId, detail });
      this.closePending("end");
    } catch { /* never break the call */ }
  }

  private closePending(reason: "leave" | "end"): void {
    for (const turn of this.source.closeAllUnknown(this.anchor())) {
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
  }

  reconciliation(): ReconciliationReport | null {
    if (!this.enabled) return null;
    return reconcile(this.ledger.all(), {
      blockedDuplicateAttempts: this.ledger.blockedDuplicateAttempts,
    });
  }

  snapshot(): object | null {
    if (!this.enabled) return null;
    return {
      schema: "jtce-trace/1",
      enabled: true,
      generation: this.lifecycle.generation,
      sessionState: this.lifecycle.state,
      tombstoned: this.lifecycle.tombstoned,
      roster: this.lifecycle.roster(),
      sourceTurns: this.source.turns().map((t) => ({
        utteranceId: t.utteranceId, participantId: t.participantId,
        state: t.state, sampleRange: t.sampleRange,
        sampleRate: t.sampleRate, provenance: t.provenance,
        audioRetained: t.audioRetained,
      })),
      deliveries: this.ledger.all().map((d) => ({
        deliveryId: d.deliveryId, state: d.state, evidence: d.evidence,
        heardConfirmed: d.heardConfirmed,
      })),
      reconciliation: this.reconciliation(),
      rejectedCallbacks: this.lifecycle.rejected,
      events: this.trace.snapshot(),
    };
  }

  /** Explicit, user-initiated export. No persistence, no send. */
  exportTrace(): JtceTraceExport | null {
    if (!this.enabled) return null;
    return this.trace.exportTrace(Date.now());
  }
}
