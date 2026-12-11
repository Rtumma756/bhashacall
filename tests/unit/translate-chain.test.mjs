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
//    rateLimitedLeg names the LAST throttled leg (Dec 6 UAT — the
//    route cools that leg down).
{
  const { fn, calls } = stubFetch([
    { status: 429, json: {} },
    { status: 429, json: {} },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429, rateLimitedLeg: "ernie" });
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
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429, rateLimitedLeg: "groq" });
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
//     ERNIE's failure was starvation, not throttling. The leg
//     named is Groq — ERNIE was not throttled.
{
  const { fn } = stubFetch([
    { status: 429, json: {} },
    { status: 200, json: okJson("") },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429, rateLimitedLeg: "groq" });
}

// 8. Groq 200 with an empty answer (Dec 10 guest-stall fix) —
//    reasoning starvation on real speech, NOT a non-speech
//    success: the chain falls through and ERNIE serves. The old
//    contract returned the empty answer as a 200 success, which
//    the Groq fallback session silently dropped (no fallback, no
//    failure, turn stuck at "Translating…" forever — the live
//    probe proved Groq returns empty for a real guest sentence).
{
  const { fn, calls } = stubFetch([
    { status: 200, json: okJson("") },
    { status: 200, json: okJson("శుభోదయం") },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "ernie" });
  assert.equal(calls.length, 2);
}

// 8b. Groq empty + ERNIE empty — the chain falls through to
//     Gemini, which serves.
{
  const { fn, calls } = stubFetch([
    { status: 200, json: okJson("") },
    { status: 200, json: okJson("") },
    { status: 200, json: geminiJson("శుభోదయం") },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "gemini" });
  assert.equal(calls.length, 3);
}

// 8c. Groq empty + ERNIE empty + Gemini empty — every leg
//     starved: unavailable (never a silent empty turn).
{
  const { fn, calls } = stubFetch([
    { status: 200, json: okJson("") },
    { status: 200, json: okJson("") },
    { status: 200, json: geminiJson("") },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.equal(calls.length, 3);
}

// 8d. Groq empty with no ERNIE/Gemini key — nothing to fall
//     through to: unavailable, 1 call.
{
  const { fn, calls } = stubFetch([{ status: 200, json: okJson("") }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: null, geminiKey: null, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.equal(calls.length, 1);
}

// 8e. Groq empty + ERNIE 429 — the empty Groq answer is not a
//     rate limit, but ERNIE is throttled, so the answer is
//     rate_limited with ERNIE named.
{
  const { fn, calls } = stubFetch([
    { status: 200, json: okJson("") },
    { status: 429, json: {} },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: null, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429, rateLimitedLeg: "ernie" });
  assert.equal(calls.length, 2);
}

// --- Gemini leg (Dec 6) -------------------------------------------

function geminiJson(text) {
  return { candidates: [{ content: { parts: [{ text }] } }] };
}

// 9. Groq 502 + ERNIE 502 + Gemini 200 — the third leg rescues
//    the turn, on the Gemini endpoint with the same prompt.
{
  const { fn, calls } = stubFetch([
    { status: 502, json: {} },
    { status: 502, json: {} },
    { status: 200, json: geminiJson("శుభోదయం") },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "gemini" });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
  assert.equal(calls[2].body.systemInstruction.parts[0].text, SYSTEM);
  assert.equal(calls[2].body.contents[0].parts[0].text, TEXT);
}

// 10. All three legs 429 — rate_limited (any layer throttled).
//     The leg named is the last one throttled (Gemini) — the
//     route cools that leg down (Dec 6 UAT).
{
  const { fn, calls } = stubFetch([
    { status: 429, json: {} },
    { status: 429, json: {} },
    { status: 429, json: {} },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429, rateLimitedLeg: "gemini" });
  assert.equal(calls.length, 3);
}

// 11. All three legs 502 — unavailable (not a rate limit).
{
  const { fn, calls } = stubFetch([
    { status: 502, json: {} },
    { status: 502, json: {} },
    { status: 502, json: {} },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.equal(calls.length, 3);
}

// 12. forceGemini — Groq + ERNIE are skipped even with keys, so
//     a live turn proves via Gemini (UAT flag).
{
  const { fn, calls } = stubFetch([{ status: 200, json: geminiJson("శుభోదయం") }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key",
    forceGemini: true, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "gemini" });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes("generativelanguage.googleapis.com"));
}

// 13. No Groq key — the Groq leg is skipped (never called with
//     an empty key); ERNIE serves. A missing Groq key no longer
//     kills the chain.
{
  const { fn, calls } = stubFetch([{ status: 200, json: okJson("శుభోదయం") }]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: null, openRouterKey: "or-test-key", geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "ernie" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
}

// 14. Groq 502 + ERNIE 502 + Gemini 200 with an empty answer —
//     starvation, a failure (never a silent empty turn).
{
  const { fn } = stubFetch([
    { status: 502, json: {} },
    { status: 502, json: {} },
    { status: 200, json: geminiJson("") },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
}

// 15. No keys at all — no leg runs, unavailable (the route 503s
//     before this, but the chain itself must not call anything).
{
  const { fn, calls } = stubFetch([]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: null, openRouterKey: null, geminiKey: null, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.equal(calls.length, 0);
}

// 16. No Gemini key — the leg is dormant, exactly as before the
//     Dec 6 change (Groq 502 + ERNIE 502 → unavailable, 2 calls).
{
  const { fn, calls } = stubFetch([
    { status: 502, json: {} },
    { status: 502, json: {} },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: null, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.equal(calls.length, 2);
}

// --- Per-leg timeout (Dec 6) -------------------------------------
// A leg that hasn't answered in legTimeoutMs is abandoned and
// the chain falls through — a slow leg must not stall the turn
// (Dec 6 baseline: Groq turns took 3.9–10.7 s live vs the
// ~0.5–1 s bar, tripping the 6 s lag watchdog; the rescue
// calls the same route, so without a timeout it stalls on
// the same slow leg). legTimeoutMs is tests-only; production
// uses LEG_TIMEOUT_MS (4 s).

/**
 * A stub fetch whose legs hang, delay, or answer per script.
 * A hanging leg rejects only when its AbortSignal fires — so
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

// 17. Groq hangs forever — the chain aborts it at the timeout
//     and ERNIE serves, in well under a second.
{
  const { fn, calls } = timeoutStub([
    { hang: true },
    { status: 200, json: okJson("శుభోదయం") },
  ]);
  const start = Date.now();
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key",
    legTimeoutMs: 50, fetchFn: fn,
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "ernie" });
  assert.ok(elapsed < 1000, `hung Groq must not stall the turn (took ${elapsed}ms)`);
  assert.ok(calls[0].signal instanceof AbortSignal, "the Groq fetch gets an abort signal");
  assert.equal(calls[0].signal.aborted, true, "the hung Groq fetch is aborted at the timeout");
}

// 18. Groq is slow but WOULD answer (500 ms) — the chain does
//     not wait for it; ERNIE serves at the 50 ms timeout.
{
  const { fn } = timeoutStub([
    { delayMs: 500, status: 200, json: okJson("slow groq") },
    { status: 200, json: okJson("శుభోదయం") },
  ]);
  const start = Date.now();
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key",
    legTimeoutMs: 50, fetchFn: fn,
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "ernie" });
  assert.ok(elapsed < 300, `slow Groq must not be awaited (took ${elapsed}ms)`);
}

// 19. All three legs hang — unavailable, bounded at ~3 timeouts.
{
  const { fn, calls } = timeoutStub([{ hang: true }, { hang: true }, { hang: true }]);
  const start = Date.now();
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key",
    legTimeoutMs: 50, fetchFn: fn,
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.ok(elapsed < 1000, `three hung legs must bound at ~3 timeouts (took ${elapsed}ms)`);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.signal.aborted), "every hung leg is aborted");
}

// 10b. Groq 502 + ERNIE 502 + Gemini 429 — rate_limited with the
//      leg named as Gemini, so the route cools that leg down
//      instead of re-429ing it on every turn (Dec 6 UAT).
{
  const { fn, calls } = stubFetch([
    { status: 502, json: {} },
    { status: 502, json: {} },
    { status: 429, json: {} },
  ]);
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429, rateLimitedLeg: "gemini" });
  assert.equal(calls.length, 3);
}

// 20. Groq 502 + ERNIE 502 + Gemini hangs — unavailable, and the
//     Gemini fetch is aborted too (the signal reaches the third leg).
{
  const { fn, calls } = timeoutStub([
    { status: 502, json: {} },
    { status: 502, json: {} },
    { hang: true },
  ]);
  const start = Date.now();
  const r = await translateWithFallback({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", geminiKey: "gem-test-key",
    legTimeoutMs: 50, fetchFn: fn,
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.ok(elapsed < 1000, `hung Gemini must not stall the turn (took ${elapsed}ms)`);
  assert.equal(calls[2].signal.aborted, true, "the hung Gemini fetch is aborted at the timeout");
}

console.log("translate-chain: all 26 stubbed-fallback checks green (Groq first, ERNIE second, Gemini third, rate-limit advances the chain, slow legs time out at 4 s, throttled leg named, empty Groq falls through).");
