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
  repeatedMs: 0, addedDelayMs: 0, stalePlayed: 0, cancelled: 0,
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
  assert.equal(J.validateDecision({ ...d, action: "phrase-replay",
    rewindMs: 900 }, st), "rewind-over-800");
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
        positionVerified: R() < 0.8,
        independent: R() < 0.3,
        duplicateOfConfirmedId: k > 0 && R() < 0.15 ? "s0" : undefined,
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
    for (const o of r.outcomes) {
      assert.ok(o.heardMs <= o.durationMs + 0.001); invariantChecks++;
      if (o.state === "completed") assert.ok(o.fullyHeard);
      if (o.critical) assert.notEqual(o.state, "suppressed-duplicate");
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
