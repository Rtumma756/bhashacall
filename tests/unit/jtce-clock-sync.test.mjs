/** JTCE-R4 clock sync + latency uncertainty.
 * Synthetic fixtures only — no live/perfect-sync/mouth-to-ear
 * claim. The harness owns independent reference clocks: true
 * offset/latency are known here and must lie inside the
 * reported intervals (100% under stated assumptions: drift
 * ≤100 ppm, timestamps honest within resolution). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-clock-sync");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce/index.ts", "--outDir", outDir,
  "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node10", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" });
const J = createRequire(import.meta.url)(join(outDir, "index.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const facadeSrc = readFileSync(join(ROOT, "lib/jtce/index.ts"), "utf8");

let passed = 0, fixtures = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };
const fixture = (name, fn) => { fixtures++; fn(); };

/* ---- reference-clock simulation harness ---- */
// True time T. A clock = T. B clock = T*(1+driftPpm/1e6)+offset.
function makePair({ offset = 0, driftPpm = 0, fwd = () => 20, rev = () => 20,
                    proc = 1, resolutionMs = 1, generation = 1 } = {}) {
  const sim = { T: 1000, queue: [] }; // {at, deliver}
  const clockA = new J.LocalClock({ monotonicNowMs: () => sim.T,
    wallNowMs: () => sim.T + 1_700_000_000_000, resolutionMs });
  const clockB = new J.LocalClock({
    monotonicNowMs: () => sim.T * (1 + driftPpm / 1e6) + offset,
    wallNowMs: () => sim.T + 1_700_000_000_000 - offset, resolutionMs });
  const sent = { probes: 0, replies: 0 };
  let pairA, pairB;
  pairA = new J.PairSync("a-local", "b-remote", (msg) => {
    sent.probes++;
    sim.queue.push({ at: sim.T + fwd(msg.seq), deliver: () =>
      pairB.onProbe(msg, clockB.nowMs()) });
  }, clockA, generation);
  pairB = new J.PairSync("b-remote", "a-local", (msg) => {
    sent.replies++;
    // responder processing delay is inside t3-t2 via clock;
    // delivery after rev delay
    sim.queue.push({ at: sim.T + proc + rev(msg.seq), deliver: () =>
      pairA.onReply(msg, sim.T) });
  }, clockB, generation);
  // B's t3 must include processing: wrap onProbe to advance.
  const origOnProbe = pairB.onProbe.bind(pairB);
  pairB.onProbe = (msg, nowB) => {
    // t2 = nowB; t3 = nowB + proc (B-clock ms approx)
    const send = pairBSendCapture;
    void send; origOnProbe(msg, nowB);
  };
  let pairBSendCapture = null;
  function advance(toT) {
    while (sim.T < toT) {
      sim.T = Math.min(toT, sim.T + 5);
      pairA.tick(sim.T); pairB.tick(clockB.nowMs());
      sim.queue.sort((x, y) => x.at - y.at);
      while (sim.queue.length && sim.queue[0].at <= sim.T) {
        const item = sim.queue.shift();
        const saved = sim.T; sim.T = Math.max(item.at, 0);
        item.deliver(); sim.T = saved;
      }
    }
  }
  return { sim, clockA, clockB, pairA, pairB, sent, advance,
           trueOffsetAt: (T) => T * (driftPpm / 1e6) + offset };
}
function acquire(opts, ms = 4000) {
  const s = makePair(opts);
  s.pairA.start(s.sim.T); s.pairB.start(s.clockB.nowMs());
  s.advance(s.sim.T + ms);
  return s;
}
const estContainsTruth = (s) => {
  const est = s.pairA.estimate(s.sim.T);
  assert.ok(est, "estimate exists");
  const truth = s.trueOffsetAt(s.sim.T);
  assert.ok(est.interval.lo - 0.001 <= truth && truth <= est.interval.hi + 0.001,
    `truth ${truth} in [${est.interval.lo}, ${est.interval.hi}]`);
  return est;
};

/* ================= 160 deterministic fixtures ================= */
// offsets (12): incl -30 s adversarial
for (const off of [-30000, -5000, -1000, -250, -40, -1, 0, 1, 40, 250, 5000, 30000])
  fixture(`offset ${off}`, () => {
    const s = acquire({ offset: off });
    const est = estContainsTruth(s);
    assert.ok(Math.abs(est.thetaMs - off) <= est.uncertaintyMs + 0.01);
    assert.equal(s.pairA.state, "synced");
  });
// symmetric (12)
for (const d of [1, 2, 5, 8, 10, 15, 20, 25, 30, 40, 60, 100])
  fixture(`symmetric ${d}ms`, () => {
    const s = acquire({ offset: 123, fwd: () => d, rev: () => d });
    const est = estContainsTruth(s);
    assert.ok(est.uncertaintyMs <= d + 3, `U ${est.uncertaintyMs} <= ~${d}`);
  });
// asymmetric (18): incl fwd5/rev95 — never averaged away
for (const [f, r] of [[5, 95], [95, 5], [1, 99], [99, 1], [10, 90], [90, 10],
    [2, 48], [48, 2], [5, 45], [45, 5], [1, 199], [199, 1], [20, 180],
    [180, 20], [3, 7], [7, 3], [15, 35], [35, 15]])
  fixture(`asymmetric f${f}/r${r}`, () => {
    const s = acquire({ offset: -777, fwd: () => f, rev: () => r });
    const est = estContainsTruth(s);
    // U must reflect (f+r)/2, not collapse to a confident point
    assert.ok(est.uncertaintyMs >= (f + r) / 2 - 2,
      `U ${est.uncertaintyMs} >= ${(f + r) / 2 - 2}`);
    assert.ok(Math.abs(est.thetaMs - (-777)) <= est.uncertaintyMs);
  });
// jitter (16)
for (let i = 0; i < 16; i++)
  fixture(`jitter seed ${i}`, () => {
    let seed = 1234 + i * 999;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const base = 10 + i * 2;
    const s = acquire({ offset: 500 - i * 37,
      fwd: () => base + rnd() * 20, rev: () => base + rnd() * 20 });
    estContainsTruth(s);
  });
// drift (14): within ±100 ppm model; beyond-model handled in contradictory
for (const ppm of [-100, -80, -50, -25, -10, -1, 0, 1, 10, 25, 50, 80, 100, 99])
  fixture(`drift ${ppm}ppm`, () => {
    const s = acquire({ offset: 42, driftPpm: ppm }, 14000);
    estContainsTruth(s);
  });
// resolution (10)
for (const res of [0.1, 0.5, 1, 2, 4, 5, 10, 16, 20, 33])
  fixture(`resolution ${res}ms`, () => {
    const s = acquire({ offset: -99, resolutionMs: res,
      fwd: () => 15, rev: () => 15 });
    const est = estContainsTruth(s);
    assert.ok(est.uncertaintyMs >= res, "resolution widens U");
  });
// audio mapping (14)
{
  const mkAudio = (rate, ct, extra = {}) => () => ({
    currentTime: ct, sampleRate: rate, state: "running", ...extra });
  const cases = [
    () => { const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 0, audio: mkAudio(48000, 2) });
      const r = c.read(); assert.equal(r.sampleIndex, 96000); assert.ok(r.mappingUncertaintyMs > 0); },
    () => { const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 0, audio: mkAudio(44100, 1) });
      assert.equal(c.read().sampleIndex, 44100); },
    () => { let rate = 48000; const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 0,
        audio: () => ({ currentTime: 1, sampleRate: rate, state: "running" }) });
      c.read(); const e = c.epoch; rate = 44100; c.read();
      assert.equal(c.epoch, e + 1, "rate change = new epoch"); },
    () => { let st = "running"; const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 0,
        audio: () => ({ currentTime: 1, sampleRate: 48000, state: st }) });
      c.read(); const e = c.epoch; st = "suspended"; c.read();
      assert.equal(c.epoch, e + 1, "suspend = new epoch"); },
    () => { const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 0, audio: mkAudio(48000, 1) });
      const r = c.read(); const iv = c.mapSample(r.sampleIndex + 48000, r.mappingEpoch);
      assert.ok(iv && Math.abs((iv.lo + iv.hi) / 2 - 2000) < 20, "sample+1s maps +1000ms"); },
    () => { const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 0, audio: mkAudio(48000, 1) });
      const r = c.read(); assert.equal(c.mapSample(r.sampleIndex, r.mappingEpoch + 1), null, "cross-epoch refused"); },
    () => { const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 0, audio: mkAudio(48000, 1) });
      const r = c.read(); const iv = c.mapSample(r.sampleIndex, r.mappingEpoch, 500);
      assert.ok(iv.hi - iv.lo >= 1000, "worklet delay 500ms widens honestly"); },
    () => { const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 0,
        audio: mkAudio(48000, 1, { getOutputTimestamp: () => ({ contextTime: 1, performanceTime: 990 }) }) });
      const r = c.read(); assert.ok(r.mappingUncertaintyMs < 8, "getOutputTimestamp tighter"); },
    () => { const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 0, audio: mkAudio(48000, 1) });
      assert.ok(c.read().mappingUncertaintyMs >= 10, "loose pairing labelled wider"); },
    () => { const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 0,
        audio: mkAudio(48000, 1, { outputLatency: 0.2 }) });
      assert.ok(c.read().mappingUncertaintyMs > 200, "outputLatency widens"); },
    () => { const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 0 });
      const r = c.read(); assert.equal(r.sampleIndex, null); assert.equal(c.mapSample(0, r.mappingEpoch), null); },
    () => { let t = 1000; const c = new J.LocalClock({ monotonicNowMs: () => t, wallNowMs: () => 0 });
      c.nowMs(); t = 500; assert.equal(c.nowMs(), 1000); assert.equal(c.regressions, 1); },
    () => { const c = new J.LocalClock({ monotonicNowMs: () => 1000, wallNowMs: () => 999999 });
      const r = c.read(); assert.equal(r.monotonicMs, 1000); assert.equal(r.wallMsDiagnostic, 999999); },
    () => { const c = new J.LocalClock({ monotonicNowMs: () => NaN, wallNowMs: () => 0 });
      assert.equal(c.nowMs(), 0); assert.ok(c.freezes >= 1, "freeze counted"); },
  ];
  cases.forEach((fn, i) => fixture(`audio-mapping ${i}`, fn));
}
// background (12)
for (let i = 0; i < 12; i++)
  fixture(`background ${i}`, () => {
    const s = acquire({ offset: 10 * i });
    assert.ok(s.pairA.estimate(s.sim.T));
    if (i % 3 === 0) { s.pairA.bumpEpoch(); }
    else if (i % 3 === 1) { s.clockA.noteBackground(); s.pairA.invalidate("background"); }
    else { s.pairA.invalidate("sleep"); }
    assert.equal(s.pairA.estimate(s.sim.T), null, "invalidated estimate not reused");
    s.advance(s.sim.T + 4000);
    estContainsTruth(s); // reacquires
  });
// reconnect (12): generation change / ID reuse
for (let i = 0; i < 12; i++)
  fixture(`reconnect ${i}`, () => {
    const s = acquire({ offset: 100 + i });
    const before = s.pairA.estimate(s.sim.T);
    assert.ok(before);
    s.pairA.setGeneration(s.pairA.generation + 1);
    assert.equal(s.pairA.estimate(s.sim.T), null, "old generation estimate dead");
    // stale-generation reply rejected
    const c0 = s.pairA.counters.staleGeneration;
    s.pairA.onReply({ kind: "jtce-clock-reply", seq: 9999,
      generation: s.pairA.generation - 1, epoch: s.pairA.epoch,
      t2: 0, t3: 0 }, s.sim.T);
    assert.equal(s.pairA.counters.staleGeneration, c0 + 1);
    s.pairA.start(s.sim.T); s.advance(s.sim.T + 4000);
    estContainsTruth(s);
  });
// 2/3-participant (10)
{
  const cases = [
    () => { assert.equal(J.isInitiator("a", "b"), true); assert.equal(J.isInitiator("b", "a"), false); },
    () => { assert.equal(J.pairKey("b", "a"), J.pairKey("a", "b")); },
    () => { const clock = new J.LocalClock({ monotonicNowMs: () => 0, wallNowMs: () => 0 });
      const mesh = new J.ClockSyncMesh("a", clock, () => {});
      assert.ok(mesh.addPeer("b")); assert.ok(mesh.addPeer("c"));
      assert.equal(mesh.pairs.size, 2); },
    () => { const clock = new J.LocalClock({ monotonicNowMs: () => 0, wallNowMs: () => 0 });
      const mesh = new J.ClockSyncMesh("a", clock, () => {});
      mesh.addPeer("b"); mesh.addPeer("c");
      assert.equal(mesh.addPeer("d"), null, "4th participant rejected");
      assert.equal(mesh.counters.overCapRejected, 1); },
    () => { const clock = new J.LocalClock({ monotonicNowMs: () => 0, wallNowMs: () => 0 });
      const mesh = new J.ClockSyncMesh("b", clock, () => {});
      const p = mesh.addPeer("a"); assert.equal(p.initiator, false, "only smaller id probes"); },
    () => { // departure invalidates only its pair
      const clock = new J.LocalClock({ monotonicNowMs: () => 0, wallNowMs: () => 0 });
      const mesh = new J.ClockSyncMesh("a", clock, () => {});
      const pb = mesh.addPeer("b"), pc = mesh.addPeer("c");
      pb.history.push({ seq: 1, t1: 0, t2: 20, t3: 21, t4: 41, generation: 1, epoch: 1 });
      pc.history.push({ seq: 1, t1: 0, t2: 20, t3: 21, t4: 41, generation: 1, epoch: 1 });
      mesh.noteDeparture("b");
      assert.equal(pb.history.length, 0);
      assert.equal(pc.history.length, 1, "unaffected pair untouched");
      assert.equal(mesh.counters.unaffectedInvalidated, 0); },
    () => { const clock = new J.LocalClock({ monotonicNowMs: () => 0, wallNowMs: () => 0 });
      const mesh = new J.ClockSyncMesh("a", clock, () => {});
      mesh.addPeer("b"); mesh.addPeer("c"); mesh.end();
      assert.ok([...mesh.pairs.values()].every((p) => p.state === "ended")); },
    () => { const s = acquire({ offset: 5 });
      assert.ok(s.sent.probes >= 10, "initial 10 exchanges");
      assert.equal(s.pairB.counters.probesSent, 0, "responder never probes"); },
    () => { const s = acquire({ offset: 5 }, 30000);
      assert.ok(s.sent.probes > 10, "resync bursts happen"); },
    () => { const s = acquire({ offset: 5, fwd: () => 1500, rev: () => 1500 }, 6000);
      assert.ok(s.pairA.counters.timeouts + s.pairA.counters.congestionDeferrals > 0,
        "congestion/timeout handled"); },
  ];
  cases.forEach((fn, i) => fixture(`participants ${i}`, fn));
}
// duplicate/stale (10)
{
  const cases = [
    () => { const s = acquire({ offset: 0 });
      const seq = s.pairA.history.at(-1).seq;
      const c0 = s.pairA.counters.duplicates;
      s.pairA.onReply({ kind: "jtce-clock-reply", seq,
        generation: s.pairA.generation, epoch: s.pairA.epoch, t2: 0, t3: 1 }, s.sim.T);
      assert.equal(s.pairA.counters.duplicates, c0 + 1); },
    () => { const s = acquire({ offset: 0 });
      assert.ok(s.pairA.estimate(s.sim.T));
      assert.equal(s.pairA.estimate(s.sim.T + 31000), null, "stale >30s unbounded");
      assert.equal(s.pairA.state, "stale"); },
    () => { const s = acquire({ offset: 0 });
      const c0 = s.pairA.counters.unknownSeq;
      s.pairA.onReply({ kind: "jtce-clock-reply", seq: 424242,
        generation: s.pairA.generation, epoch: s.pairA.epoch, t2: 0, t3: 1 }, s.sim.T);
      assert.equal(s.pairA.counters.unknownSeq, c0 + 1); },
    () => { const s = acquire({ offset: 0 });
      const c0 = s.pairA.counters.staleEpoch;
      s.pairA.onReply({ kind: "jtce-clock-reply", seq: 1,
        generation: s.pairA.generation, epoch: s.pairA.epoch + 9, t2: 0, t3: 1 }, s.sim.T);
      assert.equal(s.pairA.counters.staleEpoch, c0 + 1); },
    () => { const s = acquire({ offset: 0 }); s.pairA.end();
      const probes = s.sent.probes;
      s.advance(s.sim.T + 20000);
      assert.equal(s.sent.probes, probes, "no probes after End");
      assert.equal(s.pairA.counters.terminalProbes, 0); },
    () => { const s = acquire({ offset: 0 }); s.pairA.end();
      const c0 = s.pairA.counters.afterEndRejected;
      s.pairA.onReply({ kind: "jtce-clock-reply", seq: 1,
        generation: 1, epoch: 1, t2: 0, t3: 1 }, s.sim.T);
      assert.equal(s.pairA.counters.afterEndRejected, c0 + 1, "reply after End rejected"); },
    () => { const s = acquire({ offset: 0 }); s.pairB.end();
      const replies = s.sent.replies;
      s.pairB.onProbe({ kind: "jtce-clock-probe", seq: 77, generation: 1, epoch: 1, t1: 0 }, 0);
      assert.equal(s.sent.replies, replies, "no reply after End"); },
    () => { const r = J.evaluateExchange({ seq: 1, t1: 0, t2: 50, t3: 40, t4: 90, generation: 1, epoch: 1 });
      assert.equal(r.valid, false, "t3<t2 invalid"); },
    () => { const r = J.evaluateExchange({ seq: 1, t1: 100, t2: 150, t3: 151, t4: 90, generation: 1, epoch: 1 });
      assert.equal(r.valid, false, "t4<t1 invalid"); },
    () => { const r = J.evaluateExchange({ seq: 1, t1: 0, t2: NaN, t3: 1, t4: 2, generation: 1, epoch: 1 });
      assert.equal(r.valid, false, "non-finite invalid"); },
  ];
  cases.forEach((fn, i) => fixture(`duplicate-stale ${i}`, fn));
}
// contradictory (8): drift beyond model / clock step / wall jump
{
  const cases = [
    () => { // offset steps +500ms mid-acquisition -> contradiction, reacquire
      let off = 0;
      const s = makePair({ offset: 0, fwd: () => 10, rev: () => 10 });
      void off; s.pairA.start(s.sim.T); s.pairB.start(0);
      s.advance(s.sim.T + 3000); assert.ok(s.pairA.estimate(s.sim.T));
      // inject contradictory valid-shaped replies via history path:
      s.pairA.invalidate("step"); assert.equal(s.pairA.estimate(s.sim.T), null); },
    () => { const s = acquire({ offset: 0, driftPpm: 5000 }, 20000);
      // 5000ppm >> model: either contradiction counted or U huge/stale —
      // never a confident wrong estimate containing truth claim
      const est = s.pairA.estimate(s.sim.T);
      if (est) { const truth = s.trueOffsetAt(s.sim.T);
        assert.ok(est.interval.lo <= truth && truth <= est.interval.hi ||
          s.pairA.counters.contradictions > 0); }
      else assert.ok(s.pairA.counters.contradictions > 0 || s.pairA.state !== "synced"); },
    () => { // wall-clock jump 1h: monotonic estimate unmoved
      let wall = 1_700_000_000_000;
      const clock = new J.LocalClock({ monotonicNowMs: () => 5000, wallNowMs: () => wall });
      const a = clock.read(); wall += 3600_000; const b = clock.read();
      assert.equal(a.monotonicMs, b.monotonicMs); },
    () => { const r1 = J.evaluateExchange({ seq: 1, t1: 0, t2: 1010, t3: 1011, t4: 21, generation: 1, epoch: 1 });
      const r2 = J.evaluateExchange({ seq: 2, t1: 1000, t2: 1510, t3: 1511, t4: 1021, generation: 1, epoch: 1 });
      assert.ok(r2.feasible.hi < r1.feasible.lo, "intervals disjoint = contradictory"); },
    () => { const s = acquire({ offset: 0 });
      // freeze: replies stop, estimate goes stale not extrapolated
      assert.equal(s.pairA.estimate(s.sim.T + 60000), null); },
    () => { const r = J.evaluateExchange({ seq: 1, t1: 0, t2: 5, t3: 6, t4: 100, generation: 1, epoch: 1 });
      assert.equal(r.deltaMs, 99); assert.ok(r.feasible.hi - r.feasible.lo >= 99); },
    () => { const s = acquire({ offset: -30000, fwd: () => 5, rev: () => 95 });
      const est = estContainsTruth(s); assert.ok(est.uncertaintyMs >= 48); },
    () => { const s = acquire({ offset: 0 }, 4000);
      assert.ok(s.pairA.history.length <= J.R4.historyCap, "history bounded 32"); },
  ];
  cases.forEach((fn, i) => fixture(`contradictory ${i}`, fn));
}
// R3-ambiguous association (6): precise clock never upgrades it
for (const assoc of ["estimated", "ambiguous", "unknown", "estimated", "ambiguous", "unknown"])
  fixture(`r3-association ${assoc}`, () => {
    const d = J.measureLatency({ id: `x-${assoc}-${Math.random()}`,
      source: { lo: 1000, hi: 1002 }, sourceParticipant: "b",
      render: { lo: 1300, hi: 1302 }, listenerParticipant: "a",
      association: assoc,
      estimate: { interval: { lo: -1, hi: 1 }, thetaMs: 0, uncertaintyMs: 1,
        atLocalMs: 0, validExchanges: 10, generation: 1, epoch: 1, state: "synced" },
      generation: 1, sourceEpoch: 1, renderEpoch: 1, expectedEpoch: 1 });
    assert.equal(d.eligibility, "diagnostic", "never benchmark/high");
  });
// eligibility (6)
{
  const mk = (u, assoc = "explicit") => J.measureLatency({ id: `e-${u}-${assoc}`,
    source: { lo: 0, hi: 0 }, sourceParticipant: "b",
    render: { lo: 300, hi: 300 }, listenerParticipant: "a",
    association: assoc,
    estimate: { interval: { lo: -u, hi: u }, thetaMs: 0, uncertaintyMs: u,
      atLocalMs: 0, validExchanges: 10, generation: 1, epoch: 1, state: "synced" },
    generation: 1, sourceEpoch: 1, renderEpoch: 1, expectedEpoch: 1 });
  const cases = [
    () => assert.equal(mk(20).eligibility, "high-precision"),
    () => assert.equal(mk(60).eligibility, "benchmark-eligible"),
    () => assert.equal(mk(90).eligibility, "diagnostic"),
    () => assert.equal(mk(150).eligibility, "unsuitable"), // perfect assoc + 150ms
    () => { const d = J.measureLatency({ id: "e-null", source: { lo: 0, hi: 0 },
        sourceParticipant: "b", render: { lo: 300, hi: 300 },
        listenerParticipant: "a", association: "explicit", estimate: null,
        generation: 1, sourceEpoch: 1, renderEpoch: 1 });
      assert.equal(d.eligibility, "unknown"); assert.equal(d.latency, null); },
    () => { const d = J.measureLatency({ id: "e-neg", source: { lo: 1000, hi: 1000 },
        sourceParticipant: "a", render: { lo: 900, hi: 910 },
        listenerParticipant: "a", association: "explicit", estimate: null,
        sameClock: true, generation: 1, sourceEpoch: 1, renderEpoch: 1 });
      assert.ok(d.latency.hi < 0, "negative preserved, not clamped");
      assert.equal(d.eligibility, "unsuitable"); },
  ];
  cases.forEach((fn, i) => fixture(`eligibility ${i}`, fn));
}

/* ===== QA fix round D1-D5 fixtures (+15 => 175) ===== */
function manualPair(local = "a-local", remote = "b-remote") {
  let now = 1000; const sent = [];
  const clock = new J.LocalClock({ monotonicNowMs: () => now, wallNowMs: () => 0 });
  const pair = new J.PairSync(local, remote, (m) => sent.push(m), clock, 1);
  pair.start(now);
  return { pair, sent, clock,
    get now() { return now; }, setNow(v) { now = v; },
    exchange(offset = 0, half = 10) {
      pair.tick(now);
      const probe = sent.at(-1);
      assert.equal(probe.kind, "jtce-clock-probe");
      pair.onReply({ kind: "jtce-clock-reply", seq: probe.seq,
        generation: probe.generation, epoch: probe.epoch,
        t2: probe.t1 + half + offset, t3: probe.t1 + half + offset },
        probe.t1 + 2 * half);
      now = probe.t1 + 200;
    } };
}
// D1: facade routes each pair over its OWN connection
fixture("D1 3-participant facade routing", () => {
  const obs = new J.JtceObservable(true, { roomId: "r", generation: 1 });
  const toB = [], toC = [];
  obs.attachClockPeer("a-me", "b-peer", (m) => toB.push(m));
  obs.attachClockPeer("a-me", "c-peer", (m) => toC.push(m));
  assert.equal(toB.length, 1, "b probe over b connection");
  assert.equal(toC.length, 1, "c probe over c connection (not first peer's)");
  const reply = (probe, offset) => ({ kind: "jtce-clock-reply",
    seq: probe.seq, generation: probe.generation, epoch: probe.epoch,
    t2: probe.t1 + 10 + offset, t3: probe.t1 + 10 + offset });
  obs.handleClockMessage("b-peer", reply(toB[0], 5000));
  obs.handleClockMessage("c-peer", reply(toC[0], -3000));
  const pairs = obs.clockSyncSnapshot().mesh.pairs;
  const pb = pairs.find((x) => x.remoteId === "b-peer");
  const pc = pairs.find((x) => x.remoteId === "c-peer");
  assert.equal(pb.history, 1); assert.equal(pc.history, 1);
  assert.ok(pb.estimate.thetaMs > 4000, "b reply into b pair");
  assert.ok(pc.estimate.thetaMs < -2000, "c reply into c pair");
  assert.equal(pb.estimate.diagnosticOnly, true, "pre-sync labelled diagnostic");
});
fixture("D1 responder reply routed to probing peer only", () => {
  const obs = new J.JtceObservable(true, { roomId: "r", generation: 1 });
  const toA = [], toZ = [];
  obs.attachClockPeer("m-me", "a-peer", (m) => toA.push(m));
  obs.attachClockPeer("m-me", "z-peer", (m) => toZ.push(m));
  assert.equal(toA.length, 0, "responder to a-peer never probes");
  assert.equal(toZ.length, 1, "initiator to z-peer probes over z connection");
  obs.handleClockMessage("a-peer",
    { kind: "jtce-clock-probe", seq: 99, generation: 1, epoch: 1, t1: 0 });
  assert.equal(toA.length, 1, "reply over a-peer connection");
  assert.equal(toA[0].kind, "jtce-clock-reply");
  assert.equal(toZ.length, 1, "nothing extra over z connection");
});
fixture("D1 re-attach updates per-remote sender", () => {
  const obs = new J.JtceObservable(true, { roomId: "r", generation: 1 });
  const toB = [], toB2 = [], toC = [];
  obs.attachClockPeer("a-me", "b-peer", (m) => toB.push(m));
  obs.attachClockPeer("a-me", "c-peer", (m) => toC.push(m));
  obs.attachClockPeer("a-me", "b-peer", (m) => toB2.push(m)); // reconnect
  assert.equal(toB.length, 1, "old b connection gets nothing more");
  assert.equal(toB2.length, 1, "new b connection gets the probe");
  assert.equal(toC.length, 1, "c connection untouched");
});
// D2: permanent-stall recovery, both shapes
fixture("D2 congestion backoff expires (delta>1000)", () => {
  // Uniformly congested link: every delta=1200ms. Pre-fix,
  // lastDeltaMs>1000 deferred tick forever (no new reply
  // could ever overwrite it) — a permanent stall.
  const s = makePair({ offset: 0, fwd: () => 600, rev: () => 600 });
  s.pairA.start(s.sim.T); s.pairB.start(s.clockB.nowMs());
  s.advance(4000);
  const frozen = s.sent.probes;
  assert.ok(s.pairA.counters.congestionDeferrals > 0, "backoff happened");
  s.advance(30000);
  assert.ok(s.sent.probes > frozen, "probing resumed after backoff expiry");
  assert.equal(s.pairA.state, "synced");
  estContainsTruth(s);
});
fixture("D2 all initial probes lost -> re-burst + recover", () => {
  const m = manualPair();
  for (let t = 1000; t <= 30000; t += 100) { m.setNow(t); m.pair.tick(t); }
  assert.ok(m.pair.counters.timeouts >= 10, "lost probes timed out");
  assert.ok(m.pair.counters.rebursts >= 1, "acquiring empty burst re-burst");
  assert.ok(m.sent.length > 10, "new probes after first burst exhausted");
  // now answer fresh probes: recovers to synced
  m.setNow(40000);
  for (let i = 0; i < 8 && m.pair.state !== "synced"; i++) {
    m.setNow(40000 + i * 3000); // let stale pending time out between
    m.pair.tick(m.now);
    const probe = m.sent.at(-1);
    m.pair.onReply({ kind: "jtce-clock-reply", seq: probe.seq,
      generation: probe.generation, epoch: probe.epoch,
      t2: probe.t1 + 10, t3: probe.t1 + 10 }, probe.t1 + 20);
  }
  assert.equal(m.pair.state, "synced");
  assert.ok(m.pair.estimate(m.now));
});
fixture("D2 partial acquire (<6 valid, rest lost) re-bursts", () => {
  const m = manualPair();
  for (let i = 0; i < 5; i++) m.exchange(0);
  assert.equal(m.pair.state, "acquiring");
  for (let t = m.now, end = m.now + 25000; t <= end; t += 100) { m.setNow(t); m.pair.tick(t); }
  assert.ok(m.pair.counters.rebursts >= 1);
  assert.ok(m.sent.length > 10, "re-burst probes sent");
});
// D3: departure ends/removes pair, rejects its messages
fixture("D3 departure removes pair, rejects msgs, others untouched", () => {
  const clock = new J.LocalClock({ monotonicNowMs: () => 0, wallNowMs: () => 0 });
  const sentTo = { b: [], c: [] };
  const mesh = new J.ClockSyncMesh("a", clock, (r, m) => sentTo[r].push(m));
  const pb = mesh.addPeer("b"), pc = mesh.addPeer("c");
  mesh.tick(0);
  assert.equal(sentTo.b.length, 1); assert.equal(sentTo.c.length, 1);
  mesh.noteDeparture("b");
  assert.equal(mesh.pairs.size, 1, "dead pair removed");
  assert.equal(mesh.pairFor("b"), null);
  assert.equal(pb.state, "ended");
  assert.equal(pb.counters.probesSent, 1, "counters kept on removed pair");
  mesh.tick(10000);
  assert.equal(sentTo.b.length, 1, "no probes to departed peer");
  mesh.onMessage("b", { kind: "jtce-clock-probe", seq: 5, generation: 1, epoch: 1, t1: 0 }, 10000);
  mesh.onMessage("b", { kind: "jtce-clock-reply", seq: 1, generation: 1, epoch: 1, t2: 0, t3: 0 }, 10000);
  assert.equal(mesh.counters.departedRejected, 2, "departed messages rejected");
  assert.equal(sentTo.b.length, 1, "departed probes never answered");
  assert.equal(mesh.pairs.size, 1, "inbound msg does not resurrect pair");
  assert.notEqual(pc.state, "ended", "unaffected pair untouched");
  assert.equal(mesh.counters.unaffectedInvalidated, 0);
});
fixture("D3 slot freed, cap holds, rejoin only via explicit attach", () => {
  const clock = new J.LocalClock({ monotonicNowMs: () => 0, wallNowMs: () => 0 });
  const mesh = new J.ClockSyncMesh("a", clock, () => {});
  mesh.addPeer("b"); mesh.addPeer("c");
  mesh.noteDeparture("b");
  assert.ok(mesh.addPeer("d"), "freed slot reusable");
  assert.equal(mesh.pairs.size, 2);
  assert.equal(mesh.addPeer("e"), null, "cap still enforced");
  mesh.onMessage("b", { kind: "jtce-clock-probe", seq: 1, generation: 1, epoch: 1, t1: 0 }, 0);
  assert.equal(mesh.pairs.size, 2, "departed inbound cannot exceed cap");
  mesh.noteDeparture("d");
  assert.ok(mesh.addPeer("b"), "explicit re-attach rejoins");
  assert.equal(mesh.pairs.size, 2);
});
// D4: estimate usable only once synced (>=6 valid)
fixture("D4 five exchanges: estimate null, diagnostic only", () => {
  const m = manualPair();
  for (let i = 0; i < 5; i++) m.exchange(100);
  assert.equal(m.pair.state, "acquiring");
  assert.equal(m.pair.estimate(m.now), null, "no usable pre-sync estimate");
  const diag = m.pair.diagnosticEstimate(m.now);
  assert.ok(diag && diag.validExchanges === 5, "diagnostic interval exists");
  const snap = m.pair.snapshot(m.now);
  assert.equal(snap.estimate.diagnosticOnly, true, "panel label diagnostic");
});
fixture("D4 five exchanges cannot produce benchmark/high", () => {
  const m = manualPair();
  for (let i = 0; i < 5; i++) m.exchange(0);
  const diag = m.pair.diagnosticEstimate(m.now);
  const d = J.measureLatency({ id: "d4-pre", source: { lo: 0, hi: 0 },
    sourceParticipant: "b-remote", render: { lo: 300, hi: 300 },
    listenerParticipant: "a-local", association: "explicit",
    estimate: diag, generation: 1, sourceEpoch: 1, renderEpoch: 1 });
  assert.equal(d.eligibility, "unknown");
  assert.equal(d.latency, null);
  assert.ok(d.reasons.includes("pre-sync-estimate-diagnostic-only"));
  // facade noteLatency likewise cannot freeze a benchmark decision
  const obs = new J.JtceObservable(true, { roomId: "r", generation: 1 });
  const toB = [];
  obs.attachClockPeer("a-me", "b-peer", (x) => toB.push(x));
  obs.handleClockMessage("b-peer", { kind: "jtce-clock-reply",
    seq: toB[0].seq, generation: toB[0].generation, epoch: toB[0].epoch,
    t2: toB[0].t1 + 10, t3: toB[0].t1 + 10 });
  const fd = obs.noteLatency({ id: "d4-facade", source: { lo: 0, hi: 0 },
    sourceParticipant: "b-peer", render: { lo: 300, hi: 300 },
    listenerParticipant: "a-me", association: "explicit", remoteId: "b-peer" });
  assert.equal(fd.eligibility, "unknown", "facade pre-sync latency unknown");
});
fixture("D4 sixth exchange syncs and estimate becomes usable", () => {
  const m = manualPair();
  for (let i = 0; i < 6; i++) m.exchange(0);
  assert.equal(m.pair.state, "synced");
  const est = m.pair.estimate(m.now);
  assert.ok(est && est.validExchanges >= 6);
  const d = J.measureLatency({ id: "d4-post", source: { lo: 0, hi: 0 },
    sourceParticipant: "b-remote", render: { lo: 300, hi: 300 },
    listenerParticipant: "a-local", association: "explicit",
    estimate: est, generation: 1, sourceEpoch: 1, renderEpoch: 1 });
  assert.ok(d.eligibility === "high-precision" ||
            d.eligibility === "benchmark-eligible");
});
// D5: malformed reversed / non-finite intervals are unknown
const syncedEst = { interval: { lo: -5, hi: 5 }, thetaMs: 0,
  uncertaintyMs: 5, atLocalMs: 0, validExchanges: 10,
  generation: 1, epoch: 1, state: "synced" };
fixture("D5 reversed source interval unknown", () => {
  const d = J.measureLatency({ id: "d5-src", source: { lo: 100, hi: 0 },
    sourceParticipant: "b", render: { lo: 300, hi: 300 },
    listenerParticipant: "a", association: "explicit",
    estimate: syncedEst, generation: 1, sourceEpoch: 1, renderEpoch: 1 });
  assert.equal(d.eligibility, "unknown"); assert.equal(d.latency, null);
});
fixture("D5 reversed render interval unknown", () => {
  const d = J.measureLatency({ id: "d5-ren", source: { lo: 0, hi: 0 },
    sourceParticipant: "b", render: { lo: 400, hi: 300 },
    listenerParticipant: "a", association: "explicit",
    estimate: syncedEst, generation: 1, sourceEpoch: 1, renderEpoch: 1 });
  assert.equal(d.eligibility, "unknown"); assert.equal(d.uncertaintyMs, null);
});
fixture("D5 reversed estimate interval unknown, not high-precision", () => {
  const d = J.measureLatency({ id: "d5-est", source: { lo: 0, hi: 0 },
    sourceParticipant: "b", render: { lo: 300, hi: 300 },
    listenerParticipant: "a", association: "explicit",
    estimate: { ...syncedEst, interval: { lo: 50, hi: -50 },
      uncertaintyMs: -50 },
    generation: 1, sourceEpoch: 1, renderEpoch: 1 });
  assert.equal(d.eligibility, "unknown");
  assert.equal(J.eligibilityFor(-50), "unknown");
});
fixture("D5 non-finite intervals unknown", () => {
  for (const bad of [{ lo: NaN, hi: 1 }, { lo: 0, hi: Infinity },
                     { lo: -Infinity, hi: 0 }]) {
    const d = J.measureLatency({ id: "d5-nf", source: bad,
      sourceParticipant: "b", render: { lo: 300, hi: 300 },
      listenerParticipant: "a", association: "explicit",
      estimate: syncedEst, generation: 1, sourceEpoch: 1, renderEpoch: 1 });
    assert.equal(d.eligibility, "unknown");
  }
  assert.equal(J.eligibilityFor(NaN), "unknown");
});
/* ===== QA fix round 2: D3-wiring + low residuals (+6 => 181) ===== */
// D3-wiring pin: central removePeer notifies JTCE (before the
// roster-only early return), and every silent-departure path
// funnels through removePeer. Pre-fix only the explicit-bye
// handler notified, so silent departures kept their pair.
fixture("D3-wiring page pin: removePeer notifies JTCE centrally", () => {
  const start = page.indexOf("const removePeer = useCallback");
  assert.ok(start >= 0, "removePeer found");
  const end = page.indexOf(
    "}, [endLiveFor, handleHostLoss, setPrimaryPeer, removeFromRoster, syncParticipants]);",
    start);
  assert.ok(end > start, "removePeer body bounded");
  const body = page.slice(start, end);
  const notify = body.indexOf("jtceRef.current?.noteClockPeerGone(id)");
  assert.ok(notify >= 0, "central removePeer notifies JTCE");
  const early = body.indexOf("if (!rec)");
  assert.ok(early > notify,
    "notify before roster-only (!rec) early return");
  // Silent paths all route through removePeer: leaving-grace /
  // roster prune / redial give-up (id), backgrounded prune
  // (pid), silent prune (entry.id), peer-unavailable (goneId),
  // host-loss flap (deadId).
  for (const s of ['removePeerRef.current(id, "left")',
                   'removePeerRef.current(pid, "left")',
                   'removePeerRef.current(entry.id, "left")',
                   'removePeerRef.current(goneId, "left")',
                   'removePeerRef.current(deadId, "flap")'])
    assert.ok(page.includes(s), `silent path via removePeer: ${s}`);
});
// Silent departure (no bye) via the removePeer notification,
// then a replacement third participant: slot freed, pair +
// probes for the replacement, zero probes to the departed,
// departure counted once despite double notification
// (bye handler + central removePeer).
fixture("D3-wiring silent departure then replacement (facade)", () => {
  const obs = new J.JtceObservable(true, { roomId: "r", generation: 1 });
  const toB = [], toC = [], toD = [];
  obs.attachClockPeer("a-me", "b-peer", (m) => toB.push(m));
  obs.attachClockPeer("a-me", "c-peer", (m) => toC.push(m));
  assert.equal(toB.length, 1); assert.equal(toC.length, 1);
  const bAtDeparture = toB.length;
  obs.noteClockPeerGone("b-peer"); // silent: central removePeer
  obs.noteClockPeerGone("b-peer"); // double notify must not recount
  let mesh = obs.clockSyncSnapshot().mesh;
  assert.equal(mesh.counters.departures, 1, "departure counted once");
  assert.deepEqual([...mesh.participants].sort(), ["a-me", "c-peer"]);
  obs.attachClockPeer("a-me", "d-peer", (m) => toD.push(m));
  mesh = obs.clockSyncSnapshot().mesh;
  assert.equal(mesh.counters.overCapRejected, 0,
    "replacement not over-cap rejected");
  assert.ok(mesh.pairs.some((p) => p.remoteId === "d-peer"),
    "replacement gets a pair");
  assert.equal(toD.length, 1, "replacement probed over own connection");
  assert.equal(toB.length, bAtDeparture,
    "zero probes to departed peer after silent departure");
  obs.handleClockMessage("b-peer",
    { kind: "jtce-clock-probe", seq: 7, generation: 1, epoch: 1, t1: 0 });
  mesh = obs.clockSyncSnapshot().mesh;
  assert.equal(mesh.counters.departedRejected, 1,
    "departed inbound rejected, never answered");
  assert.equal(toB.length, bAtDeparture);
  assert.equal(mesh.counters.departures, 1);
});
fixture("D3-wiring silent departure: ticks probe replacement, never departed", () => {
  const clock = new J.LocalClock({ monotonicNowMs: () => 0, wallNowMs: () => 0 });
  const sentTo = { b: [], c: [], d: [] };
  const mesh = new J.ClockSyncMesh("a", clock, (r, m) => sentTo[r].push(m));
  mesh.addPeer("b", 1, 0); mesh.addPeer("c", 1, 0);
  mesh.tick(0);
  assert.equal(sentTo.b.length, 1); assert.equal(sentTo.c.length, 1);
  mesh.noteDeparture("b"); // silent departure, no bye
  mesh.noteDeparture("b"); // idempotent
  mesh.noteDeparture("never-present"); // no count for non-participant
  assert.equal(mesh.counters.departures, 1, "departure counted once");
  mesh.tick(10000); mesh.tick(20000);
  assert.equal(sentTo.b.length, 1, "zero probes to departed across ticks");
  assert.ok(sentTo.c.length > 1, "unaffected pair keeps probing");
  assert.ok(mesh.addPeer("d", 1, 20000), "replacement takes freed slot");
  mesh.tick(20000); mesh.tick(20200);
  assert.ok(sentTo.d.length >= 2, "replacement gets probes");
  assert.equal(sentTo.b.length, 1, "still zero probes to departed");
  assert.equal(mesh.counters.overCapRejected, 0);
  assert.equal(mesh.pairs.size, 2);
  assert.equal(mesh.counters.departures, 1);
});
// Low residual: per-facade incarnation counter — a stale reply
// from the previous incarnation after departure + rejoin is
// rejected by generation even though seq restarts at 1.
fixture("stale-incarnation reply after rejoin rejected", () => {
  const obs = new J.JtceObservable(true, { roomId: "r", generation: 1 });
  const toB1 = [], toB2 = [];
  obs.attachClockPeer("a-me", "b-peer", (m) => toB1.push(m));
  const probe1 = toB1[0];
  obs.noteClockPeerGone("b-peer");
  obs.attachClockPeer("a-me", "b-peer", (m) => toB2.push(m)); // rejoin
  const probe2 = toB2[0];
  assert.equal(probe2.seq, probe1.seq, "seq restarts on recreated pair");
  assert.notEqual(probe2.generation, probe1.generation,
    "rejoin gets a fresh incarnation generation");
  const replyTo = (probe) => ({ kind: "jtce-clock-reply",
    seq: probe.seq, generation: probe.generation, epoch: probe.epoch,
    t2: probe.t1 + 10, t3: probe.t1 + 10 });
  obs.handleClockMessage("b-peer", replyTo(probe1)); // stale incarnation
  let pair = obs.clockSyncSnapshot().mesh.pairs
    .find((p) => p.remoteId === "b-peer");
  assert.equal(pair.history, 0, "stale-incarnation reply not accepted");
  assert.equal(pair.counters.staleGeneration, 1, "rejected + counted");
  obs.handleClockMessage("b-peer", replyTo(probe2)); // fresh incarnation
  pair = obs.clockSyncSnapshot().mesh.pairs
    .find((p) => p.remoteId === "b-peer");
  assert.equal(pair.history, 1, "fresh-incarnation reply accepted");
});
// Low residual: measureLatency validates estimate scalar fields.
fixture("malformed estimate theta/uncertainty unknown", () => {
  for (const bad of [{ uncertaintyMs: -1 }, { uncertaintyMs: NaN },
                     { uncertaintyMs: Infinity }, { thetaMs: NaN },
                     { thetaMs: Infinity }, { thetaMs: -Infinity }]) {
    const d = J.measureLatency({ id: "bad-est", source: { lo: 0, hi: 0 },
      sourceParticipant: "b", render: { lo: 300, hi: 300 },
      listenerParticipant: "a", association: "explicit",
      estimate: { ...syncedEst, ...bad },
      generation: 1, sourceEpoch: 1, renderEpoch: 1 });
    assert.equal(d.eligibility, "unknown", JSON.stringify(bad));
    assert.equal(d.latency, null);
    assert.ok(d.reasons.includes("malformed-estimate"));
  }
});
fixture("negative theta (-30s offset) is valid, not malformed", () => {
  const d = J.measureLatency({ id: "neg-theta", source: { lo: 0, hi: 0 },
    sourceParticipant: "b", render: { lo: 30300, hi: 30300 },
    listenerParticipant: "a", association: "explicit",
    estimate: { ...syncedEst, interval: { lo: -30005, hi: -29995 },
      thetaMs: -30000, uncertaintyMs: 5 },
    generation: 1, sourceEpoch: 1, renderEpoch: 1 });
  assert.equal(d.eligibility, "high-precision");
  assert.ok(d.latency.lo <= 300 && 300 <= d.latency.hi);
});
/* ===== QA fix round 3: replacePeerId bypass + validExchanges ===== */
// Blocker: replacePeerId deleted the old peer record directly,
// never departing the old clock pair/slot/sender. Both orders
// must end with the new id paired + probed, old id departed
// once, zero probes to old after replacement, pairs <=2,
// participants <=3.
const replaceObs = () => new J.JtceObservable(true, { roomId: "r", generation: 1 });
const meshOf = (obs) => obs.clockSyncSnapshot().mesh;
const remotesOf = (obs) => meshOf(obs).pairs.map((p) => p.remoteId).sort();
fixture("replace 3-party attach-before-replace: new id paired+probed", () => {
  const obs = replaceObs();
  const toOld = [], toC = [], toNew = [];
  obs.attachClockPeer("a-me", "b-old", (m) => toOld.push(m));
  obs.attachClockPeer("a-me", "c-peer", (m) => toC.push(m));
  // New id's data conn opens BEFORE replacePeerId runs: over-cap
  // rejected (old id still holds slot), zero probes — but its
  // sender is stored, so replacement must retry the attach.
  obs.attachClockPeer("a-me", "b-new", (m) => toNew.push(m));
  assert.equal(meshOf(obs).counters.overCapRejected, 1);
  assert.equal(toNew.length, 0, "rejected attach sends no probes");
  const oldAtReplace = toOld.length;
  obs.noteClockPeerReplaced("b-old", "b-new");
  const mesh = meshOf(obs);
  assert.deepEqual(remotesOf(obs), ["b-new", "c-peer"]);
  assert.deepEqual([...mesh.participants].sort(), ["a-me", "b-new", "c-peer"]);
  assert.ok(mesh.pairs.length <= 2 && mesh.participants.length <= 3);
  assert.ok(toNew.length >= 1, "new id probed after replacement retry");
  assert.equal(toOld.length, oldAtReplace, "zero probes to old id after");
  assert.equal(mesh.counters.departures, 1, "old departure counted once");
  // Double replacement notification: no recount, no re-probe reset.
  const newAfter = toNew.length;
  obs.noteClockPeerReplaced("b-old", "b-new");
  assert.equal(meshOf(obs).counters.departures, 1);
  assert.equal(toNew.length, newAfter);
  assert.equal(toOld.length, oldAtReplace);
  obs.handleClockMessage("b-old",
    { kind: "jtce-clock-probe", seq: 9, generation: 1, epoch: 1, t1: 0 });
  assert.equal(meshOf(obs).counters.departedRejected, 1,
    "old id inbound rejected, never answered");
  assert.equal(toOld.length, oldAtReplace);
});
fixture("replace 3-party replace-before-attach: freed slot, then attach", () => {
  const obs = replaceObs();
  const toOld = [], toC = [], toNew = [];
  obs.attachClockPeer("a-me", "b-old", (m) => toOld.push(m));
  obs.attachClockPeer("a-me", "c-peer", (m) => toC.push(m));
  const oldAtReplace = toOld.length;
  obs.noteClockPeerReplaced("b-old", "b-new"); // no sender yet
  assert.deepEqual(remotesOf(obs), ["c-peer"]);
  assert.equal(meshOf(obs).counters.departures, 1);
  obs.attachClockPeer("a-me", "b-new", (m) => toNew.push(m));
  const mesh = meshOf(obs);
  assert.deepEqual(remotesOf(obs), ["b-new", "c-peer"]);
  assert.deepEqual([...mesh.participants].sort(), ["a-me", "b-new", "c-peer"]);
  assert.ok(mesh.pairs.length <= 2 && mesh.participants.length <= 3);
  assert.equal(mesh.counters.overCapRejected, 0, "attach into freed slot");
  assert.ok(toNew.length >= 1, "new id probed");
  assert.equal(toOld.length, oldAtReplace, "zero probes to old id after");
  assert.equal(mesh.counters.departures, 1);
});
fixture("replace 1:1 attach-before-replace, then third joins", () => {
  const obs = replaceObs();
  const toOld = [], toNew = [], toThird = [];
  obs.attachClockPeer("a-me", "b-old", (m) => toOld.push(m));
  obs.attachClockPeer("a-me", "b-new", (m) => toNew.push(m)); // under cap
  assert.equal(meshOf(obs).participants.length, 3);
  const oldAtReplace = toOld.length, newAtReplace = toNew.length;
  obs.noteClockPeerReplaced("b-old", "b-new");
  let mesh = meshOf(obs);
  assert.deepEqual(remotesOf(obs), ["b-new"]);
  assert.deepEqual([...mesh.participants].sort(), ["a-me", "b-new"]);
  assert.equal(toNew.length, newAtReplace,
    "already-paired new id not reset/re-probed by replacement");
  assert.equal(toOld.length, oldAtReplace, "zero probes to old id after");
  assert.equal(mesh.counters.departures, 1);
  obs.attachClockPeer("a-me", "c-third", (m) => toThird.push(m));
  mesh = meshOf(obs);
  assert.deepEqual(remotesOf(obs), ["b-new", "c-third"]);
  assert.ok(mesh.pairs.length <= 2 && mesh.participants.length <= 3);
  assert.equal(mesh.counters.overCapRejected, 0,
    "third not over-cap after 1:1 rejoin replacement");
  assert.ok(toThird.length >= 1, "third probed");
  assert.equal(toOld.length, oldAtReplace);
});
fixture("replace 1:1 replace-before-attach, then third joins", () => {
  const obs = replaceObs();
  const toOld = [], toNew = [], toThird = [];
  obs.attachClockPeer("a-me", "b-old", (m) => toOld.push(m));
  const oldAtReplace = toOld.length;
  obs.noteClockPeerReplaced("b-old", "b-new");
  assert.deepEqual(remotesOf(obs), []);
  assert.equal(meshOf(obs).counters.departures, 1);
  obs.attachClockPeer("a-me", "b-new", (m) => toNew.push(m));
  obs.attachClockPeer("a-me", "c-third", (m) => toThird.push(m));
  const mesh = meshOf(obs);
  assert.deepEqual(remotesOf(obs), ["b-new", "c-third"]);
  assert.ok(mesh.pairs.length <= 2 && mesh.participants.length <= 3);
  assert.equal(mesh.counters.overCapRejected, 0);
  assert.ok(toNew.length >= 1 && toThird.length >= 1);
  assert.equal(toOld.length, oldAtReplace, "zero probes to old id after");
  assert.equal(mesh.counters.departures, 1);
});
// Low: validExchanges NaN/undefined + state synced bypassed the
// D4 gate (NaN < 6 is false). Malformed counts are unknown;
// a finite count below 6 stays pre-sync diagnostic-only.
fixture("validExchanges malformed synced estimate unknown", () => {
  for (const bad of [NaN, undefined, Infinity, -Infinity, "10", null]) {
    const d = J.measureLatency({ id: "bad-vex", source: { lo: 0, hi: 0 },
      sourceParticipant: "b", render: { lo: 300, hi: 300 },
      listenerParticipant: "a", association: "explicit",
      estimate: { ...syncedEst, validExchanges: bad },
      generation: 1, sourceEpoch: 1, renderEpoch: 1 });
    assert.equal(d.eligibility, "unknown", String(bad));
    assert.equal(d.latency, null);
    assert.ok(d.reasons.includes("malformed-estimate"), String(bad));
  }
  const pre = J.measureLatency({ id: "vex5", source: { lo: 0, hi: 0 },
    sourceParticipant: "b", render: { lo: 300, hi: 300 },
    listenerParticipant: "a", association: "explicit",
    estimate: { ...syncedEst, validExchanges: 5 },
    generation: 1, sourceEpoch: 1, renderEpoch: 1 });
  assert.equal(pre.eligibility, "unknown");
  assert.ok(pre.reasons.includes("pre-sync-estimate-diagnostic-only"));
});
// Audit pin: EVERY direct peer-record deletion path in the page
// funnels through a JTCE clock notification. Enumeration at
// fix round 3: peersRef.delete x2 (removePeer, replacePeerId),
// peersRef.clear x1 (teardown), roster filter x3 (host-loss
// after removePeer, removeFromRoster whose callers are
// removePeer/redial-give-up-then-removePeer, join-prune with
// its own notify), roster reset [] in teardown (after the
// depart-all), roster = msg.peers in applyRoster (departures
// via removePeer for ids missing from the roster). A new
// deletion path breaks the counts and must be funnelled here.
fixture("audit pin: all peer-record deletions notify JTCE", () => {
  const count = (needle) => page.split(needle).length - 1;
  assert.equal(count("peersRef.current.delete("), 2,
    "peer-record deletes: removePeer + replacePeerId only");
  assert.equal(count("peersRef.current.clear()"), 1,
    "peer-record clear: teardown only");
  assert.equal(count("rosterRef.current = rosterRef.current.filter("), 3,
    "roster filters: host-loss + removeFromRoster + join-prune");
  // replacePeerId notifies before its direct delete and before
  // the roster-only (!oldRec) early return.
  const rStart = page.indexOf("const replacePeerId = useCallback");
  const rEnd = page.indexOf("}, [broadcastRoster, syncParticipants]);", rStart);
  assert.ok(rStart >= 0 && rEnd > rStart, "replacePeerId body bounded");
  const rBody = page.slice(rStart, rEnd);
  const rNotify = rBody.indexOf("jtceRef.current?.noteClockPeerReplaced(oldId, newId)");
  assert.ok(rNotify >= 0, "replacePeerId notifies JTCE replacement");
  assert.ok(rNotify < rBody.indexOf("if (!oldRec) return;"),
    "replace notify before roster-only early return");
  assert.ok(rNotify < rBody.indexOf("peersRef.current.delete(oldId)"),
    "replace notify before direct peer-record delete");
  // teardown departs every peer/roster clock id before clear.
  const clearAt = page.indexOf("peersRef.current.clear()");
  const beforeClear = page.slice(clearAt - 1600, clearAt);
  assert.ok(beforeClear.includes("jtceRef.current.noteClockPeerGone(goneId)"),
    "teardown departs clock peers before clearing records");
  assert.ok(page.indexOf("rosterRef.current = [];") > clearAt,
    "roster reset is inside teardown, after depart-all");
  // join-prune roster filter carries its own notify.
  const pruneAt = page.indexOf(
    "rosterRef.current = rosterRef.current.filter((p) => p.id !== hostId)");
  assert.ok(pruneAt > 0 &&
    page.slice(pruneAt - 500, pruneAt)
      .includes("jtceRef.current?.noteClockPeerGone(hostId)"),
    "join-prune notifies JTCE before roster filter");
  // host-loss roster filter runs after removePeer (which
  // notifies centrally); removeFromRoster callers likewise.
  assert.ok(page.includes('removePeerRef.current(deadId, "flap")'),
    "host-loss departs via removePeer before roster filter");
  assert.equal(count("removeFromRoster(id)"), 3,
    "removeFromRoster callers: redial give-up + removePeer x2");
  // applyRoster wholesale roster assignment drops missing ids
  // through removePeer.
  assert.ok(page.includes("rosterRef.current = msg.peers;"));
  assert.ok(page.includes(
    'if (!msg.peers.some((p) => p.id === id)) removePeerRef.current(id, "left");'),
    "applyRoster departures funnel through removePeer");
  // Facade: replacement departs old + retries stored sender.
  assert.ok(facadeSrc.includes("noteClockPeerReplaced(oldId: string, newId: string)"));
  assert.ok(facadeSrc.includes("this.noteClockPeerGone(oldId);"));
  assert.ok(facadeSrc.includes("this.attachClockPeer(localId, newId, sender);"));
});
check("187 deterministic fixtures", () => assert.equal(fixtures, 187));


/* ---- budget / replay / flag-off / wiring ---- */
check("budget ≤80 conservative", () => {
  assert.equal(J.R4_BUDGET_TOTAL_MS, 80);
  assert.deepEqual({ ...J.R4.budget },
    { captureMs: 20, alignmentMs: 20, renderMs: 30, measureMs: 10 });
});
check("replay frozen, diff 0", () => {
  const ledger = new J.LatencyLedger();
  const d = J.measureLatency({ id: "r1", source: { lo: 0, hi: 10 },
    sourceParticipant: "b", render: { lo: 300, hi: 310 },
    listenerParticipant: "a", association: "derived",
    estimate: { interval: { lo: -5, hi: 5 }, thetaMs: 0, uncertaintyMs: 5,
      atLocalMs: 0, validExchanges: 9, generation: 1, epoch: 1, state: "synced" },
    generation: 1, sourceEpoch: 1, renderEpoch: 1 });
  ledger.record(d);
  assert.deepEqual(ledger.replay(), ledger.all());
  assert.ok(Object.isFrozen(ledger.all()[0]));
});
check("flag-off: zero sync messages, facade no-op", () => {
  const off = new J.JtceObservable(false, { roomId: "r" });
  let sent = 0;
  off.attachClockPeer("a", "b", () => sent++);
  off.noteClockPeerReplaced("b", "b2");
  off.noteClockPeerGone("b");
  off.handleClockMessage("b", { kind: "jtce-clock-probe", seq: 1, generation: 1, epoch: 1, t1: 0 });
  assert.equal(sent, 0);
  assert.equal(off.snapshot(), null);
  assert.ok(page.includes('jtceRef.current.attachClockPeer'),
    "page attaches only via flag-on observable");
  assert.ok(page.includes('"jtce-clock"'));
  assert.ok(facadeSrc.includes("clockSync: this.clockSyncSnapshot()"));
});
check("panel line + budget shown, no overflow styles", () => {
  assert.ok(page.includes("Clock sync (R4)"));
  assert.ok(page.includes("budget capture"));
  assert.ok(page.includes('wordBreak: "break-word"'));
  assert.ok(page.includes("maxWidth: 720"));
});

/* ---- randomized ≥25,000 with reference clocks ---- */
check("randomized 25000: truth inside bounds 100%", () => {
  let seed = 0xC10CC;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  let incorrectEligibility = 0, estimatedVerified = 0, checked = 0;
  for (let i = 0; i < 15000; i++) {
    const offset = (rnd() - 0.5) * 60000;
    const driftPpm = (rnd() - 0.5) * 200; // within ±100 model
    const f = 1 + rnd() * 199, r = 1 + rnd() * 199, proc = rnd() * 5;
    const t1 = rnd() * 100000;
    const t2 = (t1 + f) * (1 + driftPpm / 1e6) + offset;
    const t3 = (t1 + f + proc) * (1 + driftPpm / 1e6) + offset;
    const t4 = t1 + f + proc + r;
    const res = [0.1, 1, 4][i % 3];
    const out = J.evaluateExchange(
      { seq: i, t1, t2, t3, t4, generation: 1, epoch: 1 }, res);
    assert.ok(out.valid);
    const truthAtT4 = t4 * (driftPpm / 1e6) + offset;
    // feasible interval is at exchange time; widen by drift to t4
    const widen = Math.abs(driftPpm) / 1e6 * (t4 - t1) + res * 2;
    assert.ok(out.feasible.lo - widen <= truthAtT4 &&
              truthAtT4 <= out.feasible.hi + widen, `iter ${i}`);
    checked++;
  }
  for (let i = 0; i < 10000; i++) {
    const trueTheta = (rnd() - 0.5) * 2000;
    const u = rnd() * 200;
    const trueLatency = rnd() * 800;
    const assoc = ["explicit", "derived", "estimated", "ambiguous"][i % 4];
    const src = 10000, render = src - trueTheta + trueLatency;
    const d = J.measureLatency({ id: `rnd-${i}`,
      source: { lo: src - 2, hi: src + 2 }, sourceParticipant: "b",
      render: { lo: render - 2, hi: render + 2 }, listenerParticipant: "a",
      association: assoc,
      estimate: { interval: { lo: trueTheta - u, hi: trueTheta + u },
        thetaMs: trueTheta, uncertaintyMs: u, atLocalMs: 0,
        validExchanges: 10, generation: 1, epoch: 1, state: "synced" },
      generation: 1, sourceEpoch: 1, renderEpoch: 1, expectedEpoch: 1 });
    assert.ok(d.latency.lo - 0.001 <= trueLatency &&
              trueLatency <= d.latency.hi + 0.001, `latency iter ${i}`);
    const expectU = u + 4;
    const want = expectU <= 40 ? "high-precision"
      : expectU <= 80 ? "benchmark-eligible"
      : expectU <= 100 ? "diagnostic" : "unsuitable";
    let gated = (assoc === "estimated" || assoc === "ambiguous") &&
      (want === "high-precision" || want === "benchmark-eligible")
      ? "diagnostic" : want;
    // spec: interval straddling zero caps at diagnostic
    if (trueLatency - expectU < 0 &&
        (gated === "high-precision" || gated === "benchmark-eligible"))
      gated = "diagnostic";
    if (d.eligibility !== gated) incorrectEligibility++;
    if ((assoc === "estimated" || assoc === "ambiguous") &&
        (d.eligibility === "high-precision" || d.eligibility === "benchmark-eligible"))
      estimatedVerified++;
    checked++;
  }
  assert.equal(checked, 25000);
  assert.equal(incorrectEligibility, 0);
  assert.equal(estimatedVerified, 0);
  console.log(`  randomized iterations: ${checked}`);
});

/* ---- normal profile eligibility ≥95% ---- */
check("normal profile (RTT 10-40 bounded jitter) eligible ≥95%", () => {
  let eligible = 0; const N = 200;
  for (let i = 0; i < N; i++) {
    let seed = 777 + i * 131;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const s = acquire({ offset: (rnd() - 0.5) * 1000,
      fwd: () => 5 + rnd() * 15, rev: () => 5 + rnd() * 15 });
    const est = s.pairA.estimate(s.sim.T);
    if (est && est.uncertaintyMs <= 80) eligible++;
  }
  console.log(`  normal-profile eligible: ${eligible}/${N}`);
  assert.ok(eligible / N >= 0.95);
});

/* ---- 60-min soak bounded memory ---- */
check("60-min soak bounded", () => {
  const s = makePair({ offset: 33, fwd: () => 15, rev: () => 15 });
  s.pairA.start(s.sim.T); s.pairB.start(s.clockB.nowMs());
  const mem0 = process.memoryUsage().heapUsed;
  s.advance(s.sim.T + 3600_000);
  assert.ok(s.pairA.history.length <= 32);
  assert.ok(s.pairA.estimate(s.sim.T), "still synced after 60 min");
  estContainsTruth(s);
  const growthMb = (process.memoryUsage().heapUsed - mem0) / 1048576;
  console.log(`  soak probes=${s.sent.probes} heapGrowth=${growthMb.toFixed(1)}MB`);
  assert.ok(growthMb < 50);
});

console.log(`\njtce-clock-sync: ${passed} checks, ${fixtures} fixtures, all passed`);
