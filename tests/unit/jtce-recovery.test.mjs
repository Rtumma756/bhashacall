/** JTCE-R5 controlled recovery comparison.
 * Synthetic deterministic fixtures only — no recovered-meaning,
 * superiority, or live claim. 200 scenarios x P0-P4 = 1000
 * executions on identical inputs; P5 logging-only separately;
 * randomized lifecycle >=30,000; p95 decision; 60-min soak. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-recovery");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce/index.ts", "--outDir", outDir,
  "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node10", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" });
const J = createRequire(import.meta.url)(join(outDir, "index.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const recoverySrc = readFileSync(join(ROOT, "lib/jtce/recovery.ts"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };
// mulberry32 seeded rng (deterministic fixtures)
const rng = (seed) => () => {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const seg = (id, over = {}) => ({ id, speakerId: "b", revisionId: `r-${id}`,
  arriveMs: 0, durationMs: 3000, positionVerified: true, ...over });
const intr = (id, over = {}) => ({ id, speakerId: "me", startMs: 1000,
  durationMs: 1200, kind: "interruption", ...over });

/* ---------- fixture generator: 200 scenarios ---------- */
function buildFixtures() {
  const out = [];
  const R = rng(0x525);
  const pick = (a) => a[Math.floor(R() * a.length)];
  const add = (cat, n, make) => {
    for (let i = 0; i < n; i++)
      out.push({ cat, scenario: make(i) });
  };
  add("clean", 15, (i) => ({ id: `clean-${i}`, listenerId: "me",
    segments: [seg("a", { durationMs: 1500 + i * 100 }),
      seg("b2", { arriveMs: 400, durationMs: 1200, tags: ["number"] })],
    interruptions: [] }));
  add("ack-vs-interruption", 20, (i) => ({ id: `ack-${i}`, listenerId: "me",
    segments: [seg("a", { tags: ["critical"] })],
    interruptions: [intr("i1", i < 10
      ? { kind: "ack", durationMs: 100 + i * 25 }       // <350 ack
      : { durationMs: 600 + i * 60 })] }));              // real interruption
  add("mid-word", 20, (i) => ({ id: `mid-${i}`, listenerId: "me",
    segments: [seg("a", { tags: ["critical"], boundaryReliable: true,
      alignment: pick(["explicit", "derived"]), replayable: true,
      phraseStartOffsetMs: 900 })],
    interruptions: [intr("i1", { durationMs: 800 + i * 50 })] }));
  add("repeated-phrase", 15, (i) => ({ id: `rep-${i}`, listenerId: "me",
    segments: [seg("a", { tags: ["condition"], boundaryReliable: true,
      alignment: "explicit", replayable: true,
      phraseStartOffsetMs: 900 + (i % 3) * 100 })],
    interruptions: [intr("i1", { durationMs: 900 + i * 40 })] }));
  add("simultaneous", 20, (i) => ({ id: `sim-${i}`, listenerId: "me",
    segments: [seg("a", { tags: ["critical"], boundaryReliable: true,
        alignment: "explicit", replayable: true, phraseStartOffsetMs: 900 }),
      seg("c1", { speakerId: "c", arriveMs: 300, durationMs: 1800 })],
    interruptions: [intr("i1", { durationMs: 700 + i * 30 }),
      intr("i2", { speakerId: "c", startMs: 2600, durationMs: 500 })] }));
  add("corrections", 20, (i) => {
    const kind = i < 10 ? "explicit" : i < 15 ? "suspected" : "deterministic";
    return { id: `cor-${i}`, listenerId: "me",
      segments: [seg("first", { durationMs: 2000 }),
        seg("orig", { arriveMs: 100, durationMs: 1500, tags: ["number"] }),
        seg("fix", { arriveMs: 500, durationMs: 1500, tags: ["number"],
          correction: { replacesId: "orig", kind,
            verified: kind !== "suspected",
            // last 3 deterministic corrections are WRONG (P4 harms)
            isTrue: i < 17 } })],
      interruptions: [] };
  });
  add("negation-numbers", 20, (i) => ({ id: `neg-${i}`, listenerId: "me",
    segments: [seg("a", { tags: [pick(["negation", "number", "date", "condition"])],
      boundaryReliable: true, alignment: "derived", replayable: true,
      phraseStartOffsetMs: 900 })],
    interruptions: [intr("i1", { durationMs: 1000 + i * 45 })] }));
  add("backlog", 20, (i) => {
    const segs = [];
    const n = 4 + (i % 5);
    for (let k = 0; k < n; k++)
      segs.push(seg(`s${k}`, { arriveMs: k * 50, durationMs: 1200,
        gapBeforeMs: 300, independent: k % 2 === 0,
        tags: k === n - 1 ? ["critical"] : undefined,
        duplicateOfConfirmedId: k === 1 ? "s0" : undefined }));
    return { id: `back-${i}`, listenerId: "me", segments: segs,
      interruptions: [] };
  });
  add("missing-boundary", 15, (i) => ({ id: `miss-${i}`, listenerId: "me",
    segments: [seg("a", { tags: ["critical"],
      boundaryReliable: i % 3 === 0, alignment: i % 3 === 1 ? "none" : undefined,
      replayable: i % 3 !== 2 })],
    interruptions: [intr("i1", { durationMs: 900 + i * 50 })] }));
  add("three-participant", 15, (i) => ({ id: `three-${i}`, listenerId: "me",
    segments: [seg("a", { tags: ["critical"], boundaryReliable: true,
        alignment: "explicit", replayable: true, phraseStartOffsetMs: 900 }),
      seg("c1", { speakerId: "c", arriveMs: 200, durationMs: 2000,
        tags: ["date"] })],
    interruptions: [intr("i1", { speakerId: "c", durationMs: 800 + i * 40 }),
      intr("i2", { startMs: 4200, durationMs: 700 })] }));
  add("drop-end", 10, (i) => ({ id: `end-${i}`, listenerId: "me",
    segments: [seg("a", { tags: ["critical"] }),
      seg("b2", { arriveMs: 100, durationMs: 2000 })],
    interruptions: [intr("i1", { durationMs: 900 })],
    ...(i % 2 ? { endAtMs: 1800 + i * 50 } : { dropAtMs: 1800 + i * 50 }) }));
  add("duplicate-stale", 10, (i) => ({ id: `stale-${i}`, listenerId: "me",
    segments: [seg("first", { durationMs: 1500 }),
      seg("old", { arriveMs: 100, durationMs: 1200, supersededById: "new" }),
      seg("new", { arriveMs: 400, durationMs: 1200, tags: ["number"] }),
      seg("dup", { arriveMs: 450, durationMs: 1000,
        duplicateOfConfirmedId: "first" }),
      seg("tail", { arriveMs: 500, durationMs: 1500 })],
    interruptions: [] }));
  return out;
}

const fixtures = buildFixtures();
const POLICIES = ["P0", "P1", "P2", "P3", "P4"];
const summary = {};
for (const p of POLICIES) summary[p] = { executions: 0, criticalTotal: 0,
  criticalFullyHeard: 0, heardMs: 0, duckedMs: 0, overlappedMs: 0,
  repeatedMs: 0, rewindMs: 0, addedDelayMs: 0, stalePlayed: 0,
  staleRenderedMs: 0, duplicateIdsRejected: 0, cancelled: 0,
  superseded: 0, suppressedDuplicates: 0, overflowUndelivered: 0,
  unresolvedExposed: 0, wrongCorrectionSupersededOriginal: 0,
  contradictionsPreserved: 0, criticalSuperseded: 0, uncertaintyFlags: 0 };
let p0Wins = 0, p4Harms = 0, noRecovery = 0, executions = 0;
const byCat = {};

check("200 fixtures x P0-P4 = 1000 executions, identical inputs, invariants", () => {
  assert.equal(fixtures.length, 200);
  const counts = {};
  for (const f of fixtures) counts[f.cat] = (counts[f.cat] ?? 0) + 1;
  assert.deepEqual(counts, { clean: 15, "ack-vs-interruption": 20,
    "mid-word": 20, "repeated-phrase": 15, simultaneous: 20,
    corrections: 20, "negation-numbers": 20, backlog: 20,
    "missing-boundary": 15, "three-participant": 15, "drop-end": 10,
    "duplicate-stale": 10 });
  for (const { cat, scenario } of fixtures) {
    const frozen = JSON.stringify(scenario);
    const results = {};
    for (const p of POLICIES) {
      const r = J.runRecovery(scenario, p);
      executions++;
      results[p] = r;
      assert.equal(r.inputFingerprint, J.scenarioFingerprint(scenario),
        "identical input fingerprint across policies");
      assert.equal(r.outcomes.length, scenario.segments.length,
        "every segment accounted, none silently discarded");
      assert.equal(r.metrics.decisionsRejected, 0);
      assert.equal(r.metrics.deferExecuted, 0);
      if (p !== "P0") assert.equal(r.metrics.stalePlayed, 0,
        "recovery policies never play stale/superseded");
      for (const o of r.outcomes) {
        assert.ok(o.heardMs <= o.durationMs + 0.001);
        if (o.state === "completed") assert.ok(o.fullyHeard,
          "completed implies fully heard; cancelled != completed");
        if (o.critical) assert.notEqual(o.state, "suppressed-duplicate",
          "critical/unknown never suppressed as duplicate");
      }
      const s = summary[p];
      s.executions++;
      for (const k of Object.keys(s)) if (k !== "executions")
        s[k] += r.metrics[k] ?? 0;
    }
    assert.equal(JSON.stringify(scenario), frozen, "input never mutated");
    // P0 wins: no policy hears more critical, and P0 delay <= all.
    const bestCrit = Math.max(...POLICIES.map((p) => results[p].metrics.criticalFullyHeard));
    if (results.P0.metrics.criticalFullyHeard === bestCrit &&
        POLICIES.every((p) => results.P0.metrics.addedDelayMs <=
          results[p].metrics.addedDelayMs)) p0Wins++;
    if (results.P4.metrics.wrongCorrectionSupersededOriginal > 0) p4Harms++;
    if (bestCrit < results.P0.metrics.criticalTotal) noRecovery++;
    byCat[cat] ??= Object.fromEntries(POLICIES.map((p) => [p, 0]));
    for (const p of POLICIES)
      byCat[cat][p] += results[p].metrics.criticalFullyHeard;
  }
  assert.equal(executions, 1000);
  assert.ok(p0Wins > 0, "fixtures include P0-wins cases");
  assert.ok(p4Harms > 0, "fixtures include P4-harms cases");
  assert.ok(noRecovery > 0, "fixtures include no-recovery cases");
  console.log("SUMMARY_JSON " + JSON.stringify(
    { summary, byCat, p0Wins, p4Harms, noRecovery, executions }));
});

check("policy semantics: duck not heard, ack continue, P3 recovers, P2 loses threshold", () => {
  const sc = { id: "x", listenerId: "me",
    segments: [seg("a", { tags: ["critical"], boundaryReliable: true,
      alignment: "explicit", replayable: true, phraseStartOffsetMs: 900 })],
    interruptions: [intr("i1", { durationMs: 1200 })] };
  const p1 = J.runRecovery(sc, "P1");
  assert.ok(p1.metrics.duckedMs > 0 && p1.metrics.criticalFullyHeard === 0,
    "ducked ranges tracked, NOT counted heard");
  assert.equal(J.runRecovery(sc, "P3").metrics.criticalFullyHeard, 1);
  assert.ok(J.runRecovery(sc, "P3").metrics.repeatedMs > 0,
    "intentional repetition logged separately");
  assert.equal(J.runRecovery(sc, "P2").metrics.criticalFullyHeard, 0);
  assert.equal(J.runRecovery(sc, "P0").metrics.addedDelayMs, 0);
  const ack = { ...sc, interruptions: [intr("i1", { kind: "ack", durationMs: 200 })] };
  for (const p of POLICIES)
    assert.equal(J.runRecovery(ack, p).metrics.addedDelayMs, 0,
      `${p}: ack<350 continues, no pause`);
  // uncertain position -> fallback + uncertainty, never guessed resume
  const unc = { ...sc, segments: [seg("a", { tags: ["critical"],
    positionVerified: false })] };
  const ru = J.runRecovery(unc, "P2");
  assert.ok(ru.metrics.uncertaintyFlags >= 1 && ru.metrics.pausedMs === 0);
  // P3 rewind >800 falls back to P2
  const far = { ...sc, segments: [seg("a", { tags: ["critical"],
    boundaryReliable: true, alignment: "explicit", replayable: true,
    phraseStartOffsetMs: 100 })] };
  assert.ok(J.runRecovery(far, "P3").metrics.p3FallbackP2 >= 1);
});

check("P4 restricted: suspected never supersedes, history preserved", () => {
  const mk = (kind, verified) => ({ id: "c", listenerId: "me",
    segments: [seg("first", { durationMs: 2000 }),
      seg("orig", { arriveMs: 100, durationMs: 1000, tags: ["number"] }),
      seg("fix", { arriveMs: 300, durationMs: 1000, tags: ["number"],
        correction: { replacesId: "orig", kind, verified, isTrue: true } })],
    interruptions: [] });
  assert.equal(J.runRecovery(mk("suspected", false), "P4").metrics.superseded, 0);
  assert.ok(J.runRecovery(mk("suspected", false), "P4")
    .metrics.contradictionsPreserved >= 1);
  assert.equal(J.runRecovery(mk("explicit", true), "P4").metrics.superseded, 1);
  assert.equal(J.runRecovery(mk("explicit", true), "P0").metrics.superseded, 0);
});

check("backlog bands + buffer cap overflow explicit", () => {
  assert.equal(J.backlogBand(800), "normal");
  assert.equal(J.backlogBand(801), "remove-gaps");
  assert.equal(J.backlogBand(1501), "prioritize-recovery");
  assert.equal(J.backlogBand(3001), "corrections-critical");
  assert.equal(J.backlogBand(5001), "overload");
  const segs = [seg("first", { durationMs: 1000 })];
  for (let k = 0; k < 20; k++)
    segs.push(seg(`s${k}`, { arriveMs: 10, durationMs: 1000,
      tags: k === 19 ? ["negation"] : undefined }));
  const r = J.runRecovery({ id: "ov", listenerId: "me", segments: segs,
    interruptions: [] }, "P2");
  assert.ok(r.metrics.overflowUndelivered > 0, "15s cap overflow explicit");
  assert.equal(r.outcomes.length, segs.length, "overflow preserved, not discarded");
  assert.ok(r.metrics.unresolvedExposed > 0);
  const byteCap = J.runRecovery({ id: "bc", listenerId: "me",
    segments: [seg("big", { durationMs: 100, bytes: 3_000_000 })],
    interruptions: [] }, "P2");
  assert.equal(byteCap.metrics.overflowUndelivered, 1,
    "single segment over byte ceiling overflows explicitly");
  const byteCap2 = J.runRecovery({ id: "bc2", listenerId: "me",
    segments: [seg("first", { durationMs: 1000 }),
      seg("a", { arriveMs: 10, durationMs: 5000, bytes: 1_500_000 }),
      seg("b2", { arriveMs: 20, durationMs: 100, bytes: 1_000_000 })],
    interruptions: [] }, "P2");
  assert.equal(byteCap2.metrics.overflowUndelivered, 1, "byte ceiling overflow");
});

check("gate: Preview+harness+explicit only; production ignores; P5 logging", () => {
  const base = { deployment: "preview", jtceFlag: true,
    testHarnessSession: true, explicitPolicy: "P2" };
  assert.equal(J.recoveryGate(base).active, true);
  assert.equal(J.recoveryGate({ ...base, deployment: "production" }).active, false);
  assert.equal(J.recoveryGate({ ...base, jtceFlag: false }).active, false);
  assert.equal(J.recoveryGate({ ...base, testHarnessSession: false }).active, false);
  assert.equal(J.recoveryGate({ ...base, explicitPolicy: null }).active, false);
  const p5 = J.recoveryGate({ ...base, explicitPolicy: "P5" });
  assert.ok(!p5.active && p5.loggingOnly);
  assert.deepEqual(J.parseRecoverySelection("?jtce=1&jtce-recovery=P3&jtce-harness=1"),
    { policy: "P3", harness: true });
  assert.equal(J.parseRecoverySelection("?jtce-recovery=bogus").policy, null);
  // active-preview refused without gate
  const sc = { id: "g", listenerId: "me", segments: [seg("a")], interruptions: [] };
  assert.throws(() => J.runRecovery(sc, "P2", { mode: "active-preview" }));
  const gate = J.recoveryGate(base);
  assert.ok(J.runRecovery(sc, "P2", { mode: "active-preview", gate }));
  // P5: decisions logged, zero executed, behaviour = P0
  const intrSc = { ...sc, interruptions: [intr("i1")] };
  const r5 = J.runRecovery(intrSc, "P5");
  assert.ok(r5.metrics.deferLogged > 0 && r5.metrics.deferExecuted === 0);
  assert.equal(r5.metrics.heardMs, J.runRecovery(intrSc, "P0").metrics.heardMs);
});

check("modes: shadow executes P0, cached replay diff 0, registry one policy/listener", () => {
  const sc = { id: "m", listenerId: "me",
    segments: [seg("a", { tags: ["critical"], boundaryReliable: true,
      alignment: "explicit", replayable: true, phraseStartOffsetMs: 900 })],
    interruptions: [intr("i1", { durationMs: 1200 })] };
  const shadow = J.runRecovery(sc, "P3", { mode: "shadow" });
  assert.equal(shadow.metrics.criticalFullyHeard,
    J.runRecovery(sc, "P0").metrics.criticalFullyHeard);
  assert.equal(shadow.shadowOf.criticalFullyHeard, 1);
  const recorded = J.runRecovery(sc, "P3");
  assert.equal(J.replayRecovery(sc, "P3", recorded).metricsDiff, 0);
  const reg = new J.RecoveryExecutorRegistry();
  assert.ok(reg.register("me", "P2"));
  assert.ok(!reg.register("me", "P3"), "never multiple active policies same listener");
  assert.ok(reg.register("other", "P3"));
});

check("executor validation rejects acceleration/cross-listener/stale resume", () => {
  const s = seg("a");
  const st = { listenerId: "me", segment: s, segmentSuperseded: false,
    segmentTerminal: false };
  const d = { policy: "P2", action: "pause-offset", listenerId: "me",
    segmentId: "a", atMs: 0, reason: "x", resumeOffsetMs: 100 };
  assert.equal(J.validateDecision(d, st), null);
  assert.equal(J.validateDecision({ ...d, playbackRate: 1.5 }, st),
    "playback-acceleration-forbidden");
  assert.equal(J.validateDecision({ ...d, listenerId: "other" }, st),
    "cross-participant-transfer");
  assert.equal(J.validateDecision(d, { ...st, segmentSuperseded: true }),
    "resume-stale-or-superseded");
  assert.equal(J.validateDecision({ ...d, policy: "P3",
    action: "phrase-replay", rewindMs: 900 }, st), "rewind-over-800");
  assert.equal(J.validateDecision({ ...d, action: "phrase-replay",
    rewindMs: 100 }, st), "action-not-allowed-for-p2");
});

check("P0 frozen fingerprint + flag-off facade zero recovery", () => {
  assert.equal(J.P0_FINGERPRINT, J.fnv1a(JSON.stringify(J.P0_BASELINE)));
  assert.ok(Object.isFrozen(J.P0_BASELINE));
  const off = new J.JtceObservable(false, { roomId: null });
  assert.equal(off.snapshot(), null);
  assert.equal(off.selectRecovery({ deployment: "preview", jtceFlag: true,
    testHarnessSession: true, explicitPolicy: "P2" }), null);
  assert.equal(off.recoverySnapshot(), null);
  const on = new J.JtceObservable(true, { roomId: null });
  assert.equal(on.selectRecovery({ deployment: "production", jtceFlag: true,
    testHarnessSession: true, explicitPolicy: "P2" }).active, false);
  assert.equal(on.runRecoveryHarness({ id: "x", listenerId: "me",
    segments: [seg("a")], interruptions: [] }), null);
  assert.ok(on.snapshot().recovery);
});

check("D1 stale: pause-resume + mid-play replacement never renders stale (P1-P5)", () => {
  const pauseStale = { id: "stale-pause", listenerId: "me", segments: [
      seg("old", { tags: ["critical"], boundaryReliable: true,
        alignment: "explicit", replayable: true, phraseStartOffsetMs: 900,
        supersededById: "new" }),
      seg("new", { arriveMs: 1800, durationMs: 1500, tags: ["number"] })],
    interruptions: [intr("i1", { durationMs: 1200 })] };
  for (const p of ["P2", "P3"]) {
    const r = J.runRecovery(pauseStale, p);
    const old = r.outcomes.find((o) => o.id === "old");
    assert.equal(old.state, "superseded", `${p}: stale paused segment dropped`);
    assert.equal(r.metrics.stalePlayed, 0);
    assert.equal(r.metrics.staleRenderedMs, 0);
    assert.equal(old.fullyHeard, false, "stale never counted critical-heard");
    assert.equal(r.metrics.criticalFullyHeard, 1, "only the replacement counts");
  }
  const midPlay = { id: "stale-play", listenerId: "me", segments: [
      seg("old", { tags: ["critical"], supersededById: "new" }),
      seg("new", { arriveMs: 500, durationMs: 1500, tags: ["number"] })],
    interruptions: [] };
  for (const p of ["P1", "P2", "P3", "P4", "P5"]) {
    const r = J.runRecovery(midPlay, p);
    const old = r.outcomes.find((o) => o.id === "old");
    assert.equal(old.state, "superseded", `${p}: mid-play stale stopped`);
    assert.equal(old.renderedMs, 500, `${p}: no stale portion rendered`);
    assert.equal(r.metrics.stalePlayed, 0);
    assert.equal(old.fullyHeard, false);
  }
  const p0 = J.runRecovery(midPlay, "P0");
  const old0 = p0.outcomes.find((o) => o.id === "old");
  assert.equal(p0.metrics.stalePlayed, 1, "P0 stale render counted honestly");
  assert.equal(old0.staleRenderedMs, 2500);
  assert.equal(old0.heardMs, 500, "stale portion not counted heard");
  assert.equal(old0.fullyHeard, false);
  assert.equal(p0.metrics.criticalFullyHeard, 1, "stale critical not heard");
});

check("D2 absent positionVerified is uncertain, never verified", () => {
  for (const pv of [false, undefined]) {
    const s = seg("a", { tags: ["critical"], boundaryReliable: true,
      alignment: "explicit", replayable: true, phraseStartOffsetMs: 900 });
    if (pv === undefined) delete s.positionVerified;
    else s.positionVerified = pv;
    for (const p of ["P2", "P3"]) {
      const r = J.runRecovery({ id: "u", listenerId: "me", segments: [s],
        interruptions: [intr("i1")] }, p);
      assert.ok(r.metrics.uncertaintyFlags >= 1, `${p} pv=${pv} uncertainty`);
      assert.equal(r.metrics.pausedMs, 0);
      assert.ok(!r.decisions.some((d) =>
        d.action === "pause-offset" || d.action === "phrase-replay"),
        `${p} pv=${pv}: unknown never treated verified`);
    }
  }
});

check("D3 executor validation: pairing/identity/offset/gain/correction", () => {
  const s = seg("a");
  const st = { listenerId: "me", segment: s, segmentSuperseded: false,
    segmentTerminal: false, segmentState: "playing", segmentArrived: true,
    offsetMs: 1500 };
  const phrase = { policy: "P3", action: "phrase-replay", listenerId: "me",
    segmentId: "a", atMs: 1500, reason: "x", resumeOffsetMs: 900,
    rewindMs: 600, playbackRate: 1 };
  assert.equal(J.validateDecision(phrase, st), null, "legit phrase-replay");
  const bad = [
    { ...phrase, resumeOffsetMs: 3000, rewindMs: 0 },       // skip-to-end
    { ...phrase, resumeOffsetMs: NaN },
    { ...phrase, rewindMs: NaN },
    { ...phrase, rewindMs: -500, resumeOffsetMs: 2900 },    // negative rewind
    { ...phrase, segmentId: "OTHER" },                      // wrong segment
    { ...phrase, playbackRate: NaN },
    { ...phrase, resumeOffsetMs: 1000, rewindMs: 600 },     // inconsistent
    { policy: "P1", action: "continue", listenerId: "me", segmentId: "a",
      atMs: 0, reason: "x", gain: 5, playbackRate: 1 },     // gain amplify
    { policy: "P1", action: "duck", listenerId: "me", segmentId: "a",
      atMs: 0, reason: "x", gain: NaN },
    { policy: "P0", action: "pause-offset", listenerId: "me", segmentId: "a",
      atMs: 0, reason: "x", resumeOffsetMs: 1500 },         // pause by P0
    { policy: "P4", action: "duck", listenerId: "me", segmentId: "a",
      atMs: 0, reason: "x", gain: 0.25 },                   // duck by P4
    { policy: "P0", action: "prioritize-correction", listenerId: "me",
      segmentId: "a", atMs: 0, reason: "x" },
    { policy: "P2", action: "defer-log", listenerId: "me", segmentId: "a",
      atMs: 0, reason: "x" },                               // defer by P2
    { policy: "P2", action: "pause-offset", listenerId: "me", segmentId: "a",
      atMs: 0, reason: "x", resumeOffsetMs: 2000 },         // skip ahead
  ];
  for (const d of bad)
    assert.notEqual(J.validateDecision(d, st), null,
      `rejected: ${d.policy}/${d.action} resume=${d.resumeOffsetMs}`);
  // Supersede validation with correction evidence.
  const fix = seg("fix", { correction: { replacesId: "a",
    kind: "suspected", verified: false } });
  const sup = { policy: "P4", action: "supersede-pending", listenerId: "me",
    segmentId: "fix", atMs: 0, reason: "x", replacesId: "a" };
  const supSt = { ...st, segmentState: "pending",
    correctionSegment: fix, correctionArrived: true };
  assert.notEqual(J.validateDecision(sup, supSt), null, "suspected rejected");
  assert.notEqual(J.validateDecision(sup,
    { ...supSt, segmentTerminal: true, segmentSuperseded: true }), null,
    "terminal/superseded target rejected");
  const fixOk = seg("fix", { correction: { replacesId: "a",
    kind: "explicit", verified: true } });
  assert.equal(J.validateDecision(sup,
    { ...supSt, correctionSegment: fixOk }), null, "legit supersede");
  // Cached-replay forcing a suspected supersede executes nothing.
  const sc = { id: "c", listenerId: "me", segments: [
      seg("first", { durationMs: 2000 }),
      seg("orig", { arriveMs: 100, durationMs: 1000, tags: ["negation"] }),
      seg("fix", { arriveMs: 300, durationMs: 1000, tags: ["number"],
        correction: { replacesId: "orig", kind: "suspected",
          verified: false, isTrue: false } })], interruptions: [] };
  const forced = J.runRecovery(sc, "P4", { mode: "cached-replay",
    replayDecisions: [{ ...sup, segmentId: "fix", replacesId: "orig",
      atMs: 300, reason: "forced" }] });
  assert.equal(forced.metrics.superseded, 0, "unsupported supersession = 0");
  assert.equal(forced.metrics.decisionsRejected, 1);
  assert.ok(forced.metrics.contradictionsPreserved >= 1);
  assert.equal(forced.metrics.executedActions, 0);
  // Replay-forced decision from the wrong policy also rejected.
  const wrongPolicy = J.runRecovery(sc, "P2", { mode: "cached-replay",
    replayDecisions: [{ ...sup, segmentId: "fix", replacesId: "orig",
      atMs: 300, reason: "forced" }] });
  assert.equal(wrongPolicy.metrics.superseded, 0);
  assert.equal(wrongPolicy.metrics.decisionsRejected, 1);
});

check("D4/D5 facade one-policy + gate enum + forged gate", () => {
  for (const pol of ["PX", "p2", ""]) {
    const g = J.recoveryGate({ deployment: "preview", jtceFlag: true,
      testHarnessSession: true, explicitPolicy: pol });
    assert.equal(g.active, false, `invalid policy ${pol} not active`);
    assert.equal(g.reason, "invalid-policy-selection");
  }
  const sc = { id: "f", listenerId: "me", segments: [seg("a")],
    interruptions: [] };
  assert.throws(() => J.runRecovery(sc, "P2", { mode: "active-preview",
    gate: { active: true, loggingOnly: false, policy: "P2",
      reason: "forged" } }), "forged gate refused");
  const realGate = J.recoveryGate({ deployment: "preview", jtceFlag: true,
    testHarnessSession: true, explicitPolicy: "P2" });
  assert.throws(() => J.runRecovery(sc, "P3", { mode: "active-preview",
    gate: { ...realGate, policy: "P3" } }), "tampered gate refused");
  const on = new J.JtceObservable(true, { roomId: null });
  const sel = (policy) => on.selectRecovery({ deployment: "preview",
    jtceFlag: true, testHarnessSession: true, explicitPolicy: policy });
  assert.equal(sel("P2").active, true);
  const g2 = sel("P3");
  assert.equal(g2.active, false, "second policy refused by facade");
  assert.equal(g2.reason, "recovery-policy-already-active:P2");
  assert.equal(on.recoverySnapshot().gate.policy, "P2");
  assert.equal(on.recoverySnapshot().registry.active.me, "P2");
  assert.equal(on.runRecoveryHarness(sc, "active-preview").policy, "P2",
    "harness runs the first policy only");
  assert.equal(sel("PX").active, false);
  assert.equal(on.runRecoveryHarness(sc, "active-preview").policy, "P2",
    "invalid selection does not displace active policy");
  on.selectRecovery({ deployment: "production", jtceFlag: true,
    testHarnessSession: true, explicitPolicy: "P4" });
  assert.equal(on.runRecoveryHarness(sc), null,
    "production selection blocks harness");
});

check("D6 P4 position-only + no-op supersessions rejected/preserved", () => {
  // Order proof via End: first(0-1000) A(1000-2000) fix(2000-3000);
  // at End 2500 A is completed and fix partial. Queue-jumping
  // fix ahead of A would invert that.
  const jump = { id: "jump", listenerId: "me", segments: [
      seg("first", { durationMs: 1000 }),
      seg("A", { arriveMs: 100, durationMs: 1000, tags: ["condition"] }),
      seg("orig", { arriveMs: 200, durationMs: 1000, tags: ["number"] }),
      seg("fix", { arriveMs: 300, durationMs: 1000, tags: ["number"],
        correction: { replacesId: "orig", kind: "explicit",
          verified: true, isTrue: true } })],
    interruptions: [], endAtMs: 2500 };
  const rj = J.runRecovery(jump, "P4");
  assert.equal(rj.outcomes.find((o) => o.id === "A").state, "completed");
  assert.equal(rj.outcomes.find((o) => o.id === "fix").state, "cancelled");
  assert.equal(rj.outcomes.find((o) => o.id === "orig").state, "superseded");
  const noop = (name, scenario) => {
    const r = J.runRecovery(scenario, "P4");
    assert.equal(r.metrics.superseded, 0, `${name}: nothing superseded`);
    assert.equal(r.metrics.decisionsRejected, 1, `${name}: logged rejected`);
    assert.ok(r.metrics.contradictionsPreserved >= 1,
      `${name}: contradiction preserved`);
    assert.equal(r.metrics.executedActions, 0, `${name}: not executed`);
    return r;
  };
  noop("correction-before-original", { id: "cb", listenerId: "me",
    segments: [seg("first", { durationMs: 3000 }),
      seg("fix", { arriveMs: 100, durationMs: 1000, tags: ["number"],
        correction: { replacesId: "orig", kind: "explicit",
          verified: true, isTrue: true } }),
      seg("orig", { arriveMs: 500, durationMs: 1000, tags: ["number"] })],
    interruptions: [] });
  noop("nonexistent-target", { id: "cn", listenerId: "me",
    segments: [seg("fix", { durationMs: 1000, tags: ["number"],
      correction: { replacesId: "ghost", kind: "explicit",
        verified: true } })], interruptions: [] });
  noop("pruned-target", { id: "cp", listenerId: "me",
    segments: [seg("orig", { durationMs: 1000, tags: ["number"] }),
      seg("long", { arriveMs: 100, durationMs: 8000 }),
      seg("fix", { arriveMs: 6000, durationMs: 1000, tags: ["number"],
        correction: { replacesId: "orig", kind: "explicit",
          verified: true, isTrue: true } })], interruptions: [] });
  const self = noop("self-replace", { id: "cs", listenerId: "me",
    segments: [seg("first", { durationMs: 1000 }),
      seg("fix", { arriveMs: 100, durationMs: 1000, tags: ["negation"],
        correction: { replacesId: "fix", kind: "explicit",
          verified: true } })], interruptions: [] });
  assert.equal(self.metrics.criticalFullyHeard, 1,
    "self-replacing critical segment is kept and heard");
});

check("D7 caps include playing segment; overload exposes unresolved", () => {
  const cap = J.runRecovery({ id: "cap", listenerId: "me", segments: [
      seg("first", { durationMs: 10000 }),
      seg("second", { arriveMs: 100, durationMs: 10000,
        tags: ["critical"] })], interruptions: [] }, "P2");
  assert.equal(cap.metrics.overflowUndelivered, 1,
    "10s playing + 10s pending exceeds 15s cap");
  const byteCap = J.runRecovery({ id: "capb", listenerId: "me", segments: [
      seg("first", { durationMs: 1000, bytes: 1900000 }),
      seg("second", { arriveMs: 100, durationMs: 1000, bytes: 1900000,
        tags: ["critical"] })], interruptions: [] }, "P2");
  assert.equal(byteCap.metrics.overflowUndelivered, 1,
    "byte ceiling includes playing segment");
  const segs = [];
  for (let k = 0; k < 6; k++)
    segs.push(seg(`s${k}`, { arriveMs: k * 10, durationMs: 1200,
      tags: k === 5 ? ["negation"] : undefined }));
  const ovl = J.runRecovery({ id: "ovl", listenerId: "me", segments: segs,
    interruptions: [] }, "P2");
  assert.ok(ovl.metrics.overloadEvents >= 1);
  assert.ok(ovl.metrics.unresolvedExposed >= 5,
    "overload backlog segments exposed unresolved");
});

check("D8 P1 duckUntil maxed, second interruption cannot release early", () => {
  const r = J.runRecovery({ id: "two", listenerId: "me",
    segments: [seg("a", { tags: ["critical"], durationMs: 6000 })],
    interruptions: [intr("i1", { startMs: 1000, durationMs: 3000 }),
      intr("i2", { speakerId: "c", startMs: 2000, durationMs: 200 })] },
    "P1");
  assert.equal(r.metrics.duckedMs, 3250, "duck held to first quiet-resume");
  assert.equal(r.metrics.heardMs, 2750, "overlapped/ducked not heard");
  assert.equal(r.metrics.criticalFullyHeard, 0);
});

check("lows: duplicate id counted, End unresolved, shadow P0, repeatedMs", () => {
  const dup = J.runRecovery({ id: "dupid", listenerId: "me",
    segments: [seg("a"), seg("a", { arriveMs: 100 })],
    interruptions: [] }, "P2");
  assert.equal(dup.outcomes.length, 2, "duplicate accounted, no throw");
  assert.equal(dup.metrics.duplicateIdsRejected, 1);
  assert.equal(dup.outcomes.filter(
    (o) => o.state === "rejected-duplicate").length, 1);
  const end = J.runRecovery({ id: "end", listenerId: "me", segments: [
      seg("a", { tags: ["critical"] }),
      seg("b2", { arriveMs: 100, durationMs: 2000 }),
      seg("future", { arriveMs: 9000, durationMs: 1000,
        tags: ["number"] })],
    interruptions: [intr("i1")], endAtMs: 1800 }, "P2");
  assert.equal(end.metrics.cancelled, 3, "future segment cancelled at End");
  assert.equal(end.metrics.unresolvedExposed, 3,
    "End unresolved includes not-yet-arrived");
  const sc = { id: "m", listenerId: "me",
    segments: [seg("a", { tags: ["critical"] })],
    interruptions: [intr("i1")] };
  const sh0 = J.runRecovery(sc, "P0", { mode: "shadow" });
  assert.ok(sh0.shadowOf, "shadow P0 carries shadowOf");
  assert.equal(sh0.shadowOf.criticalFullyHeard,
    sh0.metrics.criticalFullyHeard);
  const p3 = J.runRecovery({ id: "rep", listenerId: "me",
    segments: [seg("a", { tags: ["critical"], boundaryReliable: true,
      alignment: "explicit", replayable: true, phraseStartOffsetMs: 900 })],
    interruptions: [intr("i1", { durationMs: 1200 })] }, "P3");
  assert.equal(p3.metrics.repeatedMs, 100,
    "repeatedMs counts only already-heard re-render");
  assert.equal(p3.metrics.rewindMs, 600, "full rewind tracked separately");
  assert.equal(p3.metrics.addedDelayMs,
    p3.metrics.pausedMs + p3.metrics.rewindMs);
});

check("wiring pins: panel line, production hostname, no provider calls", () => {
  assert.ok(page.includes("Recovery (R5):"));
  assert.ok(page.includes('host === "bhashacall-one.vercel.app" ? "production"'));
  assert.ok(page.includes("parseRecoverySelection"));
  assert.ok(!/fetch\(|@google|genai|openai|groq/i.test(recoverySrc),
    "no new provider calls/inference in recovery engine");
});

check("randomized lifecycle >=30,000 iterations invariants", () => {
  const R = rng(0xabcdef);
  let iterations = 0, invariantChecks = 0;
  for (let iter = 0; iter < 30_000; iter++) {
    const nSeg = 1 + Math.floor(R() * 4);
    const segments = [];
    for (let k = 0; k < nSeg; k++) {
      segments.push(seg(`s${k}`, {
        speakerId: R() < 0.7 ? "b" : "c",
        arriveMs: Math.floor(R() * 600),
        durationMs: 400 + Math.floor(R() * 1200),
        tags: R() < 0.4 ? [["critical","negation","number","unknown"][Math.floor(R()*4)]] : undefined,
        boundaryReliable: R() < 0.5,
        alignment: R() < 0.5 ? "explicit" : "none",
        replayable: R() < 0.5,
        phraseStartOffsetMs: Math.floor(R() * 800),
        // true / false / absent(unknown) — absent must never
        // be treated as verified (D2).
        positionVerified: (() => { const v = R();
          return v < 0.6 ? true : v < 0.8 ? false : undefined; })(),
        independent: R() < 0.3,
        duplicateOfConfirmedId: k > 0 && R() < 0.15 ? "s0" : undefined,
        supersededById: k > 0 && R() < 0.15 ? `s${k - 1}` : undefined,
        correction: k > 0 && R() < 0.18 ? {
          replacesId: `s${Math.floor(R() * k)}`,
          kind: ["explicit", "deterministic", "suspected"][Math.floor(R() * 3)],
          verified: R() < 0.7, isTrue: R() < 0.8 } : undefined,
      }));
    }
    const interruptions = R() < 0.8 ? [intr("i1", {
      speakerId: R() < 0.5 ? "me" : "c",
      startMs: Math.floor(R() * 1000),
      durationMs: 100 + Math.floor(R() * 1500),
      kind: R() < 0.3 ? "ack" : "interruption" })] : [];
    const scenario = { id: `rnd-${iter}`, listenerId: "me", segments,
      interruptions, horizonMs: 6000,
      ...(R() < 0.1 ? { endAtMs: 500 + Math.floor(R() * 2000) } : {}) };
    const policy = POLICIES[Math.floor(R() * POLICIES.length)];
    const r = J.runRecovery(scenario, policy);
    iterations++;
    assert.equal(r.outcomes.length, nSeg); invariantChecks++;
    if (policy !== "P0") { assert.equal(r.metrics.stalePlayed, 0); invariantChecks++; }
    const segById = Object.fromEntries(segments.map((s) => [s.id, s]));
    for (const o of r.outcomes) {
      assert.ok(o.heardMs <= o.durationMs + 0.001); invariantChecks++;
      if (o.state === "completed") assert.ok(o.fullyHeard);
      if (o.critical) assert.notEqual(o.state, "suppressed-duplicate");
      if (o.staleRenderedMs > 0) assert.equal(o.fullyHeard, false);
      if (o.state === "superseded") {
        // Unsupported supersession executed must be 0.
        const legitStale = !!segById[o.id].supersededById && policy !== "P0";
        const legitP4 = policy === "P4" && segments.some((x) =>
          x.correction && x.correction.replacesId === o.id &&
          x.id !== o.id && x.correction.kind !== "suspected" &&
          x.correction.verified);
        assert.ok(legitStale || legitP4,
          `unsupported supersession ${policy} ${o.id}`);
        invariantChecks++;
      }
    }
    for (const d of r.decisions) {
      assert.equal(d.listenerId, "me"); invariantChecks++;
      if (d.action === "pause-offset" || d.action === "phrase-replay") {
        // Unknown/absent position evidence never verified (D2).
        assert.equal(segById[d.segmentId].positionVerified, true);
        invariantChecks++;
      }
    }
    assert.equal(r.metrics.deferExecuted, 0);
  }
  assert.ok(iterations >= 30_000);
  console.log(`randomized: ${iterations} iterations, ${invariantChecks} invariant checks`);
});

check("p95 decision latency <=5ms", () => {
  const ctx = { listenerId: "me",
    segment: seg("a", { boundaryReliable: true, alignment: "explicit",
      replayable: true, phraseStartOffsetMs: 900 }),
    offsetMs: 1500, interruption: intr("i1"), persistedMs: 500,
    segmentSuperseded: false };
  const times = [];
  for (let i = 0; i < 2000; i++) {
    const t0 = performance.now();
    for (const p of [...POLICIES, "P5"]) J.decideRecovery(p, ctx);
    times.push((performance.now() - t0) / 6);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)];
  console.log(`decision p95: ${p95.toFixed(4)}ms`);
  assert.ok(p95 <= 5);
});

check("60-min synthetic soak bounded memory/logs", () => {
  // Isolated child with --expose-gc so heap growth is retained
  // memory, not uncollected garbage from earlier checks.
  const script = `
    const J = require(${JSON.stringify(join(outDir, "index.js"))});
    const seg = (id, over={}) => ({ id, speakerId:"b", revisionId:"r-"+id,
      arriveMs:0, durationMs:3000, positionVerified:true, ...over });
    const segments = [];
    for (let k=0;k<1800;k++) segments.push(seg("s"+k,
      { arriveMs:k*2000, durationMs:1500,
        tags:k%10===0?["critical"]:undefined, boundaryReliable:true,
        alignment:"explicit", replayable:true, phraseStartOffsetMs:200 }));
    const interruptions = [];
    for (let k=0;k<360;k++) interruptions.push({ id:"i"+k, speakerId:"me",
      startMs:k*10000+500, durationMs:900, kind:"interruption" });
    global.gc();
    const before = process.memoryUsage().heapUsed;
    const r = J.runRecovery({ id:"soak", listenerId:"me", segments,
      interruptions, horizonMs:3700000 }, "P3");
    global.gc();
    console.log(JSON.stringify({ outcomes:r.outcomes.length,
      decisions:r.decisions.length, segmentsTotal:r.metrics.segmentsTotal,
      criticalFullyHeard:r.metrics.criticalFullyHeard,
      criticalTotal:r.metrics.criticalTotal,
      heapGrowthMb:(process.memoryUsage().heapUsed-before)/1e6 }));
  `;
  const out = execFileSync("node", ["--expose-gc", "-e", script],
    { cwd: ROOT, encoding: "utf8" });
  const soak = JSON.parse(out.trim().split("\n").pop());
  console.log(`soak: outcomes ${soak.outcomes} decisions ${soak.decisions} ` +
    `heap growth ~${soak.heapGrowthMb.toFixed(1)}MB critical ` +
    `${soak.criticalFullyHeard}/${soak.criticalTotal}`);
  assert.ok(soak.decisions <= J.R5.decisionLogCap);
  assert.ok(soak.outcomes <= J.R5.outcomeCap);
  assert.equal(soak.segmentsTotal, 1800);
  assert.ok(soak.heapGrowthMb < 25, "retained heap bounded");
});

console.log(`jtce-recovery: ${passed} checks passed, ${executions} fixture executions`);
