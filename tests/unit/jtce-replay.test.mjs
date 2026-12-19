/** JTCE-007 replay/audit + JTCE-010 summary. Pure logic, synthetic traces only — no live claim. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-replay");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce/index.ts", "--outDir", outDir,
  "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node10", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" });
const J = createRequire(import.meta.url)(join(outDir, "index.js"));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

function trace(build) {
  const rec = new J.TraceRecorder({ roomId: "r", roomGeneration: 1, evidenceRung: "SIMULATED" });
  const clock = new J.JtceClock({ monotonicNowMs: () => 10, wallNowMs: () => 20 });
  const recEv = (kind, extra = {}) => rec.record({
    kind, participantId: "me", utteranceId: null, revisionId: null,
    deliveryId: null, providerSessionGeneration: null,
    clock: clock.anchor(), sampleRange: null, evidenceLevel: null,
    detail: null, ...extra,
  });
  recEv("session.created");
  build(recEv);
  return rec.exportTrace(1000);
}

check("clean trace: rendered→completed replays clean, deterministic id", () => {
  const t = trace((r) => {
    r("source.turn-started", { utteranceId: "u1" });
    r("source.turn-ended", { utteranceId: "u1", sampleRange: { start: 0, end: 16000 } });
    r("playback.scheduled", { deliveryId: "d1", evidenceLevel: "E1" });
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.rendered", { deliveryId: "d1", evidenceLevel: "E3", sampleRange: { start: 0, end: 48000 } });
    r("playback.completed", { deliveryId: "d1", evidenceLevel: "E4" });
    r("playback.human-confirmed", { deliveryId: "d1", evidenceLevel: "E5" });
  });
  const a = J.replayJtceTrace(t), b = J.replayJtceTrace(t);
  assert.equal(a.accountingClean, true, JSON.stringify(a.violations));
  assert.equal(a.replayId, b.replayId);
  assert.equal(a.deliveries.completed, 1);
  assert.equal(a.deliveries.unknownShare, 0);
  assert.deepEqual(a.deliveries.completenessBounds, { low: 1, high: 1 });
});

check("unknown outcome: share + sensitivity bounds, never allocated", () => {
  const t = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.unknown", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.started", { deliveryId: "d2", evidenceLevel: "E2" });
    r("playback.rendered", { deliveryId: "d2", evidenceLevel: "E3", sampleRange: { start: 0, end: 10 } });
    r("playback.completed", { deliveryId: "d2", evidenceLevel: "E4" });
  });
  const a = J.replayJtceTrace(t);
  assert.equal(a.accountingClean, true, JSON.stringify(a.violations));
  assert.equal(a.deliveries.unknownShare, 0.5);
  assert.deepEqual(a.deliveries.completenessBounds, { low: 0.5, high: 1 });
});

check("silent gaps flagged: unaccounted delivery + open source turn", () => {
  const t = trace((r) => {
    r("source.turn-started", { utteranceId: "u9" });
    r("playback.started", { deliveryId: "d9", evidenceLevel: "E2" });
  });
  const a = J.replayJtceTrace(t);
  assert.equal(a.accountingClean, false);
  assert.deepEqual(a.deliveries.unaccounted, ["d9"]);
  assert.deepEqual(a.sourceTurns.open, ["u9"]);
  assert.equal(a.deliveries.unknownShare, null); // not evaluable, not 0
});

check("completed without rendered evidence is a violation, not completeness", () => {
  const t = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.completed", { deliveryId: "d1", evidenceLevel: "E4" });
  });
  const a = J.replayJtceTrace(t);
  assert.ok(a.violations.some((v) => v.code === "completed-without-rendered-evidence"));
});

check("event after session.ended flagged; accounted/rejected-late allowed", () => {
  const t = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("session.ended");
    r("delivery.accounted", { deliveryId: "d1", detail: "unknown:closed-at-end" });
    r("callback.rejected-late", { detail: "late" });
    r("playback.started", { deliveryId: "d2", evidenceLevel: "E2" });
  });
  const a = J.replayJtceTrace(t);
  const codes = a.violations.map((v) => v.code);
  assert.ok(codes.includes("event-after-session-ended"));
  assert.equal(a.rejectedLate, 1);
});

check("rung/latency honesty: LIVE without phone + unmeasured latency claim flagged", () => {
  const t = trace((r) => r("session.created"));
  const bad = { ...t, evidenceRung: "LIVE", physicalPhone: false,
    latencyClaimsAllowed: true, clockUncertaintyBasis: "asserted-unmeasured" };
  const codes = J.replayJtceTrace(bad).violations.map((v) => v.code);
  assert.ok(codes.includes("rung-without-physical-phone"));
  assert.ok(codes.includes("latency-claim-unmeasured"));
});

check("duplicate terminal + human-confirmed without rendered flagged", () => {
  const t = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.unknown", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.unknown", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.human-confirmed", { deliveryId: "d1", evidenceLevel: "E5" });
  });
  const codes = J.replayJtceTrace(t).violations.map((v) => v.code);
  assert.ok(codes.includes("duplicate-terminal"));
  assert.ok(codes.includes("human-confirmed-without-rendered"));
});

check("empty trace: not evaluable, no vacuous pass on shares", () => {
  const a = J.replayJtceTrace(trace(() => {}));
  assert.equal(a.events, 1); // session.created only
  assert.equal(a.accountingClean, false);
  assert.equal(a.deliveries.unknownShare, null);
  assert.deepEqual(a.deliveries.completenessBounds, { low: null, high: null });
});

check("malformed input reports violations, never throws", () => {
  for (const bad of [null, undefined, 42, "x", { events: "no" }, { events: [null, 42] }]) {
    const a = J.replayJtceTrace(bad);
    assert.equal(a.accountingClean, false);
    assert.ok(a.violations.length > 0);
  }
});

check("QA H1 facade End with open turn+playing voice-over replays clean, unknown counted", () => {
  const j = new J.JtceObservable(true, { roomId: "r", evidenceRung: "SIMULATED" });
  j.start("me");
  j.noteSpeaking("me", true);
  j.noteVoiceOverSource("live", true);
  j.noteEndCall("You ended the call for everyone", { endForAll: true });
  const a = J.replayJtceTrace(j.exportTrace());
  assert.equal(a.accountingClean, true, JSON.stringify(a.violations));
  assert.equal(a.deliveries.unknown, 1); // accounted unknown-at-end stays in denominator
  assert.equal(a.deliveries.unknownShare, 1);
});

check("QA H2 accounted unknown-at-end not allocated away", () => {
  const t = trace((r) => {
    r("playback.started", { deliveryId: "d0", evidenceLevel: "E2" });
    r("playback.rendered", { deliveryId: "d0", evidenceLevel: "E3", sampleRange: { start: 0, end: 9 } });
    r("playback.completed", { deliveryId: "d0", evidenceLevel: "E4" });
    for (let i = 1; i <= 9; i++) {
      r("playback.started", { deliveryId: `d${i}`, evidenceLevel: "E2" });
      r("delivery.accounted", { deliveryId: `d${i}`, detail: "unknown:closed-at-end" });
    }
  });
  const a = J.replayJtceTrace(t);
  assert.equal(a.deliveries.unknownShare, 0.9);
  assert.deepEqual(a.deliveries.completenessBounds, { low: 0.1, high: 1 });
});

check("QA H3/M4-M7 metadata, generation, empty-range, empty trace flagged", () => {
  const base = trace((r) => r("session.created"));
  for (const bad of [
    { ...base, invalidEvents: 999 }, { ...base, droppedEvents: -5 },
    { ...base, evidenceRung: "SUPER-LIVE" },
    { ...base, evidenceRung: "HUMAN-EVALUATED", physicalPhone: true },
    { ...base, latencyClaimsAllowed: true, clockUncertaintyBasis: "measured" },
    { ...base, roomGeneration: 99 },
  ]) assert.equal(J.replayJtceTrace(bad).accountingClean, false, JSON.stringify(bad.evidenceRung));
  const emptyRange = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.rendered", { deliveryId: "d1", evidenceLevel: "E3", sampleRange: { start: 5, end: 5 } });
    r("playback.completed", { deliveryId: "d1", evidenceLevel: "E4" });
  });
  assert.ok(J.replayJtceTrace(emptyRange).violations
    .some((v) => v.code === "completed-without-rendered-evidence"));
  assert.equal(J.replayJtceTrace(trace(() => {})).accountingClean, false);
});

check("re-QA H2 variant: rendered/started accounted superseded stays in denominator", () => {
  const t = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.rendered", { deliveryId: "d1", evidenceLevel: "E3", sampleRange: { start: 0, end: 9 } });
    r("delivery.accounted", { deliveryId: "d1", detail: "superseded:correction" });
    r("playback.started", { deliveryId: "d2", evidenceLevel: "E2" });
    r("delivery.accounted", { deliveryId: "d2", detail: "cancelled:end" });
    r("playback.queued", { deliveryId: "d3", evidenceLevel: "E0" });
    r("delivery.accounted", { deliveryId: "d3", detail: "undelivered-at-end" });
  });
  const a = J.replayJtceTrace(t);
  assert.equal(a.deliveries.terminal, 2); // d3 pre-playback withdrawal excluded
  assert.equal(a.deliveries.interrupted, 1);
  assert.equal(a.deliveries.unknown, 1);
  assert.equal(a.deliveries.unknownShare, 0.5);
});

check("re-QA3: empty-range rendered + withdrawal stays in denominator; queued dilution flagged", () => {
  const t = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.rendered", { deliveryId: "d1", evidenceLevel: "E3", sampleRange: { start: 5, end: 5 } });
    r("delivery.accounted", { deliveryId: "d1", detail: "superseded:x" });
    r("playback.queued", { deliveryId: "d2", evidenceLevel: "E0" });
    r("delivery.accounted", { deliveryId: "d2", detail: "interrupted:x" });
  });
  const a = J.replayJtceTrace(t);
  assert.equal(a.deliveries.terminal, 1);
  assert.equal(a.deliveries.unknown, 1);
  assert.ok(a.violations.some((v) => v.code === "accounted-without-start"));
});

check("re-QA3: phase order, evidence levels, after-end close-out, terminal contradiction", () => {
  const bad = trace((r) => {
    r("playback.rendered", { deliveryId: "d1", evidenceLevel: "E3", sampleRange: { start: 0, end: 9 } });
    r("playback.completed", { deliveryId: "d1", evidenceLevel: "E0" });
    r("playback.started", { deliveryId: "d2", evidenceLevel: "E2" });
    r("playback.unknown", { deliveryId: "d2", evidenceLevel: "E2" });
    r("delivery.accounted", { deliveryId: "d2", detail: "completed:x" });
    r("session.ended");
    r("delivery.accounted", { deliveryId: "d1", detail: "completed:x" });
  });
  const codes = J.replayJtceTrace(bad).violations.map((v) => v.code);
  for (const c of ["illegal-playback-transition", "accounted-contradicts-terminal",
                   "accounted-after-end-not-closeout"])
    assert.ok(codes.includes(c), c);
  const meta = trace((r) => r("session.created"));
  assert.equal(J.replayJtceTrace({ ...meta, droppedEvents: undefined }).accountingClean, false);
  assert.equal(J.replayJtceTrace(meta.events).accountingClean, false); // bare array
  assert.notEqual(J.replayJtceTrace(meta).replayId,
    J.replayJtceTrace({ ...meta, roomGeneration: 99 }).replayId);
});

check("re-QA4 D1-D5: seq gap, non-terminal accounted, E3 gate, id stability, legit shapes", () => {
  const clean = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.rendered", { deliveryId: "d1", evidenceLevel: "E3", sampleRange: { start: 0, end: 9 } });
    r("playback.completed", { deliveryId: "d1", evidenceLevel: "E4" });
  });
  const gapped = { ...clean, events: clean.events.filter((e) => e.seq !== 1) };
  assert.ok(J.replayJtceTrace(gapped).violations.some((v) => v.code === "seq-gap"));
  assert.equal(J.replayJtceTrace(clean).replayId,
    J.replayJtceTrace({ ...clean, exportedAtWallMs: clean.exportedAtWallMs + 9999 }).replayId);
  assert.notEqual(J.replayJtceTrace(clean).replayId,
    J.replayJtceTrace({ ...clean, schema: "jtce-trace/2" }).replayId);
  const nonTerm = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("delivery.accounted", { deliveryId: "d1", detail: "playing:x" });
  });
  const nt = J.replayJtceTrace(nonTerm);
  assert.ok(nt.violations.some((v) => v.code === "accounted-non-terminal"));
  assert.equal(nt.deliveries.terminal, 0);
  const e3 = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.unknown", { deliveryId: "d1", evidenceLevel: "E3" });
  });
  assert.ok(J.replayJtceTrace(e3).violations.some((v) => v.code === "evidence-level-mismatch"));
  const legit = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2", providerSessionGeneration: 1 });
    r("playback.paused", { deliveryId: "d1", evidenceLevel: "E2" });
    r("playback.rendered", { deliveryId: "d1", evidenceLevel: "E3", sampleRange: { start: 0, end: 9 } });
    r("playback.interrupted", { deliveryId: "d1", evidenceLevel: "E3" });
    r("delivery.accounted", { deliveryId: "d1", detail: "partial" });
    r("playback.started", { deliveryId: "d2", evidenceLevel: "E2", providerSessionGeneration: 2 });
    r("playback.unknown", { deliveryId: "d2", evidenceLevel: "E2" });
  });
  const lg = J.replayJtceTrace(legit);
  assert.equal(lg.accountingClean, true, JSON.stringify(lg.violations));
});

check("re-QA5: unknown accounted state no credit, E3 closed contract, paused-render-resume, seq resync", () => {
  const banana = trace((r) => {
    r("playback.started", { deliveryId: "d1", evidenceLevel: "E2" });
    r("delivery.accounted", { deliveryId: "d1", detail: "banana" });
    r("playback.started", { deliveryId: "d2", evidenceLevel: "E2" });
    r("playback.rendered", { deliveryId: "d2", evidenceLevel: "E3", sampleRange: { start: 0, end: 9 } });
    r("participant.present", { deliveryId: "d2", evidenceLevel: "E3" });
    r("playback.paused", { deliveryId: "d2", evidenceLevel: "E3" });
    r("playback.rendered", { deliveryId: "d2", evidenceLevel: "E3", sampleRange: { start: 9, end: 18 } });
    r("playback.resumed", { deliveryId: "d2", evidenceLevel: "E3" });
    r("playback.completed", { deliveryId: "d2", evidenceLevel: "E4" });
  });
  const a = J.replayJtceTrace(banana);
  assert.equal(a.deliveries.terminal, 1); // banana invents nothing
  assert.deepEqual(a.deliveries.unaccounted, ["d1"]);
  assert.ok(a.violations.some((v) => v.code === "accounted-unknown-state"));
  assert.ok(a.violations.some((v) => v.code === "evidence-level-mismatch"));
  assert.ok(!a.violations.some((v) => v.code === "illegal-playback-transition"));
  const gapped = { ...banana, events: banana.events.slice(1) };
  assert.equal(J.replayJtceTrace(gapped).violations
    .filter((v) => v.code === "seq-gap").length, 1);
});

console.log(`jtce-replay: ${passed} passed`);
