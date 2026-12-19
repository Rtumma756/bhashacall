/** JTCE-R5.7A ResearchObserver + D7/D8/D9/D6. Simulation /
 * passive only; gates asserted honestly (qualification FAILS
 * are expected-fail with numbers, never tuned to pass). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-r57");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce/index.ts", "--outDir", outDir,
  "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node10", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" });
const J = createRequire(import.meta.url)(join(outDir, "index.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const live = readFileSync(join(ROOT, "lib/call-live.ts"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };
const META = { sessionId: "sess-57001-a", buildCommit: "04f8d77",
  languagePair: "hi-en", deviceClass: "ios" };
const mkObs = (opts = {}) => new J.ResearchObserver(META,
  { authorized: true, ...opts });
const scanKeys = (v, bad = []) => {
  if (Array.isArray(v)) v.forEach((x) => scanKeys(x, bad));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (/audio|transcript|pcm|utteranceText|rawText/i.test(k)) bad.push(k);
      scanKeys(x, bad);
    }
  }
  return bad;
};

/* --- research authorization --- */
const AUTH_OK = "?jtce=1&jtce-research=sess-57001-a&jtce-consent=1";
const authCases = [
  ["full auth on preview host authorized", AUTH_OK, "bhashacall-x.vercel.app", true],
  ["jtce=1 alone NEVER authorizes", "?jtce=1", "bhashacall-x.vercel.app", false],
  ["no params denied", "", "bhashacall-x.vercel.app", false],
  ["missing consent denied", "?jtce=1&jtce-research=sess-57001-a", "x.vercel.app", false],
  ["consent=0 denied", "?jtce=1&jtce-research=sess-57001-a&jtce-consent=0", "x.vercel.app", false],
  ["missing session denied", "?jtce=1&jtce-consent=1", "x.vercel.app", false],
  ["short session id denied", "?jtce=1&jtce-research=abc&jtce-consent=1", "x.vercel.app", false],
  ["email-like session id denied (PII shape)", "?jtce=1&jtce-research=a@b.com-1234&jtce-consent=1", "x.vercel.app", false],
  ["jtce=0 denied even with research+consent", "?jtce=0&jtce-research=sess-57001-a&jtce-consent=1", "x.vercel.app", false],
  ["production host NEVER authorizes", AUTH_OK, "bhashacall-one.vercel.app", false],
  ["production host case-insensitive", AUTH_OK, "BHASHACALL-ONE.VERCEL.APP", false],
  ["localhost authorized with full auth", AUTH_OK, "localhost", true],
  ["null search denied", null, "x.vercel.app", false],
  ["jtce=true variant authorized", "?jtce=true&jtce-research=sess-57001-a&jtce-consent=true", "x.vercel.app", true],
];
for (const [name, search, host, want] of authCases) {
  check(`auth: ${name}`, () => {
    const a = J.parseResearchAuth(search, host);
    assert.equal(a.authorized, want);
    if (!want) assert.ok(a.reasons.length > 0);
    if (want) assert.equal(a.sessionId, "sess-57001-a");
    else assert.equal(a.sessionId, null);
  });
}
check("auth: denial reasons name each missing piece", () => {
  const a = J.parseResearchAuth("?jtce=1", "bhashacall-one.vercel.app");
  assert.ok(a.reasons.includes("research-session-missing"));
  assert.ok(a.reasons.includes("explicit-consent-missing"));
  assert.ok(a.reasons.includes("production-host-never-authorizes"));
});

/* --- taxonomy E01-E16 --- */
const EXPECTED_LABELS = {
  E01: "no overlap", E02: "outside unit", E03: "over budget",
  E04: "no boundary", E05: "incomplete unit", E06: "PCM insufficient",
  E07: "stale revision", E08: "terminated", E09: "delay cap",
  E10: "too late", E11: "uncertain position", E12: "unsafe partial",
  E13: "clock uncertainty", E14: "replay interrupted",
  E15: "criticality unavailable", E16: "echo/false speech",
};
for (const [code, label] of Object.entries(EXPECTED_LABELS)) {
  check(`taxonomy ${code} = ${label}`, () => {
    assert.equal(J.DECLINE_TAXONOMY[code], label);
  });
}
check("taxonomy has exactly 16 codes", () =>
  assert.equal(J.DECLINE_CODES.length, 16));
check("priority order covers all 16 exactly once", () => {
  assert.equal(J.DECLINE_PRIORITY.length, 16);
  assert.equal(new Set(J.DECLINE_PRIORITY).size, 16);
});
check("E07-E12 are hard declines, others are not", () => {
  for (const c of ["E07", "E08", "E09", "E10", "E11", "E12"]) {
    assert.ok(J.HARD_DECLINES.has(c), c);
  }
  for (const c of ["E01", "E03", "E13", "E16"]) {
    assert.ok(!J.HARD_DECLINES.has(c), c);
  }
});
const REASON_CASES = [
  ["critical-unaffected-so-far", "E01"], ["outside-unit", "E02"],
  ["unit-over-replay-budget", "E03"], ["no-complete-supported-unit", "E04"],
  ["unit-incomplete-at-decision-time", "E05"], ["ring-not-fully-covering", "E06"],
  ["stale-revision", "E07"], ["termination-before-scheduling", "E08"],
  ["cap-declined-at-scheduling", "E09"], ["too-late", "E10"],
  ["uncertain-position", "E11"], ["acoustic-ineligible-hazard", "E12"],
  ["clock-uncertainty", "E13"], ["replay-interrupted", "E14"],
  ["criticality-unavailable", "E15"], ["echo", "E16"],
];
for (const [reason, code] of REASON_CASES) {
  check(`map reason ${reason} -> ${code}`, () => {
    const m = J.mapDeclineReasons([reason]);
    assert.deepEqual(m.codes, [code]);
    assert.equal(m.primary, code);
    assert.deepEqual(m.unmapped, []);
  });
}
check("mapping preserves ALL applicable codes", () => {
  const m = J.mapDeclineReasons(["stale-revision",
    "unit-over-replay-budget", "ring-not-fully-covering", "echo"]);
  assert.deepEqual(new Set(m.codes), new Set(["E07", "E03", "E06", "E16"]));
  assert.equal(m.primary, "E07"); // hard decline wins priority
});
check("unknown reason reported unmapped, never ignored", () => {
  const m = J.mapDeclineReasons(["mystery-reason"]);
  assert.deepEqual(m.unmapped, ["mystery-reason"]);
  assert.deepEqual(m.codes, []);
});

/* --- shadow evaluator: each E-code trigger --- */
const SHADOW_TRIGGERS = [
  ["E01", { overlapMs: 0 }], ["E02", { criticalInsideUnit: false }],
  ["E03", { replayMs: 300, budgetMs: 175 }],
  ["E04", { boundaryAvailable: false }], ["E05", { unitComplete: false }],
  ["E06", { pcmCoverageMs: 100, pcmNeededMs: 175 }],
  ["E07", { revisionStale: true }], ["E08", { terminated: true }],
  ["E09", { predictedDelayMs: 400, delayCapMs: 300 }],
  ["E10", { latenessMs: 2000, lateLimitMs: 1500 }],
  ["E11", { positionUncertain: true }], ["E12", { unsafePartial: true }],
  ["E13", { clockUncertaintyMs: 200, clockLimitMs: 60 }],
  ["E14", { replayInterrupted: true }],
  ["E15", { criticalityAvailable: false }],
  ["E16", { echoOrFalseSpeech: true }],
];
for (const [code, input] of SHADOW_TRIGGERS) {
  check(`shadow trigger ${code}`, () => {
    const d = J.evaluateShadow({ overlapMs: 100, ...input });
    assert.ok(d.codes.includes(code), JSON.stringify(d));
    assert.equal(d.mechanicallyEligible, false);
    assert.equal(d.executed, false);
    assert.equal(d.label, "mechanical-not-semantic");
  });
}
check("shadow clean input mechanically eligible (not semantic)", () => {
  const d = J.evaluateShadow({ overlapMs: 100, replayMs: 100,
    budgetMs: 175, unitComplete: true, boundaryAvailable: true,
    criticalInsideUnit: true, pcmCoverageMs: 200, pcmNeededMs: 100,
    criticalityAvailable: true });
  assert.equal(d.mechanicallyEligible, true);
  assert.deepEqual(d.codes, []);
  assert.equal(d.primary, null);
});
check("shadow preserves all + deterministic primary + hard flag", () => {
  const d = J.evaluateShadow({ overlapMs: 0, revisionStale: true,
    terminated: true, replayMs: 999, budgetMs: 175,
    echoOrFalseSpeech: true, boundaryAvailable: true,
    criticalityAvailable: true });
  assert.deepEqual(new Set(d.codes),
    new Set(["E01", "E07", "E08", "E03", "E16"]));
  assert.equal(d.primary, "E08");
  assert.equal(d.hardDecline, true);
});

/* --- observer core --- */
check("unauthorized observer collects nothing, counts attempts", () => {
  const o = new J.ResearchObserver(META, { authorized: false });
  assert.equal(o.ingest({ kind: "generic", monoMs: 1 }), false);
  assert.equal(o.ingestSpeechFrame({ monoMs: 2, active: true }), false);
  const s = o.summary();
  assert.equal(s.totalEvents, 0);
  assert.equal(s.counters.unauthorizedAttempts, 2);
  assert.equal(s.completeness, "incomplete");
});
check("non-pseudonymous session id cannot authorize", () => {
  const o = new J.ResearchObserver({ sessionId: "a@b.com" },
    { authorized: true });
  assert.equal(o.authorized, false);
});
check("continuous speech frames derive onset/quiet/duration", () => {
  const o = mkObs();
  o.ingestSpeechFrame({ monoMs: 0, active: false, confidence: 0.9 });
  o.ingestSpeechFrame({ monoMs: 100, active: true, confidence: 0.8 });
  o.ingestSpeechFrame({ monoMs: 200, active: true, confidence: 0.85 });
  o.ingestSpeechFrame({ monoMs: 600, active: false, confidence: 0.9 });
  const s = o.summary();
  assert.equal(s.speech.onsets, 1);
  assert.equal(s.speech.quiets, 1);
  assert.equal(s.speech.totalSpeechMs, 500);
  assert.equal(s.counts["speech-frame"], 4);
});
check("non-monotonic timestamp clamped + counted", () => {
  const o = mkObs();
  o.ingest({ kind: "generic", monoMs: 1000 });
  o.ingest({ kind: "generic", monoMs: 500 });
  const s = o.summary();
  assert.equal(s.counters.nonMonotonic, 1);
  assert.ok(s.incompleteReasons.includes("non-monotonic-timestamps"));
  const recent = o.snapshot().recent;
  assert.equal(recent[1].monoMs, 1000);
  assert.equal(recent[1].clamped, true);
});
check("observer gap over threshold recorded as gap event", () => {
  const o = mkObs({ gapThresholdMs: 1000 });
  o.ingest({ kind: "generic", monoMs: 0 });
  o.ingest({ kind: "generic", monoMs: 2500 });
  const s = o.summary();
  assert.equal(s.counters.gapCount, 1);
  assert.equal(s.counters.totalGapMs, 2500);
  assert.equal(s.counts["observer-gap"], 1);
  assert.ok(s.incompleteReasons.includes("observer-gaps"));
});
check("sequence gaps counted as missing events", () => {
  const o = mkObs();
  o.ingest({ kind: "generic", monoMs: 0, seq: 10 });
  o.ingest({ kind: "generic", monoMs: 10, seq: 14 });
  o.ingest({ kind: "generic", monoMs: 20, seq: 14 });
  const s = o.summary();
  assert.equal(s.counters.missingEvents, 3);
  assert.equal(s.counters.duplicateSeq, 1);
  assert.ok(s.incompleteReasons.includes("missing-events"));
});
check("bounded descriptor ring evicts + counts", () => {
  const o = mkObs({ capacity: 10 });
  for (let i = 0; i < 25; i++) o.ingest({ kind: "generic", monoMs: i });
  const s = o.summary();
  assert.equal(s.descriptorsRetained, 10);
  assert.equal(s.counters.evictions, 15);
  assert.equal(s.totalEvents, 25); // aggregates survive eviction
});
check("incremental histograms update per event", () => {
  const o = mkObs();
  o.noteQueue({ monoMs: 0, queueDepth: 0, queueAgeMs: 5 });
  o.noteQueue({ monoMs: 1, queueDepth: 4, queueAgeMs: 50 });
  o.noteClock({ monoMs: 2, uncertaintyMs: 200 });
  o.ingest({ kind: "generic", monoMs: 3, durationMs: 300, confidence: 0.6 });
  const h = o.summary().histograms;
  assert.equal(h.queueDepth.reduce((a, b) => a + b, 0), 2);
  assert.equal(h.uncertaintyMs.reduce((a, b) => a + b, 0), 1);
  assert.equal(h.durationMs.reduce((a, b) => a + b, 0), 1);
  assert.equal(h.confidence.reduce((a, b) => a + b, 0), 1);
});
check("bounded checkpoints capped + evictions counted", () => {
  const o = mkObs({ checkpointEvery: 5, maxCheckpoints: 3 });
  for (let i = 0; i < 100; i++) o.ingest({ kind: "generic", monoMs: i });
  const s = o.summary();
  assert.ok(s.checkpoints <= 3);
  assert.ok(s.counters.checkpointEvictions > 0);
});
check("overlap timing + native sample coords recorded", () => {
  const o = mkObs();
  o.noteOverlap({ monoMs: 100, startMs: 100, endMs: 450,
    nativeStartSample: 2400, nativeEndSample: 10800,
    nativeRate: 24000, confidence: 0.7 });
  const s = o.summary();
  assert.equal(s.overlap.events, 1);
  assert.equal(s.overlap.totalMs, 350);
  const d = o.snapshot().recent[0];
  assert.equal(d.nativeRate, 24000);
  assert.equal(d.nativeEndSample, 10800);
});
check("queue/ring/boundary/revision/clock metadata recorded", () => {
  const o = mkObs();
  o.noteQueue({ monoMs: 0, queueDepth: 2, queueAgeMs: 120, queueGapMs: 30 });
  o.noteRingCoverage({ monoMs: 1, coverageMs: 3000, capacityMs: 4000,
    evictedMs: 100, discontinuity: true });
  o.noteBoundary({ monoMs: 2, durationMs: 150, provenance: "derived",
    confidence: 0.8, available: true });
  o.noteRevision({ monoMs: 3, stale: false });
  o.noteClock({ monoMs: 4, uncertaintyMs: 25 });
  const s = o.summary();
  assert.equal(s.counts.queue, 1);
  assert.equal(s.counts["ring-coverage"], 1);
  assert.equal(s.counts.boundary, 1);
  assert.equal(s.counts.revision, 1);
  assert.equal(s.counts.clock, 1);
});
check("missing metadata explicitly listed, never silent", () => {
  const o = new J.ResearchObserver({ sessionId: "sess-57001-a" },
    { authorized: true });
  o.noteBoundary({ monoMs: 0 });
  o.noteClock({ monoMs: 1 });
  const fields = o.summary().missing.map((m) => m.field);
  for (const f of ["buildCommit", "languagePair", "deviceClass",
    "boundaryProvenance", "clockUncertaintyMs"]) {
    assert.ok(fields.includes(f), f);
  }
});
check("shadow decision counts codes + primary, executes none", () => {
  const o = mkObs();
  const d = o.noteShadowDecision(0, { overlapMs: 0, revisionStale: true });
  assert.equal(d.primary, "E07");
  o.noteShadowDecision(1, { overlapMs: 50,
    boundaryAvailable: true, criticalityAvailable: true });
  const s = o.summary();
  assert.equal(s.shadow.decisions, 2);
  assert.equal(s.shadow.mechanicallyEligible, 1);
  assert.equal(s.declineCounts.E01, 1);
  assert.equal(s.declineCounts.E07, 1);
  assert.equal(s.primaryCounts.E07, 1);
  assert.equal(s.executedInterventions, 0);
  assert.equal(s.providerCalls, 0);
});
check("outcome defaults to unknown", () => {
  assert.equal(mkObs().summary().outcome, "unknown");
});
check("complete session: finalize with no defects = complete", () => {
  const o = mkObs();
  o.ingestSpeechFrame({ monoMs: 0, active: true, confidence: 0.9 });
  o.ingestSpeechFrame({ monoMs: 100, active: false, confidence: 0.9 });
  const s = o.finalize(200);
  assert.equal(s.completeness, "complete");
  assert.deepEqual(s.incompleteReasons, []);
});
check("ended without finalize = incomplete with reason", () => {
  const o = mkObs();
  o.ingest({ kind: "generic", monoMs: 0 });
  o.noteEnded();
  const s = o.summary();
  assert.equal(s.completeness, "incomplete");
  assert.ok(s.incompleteReasons.includes("ended-without-finalize"));
});
check("unknown/forbidden fields stripped + counted, never stored", () => {
  const o = mkObs();
  o.ingest({ kind: "generic", monoMs: 0, audio: [1, 2],
    transcript: "hello", pcm: [0.1], text: "hi" });
  const s = o.summary();
  assert.equal(s.counters.strippedFields, 4);
  assert.deepEqual(scanKeys(o.exportJson({ generatedAtMonoMs: 1 })), []);
});

/* --- contiguous rendered-range evidence --- */
check("chunk-end ack alone does NOT prove contiguous rendering", () => {
  const o = mkObs();
  o.noteScheduledRange(0, "r1", 0, 24000, 24000);
  o.noteChunkEndAck(10, "r1");
  const c = o.classifyRange("r1");
  assert.equal(c.chunkEndAcked, true);
  assert.equal(c.contiguousSamples, 0);
  assert.equal(c.classification, "unknown");
  assert.deepEqual(c.unknown, [[0, 24000]]);
});
check("contiguous quanta from start prove rendered range", () => {
  const o = mkObs();
  o.noteScheduledRange(0, "r1", 0, 1000, 48000);
  o.noteRenderedQuantum(1, "r1", 0, 512);
  o.noteRenderedQuantum(2, "r1", 512, 1000);
  const c = o.classifyRange("r1");
  assert.equal(c.classification, "rendered");
  assert.equal(c.contiguousSamples, 1000);
  assert.deepEqual(c.unknown, []);
});
check("hole in quanta => unknown range, partial-unknown", () => {
  const o = mkObs();
  o.noteScheduledRange(0, "r1", 0, 1000, 48000);
  o.noteRenderedQuantum(1, "r1", 0, 400);
  o.noteRenderedQuantum(2, "r1", 600, 1000);
  const c = o.classifyRange("r1");
  assert.equal(c.classification, "partial-unknown");
  assert.equal(c.contiguousSamples, 400);
  assert.deepEqual(c.unknown, [[400, 600]]);
  // Holes are unknown samples ONLY (rendered past the hole
  // is rendered, not a hole).
  assert.deepEqual(c.holes, [[400, 600]]);
});
check("quanta not starting at scheduled start are not contiguous", () => {
  const o = mkObs();
  o.noteScheduledRange(0, "r1", 1000, 2000, 48000);
  o.noteRenderedQuantum(1, "r1", 1500, 2000);
  const c = o.classifyRange("r1");
  assert.equal(c.contiguousSamples, 0);
  assert.deepEqual(c.unknown, [[1000, 1500]]);
});
check("cancelled range classified, not unknown", () => {
  const o = mkObs();
  o.noteScheduledRange(0, "r1", 0, 1000, 48000);
  o.noteCancelledRange(1, "r1", 0, 1000);
  const c = o.classifyRange("r1");
  assert.equal(c.classification, "cancelled");
  assert.deepEqual(c.unknown, []);
});
check("range tracking bounded + evictions counted", () => {
  const o = mkObs({ maxRanges: 3 });
  for (let i = 0; i < 6; i++) o.noteScheduledRange(i, `r${i}`, 0, 100);
  assert.equal(o.summary().rangesTracked, 3);
  assert.equal(o.summary().counters.rangeEvictions, 3);
});

/* --- export --- */
check("export provenance + completeness + missing listed", () => {
  const o = new J.ResearchObserver({ sessionId: "sess-57001-a" },
    { authorized: true });
  o.ingest({ kind: "generic", monoMs: 5 });
  const ex = o.exportJson({ generatedAtMonoMs: 99 });
  assert.equal(ex.provenance.schemaVersion, J.OBSERVER_SCHEMA_VERSION);
  assert.equal(ex.provenance.generatedAtMonoMs, 99);
  assert.equal(ex.provenance.completeness, "incomplete");
  assert.ok(ex.summary.missing.length > 0);
  assert.match(ex.provenance.label, /mechanical-not-semantic/);
  assert.match(ex.provenance.label, /not-live-or-heard/);
});
check("export bounded by maxBytes, omissions counted", () => {
  const o = mkObs({ capacity: 5000 });
  for (let i = 0; i < 2000; i++) {
    o.ingest({ kind: "generic", monoMs: i, durationMs: 100,
      confidence: 0.5, queueDepth: 3 });
  }
  const ex = o.exportJson({ generatedAtMonoMs: 1, maxBytes: 8192 });
  assert.ok(JSON.stringify(ex).length <= 8192,
    String(JSON.stringify(ex).length));
  assert.ok(ex.descriptorsOmitted > 0);
  assert.equal(ex.summary.totalEvents, 2000);
});
check("export has no audio/transcript keys by construction", () => {
  const o = mkObs();
  o.noteScheduledRange(0, "r1", 0, 100, 24000);
  o.noteShadowDecision(1, { overlapMs: 0 });
  assert.deepEqual(scanKeys(o.exportJson({ generatedAtMonoMs: 2 })), []);
  assert.deepEqual(scanKeys(o.snapshot()), []);
});

/* --- D7/D8/D9/D6 on same 400 (R56 seed retained) --- */
const cmp = J.compareR57();
check("R56 regression seed: D3/D4 numbers unchanged", () => {
  assert.equal(cmp.r56Summaries.d3.missedCriticalMs, 28924);
  assert.equal(cmp.r56Summaries.d4.missedCriticalMs, 28924);
  assert.equal(cmp.d3.missedCriticalMs, 28924);
  assert.equal(cmp.d4.missedCriticalMs, 28924);
  assert.equal(cmp.d0.missedCriticalMs, 35687);
  assert.equal(cmp.d3.latenessP95Ms, 3226);
});
check("D3-equivalent v2 simulator reproduces D3 exactly", () => {
  const sc = J.generateScenarios(40, 0x5600);
  let diffs = 0;
  for (const s of sc) {
    const a = J.simulateR56(s, "D3");
    const b = J.simulateV2(s, J.D3_EQUIV_CONFIG);
    if (Math.abs(a.missedCriticalMs - b.missedCriticalMs) > 1e-9 ||
        a.intervened !== b.intervened || a.eligible !== b.eligible ||
        Math.abs(a.completionDelayMs - b.completionDelayMs) > 1e-9) diffs++;
  }
  assert.equal(diffs, 0);
});
check("D7 caps prespecified 175/200/225/250 as separate variants", () => {
  assert.deepEqual([...J.D7_CAPS], [175, 200, 225, 250]);
  assert.deepEqual(cmp.d7.map((s) => s.candidate),
    ["D7@175", "D7@200", "D7@225", "D7@250"]);
});
check("D7 budget = min(cap, 175+demonstrated slack) per scenario", () => {
  const sc = J.generateScenarios(40, 0x5600);
  for (const s of sc) {
    const r = J.simulateV2(s, J.d7Config(225));
    assert.equal(r.budgetMs, Math.min(225, 175 + r.slackMs));
    assert.ok(r.budgetMs >= 175 && r.budgetMs <= 225);
  }
});
check("D7 missed critical monotone non-increasing in cap", () => {
  const m = cmp.d7.map((s) => s.missedCriticalMs);
  for (let i = 1; i < m.length; i++) assert.ok(m[i] <= m[i - 1]);
  assert.equal(m[3], 28135);
});
check("D7@250 rel cut passes 20% on 400 but lateness fails", () => {
  const q = cmp.qualifications.find((x) => x.candidate === "D7@250");
  assert.ok(q.relCutPct >= 20, String(q.relCutPct));
  assert.equal(q.pass, false);
  assert.ok(q.gates.some((g) => g.name === "lateness-p95-provisional" && !g.pass));
});
check("D8 earliest: lateness p95 below D4 3226, still >1500 provisional", () => {
  assert.equal(cmp.d8.latenessP95Ms, 2456);
  assert.ok(cmp.d8.latenessP95Ms < cmp.d4.latenessP95Ms);
  assert.ok(cmp.d8.latenessP95Ms > 1500);
  const q = cmp.qualifications.find((x) => x.candidate === "D8");
  assert.equal(q.pass, false);
});
check("D8 replay starts earlier than D3 scheduling (median)", () => {
  const sc = J.generateScenarios(40, 0x5600);
  const starts = (fn) => sc.map(fn).filter((x) => x !== null)
    .sort((a, b) => a - b);
  const d8 = starts((s) => J.simulateV2(s, J.D8_CONFIG).replayStartMs);
  const d3 = starts((s) => {
    const r = J.simulateR56(s, "D3");
    return r.intervened ? r.schedulingAtMs : null;
  });
  assert.ok(d8[Math.floor(d8.length / 2)] < d3[Math.floor(d3.length / 2)]);
});
check("D8 unified success 88.6% FAILS >=95% gate (corrected)", () => {
  // Unified definition: intervened + finished + missed <
  // matched D0. Old v2 credit definition claimed 97.5%.
  assert.equal(cmp.d8.attemptedEligibleSuccess, 70);
  assert.ok(Math.abs(cmp.d8.attemptedEligibleSuccessPct - 88.6) < 0.05,
    String(cmp.d8.attemptedEligibleSuccessPct));
  const q = cmp.qualifications.find((x) => x.candidate === "D8");
  assert.ok(q.gates.some((g) =>
    g.name === "attempted-eligible-success" && !g.pass));
});
check("D7 unified success 84.8/85.0/85.5/85.9 all fail >=95%", () => {
  const want = [84.8, 85.0, 85.5, 85.9];
  cmp.d7.forEach((s, i) => {
    assert.ok(Math.abs(s.attemptedEligibleSuccessPct - want[i]) < 0.05,
      `${s.candidate}=${s.attemptedEligibleSuccessPct}`);
  });
});
check("unified success definition identical for D3/D7/D8/D9", () => {
  const sc = J.generateScenarios(40, 0x5600);
  const cfgs = [J.d7Config(250), J.D8_CONFIG, J.D9_CONFIG];
  for (const s of sc) {
    const d0 = J.simulateR56(s, "D0");
    for (const cfg of cfgs) {
      const r = J.simulateV2(s, cfg);
      assert.equal(r.success, r.intervened && !r.unfinished &&
        r.missedCriticalMs < d0.missedCriticalMs - 1e-9,
        `${cfg.id} success definition`);
    }
    const d3 = J.adaptR56([s], "D3")[0];
    assert.equal(d3.success, d3.intervened && !d3.unfinished &&
      d3.missedCriticalMs < d0.missedCriticalMs - 1e-9);
  }
});
check("D3/D4 attempted-eligible success <95% (honest fail)", () => {
  assert.ok(cmp.d3.attemptedEligibleSuccessPct < 95);
  assert.ok(cmp.d4.attemptedEligibleSuccessPct < 95);
});
check("D9 exploratory only, never qualification candidate", () => {
  assert.equal(cmp.d9.exploratory, true);
  assert.match(cmp.d9.candidate, /exploratory/);
  const q = cmp.qualifications.find((x) => x.candidate === cmp.d9.candidate);
  assert.equal(q.pass, false);
  assert.equal(q.exploratory, true);
});
check("D6 clarification shadow: estimate only, executed 0", () => {
  assert.equal(cmp.d6.executed, 0);
  assert.equal(cmp.d6.label, "shadow-estimate-only-never-activated");
  assert.equal(cmp.d6.eligibleForClarification, 239);
  assert.equal(cmp.d6.contaminatedScenarios, 313);
});
check("all candidates corruption 0 and clean missed 0 on 400", () => {
  for (const s of [cmp.d3, cmp.d4, ...cmp.d7, cmp.d8, cmp.d9]) {
    assert.equal(s.corruption, 0, s.candidate);
    assert.equal(s.cleanMissedMs, 0, s.candidate);
  }
});
check("completion/downstream/intervened p95 <=300 all candidates", () => {
  for (const s of [cmp.d3, cmp.d4, ...cmp.d7, cmp.d8]) {
    assert.ok(s.completionP95Ms <= 300, s.candidate);
    assert.ok(s.downstreamP95Ms <= 300, s.candidate);
    assert.ok(s.intervenedP95Ms <= 300, s.candidate);
  }
});
check("no candidate qualifies on 400 (honest overall FAIL)", () => {
  assert.ok(cmp.qualifications.every((q) => !q.pass));
});
check("decline codes preserved in v2 results", () => {
  const sc = J.generateScenarios(40, 0x5600);
  let withCodes = 0;
  for (const s of sc) {
    const r = J.simulateV2(s, J.d7Config(250));
    const m = J.mapDeclineReasons(r.declineReasons);
    assert.deepEqual(r.declineCodes, m.codes);
    assert.equal(r.primaryDecline, m.primary);
    if (r.declineCodes.length) withCodes++;
  }
  assert.ok(withCodes > 100, String(withCodes));
});

/* --- seed robustness: 30 precommitted seeds --- */
const rob = J.seedRobustness();
check("30 precommitted seeds 57001..57030 listed", () => {
  assert.equal(rob.seeds.length, 30);
  assert.equal(rob.seeds[0], 57001);
  assert.equal(rob.seeds[29], 57030);
  assert.equal(rob.devSeeds.length, 10);
  assert.equal(rob.heldOutSeeds.length, 20);
});
check("D7 cap selected on dev seeds only (250), rule prespecified", () => {
  assert.equal(rob.d7SelectedCapMs, 250);
  assert.match(rob.selectionRule, /dev-seeds-only/);
  assert.match(rob.selectionRule, /held-out/);
});
check("per-seed qualify counts reported, all below 27/30 gate", () => {
  assert.equal(rob.perSeed.length, 30);
  for (const [n, c] of Object.entries(rob.qualifyCounts)) {
    assert.ok(c < 27, `${n}=${c}`);
    assert.equal(c, 0, n); // lateness gate fails every seed
  }
  assert.equal(rob.seedGateMin, 27);
});
check("held-out pooled: D7@250 rel cut >=20, still fails gates", () => {
  const q = rob.heldOutQualifications["D7@250"];
  assert.ok(q.relCutPct >= 20, String(q.relCutPct));
  assert.equal(q.pass, false);
  assert.ok(q.gates.some((g) => !g.pass &&
    g.name === "lateness-p95-provisional"));
});
check("held-out pooled: D8 rel cut <20 and lateness >1500", () => {
  const q = rob.heldOutQualifications.D8;
  assert.ok(q.relCutPct < 20, String(q.relCutPct));
  assert.ok(rob.pooledHeldOut.D8.latenessP95Ms > 1500);
  assert.ok(rob.pooledHeldOut.D8.latenessP95Ms <
    rob.pooledHeldOut.D4.latenessP95Ms);
});
check("held-out unified success: D8 90.2% / D7@250 86.6% fail >=95%", () => {
  assert.ok(Math.abs(
    rob.pooledHeldOut.D8.attemptedEligibleSuccessPct - 90.2) < 0.05,
    String(rob.pooledHeldOut.D8.attemptedEligibleSuccessPct));
  assert.ok(Math.abs(
    rob.pooledHeldOut["D7@250"].attemptedEligibleSuccessPct - 86.6) < 0.05,
    String(rob.pooledHeldOut["D7@250"].attemptedEligibleSuccessPct));
  for (const n of ["D3", "D4", "D7@250", "D8"]) {
    const q = rob.heldOutQualifications[n];
    assert.ok(q.gates.some((g) =>
      g.name === "attempted-eligible-success" && !g.pass), n);
  }
});
check("cluster bootstrap by seed CI deterministic + ordered", () => {
  for (const [n, ci] of Object.entries(rob.clusterBootstrapRelCutCi)) {
    assert.equal(ci.cluster, "seed", n);
    assert.equal(ci.reps, 1000, n);
    assert.ok(ci.lo <= ci.hi, n);
  }
  const again = J.seedRobustness();
  assert.deepEqual(again.clusterBootstrapRelCutCi,
    rob.clusterBootstrapRelCutCi);
  assert.deepEqual(again.qualifyCounts, rob.qualifyCounts);
});
check("pooled 30-seed scenarios = 12000 each candidate", () => {
  for (const s of Object.values(rob.pooledAll)) {
    assert.equal(s.scenarios, 12000, s.candidate);
  }
  for (const s of Object.values(rob.pooledHeldOut)) {
    assert.equal(s.scenarios, 8000, s.candidate);
  }
});

/* --- wiring guards (grep-assertable) --- */
check("page wires research observer flag+auth gated only", () => {
  // R5.7B0 re-QA: page auth resolves via the latch-aware
  // resolver (legacy parseResearchAuth inside it, blocked
  // after preflight presence/decline) — never raw in page.
  assert.match(page, /resolvePageResearchAuth\(\{/);
  assert.doesNotMatch(page, /parseResearchAuth\(/);
  assert.match(page, /jtceResearchRef\.current = researchAuth\.authorized/);
  assert.match(page, /onResearchObservation: readJtceFlag\(\) &&/);
  assert.match(page, /jtceResearchExport:/);
  assert.match(page, /ingestSpeechFrame/);
});
check("page wires overlap/shadow/boundary/clock/revision/outcome", () => {
  assert.match(page, /noteOverlap\(/);
  assert.match(page, /noteShadowDecision\(/);
  assert.match(page, /noteBoundary\(/);
  assert.match(page, /noteClock\(/);
  assert.match(page, /noteRevision\(/);
  assert.match(page, /noteOutcome\(/);
  assert.match(page, /noteCancelledRange\(/);
  assert.match(page, /noteUnavailable\(/);
  assert.match(page, /notePcmReceived\(/);
  // Genuinely unavailable live, recorded explicit:
  assert.match(page, /no-retained-pcm-ring-live/);
  assert.match(page, /boundaryAvailable: false/);
  assert.match(page, /criticalityAvailable: false/);
});
check("page passes buildCommit env with unknown fallback", () => {
  assert.match(page, /NEXT_PUBLIC_JTCE_BUILD_COMMIT/);
  assert.match(page, /NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA/);
  assert.match(page, /"unknown"/);
});
check("call-live wires cancelled/boundary/revision/queue-age", () => {
  assert.match(live, /kind: "cancelled-range"/);
  assert.match(live, /kind: "boundary"/);
  assert.match(live, /kind: "revision"/);
  assert.match(live, /queueAgeMs:/);
  assert.match(live, /evidence: "cancelledRange"/);
});
check("PCM nativeStart captured before increment (off-by-chunk fix)", () => {
  const capture = live.indexOf(
    "const nativeStartSample = this.jtceNativePcmSamples;");
  const increment = live.indexOf(
    "this.jtceNativePcmSamples += pcm.length;");
  assert.ok(capture > 0 && increment > capture);
  // Both observers receive the same captured start.
  assert.equal(live.split("nativeStartSample,").length - 1 >= 2, true);
});
check("call-live research callback absent = zero change guards", () => {
  assert.match(live, /onResearchObservation\?:/);
  const guards = live.match(/if \(this\.opts\.callbacks\.onResearchObservation\)/g);
  assert.ok(guards && guards.length >= 5, String(guards?.length));
});
check("observer executes no recovery anywhere in wiring", () => {
  assert.doesNotMatch(page, /jtceResearchRef\.current\?\.(execute|recover|replay)/);
  assert.equal(mkObs().summary().executedInterventions, 0);
});

/* --- QA fix-round regressions --- */
const authDenyCases = [
  ["production trailing-dot host denied", AUTH_OK, "bhashacall-one.vercel.app."],
  ["any trailing-dot host denied", AUTH_OK, "preview.vercel.app."],
  ["empty host denied", AUTH_OK, ""],
  ["null host denied", AUTH_OK, null],
  ["undefined host denied", AUTH_OK, undefined],
  ["phone-shaped session id denied", "?jtce=1&jtce-research=4155551234&jtce-consent=1", "x.vercel.app"],
  ["phone-grouped session id denied", "?jtce=1&jtce-research=415-555-1234&jtce-consent=1", "x.vercel.app"],
  ["embedded phone run denied", "?jtce=1&jtce-research=sess-4155551234&jtce-consent=1", "x.vercel.app"],
  ["host:port denied (preview)", AUTH_OK, "preview.vercel.app:443"],
  ["host:port denied (production bypass)", AUTH_OK, "bhashacall-one.vercel.app:443"],
  ["host:port denied (localhost)", AUTH_OK, "localhost:3000"],
  ["duplicate jtce 1 then 0 denied", "?jtce=1&jtce=0&jtce-research=sess-57001-a&jtce-consent=1", "x.vercel.app"],
  ["duplicate jtce 0 then 1 denied", "?jtce=0&jtce=1&jtce-research=sess-57001-a&jtce-consent=1", "x.vercel.app"],
  ["duplicate jtce 1 and 1 denied", "?jtce=1&jtce=1&jtce-research=sess-57001-a&jtce-consent=1", "x.vercel.app"],
  ["duplicate consent denied", "?jtce=1&jtce-research=sess-57001-a&jtce-consent=1&jtce-consent=0", "x.vercel.app"],
  ["duplicate research denied", "?jtce=1&jtce-research=sess-57001-a&jtce-research=sess-57001-b&jtce-consent=1", "x.vercel.app"],
];
for (const [name, search, host] of authDenyCases) {
  check(`auth regression: ${name}`, () => {
    const a = J.parseResearchAuth(search, host);
    assert.equal(a.authorized, false);
    assert.equal(a.sessionId, null);
    assert.ok(a.reasons.length > 0);
  });
}
check("auth minor reasons named: host-port + duplicate jtce", () => {
  const a = J.parseResearchAuth(AUTH_OK,
    "bhashacall-one.vercel.app:443");
  assert.equal(a.authorized, false);
  assert.ok(a.reasons.includes("host-port-denied"));
  assert.ok(a.reasons.includes("production-host-never-authorizes"));
  const b = J.parseResearchAuth(
    "?jtce=1&jtce=0&jtce-research=sess-57001-a&jtce-consent=1",
    "x.vercel.app");
  assert.equal(b.authorized, false);
  assert.ok(b.reasons.includes("duplicate-jtce-param-denied"));
});
check("phone-shaped session id cannot authorize observer", () => {
  const o = new J.ResearchObserver({ sessionId: "4155551234" },
    { authorized: true });
  assert.equal(o.authorized, false);
  assert.equal(J.isPseudonymousSessionId("sess-57001-a"), true);
  assert.equal(J.isPseudonymousSessionId("415-555-1234"), false);
});
check("unauthorized: ALL mutators collect nothing, attempts counted", () => {
  const o = new J.ResearchObserver(META, { authorized: false });
  let attempts = 0;
  const mutators = [
    () => o.ingest({ kind: "generic", monoMs: 1 }),
    () => o.ingestSpeechFrame({ monoMs: 2, active: true }),
    () => o.noteOverlap({ monoMs: 3, startMs: 0, endMs: 100 }),
    () => o.noteQueue({ monoMs: 4, queueDepth: 1 }),
    () => o.noteRingCoverage({ monoMs: 5, coverageMs: 100 }),
    () => o.noteBoundary({ monoMs: 6, provenance: "x", available: true }),
    () => o.noteRevision({ monoMs: 7, stale: true }),
    () => o.noteClock({ monoMs: 8, uncertaintyMs: 10 }),
    () => o.noteShadowDecision(9, { overlapMs: 10 }),
    () => o.noteOutcome(10, "ended"),
    () => o.notePcmReceived({ monoMs: 11, nativeStartSample: 0, nativeSamples: 10 }),
    () => o.noteScheduledRange(12, "r1", 0, 100, 48000),
    () => o.noteRenderedQuantum(13, "r1", 0, 100),
    () => o.noteChunkEndAck(14, "r1"),
    () => o.noteCancelledRange(15, "r1", 0, 100),
    () => o.noteUnavailable(16, "ringCoverage"),
    () => o.checkpoint(17),
    () => o.noteEnded(),
    () => o.finalize(18),
    () => o.exportJson({ generatedAtMonoMs: 19 }),
  ];
  for (const fn of mutators) { fn(); attempts++; }
  const s = o.summary();
  assert.equal(s.totalEvents, 0);
  assert.equal(s.counters.unauthorizedAttempts, attempts);
  assert.equal(s.outcome, "unknown");
  assert.equal(s.rangesTracked, 0);
  assert.equal(s.descriptorsRetained, 0);
  assert.equal(o.classifyRange("r1").classification, "unknown");
  const ex = o.exportJson({ generatedAtMonoMs: 20, maxBytes: 4096 });
  assert.equal(ex.authorized, false);
  assert.ok(!JSON.stringify(ex).includes(META.sessionId));
  assert.ok(JSON.stringify(ex).length <= 4096);
});
check("decline exact-token: related/capacity are NOT E10/E09", () => {
  assert.deepEqual(J.mapDeclineReasons(["related-unit"]).codes, []);
  assert.deepEqual(J.mapDeclineReasons(["related-unit"]).unmapped,
    ["related-unit"]);
  assert.deepEqual(J.mapDeclineReasons(["capacity-exceeded"]).codes, []);
  assert.deepEqual(J.mapDeclineReasons(["too-late"]).codes, ["E10"]);
  assert.deepEqual(J.mapDeclineReasons(["delay-cap-hit"]).codes, ["E09"]);
  assert.deepEqual(
    J.mapDeclineReasons(["clock-uncertainty-exceeded"]).codes, ["E13"]);
});
check("evaluateShadow empty/NaN ineligible E04+E15", () => {
  for (const input of [{}, null, undefined,
      { overlapMs: NaN }, { boundaryAvailable: true },
      { criticalityAvailable: true }]) {
    const d = J.evaluateShadow(input);
    assert.equal(d.mechanicallyEligible, false, JSON.stringify(input));
    assert.ok(d.codes.includes("E04") || d.codes.includes("E15"));
  }
  const empty = J.evaluateShadow({});
  assert.ok(empty.codes.includes("E04"));
  assert.ok(empty.codes.includes("E15"));
  const nan = J.evaluateShadow({ overlapMs: 100,
    boundaryAvailable: true, criticalityAvailable: true,
    replayMs: NaN, budgetMs: 175, clockUncertaintyMs: NaN,
    clockLimitMs: 60 });
  assert.ok(nan.codes.includes("E03"));
  assert.ok(nan.codes.includes("E13"));
  assert.equal(nan.mechanicallyEligible, false);
});
check("internal seq namespace separate (negative) from external", () => {
  const o = mkObs();
  o.ingest({ kind: "generic", monoMs: 0, seq: 1 });
  o.ingest({ kind: "generic", monoMs: 1 });
  o.ingest({ kind: "generic", monoMs: 2, seq: 2 });
  const recent = o.snapshot().recent;
  assert.equal(recent[0].seq, 1);
  assert.equal(recent[0].seqSource, "external");
  assert.ok(recent[1].seq < 0);
  assert.equal(recent[1].seqSource, "internal");
  assert.equal(recent[2].seq, 2);
  assert.equal(o.summary().counters.missingEvents, 0);
  assert.equal(o.summary().counters.duplicateSeq, 0);
});
check("negative/NaN capacity options clamped, no hang", () => {
  const o = mkObs({ capacity: -5, maxRanges: -1,
    maxCheckpoints: -2, checkpointEvery: -3, gapThresholdMs: NaN });
  assert.equal(o.capacity, 0);
  assert.equal(o.maxRanges, 1);
  for (let i = 0; i < 20; i++) o.ingest({ kind: "generic", monoMs: i });
  o.noteScheduledRange(30, "r1", 0, 100);
  o.checkpoint(40);
  const s = o.summary();
  assert.equal(s.descriptorsRetained, 0);
  assert.ok(s.counters.evictions > 0);
});
check("cancelled+rendered classification explicit", () => {
  const o = mkObs();
  o.noteScheduledRange(0, "r1", 0, 1000, 48000);
  o.noteRenderedQuantum(1, "r1", 0, 600);
  o.noteCancelledRange(2, "r1", 600, 1000);
  const c = o.classifyRange("r1");
  assert.equal(c.classification, "rendered-cancelled");
  assert.equal(c.renderedSamples, 600);
  assert.equal(c.cancelledSamples, 400);
  assert.equal(c.renderedCancelledSamples, 0);
  assert.deepEqual(c.unknown, []);
  assert.deepEqual(c.holes, []);
  const o2 = mkObs();
  o2.noteScheduledRange(0, "r1", 0, 1000, 48000);
  o2.noteRenderedQuantum(1, "r1", 0, 1000);
  o2.noteCancelledRange(2, "r1", 0, 1000);
  const c2 = o2.classifyRange("r1");
  assert.equal(c2.classification, "rendered-cancelled");
  assert.equal(c2.renderedCancelledSamples, 1000);
});
check("completeness reflects dupSeq/range+checkpoint evictions", () => {
  const o = mkObs({ maxRanges: 1, checkpointEvery: 1, maxCheckpoints: 1 });
  o.ingest({ kind: "generic", monoMs: 0, seq: 5 });
  o.ingest({ kind: "generic", monoMs: 1, seq: 5 });
  o.noteScheduledRange(2, "r1", 0, 100);
  o.noteScheduledRange(3, "r2", 0, 100);
  const s = o.finalize(10);
  assert.equal(s.completeness, "incomplete");
  for (const r of ["duplicate-sequence", "range-evictions",
      "checkpoint-evictions"]) {
    assert.ok(s.incompleteReasons.includes(r), r);
  }
});
check("completeness reflects stripped/missing/open-speech", () => {
  const o = new J.ResearchObserver(
    { sessionId: "sess-57001-a", buildCommit: "unknown" },
    { authorized: true });
  o.ingest({ kind: "generic", monoMs: 0, transcript: "x" });
  o.ingestSpeechFrame({ monoMs: 10, active: true, confidence: 0.9 });
  const s = o.finalize(20);
  assert.equal(s.completeness, "incomplete");
  for (const r of ["stripped-fields", "missing-metadata",
      "open-speech-at-finalize"]) {
    assert.ok(s.incompleteReasons.includes(r), r);
  }
  assert.ok(s.missing.some((m) => m.field === "buildCommit"));
  assert.equal(s.buildCommit, "unknown");
});
check("availability rates + explicit unavailable recorded", () => {
  const o = mkObs();
  o.noteUnavailable(0, "ringCoverage", "no-retained-pcm-ring-live");
  o.noteOverlap({ monoMs: 100, startMs: 0, endMs: 100 });
  o.noteShadowDecision(100, { overlapMs: 100,
    boundaryAvailable: false, criticalityAvailable: false });
  o.noteClock({ monoMs: 200, uncertaintyMs: 20 });
  const a = o.summary().availability;
  assert.equal(a.ringCoverage.available, 0);
  assert.ok(a.ringCoverage.unavailable >= 2);
  assert.equal(a.ringCoverage.rate, 0);
  assert.equal(a.overlap.rate, 1);
  assert.equal(a.nativeOverlapCoordinates.rate, 0);
  assert.equal(a.completeUnitBoundary.rate, 0);
  assert.equal(a.criticality.rate, 0);
  assert.equal(a.clock.available, 1);
  assert.equal(o.summary().counts["evidence-unavailable"], 1);
});
check("28k quanta + speech frames coalesced, completeness reachable", () => {
  const o = mkObs({ capacity: 5000, maxRanges: 10000,
    checkpointEvery: 500, maxCheckpoints: 100, gapThresholdMs: 2500 });
  // 10-minute-scale volume: 28k rendered quanta across
  // 1,400 segments + 6,000 speech frames + PCM chunks.
  let mono = 0;
  for (let seg = 0; seg < 1400; seg++) {
    const id = `seg-${seg}`;
    o.noteScheduledRange(mono, id, seg * 9600, seg * 9600 + 9600, 48000);
    for (let q = 0; q < 20; q++) {
      o.noteRenderedQuantum(mono, id,
        seg * 9600 + q * 480, seg * 9600 + (q + 1) * 480);
    }
    o.noteChunkEndAck(mono, id);
    mono += 400;
  }
  for (let i = 0; i < 6000; i++) {
    o.ingestSpeechFrame({ monoMs: mono + i * 10,
      active: i % 100 < 50, confidence: 0.9 });
  }
  o.ingestSpeechFrame({ monoMs: mono + 60000, active: false,
    confidence: 0.9 });
  for (let i = 0; i < 3000; i++) {
    o.notePcmReceived({ monoMs: mono + 60000 + i,
      nativeStartSample: i * 480, nativeSamples: 480,
      nativeRate: 24000 });
  }
  const s = o.finalize(mono + 70000);
  assert.equal(s.renderedQuanta, 28000);
  assert.equal(s.counts["rendered-quantum"], 28000);
  assert.equal(s.counts["speech-frame"], 6001);
  assert.equal(s.coalesced["rendered-quantum"], 28000);
  assert.equal(s.coalesced["speech-frame"], 6001);
  assert.equal(s.counters.evictions, 0);
  assert.equal(s.counters.checkpointEvictions, 0);
  assert.equal(s.counters.rangeEvictions, 0);
  assert.ok(s.descriptorsRetained <= 5000);
  assert.equal(s.completeness, "complete",
    JSON.stringify(s.incompleteReasons));
  assert.equal(o.classifyRange("seg-1399").classification, "rendered");
});

check("live mix 1400 seg/28k quanta/queue: 0 evictions, complete", () => {
  // Exact live per-chunk mix (re-QA HIGH): per segment PCM +
  // scheduled-range + chunk-edge boundary + chunk revision +
  // 20 rendered quanta + chunk-end-ack + queue event.
  // Previously boundary+revision+scheduled+ack retained
  // 4 descriptors/segment = 5,600 > capacity 5,000 =>
  // 600 evictions, completeness incomplete. All five kinds
  // now coalesce into exact aggregates (0 retained samples).
  for (const k of ["boundary", "revision", "queue",
      "scheduled-range", "chunk-end-ack"]) {
    assert.ok(J.COALESCED_KINDS.has(k), k);
  }
  const o = mkObs({ capacity: 5000, maxRanges: 10000,
    checkpointEvery: 500, maxCheckpoints: 100, gapThresholdMs: 2500 });
  for (let seg = 0; seg < 1400; seg++) {
    const mono = seg * 10;
    const id = `seg-${seg}`;
    o.notePcmReceived({ monoMs: mono,
      nativeStartSample: seg * 4800, nativeSamples: 4800,
      nativeRate: 24000 });
    o.noteScheduledRange(mono, id, seg * 9600, seg * 9600 + 9600, 48000);
    o.noteBoundary({ monoMs: mono, durationMs: 200,
      scope: "chunk-edge", available: true,
      provenance: "live-chunk-scheduled-boundary" });
    o.noteRevision({ monoMs: mono, stale: false, scope: "chunk",
      provenance: "live-chunk-revision-at-scheduling" });
    for (let q = 0; q < 20; q++) {
      o.noteRenderedQuantum(mono, id,
        seg * 9600 + q * 480, seg * 9600 + (q + 1) * 480);
    }
    o.noteChunkEndAck(mono, id);
    o.noteQueue({ monoMs: mono, queueDepth: seg % 4,
      queueAgeMs: seg % 50, queueGapMs: 5 });
  }
  // Separated evidence: source-turn boundaries, superseded
  // revisions, shadow decisions with complete-unit boundary
  // and decision revision genuinely unavailable live.
  for (let i = 0; i < 7; i++) {
    o.noteBoundary({ monoMs: 14000 + i, durationMs: 300,
      scope: "source-turn", available: i < 5,
      provenance: "source-turn:derived:vad" });
  }
  for (let i = 0; i < 3; i++) {
    o.noteRevision({ monoMs: 14010 + i, stale: true,
      scope: "superseded-after-render",
      provenance: "superseded-after-render" });
  }
  for (let i = 0; i < 10; i++) {
    o.noteShadowDecision(14020 + i, { overlapMs: 100,
      boundaryAvailable: false, criticalityAvailable: false });
  }
  const s = o.finalize(14100);
  assert.equal(s.counts["scheduled-range"], 1400);
  assert.equal(s.counts.boundary, 1407);
  assert.equal(s.counts.revision, 1403);
  assert.equal(s.counts.queue, 1400);
  assert.equal(s.counts["chunk-end-ack"], 1400);
  assert.equal(s.counts["rendered-quantum"], 28000);
  assert.equal(s.counts["pcm-received"], 1400);
  assert.equal(s.renderedQuanta, 28000);
  for (const k of ["boundary", "revision", "queue",
      "scheduled-range", "chunk-end-ack", "rendered-quantum",
      "pcm-received"]) {
    assert.equal(s.coalesced[k], s.counts[k], k);
  }
  assert.equal(s.coalescedRetainedSamples, 0);
  assert.equal(s.descriptorsRetained, 10); // shadow only
  assert.equal(s.counters.evictions, 0);
  assert.equal(s.counters.checkpointEvictions, 0);
  assert.equal(s.counters.rangeEvictions, 0);
  assert.equal(s.completeness, "complete",
    JSON.stringify(s.incompleteReasons));
  assert.equal(o.classifyRange("seg-1399").classification, "rendered");
  // Boundary separation: chunk-edge rate 1 must NOT mask
  // source-turn 5/7 or complete-unit 0/10 unavailable.
  const ba = s.aggregates.boundary;
  assert.equal(ba.total, 1407);
  assert.equal(ba.retainedSamples, 0);
  assert.equal(ba.byScope["chunk-edge"].total, 1400);
  assert.equal(ba.byScope["chunk-edge"].available, 1400);
  assert.equal(ba.byScope["chunk-edge"].unavailableRate, 0);
  assert.equal(ba.byScope["source-turn"].total, 7);
  assert.equal(ba.byScope["source-turn"].available, 5);
  assert.equal(ba.byScope["source-turn"].unavailable, 2);
  assert.equal(ba.byScope["complete-unit"].total, 0);
  assert.deepEqual(ba.completeUnitSources, {
    boundaryEvents: 0, shadowDecisions: 10,
    shadowAvailable: 0, shadowUnavailable: 10 });
  const av = s.availability;
  assert.equal(av.chunkEdgeBoundary.available, 1400);
  assert.equal(av.chunkEdgeBoundary.rate, 1);
  assert.equal(av.sourceTurnBoundary.available, 5);
  assert.equal(av.sourceTurnBoundary.unavailable, 2);
  assert.equal(av.completeUnitBoundary.available, 0);
  assert.equal(av.completeUnitBoundary.unavailable, 10);
  assert.equal(av.completeUnitBoundary.rate, 0);
  assert.equal(av.completeUnitBoundary.unavailableRate, 1);
  assert.equal(av.boundary, undefined); // no merged aggregate
  assert.equal(av.revision, undefined);
  // Revision separation: chunk currency must NOT mask
  // superseded stale or decision-revision unavailable.
  const ra = s.aggregates.revision;
  assert.equal(ra.total, 1403);
  assert.equal(ra.retainedSamples, 0);
  assert.equal(ra.byScope.chunk.total, 1400);
  assert.equal(ra.byScope.chunk.current, 1400);
  assert.equal(ra.byScope.chunk.stale, 0);
  assert.equal(ra.byScope.chunk.staleRate, 0);
  assert.equal(ra.byScope["superseded-after-render"].total, 3);
  assert.equal(ra.byScope["superseded-after-render"].stale, 3);
  assert.equal(ra.byScope["superseded-after-render"].staleRate, 1);
  assert.equal(av.chunkRevision.available, 1400);
  assert.equal(av.supersededRevision.available, 3);
  assert.equal(av.decisionRevision.available, 0);
  assert.equal(av.decisionRevision.unavailable, 10);
  assert.equal(av.decisionRevision.unavailableRate, 1);
  // Queue / scheduled / ack exact aggregates.
  const qa = s.aggregates.queue;
  assert.equal(qa.total, 1400);
  assert.equal(qa.retainedSamples, 0);
  assert.equal(qa.depthMax, 3);
  assert.equal(qa.depthMean, 1.5);
  assert.equal(qa.depthHistogram.reduce((a, b) => a + b, 0), 1400);
  assert.equal(qa.ageCount, 1400);
  assert.equal(qa.ageSumMs, 34300);
  assert.equal(qa.ageMaxMs, 49);
  assert.equal(qa.gapCount, 1400);
  assert.equal(av.queueAge.available, 1400);
  assert.equal(s.aggregates["scheduled-range"].total, 1400);
  assert.equal(s.aggregates["scheduled-range"].samples, 1400 * 9600);
  assert.equal(s.aggregates["scheduled-range"].rangesTracked, 1400);
  assert.equal(s.aggregates["chunk-end-ack"].total, 1400);
  assert.equal(s.aggregates["chunk-end-ack"].ackedRangesTracked, 1400);
  assert.equal(s.aggregates["chunk-end-ack"].ackAloneProvesRendered,
    false);
  const ex = o.exportJson({ generatedAtMonoMs: 14200, maxBytes: 65536 });
  assert.ok(new TextEncoder().encode(JSON.stringify(ex)).length <= 65536);
  assert.equal(ex.summary.aggregates.boundary.total, 1407);
});
check("chunk provenance cannot relabel as complete-unit", () => {
  const o = mkObs();
  o.noteBoundary({ monoMs: 0, scope: "complete-unit",
    available: true, provenance: "live-chunk-scheduled-boundary" });
  o.noteRevision({ monoMs: 1, scope: "superseded-after-render",
    stale: false, provenance: "live-chunk-revision-at-scheduling" });
  const s = o.summary();
  assert.equal(s.aggregates.boundary.byScope["chunk-edge"].total, 1);
  assert.equal(s.aggregates.boundary.byScope["complete-unit"].total, 0);
  assert.equal(s.availability.completeUnitBoundary.available, 0);
  assert.equal(s.availability.completeUnitBoundary.rate, null);
  assert.equal(s.availability.completeUnitBoundary.unavailableRate,
    null); // explicit field, no fabricated denominator
  assert.equal(s.aggregates.revision.byScope.chunk.total, 1);
  assert.equal(
    s.aggregates.revision.byScope["superseded-after-render"].total, 0);
  assert.equal(J.boundaryScopeOf("source-turn:x", "chunk-edge"),
    "source-turn");
  assert.equal(J.revisionScopeOf(undefined, "chunk"), "chunk");
  assert.equal(J.boundaryScopeOf("derived", undefined), "unspecified");
});
check("coalesced provenance bounded, totals exact, direct ingest too", () => {
  const o = mkObs({ capacity: 10 });
  for (let i = 0; i < 100; i++) {
    o.noteBoundary({ monoMs: i, scope: "complete-unit",
      available: i % 2 === 0, provenance: `prov-${i}` });
  }
  o.ingest({ kind: "revision", monoMs: 100, stale: true,
    provenance: "superseded-after-render" });
  o.ingest({ kind: "queue", monoMs: 101, queueDepth: 2, queueAgeMs: 9 });
  o.ingest({ kind: "scheduled-range", monoMs: 102, rangeId: "rx",
    startSample: 0, endSample: 480 });
  o.ingest({ kind: "chunk-end-ack", monoMs: 103, rangeId: "rx" });
  const s = o.summary();
  assert.equal(s.descriptorsRetained, 0);
  assert.equal(s.counters.evictions, 0);
  assert.equal(s.aggregates.boundary.total, 100);
  assert.equal(
    s.aggregates.boundary.byScope["complete-unit"].available, 50);
  assert.equal(
    s.aggregates.boundary.byScope["complete-unit"].unavailableRate,
    0.5);
  assert.equal(Object.keys(
    s.aggregates.boundary.provenanceCounts).length,
    J.MAX_PROVENANCE_KEYS);
  assert.equal(s.aggregates.boundary.provenanceOverflow,
    100 - J.MAX_PROVENANCE_KEYS);
  assert.equal(s.availability.completeUnitBoundary.unavailableRate, 0.5);
  assert.equal(s.aggregates.revision.byScope[
    "superseded-after-render"].stale, 1);
  assert.equal(s.aggregates.queue.total, 1);
  assert.equal(s.aggregates["scheduled-range"].samples, 480);
  assert.equal(s.aggregates["chunk-end-ack"].total, 1);
});
check("post-finalize ingest collects nothing, attempts counted", () => {
  const o = mkObs();
  o.ingestSpeechFrame({ monoMs: 0, active: true, confidence: 0.9 });
  o.ingestSpeechFrame({ monoMs: 100, active: false, confidence: 0.9 });
  o.noteScheduledRange(110, "r1", 0, 960, 48000);
  o.noteRenderedQuantum(120, "r1", 0, 960);
  o.noteChunkEndAck(130, "r1");
  o.noteBoundary({ monoMs: 140, scope: "chunk-edge",
    available: true, provenance: "live-chunk-scheduled-boundary" });
  o.noteOutcome(150, "ended");
  const before = o.finalize(200);
  assert.equal(before.completeness, "complete");
  const frozen = JSON.stringify({
    totalEvents: before.totalEvents, counts: before.counts,
    availability: before.availability,
    aggregates: before.aggregates, missing: before.missing,
    descriptorsRetained: before.descriptorsRetained,
    rangesTracked: before.rangesTracked,
    checkpoints: before.checkpoints, outcome: before.outcome,
    completeness: before.completeness });
  let attempts = 0;
  const mutators = [
    () => assert.equal(o.ingest({ kind: "generic", monoMs: 300,
      transcript: "x" }), false),
    () => assert.equal(o.ingestSpeechFrame(
      { monoMs: 301, active: true }), false),
    () => assert.equal(o.noteOverlap(
      { monoMs: 302, startMs: 0, endMs: 10 }), false),
    () => assert.equal(o.noteQueue(
      { monoMs: 303, queueDepth: 1, queueAgeMs: 1 }), false),
    () => assert.equal(o.noteRingCoverage(
      { monoMs: 304, coverageMs: 1 }), false),
    () => assert.equal(o.noteBoundary({ monoMs: 305,
      provenance: "x", available: true }), false),
    () => assert.equal(o.noteRevision(
      { monoMs: 306, stale: true }), false),
    () => assert.equal(o.noteClock(
      { monoMs: 307, uncertaintyMs: 1 }), false),
    () => o.noteShadowDecision(308, { overlapMs: 10 }),
    () => assert.equal(o.noteOutcome(309, "changed"), false),
    () => assert.equal(o.notePcmReceived({ monoMs: 310,
      nativeStartSample: 0, nativeSamples: 10 }), false),
    () => assert.equal(o.noteScheduledRange(311, "r2", 0, 100), false),
    () => assert.equal(o.noteRenderedQuantum(312, "r1", 0, 100), false),
    () => assert.equal(o.noteChunkEndAck(313, "r2"), false),
    () => assert.equal(o.noteCancelledRange(314, "r1", 0, 100), false),
    () => assert.equal(o.noteUnavailable(315, "ringCoverage"), false),
    () => o.checkpoint(316),
    () => o.noteEnded(),
    () => o.finalize(317),
  ];
  for (const fn of mutators) { fn(); attempts++; }
  const after = o.summary();
  assert.equal(after.counters.postFinalizeAttempts, attempts);
  assert.equal(JSON.stringify({
    totalEvents: after.totalEvents, counts: after.counts,
    availability: after.availability,
    aggregates: after.aggregates, missing: after.missing,
    descriptorsRetained: after.descriptorsRetained,
    rangesTracked: after.rangesTracked,
    checkpoints: after.checkpoints, outcome: after.outcome,
    completeness: after.completeness }), frozen);
  assert.equal(o.classifyRange("r2").classification, "unknown");
  assert.equal(o.classifyRange("r1").classification, "rendered");
  // Read-only paths stay available and do not count attempts.
  o.snapshot(); o.availability(); o.aggregates(); o.completeness();
  const ex = o.exportJson({ generatedAtMonoMs: 400, maxBytes: 65536 });
  assert.equal(ex.summary.counters.postFinalizeAttempts, attempts);
  assert.equal(o.summary().counters.postFinalizeAttempts, attempts);
});
check("wiring passes explicit boundary/revision scopes", () => {
  assert.match(live, /scope: "chunk-edge"/);
  assert.match(live, /scope: "chunk"/);
  assert.match(page, /scope: "source-turn"/);
  assert.match(page, /scope: "superseded-after-render"/);
});
check("export HARD bound incl ranges/intervals/strings, omitted counted", () => {
  const o = new J.ResearchObserver({
    sessionId: "sess-" + "x".repeat(50),
    buildCommit: "c".repeat(500), languagePair: "hi-en",
    deviceClass: "ios",
  }, { authorized: true, capacity: 5000, maxRanges: 5000 });
  for (let i = 0; i < 300; i++) {
    const id = `range-${i}-` + "y".repeat(80);
    o.noteScheduledRange(i, id, 0, 100000, 48000);
    for (let q = 0; q < 50; q += 2) {
      o.noteRenderedQuantum(i, id, q * 1000, q * 1000 + 500);
    }
    o.ingest({ kind: "generic", monoMs: i,
      provenance: "p".repeat(500), outcome: "o".repeat(500) });
  }
  for (const maxBytes of [65536, 8192, 2048, 1024, 512, 256, 128, 64]) {
    const ex = o.exportJson({ generatedAtMonoMs: 1, maxBytes });
    const bytes = new TextEncoder().encode(JSON.stringify(ex)).length;
    assert.ok(bytes <= maxBytes, `${bytes} > ${maxBytes}`);
  }
  const ex = o.exportJson({ generatedAtMonoMs: 1, maxBytes: 8192 });
  assert.ok(ex.rangesOmitted > 0 || ex.intervalsOmitted > 0 ||
    ex.descriptorsOmitted > 0);
  assert.ok("rangesOmitted" in ex && "intervalsOmitted" in ex);
  const tiny = o.exportJson({ generatedAtMonoMs: 1, maxBytes: 32 });
  assert.ok(new TextEncoder().encode(JSON.stringify(tiny)).length <= 32);
  const neg = o.exportJson({ generatedAtMonoMs: 1, maxBytes: -100 });
  assert.ok(new TextEncoder().encode(JSON.stringify(neg)).length <= 2);
});
check("export truncates long strings in provenance/summary", () => {
  const o = new J.ResearchObserver({
    sessionId: "sess-57001-a", buildCommit: "c".repeat(1000),
    languagePair: "l".repeat(1000), deviceClass: "ios",
  }, { authorized: true });
  o.noteOutcome(0, "o".repeat(1000));
  const ex = o.exportJson({ generatedAtMonoMs: 1, maxBytes: 4096 });
  assert.ok(ex.provenance.buildCommit.length <= 96);
  assert.ok(JSON.stringify(ex).length <= 4096);
});

/* --- randomized observer sequences >=30k --- */
check("30k randomized observer sequences: invariants hold", () => {
  const R = J.rng56(57057);
  const KINDS = ["generic", "queue", "clock", "boundary", "revision"];
  let sequences = 0;
  let declinePreserved = 0;
  for (let seqI = 0; seqI < 30000; seqI++) {
    const cap = 5 + Math.floor(R() * 45);
    const o = mkObs({ capacity: cap, checkpointEvery: 100000,
      gapThresholdMs: 500 });
    let mono = 0;
    let lastSeq = 0;
    let expectedMissing = 0;
    const n = 3 + Math.floor(R() * 12);
    for (let i = 0; i < n; i++) {
      mono += Math.floor(R() * 300) - (R() < 0.15 ? 400 : 0);
      const useSeq = R() < 0.7;
      const ev = { kind: KINDS[Math.floor(R() * KINDS.length)],
        monoMs: mono };
      if (useSeq) {
        const jump = 1 + Math.floor(R() * 3);
        if (lastSeq > 0) expectedMissing += jump - 1;
        lastSeq += jump;
        ev.seq = lastSeq;
      }
      if (R() < 0.3) ev.confidence = R();
      if (R() < 0.3) ev.durationMs = R() * 1000;
      if (R() < 0.2) { ev.audio = [1]; ev.transcript = "x"; }
      o.ingest(ev);
    }
    // Shadow decline preservation, independently recomputed.
    const input = {
      overlapMs: R() < 0.3 ? 0 : 100,
      revisionStale: R() < 0.3, terminated: R() < 0.2,
      replayMs: R() < 0.5 ? 300 : 100, budgetMs: 175,
      unitComplete: R() >= 0.3, boundaryAvailable: R() >= 0.2,
      echoOrFalseSpeech: R() < 0.2,
      criticalityAvailable: R() >= 0.2,
      positionUncertain: R() < 0.2, unsafePartial: R() < 0.2,
    };
    const want = new Set();
    if (input.overlapMs <= 0) want.add("E01");
    if (input.replayMs > input.budgetMs) want.add("E03");
    if (!input.boundaryAvailable) want.add("E04");
    if (!input.unitComplete) want.add("E05");
    if (input.revisionStale) want.add("E07");
    if (input.terminated) want.add("E08");
    if (input.positionUncertain) want.add("E11");
    if (input.unsafePartial) want.add("E12");
    if (!input.criticalityAvailable) want.add("E15");
    if (input.echoOrFalseSpeech) want.add("E16");
    const d = o.noteShadowDecision(mono + 10000, input);
    assert.deepEqual(new Set(d.codes), want);
    declinePreserved++;
    const s = o.summary();
    assert.ok(s.descriptorsRetained <= cap);
    assert.equal(s.counters.missingEvents, expectedMissing);
    assert.equal(s.executedInterventions, 0);
    assert.equal(s.providerCalls, 0);
    assert.equal(s.mediaBytesRetained, 0);
    // Retained descriptors monotonic (clamped) + no bad keys.
    if (seqI % 100 === 0) {
      const ex = o.exportJson({ generatedAtMonoMs: mono + 20000,
        maxBytes: 1 << 20 });
      assert.deepEqual(scanKeys(ex), []);
      let prev = -Infinity;
      for (const dsc of ex.descriptors) {
        assert.ok(dsc.monoMs >= prev, "monotonic retained");
        prev = dsc.monoMs;
      }
    }
    sequences++;
  }
  assert.equal(sequences, 30000);
  assert.equal(declinePreserved, 30000);
  console.log(`randomized observer sequences: ${sequences}, ` +
    `decline preservation: ${declinePreserved}/${sequences}`);
});

assert.ok(passed >= 120, `only ${passed} checks`);
console.log(`jtce-r57-observer: ${passed} checks passed`);
console.log("D7/D8 vs D3/D4 (400, R56 seed): " +
  [cmp.d3, cmp.d4, ...cmp.d7, cmp.d8].map((s) =>
    `${s.candidate} missed=${s.missedCriticalMs} elig=${s.eligible} ` +
    `compP95=${s.completionP95Ms} lateP95=${s.latenessP95Ms} ` +
    `succ=${s.attemptedEligibleSuccessPct?.toFixed(1)}%`).join(" | "));
console.log(`seed qualify counts (gate >=27/30): ` +
  JSON.stringify(rob.qualifyCounts));
