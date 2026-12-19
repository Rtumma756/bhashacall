/**
 * V5 hold round (Dec 11 phone test 5:32pm): translations must HOLD
 * on screen, every spoken turn must land ordered, one truthful
 * banner, full-volume TTS both sides, voice-queue watchdog, and a
 * simulated 10-minute soak. Pure helpers + transcript store only —
 * no provider calls, no spend.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "v5-hold");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  ["tsc", "lib/transcript-turns.ts", "lib/v5-latency.ts", "lib/v5-outcome-ledger.ts",
   "--outDir", outDir, "--module", "nodenext", "--target", "es2022",
   "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" },
);
const T = await import(join(outDir, "transcript-turns.js"));
const L = await import(join(outDir, "v5-latency.js"));
const O = await import(join(outDir, "v5-outcome-ledger.js"));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };
let n = 0;
const makeId = () => `x${++n}`;
const peer = "guest1";
const apply = (turns, patch, p = peer) =>
  T.applyTranscriptTurnPatch(turns, p, "en", patch, makeId).turns;

// 1. Speculative partial refines in place and never vanishes:
//    blank/shorter interim overwrites are held, final replaces.
check("hold: interim blank/shrink never blanks a shown translation", () => {
  let turns = apply([], { heard: "You just keep saying", heardFinal: false, turnId: "v4-1" });
  turns = apply(turns, { translated: "आप बस कहते ही रहते हैं", translatedFinal: false, turnId: "v4-1" });
  turns = apply(turns, { translated: "", translatedFinal: false, turnId: "v4-1" }); // stream reset blank
  assert.equal(turns[0].translated, "आप बस कहते ही रहते हैं");
  turns = apply(turns, { translated: "आप बस", translatedFinal: false, turnId: "v4-1" }); // stale speculative
  assert.equal(turns[0].translated, "आप बस कहते ही रहते हैं");
  turns = apply(turns, { heard: "You just", heardFinal: false, turnId: "v4-1" }); // partial revision shrink
  assert.equal(turns[0].heard, "You just keep saying");
  turns = apply(turns, { heard: "You just keep saying you actually don't.", heardFinal: true, turnId: "v4-1" });
  turns = apply(turns, { translated: "आप बस कहते ही रहते हैं कि आप वास्तव में नहीं करते।", translatedFinal: true, turnId: "v4-1" });
  assert.equal(turns[0].final, true);
  // Final is immutable: late interim/final/remove cannot change it.
  const before = JSON.stringify(turns);
  turns = apply(turns, { translated: "कुछ और", translatedFinal: false, turnId: "v4-1" });
  turns = apply(turns, { remove: true, turnId: "v4-1" });
  assert.equal(JSON.stringify(turns), before);
});

// 2. Remove patch never deletes a row the user already read:
//    shown speculative promotes to final; heard-only becomes
//    failed+retry; only empty/no-speech rows are removed.
check("hold: remove promotes shown translation, fails heard-only, drops empty", () => {
  let turns = apply([], { heard: "Hello there friend", heardFinal: false, turnId: "v4-1" });
  turns = apply(turns, { translated: "नमस्ते दोस्त", translatedFinal: false, turnId: "v4-1" });
  turns = apply(turns, { remove: true, turnId: "v4-1" });
  assert.equal(turns.length, 1, "shown turn must not vanish");
  assert.equal(turns[0].final, true);
  assert.equal(turns[0].translated, "नमस्ते दोस्त");

  turns = apply([], { heard: "A quiet real sentence", heardFinal: false, turnId: "v4-2" });
  turns = apply(turns, { remove: true, turnId: "v4-2" });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].failed, true);
  assert.equal(turns[0].heardFinal, true, "rescuable/retryable, never silent loss");
  assert.equal(T.turnFeedState(turns[0]), "failed");

  turns = apply([], { heard: "um", heardFinal: false, turnId: "v4-3" });
  // filler-only row with no translation: holdAction says remove is
  // allowed only for true no-speech outcomes (page decision).
  assert.equal(T.holdActionForDroppedTurn(turns[0], "dropped-no-speech-detected"), "remove");
  assert.equal(T.holdActionForDroppedTurn(turns[0], "dropped-bleed"), "retract"); // D4: bleed retracts at any energy
  // Dec 13 holding: heard-only quiet/duplicate holds for rescue.
  assert.equal(T.holdActionForDroppedTurn(turns[0], "dropped-duplicate"), "hold-failed");
  assert.equal(T.holdActionForDroppedTurn(turns[0], "dropped-quiet-speech"), "hold-failed");
  assert.equal(T.holdActionForDroppedTurn(turns[0], "dropped-queue-shed"), "hold-failed");
  assert.equal(T.holdActionForDroppedTurn(turns[0], "dropped-stt-all-legs-failed"), "hold-failed");
  const shown = { ...turns[0], translated: "उम" };
  // Dec 13 holding: shown translation promotes (user read it —
  // guard must never erase it), duplicate included. Fix round 2
  // (D4): bleed is the other peer's voice, never the speaker's
  // turn — shown speculative retracts at any energy.
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-duplicate"), "promote-final");
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-bleed"), "retract");
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-no-speech-detected"), "promote-final");
});

// 3. Final with heard but no translation is visible failed, not hidden.
check("hold: final heard-only (no same-lang flag) shows failed+retry, never hidden", () => {
  const t = { id: "v4-9", peerId: peer, fromLang: "en", heard: "Real words here", translated: "", final: true, at: 1 };
  assert.equal(T.turnFeedState(t), "failed");
  assert.deepEqual(T.twoLineFeedLines(t, "English"), ["Real words here"]);
});

// 4. No "English:" prefix in bubble text (chip carries language),
//    and a leaked label prefix in heard/translated is stripped.
check("hold: language-label prefix never leaks into transcript text", () => {
  const t = { id: "v4-1", peerId: peer, fromLang: "en", detectedLang: "en",
    heard: "English: You just keep saying you actually don't.",
    translated: "Hindi: आप बस कहते ही रहते हैं।", final: true, at: 1 };
  assert.deepEqual(T.twoLineFeedLines(t, "English"),
    ["You just keep saying you actually don't.", "आप बस कहते ही रहते हैं।"]);
});

// 5. Ordering: late-arriving earlier turn inserts in engine order;
//    late final lands on its own turn, latest stays latest.
check("ordering: out-of-order turn creation inserts by engine sequence", () => {
  let turns = apply([], { heard: "Second sentence", heardFinal: true, turnId: "v4-2" });
  turns = apply(turns, { heard: "First sentence", heardFinal: true, turnId: "v4-1" });
  turns = apply(turns, { heard: "Third sentence", heardFinal: true, turnId: "v4-3" });
  assert.deepEqual(turns.map((t) => t.id), ["v4-1", "v4-2", "v4-3"]);
  turns = apply(turns, { translated: "तीसरा", translatedFinal: true, turnId: "v4-3" });
  turns = apply(turns, { translated: "पहला", translatedFinal: true, turnId: "v4-1" }); // late final
  assert.equal(turns[0].translated, "पहला");
  assert.equal(turns[2].translated, "तीसरा");
  assert.equal(turns.length, 3, "late final creates no duplicate");
});

// 6. Dedup overreach: same sentence again after the window is a
//    genuine repeat, even with no other speech in between.
check("dedup: registry repeat after 10s window is genuine, inside is duplicate", () => {
  const reg = new O.V5CommittedRegistry();
  reg.record({ segmentId: "v4-1", canonicalText: "yes please", status: "committed", committedAt: 1000, audioStartMs: 0, audioEndMs: 1000 });
  assert.equal(reg.classify({ segmentId: "v4-2", canonicalText: "yes please", audioStartMs: 4000, audioEndMs: 5000, otherSpeechSince: false }), "duplicate");
  assert.equal(reg.classify({ segmentId: "v4-3", canonicalText: "yes please", audioStartMs: 60000, audioEndMs: 61000, otherSpeechSince: false }), "genuine-repeat");
});

// 7. Single truthful banner: quiet/failure states override the
//    real-time claim; never both messages at once.
check("banner: one derived status, quiet/failure beats real-time claim", () => {
  const quiet = L.deriveStatusBanner({ mode: "text", translationQuiet: true, liveFailed: false, chainDead: false });
  assert.match(quiet.text, /quiet right now/);
  assert.doesNotMatch(quiet.text, /real time/);
  const live = L.deriveStatusBanner({ mode: "text", translationQuiet: false, liveFailed: false, chainDead: false, rawAudioFlowing: true });
  const noAudio = L.deriveStatusBanner({ mode: "text", translationQuiet: false, liveFailed: false, chainDead: false, micBlocked: true });
  assert.doesNotMatch(noAudio.text, /You're hearing/);
  assert.match(noAudio.text, /mic is blocked and no audio/);
  assert.match(live.text, /reading the translation in real time/);
  const failed = L.deriveStatusBanner({ mode: "translated", translationQuiet: false, liveFailed: true, chainDead: false });
  assert.doesNotMatch(failed.text, /real time/);
  const call = L.deriveStatusBanner({ mode: "call", translationQuiet: true, liveFailed: false, chainDead: false, rawAudioFlowing: true });
  const callSilent = L.deriveStatusBanner({ mode: "call", translationQuiet: false, liveFailed: false, chainDead: false });
  assert.doesNotMatch(callSilent.text, /You're hearing/);
  assert.match(call.text, /original voice/);
  // Quiet = remote speaking recently but no translation final for
  // a while; a fresh final or a silent peer is NOT quiet (text mode
  // never speaks, so audio-based quiet was a permanent false alarm).
  assert.equal(L.isTranslationQuiet({ nowMs: 100000, lastTranslationFinalMs: 80000, lastRemoteSoundMs: 99000, connectedMs: 0 }), true);
  assert.equal(L.isTranslationQuiet({ nowMs: 100000, lastTranslationFinalMs: 99000, lastRemoteSoundMs: 99000, connectedMs: 0 }), false);
  assert.equal(L.isTranslationQuiet({ nowMs: 100000, lastTranslationFinalMs: 0, lastRemoteSoundMs: 10000, connectedMs: 0 }), false);
});

// 8. Auto-scroll: new final always pins to live; interim growth
//    respects a deliberate scroll-up.
check("scroll: new final pins to bottom, interim respects scroll-up", () => {
  assert.equal(T.shouldAutoScrollFeed({ behind: true, prevFinalCount: 1, finalCount: 2, prevTurnCount: 2, turnCount: 2 }), true);
  assert.equal(T.shouldAutoScrollFeed({ behind: true, prevFinalCount: 1, finalCount: 1, prevTurnCount: 2, turnCount: 2 }), false);
  assert.equal(T.shouldAutoScrollFeed({ behind: false, prevFinalCount: 1, finalCount: 1, prevTurnCount: 2, turnCount: 2 }), true);
  assert.equal(T.shouldAutoScrollFeed({ behind: true, prevFinalCount: 1, finalCount: 1, prevTurnCount: 2, turnCount: 3 }), true);
});

// 9. TTS loudness: every speak path uses full volume (source check —
//    speechSynthesis has no gain above 1, so volume must be pinned
//    at 1 everywhere, never left to a ducked default).
check("tts: full-volume utterance config on every speak path", () => {
  assert.equal(L.TRANSLATION_TTS_VOLUME, 1);
  const webspeech = readFileSync(join(ROOT, "lib/call-webspeech.ts"), "utf8");
  assert.match(webspeech, /utterance\.volume = TRANSLATION_TTS_VOLUME/);
  const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
  assert.match(page, /u\.volume = TRANSLATION_TTS_VOLUME/);
  // Ducking touches only the raw remote element, never TTS: the
  // ducked bed is well under the translation.
  assert.ok(L.RAW_DUCKED_VOLUME <= 0.2);
});

// 10. Voice-queue watchdog decision (host voice dies minutes in):
//     pending speech + no progress past threshold = recover;
//     progressing or empty queue = leave alone.
check("voice watchdog: stalled queue recovers, healthy queue untouched", () => {
  assert.equal(L.voiceQueueNeedsRecovery({ pendingCount: 2, lastProgressMs: 0, nowMs: 30000 }), true);
  assert.equal(L.voiceQueueNeedsRecovery({ pendingCount: 2, lastProgressMs: 25000, nowMs: 30000 }), false);
  assert.equal(L.voiceQueueNeedsRecovery({ pendingCount: 0, lastProgressMs: 0, nowMs: 30000 }), false);
  const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
  assert.match(v4, /voiceQueueNeedsRecovery/, "engine watchdog wired");
  const webspeech = readFileSync(join(ROOT, "lib/call-webspeech.ts"), "utf8");
  assert.match(webspeech, /synth\.resume\(\)/, "paused synth is resumed (iOS interruption)");
});

// 11. Layout: feed panel must not reserve a fixed empty gap;
//     hologram text wraps instead of truncating at 390px.
check("layout: no fixed-height empty gap, holo lines wrap", () => {
  const css = readFileSync(join(ROOT, "app/globals.css"), "utf8");
  const refFeed = css.match(/\.ref-feed \{([^}]*)\}/)?.[1] ?? "";
  assert.match(refFeed, /height:\s*auto/);
  const holoHeard = css.match(/\.holo-heard \{([^}]*)\}/)?.[1] ?? "";
  assert.doesNotMatch(holoHeard, /white-space:\s*nowrap/);
  assert.match(css, /\.holo-translated \{[^}]*-webkit-line-clamp:\s*2/);
});

// 12. Simulated 10-minute soak: 150 turns, both sides, speculative
//     partials, out-of-order finals, rate-limit failures rescued,
//     guard drops held — every turn lands once, ordered, held.
check("soak: simulated 10-min exchange, no turn lost or reordered", () => {
  let turns = [];
  const peers = ["guest1", "host1"];
  const seq = { guest1: 0, host1: 0 };
  const expected = { guest1: [], host1: [] };
  let clock = 0;
  for (let i = 0; i < 150; i++) {
    clock += 4000; // a turn every 4s for 10 minutes
    const p = peers[i % 2];
    const id = `v4-${++seq[p]}`;
    const heard = `Sentence number ${i} from ${p} with enough words`;
    expected[p].push(id);
    turns = T.applyTranscriptTurnPatch(turns, p, "en",
      { heard: heard.slice(0, 20), heardFinal: false, turnId: id }, makeId, undefined, clock).turns;
    turns = T.applyTranscriptTurnPatch(turns, p, "en",
      { translated: `अनुवाद ${i} आंशिक`, translatedFinal: false, turnId: id }, makeId, undefined, clock).turns;
    turns = T.applyTranscriptTurnPatch(turns, p, "en",
      { heard, heardFinal: true, turnId: id }, makeId, undefined, clock).turns;
    if (i % 17 === 16) {
      // Rate-limited final: engine fails, rescue lands it later.
      turns = T.applyTranscriptTurnPatch(turns, p, "en",
        { translated: `अनुवाद ${i} अंतिम rescued`, translatedFinal: true, turnId: id }, makeId, undefined, clock + 60000).turns;
    } else if (i % 23 === 22) {
      // Guard drop after speculative shown: must hold, not vanish.
      turns = T.applyTranscriptTurnPatch(turns, p, "en", { remove: true, turnId: id }, makeId, undefined, clock).turns;
    } else {
      turns = T.applyTranscriptTurnPatch(turns, p, "en",
        { translated: `अनुवाद ${i} अंतिम`, translatedFinal: true, turnId: id }, makeId, undefined, clock).turns;
    }
    // A stale blank interim after final must never erase it.
    turns = T.applyTranscriptTurnPatch(turns, p, "en",
      { translated: "", translatedFinal: false, turnId: id }, makeId, undefined, clock).turns;
  }
  assert.equal(clock, 600000, "10 simulated minutes");
  assert.equal(turns.length, 150, "every spoken turn landed exactly once");
  for (const p of peers) {
    const mine = turns.filter((t) => t.peerId === p);
    assert.deepEqual(mine.map((t) => t.id), expected[p], `${p} turns ordered`);
    assert.ok(mine.every((t) => t.final && t.translated.trim()), `${p} every turn held with translation`);
    assert.ok(mine.every((t) => T.turnFeedState(t) === "complete"));
  }
});

console.log(`v5-hold: ${passed} checks passed`);
