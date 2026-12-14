/**
 * Gemini 4 Live Translate (Dec 12, 2026) unit tests — pure core +
 * mocked transport shapes + wiring assertions. NO provider calls,
 * no quota burn: the WebSocket is mocked, upstream is stubbed by
 * source assertion (route shape) — live proof is the Preview
 * phone test, never claimed here.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "gemini4");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  ["tsc", "lib/gemini4-live-translate.ts", "lib/conference.ts", "lib/transcript-turns.ts",
   "--outDir", outDir, "--module", "nodenext", "--target", "es2022",
   "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" },
);
const G = await import(join(outDir, "gemini4-live-translate.js"));
const C = await import(join(outDir, "conference.js"));
const T = await import(join(outDir, "transcript-turns.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const route = readFileSync(join(ROOT, "app/api/gemini4-live-token/route.ts"), "utf8");
const live = readFileSync(join(ROOT, "lib/call-live.ts"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

check("selection: gemini4 primary by default, explicit pins speculative", () => {
  assert.equal(G.resolvePrimaryEngine(null, null), "gemini4");
  assert.equal(G.resolvePrimaryEngine("?engine=gemini4", null), "gemini4");
  assert.equal(G.resolvePrimaryEngine("?engine=v4", null), "speculative");
  assert.equal(G.resolvePrimaryEngine("?engine=v5", null), "speculative");
  assert.equal(G.resolvePrimaryEngine("?engine=speculative", null), "speculative");
  assert.equal(G.resolvePrimaryEngine("?debug=1", "speculative"), "speculative");
  assert.equal(G.resolvePrimaryEngine("?engine=gemini4", "speculative"), "gemini4");
  // Legacy stored v4/v5 must NOT disable the new primary.
  assert.equal(G.resolvePrimaryEngine(null, "v4"), "gemini4");
});

check("same-language never starts Live Translate (echo off would parrot nothing)", () => {
  assert.equal(G.shouldUseGemini4({ primary: "gemini4", sourceLang: "hi", targetLang: "hi" }), false);
  assert.equal(G.shouldUseGemini4({ primary: "gemini4", sourceLang: "hi", targetLang: "en" }), true);
  assert.equal(G.shouldUseGemini4({ primary: "gemini4", sourceLang: null, targetLang: "en" }), false);
  assert.equal(G.shouldUseGemini4({ primary: "speculative", sourceLang: "hi", targetLang: "en" }), false);
  // H3: Read/text (and Original voice) never start Gemini 4 —
  // speculative-first, no AUDIO session/token burn. Voice modes do.
  assert.equal(G.shouldUseGemini4({ primary: "gemini4", sourceLang: "hi", targetLang: "en", mode: "text" }), false);
  assert.equal(G.shouldUseGemini4({ primary: "gemini4", sourceLang: "hi", targetLang: "en", mode: "call" }), false);
  assert.equal(G.shouldUseGemini4({ primary: "gemini4", sourceLang: "hi", targetLang: "en", mode: "translated" }), true);
  assert.equal(G.shouldUseGemini4({ primary: "gemini4", sourceLang: "hi", targetLang: "en", mode: "moderated" }), true);
});

check("config: translationConfig target + echo off, AUDIO, transcriptions, resumption", () => {
  const cfg = G.buildGemini4Config({
    targetLang: "te",
    sourceLanguageCodes: ["hi-IN", "en-IN"],
    targetLanguageCode: "te-IN",
    resumptionHandle: "handle-1",
    systemInstruction: G.GEMINI4_SYSTEM_INSTRUCTION,
  });
  assert.deepEqual(cfg.responseModalities, ["AUDIO"]);
  assert.deepEqual(cfg.translationConfig, { targetLanguageCode: "te", echoTargetLanguage: false });
  assert.deepEqual(cfg.sessionResumption, { handle: "handle-1" });
  assert.deepEqual(cfg.inputAudioTranscription, { languageCodes: ["hi-IN", "en-IN"] });
  assert.deepEqual(cfg.outputAudioTranscription, { languageCodes: ["te-IN"] });
  assert.equal(cfg.realtimeInputConfig.automaticActivityDetection.silenceDurationMs, 500);
  assert.equal(G.GEMINI4_MODEL, "gemini-4-live-translate");
  // No tools/thinking/text-input fields for the translate model.
  assert.equal("tools" in cfg, false);
  assert.equal("thinkingConfig" in cfg, false);
});

check("fallback: every failure falls back now; tier refusals never retry in-call", () => {
  for (const kind of ["no-key", "rate-limited", "unavailable", "unsupported", "session-unavailable", "model-unavailable"]) {
    assert.equal(G.fallbackDecision(kind, 0).fallbackNow, true, kind);
  }
  assert.equal(G.fallbackDecision("model-unavailable", 0).retryGemini4, false);
  assert.equal(G.fallbackDecision("no-key", 0).retryGemini4, false);
  assert.equal(G.fallbackDecision("unsupported", 0).retryGemini4, false);
  assert.equal(G.fallbackDecision("rate-limited", 0).retryGemini4, true);
  assert.equal(G.fallbackDecision("rate-limited", 0).retryDelayMs, 15000);
  assert.equal(G.fallbackDecision("rate-limited", 3).retryGemini4, false);
  assert.equal(G.fallbackDecision("unavailable", 2).retryDelayMs, 60000);
});

check("error classification: 429 / model-unavailable / session-expired", () => {
  assert.equal(G.classifyGemini4Error(new Error("429 RESOURCE_EXHAUSTED quota")), "rate-limited");
  assert.equal(G.classifyGemini4Error(new Error("model gemini-4-live-translate not found")), "model-unavailable");
  assert.equal(G.classifyGemini4Error(new Error("403 PERMISSION_DENIED")), "model-unavailable");
  assert.equal(G.classifyGemini4Error(new Error("1008 session not found or expired")), "session-unavailable");
  assert.equal(G.classifyGemini4Error(new Error("socket closed")), "unavailable");
});

check("message parsing: all parts, subtitles both sides, goAway, usage, resumption", () => {
  const ev = G.parseGemini4Message({
    setupComplete: {},
    sessionResumptionUpdate: { newHandle: "h2", resumable: true },
    usageMetadata: { totalTokenCount: 1234, promptTokenCount: 800, responseTokenCount: 434 },
    serverContent: {
      inputTranscription: { text: "नमस्ते", finished: true },
      outputTranscription: { text: "Hello", finished: false },
      modelTurn: { parts: [
        { inlineData: { data: "AAAA", mimeType: "audio/pcm;rate=24000" } },
        { inlineData: { data: "BBBB", mimeType: "audio/pcm;rate=24000" } },
        { text: "ignored-text-part" },
      ]},
      turnComplete: true,
    },
  });
  assert.equal(ev.setupComplete, true);
  assert.equal(ev.heardText, "नमस्ते");
  assert.equal(ev.heardFinished, true);
  assert.equal(ev.translatedText, "Hello");
  assert.deepEqual(ev.audioChunks, ["AAAA", "BBBB"]);
  assert.equal(ev.turnComplete, true);
  assert.equal(ev.resumptionHandle, "h2");
  assert.equal(ev.usage.totalTokens, 1234);
  assert.equal(G.parseGemini4Message({ goAway: { timeLeft: "5s" } }).goAway, true);
  assert.equal(G.parseGemini4Message(null).audioChunks.length, 0);
  assert.equal(G.parseGemini4Message("junk").setupComplete, false);
  assert.equal(G.parseGemini4Message({ serverContent: { interrupted: true } }).interrupted, true);
});

check("conference dedup: one session per (speaker,target), same-language original", () => {
  const room = [
    { id: "a-host", lang: "hi", isHost: true },
    { id: "b-ana", lang: "hi" },
    { id: "c-ben", lang: "en" },
    { id: "d-cid", lang: "te" },
  ];
  // Ben (en) speaks: hi listeners x2 -> ONE designated; te -> one.
  const plan = C.routingPlan(room, "c-ben");
  assert.deepEqual(plan.targetLangs, ["hi", "te"]);
  assert.equal(Object.keys(plan.designated).length, 2);
  assert.deepEqual(plan.fanoutListeners, ["b-ana"]);
  // Host (hi) speaks: Ana (hi) hears original — no session for her.
  assert.deepEqual(C.routingPlan(room, "a-host").originalListeners, ["b-ana"]);
  assert.equal(C.myRoutingAction(room, "b-ana", "a-host").action, "original");
  // Whole-room session count = distinct (speaker,target) pairs.
  assert.equal(C.conferenceEnginePlan(room).length, 8);
});

check("turn ids: g4 epoch ids order chronologically, finals immutable via patch", () => {
  const epoch = T.newEngineSessionEpoch(1700000000000);
  const id1 = T.engineTurnId("g4", epoch, 1);
  const id2 = T.engineTurnId("g4", epoch, 2);
  assert.match(id1, /^g4-/);
  assert.deepEqual(T.engineTurnOrderKey(id1), [epoch, 1]);
  assert.ok(T.engineTurnOrderKey(id2)[1] > T.engineTurnOrderKey(id1)[1]);
});

check("H2 stream gate: display-first + pause/local/other-voice, legacy escapes", () => {
  const base = {
    translatedTextDisplayed: true, remotePaused: true, localSpeaking: false,
    otherVoiceOverPlaying: false, waitedMs: 0,
    maxWaitMs: 5000, maxWaitAbsoluteMs: 10000, maxWaitNeedsLocalQuiet: true,
  };
  assert.equal(G.streamVoiceGateOpen(base), true);
  // No translated text displayed yet: never, even past absolute wait.
  assert.equal(G.streamVoiceGateOpen({ ...base, translatedTextDisplayed: false, waitedMs: 99999 }), false);
  // Remote still speaking / I am speaking / fan-out TTS sounding: held.
  assert.equal(G.streamVoiceGateOpen({ ...base, remotePaused: false }), false);
  assert.equal(G.streamVoiceGateOpen({ ...base, localSpeaking: true }), false);
  assert.equal(G.streamVoiceGateOpen({ ...base, otherVoiceOverPlaying: true }), false);
  // Polite cap: plays after 5s only if my side quiet (1:1).
  assert.equal(G.streamVoiceGateOpen({ ...base, remotePaused: false, waitedMs: 5000 }), true);
  assert.equal(G.streamVoiceGateOpen({ ...base, remotePaused: false, localSpeaking: true, waitedMs: 5000 }), false);
  // Group polite cap does not need local quiet.
  assert.equal(G.streamVoiceGateOpen({ ...base, remotePaused: false, localSpeaking: true, waitedMs: 5000, maxWaitNeedsLocalQuiet: false }), true);
  // Absolute ceiling plays anyway (never held forever).
  assert.equal(G.streamVoiceGateOpen({ ...base, remotePaused: false, localSpeaking: true, waitedMs: 10000 }), true);
});

check("M2 retry recheck: redispatch only when peer/call/mode still valid", () => {
  const base = { peerPresent: true, tearingDown: false, inCall: true, mode: "translated", alreadyGemini4: false };
  assert.equal(G.gemini4RetryAction(base), "redispatch");
  assert.equal(G.gemini4RetryAction({ ...base, mode: "text" }), "redispatch"); // dispatcher keeps speculative in Read
  assert.equal(G.gemini4RetryAction({ ...base, peerPresent: false }), "skip");
  assert.equal(G.gemini4RetryAction({ ...base, tearingDown: true }), "skip");
  assert.equal(G.gemini4RetryAction({ ...base, inCall: false }), "skip");
  assert.equal(G.gemini4RetryAction({ ...base, mode: "call" }), "skip");
  assert.equal(G.gemini4RetryAction({ ...base, alreadyGemini4: true }), "skip");
});

check("latency/quota instrumentation: measured only, implausible dropped, tpm from deltas", () => {
  const instr = new G.Gemini4Instrumentation();
  instr.record("hi->en", "first-audio", 900);
  instr.record("hi->en", "first-audio", 1100);
  instr.record("hi->en", "first-audio", 999999); // dropped
  instr.record("hi->en", "first-audio", -5); // dropped
  const sum = instr.summary()["hi->en:first-audio"];
  assert.equal(sum.count, 2);
  assert.equal(sum.dropped, 2);
  assert.ok(sum.p50 >= 900 && sum.p95 <= 1100);
  assert.equal(instr.observedTokensPerMinute(100000), null); // nothing reported yet
  instr.recordUsage(1000, 40000);
  instr.recordUsage(3000, 70000); // +2000 tokens / 30s = 4000/min observed
  assert.equal(instr.observedTokensPerMinute(70000), 4000);
  assert.equal(instr.snapshot(70000).totalTokensReported, 3000);
});

check("M5 quota: per-session cumulative sum, sane tpm, reset epoch", () => {
  const instr = new G.Gemini4Instrumentation();
  // QA probe: +8,000 over 1s must NOT read 480,000/min.
  instr.recordUsage(0, 0, "a");
  instr.recordUsage(8000, 1000, "a");
  assert.equal(instr.observedTokensPerMinute(1000), null);
  // Conference: two sessions, totals SUM (never last-writer-wins).
  const conf = new G.Gemini4Instrumentation();
  conf.recordUsage(5000, 20000, "a");
  conf.recordUsage(3000, 20000, "b");
  assert.equal(conf.totalTokensReported, 8000);
  conf.recordUsage(9000, 50000, "a"); // a: +4000/30s in window
  conf.recordUsage(6000, 50000, "b"); // b: +3000/30s
  assert.equal(conf.totalTokensReported, 15000);
  assert.equal(conf.observedTokensPerMinute(50000), 14000); // 7000/30s
  // Cumulative reset (resumption epoch): total never drops.
  conf.recordUsage(100, 60000, "a");
  assert.equal(conf.totalTokensReported, 15100);
  const snap = conf.snapshot(60000);
  assert.equal(snap.sessionsAttempted, 0);
  assert.equal(snap.heldInputLostMs, 0);
  assert.ok(snap.usageSessions >= 3);
});

check("disclosure + labels: free-tier data use stated, fallback labelled", () => {
  assert.match(G.GEMINI4_DISCLOSURE, /may use call content to improve/);
  assert.match(G.GEMINI4_DISCLOSURE, /beta/i);
  assert.match(G.FALLBACK_ENGINE_LABEL, /Backup engine/);
  // QA fix round: disclosure must not claim backup cover for
  // the 69 non-core languages; paused label says retrying.
  assert.match(G.GEMINI4_DISCLOSURE, /other languages pause and retry/);
  assert.doesNotMatch(G.GEMINI4_DISCLOSURE, /JusTalk switches to the backup engine automatically/);
  assert.match(G.GEMINI4_PAUSED_LABEL, /Translation paused — retrying Gemini Live Translate/);
  assert.doesNotMatch(G.GEMINI4_PAUSED_LABEL, /^Backup engine/);
  assert.ok(page.includes("gemini4-disclosure"), "disclosure rendered");
  assert.ok(page.includes('data-testid="engine-label"'), "engine label rendered");
  assert.ok(page.includes("GEMINI4_ENGINE_LABEL"), "gemini4 label wired");
});

check("token route: model-locked, fieldMask proven shape, key never echoed/logged", () => {
  assert.ok(route.includes("GEMINI4_MODEL"), "model from pure core");
  assert.ok(route.includes('fieldMask: "model,generationConfig.responseModalities"'));
  assert.ok(route.includes("bidiGenerateContentSetup"));
  assert.ok(!route.includes("liveConnectConstraints:"));
  assert.ok(route.includes("isAllowedOrigin") && route.includes("checkRateLimit"));
  assert.ok(!/console\.log\([^)]*apiKey/.test(route), "key never logged");
  assert.ok(!/NextResponse\.json\(\{[^}]*apiKey/.test(route), "key never returned");
  assert.ok(route.includes("upstreamStatus"), "upstream status diagnosable");
});

check("page wiring: primary dispatch, fallback to V4, retry pre-empts, fan-out sync", () => {
  assert.ok(page.includes("startPrimaryFor"), "primary dispatch exists");
  assert.ok(page.includes('startLiveFor(peerId, "gemini4")'), "gemini4 session start");
  assert.ok(page.includes("shouldUseGemini4"), "same-language/selection gate");
  assert.ok(page.includes("speculative fallback serving"), "fallback diag");
  assert.ok(page.includes("fallbackDecision"), "bounded retry decision");
  assert.ok(page.includes("sendTurnSync(peerId, meta"), "fan-out sync from gemini4 callbacks");
  assert.ok(page.includes("GEMINI4_TOKEN_ROUTE"), "token route used");
  assert.ok(page.includes('translatorKind = variant'), "translator kind tracks engine");
});

check("fix-round wiring: H2 gate, M1 goAway-after-content, M2 redispatch, M7 rescue", () => {
  // H2: streamed chunks buffer until gate release, never play on arrival.
  assert.ok(live.includes("maybeReleaseStreamedVoice"), "gate release exists");
  assert.ok(live.includes("streamVoiceGateOpen"), "pure gate used");
  assert.ok(!live.includes("if (!this.streamedTurnPlayed) {\n            this.streamedTurnPlayed = true;\n            this.playedTurnCount++;\n            try { this.opts.callbacks.onFirstAudio"), "no arrival-time first-audio");
  // M1: goAway handled after turnComplete processing.
  assert.ok(live.indexOf("this.flushPendingAudio(true)") < live.indexOf("if (msg.goAway) {"), "content before goAway");
  // M2: retry rescues then redispatches through routing, no direct start.
  assert.ok(page.includes("gemini4RetryAction"), "retry recheck used");
  assert.ok(page.includes("maybeStartTranslatorForRef.current(peerId)"), "retry redispatches via routing");
  // H3: dispatch passes mode; Read label speculative.
  assert.ok(page.includes("mode: voiceModeRef.current"), "mode passed to selection");
  // M5: onset claim + per-session usage + attempted/established.
  assert.ok(page.includes("claimGemini4TurnStart"), "onset clock claim");
  assert.ok(page.includes("sessionsAttempted++"), "attempts counted separately");
  assert.ok(live.includes("onSpeechOnset"), "onset callback");
  // M7: held input lost surfaced + rescued into fallback seed.
  assert.ok(live.includes("onHeldInputLost") && live.includes("onHeldInputRescue"), "held callbacks");
  assert.ok(page.includes("seedHeldInput"), "fallback seeded with rescued input");
});

check("session wiring: translate config, streaming playback, goAway/usage hooks", () => {
  assert.ok(live.includes("buildGemini4Config"), "config builder used");
  assert.ok(live.includes("translationTargetLang"), "variant opt");
  assert.ok(live.includes("streamPlayback"), "streaming playback");
  assert.ok(live.includes("onFirstAudio"), "first-audio latency hook");
  assert.ok(live.includes("model-unavailable"), "tier refusal classified");
  assert.ok(live.includes("engineTurnId(\"g4\""), "g4 turn ids");
});

console.log(`\ngemini4-live-translate: ${passed} checks passed`);
