/**
 * Translate-chain unit test (V1, Dec 6, 2026) — stubbed-model
 * logic tests for lib/translate-chain.ts: they prove the
 * Gemini-only leg with a stubbed fetch, never a real model call.
 * V1 has ONE leg (Gemini 3.5 Flash-Lite); there is no Groq,
 * no ERNIE, no fallback to advance to — a failure is
 * rate_limited (429) or unavailable (502) and the caller shows
 * it plainly. Live-model behaviour (real Gemini) is covered by
 * the production suite in tests/translation.spec.ts, where a 429
 * is reported inconclusive, never red.
 *
 * Runs in plain node (no browser): compiles lib/translate-chain.ts
 * with tsc and stubs fetch. Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outDir = mkdtempSync(join(tmpdir(), "translate-chain-"));
execFileSync(
  "npx",
  [
    "tsc",
    "lib/translate-chain.ts",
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

const mod = await import(join(outDir, "translate-chain.js"));
const { translateViaGemini, translateWithFallback, LEG_TIMEOUT_MS } = mod;

assert.equal(LEG_TIMEOUT_MS, 4000);
// translateWithFallback is the back-compat alias for the single leg.
assert.equal(translateWithFallback, translateViaGemini);

const SYSTEM = "You translate. Output ONLY the translation.";
const TEXT = "Good morning, how are you?";
const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";

/** A stub fetch that answers from a scripted list of responses. */
function stubFetch(script) {
  const calls = [];
  let i = 0;
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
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

// 1. Gemini 200 — the turn is served, via "gemini", on the
//    Gemini endpoint with the same prompt, and only ONE call.
{
  const { fn, calls } = stubFetch([{ status: 200, json: geminiJson("శుభోదయం") }]);
  const r = await translateViaGemini({
    systemPrompt: SYSTEM, userText: TEXT, geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "gemini" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, GEMINI_URL);
  assert.equal(calls[0].body.systemInstruction.parts[0].text, SYSTEM);
  assert.equal(calls[0].body.contents[0].parts[0].text, TEXT);
  assert.equal(calls[0].headers["x-goog-api-key"], "gem-test-key");
}

// 2. Gemini 429 — rate_limited, leg named "gemini" (the route
//    cools that leg down for 60 s).
{
  const { fn, calls } = stubFetch([{ status: 429, json: {} }]);
  const r = await translateViaGemini({
    systemPrompt: SYSTEM, userText: TEXT, geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429, rateLimitedLeg: "gemini" });
  assert.equal(calls.length, 1);
}

// 3. Gemini 502 — unavailable (not a rate limit).
{
  const { fn } = stubFetch([{ status: 502, json: {} }]);
  const r = await translateViaGemini({
    systemPrompt: SYSTEM, userText: TEXT, geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
}

// 4. Gemini network throw — unavailable.
{
  const { fn, calls } = stubFetch([{ thrown: true }]);
  const r = await translateViaGemini({
    systemPrompt: SYSTEM, userText: TEXT, geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.equal(calls.length, 1);
}

// 5. Gemini 200 with an empty answer — a failure (never a silent
//    empty turn). Non-speech is answered empty by the transcribe
//    step and never reaches translation.
{
  const { fn } = stubFetch([{ status: 200, json: geminiJson("") }]);
  const r = await translateViaGemini({
    systemPrompt: SYSTEM, userText: TEXT, geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
}

// 6. No Gemini key — no call at all, unavailable (the route 503s
//    before this, but the chain itself must not call anything).
{
  const { fn, calls } = stubFetch([]);
  const r = await translateViaGemini({
    systemPrompt: SYSTEM, userText: TEXT, geminiKey: null, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.equal(calls.length, 0);
}

// 7. No other provider is ever called: the stub records every
//    URL, and only the Gemini endpoint appears — no Groq, no
//    OpenRouter.
{
  const { fn, calls } = stubFetch([{ status: 200, json: geminiJson("శుభోదయం") }]);
  await translateViaGemini({
    systemPrompt: SYSTEM, userText: TEXT, geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.ok(calls.every((c) => c.url.includes("generativelanguage.googleapis.com")));
  assert.ok(calls.every((c) => !c.url.includes("groq") && !c.url.includes("openrouter")));
}

// --- Per-leg timeout ---------------------------------------------
// A Gemini call that hasn't answered in legTimeoutMs is abandoned
// — a slow leg must not stall the turn. legTimeoutMs is
// tests-only; production uses LEG_TIMEOUT_MS (4 s).

/**
 * A stub fetch whose call hangs, delays, or answers per script.
 * A hanging call rejects only when its AbortSignal fires — so
 * the test proves the chain actually aborts the fetch, not
 * just that the race resolved.
 */
function timeoutStub(behaviors) {
  const calls = [];
  let i = 0;
  const fn = async (url, init) => {
    const step = behaviors[Math.min(i++, behaviors.length - 1)];
    calls.push({ url, signal: init?.signal });
    if (step.hang) {
      await new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
    return { status: step.status, json: async () => step.json };
  };
  return { fn, calls };
}

// 8. Gemini hangs forever — unavailable, bounded at one timeout,
//    and the fetch is aborted.
{
  const { fn, calls } = timeoutStub([{ hang: true }]);
  const start = Date.now();
  const r = await translateViaGemini({
    systemPrompt: SYSTEM, userText: TEXT, geminiKey: "gem-test-key",
    legTimeoutMs: 50, fetchFn: fn,
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.ok(elapsed < 1000, `hung Gemini must not stall the turn (took ${elapsed}ms)`);
  assert.ok(calls[0].signal instanceof AbortSignal, "the Gemini fetch gets an abort signal");
  assert.equal(calls[0].signal.aborted, true, "the hung Gemini fetch is aborted at the timeout");
}

// 9. Gemini is slow but WOULD answer (500 ms) — the chain does
//    not wait for it past the 50 ms timeout.
{
  const { fn } = timeoutStub([{ delayMs: 500, status: 200, json: geminiJson("slow gemini") }]);
  const start = Date.now();
  const r = await translateViaGemini({
    systemPrompt: SYSTEM, userText: TEXT, geminiKey: "gem-test-key",
    legTimeoutMs: 50, fetchFn: fn,
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.ok(elapsed < 300, `slow Gemini must not be awaited (took ${elapsed}ms)`);
}

console.log("translate-chain: all 9 Gemini-only checks green (single leg, rate-limit named, slow calls time out at 4 s, no other provider called).");
