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
  assert.ok(te.fires >= 1, "speculative fires (Dec 20 cap 1/min/engine, finals first)");
  assert.ok(te.firstCaptionMs <= 700 && en.firstCaptionMs <= 700,
    `first caption te=${te.firstCaptionMs} en=${en.firstCaptionMs} within 700ms target`);
  assert.equal(L.SPEC_MIN_GAP_MS, 300);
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
  assert.match(v4, /buildSttFormData\("groq-whisper", wav, undefined, this\.sourceLang\)/); // Dec 13 accent: speakerLang hint, language stays auto
  assert.match(v4, /buildSttFormData\("live-chunk", wav, undefined, this\.sourceLang\)/);
  assert.doesNotMatch(v4, /form\.append\("file", audio,/);
  assert.match(v4, /coolLeg\(`v4:\$\{name\}`/);
  assert.match(v4, /dropped-fallback-dead/);
  // Intentional change (QA D4): handle presented via
  // presentedHandle so a plain retry can withhold it.
  assert.match(v4, /sessionResumption: presentedHandle \? \{ handle: presentedHandle \}/);
  assert.match(v4, /sessionResumptionUpdate/);
  assert.match(v4, /V4_CONFIRM_BUDGET_MS = 600/);
  assert.match(groq, /turnPcm\.wavFrom/);
  assert.match(groq, /buildSttFormData\("groq-whisper", wav, undefined, this\.sourceLang\)/);
  assert.match(groq, /buildSttFormData\("gemini-transcribe", wav, undefined, this\.sourceLang\)/);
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


// 11. QA D1: chunked failures while Live healthy accrue ZERO
// weight (engine + diagnostic); no inherited kill.
check("QA D1 fallback-dead zero total weight; later translate failure starts clean", () => {
  const ledger = new O.V5OutcomeLedger();
  for (let i = 0; i < 5; i++) ledger.record(`t${i}`, "dropped-fallback-dead");
  const snap = ledger.snapshot();
  assert.equal(snap.consecutiveWeight, 0, "diag never reads 3.00/3 on healthy Live");
  assert.equal(snap.consecutiveEngineWeight, 0);
  assert.equal(snap.budgetExhausted, false);
  assert.equal(snap.engineBudgetExhausted, false);
  assert.equal(snap.byReason["dropped-fallback-dead"], 5, "still counted");
  ledger.record("t9", "dropped-translate-failed");
  assert.equal(ledger.snapshot().consecutiveEngineWeight, 1, "no inherited kill");
  assert.equal(ledger.snapshot().engineBudgetExhausted, false);
  // Wiring: every budget site consults the Live-healthy guard.
  assert.match(v4, /private liveHealthy\(\)/);
  assert.match(v4, /step === "transcribe" && this\.liveHealthy\(\)\) return;/);
  assert.match(v4, /const fallbackOnly =/);
  assert.match(v4, /classified === "dropped-stt-all-legs-failed" && this\.liveHealthy\(\)/);
});

// 12. QA D2: sustained quiet speech cannot poison the gate;
// steady noise adapts; varying speech never does.
check("QA D2 sustained-quiet probe: 10s at 0.0011 keeps 0.0015 speech; steady 0.0013 noise adapts", () => {
  const gate = new R.AdaptiveSpeechGate();
  for (let i = 0; i < 100; i++) gate.observe(0.0011); // 10 s quiet host, sub-gate
  assert.ok(gate.threshold <= 0.00125, `threshold ${gate.threshold} not poisoned`);
  assert.equal(gate.isSpeech(0.0015), true, "host quiet speech still speech");
  assert.equal(gate.isSpeech(0.002), true);
  // Steady room noise above the gate adapts up and stops
  // reading as speech forever.
  const noisy = new R.AdaptiveSpeechGate();
  for (let i = 0; i < 200; i++) noisy.observe(0.0013);
  assert.equal(noisy.isSpeech(0.0013), false, "steady noise gated after adaptation");
  // ...and recovers when the room goes quiet.
  for (let i = 0; i < 100; i++) noisy.observe(0.0002);
  assert.equal(noisy.isSpeech(0.0015), true, "gate recovers for quiet speech");
  // Varying speech at/above the gate never raises the floor.
  const speech = new R.AdaptiveSpeechGate();
  const levels = [0.0015, 0.0028, 0.0018, 0.0035, 0.0016, 0.0022];
  for (let i = 0; i < 200; i++) speech.observe(levels[i % levels.length]);
  assert.equal(speech.isSpeech(0.0015), true, "varying speech not gated out");
  // Live-confirmed speech: even perfectly steady level is
  // speech, never steady-noise adaptation.
  const live = new R.AdaptiveSpeechGate();
  for (let i = 0; i < 200; i++) live.observe(0.0015, { speechLikely: true });
  assert.equal(live.isSpeech(0.0015), true);
  assert.ok(live.threshold <= 0.00125);
});

// 13. QA D3: cumulative-delta probe (no interim supplied).
check("QA D3 cumulative deltas replace, fragments append, overlap merges, raw tokens concat", () => {
  let acc = "";
  acc = S.appendTranscriptionDelta(acc, "మనం రేపు");
  acc = S.appendTranscriptionDelta(acc, "మనం రేపు ఉదయం వెళ్దాం");
  assert.equal(acc, "మనం రేపు ఉదయం వెళ్దాం", "TE cumulative not doubled");
  let en = "";
  en = S.appendTranscriptionDelta(en, "We will");
  en = S.appendTranscriptionDelta(en, "We will go to the office");
  assert.equal(en, "We will go to the office", "EN cumulative not doubled");
  assert.equal(S.appendTranscriptionDelta("We will", "go tomorrow"), "We will go tomorrow");
  assert.equal(S.appendTranscriptionDelta("We will", " go tomorrow"), "We will go tomorrow");
  assert.equal(
    S.appendTranscriptionDelta("We will go to", "go to the office"),
    "We will go to the office",
    "overlapping fragment merges",
  );
  assert.equal(S.appendTranscriptionDelta("We will go", "We will"), "We will go", "stale restatement stands");
  assert.equal(S.appendTranscriptionDelta("yes", "yes"), "yes", "exact restatement");
  assert.equal(S.appendTranscriptionDelta("thank you", "you"), "thank you you", "1-word repeat preserved");
  let raw = "";
  raw = S.appendTranscriptionDelta(raw, "Hel", "raw");
  raw = S.appendTranscriptionDelta(raw, "lo", "raw");
  raw = S.appendTranscriptionDelta(raw, " world", "raw");
  assert.equal(raw, "Hello world", "modelTurn tokens concat raw");
  assert.equal(S.appendTranscriptionDelta("Hello", "Hello world", "raw"), "Hello world");
  // Wiring: output transcription requested, deltas emitted.
  assert.match(v4, /outputAudioTranscription: \{\}/);
  assert.match(v4, /appendTranscriptionDelta\(this\.liveOutputText, outText\)/);
  assert.match(v4, /appendTranscriptionDelta\(this\.liveModelText, turnText, "raw"\)/);
});

// 14. QA D4: async refusal retry-plain + goAway (wiring pins;
// live behaviour is phone-test proof, mocks only here).
check("QA D4 socket-end refusal retries plain once, handle cleared; goAway resumes", () => {
  assert.match(v4, /handleLiveSocketEnd/);
  assert.match(v4, /liveAttemptSetupComplete/);
  assert.match(v4, /connectLive\(true\)/);
  assert.match(v4, /m\.goAway\) this\.handleLiveGoAway\(\)/);
  assert.match(v4, /private handleLiveGoAway/);
  // Plain attempt carries no extras to refuse.
  assert.match(v4, /presentedHandle = plain \? null/);
});

// 15. QA D5: cross-tab merge + canonical leg identity.
check("QA D5 cooldown cross-tab persist never erases; v4/groq leg identity unified", () => {
  const store = {
    data: new Map(),
    getItem(k) { return this.data.get(k) ?? null; },
    setItem(k, v) { this.data.set(k, v); },
  };
  const now = 3_000_000;
  C.resetLegCooldownsForTest(store);
  C.coolLeg("v4:groq-whisper", C.DETERMINISTIC_LEG_COOLDOWN_MS, now);
  assert.equal(C.isLegCooled("groq:whisper", now + 1000), true, "same leg, other engine");
  assert.equal(C.canonicalLegName("groq:whisper"), C.canonicalLegName("v4:groq-whisper"));
  // Another tab arms openrouter directly in storage AFTER this
  // tab loaded; this tab's next persist must not erase it.
  const existing = JSON.parse(store.data.get(C.LEG_COOLDOWN_STORAGE_KEY));
  existing["v4:openrouter"] = now + 600_000;
  store.setItem(C.LEG_COOLDOWN_STORAGE_KEY, JSON.stringify(existing));
  C.coolLeg("v4:live-chunk", C.DETERMINISTIC_LEG_COOLDOWN_MS, now);
  assert.equal(C.isLegCooled("v4:openrouter", now + 1000), true, "cross-tab cooldown survives persist");
  assert.equal(C.isLegCooled("groq:whisper", now + 1000), true);
  assert.equal(C.isLegCooled("live-chunk", now + 1000), true);
  // Reload: everything still there, canonical keys included.
  C.resetLegCooldownsForTest(store);
  assert.equal(C.isLegCooled("groq:whisper", now + 1000), true, "survives reload canonical");
  assert.equal(C.isLegCooled("openrouter", now + 1000), true);
  C.resetLegCooldownsForTest(null);
});

// 16. QA D6: gain ramp (no cliff), WAV pin enforced, webm 415.
check("QA D6 gain ramps across 0.0014/0.0016; payload refuses webm; routes 415 webm", () => {
  const g14 = S.quietSpeechGain(0.002, 0.0014);
  const g16 = S.quietSpeechGain(0.002, 0.0016);
  assert.ok(g14 > 10, `host rms 0.0014 normalised, gain ${g14}`);
  assert.ok(g16 / g14 < 1.3, `no cliff: ${g14} -> ${g16}`);
  assert.equal(S.quietSpeechGain(0.001, 0.0005), 1, "near-silence untouched");
  assert.ok(S.quietSpeechGain(0.004, 0.001) > 1, "ramp region lifts");
  // Speech-window RMS: quiet sentence inside silence padding.
  const samples = new Float32Array(16000 * 4);
  for (let i = 16000; i < 32000; i++) samples[i] = Math.sin(i / 8) * 0.002;
  assert.ok(S.speechWindowRms(samples, 1600) > 0.0012, "speech window reads speech level");
  const webm = new Blob(["x"], { type: "audio/webm" });
  assert.throws(() => S.sttLegPayload("groq-whisper", webm), /requires WAV/);
  assert.throws(() => S.buildSttFormData("openrouter", webm), /requires WAV/);
  for (const route of [
    "app/api/groq-transcribe/route.ts",
    "app/api/v4/stt-openrouter/route.ts",
    "app/api/gemini-transcribe/route.ts",
  ]) {
    const src = readFileSync(route, "utf8");
    assert.match(src, /webm/, route);
    assert.match(src, /container_not_accepted_send_wav/, route);
  }
});

console.log(`parity: ${checks} checks passed`);
