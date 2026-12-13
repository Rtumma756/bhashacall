/**
 * Host-parity + leg-drop regression (Dec 13, 2026 phone test
 * 16:53-16:56 EST). Log: host delivered 12 / guest 8,
 * speculative host 9 median 514ms / guest 17 median 373ms,
 * dropped-no-speech host 131 / guest 83, dropped-quiet host 14
 * / guest 55, all-legs-failed host 21 / guest 18, turnsPlayed 0.
 * Chunked fallback dead both: OpenRouter 400 x5/device,
 * Groq-Whisper 400 x5 guest, Gemini transcribe 400 x4/device,
 * rescue 502/429, WebSpeech not-allowed x4 guest. Budget killed
 * the session 4x/device; 7 Live opens/device. Host RMS
 * 0.000-0.002 vs gate 0.004; silence gate blocked host confirm
 * 13x, guest 0x.
 *
 * Root cause pinned here: turn blobs were headerless
 * mid-stream MediaRecorder slices after turn 1 — every leg
 * 400'd the shape. Turn audio is now PCM-sliced WAV.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const outDir = join(process.cwd(), ".unit-tmp", "parity");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  [
    "tsc",
    "lib/leg-cooldown.ts",
    "lib/stt-capture.ts",
    "lib/v4-routing.ts",
    "lib/v5-latency.ts",
    "lib/transcript-turns.ts",
    "lib/v5-outcome-ledger.ts",
    "lib/openrouter-client.ts",
    "lib/gemini-client.ts",
    "--outDir", outDir,
    "--module", "nodenext",
    "--target", "es2022",
    "--moduleResolution", "nodenext",
    "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);
const C = await import(join(outDir, "leg-cooldown.js"));
const S = await import(join(outDir, "stt-capture.js"));
const R = await import(join(outDir, "v4-routing.js"));
const L = await import(join(outDir, "v5-latency.js"));
const T = await import(join(outDir, "transcript-turns.js"));
const O = await import(join(outDir, "v5-outcome-ledger.js"));
const OR = await import(join(outDir, "openrouter-client.js"));
const G = await import(join(outDir, "gemini-client.js"));
const v4 = readFileSync("lib/call-v4.ts", "utf8");
const groq = readFileSync("lib/call-groq.ts", "utf8");
const ws = readFileSync("lib/call-webspeech.ts", "utf8");
const page = readFileSync("app/page.tsx", "utf8");

let checks = 0;
function check(name, fn) {
  fn();
  checks++;
  console.log(`ok ${checks} - ${name}`);
}
async function checkAsync(name, fn) {
  await fn();
  checks++;
  console.log(`ok ${checks} - ${name}`);
}

// 1. PCM-sliced WAV turn audio + pinned payload per leg.
check("turn audio is self-contained PCM WAV; every leg payload pinned", () => {
  const buf = new S.TurnPcmBuffer();
  const t0 = 1_000_000;
  // Quiet host speech: peak ~0.004 (rms ~0.002) for 1s.
  for (let i = 0; i < 50; i++) {
    const pcm = new Int16Array(320);
    for (let j = 0; j < 320; j++) pcm[j] = Math.round(Math.sin(j / 8) * 130);
    buf.push(pcm, t0 + i * 20);
  }
  const wav = buf.wavFrom(t0);
  assert.ok(wav, "wav produced");
  assert.equal(wav.type, "audio/wav");
  assert.ok(wav.size > 44 + 16000, "1s of 16k PCM + header");
  for (const leg of ["openrouter", "groq-whisper", "gemini-transcribe", "live-chunk"]) {
    const payload = S.sttLegPayload(leg, wav, ["ctx line"]);
    assert.equal(payload.filename, "turn.wav", leg);
    assert.equal(payload.mimeType, "audio/wav", leg);
    assert.equal(payload.fields.language, "auto", leg);
    const form = S.buildSttFormData(leg, wav, ["ctx line"]);
    const file = form.get("file");
    assert.equal(file.name, "turn.wav", leg);
    assert.equal(file.type, "audio/wav", leg);
    assert.equal(form.get("language"), "auto", leg);
  }
  assert.equal(S.sttLegPayload("openrouter", wav, ["a"]).fields.context, '["a"]');
  assert.equal(buf.wavFrom(t0 + 60_000), null, "no PCM -> null, never raw container");
  // Gain: quiet peak lifted toward 0.7.
  assert.ok(S.quietSpeechGain(0.004, 0.002) > 10);
});

// 2. Cooldown persists across engine restart + page reload.
check("deterministic cooldown persists across restart; classification exact", () => {
  const store = {
    data: new Map(),
    getItem(k) { return this.data.get(k) ?? null; },
    setItem(k, v) { this.data.set(k, v); },
  };
  C.resetLegCooldownsForTest(store);
  const now = 2_000_000;
  C.coolLeg("v4:openrouter", C.DETERMINISTIC_LEG_COOLDOWN_MS, now);
  assert.equal(C.isLegCooled("v4:openrouter", now + 1000), true);
  // Simulated page reload: module state wiped, storage kept.
  C.resetLegCooldownsForTest(store);
  assert.equal(C.isLegCooled("v4:openrouter", now + 1000), true, "survives reload");
  assert.equal(C.isLegCooled("v4:openrouter", now + 601_000), false, "expires");
  assert.equal(C.allLegsCooled(["v4:openrouter"], now + 1000), true);
  assert.equal(C.isDeterministicShapeRefusal(400), true);
  assert.equal(C.isDeterministicShapeRefusal(415), true);
  assert.equal(C.isDeterministicShapeRefusal(502, 400), true);
  assert.equal(C.isDeterministicShapeRefusal(502, 500), false);
  assert.equal(C.isDeterministicShapeRefusal(429), false);
  assert.equal(C.isDeterministicShapeRefusal(null), false);
  C.resetLegCooldownsForTest(null);
});

// 3. Adaptive gate: host quiet speech passes, silence does not.
check("adaptive gate: host rms 0.0015 passes, silence gated, confirm not stripped", () => {
  const gate = new R.AdaptiveSpeechGate();
  for (let i = 0; i < 100; i++) gate.observe(0.0002); // host room floor
  assert.ok(gate.threshold <= 0.0013, `threshold ${gate.threshold}`);
  assert.equal(gate.isSpeech(0.0015), true, "host quiet speech is speech");
  assert.equal(gate.isSpeech(0.002), true);
  assert.equal(gate.isSpeech(0), false, "digital silence never speech");
  assert.equal(gate.isSpeech(0.0002), false, "room floor never speech");
  // Loud room: gate capped at proven 0.004.
  const loud = new R.AdaptiveSpeechGate();
  for (let i = 0; i < 200; i++) loud.observe(0.003);
  assert.ok(loud.threshold <= 0.004);
  // Confirm leg: Live text overrides analyser scale.
  assert.equal(R.shouldSendToOpenRouter(0.001, gate.threshold, true), true);
  assert.equal(R.shouldSendToOpenRouter(0, gate.threshold, false), false);
  // Bleed: genuine quiet speech at device speech level not bleed.
  assert.equal(R.isBleedSegment({ detectedLang: "en", otherLang: "en", turnRms: 0.0015, speechGate: gate.threshold }), false);
  assert.equal(R.isBleedSegment({ detectedLang: "en", otherLang: "en", turnRms: 0.0008, speechGate: 0.004 }), true);
});

// 4. Dead fallback never exhausts the engine budget.
check("dropped-fallback-dead x5 never exhausts budget; all-legs-failed does", () => {
  const ledger = new O.V5OutcomeLedger();
  for (let i = 0; i < 5; i++) ledger.record(`t${i}`, "dropped-fallback-dead");
  assert.equal(ledger.snapshot().engineBudgetExhausted, false);
  assert.equal(ledger.snapshot().consecutiveEngineWeight, 0);
  const ledger2 = new O.V5OutcomeLedger();
  for (let i = 0; i < 3; i++) ledger2.record(`t${i}`, "dropped-stt-all-legs-failed");
  assert.equal(ledger2.snapshot().engineBudgetExhausted, true);
});

// 5. Speculative parity, fixed phrases both directions, mock timing.
// Fixed phrases: TE "మనం రేపు ఉదయం ఆఫీసుకి వెళ్దాం" / EN "We will go to the office tomorrow morning".
check("speculative parity TE->EN = EN->TE coverage; caption in 400-700ms target (mock)", () => {
  const runDirection = (partials, mockTranslateMs) => {
    const state = L.newSpeculativeGateState();
    let firedAt = null;
    let fires = 0;
    // Partials arrive every 250ms starting at 250ms (mock Live interim).
    partials.forEach((text, i) => {
      const at = 250 * (i + 1);
      if (L.shouldSpeculate(text, state, at)) {
        L.recordSpeculativeCall(state, text, at);
        fires++;
        if (firedAt === null) firedAt = at;
      }
    });
    return { fires, firstCaptionMs: firedAt + mockTranslateMs };
  };
  const te = runDirection(
    ["మనం రేపు", "మనం రేపు ఉదయం", "మనం రేపు ఉదయం ఆఫీసుకి", "మనం రేపు ఉదయం ఆఫీసుకి వెళ్దాం"],
    373,
  );
  const en = runDirection(
    ["We will", "We will go", "We will go to", "We will go to the office tomorrow morning"],
    373,
  );
  assert.equal(te.fires, en.fires, `coverage parity te=${te.fires} en=${en.fires}`);
  assert.ok(te.fires >= 2, "rolling speculative fires");
  assert.ok(te.firstCaptionMs <= 700 && en.firstCaptionMs <= 700,
    `first caption te=${te.firstCaptionMs} en=${en.firstCaptionMs} within 700ms target`);
  assert.equal(L.SPEC_MIN_GAP_MS, 450);
  // Source-script partial mis-tagged as target is not blocked.
  assert.equal(L.speculativeBlockedReason({
    fillerOnly: false, detectedLang: "en", targetLang: "en",
    codeSwitch: false, romanTeGuMarkers: false, hasSourceScript: true,
  }), null);
  assert.equal(L.speculativeBlockedReason({
    fillerOnly: false, detectedLang: "en", targetLang: "en",
    codeSwitch: false, romanTeGuMarkers: false, hasSourceScript: false,
  }), "same-language");
});

// 6. D1: same-language final hides nothing already shown.
check("D1 same-language final keeps shown speculative translation line", () => {
  const turn = {
    id: "v4-e-1", peerId: "host", fromLang: "te",
    heard: "Thank you very much", translated: "చాలా ధన్యవాదాలు",
    final: true, heardFinal: true, sameLanguage: true, at: 1,
  };
  assert.equal(T.turnFeedState(turn), "complete");
  assert.deepEqual(T.twoLineFeedLines(turn, "Telugu"),
    ["Thank you very much", "చాలా ధన్యవాదాలు"]);
  const heardOnly = { ...turn, translated: "" };
  assert.equal(T.turnFeedState(heardOnly), "heard-only");
});

// 7. Delta accumulation into held turn.
check("input/output deltas accumulate without doubling", () => {
  let acc = "";
  acc = S.appendFinalSegment(acc, "మనం రేపు", "");
  acc = S.appendFinalSegment(acc, "మనం రేపు ఉదయం వెళ్దాం", "మనం రేపు ఉదయం");
  assert.equal(acc, "మనం రేపు ఉదయం వెళ్దాం");
  assert.equal(S.mergeInterimTranscript("We will", "We will go"), "We will go");
  assert.equal(S.mergeInterimTranscript("We will", "go tomorrow"), "We will go tomorrow");
});

// 8. Sanitised upstream detail.
check("sanitized detail redacts keys, keeps provider message", () => {
  const d = S.sanitizedUpstreamDetail({ error: { code: "invalid_request", message: "file format not supported Bearer abc123secret gsk_1234567890abcdef" } });
  assert.match(d, /file format not supported/);
  assert.doesNotMatch(d, /abc123secret|gsk_/);
});

// 9. Upstream payload shapes (stubbed fetch, no live quota).
await checkAsync("OpenRouter input_audio format=wav; Gemini inlineData mime=audio/wav", async () => {
  let orBody = null;
  await OR.openRouterTranscribeAudio({
    apiKey: "test", audioBase64: "AAAA", mimeType: "audio/wav",
    fetchFn: async (_url, init) => {
      orBody = JSON.parse(init.body);
      return { status: 200, json: async () => ({ choices: [{ message: { content: "hi" } }] }) };
    },
  });
  const part = orBody.messages[0].content.find((c) => c.type === "input_audio");
  assert.equal(part.input_audio.format, "wav");
  let gBody = null;
  await G.geminiTranscribeAudio({
    apiKey: "test", audioBase64: "AAAA", mimeType: "audio/wav",
    fetchFn: async (_url, init) => {
      gBody = JSON.parse(init.body);
      return { status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: "hi" }] } }] }) };
    },
  });
  assert.equal(gBody.contents[0].parts[0].inlineData.mimeType, "audio/wav");
});

// 10. Wiring pins.
check("wiring: PCM WAV legs, persistent cooldown, budget, resumption, webspeech disable", () => {
  assert.match(v4, /turnPcm\.wavFrom/);
  assert.match(v4, /buildSttFormData\("openrouter", wav/);
  assert.match(v4, /buildSttFormData\("groq-whisper", wav\)/);
  assert.match(v4, /buildSttFormData\("live-chunk", wav\)/);
  assert.doesNotMatch(v4, /form\.append\("file", audio,/);
  assert.match(v4, /coolLeg\(`v4:\$\{name\}`/);
  assert.match(v4, /dropped-fallback-dead/);
  assert.match(v4, /sessionResumption: this\.liveResumptionHandle/);
  assert.match(v4, /sessionResumptionUpdate/);
  assert.match(v4, /V4_CONFIRM_BUDGET_MS = 600/);
  assert.match(groq, /turnPcm\.wavFrom/);
  assert.match(groq, /buildSttFormData\("groq-whisper", wav\)/);
  assert.match(groq, /buildSttFormData\("gemini-transcribe", wav\)/);
  assert.doesNotMatch(groq, /form2?\.append\("file", (audio|geminiAudio),/);
  assert.match(ws, /export function webSpeechSupported/);
  assert.match(page, /!webSpeechSupported\(\)/);
  for (const route of [
    "app/api/groq-transcribe/route.ts",
    "app/api/v4/stt-openrouter/route.ts",
    "app/api/gemini-transcribe/route.ts",
  ]) {
    const src = readFileSync(route, "utf8");
    assert.match(src, /upstreamStatus=/, route);
    assert.match(src, /415|unsupported_audio_format/, route);
  }
});

console.log(`parity: ${checks} checks passed`);
