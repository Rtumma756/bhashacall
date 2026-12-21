/**
 * JusTalk V5 phone-test-3 fix round (Dec 10, 2026) — Item 1
 * (host-Hindi lag: translate + voice-over decoupled from the
 * serial pump; head-turn rescue) and Item 2 (voice-over
 * end-release + the "call" recipient policy).
 *
 * - A: two turns, first translate slow — the second turn's heard
 *   text delivers BEFORE the first translation lands (the old
 *   serial pump held it behind the 1.5 s translate await).
 * - B: a head turn stuck in chunked STT is rescued after the 6 s
 *   threshold and delivered exactly once (the pump's later
 *   null-heard return is a no-op, not a second outcome). The
 *   rescue is driven directly here — the same method the 1 s
 *   engine stall watchdog calls (start() owns that interval and
 *   cannot run in node: startCapture needs a real MediaRecorder).
 * - C: ending a session mid-utterance releases the voice-over
 *   chain at once (onVoiceOverPlaying(false) within ~1 s, not
 *   at the synth safety timeout ~55 s) — the iOS leak that kept
 *   the mic muted after switching back to Original voice.
 * - D: the "call" recipient policy is original voice only
 *   (speakTranslation false, raw audible, mic not held) — the
 *   policy the D1 applicator must now apply for EVERY mode,
 *   including the return to Original voice.
 *
 * Runs in plain node (no browser, no provider calls): compiles
 * lib/call-v4.ts + lib/v5-mode-policy.ts with tsc and drives the
 * real processTurn via injectTestTurn with stubbed legs.
 * Run: node tests/unit/v5-phonetest3.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

const outDir = join(process.cwd(), ".unit-tmp", "v5-phonetest3");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  [
    "tsc",
    "lib/call-v4.ts",
    "lib/v5-mode-policy.ts",
    "--outDir", outDir,
    "--module", "nodenext",
    "--target", "es2022",
    "--moduleResolution", "nodenext",
    "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);
const { CallV4Session } = await import(join(outDir, "call-v4.js"));
const { deriveRecipientPolicy } = await import(join(outDir, "v5-mode-policy.js"));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fakeStream = { getAudioTracks: () => [{ kind: "audio" }] };
const fakeAudioCtx = {};
const sinePcm = (amp = 0.1, n = 16000) => {
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = amp * Math.sin((2 * Math.PI * 440 * i) / 16000);
  return pcm;
};

// A. Translate decoupling — turn 2's heard text is not held
// behind turn 1's slow translate.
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
      onHeardText: (text, isFinal, meta) => heard.push({ text, isFinal, meta, at: Date.now() }),
      onTranslatedText: (text, isFinal, meta) => translated.push({ text, isFinal, meta, at: Date.now() }),
      onTurnOutcome: (turnId, outcome) => outcomes.push({ turnId, outcome }),
    },
    fetchFn: async (url) => {
      if (String(url) === "/api/v4/translate") {
        translateCalls++;
        const callNo = translateCalls;
        // First translate is slow (1.5 s); the second is instant.
        if (callNo === 1) await sleep(1500);
        return {
          ok: true,
          json: async () => ({
            translated: callNo === 1 ? "Hello, how are you?" : "I am fine, thank you.",
            via: "groq-b",
          }),
        };
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  const t0 = Date.now();
  session.injectTestTurn(sinePcm(), "नमस्ते, कैसे हो");
  await sleep(50);
  session.injectTestTurn(sinePcm(), "मैं ठीक हूँ, धन्यवाद");
  for (let i = 0; i < 250 && translated.length < 2; i++) await sleep(20);
  assert.equal(heard.length, 2, "both heard-finals delivered");
  assert.match(heard[0].meta.turnId, /^v4-[a-z0-9]+-1$/);
  assert.match(heard[1].meta.turnId, /^v4-[a-z0-9]+-2$/);
  assert.equal(translated.length, 2, "both translations delivered");
  assert.deepEqual(
    translated.map((t) => t.meta.turnId).sort(),
    [heard[0].meta.turnId, heard[1].meta.turnId].sort(),
    "each translation carries its own turn id",
  );
  const heard2At = heard[1].at - t0;
  // Turn 1's translation is the slow one (1.5 s) — turn 2's heard
  // must land before IT, not merely before turn 2's own instant
  // translation (which may land in the same millisecond).
  const turn1TranslatedAt = translated.find((t) => t.meta.turnId === heard[0].meta.turnId).at - t0;
  assert.ok(
    heard2At < turn1TranslatedAt,
    `turn 2 heard at ${heard2At} ms must land before turn 1's translation at ${turn1TranslatedAt} ms (serial pump held it behind translate)`,
  );
  assert.ok(heard2At < 1000, `turn 2 heard is prompt (${heard2At} ms), not queued behind a 1.5 s translate`);
  assert.deepEqual(
    outcomes.sort((a, b) => a.turnId.localeCompare(b.turnId)),
    [
      { turnId: outcomes[0].turnId, outcome: "delivered" },
      { turnId: outcomes[1].turnId, outcome: "delivered" },
    ],
  );
  session.end("test done");
}

// B. Head-turn rescue — the dequeued head turn stuck in chunked
// STT is rescued after the 3.5 s threshold (Dec 12 STT fix:
// rescue must fire before the 6 s leg timeout) and delivered once.
{
  const heard = [];
  const translated = [];
  const outcomes = [];
  let sttCalls = 0;
  const session = new CallV4Session({
    inputStream: fakeStream,
    audioCtx: fakeAudioCtx,
    sourceLang: "hi",
    targetLang: "en",
    speakTranslation: false,
    callbacks: {
      onHeardText: (text, isFinal, meta) => heard.push({ text, isFinal, meta, at: Date.now() }),
      onTranslatedText: (text, isFinal, meta) => translated.push({ text, isFinal, meta, at: Date.now() }),
      onTurnOutcome: (turnId, outcome) => outcomes.push({ turnId, outcome }),
    },
    fetchFn: async (url) => {
      if (String(url) === "/api/v4/stt-openrouter") {
        sttCalls++;
        // The pump's first STT leg hangs (the stall); the rescue's
        // re-attempt answers at once.
        if (sttCalls === 1) return new Promise(() => {});
        return { ok: true, json: async () => ({ text: "नमस्ते, कैसे हो" }) };
      }
      if (String(url) === "/api/groq-transcribe") {
        return { ok: false, status: 500, json: async () => ({}) };
      }
      if (String(url) === "/api/v4/translate") {
        return { ok: true, json: async () => ({ translated: "Hello, how are you?", via: "groq-b" }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  const t0 = Date.now();
  // No live final: the pump must run chunked STT — and stalls on it.
  session.injectTestTurn(sinePcm());
  await sleep(200);
  assert.equal(heard.length, 0, "nothing heard yet — the head turn is stuck in STT");
  // Rescue before the threshold must be a no-op (the 6 s guard).
  session.rescueStalledQueuedTurns();
  await sleep(200);
  assert.equal(heard.length, 0, "rescue before 3.5 s does nothing");
  // Past the threshold the same call rescues the head turn.
  await sleep(3300);
  session.rescueStalledQueuedTurns();
  for (let i = 0; i < 200 && translated.length === 0; i++) await sleep(20);
  assert.equal(heard.length, 1, "the rescued head turn delivered its heard text");
  assert.match(heard[0].meta.turnId, /^v4-[a-z0-9]+-1$/);
  const heardAt = heard[0].at - t0;
  assert.ok(heardAt > 3500, `rescue honours the 3.5 s threshold (heard at ${heardAt} ms)`);
  assert.ok(heardAt < 5800, `rescue beats the pump's 6 s leg timeout (heard at ${heardAt} ms)`);
  assert.equal(translated.length, 1, "the rescued turn translated");
  // Let the pump's hung leg time out (6 s) and finish: its null
  // heard must NOT terminate the already-delivered turn.
  for (let i = 0; i < 200 && outcomes.length === 0; i++) await sleep(20);
  await sleep(2500);
  assert.deepEqual(outcomes, [{ turnId: outcomes[0].turnId, outcome: "delivered" }], "exactly one outcome — no double delivery");
  assert.equal(heard.length, 1, "no duplicate heard from the pump");
  session.end("test done");
}

// C. Voice-over end-release — end() mid-utterance fires the end
// signal at once instead of waiting out the synth safety timeout.
{
  // A speechSynthesis whose utterance NEVER ends (the iOS
  // cancel()-without-onend shape): speak() is a no-op, onend
  // never fires, so only the ~55 s safety timeout would release
  // the voice-over — unless end() races it, as the fix does.
  const prevWindow = globalThis.window;
  const prevUtterance = globalThis.SpeechSynthesisUtterance;
  globalThis.window = {
    speechSynthesis: {
      cancel() {},
      speak() {},
      getVoices: () => [],
    },
  };
  globalThis.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text;
      this.lang = "";
      this.rate = 1;
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
    }
  };
  try {
    const voiceOver = [];
    const translated = [];
    const heard = [];
    const diags = [];
    // Astra gateway: a literal x30 repeat is a repetition loop
    // and now rejects — long fixture must be varied text.
    const longTranslation = Array.from({ length: 30 }, (_, i) =>
      `Sentence number ${i + 1} explains the plan for tomorrow morning in detail.`).join(" "); // ~1900 chars
    const session = new CallV4Session({
      inputStream: fakeStream,
      audioCtx: fakeAudioCtx,
      sourceLang: "hi",
      targetLang: "en",
      speakTranslation: true,
      callbacks: {
        onVoiceOverPlaying: (playing) => voiceOver.push({ playing, at: Date.now() }),
        onTranslatedText: (text, isFinal, meta) => translated.push({ text, isFinal, meta }),
        onHeardText: (text, isFinal, meta) => heard.push({ text, isFinal, meta }),
        onDiagEvent: (kind, msg) => diags.push(`${kind}: ${String(msg).slice(0, 100)}`),
        onTurnOutcome: (turnId, outcome) => diags.push(`outcome ${turnId}=${outcome}`),
      },
      fetchFn: async (url) => {
        if (String(url) === "/api/v4/translate") {
          return { ok: true, json: async () => ({ translated: longTranslation, via: "groq-b" }) };
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    });
    session.setUninterruptiblePlayback(true); // skip the hold-for-quiet gate: node has no mic analyser, so isSilentNow() never clears and the utterance would wait out the 5 s hold cap — the gate is not what this scenario tests.
    session.injectTestTurn(sinePcm(), "नमस्ते, कैसे हो");
    for (let i = 0; i < 500 && !voiceOver.some((v) => v.playing); i++) await sleep(20);
    assert.ok(
      voiceOver.some((v) => v.playing),
      `the voice-over started (mic muted) — heard=${heard.length}, translated=${translated.length}, state=${session.debug().state}, diags=${JSON.stringify(diags)}`,
    );
    const t0 = Date.now();
    session.end("test done");
    for (let i = 0; i < 100 && !voiceOver.some((v) => !v.playing); i++) await sleep(20);
    assert.ok(voiceOver.some((v) => !v.playing), "end() released the voice-over signal");
    const releasedAt = voiceOver.find((v) => !v.playing).at - t0;
    assert.ok(
      releasedAt < 2000,
      `voice-over released ${releasedAt} ms after end() — not at the ~55 s synth safety timeout`,
    );
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevUtterance === undefined) delete globalThis.SpeechSynthesisUtterance;
    else globalThis.SpeechSynthesisUtterance = prevUtterance;
  }
}

// D. Recipient policy for "call" (and the other modes, as the
// table the D1 applicator reads for every mode switch).
{
  assert.deepEqual(deriveRecipientPolicy("call", "open"), {
    audioPolicy: "original",
    speakTranslation: false,
    rawAudible: true,
    remoteInputAllowed: true,
    uninterruptiblePlayback: false,
    micHeld: false,
  });
  assert.deepEqual(deriveRecipientPolicy("text", "open").speakTranslation, false);
  assert.deepEqual(deriveRecipientPolicy("text", "open").rawAudible, true);
  assert.deepEqual(deriveRecipientPolicy("translated", "open").speakTranslation, true);
  assert.deepEqual(deriveRecipientPolicy("translated", "open").rawAudible, false);
  assert.deepEqual(deriveRecipientPolicy("moderated", "theirs").micHeld, true);
  // Floor "theirs": THEIR input reaches the engine (they hold
  // the floor) — it is MY mic that is held, not theirs.
  assert.deepEqual(deriveRecipientPolicy("moderated", "theirs").remoteInputAllowed, true);
  assert.deepEqual(deriveRecipientPolicy("moderated", "mine").remoteInputAllowed, false);
  assert.deepEqual(deriveRecipientPolicy("moderated", "open").micHeld, false);
}

console.log(
  "v5-phonetest3: 4 scenarios pass (translate decoupling, head-turn rescue, voice-over end-release, call recipient policy)",
);

rmSync(outDir, { recursive: true, force: true });

// Scenario C's fake synthesis never fires onend, so its ~55 s
// safety timer is still pending — it would keep node alive for
// almost a minute after the assertions pass. Everything under
// test is done (all sessions ended), so exit explicitly.
process.exit(0);
