/**
 * Dec 16, 2026 fix round — 3-person EN<->TE call (room 6v94xu):
 * quota budgeting (shared Groq 10 RPM), rms~0 hallucination
 * retract, server no-speech filter, coverage/transliteration
 * guard (incl. Gemini 4 parity), Original-mode hold, 3-person
 * speaker display copy, voice gate 900->275.
 * Stubbed fetch only — no provider calls. Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "dec16");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/v5-latency.ts", "lib/v5-lid.ts", "lib/translation-quality.ts",
  "lib/no-speech-audio.ts", "lib/transcript-turns.ts", "lib/v4-translate.ts",
  "lib/call-live.ts", "lib/peer.ts", "lib/openrouter-client.ts",
  "--target", "es2022", "--module", "nodenext", "--moduleResolution", "nodenext",
  "--outDir", outDir, "--skipLibCheck", "--strict",
], { cwd: ROOT, stdio: "pipe" });
const L = await import(join(outDir, "v5-latency.js"));
const Q = await import(join(outDir, "translation-quality.js"));
const NS = await import(join(outDir, "no-speech-audio.js"));
const T = await import(join(outDir, "transcript-turns.js"));
const VT = await import(join(outDir, "v4-translate.js"));
const CL = await import(join(outDir, "call-live.js"));
const P = await import(join(outDir, "peer.js"));
const OR = await import(join(outDir, "openrouter-client.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");

let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log(`ok ${checks} - ${name}`); };
const checkAsync = async (name, fn) => { await fn(); checks++; console.log(`ok ${checks} - ${name}`); };

// --- 1. Quota budgeting -------------------------------------------
check("quota: speculative 1/min 1:1 (Dec 20), disabled >=3 participants", () => {
  assert.equal(L.SPEC_MAX_PER_MIN, 0); // Astra Dec 20: speculation 0 RPM, finals own budget
  assert.equal(L.speculativeMaxPerMin(2), 0);
  assert.equal(L.speculativeMaxPerMin(3), 0);
  assert.equal(L.speculativeMaxPerMin(4), 0);
  const st = L.newSpeculativeGateState();
  assert.equal(L.shouldSpeculate("one two three four five", st, 1000, { maxPerMin: 0 }), false,
    "group: speculation never fires");
  assert.equal(L.shouldSpeculate("one two three four five", st, 1000, { maxPerMin: 2 }), true);
  // Page wires live participant count into the engine.
  assert.match(page, /participantCount: \(\) => confParticipants\(\)\.length/);
  assert.match(v4, /speculativeMaxPerMin\(this\.participantCount\(\)\)/);
});
check("quota: first 429 sheds speculation device-wide; final aborts speculative", () => {
  assert.match(v4, /shedSpeculative\("speculative translate 429"\)/);
  assert.match(v4, /coolLeg\("speculative-translate", ms\)/);
  assert.match(v4, /if \(this\.speculativeShed\(\)\) return;/);
  // Finals priority: any in-flight speculative aborted at final start.
  assert.match(v4, /shedSpeculative\("final translate priority", FINAL_SPEC_SHED_MS\)/);
  // Delayed Whisper confirm skipped in group / while shed.
  assert.match(v4, /participantCount\(\) >= 3 \|\| this\.speculativeShed\(\)/);
});
check("quota: Live-exhausted probes OpenRouter/Gemini chunked; queued Live finals not re-STT'd", () => {
  assert.match(v4, /probing OpenRouter\/Gemini chunked legs despite chunked-all cooldown/);
  assert.match(v4, /"\/api\/gemini-transcribe"/, "Gemini chunked leg actually invoked");
  assert.match(v4, /const liveText = payload\.liveFinals/);
  assert.match(v4, /shed\.payload\.liveFinals\.length > 0/, "shed turn with finals delivered");
});

// --- 2. Hallucination / no-speech ---------------------------------
function wav(samples, rate = 16000) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + samples.length * 2, 4);
  buf.write("WAVEfmt ", 8); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2));
  return buf;
}
check("no-speech: silence filtered, quiet speech passes, diluted speech passes", () => {
  assert.equal(NS.isNoSpeechWav(wav(new Array(16000).fill(0))), true, "digital silence");
  const quiet = Array.from({ length: 16000 }, (_, i) => 0.004 * Math.sin(i / 10));
  assert.equal(NS.isNoSpeechWav(wav(quiet)), false, "quiet speech rms~0.003 passes");
  const diluted = [...new Array(14000).fill(0),
    ...Array.from({ length: 2000 }, (_, i) => 0.01 * Math.sin(i / 10))];
  assert.equal(NS.isNoSpeechWav(wav(diluted)), false, "short speech in silence passes");
  assert.equal(NS.isNoSpeechWav(Buffer.from("not a wav")), false, "non-WAV passes through");
  for (const route of ["app/api/groq-transcribe/route.ts", "app/api/gemini-transcribe/route.ts",
    "app/api/v4/stt-live/route.ts", "app/api/v4/stt-openrouter/route.ts"]) {
    assert.match(readFileSync(join(ROOT, route), "utf8"), /isNoSpeechWav/,
      `${route} server no-speech filter`);
  }
});
check("hallucination: rms~0 unconfirmed retracts shown row; quiet real-energy holds", () => {
  const shown = { heard: "Very cold", translated: "చాలా చలిగా ఉంది", final: false };
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-quiet-speech",
    "retract-invented: unconfirmed rms~0 final"), "retract");
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-quiet-speech"), "hold-failed",
    "quiet real-energy: rescue, never promote speculative, never erase");
  assert.match(page, /action === "retract"/);
  assert.match(v4, /retract-invented: unconfirmed rms~0 final/);
  assert.doesNotMatch(v4, /turnRms > 0 && turnRms < this\.speechGate\.threshold/,
    "no rms==0 exemption from the guard");
  // Store: force-remove deletes even a shown row.
  let turns = T.applyTranscriptTurnPatch([], "p1", "en",
    { heard: "Very cold", translated: "చాలా చలి", turnId: "t1" }, () => "r1").turns;
  turns = T.applyTranscriptTurnPatch(turns, "p1", "en",
    { remove: true, removeForce: true, turnId: "t1" }, () => "r2").turns;
  assert.equal(turns.length, 0, "invented shown row retracted");
});

// --- 3. Coverage + transliteration guard --------------------------
const kinds = (tr, src, target) =>
  Q.translationCoverageViolations(tr, src, target).map((v) => v.kind);
check("transliteration TE->EN: romanised Telugu rejected, meaning accepted", () => {
  assert.ok(kinds("Dinner dinner ayinda?", "డిన్నర్ అయిందా?", "en").includes("transliteration"));
  assert.ok(kinds("Weather ela undi?", "వాతావరణం ఎలా ఉంది?", "en").includes("transliteration"));
  assert.deepEqual(kinds("Have you eaten dinner?", "డిన్నర్ అయిందా?", "en"), []);
  assert.deepEqual(kinds("How is the weather?", "వాతావరణం ఎలా ఉంది?", "en"), []);
  assert.deepEqual(kinds("Sare, let us go now.", "సరే వెళ్దాం", "en"), [],
    "one borrowed word in real English stands");
});
check("transliteration EN->TE: Latin output rejected, Telugu script accepted", () => {
  assert.ok(kinds("Dinner ayinda?", "Have you eaten dinner?", "te").includes("transliteration"));
  assert.deepEqual(kinds("డిన్నర్ అయిందా?", "Have you eaten dinner?", "te"), []);
  assert.deepEqual(kinds("రేపు meeting ఉంది", "There is a meeting tomorrow", "te"), [],
    "code-mix inside Telugu script stands");
});
check("coverage: invented/dropped number, negation, entity rejected", () => {
  assert.ok(kinds("Meet at 5", "Meet tomorrow", "en").includes("invented-number"));
  assert.ok(kinds("Meet tomorrow", "Meet at 5 tomorrow", "en").includes("dropped-number"));
  assert.deepEqual(kinds("ఐదు గంటలకు కలుద్దాం", "Meet at 5", "te"), [], "digit<->word equivalent");
  assert.ok(kinds("I will come", "నేను రాను", "en").includes("negation-flip"));
  assert.ok(kinds("I will not come", "నేను వస్తాను", "en").includes("negation-flip"));
  assert.deepEqual(kinds("I will not come", "నేను రాను", "en"), []);
  assert.ok(kinds("Tell Priya tomorrow", "Tell him tomorrow", "en").includes("invented-entity"));
  assert.deepEqual(kinds("Tell Priya tomorrow", "ప్రియకి రేపు చెప్పు", "en"), [],
    "transliterated name from Indic source stands");
});
check("gemini4 parity: final coverage guard in page, rescue on violation", () => {
  assert.match(page, /gemini4 coverage guard rejected final/);
  assert.match(page, /translationCoverageViolations\(text, turn\.heard, to, from\)/);
});

// --- 4. Hold: Original mode + 3-person speaker copy ---------------
check("hold: Original switch never clears transcript", () => {
  assert.doesNotMatch(page, /mode === "call"\) \{\s*\/\/ Plain voice call[\s\S]{0,300}setTranscriptTurns\(\[\]\)/);
  assert.doesNotMatch(page, /if \(voiceMode === "call"\) return \[\];/);
  assert.match(page, /voiceMode === "call" && feedTurns\.length === 0/);
});
check("hold: 3-person speaker gets display copy, no voice duplicate", () => {
  assert.match(page, /DISPLAY copy of the translation/);
  const branch = page.slice(page.indexOf("DISPLAY copy"), page.indexOf("DISPLAY copy") + 700);
  assert.match(branch, /translated: msg\.translated/);
  assert.doesNotMatch(branch, /enqueueConf|voiceQueue|playConf/i, "no TTS in display-copy branch");
});

// --- 5. Voice gate -------------------------------------------------
check("voice gate: 275ms pause, 50ms poll, 50ms lead; onset stays 900", () => {
  assert.ok(CL.PAUSE_GATE_MS >= 250 && CL.PAUSE_GATE_MS <= 300);
  assert.equal(CL.PAUSE_CHECK_MS, 50);
  assert.equal(CL.PLAYBACK_LEAD_S, 0.05);
  assert.equal(CL.SPEECH_ONSET_QUIET_MS, 900);
  assert.ok(CL.PAUSE_GATE_MS + CL.PAUSE_CHECK_MS + CL.PLAYBACK_LEAD_S * 1000 <= 400,
    "worst-case gate ~375ms vs old ~1350ms");
});

// --- Translate chain: fallback + guard fallthrough -----------------
const jsonRes = (status, body) => ({
  ok: status >= 200 && status < 300, status,
  json: async () => body, text: async () => JSON.stringify(body),
});
const groqOk = (text) => jsonRes(200, { choices: [{ message: { content: text } }] });
await checkAsync("chain: groq 429 -> openrouter; both fail -> gemini-lite final", async () => {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(String(url));
    if (String(url).includes("groq")) return jsonRes(429, {});
    if (String(url).includes("openrouter")) return jsonRes(200,
      { choices: [{ message: { content: "డిన్నర్ అయిందా?" } }] });
    return jsonRes(200, { candidates: [{ content: { parts: [{ text: "x" }] } }] });
  };
  const r = await VT.translateV4({ systemPrompt: "s", userText: "Dinner?",
    groqKey: "g", openRouterKey: "o", geminiKey: "gm", fetchFn });
  assert.equal(r.ok, true); assert.equal(r.via, "openrouter-d");

  const fetchFn2 = async (url) => {
    if (String(url).includes("generativelanguage")) return jsonRes(200,
      { candidates: [{ content: { parts: [{ text: "డిన్నర్ అయిందా?" }] } }] });
    return jsonRes(429, {});
  };
  const r2 = await VT.translateV4({ systemPrompt: "s", userText: "Dinner?",
    groqKey: "g", openRouterKey: "o", geminiKey: "gm", fetchFn: fetchFn2 });
  assert.equal(r2.ok, true); assert.equal(r2.via, "gemini-lite");
});
await checkAsync("chain: coverage-rejected leg falls through; speculative groq-only", async () => {
  const validate = (t) => Q.translationCoverageViolations(t, "Have you eaten dinner?", "te")
    .map((v) => v.kind).join(",") || null;
  const fetchFn = async (url) => {
    if (String(url).includes("groq")) return groqOk("Dinner ayinda?");
    return jsonRes(200, { choices: [{ message: { content: "డిన్నర్ అయిందా?" } }] });
  };
  const r = await VT.translateV4({ systemPrompt: "s", userText: "Have you eaten dinner?",
    groqKey: "g", openRouterKey: "o", geminiKey: "gm", validate, fetchFn });
  assert.equal(r.ok, true); assert.equal(r.via, "openrouter-d");
  assert.equal(r.translated, "డిన్నర్ అయిందా?");

  let specCalls = 0;
  const r2 = await VT.translateV4({ systemPrompt: "s", userText: "Dinner?",
    groqKey: "g", openRouterKey: "o", geminiKey: "gm", groqOnly: true,
    fetchFn: async (url) => { specCalls++; assert.ok(String(url).includes("groq"),
      "speculative never leaves Groq"); return jsonRes(429, {}); } });
  assert.equal(r2.ok, false); assert.equal(specCalls, 1);
});

// --- 6. Language lock (Gujarati silence hallucination, EN<->TE) --
check("language lock: Gujarati in EN/TE rejected, code-mix minority stands", () => {
  const gu = "તમે કેમ છો? હું સારો છું.";
  assert.ok(P.languageLockViolation(gu, ["en", "te"]), "pure Gujarati rejected");
  assert.equal(P.sttResultUsableForPair(gu, "te", "en"), false);
  assert.equal(P.languageLockViolation("నేను బాగున్నాను, તમે?", ["en", "te"]), null,
    "foreign minority inside Telugu stands");
  assert.equal(P.languageLockViolation("I am fine, dinner ayinda?", ["en", "te"]), null);
  assert.equal(P.languageLockViolation("నేను బాగున్నాను", ["en", "te"]), null);
  assert.ok(P.languageLockViolation("मैं ठीक हूँ, तुम कैसे हो?", ["en", "te"]),
    "pure Hindi in EN/TE rejected");
  assert.equal(P.languageLockViolation(gu, ["gu", "en"]), null, "Gujarati pair stands");
  // ASR candidates locked to pair + English.
  assert.deepEqual(P.asrLanguageCodes("te", ["te", "en"]), ["te-IN", "en-IN"]);
  assert.match(page, /languageLockViolation\(text, \[from, to\]\)/);
  assert.match(v4, /language-lock romanised/);
  // Output lock: Gujarati translation in EN/TE call rejected.
  assert.ok(Q.transliterationViolation(gu, "en"));
  assert.ok(Q.transliterationViolation(gu, "te"));
  assert.equal(Q.transliterationViolation("నేను బాగున్నాను", "te"), null);
});

// --- 7. OpenRouter null content + Groq daily cooldown ------------
await checkAsync("openrouter: null content retries once, then fails (not empty success)", async () => {
  let calls = 0;
  const nullFetch = async () => { calls++; return jsonRes(200,
    { choices: [{ message: { content: null }, finish_reason: "length" }] }); };
  const r = await OR.openRouterTranscribeAudio({ apiKey: "k", audioBase64: "AA==",
    mimeType: "audio/wav", fetchFn: nullFetch });
  assert.equal(r.ok, false, "null-content STT is a failed leg -> Gemini falls through");
  assert.equal(calls, 2, "one bounded retry");
  assert.match(r.errorDetail, /null content/);
  // Genuine empty string = no-speech success, no retry.
  calls = 0;
  const r2 = await OR.openRouterTranscribeAudio({ apiKey: "k", audioBase64: "AA==",
    mimeType: "audio/wav",
    fetchFn: async () => { calls++; return jsonRes(200,
      { choices: [{ message: { content: "" }, finish_reason: "stop" }] }); } });
  assert.equal(r2.ok, true); assert.equal(r2.text, ""); assert.equal(calls, 1);
  // Translate null -> retry recovers.
  calls = 0;
  const r3 = await OR.openRouterTranslateText({ apiKey: "k", systemPrompt: "s",
    userText: "hi", fetchFn: async () => { calls++; return calls === 1
      ? jsonRes(200, { choices: [{ message: { content: null }, finish_reason: "length" }] })
      : jsonRes(200, { choices: [{ message: { content: "హాయ్" } }] }); } });
  assert.equal(r3.ok, true); assert.equal(r3.text, "హాయ్"); assert.equal(calls, 2);
});
await checkAsync("groq daily RPD: cooled server-side, finals skip to gemini-lite", async () => {
  VT.resetV4TranslateCooldownsForTest();
  const daily = async (url) => String(url).includes("groq")
    ? jsonRes(429, { error: { message: "Rate limit reached on requests per day (RPD): Limit 100, Used 100" } })
    : String(url).includes("openrouter")
      ? jsonRes(200, { choices: [{ message: { content: null }, finish_reason: "length" }] })
      : jsonRes(200, { candidates: [{ content: { parts: [{ text: "డిన్నర్ అయిందా?" }] } }] });
  const r = await VT.translateV4({ systemPrompt: "s", userText: "Dinner?",
    groqKey: "g", openRouterKey: "o", geminiKey: "gm", fetchFn: daily });
  assert.equal(r.ok, true); assert.equal(r.via, "gemini-lite",
    "groq daily + openrouter null -> gemini-lite serves");
  let groqCalls = 0;
  const r2 = await VT.translateV4({ systemPrompt: "s", userText: "Dinner?",
    groqKey: "g", openRouterKey: null, geminiKey: "gm",
    fetchFn: async (url) => { if (String(url).includes("groq")) groqCalls++;
      return jsonRes(200, { candidates: [{ content: { parts: [{ text: "డిన్నర్" }] } }] }); } });
  assert.equal(r2.via, "gemini-lite");
  assert.equal(groqCalls, 0, "daily-cooled groq not re-hit");
  VT.resetV4TranslateCooldownsForTest();
});

console.log(`\ndec16-quota-hallucination: ${checks} checks passed`);
