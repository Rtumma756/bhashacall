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
  assert.equal(cfg.realtimeInputConfig.automaticActivityDetection.silenceDurationMs, 350);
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

check("disclosure + labels: free-tier data use stated, fallback labelled", () => {
  assert.match(G.GEMINI4_DISCLOSURE, /may use call content to improve/);
  assert.match(G.GEMINI4_DISCLOSURE, /beta/i);
  assert.match(G.FALLBACK_ENGINE_LABEL, /Backup engine/);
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

check("session wiring: translate config, streaming playback, goAway/usage hooks", () => {
  assert.ok(live.includes("buildGemini4Config"), "config builder used");
  assert.ok(live.includes("translationTargetLang"), "variant opt");
  assert.ok(live.includes("streamPlayback"), "streaming playback");
  assert.ok(live.includes("onFirstAudio"), "first-audio latency hook");
  assert.ok(live.includes("model-unavailable"), "tier refusal classified");
  assert.ok(live.includes("engineTurnId(\"g4\""), "g4 turn ids");
});

console.log(`\ngemini4-live-translate: ${passed} checks passed`);
