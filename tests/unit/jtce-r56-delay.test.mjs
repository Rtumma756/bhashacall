/** JTCE-R5.6 delay-budgeted recovery. Simulation/model +
 * passive observer only. Gates are ASSERTED, not printed.
 * Qualification failure is asserted as expected-fail with
 * numbers (never console-only). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-r56");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce/index.ts", "--outDir", outDir,
  "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node10", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" });
const J = createRequire(import.meta.url)(join(outDir, "index.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const live = readFileSync(join(ROOT, "lib/call-live.ts"), "utf8");
const mod = readFileSync(join(ROOT, "lib/jtce/delay-recovery.ts"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

const baseSc = (over = {}) => ({
  id: "t", category: "test", segmentMs: 3000, downstreamMs: 1500,
  critical: [1000, 1150],
  units: [{ id: "u", startMs: 990, endMs: 1160, supported: true }],
  interruptions: [{ onsetMs: 1020, durationMs: 600 }],
  ringIntervals: [[0, 3000]], downstreamGaps: [],
  terminationMs: null, revisionOk: true, sampleRate: 24000,
  chunkMs: 40, arrivalJitterMs: 0,
  acousticEligible: true, acousticBoundaryErrorMs: 0, ...over,
});

/* --- interval intersections & 10ms overstatement --- */
check("10ms overstatement: contaminated critical = 490 not 500", () => {
  const onset = 1000;
  const got = J.ivMeasure(J.ivIntersect(
    [[onset + 10, onset + 510]], [[onset, onset + 500]]));
  assert.equal(got, 490);
  // And through the simulator: critical 1010-1510, intr 1000-1500.
  const sc = baseSc({ critical: [1010, 1510],
    units: [{ id: "u", startMs: 1010, endMs: 1510, supported: true }],
    interruptions: [{ onsetMs: 1000, durationMs: 500 }] });
  assert.equal(J.simulateR56(sc, "D0").missedCriticalMs, 490);
});
check("ring ending 1ms before onset FAILS eligibility", () => {
  assert.equal(J.ivFullyCovered([[0, 1019]], 990, 1160), false);
  assert.equal(J.ivFullyCovered([[0, 1019]], 990, 1019), true);
  const sc = baseSc({ ringIntervals: [[0, 1019]] }); // onset 1020
  const r = J.simulateR56(sc, "D3");
  assert.equal(r.intervened, false);
  assert.equal(r.abstained, true);
});
check("ring hole / eviction / discontinuity fail full coverage", () => {
  assert.equal(J.ivFullyCovered([[0, 1050], [1100, 3000]], 990, 1160), false);
  assert.equal(J.ivFullyCovered([[1100, 3000]], 990, 1160), false);
  assert.equal(J.ivFullyCovered([[0, 3000]], 990, 1160), true);
});
check("explicit intersection critical∩contaminated∩retained∩replayed", () => {
  const got = J.ivMeasure(J.ivIntersect(
    J.ivIntersect([[1000, 1150]], [[1020, 1620]]),
    J.ivIntersect([[0, 3000]], [[990, 1160]])));
  assert.equal(got, 130); // 1020..1150
});

/* --- future-info: poisoned getters + Proxy tracking --- */
check("future-info: poisoned duration/end/future-gap getters never read", () => {
  let reads = 0;
  const poison = (v) => ({ enumerable: true,
    get() { reads++; throw new Error("future info read"); } });
  const observed = {
    nowMs: 1120, onsetMs: 1020, segmentMs: 3000,
    critical: [1000, 1150],
    units: [{ id: "u", startMs: 990, endMs: 1160, supported: true }],
    ringIntervals: [[0, 3000]], demonstratedGapMs: 0,
    revisionOk: true,
  };
  Object.defineProperties(observed, {
    interruptionDurationMs: poison(), interruptionEndMs: poison(),
    futureGaps: poison(), durationMs: poison(), endMs: poison(),
  });
  const d = J.decideBoundedReplay(observed);
  assert.equal(d.action, "duck-replay");
  assert.equal(reads, 0);
});
check("future-info: Proxy access tracking shows whitelist only", () => {
  const accessed = [];
  const target = {
    nowMs: 1120, onsetMs: 1020, segmentMs: 3000,
    critical: [1000, 1150],
    units: [{ id: "u", startMs: 990, endMs: 1160, supported: true }],
    ringIntervals: [[0, 3000]], demonstratedGapMs: 0,
    revisionOk: true, interruptionDurationMs: 9999,
  };
  const proxy = new Proxy(target, {
    get(t, k) { accessed.push(String(k)); return t[k]; },
  });
  J.decideBoundedReplay(proxy);
  const allowed = new Set(["nowMs", "onsetMs", "segmentMs",
    "critical", "units", "ringIntervals", "demonstratedGapMs",
    "revisionOk"]);
  assert.ok(accessed.every((k) => allowed.has(k)),
    `accessed: ${accessed.join(",")}`);
});

/* --- D3 semantics --- */
check("D3 params within specified ranges, ducked=no credit, startup 0", () => {
  assert.ok(J.R56.confirmMs >= 80 && J.R56.confirmMs <= 120);
  assert.ok(J.R56.quietMs >= 80 && J.R56.quietMs <= 120);
  assert.ok(J.R56.duckGain >= 0.4 && J.R56.duckGain <= 0.6);
  assert.ok(J.R56.replayBudgetMs >= 150 && J.R56.replayBudgetMs <= 200);
  assert.equal(J.R56.reserveMs, 50);
  assert.equal(J.R56.maxUnabsorbedMs, 300);
  assert.equal(J.R56.startupBufferingMs, 0);
  const r = J.simulateR56(baseSc(), "D3");
  assert.equal(r.addedInitialLatencyMs, 0);
  assert.ok(r.missedCriticalMs < J.simulateR56(baseSc(), "D0").missedCriticalMs);
});
check("D3 abstains: over-budget unit, unsupported, stale revision", () => {
  const over = baseSc({ units: [{ id: "u", startMs: 900, endMs: 1300, supported: true }] });
  assert.equal(J.simulateR56(over, "D3").abstained, true);
  const unsup = baseSc({ units: [{ id: "u", startMs: 990, endMs: 1160, supported: false }] });
  assert.equal(J.simulateR56(unsup, "D3").abstained, true);
  assert.equal(J.simulateR56(baseSc({ revisionOk: false }), "D3").abstained, true);
  // never arbitrary final-200ms replay: abstain leaves missed as P0
  assert.equal(J.simulateR56(over, "D3").missedCriticalMs,
    J.simulateR56(over, "D0").missedCriticalMs);
  assert.ok(J.simulateR56(over, "D3").unresolved >= 1);
});
check("unaffected critical / interruption after critical: no intervention", () => {
  const after = baseSc({ interruptions: [{ onsetMs: 2000, durationMs: 500 }] });
  const r = J.simulateR56(after, "D3");
  assert.equal(r.intervened, false);
  assert.equal(r.missedCriticalMs, 0);
  assert.equal(r.completionDelayMs, 0);
});
check("short ack: brief interruption, bounded delay", () => {
  const ack = baseSc({ interruptions: [{ onsetMs: 1020, durationMs: 120 }] });
  const r = J.simulateR56(ack, "D3");
  assert.ok(r.completionDelayMs <= 300);
});
check("planned != realized; event-driven timeline present", () => {
  const r = J.simulateR56(baseSc(), "D3");
  assert.ok(r.events.length >= 4);
  assert.ok(r.events.every((e, i, a) => i === 0 || e.tMs >= a[i - 1].tMs));
  // planned = replay 170 + reserve 50 = 220; realized completion
  // delay = replay duration inserted before downstream = 170.
  assert.equal(r.plannedDelayMs, 220);
  assert.equal(r.completionDelayMs, 170);
  assert.notEqual(r.plannedDelayMs, r.completionDelayMs);
});
check("unfinished recovery at termination accounted, no credit", () => {
  const sc = baseSc({ terminationMs: 3050 }); // replay 3000..3170
  const r = J.simulateR56(sc, "D3");
  assert.equal(r.unfinishedAtTermination, true);
  assert.ok(r.unresolved >= 1);
  assert.equal(r.missedCriticalMs,
    J.simulateR56(baseSc(), "D0").missedCriticalMs);
});
check("original lateness separate from downstream delay", () => {
  const r = J.simulateR56(baseSc(), "D3");
  assert.ok(r.originalCriticalLatenessMs > r.downstreamDelayMs);
});

/* --- D4 gaps: demonstrated only --- */
check("D4 absorbs only demonstrated gaps, never future gaps", () => {
  const gap = (demonstrated) => baseSc({ downstreamGaps: [
    { startMs: 200, durationMs: 170, demonstrated }] });
  const d3 = J.simulateR56(gap(true), "D3");
  const d4 = J.simulateR56(gap(true), "D4");
  const d4future = J.simulateR56(gap(false), "D4");
  assert.ok(d4.completionDelayMs < d3.completionDelayMs);
  assert.equal(d4future.completionDelayMs, d3.completionDelayMs);
});
check("D5 accel rates modelled, quality not assumed (labelled)", () => {
  for (const rate of [1.05, 1.1, 1.15]) {
    const r = J.simulateR56(baseSc(), "D5", rate);
    assert.equal(r.accelRate, rate);
    assert.ok(r.completionDelayMs <=
      J.simulateR56(baseSc(), "D3").completionDelayMs);
  }
  assert.match(mod, /NOT assumed/);
  assert.match(mod, /playbackRate/);
});
check("D1/D2 pause reference: delay grows with interruption", () => {
  const long = baseSc({ interruptions: [{ onsetMs: 1020, durationMs: 2500 }] });
  assert.ok(J.simulateR56(long, "D1").completionDelayMs > 300);
  assert.ok(J.simulateR56(long, "D3").completionDelayMs <= 300);
});

/* --- defect counters: fault injection --- */
check("defect counters real via fault injection", () => {
  const d = new J.R56Defects();
  assert.equal(d.total(), 0);
  assert.throws(() => d.noteProviderCall());
  assert.equal(d.providerCalls, 1);
  assert.throws(() => d.notePersistentPcm());
  assert.equal(d.persistentPcmWrites, 1);
  d.noteDestructiveReset("temporary-recovery");
  assert.equal(d.destructiveResetsInTempRecovery, 1);
  d.noteDestructiveReset("terminal-cancel");
  assert.equal(d.destructiveResetsInTempRecovery, 1);
  // unavailable-PCM blocked path increments blocked counter
  const d2 = new J.R56Defects();
  J.simulateR56(baseSc({ ringIntervals: [[0, 1019]] }), "D1", null, d2);
  assert.ok(d2.unavailablePcmBlocked >= 1);
  assert.equal(d2.unavailablePcmReplay, 0);
});
check("observer: exact attempt identity, stale/duplicate/ambiguous rejected", () => {
  const o = new J.PassiveDelayObserver(true);
  o.record({ kind: "scheduled", monoMs: 1, segmentId: "s1", attemptId: "a1" });
  assert.equal(o.ack("a1", "s1", true, 100), true);
  assert.equal(o.ack("a1", "s1", true, 100), false); // duplicate
  assert.equal(o.defects.duplicateAck, 1);
  assert.equal(o.ack("aX", "s1", true, 100), false); // stale
  assert.equal(o.defects.staleAck, 1);
  o.record({ kind: "scheduled", monoMs: 2, segmentId: "s2", attemptId: "a1" });
  assert.equal(o.defects.ambiguousAck, 1);
  // legit silence vs absent input
  o.record({ kind: "scheduled", monoMs: 3, segmentId: "s3", attemptId: "a3" });
  assert.equal(o.ack("a3", "s3", true, 0), true);
  o.record({ kind: "scheduled", monoMs: 4, segmentId: "s4", attemptId: "a4" });
  assert.equal(o.ack("a4", "s4", false, 0), false);
  assert.equal(o.snapshot().executedInterventions, 0);
  assert.equal(o.snapshot().retainedAudioBytes, 0);
});
check("observer bounded + disabled = no-op (flag-off)", () => {
  const o = new J.PassiveDelayObserver(true, 10);
  for (let i = 0; i < 50; i++) {
    o.record({ kind: "pcm-received", monoMs: i, nativeSamples: 480, nativeRate: 24000 });
  }
  assert.equal(o.snapshot().observations, 10);
  const off = new J.PassiveDelayObserver(false);
  off.record({ kind: "local-speech-onset", monoMs: 1 });
  assert.equal(off.snapshot().observations, 0);
  assert.equal(off.snapshot().potentialInterventions, 0);
  assert.equal(J.classifyStop("interrupt"), "temporary-recovery");
  assert.equal(J.classifyStop(null), "terminal-cancel");
});

/* --- flag-off guards in live code (grep) --- */
check("flag-off: hooks guarded, no destructive reset for recovery", () => {
  assert.match(live, /onDelayObservation\?:/);
  const emits = live.match(/onDelayObservation/g) || [];
  assert.ok(emits.length >= 5);
  // every emit site is inside a presence guard
  for (const m of live.matchAll(/callbacks\.onDelayObservation\?\.\(|callbacks\.onDelayObservation\(/g)) {
    const before = live.slice(Math.max(0, m.index - 200), m.index);
    assert.match(before, /if \(this\.opts\.callbacks\.onDelayObservation\)/);
  }
  assert.match(page, /onDelayObservation: readJtceFlag\(\)/);
  assert.match(page, /jtceDelayRef\.current/);
  assert.doesNotMatch(mod, /localStorage|indexedDB|fetch\(/);
});

/* --- evaluator: 400 scenarios, gates asserted --- */
const scenarios = J.generateScenarios(40, 0x5600);
check("evaluator: 400 scenarios, 10 categories x40, gaps 20/20", () => {
  assert.equal(scenarios.length, 400);
  for (const cat of J.R56_CATEGORIES) {
    assert.equal(scenarios.filter((s) => s.category === cat).length, 40, cat);
  }
  const gaps = scenarios.filter((s) => s.category === "gaps");
  assert.equal(gaps.filter((s) => s.downstreamGaps[0].demonstrated).length, 20);
  assert.equal(gaps.filter((s) => !s.downstreamGaps[0].demonstrated).length, 20);
  // deterministic
  const again = J.generateScenarios(40, 0x5600);
  assert.deepEqual(
    again.map((s) => [s.segmentMs, s.critical]),
    scenarios.map((s) => [s.segmentMs, s.critical]));
});
const defects = new J.R56Defects();
const summaries = {};
for (const c of ["D0", "D1", "D2", "D3", "D4", "ACOUSTIC"]) {
  summaries[c] = J.summarize(scenarios, c, null, defects);
}
for (const rate of J.R56.accelRates) {
  summaries[`D5@${rate}`] = J.summarize(scenarios, "D5", rate, defects);
}
summaries.D5 = summaries["D5@1.1"];
console.log(JSON.stringify(summaries, null, 1));

check("gates asserted: defects 0, endpoints, determinism 400/400", () => {
  assert.equal(defects.futureInfoAccess, 0);
  assert.equal(defects.unavailablePcmReplay, 0);
  assert.equal(defects.staleAck + defects.duplicateAck, 0);
  assert.equal(defects.unexplainedSampleLoss, 0);
  assert.equal(defects.providerCalls, 0);
  assert.equal(defects.persistentPcmWrites, 0);
  assert.equal(defects.flagOffBehaviorChanges, 0);
  assert.equal(defects.destructiveResetsInTempRecovery, 0);
  for (const c of ["D3", "D4", "D5"]) {
    assert.ok(summaries[c].decisionP95Ms <= 10, `${c} decision p95`);
    assert.ok(summaries[c].addedInitialP95Ms <= 50, `${c} initial p95`);
    assert.ok(summaries[c].downstreamP95Ms <= 300, `${c} downstream p95`);
    assert.ok(summaries[c].completionP95Ms <= 300, `${c} completion p95`);
  }
  // 400/400 deterministic: rerun identical
  const rerun = J.summarize(scenarios, "D4", null, new J.R56Defects());
  assert.equal(rerun.missedCriticalMs, summaries.D4.missedCriticalMs);
  assert.equal(rerun.completionP95Ms, summaries.D4.completionP95Ms);
  // clean calls do not conceal: conditional p95 reported
  assert.ok(summaries.D4.completionP95InterruptedMs >= 0);
  assert.equal(summaries.D0.cleanMissedMs, 0);
});
check("qualification measured honestly (asserted pass or expected-fail)", () => {
  for (const c of ["D3", "D4", "D5", "D1", "ACOUSTIC"]) {
    const q = J.qualify(summaries.D0, summaries[c], 0);
    console.log(`qualify ${c}: pass=${q.pass} rel=${q.relMissedCutPct.toFixed(1)}% ` +
      `abs=${q.absMissedCutPp.toFixed(2)}pp p95=${q.completionP95Ms} ${q.reasons.join("; ")}`);
    // Assert the gate object is internally consistent — a
    // failure must carry reasons, a pass must meet all bars.
    if (q.pass) {
      assert.ok(q.relMissedCutPct >= 20 && q.absMissedCutPp >= 3);
      assert.ok(q.completionP95Ms <= 300 && !q.cleanRegression);
    } else {
      assert.ok(q.reasons.length > 0);
    }
  }
  // D1 full pause must FAIL delay qualification (expected-fail)
  // D3/D4 currently FAIL qualification on relative cut
  // (eligibility-bound) — asserted expected-fail, not hidden.
  const q4 = J.qualify(summaries.D0, summaries.D4, 0);
  assert.equal(q4.pass, false);
  assert.ok(q4.relMissedCutPct < 20);
  assert.ok(q4.absMissedCutPp >= 3);
  assert.ok(q4.completionP95Ms <= 300);
  const q1 = J.qualify(summaries.D0, summaries.D1, 0);
  assert.equal(q1.pass, false);
  assert.ok(q1.completionP95Ms > 300);
});
check("acoustic vs offset SAME evaluator/inputs/measures", () => {
  // Same scenario set object, same summary shape.
  assert.deepEqual(Object.keys(summaries.ACOUSTIC).sort(),
    Object.keys(summaries.D3).sort());
  assert.equal(summaries.ACOUSTIC.scenarios, 400);
  assert.equal(summaries.ACOUSTIC.criticalMs, summaries.D3.criticalMs);
  assert.match(mod, /WITHDRAWN/);
});

/* --- >=50,000 randomized --- */
check("50,000 randomized scenarios: gates hold", () => {
  const R = J.rng56(0xbeef);
  const d = new J.R56Defects();
  let n = 0, missed0 = 0, missed4 = 0, maxDelay4 = 0;
  for (let batch = 0; batch < 125; batch++) {
    const scs = J.generateScenarios(40, Math.floor(R() * 1e9));
    for (const sc of scs) {
      n++;
      missed0 += J.simulateR56(sc, "D0", null, d).missedCriticalMs;
      const r4 = J.simulateR56(sc, "D4", null, d);
      missed4 += r4.missedCriticalMs;
      if (r4.completionDelayMs > maxDelay4) maxDelay4 = r4.completionDelayMs;
      assert.ok(r4.missedCriticalMs <= sc.critical[1] - sc.critical[0] + 1e-9);
      assert.ok(r4.cleanCriticalMs >= 0);
    }
  }
  assert.ok(n >= 50000, `n=${n}`);
  assert.equal(d.total(), 0);
  assert.ok(missed4 < missed0);
  assert.ok(maxDelay4 <= 300, `maxDelayD4=${maxDelay4}`);
  console.log(`randomized n=${n} missed D0=${Math.round(missed0)} ` +
    `D4=${Math.round(missed4)} maxDelayD4=${Math.round(maxDelay4)}`);
});

console.log(`\njtce-r56-delay: ${passed} checks passed`);
