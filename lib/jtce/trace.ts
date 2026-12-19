/**
 * JTCE-001 event/timing contract — schema `jtce-trace/1`.
 * One versioned event shape for source, engine, provider and
 * reception events. In-memory / session only: this module never
 * writes localStorage, never POSTs, and retains no audio.
 * Export is an explicit, user-initiated call (`exportTrace()`),
 * returning plain JSON the caller may save/share deliberately.
 * Evidence rung is labelled (Astra: SIMULATED / RECORDED / LIVE /
 * HUMAN-EVALUATED, never blended).
 *
 * QA fix round: validation is strict (M5) — clock domain and
 * offset method are closed enums, uncertainty must be > 0 with
 * its basis stated, sample positions/ranges are finite integers,
 * E5 may only ride `playback.human-confirmed` (and that kind
 * must be E5), duplicate/non-increasing seq is rejected by
 * `validateJtceTrace`, and every NaN field is counted as an
 * error (never waved through a comparison). Snapshots/exports
 * are deep copies with dropped/invalid counters (M6).
 */
import {
  CLOCK_DOMAINS, OFFSET_METHODS, UNCERTAINTY_BASES, type ClockAnchor,
} from "./clock";

export const JTCE_TRACE_SCHEMA = "jtce-trace/1";
export type EvidenceRung = "SIMULATED" | "RECORDED" | "LIVE" | "HUMAN-EVALUATED";
export const EVIDENCE_RUNGS: readonly EvidenceRung[] = [
  "SIMULATED", "RECORDED", "LIVE", "HUMAN-EVALUATED",
];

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
  /** QA H1: LIVE/HUMAN-EVALUATED rungs require this to be true;
   * anything else is labelled SIMULATED/RECORDED, never LIVE. */
  physicalPhone: boolean;
  roomId: string | null;
  roomGeneration: number;
  exportedAtWallMs: number;
  /** Honesty labels that travel with the data. */
  retention: "in-memory-session-only";
  audioRetained: false;
  /** QA H1: latency claims are disallowed until clock
   * uncertainty is measured, not merely asserted. */
  clockUncertaintyBasis: "asserted-unmeasured" | "measured";
  latencyClaimsAllowed: boolean;
  events: JtceEvent[];
  droppedEvents: number;
  invalidEvents: number;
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

const MAX_UNCERTAINTY_MS = 60_000;
const MAX_SAMPLE_RATE = 384_000;

function idField(v: unknown, name: string, errs: string[]): void {
  if (v !== null && (typeof v !== "string" || v.length === 0))
    errs.push(`${name} must be a non-empty string or null`);
}

export function validateJtceEvent(e: unknown): string[] {
  const errs: string[] = [];
  if (!e || typeof e !== "object") return ["event is not an object"];
  const v = e as Partial<JtceEvent>;
  if (v.schema !== JTCE_TRACE_SCHEMA) errs.push(`schema must be ${JTCE_TRACE_SCHEMA}`);
  if (!Number.isInteger(v.seq) || (v.seq as number) < 0)
    errs.push("seq must be a non-negative integer (ordering only)");
  if (!v.kind || !KINDS.has(v.kind)) errs.push(`unknown kind: ${String(v.kind)}`);
  if (!Number.isInteger(v.roomGeneration) || (v.roomGeneration as number) < 1)
    errs.push("roomGeneration must be a positive integer");
  idField(v.participantId, "participantId", errs);
  idField(v.utteranceId, "utteranceId", errs);
  idField(v.revisionId, "revisionId", errs);
  idField(v.deliveryId, "deliveryId", errs);
  if (v.providerSessionGeneration !== null &&
      (!Number.isInteger(v.providerSessionGeneration) ||
       (v.providerSessionGeneration as number) < 1))
    errs.push("providerSessionGeneration must be null or a positive integer");
  if (v.detail !== null && typeof v.detail !== "string")
    errs.push("detail must be a string or null");
  const c = v.clock;
  if (!c || typeof c !== "object") errs.push("clock anchor missing");
  else {
    if (!CLOCK_DOMAINS.includes(c.domain))
      errs.push(`clock.domain must be one of ${CLOCK_DOMAINS.join("|")}`);
    if (!Number.isFinite(c.monotonicMs) || c.monotonicMs < 0)
      errs.push("clock.monotonicMs must be finite ms >= 0");
    if (!Number.isFinite(c.wallMs) || c.wallMs < 0)
      errs.push("clock.wallMs must be finite ms >= 0");
    if (!OFFSET_METHODS.includes(c.offsetMethod))
      errs.push(`clock.offsetMethod must be one of ${OFFSET_METHODS.join("|")}`);
    if (!Number.isFinite(c.uncertaintyMs) || c.uncertaintyMs <= 0 ||
        c.uncertaintyMs > MAX_UNCERTAINTY_MS)
      errs.push(`clock.uncertaintyMs must be finite, > 0 and <= ${MAX_UNCERTAINTY_MS}`);
    if (!UNCERTAINTY_BASES.includes(c.uncertaintyBasis))
      errs.push("clock.uncertaintyBasis must be asserted-unmeasured|measured");
    if (c.samplePosition !== null &&
        (!Number.isInteger(c.samplePosition) || (c.samplePosition as number) < 0))
      errs.push("clock.samplePosition must be null or a non-negative integer sample");
    if (c.sampleRate !== null &&
        (!Number.isInteger(c.sampleRate) || (c.sampleRate as number) <= 0 ||
         (c.sampleRate as number) > MAX_SAMPLE_RATE))
      errs.push(`clock.sampleRate must be null or an integer in 1..${MAX_SAMPLE_RATE}`);
    if ((c.samplePosition === null) !== (c.sampleRate === null) &&
        c.samplePosition !== null)
      errs.push("clock.samplePosition requires a sampleRate");
  }
  if (v.sampleRange !== null) {
    const r = v.sampleRange as { start: unknown; end: unknown } | undefined;
    if (!r || typeof r !== "object" ||
        !Number.isInteger(r.start) || !Number.isInteger(r.end) ||
        (r.start as number) < 0 || (r.end as number) < (r.start as number))
      errs.push("sampleRange must be finite integer samples with 0 <= start <= end");
  }
  if (v.evidenceLevel !== null &&
      (typeof v.evidenceLevel !== "string" || !/^E[0-5]$/.test(v.evidenceLevel)))
    errs.push("evidenceLevel must be E0…E5 or null");
  // QA M5 E5 kind gate: heard-confirmation evidence may only
  // ride the human-confirmed kind, and that kind is always E5.
  if (v.evidenceLevel === "E5" && v.kind !== "playback.human-confirmed")
    errs.push("E5 evidence is only allowed on playback.human-confirmed");
  if (v.kind === "playback.human-confirmed" && v.evidenceLevel !== "E5")
    errs.push("playback.human-confirmed must carry E5 evidence");
  if (v.evidenceLevel === "E4" && v.kind !== "playback.completed")
    errs.push("E4 evidence is only allowed on playback.completed");
  return errs;
}

/** Whole-trace validation: every event valid, seq unique and
 * strictly increasing (QA M5 duplicate-seq rejection). */
export function validateJtceTrace(events: unknown): string[] {
  if (!Array.isArray(events)) return ["trace events must be an array"];
  const errs: string[] = [];
  const seen = new Set<number>();
  let prev = -1;
  events.forEach((e, i) => {
    for (const err of validateJtceEvent(e)) errs.push(`events[${i}]: ${err}`);
    const seq = (e as Partial<JtceEvent>)?.seq;
    if (typeof seq === "number" && Number.isInteger(seq)) {
      if (seen.has(seq)) errs.push(`events[${i}]: duplicate seq ${seq}`);
      if (seq <= prev) errs.push(`events[${i}]: seq ${seq} not strictly increasing`);
      seen.add(seq);
      prev = Math.max(prev, seq);
    }
  });
  return errs;
}

function cloneEvent(e: JtceEvent): JtceEvent {
  return {
    ...e,
    clock: { ...e.clock },
    sampleRange: e.sampleRange ? { ...e.sampleRange } : null,
  };
}

export class TraceRecorder {
  private events: JtceEvent[] = [];
  private seq = 0;
  droppedEvents = 0;
  /** Events rejected by validation — counted, never silent. */
  invalidEvents = 0;
  constructor(
    private opts: {
      roomId: string | null;
      roomGeneration: number;
      evidenceRung: EvidenceRung;
      physicalPhone?: boolean;
      maxEvents?: number;
    },
  ) {}

  get evidenceRung(): EvidenceRung { return this.opts.evidenceRung; }
  get physicalPhone(): boolean { return this.opts.physicalPhone === true; }
  get size(): number { return this.events.length; }

  record(input: Omit<JtceEvent, "schema" | "seq" | "roomGeneration">): JtceEvent {
    const event: JtceEvent = {
      ...input,
      clock: input.clock ? { ...input.clock } : input.clock,
      sampleRange: input.sampleRange ? { ...input.sampleRange } : null,
      schema: JTCE_TRACE_SCHEMA,
      seq: this.seq,
      roomGeneration: this.opts.roomGeneration,
    };
    const errs = validateJtceEvent(event);
    if (errs.length) {
      this.invalidEvents += 1; // NaN/invalid counted (QA M5)
      throw new Error(`jtce trace: invalid event: ${errs.join("; ")}`);
    }
    this.seq += 1;
    const cap = this.opts.maxEvents ?? 2000;
    if (this.events.length >= cap) {
      // Bounded memory; drops are counted, never silent.
      this.events.shift();
      this.droppedEvents += 1;
    }
    this.events.push(event);
    return cloneEvent(event);
  }

  /** Deep copy (QA M6): mutating a snapshot cannot rewrite
   * the recorded trace. */
  snapshot(): JtceEvent[] {
    return this.events.map(cloneEvent);
  }

  /** User-initiated export only. Nothing here persists or sends. */
  exportTrace(exportedAtWallMs: number): JtceTraceExport {
    const bases = new Set(this.events.map((e) => e.clock.uncertaintyBasis));
    const measured = bases.size > 0 && [...bases].every((b) => b === "measured");
    return {
      schema: JTCE_TRACE_SCHEMA,
      evidenceRung: this.opts.evidenceRung,
      physicalPhone: this.physicalPhone,
      roomId: this.opts.roomId,
      roomGeneration: this.opts.roomGeneration,
      exportedAtWallMs,
      retention: "in-memory-session-only",
      audioRetained: false,
      clockUncertaintyBasis: measured ? "measured" : "asserted-unmeasured",
      latencyClaimsAllowed: measured,
      events: this.snapshot(),
      droppedEvents: this.droppedEvents,
      invalidEvents: this.invalidEvents,
    };
  }
}
