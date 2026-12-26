/**
 * V4 engine unit test (Dec 8, 2026) — stubbed-logic tests for the
 * JusTalk V4 engine (branch justalk-v4-trial ONLY):
 * lib/v4-routing.ts (per-language STT routing, silence gate,
 * turn-text resolution), lib/v4-translate.ts (B→D chain with a
 * stubbed D, never the direct Gemini endpoint), and
 * lib/v4-normalize.ts (digit normalisation, spelling variants).
 *
 * Runs in plain node (no browser): compiles the three modules
 * with tsc and stubs fetch. Run: npm run test:unit
 *
 * These prove the routing/gate/chain code with stubbed legs —
 * never a real model call. Live-model behaviour (real Groq /
 * real OpenRouter / real Transcribe Live) is proven by the bench
 * (V4-TRIAL-REPORT §13–§16) and, for the client-side Live
 * session, only by a real browser UAT — the Playwright V4 spec
 * (tests/v4.spec.ts) proves wiring with stubbed legs, not
 * upstream behaviour.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outDir = mkdtempSync(join(tmpdir(), "v4-engine-"));
execFileSync(
  "npx",
  [
    "tsc",
    "lib/v4-routing.ts",
    "lib/v4-translate.ts",
    "lib/v4-normalize.ts",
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

const routing = await import(join(outDir, "v4-routing.js"));
const translate = await import(join(outDir, "v4-translate.js"));
const normalize = await import(join(outDir, "v4-normalize.js"));

const { routeSttLegs, V4_SILENCE_RMS, audioRms, shouldSendToOpenRouter, resolveTurnText, V4_STT_LEG_LABEL, isBleedSegment, allLegs502, chunkedProbeAllowed, V4_ALL_LEGS_502_COOLDOWN_MS, V4_BLEED_RMS_MIN, V4_BLEED_RMS_MAX } = routing;
const { translateV4: translateV4Raw, V4_LEG_TIMEOUT_MS, resetV4TranslateCooldownsForTest } = translate;
// Dec26 minute-cooldown is module state; isolate each case.
const translateV4 = (o) => { resetV4TranslateCooldownsForTest(); return translateV4Raw(o); };
const { normalizeDisplayText, normalizeForWer, normalizeSpelling, sameTurnText, digitTokenToWords } = normalize;

let checks = 0;
function check(name, fn) {
  fn();
  checks++;
}

// --- Per-language routing (§16.7) -------------------------------

check("te: Live streams, OpenRouter is primary + confirmatory, no Groq", () => {
  assert.deepEqual(routeSttLegs("te"), {
    streaming: "live",
    primary: "openrouter",
    confirmatory: "openrouter",
    delayedConfirmatory: null,
  });
});

check("gu: Live primary, OpenRouter confirms, no Groq", () => {
  assert.deepEqual(routeSttLegs("gu"), {
    streaming: "live",
    primary: "live",
    confirmatory: "openrouter",
    delayedConfirmatory: null,
  });
});

check("hi/en: Live primary, Groq delayed confirmatory only, no OpenRouter primary", () => {
  for (const lang of ["hi", "en"]) {
    assert.deepEqual(routeSttLegs(lang), {
      streaming: "live",
      primary: "live",
      confirmatory: null,
      delayedConfirmatory: "groq-whisper",
    });
  }
});

check("pill labels name the live STT leg for every leg", () => {
  assert.equal(V4_STT_LEG_LABEL.live, "Transcribe Live");
  assert.equal(V4_STT_LEG_LABEL["live-chunk"], "Transcribe Live (chunked)");
  assert.equal(V4_STT_LEG_LABEL.openrouter, "OpenRouter");
  assert.equal(V4_STT_LEG_LABEL["groq-whisper"], "Groq Whisper");
});

// --- Silence gate (§16.1: OpenRouter hallucinates on silence) ---

check("silence gate threshold is 0.004 RMS (Dec 13 holding recalibration)", () => {
  assert.equal(V4_SILENCE_RMS, 0.004);
});

check("audioRms: digital silence is 0, speech is above the gate", () => {
  assert.equal(audioRms([]), 0);
  assert.equal(audioRms(new Float32Array(16000)), 0);
  // 2 s of digital silence, exactly the bench hallucination case.
  assert.equal(shouldSendToOpenRouter(audioRms(new Float32Array(32000))), false);
  // A 0.1-amplitude tone clears the gate.
  const tone = new Float32Array(1600).fill(0.1);
  assert.ok(audioRms(tone) > 0.09 && audioRms(tone) < 0.11);
  assert.equal(shouldSendToOpenRouter(audioRms(tone)), true);
  // Quiet iOS speech (0.005) passes; under-gate stays gated.
  assert.equal(shouldSendToOpenRouter(0.005), true);
  assert.equal(shouldSendToOpenRouter(0.003), false);
  assert.equal(shouldSendToOpenRouter(0.004), true);
});

check("silence gate: hallucinated text on a silent turn is never sent", () => {
  // The bench case: OpenRouter returned Telugu/Hindi text on 2 s
  // of digital silence. The gate is the only thing standing
  // between that hallucination and the transcript — a silent
  // turn's RMS is 0, so shouldSendToOpenRouter is false and the
  // engine never posts the chunk.
  const silentTurnRms = audioRms(new Float32Array(32000));
  assert.equal(silentTurnRms, 0);
  assert.equal(shouldSendToOpenRouter(silentTurnRms), false);
});

// --- Turn-text resolution (te/gu: OpenRouter wins) ---------------

check("te disagreement: OpenRouter wins over Live", () => {
  const r = resolveTurnText({
    liveText: "నమస్కారం ఎలా ఉన్నారు",
    openRouterText: "నమస్కారం, ఎలా ఉన్నారు?",
    sourceLang: "te",
  });
  // Same normalised text = agreement — Live text kept, Live leg.
  assert.deepEqual(r, { text: "నమస్కారం ఎలా ఉన్నారు", leg: "live" });
  const d = resolveTurnText({
    liveText: "నమస్తే",
    openRouterText: "నమస్కారం, మీరు ఎలా ఉన్నారు?",
    sourceLang: "te",
  });
  assert.deepEqual(d, { text: "నమస్కారం, మీరు ఎలా ఉన్నారు?", leg: "openrouter" });
});

check("te: empty OpenRouter answer is genuinely empty — Live stands", () => {
  const r = resolveTurnText({ liveText: "నమస్కారం", openRouterText: "", sourceLang: "te" });
  assert.deepEqual(r, { text: "నమస్కారం", leg: "live" });
  const n = resolveTurnText({ liveText: "", openRouterText: "", sourceLang: "te" });
  assert.equal(n, null);
});

check("te: Live empty, OpenRouter has text — OpenRouter serves", () => {
  const r = resolveTurnText({ liveText: "", openRouterText: "నమస్కారం", sourceLang: "te" });
  assert.deepEqual(r, { text: "నమస్కారం", leg: "openrouter" });
});

check("gu disagreement: OpenRouter wins, same as te", () => {
  const r = resolveTurnText({
    liveText: "કેમ છો",
    openRouterText: "નમસ્તે, કેમ છો?",
    sourceLang: "gu",
  });
  assert.deepEqual(r, { text: "નમસ્તે, કેમ છો?", leg: "openrouter" });
});

check("hi/en: Live stands; OpenRouter only fills in when Live is empty", () => {
  assert.deepEqual(
    resolveTurnText({ liveText: "नमस्ते", openRouterText: "नमस्कार, कैसे हैं?", sourceLang: "hi" }),
    { text: "नमस्ते", leg: "live" },
  );
  assert.deepEqual(
    resolveTurnText({ liveText: "", openRouterText: "Hello there", sourceLang: "en" }),
    { text: "Hello there", leg: "openrouter" },
  );
  assert.equal(resolveTurnText({ liveText: "", openRouterText: "", sourceLang: "en" }), null);
});

// --- Digit normalisation (§16.7 gate 3) -------------------------

check("digitTokenToWords: 0–20 + tens + 100, per language", () => {
  assert.equal(digitTokenToWords("3", "hi"), "तीन");
  assert.equal(digitTokenToWords("3", "te"), "మూడు");
  assert.equal(digitTokenToWords("3", "gu"), "ત્રણ");
  assert.equal(digitTokenToWords("3", "en"), "three");
  assert.equal(digitTokenToWords("0", "te"), "సున్నా");
  assert.equal(digitTokenToWords("20", "hi"), "बीस");
  assert.equal(digitTokenToWords("100", "en"), "one hundred");
  assert.equal(digitTokenToWords("21", "hi"), null, "21 stays digits (out of table)");
  assert.equal(digitTokenToWords("3:00", "hi"), null, "times stay digits");
  assert.equal(digitTokenToWords("3.5", "hi"), null, "decimals stay digits");
  assert.equal(digitTokenToWords("३", "hi"), "तीन", "Devanagari digits fold");
  assert.equal(digitTokenToWords("౩", "te"), "మూడు", "Telugu digits fold");
});

check("normalizeDisplayText: digits become words, times keep digits", () => {
  assert.equal(normalizeDisplayText("3 बजे मिलते हैं", "hi"), "तीन बजे मिलते हैं");
  assert.equal(normalizeDisplayText("meet at 3:00", "en"), "meet at 3:00");
  assert.equal(normalizeDisplayText("20% discount", "en"), "twenty% discount");
  assert.equal(normalizeDisplayText("hello world", "en"), "hello world");
});

check("normalizeSpelling: हाँ/हां, हैलो/हेलो, zero-width strip", () => {
  assert.equal(normalizeSpelling("हाँ"), normalizeSpelling("हां"));
  assert.equal(normalizeSpelling("हैलो दुनिया"), "हेलो दुनिया");
  assert.equal(normalizeSpelling("a\u200bb"), "ab", "zero-width space stripped");
});

check("normalizeSpelling: Telugu ౦→ం only inside a word, standalone ౦ stays a digit", () => {
  // The te-02 reference artefact: ౦ written where anusvara
  // belongs, inside a word.
  assert.equal(normalizeSpelling("చేస్తా౦"), "చేస్తాం");
  // A standalone ౦ is a real zero — it must survive spelling
  // so the digit table can render it as సున్నా.
  assert.equal(normalizeSpelling("౦"), "౦");
  assert.equal(normalizeForWer("ఇది ౦", "te"), "ఇది సున్నా");
});

check("normalizeForWer: digits↔words score as the same word", () => {
  assert.equal(normalizeForWer("तीन बजे", "hi"), normalizeForWer("3 बजे", "hi"));
  assert.equal(normalizeForWer("meet at three", "en"), normalizeForWer("meet at 3", "en"));
  assert.equal(normalizeForWer("చేస్తా౦ అని", "te"), normalizeForWer("చేస్తాం అని", "te"));
});

check("sameTurnText: spelling + digit variants are the same turn", () => {
  assert.equal(sameTurnText("3 बजे", "तीन बजे", "hi"), true);
  assert.equal(sameTurnText("हैलो", "हेलो", "hi"), true);
  assert.equal(sameTurnText("नमस्ते", "नमस्कार", "hi"), false);
});

// --- B→D translation chain (stubbed D) ---------------------------

const SYSTEM = "You translate. Output ONLY the translation.";
const TEXT = "Good morning, how are you?";

function stubFetch(script) {
  const calls = [];
  let i = 0;
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const step = script[Math.min(i++, script.length - 1)];
    if (step.thrown) throw new Error("network down");
    return { status: step.status, json: async () => step.json };
  };
  return { fn, calls };
}

function groqJson(translated) {
  return { choices: [{ message: { content: translated } }] };
}
function openRouterJson(translated) {
  return { choices: [{ message: { content: translated } }] };
}

{
  // B serves — D is never called.
  const { fn, calls } = stubFetch([{ status: 200, json: groqJson("శుభోదయం") }]);
  const r = await translateV4({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "groq-b" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(calls[0].body.model, "openai/gpt-oss-120b");
  checks++;
}

{
  // B 429 — D serves on the OpenRouter endpoint with the same
  // model name the bench proved (gemini-3.5-flash via OpenRouter,
  // a different quota path from the direct API).
  const { fn, calls } = stubFetch([
    { status: 429, json: {} },
    { status: 200, json: openRouterJson("శుభోదయం") },
  ]);
  const r = await translateV4({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "openrouter-d" });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(calls[1].body.model, "google/gemini-3.5-flash");
  checks++;
}

{
  // B fails, D fails — unavailable, and NEITHER call touched
  // the direct Gemini endpoint (Arm A is dead — it must not
  // appear anywhere in the V4 path).
  const { fn, calls } = stubFetch([
    { status: 502, json: {} },
    { status: 502, json: {} },
  ]);
  const r = await translateV4({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502, detail: "groq-b:502; openrouter-d:502" }); // Dec 13 parity leg detail
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.ok(!c.url.includes("generativelanguage.googleapis.com"), `direct Gemini must never be called (got ${c.url})`);
    assert.ok(
      c.url.startsWith("https://api.groq.com/") || c.url.startsWith("https://openrouter.ai/"),
      `only Groq and OpenRouter hosts are fetched (got ${c.url})`,
    );
  }
  checks++;
}

{
  // B 200 with an empty answer — reasoning starved, a failure
  // (never a silent empty turn); D still gets its attempt.
  const { fn, calls } = stubFetch([
    { status: 200, json: groqJson("") },
    { status: 200, json: openRouterJson("శుభోదయం") },
  ]);
  const r = await translateV4({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "openrouter-d" });
  assert.equal(calls.length, 2);
  checks++;
}

{
  // Romanized Hinglish flows — the old chain's empty-output gap
  // must not come back: B answers the codeswitch turn.
  const { fn, calls } = stubFetch([{ status: 200, json: groqJson("శుభోదయం, మీరు ఎలా ఉన్నారు?") }]);
  const r = await translateV4({
    systemPrompt: SYSTEM, userText: "Good morning, aap kaise ho?",
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం, మీరు ఎలా ఉన్నారు?", via: "groq-b" });
  assert.equal(calls.length, 1);
  checks++;
}

{
  // Both legs 429 — rate_limited, naming the last throttled leg.
  const { fn, calls } = stubFetch([
    { status: 429, json: {} },
    { status: 429, json: {} },
  ]);
  const r = await translateV4({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key", fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "rate_limited", status: 429, rateLimitedLeg: "openrouter-d", detail: "groq-b:429; openrouter-d:429" });
  assert.equal(calls.length, 2);
  checks++;
}

{
  // Per-leg timeout (4 s production): a hung B is abandoned and
  // D serves, bounded — the turn never stalls on a slow leg.
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, signal: init?.signal });
    if (calls.length === 1) {
      await new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    return { status: 200, json: async () => openRouterJson("శుభోదయం") };
  };
  const start = Date.now();
  const r = await translateV4({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: "groq-test-key", openRouterKey: "or-test-key",
    legTimeoutMs: 50, fetchFn: fn,
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(r, { ok: true, translated: "శుభోదయం", via: "openrouter-d" });
  assert.ok(elapsed < 1000, `hung B must not stall the turn (took ${elapsed}ms)`);
  assert.equal(calls[0].signal.aborted, true, "the hung B fetch is aborted at the timeout");
  assert.equal(V4_LEG_TIMEOUT_MS, 4000, "production per-leg timeout is 4 s");
  checks++;
}

{
  // No keys at all — no leg runs, unavailable.
  const { fn, calls } = stubFetch([]);
  const r = await translateV4({
    systemPrompt: SYSTEM, userText: TEXT,
    groqKey: null, openRouterKey: null, fetchFn: fn,
  });
  assert.deepEqual(r, { ok: false, error: "unavailable", status: 502 });
  assert.equal(calls.length, 0);
  checks++;
}

// --- Dec 9 (V5 seamless fix): bleed guard + all-502 backoff ---

check("bleed band is 0.0005-0.0035 RMS, below quiet speech (Dec 13 holding)", () => {
  assert.equal(V4_BLEED_RMS_MIN, 0.0005);
  assert.equal(V4_BLEED_RMS_MAX, 0.0035);
  assert.ok(V4_BLEED_RMS_MAX < V4_SILENCE_RMS);
});

check("isBleedSegment: other-peer language at bleed RMS is bleed; own language or normal speech is not", () => {
  // Dec 9 phone test: English bleed on the Hindi peer's stream
  // at rms 0.009 — filtered.
  assert.equal(isBleedSegment({ detectedLang: "en", otherLang: "en", turnRms: 0.002 }), true);
  assert.equal(isBleedSegment({ detectedLang: "en", otherLang: "en", turnRms: 0.0035 }), true);
  assert.equal(isBleedSegment({ detectedLang: "en", otherLang: "en", turnRms: 0.001 }), true);
  // Genuine quiet speech at 0.005 is NOT bleed (Dec 13 holding).
  assert.equal(isBleedSegment({ detectedLang: "en", otherLang: "en", turnRms: 0.005 }), false);
  // Digital silence is no-speech, not bleed.
  assert.equal(isBleedSegment({ detectedLang: "en", otherLang: "en", turnRms: 0 }), false);
  // Genuine code-switch at normal speech level passes through.
  assert.equal(isBleedSegment({ detectedLang: "en", otherLang: "en", turnRms: 0.05 }), false);
  // Own language at bleed RMS is quiet speech, not bleed.
  assert.equal(isBleedSegment({ detectedLang: "hi", otherLang: "en", turnRms: 0.009 }), false);
  // Unknown detection never counts as bleed.
  assert.equal(isBleedSegment({ detectedLang: null, otherLang: "en", turnRms: 0.009 }), false);
});

check("allLegs502: only all-attempted-legs-502 arms the cooldown", () => {
  assert.equal(allLegs502([502, 502]), true);
  assert.equal(allLegs502([502, 502, 502]), true);
  assert.equal(allLegs502([502, 200]), false, "a leg that answered is not all-502");
  assert.equal(allLegs502([502, "timeout"]), false, "a timeout is not a 502");
  assert.equal(allLegs502([502, "network"]), false, "a network error is not a 502");
  assert.equal(allLegs502([]), false, "no legs attempted arms nothing");
  assert.equal(allLegs502([null]), false);
});

check("chunkedProbeAllowed: 60 s cooldown after all-502, then re-probe", () => {
  assert.equal(V4_ALL_LEGS_502_COOLDOWN_MS, 60_000);
  assert.equal(chunkedProbeAllowed(null, 1_000), true, "never armed — probe");
  const coolUntil = 1_000 + V4_ALL_LEGS_502_COOLDOWN_MS;
  assert.equal(chunkedProbeAllowed(coolUntil, 30_000), false, "inside the window — no re-probe");
  assert.equal(chunkedProbeAllowed(coolUntil, 61_000), true, "window expired — re-probe");
});

console.log(`v4-engine: all ${checks} stubbed checks green (per-language routing, silence gate incl. the 2 s silence hallucination case, te/gu OpenRouter-wins, digit normalisation, B→D chain with stubbed D, direct Gemini never called, hung legs time out at 4 s).`);
