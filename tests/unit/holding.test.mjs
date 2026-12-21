/**
 * Holding regression (Dec 13, 2026 phone test ~16:10 EST).
 *
 * Log evidence: speculative translations rendered fast
 * (281-524 ms), then host finals were guard-dropped
 * ("hallucination guard — quiet single-leg final dropped rms
 * 0.002/0.006", "silence gate te/gu not sent to OpenRouter",
 * ~90 dropped-quiet-speech rms 0.005/0.006 < 0.02 in 50 s,
 * mostly host) and the already-read row VANISHED. Guest finals
 * delivered. Backup legs: gemini-transcribe upstream 400 x10,
 * groq 502, budget exhausted, 20 s no translation final.
 *
 * Pins the exact sequence + fixes:
 *  1. Speculative shown -> quiet final guard-dropped -> row
 *     held as final + synced both sides (never erased).
 *  2. Quiet speech at rms ~0.005 accepted: gate recalibrated,
 *     turnSpeechRms undiluted, bleed band below quiet speech.
 *  3. Overlap: both sentences retained, correct attribution,
 *     order held, mic never held (re-pin).
 *  4. Deterministic 400 shape fixed (mp4 filename/WAV/415)
 *     and cooled per-leg — fail fast, no budget burn.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const outDir = join(process.cwd(), ".unit-tmp", "holding");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  [
    "tsc",
    "lib/transcript-turns.ts",
    "lib/v4-routing.ts",
    "lib/stt-capture.ts",
    "lib/echo-guard.ts",
    "--outDir", outDir,
    "--module", "nodenext",
    "--target", "es2022",
    "--moduleResolution", "nodenext",
    "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);
const T = await import(join(outDir, "transcript-turns.js"));
const R = await import(join(outDir, "v4-routing.js"));
const S = await import(join(outDir, "stt-capture.js"));
const E = await import(join(outDir, "echo-guard.js"));
const page = readFileSync("app/page.tsx", "utf8");
const v4 = readFileSync("lib/call-v4.ts", "utf8");
const groq = readFileSync("lib/call-groq.ts", "utf8");
const geminiRoute = readFileSync("app/api/gemini-transcribe/route.ts", "utf8");
const groqRoute = readFileSync("app/api/groq-transcribe/route.ts", "utf8");

let checks = 0;
function check(name, fn) {
  fn();
  checks++;
  console.log(`ok ${checks} - ${name}`);
}
let idc = 0;
const apply = (turns, peerId, fromLang, patch) =>
  T.applyTranscriptTurnPatch(turns, peerId, fromLang, patch, () => `row-${++idc}`);

// 1. Exact log sequence: speculative shown, final guard-dropped.
check("speculative shown -> quiet guard-drop -> held for rescue, never promoted/erased (Dec 16)", () => {
  let turns = [];
  // Host Telugu interim + speculative English (rendered ~300 ms).
  turns = apply(turns, "host", "te", {
    heard: "మనం రేపు ఆఫీసుకి వెళ్దాం", heardFinal: false, turnId: "v4-e-1",
  }).turns;
  turns = apply(turns, "host", "te", {
    translated: "We will go to the office tomorrow", translatedFinal: false, turnId: "v4-e-1",
  }).turns;
  assert.equal(T.turnFeedState(turns[0]), "complete");
  // Final dropped by hallucination guard at rms 0.005 (real
  // energy, unconfirmed). Dec 16: shown speculative must NOT
  // promote to a held final (that bypass delivered invented
  // rows) and must NOT be erased — hold-failed rescue
  // re-translates the heard final through the guarded route.
  const action = T.holdActionForDroppedTurn(turns[0], "dropped-quiet-speech");
  assert.equal(action, "hold-failed", "quiet unconfirmed holds for rescue, never promotes/erases");
  // Rescue final lands: both sides final, synced to peer.
  turns = apply(turns, "host", "te", {
    heard: turns[0].heard, heardFinal: true,
    translated: turns[0].translated, translatedFinal: true, turnId: "v4-e-1",
  }).turns;
  assert.equal(turns.length, 1);
  assert.equal(turns[0].final, true);
  assert.deepEqual(T.twoLineFeedLines(turns[0], "Telugu"),
    ["మనం రేపు ఆఫీసుకి వెళ్దాం", "We will go to the office tomorrow"]);
  // Sync patch carries both sides to the speaker phone.
  const sync = T.enrichSyncPatch(turns, "host", "v4-e-1", { translatedFinal: true });
  assert.equal(sync.heard, "మనం రేపు ఆఫీసుకి వెళ్దాం");
  assert.equal(sync.translated, "We will go to the office tomorrow");
  // Store net: even a guardDropped mark cannot hide shown text.
  let t2 = apply([], "host", "te", { heard: "నమస్కారం", turnId: "v4-e-2" }).turns;
  t2 = apply(t2, "host", "te", { translated: "Hello", turnId: "v4-e-2" }).turns;
  t2 = apply(t2, "host", "te", { guardDropped: true, turnId: "v4-e-2" }).turns;
  assert.equal(T.turnFeedState(t2[0]), "complete");
  // Heard-only quiet row holds for rescue; text-less guard-drops.
  assert.equal(T.holdActionForDroppedTurn(
    { heard: "quiet words", translated: "", final: false }, "dropped-quiet-speech"), "hold-failed");
  assert.equal(T.holdActionForDroppedTurn(
    { heard: "", translated: "", final: false }, "dropped-quiet-speech"), "guard-drop");
  assert.equal(T.holdActionForDroppedTurn(
    { heard: "x", translated: "y", final: false }, "dropped-duplicate"), "promote-final");
  // Page wiring: promote branch syncs both sides.
  assert.match(page, /action === "promote-final"/);
});

// 2. Quiet rms ~0.005 accepted.
check("quiet speech rms 0.005 passes gate; silence still gated", () => {
  assert.equal(R.V4_SILENCE_RMS, 0.004);
  assert.equal(R.shouldSendToOpenRouter(0.005), true);
  assert.equal(R.shouldSendToOpenRouter(0.006), true);
  assert.equal(R.shouldSendToOpenRouter(0.002), false);
  assert.equal(R.shouldSendToOpenRouter(0), false);
  // Silence-dilution removed: 2 s quiet speech in a 6 s window.
  const samples = [...Array(20).fill(0.008), ...Array(40).fill(0)];
  assert.ok(R.audioRms(samples) < 0.005, "plain mean dilutes (old bug)");
  assert.ok(R.turnSpeechRms(samples) >= 0.007, "speech energy undiluted");
  assert.equal(R.turnSpeechRms([]), 0);
  assert.ok(R.turnSpeechRms([0.05, ...Array(29).fill(0)]) < 0.02, "single click reads low");
  // Bleed band below quiet speech; genuine quiet overlap passes.
  assert.ok(R.V4_BLEED_RMS_MAX < 0.005);
  assert.equal(R.isBleedSegment({ detectedLang: "en", otherLang: "en", turnRms: 0.005 }), false);
  assert.equal(R.isBleedSegment({ detectedLang: "en", otherLang: "en", turnRms: 0.002 }), true);
  // AGC on every EC rung; enforcement covers AGC.
  assert.equal(S.MIC_CONSTRAINT_LADDER[1].autoGainControl, true);
  assert.match(readFileSync("lib/stt-capture.ts", "utf8"), /autoGainControl: true \}\)/);
  // Float analyser (byte quantisation buried quiet speech).
  assert.match(v4, /getFloatTimeDomainData/);
  assert.match(groq, /getFloatTimeDomainData/);
  // Gain normalisation for chunked legs.
  assert.ok(S.quietSpeechGain(0.03, 0.005) > 10);
  assert.equal(S.quietSpeechGain(0.001, 0.0005), 1, "near-silence not amplified");
  assert.equal(S.quietSpeechGain(0.9, 0.2), 1);
  // Local-speech bar recalibrated, playback bar still higher.
  assert.equal(E.localSpeechRmsThreshold(false), 0.006);
  assert.equal(E.localSpeechRmsThreshold(true), 0.02);
});

// 3. Overlap both retained.
check("overlap: both complete, attribution + order held (Dec 20 audible-TTS mic hold)", () => {
  let turns = [];
  turns = apply(turns, "host", "te", { heard: "నేను చెప్తున్నాను", turnId: "v4-e-10" }).turns;
  turns = apply(turns, "guest", "en", { heard: "I am speaking over you now", turnId: "v4-e-11" }).turns;
  turns = apply(turns, "host", "te", { translated: "I am telling you", turnId: "v4-e-10" }).turns;
  turns = apply(turns, "guest", "en", { translated: "నేను మీ మీద మాట్లాడుతున్నాను", turnId: "v4-e-11" }).turns;
  // Host final guard-dropped mid-overlap; guest final lands.
  assert.equal(T.holdActionForDroppedTurn(turns[0], "dropped-quiet-speech"), "hold-failed");
  turns = apply(turns, "host", "te", {
    heard: turns[0].heard, heardFinal: true, translated: turns[0].translated,
    translatedFinal: true, turnId: "v4-e-10",
  }).turns;
  turns = apply(turns, "guest", "en", {
    heard: turns[1].heard, heardFinal: true, translated: turns[1].translated,
    translatedFinal: true, turnId: "v4-e-11",
  }).turns;
  assert.equal(turns.length, 2);
  assert.equal(turns[0].peerId, "host");
  assert.equal(turns[1].peerId, "guest");
  assert.ok(turns.every((t) => t.final && T.turnFeedState(t) === "complete"));
  // Engine Dec 16: speculative-shown does NOT bypass the quiet
  // hallucination guard (rms~0 retracts; real-energy holds).
  assert.match(v4, /retract-invented/);
  assert.doesNotMatch(v4, /speculativeShown && turnRms > 0/);
  // Mic held only during audible TTS (Dec 20, QUALITY-BAR #69).
  const policy = readFileSync("lib/v5-mode-policy.ts", "utf8");
  assert.match(policy, /micTrackEnabled/);
  assert.doesNotMatch(page, /voiceOverSources.*enabled = false/);
});

// 4. Deterministic 400: shape fixed + cooled, fail fast.
check("deterministic 400 shape fixed and leg cooled", () => {
  assert.equal(S.audioFilenameForMime("audio/mp4"), "turn.m4a");
  assert.equal(S.audioFilenameForMime("audio/webm;codecs=opus"), "turn.webm");
  assert.equal(S.audioFilenameForMime("audio/wav"), "turn.wav");
  assert.equal(S.normalizeAudioMime("audio/x-wav"), "audio/wav");
  // Gemini leg sends WAV; route refuses mp4 shape with 415.
  assert.match(groq, /turnPcm\.wavFrom/); // Dec 13 parity PCM WAV
  assert.match(geminiRoute, /unsupported_audio_format/);
  assert.match(geminiRoute, /status: 415/);
  // Deterministic refusal cools the leg (both engines).
  assert.match(groq, /deterministic \$\{upstreamStatus/);
  assert.match(v4, /coolLeg\(`v4:\$\{name\}`/); // Dec 13 parity persistent cooldown
  assert.match(v4, /leg cooled 10 min \(persistent\), failing fast/);
  // Groq 502 fails fast (no backoff sleep); upstream bounded.
  assert.match(groq, /if \(groqStatus !== 502\) await sleep/);
  assert.match(groqRoute, /AbortSignal\.timeout\(4000\)/);
  assert.match(groqRoute, /turn\.m4a/);
});

console.log(`holding: ${checks} checks passed`);
