/**
 * OpenRouter-client unit test — V3 (Dec 6, 2026). Stubbed-model
 * logic tests for lib/openrouter-client.ts: they prove the
 * OpenRouter chat-completions call shape (endpoint, key header,
 * request body incl. the input_audio part + format mapping) and
 * the response parsing for both the translate leg (text -> text)
 * and the transcribe leg (audio -> text), with a stubbed fetch
 * — never a real model call. Live-model behaviour (real key +
 * real google/gemini-3.5-flash, incl. real webm/mp4 turn
 * audio) is covered by the deployed variant's smoke tests.
 *
 * Runs in plain node (no browser): compiles lib/openrouter-client.ts
 * with tsc and stubs fetch. Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outDir = mkdtempSync(join(tmpdir(), "openrouter-client-"));
execFileSync(
  "npx",
  [
    "tsc",
    "lib/openrouter-client.ts",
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

const mod = await import(join(outDir, "openrouter-client.js"));
const {
  openRouterTranslateText,
  openRouterTranscribeAudio,
  openRouterAudioFormat,
  fetchWithTimeout,
  OPENROUTER_MODEL,
  OPENROUTER_CHAT_URL,
  OPENROUTER_TRANSLATE_MAX_TOKENS,
  OPENROUTER_TRANSCRIBE_MAX_TOKENS,
  OPENROUTER_TRANSLATE_TIMEOUT_MS,
} = mod;

assert.equal(OPENROUTER_MODEL, "google/gemini-3.5-flash");
assert.equal(OPENROUTER_CHAT_URL, "https://openrouter.ai/api/v1/chat/completions");
assert.equal(OPENROUTER_TRANSLATE_MAX_TOKENS, 1024);
assert.equal(OPENROUTER_TRANSCRIBE_MAX_TOKENS, 2048);
assert.equal(OPENROUTER_TRANSLATE_TIMEOUT_MS, 10_000);

const SYSTEM = "You translate. Output ONLY the translation.";
const TEXT = "Good morning, how are you?";
const B64 = "AAAAOGg=="; // dummy audio bytes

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

function okJson(content, extra = {}) {
  return { choices: [{ message: { content } }], ...extra };
}

// 0. Format mapping: the browser's recorder MIMEs declare to
// OpenRouter as webm (Chrome) / m4a (iOS Safari mp4).
assert.equal(openRouterAudioFormat("audio/webm;codecs=opus"), "webm");
assert.equal(openRouterAudioFormat("audio/webm"), "webm");
assert.equal(openRouterAudioFormat("audio/mp4"), "m4a");
assert.equal(openRouterAudioFormat("audio/wav"), "wav");
assert.equal(openRouterAudioFormat("audio/mpeg"), "mp3");
assert.equal(openRouterAudioFormat("audio/ogg"), "ogg");
assert.equal(openRouterAudioFormat(""), "webm");

// 1. Translate success — endpoint, bearer key, model, budget,
// system + user messages, usage passthrough.
{
  const { fn, calls } = stubFetch([
    { status: 200, json: okJson("శుభోదయం", { usage: { prompt_tokens: 120, completion_tokens: 30 } }) },
  ]);
  const r = await openRouterTranslateText({
    apiKey: "or-test-key",
    systemPrompt: SYSTEM,
    userText: TEXT,
    fetchFn: fn,
  });
  assert.deepEqual(r, {
    ok: true,
    text: "శుభోదయం",
    usage: { promptTokens: 120, completionTokens: 30 },
  });
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(calls[0].headers.Authorization, "Bearer or-test-key");
  assert.equal(calls[0].body.model, "google/gemini-3.5-flash");
  assert.equal(calls[0].body.temperature, 0.2);
  assert.equal(calls[0].body.max_tokens, 1024);
  assert.equal(calls[0].body.messages[0].role, "system");
  assert.equal(calls[0].body.messages[0].content, SYSTEM);
  assert.equal(calls[0].body.messages[1].content, TEXT);
}

// 2. Translate 429 — rateLimited.
{
  const { fn } = stubFetch([{ status: 429, json: {} }]);
  const r = await openRouterTranslateText({
    apiKey: "or-test-key",
    systemPrompt: SYSTEM,
    userText: TEXT,
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: true });
}

// 3. Translate 502 — not rate-limited.
{
  const { fn } = stubFetch([{ status: 502, json: {} }]);
  const r = await openRouterTranslateText({
    apiKey: "or-test-key",
    systemPrompt: SYSTEM,
    userText: TEXT,
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: false });
}

// 4. Translate network throw — not rate-limited.
{
  const { fn } = stubFetch([{ thrown: true }]);
  const r = await openRouterTranslateText({
    apiKey: "or-test-key",
    systemPrompt: SYSTEM,
    userText: TEXT,
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: false });
}

// 5. Translate 200 with an empty answer — a failure (reasoning
// starved), never a silent empty turn.
{
  const { fn } = stubFetch([{ status: 200, json: okJson("  ") }]);
  const r = await openRouterTranslateText({
    apiKey: "or-test-key",
    systemPrompt: SYSTEM,
    userText: TEXT,
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: false });
}

// 6. Transcribe success (webm) — input_audio part carries the
// base64 + declared format; temperature 0; budget 2048.
{
  const { fn, calls } = stubFetch([{ status: 200, json: okJson("Good morning") }]);
  const r = await openRouterTranscribeAudio({
    apiKey: "or-test-key",
    audioBase64: B64,
    mimeType: "audio/webm;codecs=opus",
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, text: "Good morning", usage: undefined });
  const content = calls[0].body.messages[0].content;
  assert.equal(calls[0].body.model, "google/gemini-3.5-flash");
  assert.equal(calls[0].body.temperature, 0);
  assert.equal(calls[0].body.max_tokens, 2048);
  assert.equal(content[0].type, "text");
  assert.match(content[0].text, /Transcribe the speech/);
  // Dec 6 fix 4: mixed-language instruction — code-mixed words
  // are transcribed as spoken, never translated across languages.
  assert.match(content[0].text, /mix languages/);
  assert.match(content[0].text, /preserve code-mixed words as heard/);
  assert.equal(content[1].type, "input_audio");
  assert.equal(content[1].input_audio.data, B64);
  assert.equal(content[1].input_audio.format, "webm");
}

// 6b. Transcribe with conversation context — the last turns ride
// in the prompt for disambiguation only (transcribe ONLY the
// current clip); without context the prompt carries none.
{
  const { fn, calls } = stubFetch([{ status: 200, json: okJson("Good morning") }]);
  const r = await openRouterTranscribeAudio({
    apiKey: "or-test-key",
    audioBase64: B64,
    mimeType: "audio/webm;codecs=opus",
    context: ["Namaste => Hello", "Ela unnaru => How are you"],
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, text: "Good morning", usage: undefined });
  const prompt = calls[0].body.messages[0].content[0].text;
  assert.match(prompt, /Conversation context/);
  assert.match(prompt, /Namaste => Hello/);
  assert.match(prompt, /transcribe ONLY the speech in this clip/);
  const { fn: fn2, calls: calls2 } = stubFetch([{ status: 200, json: okJson("Hi") }]);
  await openRouterTranscribeAudio({
    apiKey: "or-test-key",
    audioBase64: B64,
    mimeType: "audio/webm",
    fetchFn: fn2,
  });
  assert.doesNotMatch(calls2[0].body.messages[0].content[0].text, /Conversation context/);
}

// 7. Transcribe (mp4) — declared m4a.
{
  const { fn, calls } = stubFetch([{ status: 200, json: okJson("Namaste") }]);
  const r = await openRouterTranscribeAudio({
    apiKey: "or-test-key",
    audioBase64: B64,
    mimeType: "audio/mp4",
    fetchFn: fn,
  });
  assert.equal(r.ok, true);
  assert.equal(calls[0].body.messages[0].content[1].input_audio.format, "m4a");
}

// 8. Transcribe 200 with an empty answer — no speech, an empty
// SUCCESS (the prompt's contract, exactly like Whisper's "").
{
  const { fn } = stubFetch([{ status: 200, json: okJson("") }]);
  const r = await openRouterTranscribeAudio({
    apiKey: "or-test-key",
    audioBase64: B64,
    mimeType: "audio/webm",
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, text: "", usage: undefined });
}

// 9. Transcribe 429 — rateLimited.
{
  const { fn } = stubFetch([{ status: 429, json: {} }]);
  const r = await openRouterTranscribeAudio({
    apiKey: "or-test-key",
    audioBase64: B64,
    mimeType: "audio/webm",
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: true });
}

// 10. Transcribe 502 / network throw — not rate-limited.
{
  const { fn } = stubFetch([{ status: 502, json: {} }]);
  const r = await openRouterTranscribeAudio({
    apiKey: "or-test-key",
    audioBase64: B64,
    mimeType: "audio/webm",
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, rateLimited: false });
  const { fn: fn2 } = stubFetch([{ thrown: true }]);
  const r2 = await openRouterTranscribeAudio({
    apiKey: "or-test-key",
    audioBase64: B64,
    mimeType: "audio/webm",
    fetchFn: fn2,
  });
  assert.deepEqual(r2, { ok: false, rateLimited: false });
}

console.log("openrouter-client: all 12 stubbed-model checks green (translate + transcribe, key header, input_audio webm/m4a, empty-as-failure for translate, empty-as-success for transcribe, mixed-language prompt, context in prompt).");

// 13. fetchWithTimeout (Dec 6 stall fix): a fetch that never
//     settles resolves null at the deadline — the hung-translate
//     proof at the unit level (the session's translate leg uses
//     this; a null is a timeout, counted toward the 3-failure
//     budget). A fetch that answers in time still returns its
//     response, and the abort signal is delivered.
{
  const never = () => new Promise(() => {});
  const t0 = Date.now();
  const r = await fetchWithTimeout(never, "https://example.invalid/x", {}, 100);
  assert.equal(r, null, "a never-settling fetch resolves null on timeout");
  assert.ok(Date.now() - t0 < 5000, "the timeout fires promptly, it does not wait forever");
  assert.ok(Date.now() - t0 >= 90, "the timeout waits the full deadline");

  const fast = async () => ({ status: 200, ok: true });
  const r2 = await fetchWithTimeout(fast, "https://example.invalid/x", {}, 1000);
  assert.equal(r2?.status, 200, "a fast fetch still returns its response");

  let sawSignal = null;
  const hanging = (_url, init) => {
    sawSignal = init?.signal ?? null;
    return new Promise(() => {});
  };
  await fetchWithTimeout(hanging, "https://example.invalid/x", {}, 50);
  assert.ok(sawSignal instanceof AbortSignal, "the fetch receives an abort signal");
  assert.equal(sawSignal.aborted, true, "the signal is aborted at the deadline");
}

console.log("openrouter-client: fetchWithTimeout check green (never-settling fetch -> null at deadline, fast fetch passes through, abort signal delivered).");
