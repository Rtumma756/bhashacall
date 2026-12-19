/**
 * JTCE Week 1 observable (JTCE-001…004): event/timing contract,
 * source-audio anchor, playback evidence E0–E5, lifecycle
 * disconnect/Leave/End, reconciliation/unknown accounting.
 * Pure logic + page wiring pins. No provider calls, no deploy,
 * no physical-phone claim (Gate A is NOT passed by this suite).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-week1");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  // Extensionless imports (codebase style; Turbopack cannot
  // resolve .js->.ts) compile to CJS for node.
  ["tsc", "lib/jtce/index.ts", "--outDir", outDir, "--module", "commonjs",
   "--target", "es2022", "--moduleResolution", "node10", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" },
);
import { createRequire } from "node:module";
const J = createRequire(import.meta.url)(join(outDir, "index.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

// ---- flag: default OFF, opt-in, explicit off wins ----
check("flag default OFF; ?jtce=1 / stored 1 opt in; ?jtce=0 wins", () => {
  assert.equal(J.resolveJtceFlag("", null), false);
  assert.equal(J.resolveJtceFlag(null, null), false);
  assert.equal(J.resolveJtceFlag("?jtce=1", null), true);
  assert.equal(J.resolveJtceFlag("", "1"), true);
  assert.equal(J.resolveJtceFlag("?jtce=0", "1"), false);
  assert.equal(J.resolveJtceFlag("?jtce=bogus", null), false);
});

// ---- JTCE-001 clock ----
check("clock: monotonic never regresses; anchor states domain/method/uncertainty", () => {
  let t = 1000;
  const clock = new J.JtceClock({
    monotonicNowMs: () => t, wallNowMs: () => 5000, timeOriginMs: 4000,
  });
  assert.equal(clock.nowMs(), 1000);
  t = 900; // regression clamped + counted
  assert.equal(clock.nowMs(), 1000);
  assert.equal(clock.regressions, 1);
  const a = clock.anchor({ samplePosition: 48000, sampleRate: 48000 });
  assert.equal(a.wallMs, 5000); // timeOrigin + monotonic
  assert.equal(a.offsetMethod, "performance.timeOrigin+now");
  assert.ok(a.uncertaintyMs > 0 && a.domain && a.sampleRate === 48000);
});
check("clock: ≤80ms ok, >100ms unsuitable for latency claims (Astra Q2)", () => {
  assert.equal(J.clockSuitability(80), "ok");
  assert.equal(J.clockSuitability(90), "marginal");
  assert.equal(J.clockSuitability(101), "unsuitable");
  const mk = (u) => ({ domain: "performance", monotonicMs: 0, wallMs: 0,
    samplePosition: null, sampleRate: null, offsetMethod: "x", uncertaintyMs: u });
  assert.equal(J.latencyClaimAllowed(mk(40), mk(40)), true);
  assert.equal(J.latencyClaimAllowed(mk(60), mk(60)), false);
  assert.equal(J.samplesToMs(48000, 48000), 1000);
  assert.equal(J.msToSamples(250, 16000), 4000);
  assert.throws(() => J.samplesToMs(1, 0));
});

// ---- JTCE-001 trace schema ----
check("trace jtce-trace/1: valid events pass, tick-as-ms / missing uncertainty rejected", () => {
  const clock = new J.JtceClock({ monotonicNowMs: () => 10, wallNowMs: () => 20 });
  const rec = new J.TraceRecorder({ roomId: "r1", roomGeneration: 2, evidenceRung: "SIMULATED" });
  const e = rec.record({
    kind: "playback.started", participantId: "me", utteranceId: null,
    revisionId: "rev1", deliveryId: "d1", providerSessionGeneration: 1,
    clock: clock.anchor(), sampleRange: { start: 0, end: 16000 },
    evidenceLevel: "E2", detail: null,
  });
  assert.equal(e.schema, "jtce-trace/1");
  assert.deepEqual(J.validateJtceEvent(e), []);
  assert.ok(J.validateJtceEvent({ ...e, schema: "other" }).length);
  assert.ok(J.validateJtceEvent({ ...e, clock: { ...e.clock, uncertaintyMs: undefined } }).length);
  assert.ok(J.validateJtceEvent({ ...e, sampleRange: { start: 5, end: 1 } }).length);
  assert.ok(J.validateJtceEvent({ ...e, evidenceLevel: "E9" }).length);
  const exp = rec.exportTrace(123);
  assert.equal(exp.retention, "in-memory-session-only");
  assert.equal(exp.audioRetained, false);
  assert.equal(exp.evidenceRung, "SIMULATED");
});

// ---- JTCE-002 source anchor ----
check("source anchor: measured sample range, no audio retained", () => {
  const tr = new J.SourceAnchorTracker();
  const mk = (ms, pos) => ({ domain: "audio-context", monotonicMs: ms, wallMs: ms,
    samplePosition: pos, sampleRate: 16000, offsetMethod: "x", uncertaintyMs: 25 });
  const t = tr.beginTurn({ participantId: "me", clock: mk(0, 16000) });
  const done = tr.endTurn(t.utteranceId, mk(1000, 32000));
  assert.deepEqual(done.sampleRange, { start: 16000, end: 32000 });
  assert.equal(done.provenance, "measured");
  assert.equal(done.audioRetained, false);
  assert.equal(done.state, "anchored");
});
check("source anchor: derived labelled derived; contradictory/open turns unknown", () => {
  const tr = new J.SourceAnchorTracker();
  const mk = (ms, rate) => ({ domain: "performance", monotonicMs: ms, wallMs: ms,
    samplePosition: null, sampleRate: rate, offsetMethod: "x", uncertaintyMs: 25 });
  const a = tr.beginTurn({ participantId: "me", clock: mk(0, 16000) });
  const da = tr.endTurn(a.utteranceId, mk(500, 16000));
  assert.equal(da.provenance, "derived");
  assert.deepEqual(da.sampleRange, { start: 0, end: 8000 });
  const b = tr.beginTurn({ participantId: "me", clock: mk(1000, null) });
  assert.equal(tr.endTurn(b.utteranceId, mk(900, null)).state, "unknown");
  tr.beginTurn({ participantId: "me", clock: mk(2000, 16000) });
  const closed = tr.closeAllUnknown(mk(3000, 16000));
  assert.equal(closed.length, 1);
  assert.equal(closed[0].state, "unknown"); // accounted, never vanished
});

// ---- JTCE-003 playback evidence ----
check("playback: ended alone is unknown, never completed/heard (no rounding up)", () => {
  const d = new J.PlaybackDelivery("d1", "r1", "me", { start: 0, end: 16000 }, 16000);
  d.schedule(); assert.equal(d.evidence, "E1");
  d.start(); assert.equal(d.evidence, "E2");
  assert.equal(d.finish(), "unknown");
  assert.equal(d.heardConfirmed, false);
  assert.equal(d.deliveredEvidenced, false);
});
check("playback: full rendered range ⇒ E4 completed; partial range ⇒ partial E3", () => {
  const full = new J.PlaybackDelivery("d2", "r1", "me", { start: 0, end: 16000 }, 16000);
  full.schedule(); full.start();
  full.noteRendered({ start: 0, end: 8000 });
  assert.equal(full.evidence, "E3");
  full.noteRendered({ start: 8000, end: 16000 });
  assert.equal(full.finish(), "completed");
  assert.equal(full.evidence, "E4");
  assert.equal(full.heardConfirmed, false); // rendered ≠ heard
  const part = new J.PlaybackDelivery("d3", "r1", "me", { start: 0, end: 16000 }, 16000);
  part.schedule(); part.start(); part.noteRendered({ start: 0, end: 4000 });
  assert.equal(part.finish(), "partial");
  assert.equal(part.evidence, "E3");
});
check("playback: pause/resume verified offset; interrupt; illegal transitions throw; E5 human only", () => {
  const d = new J.PlaybackDelivery("d4", "r1", "me", { start: 0, end: 16000 }, 16000);
  assert.throws(() => d.pause(0)); // not playing
  d.schedule(); d.start(); d.pause(4000);
  assert.throws(() => d.resume(9999)); // guessed offset rejected
  d.resume(4000);
  d.interrupt("barge-in");
  assert.equal(d.state, "interrupted");
  assert.throws(() => d.start()); // terminal
  d.humanConfirm();
  assert.equal(d.evidence, "E5");
  assert.equal(d.heardConfirmed, true);
});

// ---- JTCE-004 lifecycle ----
check("lifecycle: disconnect ≠ leave ≠ end; timeout never upgrades disconnect", () => {
  const s = new J.SessionLifecycle(1);
  s.activate(); s.join("a"); s.markPresent("a"); s.join("b"); s.markPresent("b");
  s.disconnect("a");
  assert.deepEqual(s.tick(), ["a"]); // still merely disconnected
  assert.equal(s.participant("a").presence, "disconnected");
  s.join("a"); // resume same identity/epoch
  assert.equal(s.participant("a").presence, "present");
  assert.equal(s.participant("a").epoch, 1);
  s.leave("a");
  assert.equal(s.state, "active"); // call continues for b
  s.join("a"); // rejoin after leave = new epoch
  assert.equal(s.participant("a").epoch, 2);
});
check("lifecycle: End tombstones, idempotent, wins races, late callbacks rejected+logged", () => {
  const s = new J.SessionLifecycle(3);
  s.activate(); s.join("a"); s.markPresent("a"); s.join("b"); s.markPresent("b");
  s.leave("b");
  const pg = s.nextProviderGeneration();
  assert.equal(s.acceptCallback({ roomGeneration: 3, providerSessionGeneration: pg }), true);
  assert.equal(s.acceptCallback({ roomGeneration: 2, providerSessionGeneration: pg }), false);
  assert.equal(s.acceptCallback({ roomGeneration: 3, providerSessionGeneration: pg - 1 }), false);
  assert.equal(s.end(), true);
  assert.equal(s.end(), false); // idempotent
  assert.equal(s.tombstoned, true);
  assert.equal(s.participant("a").presence, "ended");
  assert.equal(s.participant("b").presence, "left"); // history not rewritten
  assert.equal(s.acceptCallback({ roomGeneration: 3, providerSessionGeneration: pg }), false);
  assert.throws(() => s.join("c")); // never into tombstoned generation
  assert.ok(s.rejected.length >= 4);
  assert.ok(s.rejected.some((r) => r.reason === "callback-after-end-tombstone"));
});

// ---- reconciliation / unknown accounting ----
check("reconciliation: duplicates blocked+counted, unknown share + bounds, Gate A >5%", () => {
  const ledger = new J.DeliveryLedger();
  const mk = (rev) => new J.PlaybackDelivery(
    J.deliveryIdFor(1, rev, "me"), rev, "me", { start: 0, end: 100 }, 16000);
  const d1 = mk("r1"); ledger.register(d1);
  assert.equal(ledger.register(mk("r1")).duplicate, true);
  assert.equal(ledger.blockedDuplicateAttempts, 1);
  d1.schedule(); d1.start(); d1.noteRendered({ start: 0, end: 100 }); d1.finish();
  const d2 = mk("r2"); ledger.register(d2); d2.schedule(); d2.start(); d2.finish(); // unknown
  const rep = J.reconcile(ledger.all(), { blockedDuplicateAttempts: ledger.blockedDuplicateAttempts });
  assert.equal(rep.addressed, 2);
  assert.equal(rep.outcomes.completed, 1);
  assert.equal(rep.outcomes.unknown, 1);
  assert.equal(rep.unknownShare, 0.5);
  assert.deepEqual(rep.completenessBounds, { low: 0.5, high: 1 });
  assert.equal(rep.gateAUnknownExceeded, true);
});
check("reconciliation: Leave/End accounts pending — undelivered vs unknown, none vanish", () => {
  const ledger = new J.DeliveryLedger();
  const q = new J.PlaybackDelivery("g1:r1:me", "r1", "me", null, null);
  const p = new J.PlaybackDelivery("g1:r2:me", "r2", "me", null, null);
  ledger.register(q); ledger.register(p);
  p.schedule(); p.start();
  ledger.closeAll("end");
  assert.equal(q.state, "undelivered");
  assert.equal(p.state, "unknown");
  assert.equal(J.reconcile(ledger.all()).addressed, 2);
});

// ---- facade: flag off = nothing; flag on = honest trace ----
check("facade flag OFF records nothing and exports null", () => {
  const j = new J.JtceObservable(false, { roomId: "r" });
  j.start("me"); j.noteSpeaking("me", true); j.noteSpeaking("me", false);
  j.noteVoiceOverSource("live", true); j.noteVoiceOverSource("live", false);
  j.noteEnd("me");
  assert.equal(j.snapshot(), null);
  assert.equal(j.exportTrace(), null);
  assert.equal(j.reconciliation(), null);
});
check("facade flag ON: anchored turn, E2→unknown playback, End tombstone, late start rejected", () => {
  let t = 0;
  const clock = new J.JtceClock({ monotonicNowMs: () => (t += 100), wallNowMs: () => 10000 + t });
  const j = new J.JtceObservable(true, { roomId: "r", evidenceRung: "SIMULATED", clock });
  j.start("me");
  j.noteSpeaking("me", true, { samplePosition: 0, sampleRate: 16000 });
  j.noteSpeaking("me", false, { samplePosition: 16000, sampleRate: 16000 });
  j.noteVoiceOverSource("live", true);
  j.noteVoiceOverSource("live", false);
  j.noteEnd("me", "end-for-all");
  j.noteVoiceOverSource("live", true); // late callback after End
  const snap = j.snapshot();
  assert.equal(snap.tombstoned, true);
  assert.equal(snap.sourceTurns[0].state, "anchored");
  assert.deepEqual(snap.sourceTurns[0].sampleRange, { start: 0, end: 16000 });
  assert.equal(snap.deliveries.length, 1);
  assert.equal(snap.deliveries[0].state, "unknown"); // never rounded up
  assert.equal(snap.deliveries[0].heardConfirmed, false);
  assert.ok(snap.rejectedCallbacks.some((r) => r.reason === "callback-after-end-tombstone"));
  const exp = j.exportTrace();
  assert.equal(exp.schema, "jtce-trace/1");
  assert.ok(exp.events.every((e) => J.validateJtceEvent(e).length === 0));
  assert.ok(exp.events.some((e) => e.kind === "callback.rejected-late"));
});

check("facade: disconnect→present resumes; Leave/End finishes generation, disconnect does not", () => {
  const j = new J.JtceObservable(true, { roomId: "r", evidenceRung: "SIMULATED" });
  j.start("me");
  j.noteDisconnect("me", "backgrounded");
  assert.equal(j.generationFinished, false);
  j.notePresent("me");
  assert.equal(j.snapshot().roster[0].presence, "present");
  j.noteLeave("me");
  assert.equal(j.generationFinished, true);
});

// ---- page wiring pins (flag-off path unchanged) ----
check("page wiring: flagged creation, capture/playback/end points, PeerJS untouched", () => {
  assert.match(page, /readJtceFlag\(\)/);
  assert.match(page, /jtceRef\.current\.noteSpeaking\("me", speaking/);
  assert.match(page, /jtceRef\.current\?\.noteVoiceOverSource\(source, playing\)/);
  assert.match(page, /jtceRef\.current\.noteEnd\("me", reason\)/);
  assert.match(page, /jtceRef\.current\.noteLeave\("me", reason\)/);
  assert.match(page, /jtceRef\.current\?\.noteDisconnect\("me", "backgrounded"\)/);
  assert.match(page, /jtceExport: \(\) => jtceRef\.current\?\.exportTrace\(\)/);
  // No JTCE persistence/send: lib must not touch storage or network.
  for (const f of ["index.ts","trace.ts","playback.ts","lifecycle.ts","source-anchor.ts","reconciliation.ts","clock.ts"]) {
    const src = readFileSync(join(ROOT, "lib/jtce", f), "utf8");
    assert.doesNotMatch(src, /localStorage\.setItem|fetch\(|sendBeacon/, f);
  }
});

console.log(`\njtce-week1: ${passed} checks passed`);
