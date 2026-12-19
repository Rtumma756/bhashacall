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
  const mk = (u, basis = "measured") => ({ domain: "performance", monotonicMs: 0, wallMs: 0,
    samplePosition: null, sampleRate: null, offsetMethod: "server-anchored-offset",
    uncertaintyMs: u, uncertaintyBasis: basis });
  assert.equal(J.latencyClaimAllowed(mk(40), mk(40)), true);
  assert.equal(J.latencyClaimAllowed(mk(60), mk(60)), false);
  // QA H1: asserted-unmeasured disallows claims at any size.
  assert.equal(J.latencyClaimAllowed(mk(1, "asserted-unmeasured"), mk(1)), false);
  assert.equal(J.latencyClaimAllowed(mk(1), mk(1, "asserted-unmeasured")), false);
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
  // QA H3: E5 only from rendered/completed — interrupted with
  // no rendered ranges cannot be human-confirmed.
  assert.throws(() => d.humanConfirm());
  assert.equal(d.heardConfirmed, false);
  const heard = new J.PlaybackDelivery("d4b", "r1", "me", { start: 0, end: 16000 }, 16000);
  heard.schedule(); heard.start(); heard.noteRendered({ start: 0, end: 16000 });
  heard.finish();
  heard.humanConfirm();
  assert.equal(heard.evidence, "E5");
  assert.equal(heard.heardConfirmed, true);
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
  // QA H3: denominator is addressed only — undelivered-at-end
  // was never due to be heard; both stay registered/accounted.
  const rep2 = J.reconcile(ledger.all());
  assert.equal(rep2.registered, 2);
  assert.equal(rep2.addressed, 1);
  assert.equal(rep2.unknownShare, 1);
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
  assert.ok(snap.rejectedCallbacks.some((r) => r.reason === "entry-after-end-tombstone"));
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
  assert.match(page, /jtceRef\.current\?\.noteVoiceOverSource\(source, playing, "me", \{/);
  assert.match(page, /jtceRef\.current\?\.noteEndCall\(reason, opts\)/);
  assert.match(page, /jtceRef\.current\?\.noteClearVoiceOverSources\(\)/);
  assert.match(page, /!tearingDownRef\.current && readJtceFlag\(\)/);
  assert.match(page, /jtceRef\.current\?\.noteDisconnect\("me", "backgrounded"\)/);
  assert.match(page, /jtceExport: \(\) => jtceRef\.current\?\.exportTrace\(\)/);
  // No JTCE persistence/send: lib must not touch storage or network.
  for (const f of ["index.ts","trace.ts","playback.ts","lifecycle.ts","source-anchor.ts","reconciliation.ts","clock.ts"]) {
    const src = readFileSync(join(ROOT, "lib/jtce", f), "utf8");
    assert.doesNotMatch(src, /localStorage\.setItem|fetch\(|sendBeacon/, f);
  }
});


// ================= QA fix round regressions (H1–L8) =================
const anchor = (over = {}) => ({
  domain: "audio-context", monotonicMs: 0, wallMs: 1000,
  samplePosition: 0, sampleRate: 16000,
  offsetMethod: "performance.timeOrigin+now",
  uncertaintyMs: 25, uncertaintyBasis: "asserted-unmeasured", ...over,
});

// ---- H1: rung default SIMULATED; LIVE only physical-phone ----
check("H1: evidence rung defaults SIMULATED, LIVE/HUMAN only with physicalPhone", () => {
  const def = new J.JtceObservable(true, { roomId: "r" });
  assert.equal(def.snapshot().evidenceRung, "SIMULATED");
  assert.equal(def.exportTrace().evidenceRung, "SIMULATED");
  const claimed = new J.JtceObservable(true, { roomId: "r", evidenceRung: "LIVE" });
  assert.equal(claimed.snapshot().evidenceRung, "SIMULATED"); // downgraded
  const human = new J.JtceObservable(true, { roomId: "r", evidenceRung: "HUMAN-EVALUATED" });
  assert.equal(human.snapshot().evidenceRung, "SIMULATED");
  const rec = new J.JtceObservable(true, { roomId: "r", evidenceRung: "RECORDED" });
  assert.equal(rec.snapshot().evidenceRung, "RECORDED");
  const phone = new J.JtceObservable(true, { roomId: "r", physicalPhone: true });
  assert.equal(phone.snapshot().evidenceRung, "LIVE");
  assert.equal(phone.exportTrace().physicalPhone, true);
});
check("H1: peak-hold boundary is derived with 3s stated; frozen ctx zero-length unknown", () => {
  let t = 0;
  const clock = new J.JtceClock({ monotonicNowMs: () => (t += 1000), wallNowMs: () => 5000 + t });
  const j = new J.JtceObservable(true, { roomId: "r", clock });
  j.start("me");
  j.noteSpeaking("me", true, { samplePosition: 16000, sampleRate: 16000 });
  j.noteSpeaking("me", false, { samplePosition: 48000, sampleRate: 16000 });
  const turn = j.snapshot().sourceTurns[0];
  assert.equal(turn.provenance, "derived"); // not measured
  assert.equal(turn.peakHoldMs, 3000);
  assert.match(turn.boundaryMethod, /peak-hold/);
  assert.ok(j.snapshot().events.some((e) => /peakHoldMs=3000/.test(e.detail ?? "")));
  // Frozen AudioContext: position never advances over 2 s.
  const tr = new J.SourceAnchorTracker();
  const a = tr.beginTurn({ participantId: "me", clock: anchor({ monotonicMs: 0, samplePosition: 8000 }),
    boundaryMethod: "rms-threshold+peak-hold", peakHoldMs: 3000 });
  const done = tr.endTurn(a.utteranceId, anchor({ monotonicMs: 2000, samplePosition: 8000 }));
  assert.equal(done.state, "unknown");
  assert.equal(done.unknownReason, "frozen-audio-context-zero-length");
  assert.equal(done.sampleRange, null);
});
check("H1: clock uncertainty asserted/unmeasured labelled; latency claims disallowed", () => {
  const clock = new J.JtceClock({ monotonicNowMs: () => 10, wallNowMs: () => 20, timeOriginMs: 0 });
  const a = clock.anchor();
  assert.equal(a.uncertaintyBasis, "asserted-unmeasured");
  assert.equal(J.latencyClaimAllowed(a, a), false);
  const j = new J.JtceObservable(true, { roomId: "r" });
  j.start("me");
  const snap = j.snapshot();
  assert.equal(snap.clockUncertaintyBasis, "asserted-unmeasured");
  assert.equal(snap.latencyClaimsAllowed, false);
  const exp = j.exportTrace();
  assert.equal(exp.clockUncertaintyBasis, "asserted-unmeasured");
  assert.equal(exp.latencyClaimsAllowed, false);
  assert.ok(exp.events.every((e) => e.clock.uncertaintyBasis === "asserted-unmeasured"));
});

// ---- H2: guard all entries; reason mapping; new generation ----
check("H2: every facade entry after Leave/End is rejected and logged", () => {
  const j = new J.JtceObservable(true, { roomId: "r" });
  j.start("me");
  j.noteLeave("me");
  const before = j.snapshot();
  j.start("me"); j.noteSpeaking("me", true); j.noteSpeaking("me", false);
  j.noteVoiceOverSource("live", true); j.noteVoiceOverSource("live", false);
  j.noteClearVoiceOverSources(); j.notePresent("me");
  j.noteDisconnect("me"); j.noteLeave("me"); j.noteEnd("me");
  j.noteEndCall("You ended the call."); j.noteHumanConfirm("x");
  j.noteProviderSessionStarted();
  const after = j.snapshot();
  assert.ok(after.rejectedEntries >= 12, `rejectedEntries=${after.rejectedEntries}`);
  assert.equal(after.deliveriesTotal, before.deliveriesTotal); // nothing applied
  assert.equal(after.sourceTurnsTotal, before.sourceTurnsTotal);
  assert.ok(after.events.filter((e) => e.kind === "callback.rejected-late").length >= 12);
  assert.ok(after.rejectedCallbacks.length >= 12);
  const e = new J.JtceObservable(true, { roomId: "r" });
  e.start("me"); e.noteEnd("me");
  e.noteSpeaking("me", true); e.notePresent("me"); e.noteEnd("me");
  assert.ok(e.snapshot().rejectedEntries >= 3);
  assert.equal(e.snapshot().sourceTurnsTotal, 0);
});
check("H2: endCall reasons map to correct participant/outcome", () => {
  assert.deepEqual(J.mapEndCallReason("The other person left the call."),
    { action: "other-left", participantId: "other", outcome: "left" });
  assert.deepEqual(J.mapEndCallReason("The host ended the call."),
    { action: "host-ended", participantId: "host", outcome: "ended" });
  assert.deepEqual(J.mapEndCallReason("You ended the call."),
    { action: "leave", participantId: "me", outcome: "left" });
  assert.deepEqual(J.mapEndCallReason("You ended the call for everyone.", { endForAll: true }),
    { action: "end-for-all", participantId: "me", outcome: "ended" });
  assert.equal(J.mapEndCallReason("The call dropped — the connection didn't come back. Try again.").participantId, "other");
  assert.equal(J.mapEndCallReason("This call moved to another tab.", { quiet: true }).action, "replaced-by-other-tab");
  // Facade: other-left leaves OTHER, me is not disconnected.
  const j = new J.JtceObservable(true, { roomId: "r" });
  j.start("me");
  j.noteEndCall("The other person left the call.");
  const snap = j.snapshot();
  assert.equal(snap.roster.find((p) => p.id === "other").presence, "left");
  assert.equal(snap.roster.find((p) => p.id === "me").presence, "present");
  assert.equal(snap.tombstoned, false);
  assert.equal(snap.generationFinished, true);
});
check("H2: ANY endCall forces a new generation; teardown spawn guarded in page", () => {
  for (const reason of [
    "You ended the call.", "The host ended the call.",
    "The other person left the call.",
    "The call dropped — the connection didn't come back. Try again.",
    "This call moved to another tab.", "Couldn't connect the audio — x",
    "Something unmapped happened.",
  ]) {
    const j = new J.JtceObservable(true, { roomId: "r" });
    j.start("me");
    assert.equal(j.generationFinished, false, reason);
    j.noteEndCall(reason, reason.includes("everyone") ? { endForAll: true } : undefined);
    assert.equal(j.generationFinished, true, reason);
  }
  const quiet = new J.JtceObservable(true, { roomId: "r" });
  quiet.start("me");
  quiet.noteDisconnect("me", "backgrounded");
  assert.equal(quiet.generationFinished, false); // disconnect alone never finishes
  assert.match(page, /screen === "calling" && !tearingDownRef\.current && readJtceFlag\(\)/);
});

// ---- H3: playback ----
check("H3: clearVoiceOverSources closes JTCE deliveries as interrupted/accounted", () => {
  const j = new J.JtceObservable(true, { roomId: "r" });
  j.start("me");
  j.noteVoiceOverSource("live", true);
  j.noteVoiceOverSource("synth", true);
  assert.equal(j.noteClearVoiceOverSources(), 2);
  const snap = j.snapshot();
  assert.ok(snap.deliveries.every((d) => d.state === "interrupted"));
  assert.equal(snap.reconciliation.outcomes.interrupted, 2);
  assert.ok(snap.events.some((e) => e.kind === "playback.interrupted"));
  // A late stop after clear is counted, not merged.
  j.noteVoiceOverSource("live", false);
  assert.equal(j.snapshot().duplicateStops, 1);
});
check("H3: duplicate voice-over starts blocked and counted, never merged silently", () => {
  const j = new J.JtceObservable(true, { roomId: "r" });
  j.start("me");
  j.noteVoiceOverSource("live", true);
  j.noteVoiceOverSource("live", true);
  j.noteVoiceOverSource("live", true);
  const snap = j.snapshot();
  assert.equal(snap.deliveriesTotal, 1);
  assert.equal(snap.blockedDuplicateAttempts, 2);
  assert.equal(snap.events.filter((e) => e.kind === "delivery.duplicate-blocked").length, 2);
});
check("H3: unknown-share denominator addressed only; foreground separated for Gate A", () => {
  const mk = (id, fg) => new J.PlaybackDelivery(id, id, "me", { start: 0, end: 100 }, 16000, false, fg);
  const fgUnknown = mk("a", true); fgUnknown.schedule(); fgUnknown.start(); fgUnknown.finish();
  const fgDone = mk("b", true); fgDone.schedule(); fgDone.start();
  fgDone.noteRendered({ start: 0, end: 100 }); fgDone.finish();
  const bgUnknown = mk("c", false); bgUnknown.schedule(); bgUnknown.start(); bgUnknown.finish();
  const withdrawn = mk("d", true); withdrawn.supersede(); // never addressed
  const undelivered = mk("e", true); undelivered.state = "undelivered";
  const rep = J.reconcile([fgUnknown, fgDone, bgUnknown, withdrawn, undelivered]);
  assert.equal(rep.registered, 5);
  assert.equal(rep.addressed, 3);
  assert.equal(rep.notAddressed, 2);
  assert.equal(rep.foreground.addressed, 2);
  assert.equal(rep.foreground.unknownShare, 0.5);
  assert.equal(rep.background.addressed, 1);
  assert.equal(rep.background.unknownShare, 1);
  assert.equal(rep.gateAStatus, "exceeded"); // judged on foreground
});
check("H3: partial needs minimum coverage; 1 sample is not deliveredEvidenced", () => {
  const one = new J.PlaybackDelivery("p1", "r", "me", { start: 0, end: 16000 }, 16000);
  one.schedule(); one.start(); one.noteRendered({ start: 0, end: 1 });
  assert.equal(one.finish(), "partial");
  assert.equal(one.deliveredEvidenced, false);
  const half = new J.PlaybackDelivery("p2", "r", "me", { start: 0, end: 16000 }, 16000);
  half.schedule(); half.start(); half.noteRendered({ start: 0, end: 8000 });
  half.finish();
  assert.equal(half.deliveredEvidenced, true);
  const noTotal = new J.PlaybackDelivery("p3", "r", "me", null, null);
  noTotal.schedule(); noTotal.start(); noTotal.noteRendered({ start: 0, end: 99999 });
  noTotal.finish();
  assert.equal(noTotal.deliveredEvidenced, false); // coverage unknowable
  const rep = J.reconcile([one, half]);
  assert.equal(rep.completenessBounds.low, 0.5); // only half counts
});
check("H3: humanConfirm E5 only from rendered/completed (facade too)", () => {
  const j = new J.JtceObservable(true, { roomId: "r" });
  j.start("me");
  j.noteVoiceOverSource("live", true);
  j.noteVoiceOverSource("live", false); // unknown, no ranges
  const id = j.snapshot().deliveries[0].deliveryId;
  assert.equal(j.noteHumanConfirm(id), false);
  assert.equal(j.snapshot().deliveries[0].heardConfirmed, false);
  assert.ok(!j.snapshot().events.some((e) => e.evidenceLevel === "E5"));
});

// ---- M4: anchor contradictions ----
check("M4: anchor contradictions and rate change close unknown; duplicate utteranceId rejected", () => {
  const tr = new J.SourceAnchorTracker();
  const a = tr.beginTurn({ participantId: "me", clock: anchor({ monotonicMs: 1000, samplePosition: 16000 }) });
  assert.equal(tr.endTurn(a.utteranceId, anchor({ monotonicMs: 2000, samplePosition: 8000 })).unknownReason,
    "sample-position-regression");
  const b = tr.beginTurn({ participantId: "me", clock: anchor({ monotonicMs: 3000, samplePosition: 0 }) });
  assert.equal(tr.endTurn(b.utteranceId, anchor({ monotonicMs: 4000, samplePosition: 48000, sampleRate: 48000 })).unknownReason,
    "sample-rate-change");
  const c = tr.beginTurn({ participantId: "me", clock: anchor({ monotonicMs: 5000, samplePosition: 0 }), utteranceId: "fixed-1" });
  assert.throws(() => tr.beginTurn({ participantId: "me", clock: anchor(), utteranceId: "fixed-1" }), /duplicate utteranceId/);
  tr.endTurn(c.utteranceId, anchor({ monotonicMs: 6000, samplePosition: 16000 }));
  assert.throws(() => tr.beginTurn({ participantId: "me", clock: anchor(), utteranceId: "fixed-1" }), /duplicate utteranceId/);
});

// ---- M5: strict trace/clock validation ----
check("M5: strict validation — domains, offset enum, uncertainty>0, integer samples, E5 gate, dup seq, NaN", () => {
  const rec = new J.TraceRecorder({ roomId: "r", roomGeneration: 1, evidenceRung: "SIMULATED" });
  const good = rec.record({
    kind: "playback.started", participantId: "me", utteranceId: null,
    revisionId: "r1", deliveryId: "d1", providerSessionGeneration: null,
    clock: anchor(), sampleRange: { start: 0, end: 100 }, evidenceLevel: "E2", detail: null,
  });
  assert.deepEqual(J.validateJtceEvent(good), []);
  const bad = [
    { ...good, clock: { ...good.clock, domain: "mars" } },
    { ...good, clock: { ...good.clock, offsetMethod: "vibes" } },
    { ...good, clock: { ...good.clock, uncertaintyMs: 0 } },
    { ...good, clock: { ...good.clock, uncertaintyMs: -5 } },
    { ...good, clock: { ...good.clock, uncertaintyBasis: undefined } },
    { ...good, clock: { ...good.clock, samplePosition: 1.5 } },
    { ...good, clock: { ...good.clock, samplePosition: NaN } },
    { ...good, clock: { ...good.clock, monotonicMs: NaN } },
    { ...good, clock: { ...good.clock, wallMs: Infinity } },
    { ...good, sampleRange: { start: 0.5, end: 10 } },
    { ...good, sampleRange: { start: NaN, end: 10 } },
    { ...good, sampleRange: { start: 0, end: Infinity } },
    { ...good, evidenceLevel: "E5" }, // E5 on started: gated
    { ...good, kind: "playback.human-confirmed", evidenceLevel: "E2" },
    { ...good, providerSessionGeneration: 0 },
    { ...good, participantId: "" },
  ];
  for (const e of bad) assert.ok(J.validateJtceEvent(e).length > 0, JSON.stringify(e.clock ?? e));
  assert.ok(J.validateJtceTrace([good, { ...good }]).some((x) => /duplicate seq/.test(x)));
  assert.deepEqual(J.validateJtceTrace([good]), []);
  // NaN/invalid records are counted by the recorder.
  assert.throws(() => rec.record({ ...good, clock: { ...good.clock, monotonicMs: NaN } }));
  assert.equal(rec.invalidEvents, 1);
  assert.equal(rec.exportTrace(1).invalidEvents, 1);
});

// ---- M6: snapshot counters, deep copy, bounds ----
check("M6: snapshot has droppedEvents, deep copies, bounded arrays", () => {
  const rec = new J.TraceRecorder({ roomId: "r", roomGeneration: 1, evidenceRung: "SIMULATED", maxEvents: 3 });
  for (let i = 0; i < 5; i++) rec.record({
    kind: "playback.started", participantId: "me", utteranceId: null,
    revisionId: "r", deliveryId: "d", providerSessionGeneration: null,
    clock: anchor(), sampleRange: { start: 0, end: 1 }, evidenceLevel: "E2", detail: null,
  });
  assert.equal(rec.droppedEvents, 2);
  assert.equal(rec.snapshot().length, 3);
  const snapEvents = rec.snapshot();
  snapEvents[0].clock.monotonicMs = 999999;
  snapEvents[0].sampleRange.start = 999999;
  assert.notEqual(rec.snapshot()[0].clock.monotonicMs, 999999);
  assert.notEqual(rec.snapshot()[0].sampleRange.start, 999999);
  const j = new J.JtceObservable(true, { roomId: "r" });
  j.start("me");
  j.noteSpeaking("me", true, { samplePosition: 0, sampleRate: 16000 });
  j.noteSpeaking("me", false, { samplePosition: 16000, sampleRate: 16000 });
  const snap = j.snapshot();
  assert.equal(snap.droppedEvents, 0);
  assert.ok("invalidEvents" in snap && "droppedTurns" in snap && "droppedDeliveries" in snap);
  snap.sourceTurns[0].sampleRange.start = 424242;
  snap.roster[0].presence = "left";
  snap.events[0].detail = "tampered";
  const snap2 = j.snapshot();
  assert.notEqual(snap2.sourceTurns[0].sampleRange.start, 424242);
  assert.equal(snap2.roster[0].presence, "present");
  assert.notEqual(snap2.events[0].detail, "tampered");
  assert.ok(snap2.deliveries.length <= 500 && snap2.rejectedCallbacks.length <= 500);
});

// ---- M7: provider generation label, critical plumbed, empty ----
check("M7: provider generation labelled vacuous until wired; critical plumbed; empty not-pass", () => {
  const j = new J.JtceObservable(true, { roomId: "r" });
  j.start("me");
  assert.deepEqual(j.snapshot().providerGeneration,
    { current: null, wired: false, label: "vacuous-not-wired" });
  assert.ok(j.snapshot().events.every((e) => e.providerSessionGeneration === null));
  assert.equal(j.noteProviderSessionStarted(), 1);
  assert.equal(j.snapshot().providerGeneration.label, "wired");
  j.noteVoiceOverSource("live", true, "me", { critical: true, foreground: true });
  j.noteVoiceOverSource("live", false);
  const snap = j.snapshot();
  assert.equal(snap.deliveries[0].critical, true);
  assert.equal(snap.reconciliation.criticalUnknown, 1); // unknown + critical
  assert.ok(snap.events.some((e) => e.providerSessionGeneration === 1));
  const empty = J.reconcile([]);
  assert.equal(empty.unknownShare, null);
  assert.equal(empty.gateAStatus, "not-evaluable");
  assert.equal(empty.gateAUnknownExceeded, false);
  assert.deepEqual(empty.completenessBounds, { low: null, high: null });
  assert.equal(empty.foreground.unknownShare, null);
});

// ---- L8: flag clear, disconnect dedupe, overshoot, supersede ----
check("L8: ?jtce=0 clears localStorage opt-in", () => {
  const store = new Map([["justalk-jtce", "1"]]);
  globalThis.window = {
    location: { search: "?jtce=0" },
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      removeItem: (k) => store.delete(k),
      setItem: (k, v) => store.set(k, v),
    },
  };
  try {
    assert.equal(J.readJtceFlag(), false);
    assert.equal(store.has("justalk-jtce"), false); // cleared, stays off
    globalThis.window.location.search = "";
    assert.equal(J.readJtceFlag(), false);
    store.set("justalk-jtce", "1");
    assert.equal(J.readJtceFlag(), true);
  } finally {
    delete globalThis.window;
  }
});
check("L8: disconnect deduped and counted; overshoot clamped; supersede-after-render preserved", () => {
  const j = new J.JtceObservable(true, { roomId: "r" });
  j.start("me");
  j.noteDisconnect("me", "backgrounded");
  j.noteDisconnect("me", "backgrounded"); // pagehide double-fire
  j.noteDisconnect("me", "backgrounded");
  const snap = j.snapshot();
  assert.equal(snap.dedupedDisconnects, 2);
  assert.equal(snap.events.filter((e) => e.kind === "participant.disconnected").length, 1);
  const d = new J.PlaybackDelivery("o1", "r", "me", { start: 0, end: 100 }, 16000);
  d.schedule(); d.start();
  d.noteRendered({ start: 50, end: 250 }); // overshoot clamped to 100
  assert.deepEqual(d.renderedRanges, [{ start: 50, end: 100 }]);
  assert.equal(d.overshootClampedSamples, 150);
  assert.equal(d.coverage, 0.5);
  d.supersede();
  assert.equal(d.supersededAfterRender, true);
  assert.equal(d.deliveredEvidenced, true); // preserved, not erased
  const rep = J.reconcile([d]);
  assert.equal(rep.addressed, 1); // superseded-after-render was addressed
  assert.equal(rep.completenessBounds.low, 1);
  const early = new J.PlaybackDelivery("o2", "r", "me", { start: 0, end: 100 }, 16000);
  early.supersede();
  assert.equal(early.deliveredEvidenced, false);
  assert.equal(J.reconcile([early]).addressed, 0);
});

// ---- UAT fix: flag persist + guest link + visible panel ----
check("UAT: ?jtce=1 persists, guest link carries, panel visible", () => {
  const store = new Map();
  globalThis.window = {
    location: { search: "?jtce=1" },
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      removeItem: (k) => store.delete(k),
      setItem: (k, v) => store.set(k, v),
    },
  };
  try {
    assert.equal(J.readJtceFlag(), true);
    assert.equal(store.get("justalk-jtce"), "1");
    globalThis.window.location.search = "?room=abc123&host=1";
    assert.equal(J.readJtceFlag(), true, "create/join URL rewrite keeps flag");
  } finally { delete globalThis.window; }
  assert.equal(J.withJtceFlag("https://x/?room=abc", true), "https://x/?room=abc&jtce=1");
  assert.equal(J.withJtceFlag("https://x/?room=abc", false), "https://x/?room=abc");
  assert.match(page, /data-testid="jtce-trace-panel"/);
  // Panel minimized by default: small toggle, expandable, so it
  // never overlays call UI / New call controls.
  assert.match(page, /useState\(false\)[^\n]*\n(?:.*\n){0,3}.*jtcePanelOpen|jtcePanelOpen, setJtcePanelOpen\] = useState\(false\)/);
  assert.match(page, /data-testid="jtce-trace-toggle"/);
  assert.match(page, /data-testid="jtce-trace-collapse"/);
  assert.match(page, /if \(!jtcePanelOpen\)/);
  assert.match(page, /Playback evidence/);
  assert.match(page, /Reconciliation:/);
  assert.match(page, /withJtceFlag\(\s*`\$\{window\.location\.origin\}\/\?room=/);
});
check("UAT: other participant Leave does not finish my generation", () => {
  const j = new J.JtceObservable(true, { roomId: "r" });
  j.start("me");
  j.noteParticipantLeft("other");
  assert.equal(j.generationFinished, false);
  assert.equal(j.snapshot().roster.find((r) => r.id === "other").presence, "left");
  assert.equal(J.mapEndCallReason("You left the call. The others can continue.").action, "leave");
});


console.log(`\njtce-week1: ${passed} checks passed`);
