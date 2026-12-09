/**
 * JusTalk V5 seamless fix (Dec 9, 2026) — voice-policy
 * application + engine turn-id pairing, end to end through the
 * real V4 pipeline (injectTestTurn seam).
 *
 * - Groq: setSpeakTranslation / setUninterruptiblePlayback flip
 *   the live session (a Groq session built in Text-only mode
 *   must speak after a switch to Hear translation — the D1
 *   applicator calls these; construction-only left it mute).
 * - V4: the same setters at construction + the full policy, and
 *   the engine turn id (+ LID language) carried through
 *   onHeardText/onTranslatedText, so the page attaches BY ID.
 * - Same-language: a turn heard already in the target language
 *   never runs the translate leg (heard-only, counted
 *   delivered-original-only).
 *
 * Runs in plain node (no browser, no provider calls): compiles
 * lib/call-groq.ts + lib/call-v4.ts with tsc and drives the
 * real processTurn via injectTestTurn with a stubbed translate
 * fetch. Run: node tests/unit/v5-seamless.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

const outDir = join(process.cwd(), ".unit-tmp", "v5-seamless");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  [
    "tsc",
    "lib/call-groq.ts",
    "lib/call-v4.ts",
    "--outDir", outDir,
    "--module", "nodenext",
    "--target", "es2022",
    "--moduleResolution", "nodenext",
    "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);
const { CallGroqSession } = await import(join(outDir, "call-groq.js"));
const { CallV4Session } = await import(join(outDir, "call-v4.js"));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fakeStream = { getAudioTracks: () => [{ kind: "audio" }] };
const fakeAudioCtx = {};
const sinePcm = (amp = 0.1, n = 16000) => {
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = amp * Math.sin((2 * Math.PI * 440 * i) / 16000);
  return pcm;
};

// 1. Groq voice policy: setters flip the live session in place.
{
  const session = new CallGroqSession({
    inputStream: fakeStream,
    audioCtx: fakeAudioCtx,
    sourceLang: "hi",
    targetLang: "en",
    speakTranslation: false,
    callbacks: {},
    fetchFn: async () => { throw new Error("no provider calls in this check"); },
  });
  assert.equal(session.debug().speakTranslation, false, "built mute in Text only");
  assert.equal(session.debug().uninterruptiblePlayback, false);
  session.setSpeakTranslation(true);
  assert.equal(session.debug().speakTranslation, true, "mode switch to Hear translation speaks");
  session.setUninterruptiblePlayback(true);
  assert.equal(session.debug().uninterruptiblePlayback, true, "translated mode skips the hold gate");
  session.setSpeakTranslation(false);
  assert.equal(session.debug().speakTranslation, false, "switch back to Text only goes quiet");
  assert.equal(typeof session.setSpeakTranslation, "function");
  assert.equal(typeof session.setUninterruptiblePlayback, "function");
}

// 2. V4 voice policy: setters + initial 502 state.
{
  const session = new CallV4Session({
    inputStream: fakeStream,
    audioCtx: fakeAudioCtx,
    sourceLang: "hi",
    targetLang: "en",
    speakTranslation: false,
    callbacks: {},
    fetchFn: async () => { throw new Error("no provider calls in this check"); },
  });
  assert.equal(session.debug().speakTranslation, false);
  assert.equal(session.debug().uninterruptiblePlayback, false);
  session.setSpeakTranslation(true);
  session.setUninterruptiblePlayback(true);
  assert.equal(session.debug().speakTranslation, true, "full voice policy applies at construction");
  assert.equal(session.debug().uninterruptiblePlayback, true);
  assert.equal(session.debug().chunked502CoolingDown, false, "no cooldown before any 502");
  assert.equal(session.wasLastFailureAll502(), false);
}

// 3. V4 real pipeline: Hindi turn carries its engine turn id +
// LID language through both callbacks, and the translate leg runs.
{
  const heard = [];
  const translated = [];
  const outcomes = [];
  let translateCalls = 0;
  const session = new CallV4Session({
    inputStream: fakeStream,
    audioCtx: fakeAudioCtx,
    sourceLang: "hi",
    targetLang: "en",
    speakTranslation: false,
    callbacks: {
      onHeardText: (text, isFinal, meta) => heard.push({ text, isFinal, meta }),
      onTranslatedText: (text, isFinal, meta) => translated.push({ text, isFinal, meta }),
      onTurnOutcome: (turnId, outcome) => outcomes.push({ turnId, outcome }),
    },
    fetchFn: async (url) => {
      if (String(url) === "/api/v4/translate") {
        translateCalls++;
        return { ok: true, json: async () => ({ translated: "Hello, how are you?", via: "groq-b" }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  session.injectTestTurn(sinePcm(), "नमस्ते, कैसे हो");
  for (let i = 0; i < 100 && translated.length === 0; i++) await sleep(20);
  assert.equal(heard.length, 1, "one heard-final delivered");
  assert.equal(heard[0].isFinal, true);
  assert.equal(heard[0].meta.turnId, "v4-1", "heard carries the engine turn id");
  assert.equal(heard[0].meta.detectedLang, "hi", "LID tags the Hindi turn as Hindi");
  assert.equal(translated.length, 1, "one translated-final delivered");
  assert.equal(translated[0].text, "Hello, how are you?");
  assert.equal(translated[0].meta.turnId, "v4-1", "translation carries the SAME turn id — the page attaches by id, never FIFO");
  assert.equal(translated[0].meta.turnId, heard[0].meta.turnId);
  assert.equal(translateCalls, 1, "the translate leg ran once");
  assert.deepEqual(outcomes, [{ turnId: "v4-1", outcome: "delivered" }]);
  assert.equal(session.debug().processedTurns, 1);
}

// 4. V4 same-language: "Thank you." heard on the Hindi peer's
// stream (detected English = target) never runs translate —
// heard-only, counted delivered-original-only.
{
  const heard = [];
  const translated = [];
  const outcomes = [];
  let translateCalls = 0;
  const session = new CallV4Session({
    inputStream: fakeStream,
    audioCtx: fakeAudioCtx,
    sourceLang: "hi",
    targetLang: "en",
    speakTranslation: false,
    callbacks: {
      onHeardText: (text, isFinal, meta) => heard.push({ text, isFinal, meta }),
      onTranslatedText: (text, isFinal, meta) => translated.push({ text, isFinal, meta }),
      onTurnOutcome: (turnId, outcome) => outcomes.push({ turnId, outcome }),
    },
    fetchFn: async () => {
      translateCalls++;
      return { ok: true, json: async () => ({ translated: "SHOULD NOT RUN" }) };
    },
  });
  session.injectTestTurn(sinePcm(), "Thank you.");
  for (let i = 0; i < 100 && translated.length === 0; i++) await sleep(20);
  assert.equal(translateCalls, 0, "no translate leg for a same-language turn");
  assert.equal(heard.length, 1);
  assert.equal(heard[0].meta.sameLanguage, true);
  assert.equal(heard[0].meta.detectedLang, "en", "LID tags the English turn as English");
  assert.equal(translated.length, 1, "the heard-only close still emits a (blank) translated-final so the page closes the turn");
  assert.equal(translated[0].text, "");
  assert.equal(translated[0].meta.sameLanguage, true);
  assert.deepEqual(outcomes, [{ turnId: "v4-1", outcome: "delivered-original-only" }]);
}

// 5. V4 hallucination guard, digital-silence exemption (V4-3 /
// V5-S2 shape): a Live final on a turn with NO audio energy
// at all (rms 0) is a stale final from real earlier speech —
// it STANDS, no chunked confirmation is attempted (V4-3 also
// requires OpenRouter never to be called for it).
{
  const heard = [];
  const translated = [];
  const outcomes = [];
  let sttCalls = 0;
  let translateCalls = 0;
  const session = new CallV4Session({
    inputStream: fakeStream,
    audioCtx: fakeAudioCtx,
    sourceLang: "te",
    targetLang: "en",
    speakTranslation: false,
    callbacks: {
      onHeardText: (text, isFinal, meta) => heard.push({ text, isFinal, meta }),
      onTranslatedText: (text, isFinal, meta) => translated.push({ text, isFinal, meta }),
      onTurnOutcome: (turnId, outcome) => outcomes.push({ turnId, outcome }),
    },
    fetchFn: async (url) => {
      if (String(url) === "/api/v4/translate") {
        translateCalls++;
        return { ok: true, json: async () => ({ translated: "Hello, how are you?", via: "groq-b" }) };
      }
      sttCalls++;
      throw new Error(`no STT call expected for a digital-silence turn, got ${url}`);
    },
  });
  session.injectTestTurn(new Float32Array(16000), "నమస్తే");
  for (let i = 0; i < 100 && translated.length === 0; i++) await sleep(20);
  assert.equal(sttCalls, 0, "no chunked confirmation on digital silence — the Live final stands");
  assert.equal(translateCalls, 1, "the standing final still translates");
  assert.equal(heard.length, 1);
  // "నమస్తే" is Telugu-script: LID tags it te (the word as
  // spoken), never the session's declared source — and te ≠
  // target en, so the translate leg runs.
  assert.equal(heard[0].meta.detectedLang, "te");
  assert.equal(translated[0].text, "Hello, how are you?");
  assert.deepEqual(outcomes, [{ turnId: "v4-1", outcome: "delivered" }]);
}

// 6. V4 hallucination guard, near-silence WITH energy: a Live
// final on a turn at rms ~0.009 (below the 0.02 floor, energy
// present) is dropped unless a second leg confirms it — here
// no leg confirms, so the turn is dropped-quiet-speech and
// never reaches the translate leg.
{
  const heard = [];
  const translated = [];
  const outcomes = [];
  let translateCalls = 0;
  const session = new CallV4Session({
    inputStream: fakeStream,
    audioCtx: fakeAudioCtx,
    sourceLang: "te",
    targetLang: "en",
    speakTranslation: false,
    callbacks: {
      onHeardText: (text, isFinal, meta) => heard.push({ text, isFinal, meta }),
      onTranslatedText: (text, isFinal, meta) => translated.push({ text, isFinal, meta }),
      onTurnOutcome: (turnId, outcome) => outcomes.push({ turnId, outcome }),
    },
    fetchFn: async (url) => {
      if (String(url) === "/api/v4/translate") {
        translateCalls++;
        return { ok: true, json: async () => ({ translated: "SHOULD NOT RUN" }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  session.injectTestTurn(sinePcm(0.013), "నమస్తే");
  for (let i = 0; i < 100 && outcomes.length === 0; i++) await sleep(20);
  assert.equal(heard.length, 0, "unconfirmed quiet final is never surfaced");
  assert.equal(translated.length, 0);
  assert.equal(translateCalls, 0, "a dropped hallucination never reaches translate");
  assert.deepEqual(outcomes, [{ turnId: "v4-1", outcome: "dropped-quiet-speech" }]);
}

console.log("v5-seamless: 6 scenarios pass (Groq/V4 voice-policy setters, V4 turn-id pairing end to end, same-language heard-only, hallucination-guard digital-silence exemption, hallucination-guard near-silence drop)");

rmSync(outDir, { recursive: true, force: true });
