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
  // Pretty downloaded bytes bounded; injected blob stripped
  // by the whitelist (observer summary rebuilt from known keys).
  assert.ok(J.preflightExportByteLength(payload) <= 8192);
  assert.ok(!JSON.stringify(payload).includes("xxxx"));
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

/* --- QA NO-SHIP fix round --- */
check("HIGH1 corrections card: full warehouse script in-app", () => {
  const card = J.CONVERSATION_CARDS.find((c) => c.id === "corrections");
  for (const frag of ["15 boxes", "warehouse 14", "gate 3",
    "Do not unload them yet", "Correction: 40 boxes, not 15",
    "Warehouse 40, not 14", "Gate 3 stays the same",
    "Do not unload until I authorize it"]) {
    assert.ok(card.say.includes(frag), frag);
  }
  for (const frag of ["40 boxes", "warehouse 40", "gate 3",
    "do not unload"]) assert.ok(card.check.includes(frag), frag);
  assert.ok(panel.includes("CONVERSATION_CARDS.map"));
});
check("HIGH2 consent: never stored, stored session cannot bypass", () => {
  // No preflight storage write/read of consent or session id.
  assert.doesNotMatch(page,
    /sessionStorage\.setItem\(PREFLIGHT_STORAGE_KEY/);
  assert.doesNotMatch(page,
    /sessionStorage\.getItem\(PREFLIGHT_STORAGE_KEY/);
  assert.match(page,
    /sessionStorage\.removeItem\(PREFLIGHT_STORAGE_KEY\)/);
  assert.doesNotMatch(page, /stored\?\.consented/);
  // Duplicate params deny even though a stored session might exist.
  assert.equal(J.parsePreflightMode(
    PRE + "&jtce-preflight=1", HOST).enabled, false);
  assert.equal(J.parsePreflightMode(
    "?jtce=1&jtce=1&jtce-preflight=1", HOST).enabled, false);
  // Reload = fresh consent screen claims in panel + lib.
  assert.match(panel, /one call on this page/);
  assert.match(preflightSrc, /reload requires a fresh tap/);
});
check("HIGH2 consent: end call clears collection consent", () => {
  assert.match(page, /Consent is one call only: ending/);
  assert.match(page,
    /jtcePreflightConsentRef\.current = false;\s*\n\s*setJtcePreflightConsented\(false\);/);
  assert.match(panel, /jtce-preflight-reconsent/);
  assert.match(panel, /consent\s+cleared/);
});
check("MED3 withdraw: deletes D6/cards/feedback/session/refs, hook null", () => {
  const t = new J.D6ShadowPrepTracker();
  t.record({ overlapMs: 500 }); t.clear();
  assert.equal(t.decisions, 0);
  assert.deepEqual(t.summary().byState, {});
  const acc = new J.PreflightEvidenceAccumulator();
  acc.addSegment({ outcome: "ended" }); acc.clear();
  assert.equal(acc.count, 0);
  for (const frag of [
    "jtcePreflightSegmentsRef.current.clear()",
    "jtceD6TrackerRef.current = new D6ShadowPrepTracker()",
    "jtcePreflightUiRef.current = { cards: {}, feedback: {} }",
    "jtcePreflightSessionIdRef.current = null",
    "jtceSamplingLoopRef.current = null",
    "jtceResearchFinalRef.current = null",
    "setJtcePreflightEpoch",
  ]) assert.ok(page.includes(frag), frag);
  assert.match(page, /jtcePreflightDeclinedRef\.current\s*\n?\s*\? null/);
});
check("MED4 segments accumulate across drop/rejoin/end (25 min)", () => {
  const acc = new J.PreflightEvidenceAccumulator();
  const mkObs = (frames) => {
    const o = new J.ResearchObserver(
      { sessionId: autoId, buildCommit: "t", languagePair: "en-te",
        deviceClass: "ios" }, { authorized: true, capacity: 5000 });
    for (let i = 0; i < frames; i++) {
      o.ingestSpeechFrame({ monoMs: i * 50, active: i % 20 < 10 });
    }
    o.finalize(frames * 50);
    return o.exportJson({ generatedAtMonoMs: frames * 50 });
  };
  // 25 min at 50 ms = 30000 frames split over 3 segments.
  acc.addSegment({ outcome: "dropped-or-quiet-end",
    observerExport: mkObs(10000),
    sampling: { samples: 10000, onsets: 500 } });
  acc.addSegment({ outcome: "left",
    observerExport: mkObs(10000),
    sampling: { samples: 10000, onsets: 500 } });
  acc.addSegment({ outcome: "ended-for-all",
    observerExport: mkObs(10000),
    sampling: { samples: 10000, onsets: 500 } });
  assert.equal(acc.count, 3);
  const payload = J.buildPreflightDiagnostic({
    sessionId: autoId, consented: true,
    collectionConsentActive: false, generatedAtMonoMs: 1500000,
    segments: acc.exportSegments(),
    sampling: { samples: 30000, onsets: 1500, quiets: 1500 },
  });
  assert.equal(payload.evidenceSegments, 3);
  assert.deepEqual(payload.segments.map((x) => x.outcome),
    ["dropped-or-quiet-end", "left", "ended-for-all"]);
  for (const seg of payload.segments) {
    assert.equal(seg.sampling.samples, 10000);
    assert.ok(seg.observer.summary.totalEvents >= 10000,
      String(seg.observer.summary.totalEvents));
  }
  assert.equal(payload.sampling.samples, 30000);
  assert.ok(J.preflightExportByteLength(payload) <=
    J.PREFLIGHT_EXPORT_MAX_BYTES);
  // Page preserves segments on rejoin/end, never erases final.
  assert.match(page, /jtcePreflightSegmentsRef\.current\.addSegment/);
  assert.doesNotMatch(page,
    /noteUnavailable\(\s*\n?\s*performance\.now\(\), "ringCoverage",\s*\n?\s*"no-retained-pcm-ring-live"\);\s*\n\s*jtceResearchFinalRef\.current = null/);
});
check("LOW5 export: pretty downloaded bytes bounded, injected keys stripped", () => {
  const evil = "SECRET-TRANSCRIPT-TEXT";
  const payload = J.buildPreflightDiagnostic({
    sessionId: autoId, consented: true, generatedAtMonoMs: 0,
    sampling: { samples: 10, onsets: 1, transcript: evil,
      audio: evil, evilKey: evil },
    d6: { decisions: 2, byState: {
      "observed-overlap-semantic-unavailable": 2, transcript: 9 },
      transcript: evil, executedPrompts: 99 },
    observerExport: {
      provenance: { sessionId: autoId, transcript: evil },
      summary: { totalEvents: 5, transcript: evil,
        counts: { "speech-frame": 5, transcript: 7 },
        speech: { onsets: 1, transcript: evil } },
      descriptors: [{ kind: "speech-frame", monoMs: 0,
        transcript: evil, provenance: evil }],
      ranges: [{ rangeId: evil, scheduled: [[0, 10]],
        transcript: evil }],
      transcript: evil,
    },
    segments: [{ segmentIndex: 1, outcome: "ended",
      sampling: { samples: 3, transcript: evil },
      observer: { summary: { totalEvents: 3, audio: evil } },
      transcript: evil }],
  });
  const pretty = JSON.stringify(payload, null, 2);
  assert.ok(!pretty.includes(evil));
  assert.ok(!/"(transcript|audio|evilKey)"/.test(pretty));
  assert.equal(payload.d6ShadowPrep.executedPrompts, 0);
  assert.equal(payload.sampling.samples, 10);
  // Pretty bound guaranteed even with huge observer detail:
  // compact encoding fitting is NOT sufficient.
  const huge = J.buildPreflightDiagnostic({
    sessionId: autoId, consented: true, generatedAtMonoMs: 0,
    observerExport: { summary: { totalEvents: 1 },
      descriptors: Array.from({ length: 5000 }, (_, i) => ({
        kind: "overlap", monoMs: i, durationMs: i,
        provenance: "x".repeat(90) })) },
    segments: Array.from({ length: 40 }, (_, i) => ({
      segmentIndex: i + 1, outcome: "ended",
      sampling: { samples: 1000 },
      observer: { summary: { totalEvents: 1000 },
        descriptors: Array.from({ length: 500 }, (_, j) => ({
          kind: "overlap", monoMs: j, durationMs: j })) } })),
  });
  assert.ok(J.preflightExportByteLength(huge) <=
    J.PREFLIGHT_EXPORT_MAX_BYTES,
    String(J.preflightExportByteLength(huge)));
  assert.equal(huge.evidenceSegments, 40);
});
check("LOW6 D6 live states reachable + initial-active onset counted", () => {
  assert.deepEqual([...J.D6_LIVE_REACHABLE_STATES].sort(), [
    "declined-terminated", "not-observed",
    "observed-overlap-clock-uncertain",
    "observed-overlap-echo-suspected",
    "observed-overlap-semantic-unavailable"]);
  // Live wiring for each state exists in the page.
  assert.match(page, /echoSuspected: jtceEchoSuppressedTotalRef/);
  assert.match(page, /jtceD6TerminatedOverlapRef\.current = true/);
  assert.match(page,
    /jtceD6TrackerRef\.current\.record\(\{ overlapMs: 0 \}\)/);
  // Initial-active first sample is an onset, incl. playback.
  let now = 0;
  const loop = new J.SpeechSamplingLoop({
    now: () => now,
    sample: () => ({ active: now < 100, playbackActive: true }),
    onFrame: () => {},
    setIntervalFn: () => 1, clearIntervalFn: () => {},
  });
  loop.start();
  loop.tick(); now = 50; loop.tick(); now = 100; loop.tick();
  assert.equal(loop.summary().onsets, 1);
  assert.equal(loop.summary().onsetsDuringPlayback, 1);
  assert.equal(loop.summary().quiets, 1);
  loop.stop();
  // Restart for a new segment: counters accumulate, baseline
  // resets so already-active speech onsets again.
  now = 100000;
  loop.start(); loop.tick();
  assert.equal(loop.summary().onsets, 1); // quiet at 100000
  loop.stop();
  const loop2 = new J.SpeechSamplingLoop({
    now: () => 0,
    sample: () => ({ active: true, playbackActive: false }),
    onFrame: () => {},
    setIntervalFn: () => 1, clearIntervalFn: () => {},
  });
  loop2.start(); loop2.tick(); loop2.stop();
  loop2.start(); loop2.tick(); // new segment, still active
  assert.equal(loop2.summary().onsets, 2);
  assert.equal(loop2.summary().samples, 2);
});
check("samplingDelta: per-segment counters from cumulative loop", () => {
  const d = J.samplingDelta(
    { samples: 300, onsets: 9, quiets: 8, unavailableSamples: 2,
      samplesDuringPlayback: 100, onsetsDuringPlayback: 3,
      quietsDuringPlayback: 2, maxGapMs: 60, intervalMs: 50,
      running: false, lastSampleMonoMs: 999 },
    { samples: 100, onsets: 4, quiets: 4, unavailableSamples: 2,
      samplesDuringPlayback: 40, onsetsDuringPlayback: 1,
      quietsDuringPlayback: 1 });
  assert.equal(d.samples, 200);
  assert.equal(d.onsets, 5);
  assert.equal(d.unavailableSamples, 0);
});



/* --- re-QA residual 1: centralized finalize, every path --- */
check("lifecycle: endCall finalize + teardown repeat = one segment, consent cleared once", () => {
  const lc = new J.PreflightSegmentLifecycle();
  const acc = new J.PreflightEvidenceAccumulator();
  const finalize = (outcome) => {
    const r = lc.finalizeSegment();
    if (r.finalized) acc.addSegment({ outcome });
    return r;
  };
  lc.noteConsent();
  assert.equal(lc.beginSegment(), true);
  assert.equal(lc.beginSegment(), false); // never double-bind
  assert.deepEqual(finalize("ended"),
    { finalized: true, clearConsent: true }); // endCall
  assert.equal(lc.consentActive, false);
  // Teardown 900 ms later: idempotent, no double segment.
  assert.deepEqual(finalize("ended"),
    { finalized: false, clearConsent: false });
  assert.equal(acc.count, 1);
});
check("lifecycle: reconsent in 900ms window survives teardown, binds next segment", () => {
  const lc = new J.PreflightSegmentLifecycle();
  lc.noteConsent(); lc.beginSegment();
  assert.deepEqual(lc.finalizeSegment(),
    { finalized: true, clearConsent: true }); // endCall
  lc.noteConsent(); // reconsent tap inside the window
  assert.deepEqual(lc.finalizeSegment(),
    { finalized: false, clearConsent: false }); // teardown
  assert.equal(lc.consentActive, true);
  // Next call collects under the reconsent, then clears it.
  assert.equal(lc.beginSegment(), true);
  assert.deepEqual(lc.finalizeSegment(),
    { finalized: true, clearConsent: true });
  assert.equal(lc.consentActive, false);
});
check("lifecycle: pre-call consent survives initial teardown, consumed by segment", () => {
  const lc = new J.PreflightSegmentLifecycle();
  lc.noteConsent(); // consent screen, before create/join
  // create/join attempt-0 teardown + cancel-waiting teardown:
  assert.deepEqual(lc.finalizeSegment(),
    { finalized: false, clearConsent: false });
  assert.equal(lc.consentActive, true);
  assert.equal(lc.beginSegment(), true);
  // Teardown-only failure (room-full/join/data error):
  assert.deepEqual(lc.finalizeSegment(),
    { finalized: true, clearConsent: true });
});
check("lifecycle: reconsent during active segment not cleared by its finalize", () => {
  const lc = new J.PreflightSegmentLifecycle();
  lc.noteConsent(); lc.beginSegment();
  lc.noteConsent(); // newer generation supersedes
  assert.deepEqual(lc.finalizeSegment(),
    { finalized: true, clearConsent: false });
  assert.equal(lc.consentActive, true);
  assert.equal(lc.beginSegment(), true);
});
check("lifecycle: no consent = no segment; withdraw reset monotonic", () => {
  const lc = new J.PreflightSegmentLifecycle();
  assert.equal(lc.beginSegment(), false);
  const g1 = lc.noteConsent(); lc.beginSegment();
  lc.reset(); // decline/withdraw
  assert.equal(lc.consentActive, false);
  assert.equal(lc.segmentActive, false);
  assert.deepEqual(lc.finalizeSegment(),
    { finalized: false, clearConsent: false });
  assert.ok(lc.noteConsent() > g1); // generation never aliases
});
check("setup-failed outcome preserved in segment + export", () => {
  const acc = new J.PreflightEvidenceAccumulator();
  acc.addSegment({ outcome: "setup-failed" });
  assert.equal(acc.exportSegments()[0].outcome, "setup-failed");
  const payload = J.buildPreflightDiagnostic({
    sessionId: autoId, consented: true,
    collectionConsentActive: false, generatedAtMonoMs: 0,
    segments: acc.exportSegments() });
  assert.equal(payload.segments[0].outcome, "setup-failed");
  assert.ok(J.PREFLIGHT_SEGMENT_OUTCOMES.includes("setup-failed"));
});
check("wiring: ONE central finalize; teardown+endCall+failRejoin share it", () => {
  // Exactly one segment-add site in the page (the helper).
  assert.equal(
    page.split("jtcePreflightSegmentsRef.current.addSegment").length - 1, 1);
  assert.match(page,
    /const jtceFinalizeResearchSegment = useCallback\(/);
  // Helper stops loop, finalizes lifecycle, clears consent.
  const helper = page.slice(
    page.indexOf("const jtceFinalizeResearchSegment"),
    page.indexOf("const jtcePreflightExport"));
  assert.match(helper, /jtceSamplingLoopRef\.current\?\.\s*stop\(\)/);
  assert.match(helper, /finalizeSegment\(\)/);
  assert.match(helper, /segment\.clearConsent/);
  assert.match(helper, /segment\.finalized/);
  // Teardown runs it first, with the caller's outcome.
  assert.match(page,
    /const teardown = useCallback\(\(outcome = "ended"\) => \{\s*\n(?:.*\n)*?\s*jtceFinalizeResearchSegment\(outcome\);/);
  // endCall runs it with the categorical outcome.
  assert.match(page, /jtceFinalizeResearchSegment\(\s*\n?\s*opts\?\.endForAll/);
  // Failed rejoin (no teardown) finalizes as setup-failed.
  assert.match(page,
    /const failRejoin = useCallback\(\(message: string\) => \{[\s\S]*?jtceFinalizeResearchSegment\("setup-failed"\);/);
});
check("wiring: room-full/join-failure/data-error teardowns are setup-failed", () => {
  // handleFull (room-full) via teardownRef.
  assert.match(page, /teardownRef\.current\("setup-failed"\)/);
  // join-failure + data-connection error + setup errors:
  // busy room, server unreachable x2, room unreachable x2
  // (data-conn error + unavailable), nobody-waiting x2.
  assert.ok(
    page.split('teardown("setup-failed")').length - 1 >= 7,
    String(page.split('teardown("setup-failed")').length - 1));
  assert.match(page,
    /This call is full[\s\S]{0,200}teardownRef\.current\("setup-failed"\)/);
  assert.match(page,
    /Could not reach that room[\s\S]{0,200}teardown\("setup-failed"\)/);
});
check("wiring: reconsent in teardown window spawns no segment", () => {
  assert.match(page,
    /screenRef\.current === "calling" &&\s*\n\s*!tearingDownRef\.current\) jtceCreateResearchObserver\(\)/);
  assert.match(page, /jtceSegmentLifecycleRef\.current\.noteConsent\(\)/);
  assert.match(page, /jtceSegmentLifecycleRef\.current\.beginSegment\(\)/);
});

/* --- re-QA residual 2: decline latch, no legacy fallback --- */
const LEGACY = "?jtce=1&jtce-research=sess-57001-a&jtce-consent=1";
const pageAuth = (over) => J.resolvePageResearchAuth({
  searchParams: LEGACY, hostname: HOST, preflightEnabled: false,
  inAppConsent: false, autoSessionId: null,
  legacyAuthBlocked: false, ...over });
check("latch: legacy URL alone (no preflight) still authorizes", () => {
  const a = pageAuth({});
  assert.equal(a.authorized, true);
  assert.equal(a.sessionId, "sess-57001-a");
});
check("latch: valid preflight presence never legacy-fallbacks", () => {
  for (const suffix of ["&jtce-preflight=1", "&jtce-preflight=true",
      "&jtce-preflight=0", "&jtce-preflight=", "&jtce-preflight"]) {
    const a = pageAuth({ searchParams: LEGACY + suffix });
    assert.equal(a.authorized, false, suffix);
    assert.equal(a.sessionId, null, suffix);
    assert.ok(a.reasons.includes(
      "legacy-auth-blocked-preflight-presence-or-decline"), suffix);
  }
});
check("latch: duplicate preflight param never legacy-fallbacks", () => {
  for (const suffix of ["&jtce-preflight=1&jtce-preflight=1",
      "&jtce-preflight=1&jtce-preflight=0",
      "&jtce-preflight=0&jtce-preflight=1"]) {
    assert.equal(pageAuth({ searchParams: LEGACY + suffix })
      .authorized, false, suffix);
  }
  assert.equal(J.hasPreflightParam(LEGACY), false);
  assert.equal(J.hasPreflightParam(LEGACY + "&jtce-preflight=0"), true);
  assert.equal(J.hasPreflightParam(""), false);
  assert.equal(J.hasPreflightParam(null), false);
});
check("latch: decline/withdraw blocks legacy rest of load, even rewritten URL", () => {
  // After decline the URL may be rewritten (preflight param
  // dropped, legacy params retained or re-added): latch wins.
  for (const searchParams of [LEGACY, LEGACY + "&jtce-preflight=1",
      "?room=abc123&jtce=1&jtce-research=sess-57001-a&jtce-consent=1"]) {
    const a = pageAuth({ searchParams, legacyAuthBlocked: true });
    assert.equal(a.authorized, false, searchParams);
    assert.equal(a.sessionId, null, searchParams);
  }
});
check("latch: preflight path unaffected by latch; consent still required", () => {
  // Established preflight mode + latch (set at load) + tap:
  const ok = pageAuth({ searchParams: "?room=abc123&jtce=1",
    preflightEnabled: true, inAppConsent: true,
    autoSessionId: autoId, legacyAuthBlocked: true });
  assert.equal(ok.authorized, true);
  assert.equal(ok.sessionId, autoId);
  // No tap: legacy params in the link do not authorize.
  const no = pageAuth({ searchParams: LEGACY + "&jtce-preflight=1",
    preflightEnabled: true, inAppConsent: false,
    autoSessionId: autoId, legacyAuthBlocked: true });
  assert.equal(no.authorized, false);
});
check("wiring: latch set at load + decline/withdraw, never cleared", () => {
  assert.match(page,
    /hasPreflightParam\(window\.location\.search\)\) \{\s*\n\s*jtceLegacyAuthBlockedRef\.current = true;/);
  const clearAll = page.slice(
    page.indexOf("const jtcePreflightClearAll = useCallback"),
    page.indexOf("const jtcePreflightDecline ="));
  assert.match(clearAll, /jtceLegacyAuthBlockedRef\.current = true;/);
  assert.match(clearAll, /jtceSegmentLifecycleRef\.current\.reset\(\)/);
  // No code path clears the latch (init is useRef(false)).
  assert.doesNotMatch(page, /jtceLegacyAuthBlockedRef\.current = false/);
  // Consent tap does not clear it either.
  const consent = page.slice(
    page.indexOf("const jtcePreflightConsent = useCallback"),
    page.indexOf("const jtcePreflightClearAll = useCallback"));
  assert.doesNotMatch(consent, /jtceLegacyAuthBlockedRef/);
});
check("wiring: creator + call-live gate resolve via latch, no raw legacy parse", () => {
  assert.doesNotMatch(page, /parseResearchAuth\(/);
  assert.doesNotMatch(page, /resolvePreflightResearchAuth\(/);
  assert.ok(page.split("resolvePageResearchAuth({").length - 1 >= 2);
  assert.match(page,
    /legacyAuthBlocked: jtceLegacyAuthBlockedRef\.current/);
  assert.match(page,
    /legacyAuthBlocked:\s*\n\s*jtceLegacyAuthBlockedRef\.current/);
});

console.log(`\njtce-r57b0-preflight: ${passed} checks passed`);
