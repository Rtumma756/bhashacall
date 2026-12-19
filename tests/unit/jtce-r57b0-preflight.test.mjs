/** JTCE-R5.7B0 preflight: independent sampling loop proof,
 * consent/auto-id (URL alone insufficient), six cards, five
 * questions, semantic-eligibility-unavailable labels, D6
 * shadow prep, one-tap diagnostic export, flag-off zero
 * change. Passive/shadow only; no physical test is run here. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-r57b0");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce/index.ts", "--outDir", outDir,
  "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node10", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" });
const J = createRequire(import.meta.url)(join(outDir, "index.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const panel = readFileSync(
  join(ROOT, "components/justtalk/JtcePreflight.tsx"), "utf8");
const preflightSrc = readFileSync(
  join(ROOT, "lib/jtce/preflight.ts"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };
const PRE = "?jtce=1&jtce-preflight=1";
const HOST = "bhashacall-x-rtumma756.vercel.app";

/* --- preflight mode --- */
check("mode: jtce+preflight on preview host enables UI", () =>
  assert.equal(J.parsePreflightMode(PRE, HOST).enabled, true));
check("mode: flag-off never enables", () =>
  assert.equal(J.parsePreflightMode("?jtce-preflight=1", HOST).enabled, false));
check("mode: jtce alone does not enable preflight", () =>
  assert.equal(J.parsePreflightMode("?jtce=1", HOST).enabled, false));
check("mode: production host never enables", () =>
  assert.equal(J.parsePreflightMode(PRE, "bhashacall-one.vercel.app").enabled, false));
check("mode: trailing-dot production host denied", () =>
  assert.equal(J.parsePreflightMode(PRE, "bhashacall-one.vercel.app.").enabled, false));
check("mode: duplicate preflight param denied", () =>
  assert.equal(J.parsePreflightMode(PRE + "&jtce-preflight=0", HOST).enabled, false));
check("mode: empty host denied", () =>
  assert.equal(J.parsePreflightMode(PRE, "").enabled, false));

/* --- consent + auto-id: URL alone insufficient --- */
const autoId = J.generatePseudonymousSessionId(
  new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
check("auto-id: pseudonymous, sess- prefix, no digits", () => {
  assert.ok(J.isPseudonymousSessionId(autoId));
  assert.match(autoId, /^sess-[a-z]{12}$/);
});
check("auto-id: distinct bytes give distinct ids", () =>
  assert.notEqual(autoId, J.generatePseudonymousSessionId(
    new Uint8Array(12).fill(200))));
check("auth: full URL alone is INSUFFICIENT (no in-app consent)", () => {
  const a = J.resolvePreflightResearchAuth({
    searchParams: PRE + "&jtce-research=sess-57001-a&jtce-consent=1",
    hostname: HOST, inAppConsent: false, autoSessionId: autoId });
  assert.equal(a.authorized, false);
  assert.equal(a.sessionId, null);
  assert.ok(a.reasons.includes(
    "in-app-consent-required-url-alone-insufficient"));
});
check("auth: consent tap + auto-id authorizes, URL id ignored", () => {
  const a = J.resolvePreflightResearchAuth({
    searchParams: PRE + "&jtce-research=someone-real-name&jtce-consent=1",
    hostname: HOST, inAppConsent: true, autoSessionId: autoId });
  assert.equal(a.authorized, true);
  assert.equal(a.sessionId, autoId);
});
check("auth: consent without preflight mode denied", () =>
  assert.equal(J.resolvePreflightResearchAuth({
    searchParams: "?jtce=1&jtce-consent=1", hostname: HOST,
    inAppConsent: true, autoSessionId: autoId }).authorized, false));
check("auth: production host denied even with consent", () =>
  assert.equal(J.resolvePreflightResearchAuth({
    searchParams: PRE, hostname: "bhashacall-one.vercel.app",
    inAppConsent: true, autoSessionId: autoId }).authorized, false));
check("auth: phone-shaped auto-id denied", () =>
  assert.equal(J.resolvePreflightResearchAuth({
    searchParams: PRE, hostname: HOST, inAppConsent: true,
    autoSessionId: "415-555-1234" }).authorized, false));
check("auth: missing auto-id denied", () =>
  assert.equal(J.resolvePreflightResearchAuth({
    searchParams: PRE, hostname: HOST, inAppConsent: true,
    autoSessionId: null }).authorized, false));

/* --- independent continuous sampling loop proof ---
 * Uninterrupted playback for the whole 10 s; the harness
 * queue/provider counters are NEVER touched — onset/quiet
 * must still be observed, purely from the loop's own timer. */
check("sampling: onset/quiet throughout uninterrupted playback, no queue/provider event", () => {
  const obs = new J.ResearchObserver(
    { sessionId: autoId, buildCommit: "test", languagePair: "en-te",
      deviceClass: "ios" },
    { authorized: true, capacity: 5000, gapThresholdMs: 2500 });
  let now = 0;
  let timerFn = null;
  const harness = { queueEvents: 0, providerEvents: 0 };
  const loop = new J.SpeechSamplingLoop({
    intervalMs: 50,
    now: () => now,
    sample: () => ({
      // quiet 0-2s, speech 2-5s, quiet 5-7s, speech 7-9s, quiet 9-10s
      active: (now >= 2000 && now < 5000) || (now >= 7000 && now < 9000),
      playbackActive: true, // uninterrupted playback throughout
    }),
    onFrame: (f) => obs.ingestSpeechFrame(
      { monoMs: f.monoMs, active: f.active }),
    setIntervalFn: (fn) => { timerFn = fn; return 1; },
    clearIntervalFn: () => { timerFn = null; },
  });
  assert.equal(loop.start(), true);
  assert.equal(loop.start(), false); // idempotent
  for (let t = 0; t < 10000; t += 50) { now = t; timerFn(); }
  assert.equal(loop.stop(), true);
  assert.equal(loop.stop(), false);
  const s = loop.summary();
  assert.equal(s.samples, 200);
  assert.equal(s.samplesDuringPlayback, 200);
  assert.equal(s.onsets, 2);
  assert.equal(s.quiets, 2);
  assert.equal(s.onsetsDuringPlayback, 2);
  assert.equal(s.quietsDuringPlayback, 2);
  assert.equal(s.queueEventsRequired, 0);
  assert.equal(s.providerEventsRequired, 0);
  assert.equal(s.providerCalls, 0);
  assert.equal(harness.queueEvents, 0);
  assert.equal(harness.providerEvents, 0);
  const sum = obs.summary();
  assert.equal(sum.counts["speech-frame"], 200);
  assert.equal(sum.speech.onsets, 2);
  assert.equal(sum.speech.quiets, 2);
  assert.ok(sum.speech.totalSpeechMs >= 4900 &&
    sum.speech.totalSpeechMs <= 5100, String(sum.speech.totalSpeechMs));
});
check("sampling: unavailable analyser counted, no frame fabricated", () => {
  let frames = 0;
  const loop = new J.SpeechSamplingLoop({
    now: () => 0, sample: () => null, onFrame: () => frames++ });
  assert.equal(loop.tick(), false);
  assert.equal(loop.summary().unavailableSamples, 1);
  assert.equal(loop.summary().samples, 0);
  assert.equal(frames, 0);
});
check("sampling: interval clamped to sane bounds", () => {
  const mk = (intervalMs) => new J.SpeechSamplingLoop({
    intervalMs, now: () => 0, sample: () => null, onFrame: () => {} });
  assert.equal(mk(undefined).intervalMs, 50);
  assert.equal(mk(1).intervalMs, 10);
  assert.equal(mk(99999).intervalMs, 1000);
  assert.equal(mk(NaN).intervalMs, 50);
});

/* --- six cards + five questions --- */
check("cards: exactly six, ids and 22 card-minutes (+3 feedback = 25)", () => {
  assert.deepEqual(J.CONVERSATION_CARDS.map((c) => c.id),
    ["normal", "hallucination", "interruption", "simultaneous",
     "corrections", "lifecycle"]);
  assert.equal(
    J.CONVERSATION_CARDS.reduce((n, c) => n + c.minutes, 0), 22);
});
check("feedback: exactly five categorical questions", () => {
  assert.equal(J.FEEDBACK_QUESTIONS.length, 5);
  for (const q of J.FEEDBACK_QUESTIONS) assert.ok(q.options.length >= 3);
});
check("feedback sanitize: unknown/free-text dropped, complete detected", () => {
  const r = J.sanitizeFeedback({
    understood: "mostly", delay: "acceptable",
    interruptions: "worked", hallucination: "never",
    "use-again": "yes-with-fixes",
    transcript: "words nobody should store", delay2: "x" });
  assert.equal(r.complete, true);
  assert.equal(r.answered, 5);
  assert.ok(!("transcript" in r.answers));
  assert.equal(J.sanitizeFeedback({ understood: "free text" }).answered, 0);
});
check("card progress sanitize: only known cards, done counted", () => {
  const r = J.sanitizeCardProgress(
    { normal: true, lifecycle: true, bogus: true });
  assert.equal(r.done, 2);
  assert.equal(r.total, 6);
  assert.ok(!("bogus" in r.cards));
});

/* --- semantic eligibility unavailable, honestly labelled --- */
check("semantic: unavailable, boundary/criticality false, no PCM ring claim", () => {
  const s = J.SEMANTIC_ELIGIBILITY_UNAVAILABLE;
  assert.equal(s.semanticEligibility, "unavailable");
  assert.equal(s.boundaryAvailable, false);
  assert.equal(s.criticalityAvailable, false);
  assert.equal(s.pcmRingClaim, false);
  assert.match(s.label, /Semantic eligibility unavailable/);
});
check("semantic: live shadow inputs decline E04+E15", () => {
  const d = J.evaluateShadow({ overlapMs: 800,
    boundaryAvailable: false, criticalityAvailable: false });
  assert.equal(d.mechanicallyEligible, false);
  assert.ok(d.codes.includes("E04") && d.codes.includes("E15"));
  assert.equal(d.executed, false);
});

/* --- D6 shadow prep --- */
check("d6: observable-only states, executed 0, unsupported specific 0", () => {
  const cases = [
    [{}, "not-observed"],
    [{ overlapMs: 0 }, "not-observed"],
    [{ overlapMs: 900 }, "observed-overlap-semantic-unavailable"],
    [{ overlapMs: 900, clockUncertaintyMs: 200, clockLimitMs: 60 },
      "observed-overlap-clock-uncertain"],
    [{ overlapMs: 900, echoSuspected: true },
      "observed-overlap-echo-suspected"],
    [{ overlapMs: 900, terminated: true }, "declined-terminated"],
  ];
  for (const [input, want] of cases) {
    const d = J.evaluateD6ShadowPrep(input);
    assert.equal(d.state, want);
    assert.equal(d.basis, "observable-evidence-only");
    assert.equal(d.semanticEligibility, "unavailable");
    assert.equal(d.boundaryAvailable, false);
    assert.equal(d.criticalityAvailable, false);
    assert.equal(d.executedPrompts, 0);
    assert.equal(d.unsupportedSpecificPrompts, 0);
    assert.equal(d.prompt, null);
  }
});
check("d6 tracker: counts by state, still executes nothing", () => {
  const t = new J.D6ShadowPrepTracker();
  t.record({ overlapMs: 500 });
  t.record({ overlapMs: 500, clockUncertaintyMs: 999 });
  t.record({});
  const s = t.summary();
  assert.equal(s.decisions, 3);
  assert.equal(s.executedPrompts, 0);
  assert.equal(s.unsupportedSpecificPrompts, 0);
});

/* --- one-tap diagnostic export --- */
check("export: bounded, whitelisted, no audio/transcript keys", () => {
  const obs = new J.ResearchObserver(
    { sessionId: autoId, buildCommit: "abc", languagePair: "en-te",
      deviceClass: "ios" }, { authorized: true });
  obs.ingestSpeechFrame({ monoMs: 0, active: true });
  obs.ingestSpeechFrame({ monoMs: 1000, active: false });
  obs.finalize(1000);
  const payload = J.buildPreflightDiagnostic({
    sessionId: autoId, consented: true, buildCommit: "abc",
    generatedAtMonoMs: 1000,
    sampling: null,
    cards: { normal: true },
    feedback: { understood: "mostly", transcript: "nope" },
    observerExport: obs.exportJson({ generatedAtMonoMs: 1000 }),
  });
  const text = JSON.stringify(payload);
  assert.ok(new TextEncoder().encode(text).length <=
    J.PREFLIGHT_EXPORT_MAX_BYTES);
  assert.equal(payload.schemaVersion, "jtce-preflight/1");
  assert.equal(payload.activeRecoveryEnabled, false);
  assert.equal(payload.executedPrompts, 0);
  assert.equal(payload.unsupportedSpecificPrompts, 0);
  assert.equal(payload.extraProviderCalls, 0);
  assert.equal(payload.mediaBytesRetained, 0);
  assert.equal(payload.semanticEligibility.pcmRingClaim, false);
  assert.ok(!/"(audio|transcript|utteranceText|rawText)"/i.test(text));
  assert.ok(!text.includes("nope"));
});
check("export: huge observer detail truncated within byte bound", () => {
  const payload = J.buildPreflightDiagnostic({
    sessionId: autoId, consented: true, generatedAtMonoMs: 0,
    observerExport: { summary: { blob: "x".repeat(500000) },
      provenance: {} },
    maxBytes: 8192,
  });
  assert.ok(new TextEncoder().encode(JSON.stringify(payload)).length <= 8192);
  assert.equal(payload.observerOmitted, true);
});

/* --- wiring / flag-off zero change (source assertions) --- */
check("wiring: panel renders only when preflight enabled + not declined", () =>
  assert.match(page, /jtcePreflightEnabled && !jtcePreflightDeclined/));
check("wiring: mount returns flag-off before enabling anything", () =>
  assert.match(page, /if \(!readJtceFlag\(\)\) return;/));
check("wiring: sampling loop start gated on enabled+consent+flag", () =>
  assert.match(page,
    /!jtcePreflightEnabledRef\.current \|\|\s*\n?\s*!jtcePreflightConsentRef\.current \|\| !readJtceFlag\(\)/));
check("wiring: loop is sole research frame source while running", () =>
  assert.match(page, /!jtceSamplingLoopRef\.current\?\.running/));
check("wiring: call-live callback needs consent in preflight mode", () =>
  assert.match(page,
    /jtcePreflightEnabledRef\.current\s*\n?\s*\? jtcePreflightConsentRef\.current/));
check("wiring: consent screen + one-tap export testids present", () => {
  for (const id of ["jtce-preflight-consent",
    "jtce-preflight-consent-button", "jtce-preflight-decline",
    "jtce-preflight-panel", "jtce-preflight-export",
    "jtce-preflight-semantic-unavailable",
    "jtce-preflight-session-id"]) {
    assert.ok(panel.includes(`data-testid="${id}"`), id);
  }
  assert.match(panel, /CONVERSATION_CARDS\.map/);
  assert.match(panel, /FEEDBACK_QUESTIONS\.map/);
});
check("wiring: preflight module makes no provider/network calls", () => {
  assert.doesNotMatch(preflightSrc, /fetch\(|XMLHttpRequest|WebSocket/);
  assert.doesNotMatch(page, /jtceResearchRef\.current\?\.(execute|recover|replay)/);
});
check("wiring: export downloads a file (no dev tools needed)", () => {
  assert.match(page, /jtce-preflight-\$\{jtcePreflightSessionIdRef/);
  assert.match(page, /buildPreflightDiagnostic\(/);
});

console.log(`\njtce-r57b0-preflight: ${passed} checks passed`);
