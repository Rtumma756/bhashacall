/**
 * Translate-chain unit test (Dec 5, 2026) — stubbed-model logic
 * tests for lib/translate-chain.ts: they prove the chain ordering
 * and fallback code with a stubbed fetch, never a real model call.
 * Live-model behaviour (real Groq / real ERNIE) is covered by the
 * production suite in tests/translation.spec.ts, where a 429 is
 * reported inconclusive, never red.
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
    // The project tsconfig is strict: true — the boolean-literal
    // discriminant in LayerOutcome only narrows under strict mode.
    "--strict",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);

const mod = await import(join(outDir, "translate-chain.js"));
const { translateWithFallback, OPENROUTER_ERNIE_MODEL, OPENROUTER_ERNIE_MAX_TOKENS } = mod;

assert.equal(OPENROUTER_ERNIE_MODEL, "baidu/ernie-5.5-flash-preview:free");
assert.equal(OPENROUTER_ERNIE_MAX_TOKENS, 1000);

const SYSTEM = "You translate. Output ONLY the translation.";
const TEXT = "Good morning, how are you?";

/** A stub fetch that answers from a scripted list of responses. */
function stubFetch(script) {
  const calls = [];
  let i = 0;
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const step = script[Math.min(i++, script.length - 1)];
    if (step.thrown) throw new Error("network down");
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

// 1. Groq success — ERNIE is never called.
{
  const { fn, calls } = stubFetch([{ status: 200, json: okJson("శుభోదయం") }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "groq" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(calls[0].body.model, "openai/gpt-oss-120b");
}

// 2. Groq 429 — ERNIE takes over with max_tokens 1000 + the same
//    output-only prompt, on the OpenRouter endpoint, with its own key.
{
  const { fn, calls } = stubFetch([
    { status: 429, json: {} },
    { status: 200, json: okJson("శుభోదయం") },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "ernie" });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(calls[1].body.model, "baidu/ernie-5.5-flash-preview:free");
  assert.equal(calls[1].body.max_tokens, 1000);
  assert.equal(calls[1].body.messages[0].content, SYSTEM);
  assert.equal(calls[1].body.messages[1].content, TEXT);
  assert.equal(calls[0].body.messages[0].content, SYSTEM, "ERNIE gets the same system prompt as Groq");
}

// 3. Groq 429 + ERNIE 429 — rate_limited, so the client advances
//    to Web Speech instead of spinning on a throttled chain.
{
  const { fn, calls } = stubFetch([
    { status: 429, json: {} },
    { status: 429, json: {} },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429 });
  assert.equal(calls.length, 2);
}

// 4. Groq 502 + ERNIE 502 — unavailable (not a rate limit).
{
  const { fn } = stubFetch([
    { status: 502, json: {} },
    { status: 502, json: {} },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
}

// 5. Groq 429 with no OpenRouter key — no ERNIE attempt, the Groq
//    failure passes straight through (the layer is dormant).
{
  const { fn, calls } = stubFetch([{ status: 429, json: {} }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: null, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429 });
  assert.equal(calls.length, 1);
}

// 6. Groq network throw — ERNIE still gets its attempt.
{
  const { fn, calls } = stubFetch([
    { thrown: true },
    { status: 200, json: okJson("శుభోదయం") },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "ernie" });
  assert.equal(calls.length, 2);
}

// 7. Groq 502 + ERNIE 200 with an empty answer — reasoning
//    starved, a failure (never a silent empty turn). Groq was not
//    rate-limited, so this is unavailable, not rate_limited.
{
  const { fn } = stubFetch([
    { status: 502, json: {} },
    { status: 200, json: okJson("") },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
}

// 7b. Groq 429 + ERNIE 200 empty — the either-layer rule: Groq
//     was rate-limited, so the answer is rate_limited even though
//     ERNIE's failure was starvation, not throttling.
{
  const { fn } = stubFetch([
    { status: 429, json: {} },
    { status: 200, json: okJson("") },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429 });
}

// 8. Groq 200 with an empty answer (non-speech) — returned as-is,
//    no ERNIE attempt: the existing contract is unchanged.
{
  const { fn, calls } = stubFetch([{ status: 200, json: okJson("") }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "", via: "groq" });
  assert.equal(calls.length, 1);
}

console.log("translate-chain: all 10 stubbed-fallback checks green (Groq first, ERNIE second, rate-limit advances the chain).");
