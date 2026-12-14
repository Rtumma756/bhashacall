/**
 * Gemini-client unit test (Dec 6, 2026) — stubbed-model logic
 * tests for lib/gemini-client.ts: they prove the Gemini REST
 * call shape (endpoint, key header, request body) and the
 * response parsing for both the translate leg (text -> text)
 * and the transcribe leg (audio -> text), with a stubbed fetch
 * — never a real model call. Live-model behaviour (real key +
 * real gemini-3.5-flash-lite) is covered by the production suite in
 * tests/translation.spec.ts and by the live probes.
 *
 * Runs in plain node (no browser): compiles lib/gemini-client.ts
 * with tsc and stubs fetch. Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outDir = mkdtempSync(join(tmpdir(), "gemini-client-"));
execFileSync(
  "npx",
  [
    "tsc",
    "lib/gemini-client.ts",
    "--target",
    "es2022",
    "--module",
    "nodenext",
    "--moduleResolution",
    "nodenext",
    "--outDir",
    outDir,
    "--skipLibCheck",
    "--strict",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);

const mod = await import(join(outDir, "gemini-client.js"));
const { geminiTranslateText, geminiTranscribeAudio, GEMINI_TRANSLATE_MODEL, geminiModelUrl } = mod;

assert.equal(GEMINI_TRANSLATE_MODEL, "gemini-3.5-flash-lite");
assert.equal(
  geminiModelUrl("gemini-3.5-flash-lite"),
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
);

const SYSTEM = "You translate. Output ONLY the translation.";
const TEXT = "Good morning, how are you?";

/** A stub fetch that answers from a scripted list of responses. */
function stubFetch(script) {
  const calls = [];
  let i = 0;
  const fn = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const step = script[Math.min(i++, script.length - 1)];
    if (step.thrown) throw new Error("network down");
    return {
      status: step.status,
      json: async () => step.json,
    };
  };
  return { fn, calls };
}

function geminiJson(text) {
  return { candidates: [{ content: { parts: [{ text }] } }] };
}

// 1. Translate: 200 with text — the key rides the
//    x-goog-api-key header (never a ?key= query param, which
//    would leak into logs), the system prompt is a
//    systemInstruction, the input is the user content.
{
  const { fn, calls } = stubFetch([{ status: 200, json: geminiJson("శుభోదయం") }]);
  const r = await geminiTranslateText({
    apiKey: "gem-test-key", systemPrompt: SYSTEM, userText: TEXT, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, text: "శుభోదయం" });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
  );
  assert.equal(calls[0].headers["x-goog-api-key"], "gem-test-key");
  assert.ok(!calls[0].url.includes("key="), "the key must not ride the URL");
  assert.equal(calls[0].body.systemInstruction.parts[0].text, SYSTEM);
  assert.equal(calls[0].body.contents[0].parts[0].text, TEXT);
  assert.equal(calls[0].body.generationConfig.temperature, 0.2);
}

// 2. Translate: 429 — rate-limited (the chain advances).
{
  const { fn } = stubFetch([{ status: 429, json: {} }]);
  const r = await geminiTranslateText({
    apiKey: "gem-test-key", systemPrompt: SYSTEM, userText: TEXT, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: true, status: 429, errorDetail: undefined }); // Dec 13 parity
}

// 3. Translate: 500 — a failure, not rate-limited.
{
  const { fn } = stubFetch([{ status: 500, json: {} }]);
  const r = await geminiTranslateText({
    apiKey: "gem-test-key", systemPrompt: SYSTEM, userText: TEXT, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: false, status: 500, errorDetail: undefined });
}

// 4. Translate: network throw — a failure, not rate-limited.
{
  const { fn } = stubFetch([{ thrown: true }]);
  const r = await geminiTranslateText({
    apiKey: "gem-test-key", systemPrompt: SYSTEM, userText: TEXT, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: false });
}

// 5. Translate: 200 with an empty answer — a failure (never a
//    silent empty turn; the chain only calls Gemini when the
//    earlier legs already failed).
{
  const { fn } = stubFetch([{ status: 200, json: geminiJson("") }]);
  const r = await geminiTranslateText({
    apiKey: "gem-test-key", systemPrompt: SYSTEM, userText: TEXT, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: false });
}

// 6. Translate: 200 with no candidates (blocked / empty) — a
//    failure, not a crash.
{
  const { fn } = stubFetch([{ status: 200, json: { candidates: [] } }]);
  const r = await geminiTranslateText({
    apiKey: "gem-test-key", systemPrompt: SYSTEM, userText: TEXT, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: false });
}

// 7. Transcribe: 200 with text — the audio rides inlineData
//    (base64 + mimeType), temperature 0 for a literal transcript.
{
  const { fn, calls } = stubFetch([{ status: 200, json: geminiJson("Hello, how are you?") }]);
  const r = await geminiTranscribeAudio({
    apiKey: "gem-test-key", audioBase64: "aGVsbG8=", mimeType: "audio/webm", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, text: "Hello, how are you?" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.contents[0].parts[0].inlineData.mimeType, "audio/webm");
  assert.equal(calls[0].body.contents[0].parts[0].inlineData.data, "aGVsbG8=");
  assert.equal(calls[0].body.generationConfig.temperature, 0);
}

// 8. Transcribe: 200 with an empty answer — non-speech, an
//    empty SUCCESS (the Whisper contract: "" means no speech).
{
  const { fn } = stubFetch([{ status: 200, json: geminiJson("") }]);
  const r = await geminiTranscribeAudio({
    apiKey: "gem-test-key", audioBase64: "aGVsbG8=", mimeType: "audio/mp4", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, text: "" });
}

// 9. Transcribe: 429 — rate-limited. Dec 9 (P0): the
//    failure carries the upstream status, so the route can log
//    it and return it in the 502 reason.
{
  const { fn } = stubFetch([{ status: 429, json: {} }]);
  const r = await geminiTranscribeAudio({
    apiKey: "gem-test-key", audioBase64: "aGVsbG8=", mimeType: "audio/webm", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: true, status: 429, errorDetail: undefined });
}

// 9b. Transcribe: 500 — the upstream status rides the
//     failure (Dec 9, P0: the route logs it instead of
//     collapsing every upstream failure into one 502).
{
  const { fn } = stubFetch([{ status: 500, json: {} }]);
  const r = await geminiTranscribeAudio({
    apiKey: "gem-test-key", audioBase64: "aGVsbG8=", mimeType: "audio/webm", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: false, status: 500, errorDetail: undefined });
}

// 9c. Transcribe: an aborted fetch (the route's 4 s timeout)
//     is a failure with NO status — the route reports it as
//     timeout-or-unreachable, never as a made-up status.
{
  const { fn } = stubFetch([{ thrown: true }]);
  const r = await geminiTranscribeAudio({
    apiKey: "gem-test-key", audioBase64: "aGVsbG8=", mimeType: "audio/webm", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: false });
}

// 10. Transcribe: the iOS mime type rides through unchanged
//     (mp4 from Safari — Gemini accepts it).
{
  const { fn, calls } = stubFetch([{ status: 200, json: geminiJson("నమస్కారం") }]);
  const r = await geminiTranscribeAudio({
    apiKey: "gem-test-key", audioBase64: "aGVsbG8=", mimeType: "audio/mp4", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, text: "నమస్కారం" });
  assert.equal(calls[0].body.contents[0].parts[0].inlineData.mimeType, "audio/mp4");
}

// 11. Translate speakerLang anchor (QA D5, Dec 13): the
//     speaker's selected language is appended to the system
//     prompt (was computed and never used); absent = unchanged.
{
  const { fn, calls } = stubFetch([{ status: 200, json: geminiJson("નમસ્તે") }]);
  const r = await geminiTranslateText({
    apiKey: "gem-test-key", systemPrompt: SYSTEM, userText: TEXT, fetchFn: fn, speakerLang: "gu",
  });
  assert.deepEqual(r, { ok: true, text: "નમસ્તે" });
  assert.match(calls[0].body.systemInstruction.parts[0].text, /speaker selected Gujarati/);
  assert.ok(calls[0].body.systemInstruction.parts[0].text.startsWith(SYSTEM));
}

console.log("gemini-client: all 11 stubbed-model checks green (translate + transcribe, key header, empty-as-failure for translate, empty-as-success for transcribe, speakerLang anchor).");
