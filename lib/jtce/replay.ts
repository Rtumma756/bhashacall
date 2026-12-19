/**
 * JTCE-007 deterministic trace replay / audit + JTCE-010
 * evidence summary (Astra order: replay before P0–P5 claims).
 * Folds an exported `jtce-trace/1` trace in seq order and
 * accounts every delivery/source turn: silent gaps, illegal
 * transitions, events after End, and completed-without-rendered
 * evidence are violations — never rounded up, never hidden.
 * Pure + deterministic: same trace ⇒ same report + replayId.
 * This audits a trace; it is NOT a live/quality claim and it
 * never upgrades the evidence rung.
 */
import {
  EVIDENCE_RUNGS, JTCE_TRACE_SCHEMA, validateJtceTrace,
  type JtceEvent, type JtceTraceExport,
} from "./trace";

export interface ReplayViolation { seq: number | null; code: string; detail: string }

export interface ReplayReport {
  schema: "jtce-replay/1";
  /** FNV-1a over canonical event JSON — identity, not security. */
  replayId: string;
  evidenceRung: string | null;
  physicalPhone: boolean;
  latencyClaimsAllowed: boolean;
  events: number;
  countsByKind: Record<string, number>;
  deliveries: {
    seen: number; completed: number; unknown: number;
    interrupted: number; accounted: number; humanConfirmed: number;
    duplicateBlocked: number;
    /** Terminal playback outcomes (completed+unknown+interrupted). */
    terminal: number;
    /** null when terminal=0 — not evaluable, never 0/pass. */
    unknownShare: number | null;
    /** Evidenced completeness bounds: all-unknown-failed vs
     * all-unknown-succeeded. Nulls when terminal=0. */
    completenessBounds: { low: number | null; high: number | null };
    /** Started/scheduled with no terminal/accounted outcome. */
    unaccounted: string[];
  };
  sourceTurns: { started: number; ended: number; unknown: number; open: string[] };
  rejectedLate: number;
  transitionRejected: number;
  droppedEvents: number;
  invalidEvents: number;
  violations: ReplayViolation[];
  /** True only when no violations and no silent gaps. A clean
   * replay proves trace accounting, not translation quality. */
  accountingClean: boolean;
}

const TERMINAL_KINDS = new Set([
  "playback.completed", "playback.unknown", "playback.interrupted",
]);
// Facade closePending() after session.ended emits ONLY
// source.turn-unknown + delivery.accounted (detail-checked
// below); late entries emit callback.rejected-late.
const AFTER_END_ALLOWED = new Set([
  "delivery.accounted", "callback.rejected-late", "source.turn-unknown",
]);
const ACCOUNTED_STATES = ["queued","scheduled","playing","paused","completed",
  "partial","interrupted","unknown","superseded","cancelled","expired",
  "undelivered","failed"];
const WITHDRAWALS = new Set(["undelivered","cancelled","expired","superseded"]);
const MAX_VIOLATIONS = 1000;

function canonicalValue(v: unknown, ancestors: Set<object>): string {
  if (typeof v === "number" && Number.isNaN(v)) return '"[NaN]"';
  if (typeof v === "bigint") return `"[bigint:${v.toString()}]"`;
  if (!v || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (ancestors.has(v)) return '"[circular]"';
  ancestors.add(v);
  const out = Array.isArray(v)
    ? `[${v.map((x) => canonicalValue(x, ancestors)).join(",")}]`
    : `{${Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1)
        .map(([k, x]) => `${JSON.stringify(k)}:${canonicalValue(x, ancestors)}`).join(",")}}`;
  ancestors.delete(v);
  return out;
}
function canonical(events: unknown): string {
  return canonicalValue(events, new Set());
}
export function accountedState(detail: string | null): string {
  return String(detail ?? "").trim().toLowerCase().split(":")[0].trim()
    .replace(/-at-(end|leave|close)$/, "");
}

export function replayIdFor(events: unknown, header = ""): string {
  const s = header + "|" + canonical(events);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `jtce-replay-${h.toString(16).padStart(8, "0")}-${Array.isArray(events) ? events.length : 0}`;
}

type DeliveryPhase = "queued" | "scheduled" | "started" | "rendered"
  | "paused" | "terminal" | "accounted";

export function replayJtceTrace(
  input: JtceTraceExport | JtceEvent[],
): ReplayReport {
  const isExport = !Array.isArray(input);
  const rawEvents: unknown = isExport
    ? (input as JtceTraceExport | null)?.events
    : input;
  const events: JtceEvent[] = Array.isArray(rawEvents) ? rawEvents : [];
  const violations: ReplayViolation[] = [];
  for (const err of validateJtceTrace(events))
    violations.push({ seq: null, code: "invalid-trace", detail: err });

  let evidenceRung: string | null = null;
  let physicalPhone = false;
  let latencyClaimsAllowed = false;
  let droppedEvents = 0;
  let invalidEvents = 0;
  if (isExport && (!input || typeof input !== "object")) {
    violations.push({ seq: null, code: "invalid-export", detail: "trace export is not an object" });
  } else if (isExport) {
    if (!Array.isArray(rawEvents))
      violations.push({ seq: null, code: "invalid-export", detail: "events must be an array" });
    evidenceRung = input.evidenceRung ?? null;
    physicalPhone = input.physicalPhone === true;
    latencyClaimsAllowed = input.latencyClaimsAllowed === true;
    droppedEvents = input.droppedEvents as number;
    invalidEvents = input.invalidEvents as number;
    if (typeof input.physicalPhone !== "boolean" ||
        typeof input.latencyClaimsAllowed !== "boolean")
      violations.push({ seq: null, code: "bad-metadata-type",
        detail: "physicalPhone/latencyClaimsAllowed must be boolean" });
    if (input.retention !== "in-memory-session-only")
      violations.push({ seq: null, code: "bad-retention", detail: String(input.retention) });
    if (!Number.isFinite(input.exportedAtWallMs) || input.exportedAtWallMs < 0)
      violations.push({ seq: null, code: "bad-exported-at", detail: String(input.exportedAtWallMs) });
    if (input.clockUncertaintyBasis !== "measured" &&
        input.clockUncertaintyBasis !== "asserted-unmeasured")
      violations.push({ seq: null, code: "bad-clock-basis", detail: String(input.clockUncertaintyBasis) });
    if (!Number.isInteger(input.roomGeneration) || input.roomGeneration < 1)
      violations.push({ seq: null, code: "bad-room-generation", detail: String(input.roomGeneration) });
    if (input.roomId !== null && (typeof input.roomId !== "string" || input.roomId.trim().length === 0))
      violations.push({ seq: null, code: "bad-room-id", detail: String(input.roomId) });
    if (input.schema !== JTCE_TRACE_SCHEMA)
      violations.push({ seq: null, code: "bad-schema", detail: String(input.schema) });
    if ((evidenceRung === "LIVE" || evidenceRung === "HUMAN-EVALUATED") && !physicalPhone)
      violations.push({ seq: null, code: "rung-without-physical-phone",
        detail: `${evidenceRung} requires physicalPhone=true` });
    if (latencyClaimsAllowed && input.clockUncertaintyBasis !== "measured")
      violations.push({ seq: null, code: "latency-claim-unmeasured",
        detail: "latencyClaimsAllowed with asserted-unmeasured clock" });
    if (input.audioRetained !== false)
      violations.push({ seq: null, code: "audio-retained", detail: "audioRetained must be false" });
    if (!evidenceRung || !(EVIDENCE_RUNGS as readonly string[]).includes(evidenceRung))
      violations.push({ seq: null, code: "bad-evidence-rung", detail: String(evidenceRung) });
    for (const [name, v] of [["droppedEvents", droppedEvents], ["invalidEvents", invalidEvents]] as const) {
      if (!Number.isInteger(v) || v < 0)
        violations.push({ seq: null, code: "bad-counter", detail: `${name}=${String(v)}` });
      else if (v > 0)
        violations.push({ seq: null, code: name === "droppedEvents" ? "dropped-events" : "invalid-events",
          detail: `${v} ${name} — trace incomplete` });
    }
    if (input.clockUncertaintyBasis === "measured" && events.length &&
        !events.every((e) => e?.clock?.uncertaintyBasis === "measured"))
      violations.push({ seq: null, code: "latency-claim-unmeasured",
        detail: "event clocks are asserted-unmeasured despite measured label" });
  }

  if (!isExport)
    violations.push({ seq: null, code: "bare-array-no-export-metadata",
      detail: "replay the exported trace object, not a bare event array" });
  const countsByKind: Record<string, number> = {};
  const phase = new Map<string, DeliveryPhase>();
  const renderedSeen = new Set<string>();
  const terminalSeen = new Set<string>();
  const openTurns = new Map<string, number>(); // utteranceId -> seq
  let completed = 0, unknown = 0, interrupted = 0, accounted = 0;
  let humanConfirmed = 0, duplicateBlocked = 0;
  let started = 0, ended = 0, turnUnknown = 0;
  let rejectedLate = 0, transitionRejected = 0;
  let sessionEndedSeq: number | null = null;
  const humanSeen = new Set<string>();
  const startedEver = new Set<string>();
  const terminalOutcome = new Map<string, string>();
  const deliveryRevision = new Map<string, string | null>();
  const deliveryParticipant = new Map<string, string>();
  const turnParticipant = new Map<string, string | null>();
  const closedTurns = new Set<string>();
  const providerGens = new Set<number>();
  let providerGenMax = 0;
  const departed = new Set<string>();
  let sawPlayback = false;
  let sessionCreated = 0;

  const valid = events
    .filter((e) => e && typeof e === "object" && typeof e.kind === "string")
    .slice()
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const generations = new Set(valid.map((e) => e.roomGeneration));
  if (generations.size > 1)
    violations.push({ seq: null, code: "generation-mixing",
      detail: `events span generations ${[...generations].join(",")}` });
  if (isExport && input && typeof input === "object" &&
      valid.some((e) => e.roomGeneration !== input.roomGeneration))
    violations.push({ seq: null, code: "generation-mismatch",
      detail: `event generation != export roomGeneration ${input.roomGeneration}` });
  {
    let expected = 0;
    for (const e of valid) {
      if (typeof e.seq !== "number") continue;
      if (e.seq !== expected)
        violations.push({ seq: e.seq, code: "seq-gap",
          detail: `expected seq ${expected}, found ${e.seq} — events missing or renumbered` });
      expected = e.seq + 1;
    }
  }
  for (const e of valid) {
    countsByKind[e.kind] = (countsByKind[e.kind] ?? 0) + 1;
    if (sessionEndedSeq !== null && !AFTER_END_ALLOWED.has(e.kind))
      violations.push({ seq: e.seq, code: "event-after-session-ended",
        detail: `${e.kind} after session.ended@${sessionEndedSeq}` });
    if (sessionEndedSeq !== null && e.kind === "delivery.accounted") {
      const st = accountedState(e.detail);
      if (!["undelivered","partial","unknown"].includes(st))
        violations.push({ seq: e.seq, code: "accounted-after-end-not-closeout",
          detail: String(e.detail) });
    }
    if (e.providerSessionGeneration !== null && e.providerSessionGeneration !== undefined) {
      if (typeof e.providerSessionGeneration === "number" &&
          providerGens.size && e.providerSessionGeneration < providerGenMax)
        violations.push({ seq: e.seq, code: "provider-generation-mixing",
          detail: `provider generation regressed to ${e.providerSessionGeneration}` });
      if (typeof e.providerSessionGeneration === "number") {
        providerGens.add(e.providerSessionGeneration);
        providerGenMax = Math.max(providerGenMax, e.providerSessionGeneration);
      }
    }
    {
      const ev = e.evidenceLevel;
      const rendered = !!(e.deliveryId && renderedSeen.has(e.deliveryId));
      const allowed: Record<string, (string | null)[]> = {
        "playback.queued": [null, "E0"],
        "playback.scheduled": ["E1"],
        "playback.started": ["E2"],
        "playback.rendered": ["E3"],
        "playback.paused": [null, "E2", ...(rendered ? ["E3"] : [])],
        "playback.resumed": [null, "E2", ...(rendered ? ["E3"] : [])],
        "playback.completed": ["E4"],
        "playback.unknown": [null, "E0", "E1", "E2", ...(rendered ? ["E3"] : [])],
        "playback.interrupted": [null, "E0", "E1", "E2", ...(rendered ? ["E3"] : [])],
        "playback.human-confirmed": ["E5"],
      };
      const okLevels = allowed[e.kind] ?? [null];
      if (!okLevels.includes(ev))
        violations.push({ seq: e.seq, code: "evidence-level-mismatch",
          detail: `${String(ev)} on ${e.kind}` });
      const deliveryKind = e.kind.startsWith("playback.") ||
        e.kind.startsWith("delivery.") || e.kind === "transition.rejected";
      if (e.deliveryId && !deliveryKind)
        violations.push({ seq: e.seq, code: "field-not-allowed-for-kind",
          detail: `deliveryId on ${e.kind}` });
      if (e.sampleRange && e.kind !== "playback.rendered" && e.kind !== "source.turn-ended")
        violations.push({ seq: e.seq, code: "field-not-allowed-for-kind",
          detail: `sampleRange on ${e.kind}` });
      if (e.kind.startsWith("playback.")) {
        sawPlayback = true;
        if (e.participantId && departed.has(e.participantId))
          violations.push({ seq: e.seq, code: "playback-after-participant-departed",
            detail: e.participantId });
      }
    }
    if (e.deliveryId && (e.kind.startsWith("playback.") || e.kind.startsWith("delivery."))) {
      const m = /^g(\d+):/.exec(e.deliveryId);
      if (m && Number(m[1]) !== e.roomGeneration)
        violations.push({ seq: e.seq, code: "delivery-generation-mismatch", detail: e.deliveryId });
      if (deliveryParticipant.has(e.deliveryId) &&
          deliveryParticipant.get(e.deliveryId) !== (e.participantId ?? ""))
        violations.push({ seq: e.seq, code: "delivery-participant-switch", detail: e.deliveryId });
      else deliveryParticipant.set(e.deliveryId, e.participantId ?? "");
      if (e.revisionId) {
        if (deliveryRevision.has(e.deliveryId) &&
            deliveryRevision.get(e.deliveryId) !== e.revisionId)
          violations.push({ seq: e.seq, code: "delivery-revision-switch", detail: e.deliveryId });
        else deliveryRevision.set(e.deliveryId, e.revisionId);
      }
    }
    switch (e.kind) {
      case "participant.left":
      case "participant.ended":
        if (e.participantId) departed.add(e.participantId);
        break;
      case "session.created":
        if (sawPlayback)
          violations.push({ seq: e.seq, code: "session-created-after-playback", detail: "session.created after playback" });
        sessionCreated++;
        if (sessionCreated > 1)
          violations.push({ seq: e.seq, code: "duplicate-session-created", detail: "second session.created" });
        break;
      case "session.ended":
        if (sessionEndedSeq !== null)
          violations.push({ seq: e.seq, code: "duplicate-session-ended", detail: "second session.ended" });
        sessionEndedSeq = e.seq;
        break;
      case "source.turn-started":
        if (!e.utteranceId)
          violations.push({ seq: e.seq, code: "turn-without-id", detail: e.kind });
        else if (openTurns.has(e.utteranceId) || closedTurns.has(e.utteranceId))
          violations.push({ seq: e.seq, code: "duplicate-turn-start", detail: e.utteranceId });
        else {
          started++;
          openTurns.set(e.utteranceId, e.seq);
          turnParticipant.set(e.utteranceId, e.participantId);
        }
        break;
      case "source.turn-ended":
      case "source.turn-unknown": {
        if (!e.utteranceId)
          violations.push({ seq: e.seq, code: "turn-without-id", detail: e.kind });
        else if (!openTurns.has(e.utteranceId))
          violations.push({ seq: e.seq, code: "turn-close-without-start", detail: e.utteranceId });
        else {
          if (e.kind === "source.turn-ended") ended++; else turnUnknown++;
          if (turnParticipant.get(e.utteranceId) && e.participantId &&
              turnParticipant.get(e.utteranceId) !== e.participantId)
            violations.push({ seq: e.seq, code: "turn-participant-switch", detail: e.utteranceId });
          if (e.kind === "source.turn-ended" &&
              (!e.sampleRange || !Number.isInteger(e.sampleRange.start) ||
               !Number.isInteger(e.sampleRange.end) ||
               e.sampleRange.start < 0 || e.sampleRange.end <= e.sampleRange.start))
            violations.push({ seq: e.seq, code: "turn-ended-without-range", detail: e.utteranceId });
          openTurns.delete(e.utteranceId);
          closedTurns.add(e.utteranceId);
        }
        break;
      }
      case "callback.rejected-late": rejectedLate++; break;
      case "transition.rejected": transitionRejected++; break;
      case "delivery.duplicate-blocked": duplicateBlocked++; break;
      case "playback.human-confirmed": {
        if (e.deliveryId && humanSeen.has(e.deliveryId)) {
          violations.push({ seq: e.seq, code: "duplicate-human-confirmed", detail: e.deliveryId });
          break;
        }
        if (e.deliveryId) humanSeen.add(e.deliveryId);
        humanConfirmed++;
        if (!e.deliveryId || !renderedSeen.has(e.deliveryId))
          violations.push({ seq: e.seq, code: "human-confirmed-without-rendered",
            detail: e.deliveryId ?? "no deliveryId" });
        break;
      }
      case "delivery.accounted": {
        if (!e.deliveryId) {
          violations.push({ seq: e.seq, code: "accounted-without-delivery", detail: e.detail ?? "" });
          break;
        }
        const p = phase.get(e.deliveryId);
        const st = accountedState(e.detail);
        if (!ACCOUNTED_STATES.includes(st)) {
          violations.push({ seq: e.seq, code: "accounted-unknown-state", detail: String(e.detail) });
          break; // no accounted/terminal credit; stays unaccounted
        }
        if (!p) {
          violations.push({ seq: e.seq, code: "accounted-unknown-delivery", detail: e.deliveryId });
          break;
        }
        if (p === "accounted") {
          violations.push({ seq: e.seq, code: "duplicate-accounted", detail: e.deliveryId });
          break;
        }
        if (["queued","scheduled","playing","paused"].includes(st)) {
          violations.push({ seq: e.seq, code: "accounted-non-terminal",
            detail: `${e.deliveryId} accounted as still-${st} — not a terminal outcome` });
          break; // stays unaccounted; no terminal credit
        }
        accounted++;
        if (p === "terminal") {
          const outcome = terminalOutcome.get(e.deliveryId);
          const partialRefinement = st === "partial" &&
            (outcome === "interrupted" || outcome === "unknown") &&
            renderedSeen.has(e.deliveryId);
          if (st !== outcome && !partialRefinement)
            violations.push({ seq: e.seq, code: "accounted-contradicts-terminal",
              detail: `${e.deliveryId} terminal=${outcome} accounted=${st}` });
        } else if (!startedEver.has(e.deliveryId)) {
          if (st === "failed") {
            interrupted++; // reconciliation: failed is addressed
            terminalSeen.add(e.deliveryId);
          } else if (!WITHDRAWALS.has(st))
            violations.push({ seq: e.seq, code: "accounted-without-start",
              detail: `${e.deliveryId} accounted ${st} without playback.started` });
        } else if (WITHDRAWALS.has(st)) {
          if (st === "undelivered" && renderedSeen.has(e.deliveryId))
            violations.push({ seq: e.seq, code: "accounted-contradicts-rendered",
              detail: `${e.deliveryId} rendered but accounted undelivered` });
          if (renderedSeen.has(e.deliveryId)) interrupted++;
          else unknown++;
          terminalSeen.add(e.deliveryId);
        } else if (st === "partial" || st === "interrupted" || st === "failed") {
          interrupted++;
          if (st === "partial" && !renderedSeen.has(e.deliveryId))
            violations.push({ seq: e.seq, code: "partial-without-rendered-evidence", detail: e.deliveryId });
          terminalSeen.add(e.deliveryId);
        } else if (st === "completed") {
          completed++;
          if (!renderedSeen.has(e.deliveryId))
            violations.push({ seq: e.seq, code: "completed-without-rendered-evidence", detail: e.deliveryId });
          terminalSeen.add(e.deliveryId);
        } else {
          unknown++;
          terminalSeen.add(e.deliveryId);
        }
        phase.set(e.deliveryId, "accounted");
        break;
      }
      default: {
        if (!e.kind.startsWith("playback.")) break;
        if (!e.deliveryId) {
          violations.push({ seq: e.seq, code: "playback-without-delivery", detail: e.kind });
          break;
        }
        const id = e.deliveryId;
        const p = phase.get(id);
        const illegal = (want: string) => violations.push({
          seq: e.seq, code: "illegal-playback-transition",
          detail: `${e.kind} for ${id} in phase ${p ?? "none"} (want ${want})` });
        const expectEvidence = (level: string) => {
          if (e.evidenceLevel !== level)
            violations.push({ seq: e.seq, code: "evidence-level-mismatch",
              detail: `${e.kind} carries ${String(e.evidenceLevel)}, want ${level}` });
        };
        if (p === "terminal" || p === "accounted") {
          violations.push({ seq: e.seq, code: "playback-after-terminal",
            detail: `${e.kind} for ${id} in phase ${p}` });
          if (TERMINAL_KINDS.has(e.kind))
            violations.push({ seq: e.seq, code: "duplicate-terminal", detail: id });
          break;
        }
        switch (e.kind) {
          case "playback.queued":
            if (p) illegal("none"); else phase.set(id, "queued");
            break;
          case "playback.scheduled":
            expectEvidence("E1");
            if (p && p !== "queued") illegal("queued|none");
            else phase.set(id, "scheduled");
            break;
          case "playback.started":
            expectEvidence("E2");
            if (p && p !== "queued" && p !== "scheduled") illegal("queued|scheduled|none");
            else { phase.set(id, "started"); startedEver.add(id); }
            break;
          case "playback.rendered": {
            expectEvidence("E3");
            if (p !== "started" && p !== "rendered" && p !== "paused") { illegal("started|rendered|paused"); break; }
            const r = e.sampleRange;
            if (!r || !Number.isInteger(r.start) || !Number.isInteger(r.end) ||
                r.start < 0 || r.end <= r.start) {
              violations.push({ seq: e.seq, code: "rendered-without-range", detail: id });
              // Phase unchanged: an empty/invalid range must not
              // overwrite started-ness (re-QA round 3 #1).
            } else {
              renderedSeen.add(id);
              if (p !== "paused") phase.set(id, "rendered");
            }
            break;
          }
          case "playback.paused":
            if (p !== "started" && p !== "rendered") illegal("started|rendered");
            else phase.set(id, "paused");
            break;
          case "playback.resumed":
            if (p !== "paused") illegal("paused");
            else phase.set(id, renderedSeen.has(id) ? "rendered" : "started");
            break;
          default: { // terminal kinds
            if (!TERMINAL_KINDS.has(e.kind)) break;
            if (p !== "started" && p !== "rendered" && p !== "paused" &&
                !(p === "scheduled" && e.kind !== "playback.completed")) {
              illegal("started|rendered|paused");
              break;
            }
            startedEver.add(id);
            if (e.kind === "playback.completed") {
              expectEvidence("E4");
              completed++;
              terminalOutcome.set(id, "completed");
              if (!renderedSeen.has(id))
                violations.push({ seq: e.seq, code: "completed-without-rendered-evidence", detail: id });
            } else if (e.kind === "playback.unknown") {
              unknown++;
              terminalOutcome.set(id, "unknown");
            } else {
              interrupted++;
              terminalOutcome.set(id, "interrupted");
            }
            terminalSeen.add(id);
            phase.set(id, "terminal");
          }
        }
      }
    }
  }

  const unaccounted = [...phase.entries()]
    .filter(([, p]) => p !== "terminal" && p !== "accounted")
    .map(([id]) => id).sort();
  for (const id of unaccounted)
    violations.push({ seq: null, code: "unaccounted-delivery",
      detail: `${id} has no terminal/accounted outcome (silent gap)` });
  const open = [...openTurns.keys()].sort();
  for (const id of open)
    violations.push({ seq: null, code: "open-source-turn",
      detail: `${id} started with no ended/unknown close` });

  if (valid.length > 0 && sessionCreated === 0)
    violations.push({ seq: null, code: "missing-session-created",
      detail: "trace has no session.created" });
  if (valid.length === 0)
    violations.push({ seq: null, code: "empty-trace-not-evaluable",
      detail: "no events — accounting not evaluable, never a vacuous clean" });
  if (evidenceRung === "HUMAN-EVALUATED" && humanConfirmed === 0)
    violations.push({ seq: null, code: "human-rung-without-confirmation",
      detail: "HUMAN-EVALUATED with zero playback.human-confirmed events" });
  const terminal = completed + unknown + interrupted;
  if (terminal === 0 && valid.length > 0)
    violations.push({ seq: null, code: "no-terminal-outcomes-not-evaluable",
      detail: "no addressed delivery reached a terminal outcome — not a vacuous clean" });
  return {
    schema: "jtce-replay/1",
    replayId: replayIdFor(rawEvents as JtceEvent[], isExport && input && typeof input === "object"
      ? canonical([input.schema, evidenceRung, physicalPhone, latencyClaimsAllowed,
         droppedEvents, invalidEvents, input.retention, input.roomId,
         input.roomGeneration, input.clockUncertaintyBasis,
         input.audioRetained])
      : "bare-array"),
    evidenceRung: typeof evidenceRung === "string" ? evidenceRung : null,
    physicalPhone, latencyClaimsAllowed,
    events: valid.length, countsByKind,
    deliveries: {
      seen: phase.size, completed, unknown, interrupted, accounted,
      humanConfirmed, duplicateBlocked, terminal,
      unknownShare: terminal ? unknown / terminal : null,
      completenessBounds: {
        low: terminal ? completed / terminal : null,
        high: terminal ? (completed + unknown) / terminal : null,
      },
      unaccounted,
    },
    sourceTurns: { started, ended, unknown: turnUnknown, open },
    rejectedLate, transitionRejected,
    droppedEvents: Number.isInteger(droppedEvents) ? droppedEvents : 0,
    invalidEvents: Number.isInteger(invalidEvents) ? invalidEvents : 0,
    violations: violations.length > MAX_VIOLATIONS
      ? [...violations.slice(0, MAX_VIOLATIONS - 1),
         { seq: null, code: "violations-truncated",
           detail: `${violations.length} violations total, first ${MAX_VIOLATIONS - 1} shown` }]
      : violations,
    accountingClean: violations.length === 0,
  };
}
