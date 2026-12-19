/**
 * JTCE-001 event/timing contract — schema `jtce-trace/1`.
 * One versioned event shape for source, engine, provider and
 * reception events. In-memory / session only: this module never
 * writes localStorage, never POSTs, and retains no audio.
 * Export is an explicit, user-initiated call (`exportTrace()`),
 * returning plain JSON the caller may save/share deliberately.
 * Evidence rung is labelled (Astra: SIMULATED / RECORDED / LIVE /
 * HUMAN-EVALUATED, never blended).
 */
import type { ClockAnchor } from "./clock";

export const JTCE_TRACE_SCHEMA = "jtce-trace/1";
export type EvidenceRung = "SIMULATED" | "RECORDED" | "LIVE" | "HUMAN-EVALUATED";

export type JtceEventKind =
  | "session.created" | "session.active" | "session.ended"
  | "participant.joining" | "participant.present"
  | "participant.disconnected" | "participant.left" | "participant.ended"
  | "source.turn-started" | "source.turn-ended" | "source.turn-unknown"
  | "revision.created"
  | "playback.queued" | "playback.scheduled" | "playback.started"
  | "playback.rendered" | "playback.paused" | "playback.resumed"
  | "playback.completed" | "playback.interrupted" | "playback.unknown"
  | "playback.human-confirmed"
  | "delivery.accounted" | "delivery.duplicate-blocked"
  | "callback.rejected-late" | "transition.rejected";

export interface JtceEvent {
  schema: typeof JTCE_TRACE_SCHEMA;
  /** Ordering only — a logical tick, NEVER presented as ms. */
  seq: number;
  kind: JtceEventKind;
  roomGeneration: number;
  participantId: string | null;
  utteranceId: string | null;
  revisionId: string | null;
  deliveryId: string | null;
  providerSessionGeneration: number | null;
  clock: ClockAnchor;
  /** Sample range [start, end) in the event's audio stream. */
  sampleRange: { start: number; end: number } | null;
  evidenceLevel: string | null; // E0…E5 where applicable
  detail: string | null;
}

export interface JtceTraceExport {
  schema: typeof JTCE_TRACE_SCHEMA;
  evidenceRung: EvidenceRung;
  roomId: string | null;
  roomGeneration: number;
  exportedAtWallMs: number;
  /** Honesty labels that travel with the data. */
  retention: "in-memory-session-only";
  audioRetained: false;
  events: JtceEvent[];
  droppedEvents: number;
}

const KINDS = new Set<string>([
  "session.created","session.active","session.ended",
  "participant.joining","participant.present","participant.disconnected",
  "participant.left","participant.ended","source.turn-started",
  "source.turn-ended","source.turn-unknown","revision.created",
  "playback.queued","playback.scheduled","playback.started",
  "playback.rendered","playback.paused","playback.resumed",
  "playback.completed","playback.interrupted","playback.unknown",
  "playback.human-confirmed","delivery.accounted",
  "delivery.duplicate-blocked","callback.rejected-late","transition.rejected",
]);

export function validateJtceEvent(e: unknown): string[] {
  const errs: string[] = [];
  if (!e || typeof e !== "object") return ["event is not an object"];
  const v = e as Partial<JtceEvent>;
  if (v.schema !== JTCE_TRACE_SCHEMA) errs.push(`schema must be ${JTCE_TRACE_SCHEMA}`);
  if (!Number.isInteger(v.seq) || (v.seq as number) < 0) errs.push("seq must be a non-negative integer (ordering only)");
  if (!v.kind || !KINDS.has(v.kind)) errs.push(`unknown kind: ${String(v.kind)}`);
  if (!Number.isInteger(v.roomGeneration) || (v.roomGeneration as number) < 1)
    errs.push("roomGeneration must be a positive integer");
  const c = v.clock;
  if (!c || typeof c !== "object") errs.push("clock anchor missing");
  else {
    if (!Number.isFinite(c.monotonicMs)) errs.push("clock.monotonicMs must be finite ms");
    if (!Number.isFinite(c.wallMs)) errs.push("clock.wallMs must be finite ms");
    if (!c.domain) errs.push("clock.domain missing");
    if (!c.offsetMethod) errs.push("clock.offsetMethod missing (method must be stated)");
    if (!Number.isFinite(c.uncertaintyMs) || (c.uncertaintyMs as number) < 0)
      errs.push("clock.uncertaintyMs must be a stated non-negative number");
    if (c.samplePosition !== null && c.samplePosition !== undefined &&
        (!Number.isFinite(c.samplePosition) || (c.samplePosition as number) < 0))
      errs.push("clock.samplePosition must be null or >= 0");
    if (c.sampleRate !== null && c.sampleRate !== undefined && !(Number(c.sampleRate) > 0))
      errs.push("clock.sampleRate must be null or > 0");
  }
  if (v.sampleRange) {
    const { start, end } = v.sampleRange;
    if (!(start >= 0) || !(end >= start)) errs.push("sampleRange must satisfy 0 <= start <= end");
  }
  if (v.evidenceLevel !== null && v.evidenceLevel !== undefined &&
      !/^E[0-5]$/.test(v.evidenceLevel))
    errs.push("evidenceLevel must be E0…E5 or null");
  return errs;
}

export class TraceRecorder {
  private events: JtceEvent[] = [];
  private seq = 0;
  droppedEvents = 0;
  constructor(
    private opts: {
      roomId: string | null;
      roomGeneration: number;
      evidenceRung: EvidenceRung;
      maxEvents?: number;
    },
  ) {}

  record(input: Omit<JtceEvent, "schema" | "seq" | "roomGeneration">): JtceEvent {
    const event: JtceEvent = {
      ...input,
      schema: JTCE_TRACE_SCHEMA,
      seq: this.seq++,
      roomGeneration: this.opts.roomGeneration,
    };
    const errs = validateJtceEvent(event);
    if (errs.length) throw new Error(`jtce trace: invalid event: ${errs.join("; ")}`);
    const cap = this.opts.maxEvents ?? 2000;
    if (this.events.length >= cap) {
      // Bounded memory; drops are counted, never silent.
      this.events.shift();
      this.droppedEvents += 1;
    }
    this.events.push(event);
    return event;
  }

  snapshot(): JtceEvent[] {
    return this.events.map((e) => ({ ...e, clock: { ...e.clock } }));
  }

  /** User-initiated export only. Nothing here persists or sends. */
  exportTrace(exportedAtWallMs: number): JtceTraceExport {
    return {
      schema: JTCE_TRACE_SCHEMA,
      evidenceRung: this.opts.evidenceRung,
      roomId: this.opts.roomId,
      roomGeneration: this.opts.roomGeneration,
      exportedAtWallMs,
      retention: "in-memory-session-only",
      audioRetained: false,
      events: this.snapshot(),
      droppedEvents: this.droppedEvents,
    };
  }
}
