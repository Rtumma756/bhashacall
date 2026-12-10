// Per-direction latency probe — JusTalk V5 Dec 10 phone-test-3 fix round.
// REAL upstream calls against the live Preview (no config checks):
//  - /api/v4/translate hi->en and en->hi (3 runs each)
//  - /api/gemini-transcribe + /api/groq-transcribe with real conv speech
//    (conv-hi-01.wav "कल की मीटिंग में क्या हुआ? मैं देर से आया था."
//     conv-en-01.wav "So what happened at yesterday's meeting? ...")
//  - /api/v4/stt-live (chunked Live) with the 16k wavs
// Free tiers only; a handful of calls. Writes probe-latency-2026-12-10-after.json.
import { readFileSync, writeFileSync } from "node:fs";

const BASE = "https://bhashacall-cidi4ce1r-rtumma756.vercel.app";
const results = { base: BASE, at: new Date().toISOString(), runs: [] };

async function timed(label, fn) {
  const t0 = Date.now();
  try {
    const out = await fn();
    const ms = Date.now() - t0;
    results.runs.push({ label, ms, ...out });
    console.log(`${label}: ${ms}ms ${JSON.stringify(out).slice(0, 220)}`);
    return ms;
  } catch (e) {
    const ms = Date.now() - t0;
    results.runs.push({ label, ms, error: String(e).slice(0, 200) });
    console.log(`${label}: ${ms}ms ERROR ${String(e).slice(0, 200)}`);
    return ms;
  }
}

async function postJson(path, body) {
  const r = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json ?? text.slice(0, 200) };
}

async function postAudio(path, file, language) {
  const buf = readFileSync(file);
  const form = new FormData();
  form.append("file", new Blob([buf], { type: "audio/wav" }), "turn.wav");
  form.append("language", language);
  const r = await fetch(`${BASE}${path}`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(60000),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json ?? text.slice(0, 200) };
}

// 1. Config checks (baseline only — NOT upstream evidence)
for (const p of ["/api/gemini-transcribe", "/api/groq-transcribe", "/api/v4-live-token"]) {
  await timed(`GET ${p} configured`, async () => {
    const r = await fetch(`${BASE}${p}`, { signal: AbortSignal.timeout(15000) });
    return { status: r.status, body: (await r.text()).slice(0, 120) };
  });
}

// 2. Translation both directions, 3 runs each
const HI = "कल की मीटिंग में क्या हुआ? मैं देर से आया था।";
const EN = "So what happened at yesterday's meeting? I was late — did I miss anything important?";
for (let i = 1; i <= 3; i++) {
  await timed(`translate hi->en #${i}`, () => postJson("/api/v4/translate", { text: HI, from: "hi", to: "en" }));
}
for (let i = 1; i <= 3; i++) {
  await timed(`translate en->hi #${i}`, () => postJson("/api/v4/translate", { text: EN, from: "en", to: "hi" }));
}

// 3. Transcription legs with real speech, both languages
const HI_WAV = "v4-trials/audio/conv-hi-01.wav";
const EN_WAV = "v4-trials/audio/conv-en-01.wav";
const HI16 = "v4-trials/audio/conv-hi-01-16k.wav";
const EN16 = "v4-trials/audio/conv-en-01-16k.wav";
await timed("gemini-transcribe hi (auto)", () => postAudio("/api/gemini-transcribe", HI_WAV, "auto"));
await timed("gemini-transcribe en (auto)", () => postAudio("/api/gemini-transcribe", EN_WAV, "auto"));
await timed("groq-transcribe hi (auto)", () => postAudio("/api/groq-transcribe", HI_WAV, "auto"));
await timed("groq-transcribe en (auto)", () => postAudio("/api/groq-transcribe", EN_WAV, "auto"));
await timed("stt-live hi (16k)", () => postAudio("/api/v4/stt-live", HI16, "hi"));
await timed("stt-live en (16k)", () => postAudio("/api/v4/stt-live", EN16, "en"));

writeFileSync("v5-live-proof/probe-latency-2026-12-10-after.json", JSON.stringify(results, null, 2));
console.log("wrote v5-live-proof/probe-latency-2026-12-10-after.json");
