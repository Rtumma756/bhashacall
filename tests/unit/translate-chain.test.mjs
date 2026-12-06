/**
 * Translate-chain unit test — V3 (Dec 6, 2026). Stubbed-model
 * logic tests for lib/translate-chain.ts: they prove the SINGLE
 * OpenRouter leg (google/gemini-3.5-flash-lite) with a stubbed
 * fetch, never a real model call. There is no second leg — when
 * the leg fails, the chain reports rate_limited / unavailable.
 * Live-model behaviour (real key + real model) is covered by
 * the deployed variant's smoke tests, where a 429 is reported
 * inconclusive, never red.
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
const { translateWithFallback, OPENROUTER_MODEL, OPENROUTER_CHAT_URL, LEG_TIMEOUT_MS } = mod;

assert.equal(OPENROUTER_MODEL, "google/gemini-3.5-flash-lite");
assert.equal(OPENROUTER_CHAT_URL, "https://openrouter.ai/api/v1/chat/completions");
assert.equal(LEG_TIMEOUT_MS, 4000);

const SYSTEM = "You translate. Output ONLY the translation.";
const TEXT = "Good morning, how are you?";

/** A stub fetch that answers from a scripted list of responses. */
function stubFetch(script) {
  const calls = [];
  let i = 0;
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), signal: init.signal });
    const step = script[Math.min(i++, script.length - 1)];
    if (step.thrown) throw new Error("network down");
    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
    return {
      status: step.status,
      json: async () => step.json,
    };
  };
  return { fn, calls };
}

function okJson(translated, extra = {}) {
  return { choices: [{ message: { content: translated } }], ...extra };
}

// 1. OpenRouter success — one call, via "openrouter".
{
  const { fn, calls } = stubFetch([{ status: 200, json: okJson("శుభోదయం") }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM,
    userText: TEXT,
    openRouterKey: "or-test-key",
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "openrouter" });
  assert.equal(calls.length, 1, "single leg: exactly one upstream call");
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(calls[0].body.model, "google/gemini-3.5-flash-lite");
  assert.equal(calls[0].body.max_tokens, 1024);
  assert.equal(calls[0].body.messages[0].content, SYSTEM);
  assert.equal(calls[0].body.messages[1].content, TEXT);
}

// 2. OpenRouter 429 — rate_limited (the client advances).
{
  const { fn, calls } = stubFetch([{ status: 429, json: {} }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM,
    userText: TEXT,
    openRouterKey: "or-test-key",
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429 });
  assert.equal(calls.length, 1, "a throttled leg is not retried in-chain");
}

// 3. OpenRouter 502 — unavailable (not a rate limit).
{
  const { fn } = stubFetch([{ status: 502, json: {} }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM,
    userText: TEXT,
    openRouterKey: "or-test-key",
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
}

// 4. Network throw — unavailable.
{
  const { fn } = stubFetch([{ thrown: true }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM,
    userText: TEXT,
    openRouterKey: "or-test-key",
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
}

// 5. No key — unavailable, and fetch is never called.
{
  const { fn, calls } = stubFetch([{ status: 200, json: okJson("శుభోదయం") }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM,
    userText: TEXT,
    openRouterKey: null,
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.equal(calls.length, 0, "no key means no upstream call");
}

// 6. 200 with an empty answer — reasoning starved, a failure
// (never a silent empty turn).
{
  const { fn } = stubFetch([{ status: 200, json: okJson("   ") }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM,
    userText: TEXT,
    openRouterKey: "or-test-key",
    fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
}

// 7. The leg hangs forever — the chain aborts it at the timeout
// and reports unavailable, in well under a second.
{
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, signal: init.signal });
    return new Promise(() => {}); // never settles
  };
  const start = Date.now();
  const r = await translateWithFallback({
    systemPrompt: SYSTEM,
    userText: TEXT,
    openRouterKey: "or-test-key",
    legTimeoutMs: 50,
    fetchFn: fn,
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.ok(elapsed < 1000, `hung leg must not stall the turn (took ${elapsed}ms)`);
  assert.ok(calls[0].signal instanceof AbortSignal, "the fetch gets an abort signal");
  assert.equal(calls[0].signal.aborted, true, "the hung fetch is aborted at the timeout");
}

// 8. The leg is slow but WOULD answer (500 ms) — the chain does
// not wait for it at a 50 ms timeout.
{
  const { fn } = stubFetch([{ delayMs: 500, status: 200, json: okJson("slow") }]);
  const start = Date.now();
  const r = await translateWithFallback({
    systemPrompt: SYSTEM,
    userText: TEXT,
    openRouterKey: "or-test-key",
    legTimeoutMs: 50,
    fetchFn: fn,
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.ok(elapsed < 300, `slow leg must not be awaited (took ${elapsed}ms)`);
}

console.log("translate-chain: all 8 stubbed checks green (single OpenRouter leg, rate-limit advances, slow legs time out at 4 s, no key means no call).");
