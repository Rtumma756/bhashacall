/** JTCE-R5.5 acoustic alignment research.
 * 300 deterministic seeded synthetic PCM fixtures (harmonic
 * speech-like envelopes). Synthetic = DSP correctness ONLY,
 * not real phrase accuracy, not recovered meaning.
 * Labels are evaluator-only: never passed to the analyzer. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-alignment");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce/index.ts", "--outDir", outDir,
  "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node10", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" });
const J = createRequire(import.meta.url)(join(outDir, "index.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const src = readFileSync(join(ROOT, "lib/jtce/alignment.ts"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };
const rng = (seed) => () => {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const p95 = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))];
};

/* ---------- synthetic PCM fixture generator ---------- */
// A phrase: harmonic stack, attack, sustain, energy decline
// + pitch declination at the end (unless flat). Gap = silence
// (+ optional noise). Labels = phrase-start offsets.
function synth({ sr = 16000, phrases, noiseRms = 0, seed = 1 }) {
  const R = rng(seed);
  const totalMs = phrases.reduce((a, p) => a + p.durMs + (p.gapAfterMs || 0), 0) + 200;
  const n = Math.round((totalMs / 1000) * sr);
  const pcm = new Float32Array(n);
  const labels = [];
  let tMs = 100; // leading quiet
  for (const ph of phrases) {
    labels.push(tMs);
    const start = Math.round((tMs / 1000) * sr);
    const len = Math.round((ph.durMs / 1000) * sr);
    const f0a = ph.f0Start ?? 165, f0b = ph.f0End ?? 120;
    let phase = 0;
    for (let i = 0; i < len; i++) {
      const frac = i / len;
      const f0 = f0a + (f0b - f0a) * frac;
      phase += (2 * Math.PI * f0) / sr;
      const attack = Math.min(1, i / (0.03 * sr));
      const decline = ph.flat ? 1
        : frac > 0.75 ? 1 - 0.65 * ((frac - 0.75) / 0.25) : 1;
      const amp = (ph.amp ?? 0.3) * attack * decline;
      pcm[start + i] = amp * (Math.sin(phase) +
        0.5 * Math.sin(2 * phase) + 0.25 * Math.sin(3 * phase)) / 1.75;
    }
    // intra-phrase gap (intra-word): silence carved mid-phrase
    if (ph.intraGapMs) {
      const gStart = start + Math.round((ph.durMs * 0.45 / 1000) * sr);
      const gLen = Math.round((ph.intraGapMs / 1000) * sr);
      for (let i = 0; i < gLen && gStart + i < n; i++) pcm[gStart + i] = 0;
    }
    tMs += ph.durMs + (ph.gapAfterMs || 0);
  }
  if (noiseRms > 0) {
    for (let i = 0; i < n; i++) pcm[i] += (R() * 2 - 1) * noiseRms * 1.732;
  }
  return { pcm, sr, labels, totalMs };
}

function buildFixtures() {
  const out = [];
  const R = rng(0x555);
  const pick = (a) => a[Math.floor(R() * a.length)];
  const add = (cat, n, make) => {
    for (let i = 0; i < n; i++) out.push({ cat, ...make(i) });
  };
  const twoPhrase = (over = {}) => synth({
    phrases: [
      { durMs: 800 + R() * 400, gapAfterMs: 200 + R() * 150 },
      { durMs: 800 + R() * 400 },
    ], seed: 1000 + out.length, ...over });
  add("clean", 30, () => twoPhrase());
  add("intra-word", 25, () => synth({ seed: 2000 + out.length, phrases: [
    { durMs: 1000, gapAfterMs: 220, intraGapMs: 30 + R() * 40 },
    { durMs: 900 }] }));
  add("numbers", 25, () => synth({ seed: 3000 + out.length, phrases: [
    ...Array.from({ length: 4 }, () => ({
      durMs: 180 + R() * 80, gapAfterMs: 100 + R() * 80,
      f0Start: 150, f0End: 145 })),
    { durMs: 900 }] }));
  add("negation", 25, (i) => ({ ...twoPhrase(),
    transcript: i % 2 ? "do not send it today" : "nahi bhejna hai" }));
  add("correction", 25, (i) => ({ ...twoPhrase(),
    transcript: i % 2 ? "sorry instead send the other one"
      : "actually the second address" }));
  add("pitch-energy", 25, (i) => synth({ seed: 4000 + out.length, phrases: [
    { durMs: 900, gapAfterMs: 120 + R() * 60,
      f0Start: i % 2 ? 190 : 140, f0End: i % 2 ? 110 : 138,
      flat: i % 2 === 0 },
    { durMs: 900, f0Start: i % 2 ? 185 : 140, f0End: 120 }] }));
  add("fast-slow", 20, (i) => i % 2
    ? synth({ seed: 5000 + out.length, phrases: [
        { durMs: 450 + R() * 150, gapAfterMs: 90 + R() * 50 },
        { durMs: 500 }] })
    : synth({ seed: 5100 + out.length, phrases: [
        { durMs: 1500 + R() * 500, gapAfterMs: 300 },
        { durMs: 1600 }] }));
  add("noise", 20, () => twoPhrase({ noiseRms: 0.006 + R() * 0.009 }));
  add("chunk-frag", 25, () => ({ ...twoPhrase(), chunked: true }));
  add("sample-rate", 20, (i) => synth({
    sr: pick([16000, 24000, 44100, 48000]), seed: 6000 + out.length,
    phrases: [{ durMs: 900, gapAfterMs: 220 }, { durMs: 900 }] }));
  add("interruption", 25, () => {
    const f = twoPhrase();
    return { ...f, interruptionMs: f.labels[1] + 450 };
  });
  add("transcript-missing-misleading", 20, (i) => ({ ...twoPhrase(),
    transcript: [null, "", "the meeting is moved.", "send five boxes.",
      "hello there friend"][i % 5] }));
  add("discontinuity-stale", 15, () => ({ ...twoPhrase(), discontinuity: true }));
  return out;
}
const fixtures = buildFixtures();
assert.equal(fixtures.length, 300, "exactly 300 fixtures");

function runAnalyzer(variant, fx, opts) {
  const a = new J.AlignmentAnalyzer(variant, opts);
  const meta = { streamId: "s1", revisionId: "r1", sampleRate: fx.sr };
  const t0 = performance.now();
  let cands = [];
  if (fx.chunked) {
    const R = rng(42);
    let off = 0;
    while (off < fx.pcm.length) {
      const len = 100 + Math.floor(R() * 5000);
      cands.push(...a.pushPcm(fx.pcm.subarray(off, off + len), meta));
      off += len;
    }
  } else if (fx.discontinuity) {
    const half = Math.floor(fx.pcm.length / 2);
    a.pushPcm(fx.pcm.subarray(0, half), meta);
    cands = a.pushPcm(fx.pcm.subarray(half),
      { ...meta, revisionId: "r2", discontinuity: true });
  } else {
    cands = a.pushPcm(fx.pcm, meta);
  }
  const elapsedMs = performance.now() - t0;
  return { analyzer: a, cands, elapsedMs };
}

const ctxFor = (fx, cand, over = {}) => ({
  streamId: "s1", revisionId: fx.discontinuity ? "r2" : "r1",
  audioAvailableFromMs: 0, audioAvailableToMs: fx.totalMs,
  renderingPositionMs: cand.offsetMs + 400,
  interruptionMs: cand.offsetMs + 400,
  transcript: fx.transcript ?? null, ...over,
});

function evaluateVariant(variant, opts) {
  let tp = 0, fp = 0, fn = 0;
  let accTp = 0, accFp = 0, eligible = 0, accepted = 0;
  let vetoed = 0, confirmed = 0, unaccounted = 0;
  const frameOverheads = [];
  const perCat = {};
  for (const fx of fixtures) {
    const { analyzer, cands, elapsedMs } = runAnalyzer(variant, fx, opts);
    const frames = analyzer.snapshot().framesProcessed;
    if (frames) frameOverheads.push(elapsedMs / frames);
    // discontinuity fixtures: labels from before the break are
    // stale by design; score only post-break reality (no
    // candidate may match a pre-break label).
    // Discontinuity fixtures start a new epoch/timeline;
    // precision/recall against pre-break labels is meaningless.
    // Stale reuse is asserted in the stale check instead.
    const labels = fx.discontinuity ? [] : fx.labels;
    const score = fx.discontinuity
      ? { truePositives: 0, falsePositives: 0, falseNegatives: 0 }
      : J.scoreBoundaries(cands.map((c) => c.offsetMs), labels);
    if (fx.discontinuity) {
      assert.ok(cands.every((c) => c.epoch > 1), "post-break epoch");
    }
    tp += score.truePositives; fp += score.falsePositives;
    fn += score.falseNegatives;
    perCat[fx.cat] ??= { tp: 0, fp: 0, fn: 0, accTp: 0, eligible: 0 };
    perCat[fx.cat].tp += score.truePositives;
    perCat[fx.cat].fp += score.falsePositives;
    perCat[fx.cat].fn += score.falseNegatives;
    const elig = fx.discontinuity ? 0 : Math.max(0, fx.labels.length - 1);
    eligible += elig; perCat[fx.cat].eligible += elig;
    for (const cand of cands) {
      assert.equal(cand.semanticConfidence, null);
      const d = J.evaluateAlignmentCandidate(cand, ctxFor(fx, cand));
      if (!d.accepted && d.reasons.length === 0) unaccounted++;
      assert.equal(d.fallbackPolicy, "P0");
      if (d.transcriptVetoed) vetoed++;
      if (d.transcriptConfirmed) confirmed++;
      if (d.accepted) {
        accepted++;
        const isTrue = labels.some(
          (l) => Math.abs(l - cand.offsetMs) <= 60 && l > labels[0]);
        if (isTrue) { accTp++; perCat[fx.cat].accTp++; } else accFp++;
      }
    }
  }
  return {
    variant, tp, fp, fn,
    precision: tp / Math.max(1, tp + fp),
    recall: tp / Math.max(1, tp + fn),
    accepted, accTp, accFp,
    acceptedPrecision: accTp / Math.max(1, accTp + accFp),
    coverage: accTp / Math.max(1, eligible),
    eligible, vetoed, confirmed, unaccounted,
    overheadP95MsPerFrame: p95(frameOverheads),
    perCat,
  };
}

const results = {};
check("300 fixtures across 13 categories", () => {
  const cats = {};
  for (const f of fixtures) cats[f.cat] = (cats[f.cat] || 0) + 1;
  assert.deepEqual(cats, {
    clean: 30, "intra-word": 25, numbers: 25, negation: 25,
    correction: 25, "pitch-energy": 25, "fast-slow": 20,
    noise: 20, "chunk-frag": 25, "sample-rate": 20,
    interruption: 25, "transcript-missing-misleading": 20,
    "discontinuity-stale": 15,
  });
});

for (const v of ["C2-A", "C2-B", "C2-C"]) {
  results[v] = evaluateVariant(v);
  const r = results[v];
  console.log(`${v}: precision ${(r.precision * 100).toFixed(1)}% ` +
    `recall ${(r.recall * 100).toFixed(1)}% accepted-precision ` +
    `${(r.acceptedPrecision * 100).toFixed(1)}% coverage ` +
    `${(r.coverage * 100).toFixed(1)}% (${r.accTp}/${r.eligible}) ` +
    `vetoed ${r.vetoed} confirmed ${r.confirmed} ` +
    `overhead-p95 ${r.overheadP95MsPerFrame.toFixed(3)}ms/frame`);
}

check("acoustic gates: precision>=90% recall>=50% overhead p95<=10ms", () => {
  for (const v of ["C2-A", "C2-B", "C2-C"]) {
    assert.ok(results[v].precision >= 0.9, `${v} precision ${results[v].precision}`);
    assert.ok(results[v].recall >= 0.5, `${v} recall ${results[v].recall}`);
    assert.ok(results[v].overheadP95MsPerFrame <= 10);
    assert.equal(results[v].unaccounted, 0);
  }
});

check("prosody gate: C2-B precision>=93% recall>=55% overhead<=15ms", () => {
  assert.ok(results["C2-B"].precision >= 0.93);
  assert.ok(results["C2-B"].recall >= 0.55);
  assert.ok(results["C2-B"].overheadP95MsPerFrame <= 15);
});

check("confidence-gated: accepted precision>=97% coverage>=25%", () => {
  for (const v of ["C2-A", "C2-B", "C2-C"]) {
    assert.ok(results[v].acceptedPrecision >= 0.97,
      `${v} ${results[v].acceptedPrecision}`);
    assert.ok(results[v].coverage >= 0.25, `${v} ${results[v].coverage}`);
  }
});

check("transcript veto: hazards vetoed, never invents timing/candidate", () => {
  assert.ok(results["C2-C"].vetoed >= 40,
    `vetoed ${results["C2-C"].vetoed}`);
  // silence + transcript => zero candidates (no invention)
  const a = new J.AlignmentAnalyzer("C2-C");
  const cands = a.pushPcm(new Float32Array(16000),
    { streamId: "s", revisionId: "r", sampleRate: 16000 });
  assert.equal(cands.length, 0);
  // evaluate never moves offset
  const fx = fixtures.find((f) => f.cat === "clean");
  const { cands: cs } = runAnalyzer("C2-C", fx);
  const cand = cs[cs.length - 1];
  const before = cand.offsetMs;
  J.evaluateAlignmentCandidate(cand, ctxFor(fx, cand,
    { transcript: "send five boxes." }));
  assert.equal(cand.offsetMs, before);
  // hazard analysis
  assert.ok(J.analyzeTranscriptHazard("send 5 boxes").hasNumber);
  assert.ok(J.analyzeTranscriptHazard("do not send").hasNegation);
  assert.ok(J.analyzeTranscriptHazard("sorry instead").hasCorrection);
  assert.ok(!J.analyzeTranscriptHazard("the meeting moved").hazard);
});

check("ablation: each prosody/acoustic feature measured", () => {
  const base = results["C2-B"];
  const rows = {};
  for (const feat of ["quiet", "decline", "restart", "snr", "zcr",
    "spectral", "pitch", "short-burst-penalty"]) {
    const r = evaluateVariant("C2-B", { ablate: [feat] });
    rows[feat] = {
      precision: +r.precision.toFixed(4), recall: +r.recall.toFixed(4),
      coverage: +r.coverage.toFixed(4),
    };
    console.log(`ablate ${feat}: precision ${rows[feat].precision} ` +
      `recall ${rows[feat].recall} coverage ${rows[feat].coverage}`);
  }
  // Removing quiet or pitch must not IMPROVE coverage beyond
  // base by >5pp (features are load-bearing or neutral).
  assert.ok(rows.quiet.coverage <= base.coverage + 0.05);
  assert.ok(rows.pitch.coverage <= base.coverage + 0.05);
});

check("chunk invariance within 1 frame (metamorphic)", () => {
  const R = rng(777);
  for (let trial = 0; trial < 60; trial++) {
    const fx = fixtures[Math.floor(R() * 200)];
    if (fx.discontinuity) continue;
    const whole = runAnalyzer("C2-B", { ...fx, chunked: false }).cands
      .map((c) => c.offsetMs);
    const a = new J.AlignmentAnalyzer("C2-B");
    const meta = { streamId: "s1", revisionId: "r1", sampleRate: fx.sr };
    const chunked = [];
    let off = 0;
    while (off < fx.pcm.length) {
      const len = 1 + Math.floor(R() * 3000);
      chunked.push(...a.pushPcm(fx.pcm.subarray(off, off + len), meta)
        .map((c) => c.offsetMs));
      off += len;
    }
    assert.equal(chunked.length, whole.length, `trial ${trial} count`);
    chunked.forEach((o, i) =>
      assert.ok(Math.abs(o - whole[i]) <= 10, `trial ${trial} offset`));
  }
});

check("gate matrix: production ignores, flag/harness/selection required", () => {
  const g = (over) => J.alignmentGate({
    deployment: "preview", jtceFlag: true, harness: true,
    selection: "C2-B", ...over });
  assert.ok(g({}).active);
  assert.equal(g({ deployment: "production" }).reason,
    "production-ignores-overrides");
  assert.ok(!g({ deployment: "local" }).active);
  assert.ok(!g({ jtceFlag: false }).active);
  assert.ok(!g({ harness: false }).active);
  assert.ok(!g({ selection: null }).active);
  assert.ok(!g({ selection: "C2-Z" }).active);
  assert.ok(!g({ selection: "c2-b" }).active);
  // forged gate refused
  assert.equal(J.revalidateAlignmentGate(
    { ...g({ deployment: "production" }), active: true }), null);
  assert.deepEqual(J.parseAlignmentQuery("?jtce=1&jtce-alignment=C2-C&jtce-harness=1"),
    { variant: "C2-C", harness: true });
  assert.deepEqual(J.parseAlignmentQuery("?jtce-alignment=bogus"),
    { variant: null, harness: false });
});

check("eligibility: every hard check falls back to P0 with reason", () => {
  const fx = fixtures.find((f) => f.cat === "clean");
  const { cands } = runAnalyzer("C2-B", fx);
  const cand = cands[cands.length - 1];
  const good = J.evaluateAlignmentCandidate(cand, ctxFor(fx, cand));
  assert.ok(good.accepted, JSON.stringify(good));
  const cases = [
    [{ streamId: "other" }, "wrong-stream"],
    [{ revisionId: "other" }, "wrong-revision"],
    [{ audioAvailableFromMs: null }, "audio-unavailable"],
    [{ audioAvailableToMs: cand.offsetMs }, "audio-unavailable"],
    [{ renderingPositionMs: null }, "rendering-position-not-established"],
    [{ interruptionMs: cand.offsetMs + 801 }, "rewind-over-800ms"],
    [{ interruptionMs: cand.offsetMs - 1 }, "rewind-negative-or-invalid"],
    [{ hazardTags: ["number"] }, "critical-hazard-tag"],
    [{ terminal: true }, "terminal"],
    [{ backgrounded: true }, "backgrounded"],
    [{ workerLagging: true }, "worker-lagging"],
  ];
  for (const [over, reason] of cases) {
    const d = J.evaluateAlignmentCandidate(cand, ctxFor(fx, cand, over));
    assert.ok(!d.accepted && d.reasons.includes(reason),
      `${reason}: ${JSON.stringify(d.reasons)}`);
    assert.equal(d.fallbackPolicy, "P0");
    assert.equal(d.semanticConfidence, null);
  }
  // fallback decision latency p95 <= 5ms
  const times = [];
  for (let i = 0; i < 2000; i++) {
    const t0 = performance.now();
    J.evaluateAlignmentCandidate(cand, ctxFor(fx, cand));
    times.push(performance.now() - t0);
  }
  assert.ok(p95(times) <= 5, `fallback p95 ${p95(times)}`);
  console.log(`fallback decision p95 ${p95(times).toFixed(3)}ms`);
});

check("stale/discontinuity/background: candidates dropped, reuse 0", () => {
  const fx = fixtures.find((f) => f.cat === "clean");
  const a = new J.AlignmentAnalyzer("C2-B");
  const meta = { streamId: "s1", revisionId: "r1", sampleRate: fx.sr };
  a.pushPcm(fx.pcm, meta);
  assert.ok(a.candidatesList().length > 0);
  a.pushPcm(fx.pcm, { ...meta, backgrounded: true });
  assert.equal(a.candidatesList().length, 0);
  assert.ok(a.snapshot().invalidated);
  const b = new J.AlignmentAnalyzer("C2-B");
  b.pushPcm(fx.pcm, meta);
  const before = b.candidatesList().length;
  b.pushPcm(fx.pcm, { ...meta, revisionId: "r2" });
  // identity change resets; only new-revision candidates remain
  assert.ok(b.candidatesList().every((c) => c.revisionId === "r2"));
  assert.ok(before > 0);
  assert.ok(b.snapshot().rawAudioRetainedBytes <= 1280);
  assert.equal(b.snapshot().providerCalls, 0);
});

check("bounded queue: overflow/lag disables, reset clears, no SAB", () => {
  const q = new J.BoundedAlignmentQueue(4);
  for (let i = 0; i < 4; i++) assert.ok(q.enqueue(i, 1000));
  assert.ok(!q.enqueue(99, 1000));
  assert.ok(q.disabled && q.disableReason === "queue-overflow");
  const q2 = new J.BoundedAlignmentQueue(64);
  q2.enqueue("x", 0);
  assert.deepEqual(q2.drain(1, 300), []);
  assert.ok(q2.disabled && q2.disableReason === "worker-lag");
  const q3 = new J.BoundedAlignmentQueue(64);
  q3.enqueue("a", 0); q3.enqueue("b", 0);
  assert.deepEqual(q3.drain(2, 10), ["a", "b"]);
  q3.enqueue("c", 0); q3.reset("discontinuity");
  assert.equal(q3.size, 0);
  assert.ok(!src.includes("new SharedArrayBuffer"));
  assert.ok(J.ALIGNMENT_TAP_WORKLET.includes("registerProcessor"));
});

check("facade flag-off: no analyzer, selection refused, snapshot null", () => {
  const off = new J.JtceObservable(false, {});
  assert.equal(off.selectAlignment({
    deployment: "preview", jtceFlag: true, harness: true,
    selection: "C2-B" }), null);
  assert.equal(off.alignmentSnapshot(), null);
  assert.equal(off.runAlignmentHarness([], {
    streamId: "s", revisionId: "r", sampleRate: 16000 }), null);
  const on = new J.JtceObservable(true, {});
  const gate = on.selectAlignment({
    deployment: "production", jtceFlag: true, harness: true,
    selection: "C2-B" });
  assert.ok(!gate.active);
  assert.equal(on.alignmentSnapshot().analyzer, null);
  const on2 = new J.JtceObservable(true, {});
  assert.ok(on2.selectAlignment({
    deployment: "preview", jtceFlag: true, harness: true,
    selection: "C2-A" }).active);
  // first accepted wins
  const second = on2.selectAlignment({
    deployment: "preview", jtceFlag: true, harness: true,
    selection: "C2-C" });
  assert.ok(!second.active &&
    second.reason === "alignment-variant-already-active:C2-A");
  const fx = fixtures[0];
  const cands = on2.runAlignmentHarness([fx.pcm],
    { streamId: "s1", revisionId: "r1", sampleRate: fx.sr });
  assert.ok(cands.length > 0);
  assert.ok(page.includes("Alignment (R5.5)"));
  assert.ok(page.includes("parseAlignmentQuery"));
});

check("label leakage 0 + unsupported claims 0 (source pins)", () => {
  const analyzerSrc = src.split("scoring helpers")[0];
  assert.ok(!/label/i.test(analyzerSrc),
    "analyzer source must not reference evaluator labels");
  assert.ok(src.includes("semanticConfidence: null"));
  assert.ok(!/fetch\(|https?:\/\//.test(src), "no provider calls");
  assert.equal(J.R55.fallbackPolicy, "P0");
  assert.equal(J.R55.comparatorPolicy, "P2");
  assert.equal(J.R55.addedBufferingMs, 0);
  assert.equal(J.R55.maxRewindMs, 800);
});

check("randomized >=30k eligibility invariants", () => {
  const R = rng(0x999);
  const fx = fixtures[0];
  const { cands } = runAnalyzer("C2-C", fx);
  const base = cands[cands.length - 1];
  let checks = 0, accepted = 0;
  for (let i = 0; i < 30000; i++) {
    const cand = { ...base,
      streamId: R() < 0.8 ? "s1" : "sx",
      revisionId: R() < 0.8 ? "r1" : "rx",
      acousticConfidence: R(),
      features: { ...base.features, shortBurstHazard: R() < 0.2 } };
    const ctx = {
      streamId: "s1", revisionId: "r1",
      audioAvailableFromMs: R() < 0.9 ? 0 : null,
      audioAvailableToMs: R() < 0.9 ? fx.totalMs : null,
      renderingPositionMs: R() < 0.9 ? cand.offsetMs + 400 : null,
      interruptionMs: cand.offsetMs + Math.floor(R() * 1200) - 100,
      hazardTags: R() < 0.1 ? ["number"] : [],
      transcript: [null, "send five", "moved.", "hello"][Math.floor(R() * 4)],
      terminal: R() < 0.05, backgrounded: R() < 0.05,
      workerLagging: R() < 0.05,
    };
    const d = J.evaluateAlignmentCandidate(cand, ctx);
    checks++;
    if (d.accepted) {
      accepted++;
      assert.equal(cand.streamId, "s1");
      assert.equal(cand.revisionId, "r1");
      assert.ok(d.rewindMs >= 0 && d.rewindMs <= 800);
      assert.ok(!cand.features.shortBurstHazard || d.transcriptConfirmed);
      assert.ok(!ctx.hazardTags.length && !ctx.terminal &&
        !ctx.backgrounded && !ctx.workerLagging);
      assert.equal(d.reasons.length, 0);
    } else {
      assert.ok(d.reasons.length > 0);
      assert.equal(d.fallbackPolicy, "P0");
    }
    assert.equal(d.semanticConfidence, null);
  }
  console.log(`randomized ${checks} iterations, accepted ${accepted}`);
  assert.ok(checks >= 30000);
});

check("recovery simulation vs P0 (interruption fixtures + projection)", () => {
  // Direct: interruption 450ms into phrase 2. P0 recovers 0
  // of these interrupted critical phrases by construction of
  // the submodel; C2 recovers when an accepted candidate sits
  // at the phrase start within 800ms rewind.
  let opp = 0, recoveredB = 0, recoveredC = 0;
  for (const fx of fixtures.filter((f) => f.cat === "interruption")) {
    opp++;
    for (const [variant, bump] of [["C2-B", () => recoveredB++],
      ["C2-C", () => recoveredC++]]) {
      const { cands } = runAnalyzer(variant, fx);
      const cand = cands.find(
        (c) => Math.abs(c.offsetMs - fx.labels[1]) <= 60);
      if (cand) {
        const d = J.evaluateAlignmentCandidate(cand, ctxFor(fx, cand,
          { interruptionMs: fx.interruptionMs,
            renderingPositionMs: fx.interruptionMs }));
        if (d.accepted) bump();
      }
    }
  }
  console.log(`interruption opportunities ${opp}: C2-B recovered ` +
    `${recoveredB}, C2-C recovered ${recoveredC}, P0 recovered 0 (submodel)`);
  assert.ok(recoveredB / opp >= 0.5);
  // Projection onto R5 denominator (labelled projection only):
  // P0 85/235, fixture-P3 ceiling 138/235. Coverage of true
  // boundaries maps linearly as a planning estimate.
  const cov = results["C2-B"].coverage;
  const projected = Math.round(85 + cov * (138 - 85));
  console.log(`projection vs 235: P0 85, R5.5 threshold 115, ` +
    `R6 130, fixture P3 138; C2-B coverage ${(cov * 100).toFixed(1)}% ` +
    `-> projected ${projected} (projection, not a claim)`);
});

check("60-min synthetic soak: bounded history/candidates, no raw retention", () => {
  const fx = synth({ seed: 4242, phrases: [
    { durMs: 900, gapAfterMs: 300 }, { durMs: 900 }] });
  const a = new J.AlignmentAnalyzer("C2-A");
  const meta = { streamId: "soak", revisionId: "r1", sampleRate: 16000 };
  const heapBefore = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  // 60 minutes of audio: repeat the ~2.3s fixture pattern.
  const reps = Math.ceil((60 * 60 * 1000) / fx.totalMs);
  for (let i = 0; i < reps; i++) a.pushPcm(fx.pcm, meta);
  const elapsed = performance.now() - t0;
  const snap = a.snapshot();
  console.log(`soak ${reps} reps (~60min audio) in ${elapsed.toFixed(0)}ms, ` +
    `frames ${snap.framesProcessed}, candidates retained ` +
    `${snap.candidatesRetained}, history ${snap.featureHistoryFrames}, ` +
    `heap delta ${((process.memoryUsage().heapUsed - heapBefore) / 1048576).toFixed(1)}MB`);
  assert.ok(snap.featureHistoryFrames <= 300);
  assert.ok(snap.candidatesRetained <= J.R55.candidateCap);
  assert.ok(snap.rawAudioRetainedBytes <= 1280, `pending tail ${snap.rawAudioRetainedBytes}`);
  assert.equal(snap.providerCalls, 0);
});

check("worklet quantum stats overhead (controlled)", () => {
  const quantum = new Float32Array(128).map((_, i) => 0.2 * Math.sin(i / 5));
  const times = [];
  for (let i = 0; i < 5000; i++) {
    const t0 = performance.now();
    J.computeFrameStats(quantum, 48000, i * 2.67, 0.004, false);
    times.push(performance.now() - t0);
  }
  // 128 frames @48kHz = 2.67ms budget; overruns must be 0.
  const overruns = times.filter((t) => t > 2.67).length;
  console.log(`worklet quantum p95 ${p95(times).toFixed(3)}ms overruns ${overruns}`);
  assert.equal(overruns, 0);
});

console.log(`\njtce-alignment: ${passed} checks passed`);
console.log(JSON.stringify({
  "C2-A": { precision: results["C2-A"].precision, recall: results["C2-A"].recall,
    acceptedPrecision: results["C2-A"].acceptedPrecision,
    coverage: results["C2-A"].coverage },
  "C2-B": { precision: results["C2-B"].precision, recall: results["C2-B"].recall,
    acceptedPrecision: results["C2-B"].acceptedPrecision,
    coverage: results["C2-B"].coverage },
  "C2-C": { precision: results["C2-C"].precision, recall: results["C2-C"].recall,
    acceptedPrecision: results["C2-C"].acceptedPrecision,
    coverage: results["C2-C"].coverage, vetoed: results["C2-C"].vetoed },
}, null, 1));
