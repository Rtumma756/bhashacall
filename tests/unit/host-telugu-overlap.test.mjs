/**
 * Host Telugu + overlap regression (Dec 13, 2026 phone test).
 *
 * Phone evidence: host Telugu, guest English. Guest EN->TE showed
 * and held; host row was an EMPTY card with an EN badge; host
 * Telugu speech surfaced only as a Telugu translation bubble under
 * the guest row (same-room mic bleed). User, same round: even if
 * the other person talks over, my STT must complete and theirs
 * must be picked up too — both retained with attribution.
 *
 * Pins:
 *  1. Voice-over playback NEVER holds the local mic (the hold
 *     disabled the track for the whole generation+queue+drain, so
 *     host speech during/overlapping the Telugu voice-over never
 *     left the phone). Only user mute + Moderated floor hold it.
 *  2. Simultaneous speech: interleaved interims from both speakers,
 *     one side finalising while the other still speaks — both
 *     finals persist with correct attribution, across later turns
 *     and turn-sync replay (duplicate final is idempotent).
 *  3. Heard-final arriving AFTER translated-final (output
 *     transcription can finish first) still lands the original
 *     line — it was dropped on the closed turn.
 *  4. An empty same-language/failed turn never renders as an
 *     empty card; the language badge follows the heard script
 *     (Telugu heard text badges TE even if LID stamped EN).
 *  5. A final turn-sync carries BOTH sides from the store, so a
 *     throttled/lost heard sync cannot orphan the translation on
 *     the speaker's phone.
 *  6. Whisper auto-detect on Telugu returns Tamil-script garbage
 *     (measured Dec 13 on Preview) — an unsupported-script STT
 *     result is unusable and must fall through to the next leg,
 *     never reach the page guard and vanish.
 *  7. Gemini session hint: Telugu source codes lead with te-IN;
 *     target en. Backup Whisper stays auto (never pinned).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const outDir = join(process.cwd(), ".unit-tmp", "host-telugu-overlap");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  [
    "tsc",
    "lib/transcript-turns.ts",
    "lib/v5-mode-policy.ts",
    "lib/peer.ts",
    "lib/gemini4-live-translate.ts",
    "--outDir", outDir,
    "--module", "nodenext",
    "--target", "es2022",
    "--moduleResolution", "nodenext",
    "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);
const turns_ = await import(join(outDir, "transcript-turns.js"));
const policy = await import(join(outDir, "v5-mode-policy.js"));
const peer = await import(join(outDir, "peer.js"));
const g4 = await import(join(outDir, "gemini4-live-translate.js"));
const { applyTranscriptTurnPatch, turnFeedState, twoLineFeedLines, turnBadgeLang, enrichSyncPatch } = turns_;

let checks = 0;
const ok = (name) => { checks++; console.log(`ok: ${name}`); };

// 1. Mic gate: voice-over never holds the mic.
assert.equal(typeof policy.micTrackEnabled, "function", "micTrackEnabled helper exists");
assert.equal(policy.micTrackEnabled({ userMuted: false, mode: "translated", floor: "open", voiceOverPlaying: true }), true,
  "Hear mode: mic stays live while voice-over plays (overlap speech leaves the phone)");
assert.equal(policy.micTrackEnabled({ userMuted: false, mode: "translated", floor: "theirs", voiceOverPlaying: true }), true,
  "floor state outside Moderated never holds the mic");
assert.equal(policy.micTrackEnabled({ userMuted: false, mode: "moderated", floor: "theirs", voiceOverPlaying: false }), false,
  "Moderated waiting side still held (explicit take-turns)");
assert.equal(policy.micTrackEnabled({ userMuted: true, mode: "translated", floor: "open", voiceOverPlaying: false }), false,
  "user mute still holds");
ok("voice-over never holds mic; mute + moderated floor still do");

// 2. Overlap interleaving: both speakers, interims interleaved,
//    guest finalises while host still speaking, host final after.
let n = 0;
const makeId = () => `t${++n}`;
let turns = [];
const apply = (peerId, fromLang, patch) => {
  const r = applyTranscriptTurnPatch(turns, peerId, fromLang, patch, makeId);
  turns = r.turns;
  return r;
};
// Host (me, te) and guest (en) talk over each other.
apply("me", "te", { heard: "నీ విషయం", turnId: "sync-me-g4-a-1" });
apply("guest", "en", { heard: "Yes it translates", turnId: "g4-b-1" });
apply("me", "te", { heard: "నీ విషయం అనువదించటం లేదు", turnId: "sync-me-g4-a-1" });
apply("guest", "en", { heard: "Yes, it translates and then it goes back.", heardFinal: true, turnId: "g4-b-1" });
apply("guest", "en", { translated: "అవును, అది అనువదిస్తుంది, తర్వాత తిరిగి వెళుతుంది.", translatedFinal: true, turnId: "g4-b-1" });
// Host still speaking after guest finalised — interim keeps rolling.
apply("me", "te", { heard: "నీ విషయం అనువదించటం లేదు, నాది అనువదిస్తోంది", turnId: "sync-me-g4-a-1" });
apply("me", "te", { heard: "నీ విషయం అనువదించటం లేదు, నాది అనువదిస్తోంది.", heardFinal: true, turnId: "sync-me-g4-a-1" });
apply("me", "te", { translated: "Yours is not translating, mine is.", translatedFinal: true, turnId: "sync-me-g4-a-1" });
assert.equal(turns.length, 2, "overlap: exactly two turns, neither overwritten");
const hostTurn = turns.find((t) => t.peerId === "me");
const guestTurn = turns.find((t) => t.peerId === "guest");
assert.equal(hostTurn.heard, "నీ విషయం అనువదించటం లేదు, నాది అనువదిస్తోంది.");
assert.equal(hostTurn.translated, "Yours is not translating, mine is.");
assert.equal(hostTurn.final, true);
assert.equal(guestTurn.heard, "Yes, it translates and then it goes back.");
assert.equal(guestTurn.final, true);
assert.deepEqual(twoLineFeedLines(hostTurn, "Telugu"),
  ["నీ విషయం అనువదించటం లేదు, నాది అనువదిస్తోంది.", "Yours is not translating, mine is."]);
// Holding: later turns + turn-sync replay of both finals change nothing.
apply("guest", "en", { heard: "Next sentence.", heardFinal: true, turnId: "g4-b-2" });
apply("guest", "en", { translated: "తదుపరి వాక్యం.", translatedFinal: true, turnId: "g4-b-2" });
apply("me", "te", { heard: hostTurn.heard, heardFinal: true, turnId: "sync-me-g4-a-1" });
apply("me", "te", { translated: hostTurn.translated, translatedFinal: true, turnId: "sync-me-g4-a-1" });
assert.equal(turns.length, 3, "replay does not duplicate; later turn appends");
assert.equal(turns.find((t) => t.id === "sync-me-g4-a-1").heard, hostTurn.heard, "host final holds across later turns + replay");
ok("simultaneous speech: both complete, retained, attributed; finals hold + replay idempotent");

// 3. Heard-final after translated-final still lands the original.
turns = [];
apply("guest", "en", { translated: "నీ విషయం అనువదించటం లేదు.", translatedFinal: true, turnId: "g4-c-1" });
apply("guest", "en", { heard: "Yours is not translating.", heardFinal: true, turnId: "g4-c-1" });
assert.equal(turns.length, 1);
assert.equal(turns[0].heard, "Yours is not translating.", "late heard-final fills the original line");
assert.deepEqual(twoLineFeedLines(turns[0], "English"),
  ["Yours is not translating.", "నీ విషయం అనువదించటం లేదు."]);
ok("heard-final after translated-final retained (no translation-only row)");

// 4. Empty turns hidden; badge follows heard script.
assert.equal(turnFeedState({ id: "x", peerId: "me", fromLang: "te", heard: "", translated: "", final: true, sameLanguage: true, detectedLang: "en", at: 0 }),
  "hidden", "empty same-language turn is hidden, never an empty EN card");
assert.equal(turnFeedState({ id: "x", peerId: "me", fromLang: "te", heard: "", translated: "", final: true, failed: true, at: 0 }),
  "hidden", "empty failed turn is hidden");
assert.equal(typeof turnBadgeLang, "function");
assert.equal(turnBadgeLang({ heard: "నీ విషయం అనువదించటం లేదు", detectedLang: "en", fromLang: "te" }), "te",
  "Telugu heard text badges TE even when LID stamped EN");
assert.equal(turnBadgeLang({ heard: "Yes it translates", detectedLang: "en", fromLang: "en" }), "en");
assert.equal(turnBadgeLang({ heard: "", detectedLang: "en", fromLang: "te" }), "te",
  "no heard text: speaker's declared language badges, not a stray detected stamp");
ok("empty card hidden; badge TE for Telugu heard text");

// 5. Final sync enrichment carries both sides.
assert.equal(typeof enrichSyncPatch, "function");
const store = [{ id: "g4-d-1", peerId: "me", fromLang: "te", heard: "నాది అనువదిస్తోంది.", translated: "Mine is translating.", final: true, heardFinal: true, at: 0 }];
const enriched = enrichSyncPatch(store, "me", "g4-d-1", { translated: "Mine is translating.", translatedFinal: true });
assert.equal(enriched.heard, "నాది అనువదిస్తోంది.", "final sync re-carries heard side");
assert.equal(enriched.heardFinal, true);
const enriched2 = enrichSyncPatch(store, "me", "g4-d-1", { heard: "నాది అనువదిస్తోంది.", heardFinal: true });
assert.equal(enriched2.translated, "Mine is translating.", "heard-final sync re-carries translated side when known");
ok("final turn-sync carries both sides (lost interim/heard sync cannot orphan)");

// 6. Unsupported-script STT result unusable (Whisper te -> Tamil).
assert.equal(typeof peer.sttResultUsable, "function");
assert.equal(peer.sttResultUsable("சென்னத் வேப்பாலலோ சால வருக்கு"), false, "Tamil-script Whisper garbage unusable");
assert.equal(peer.sttResultUsable("చిన్న ద్వీపాలలో చాలా వరకు"), true, "Telugu usable");
assert.equal(peer.sttResultUsable("Yes it translates"), true);
assert.equal(peer.sttResultUsable(" ."), false, "no-speech unusable");
ok("unsupported-script STT result falls through to next leg");

// 7. Gemini hint order + config; Whisper auto pin in wiring.
assert.equal(peer.asrLanguageCodes("te")[0], "te-IN", "Telugu hint leads source candidates");
const cfg = g4.buildGemini4Config({
  targetLang: "en",
  sourceLanguageCodes: peer.asrLanguageCodes("te"),
  targetLanguageCode: peer.LANG_BCP47.en,
});
assert.equal(cfg.translationConfig.targetLanguageCode, "en");
assert.equal(cfg.inputAudioTranscription.languageCodes[0], "te-IN");
ok("Gemini te->en session: te-IN hint first, en target");

// Wiring pins (page/engine integration the unit store cannot see).
const page = readFileSync("app/page.tsx", "utf8");
assert.match(page, /micTrackEnabled\(/, "page mic gate uses the pure helper");
assert.doesNotMatch(page, /voiceOverMuted/, "voice-over mic hold removed from page");
assert.match(page, /pendingFinalSyncs/, "final turn-syncs queue when data channel is down");
assert.match(page, /replayPendingFinalSyncs/, "queued final syncs replay on channel open");
assert.match(page, /turnBadgeLang\(/, "feed badge uses script-aware helper");
const groq = readFileSync("lib/call-groq.ts", "utf8");
assert.match(groq, /sttResultUsable\(/, "Groq leg checks script usability before accepting Whisper text");
assert.match(groq, /append\("language", "auto"\)/, "Whisper stays auto-detect, never pinned (quality-bar #8)");
const live = readFileSync("lib/call-live.ts", "utf8");
const flushRms = Number(/INPUT_BUFFER_FLUSH_RMS = ([\d.]+)/.exec(live)?.[1]);
assert.ok(flushRms > 0 && flushRms <= 0.01,
  `held-input flush keeps quiet overlapping speech (rms floor ${flushRms} <= 0.01, was 0.02)`);
ok("wiring: mic gate, sync replay, badge, Groq leg, quiet-speech flush");

console.log(`\nhost-telugu-overlap: ${checks} checks passed`);
