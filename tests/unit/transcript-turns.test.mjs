/**
 * Transcript-turn pairing unit test (QUALITY-BAR.md Translation:
 * FIFO pairing — a lagged translation must pair with its own
 * turn, never the next turn's original).
 *
 * Proves applyTranscriptTurnPatch pairs heard/translated FIFO per
 * peer: the Dec 3 live call (e6e826) lagged on 40 of 44 turns, and
 * the old latest-open-turn rule showed every turn's original with
 * the previous turn's translation — the "jumbled" the user
 * reported.
 *
 * Runs in plain node (no browser): compiles lib/transcript-turns.ts
 * with tsc and asserts the pairing. Run: node tests/unit/transcript-turns.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

// Dec 6 UAT: lib/transcript-turns.ts now imports a VALUE from
// lib/peer.ts (hasSpeechText), and peer.ts imports peerjs — so the
// compiled output must sit under the repo for node to resolve
// peerjs from the project's node_modules (a /tmp dir cannot).
const outDir = join(process.cwd(), ".unit-tmp", "transcript-turns");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  ["tsc", "lib/transcript-turns.ts", "--outDir", outDir, "--module", "nodenext", "--target", "es2022", "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: process.cwd(), stdio: "pipe" },
);
const { applyTranscriptTurnPatch, twoLineFeedLines, turnFeedState } = await import(join(outDir, "transcript-turns.js"));

let n = 0;
const makeId = () => `t${++n}`;
const peer = "bc-test1";
const other = "bc-test2";

// 1. The failing-call shape: heard-final N+1 lands before
// translation N finalizes — the feed must NOT pair N+1's heard
// with N's translation.
let turns = [];
let r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Sentence one", heardFinal: true }, makeId);
turns = r.turns;
r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Sentence two", heardFinal: true }, makeId);
turns = r.turns;
assert.equal(turns.length, 2, "second heard-final opens a new turn instead of overwriting");
assert.equal(turns[0].heard, "Sentence one");
assert.equal(turns[1].heard, "Sentence two");
r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Translation one", translatedFinal: true }, makeId);
turns = r.turns;
assert.equal(turns[0].translated, "Translation one", "translation 1 pairs FIFO with turn 1");
assert.equal(turns[0].final, true);
assert.equal(turns[1].translated, "", "turn 2 keeps no translation yet");
r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Translation two", translatedFinal: true }, makeId);
turns = r.turns;
assert.equal(turns[1].translated, "Translation two");
assert.equal(turns[1].heard, "Sentence two", "turn 2 keeps its own heard text");

// 2. Interim heard grows the open turn in place (no flicker, no split).
turns = [];
r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Sen", heardFinal: false }, makeId);
turns = r.turns;
r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Sentence three", heardFinal: true }, makeId);
turns = r.turns;
assert.equal(turns.length, 1, "interim + final heard stay one turn");
assert.equal(turns[0].heard, "Sentence three");
assert.equal(turns[0].heardFinal, true);

// 3. Interim translated streams into the oldest awaiting turn.
r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Trans", translatedFinal: false }, makeId);
turns = r.turns;
assert.equal(turns[0].translated, "Trans");
assert.equal(turns[0].final, false);
r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Translation three", translatedFinal: true }, makeId);
turns = r.turns;
assert.equal(turns[0].translated, "Translation three");
assert.equal(turns[0].final, true);

// 4. Two peers never share a turn.
turns = [];
r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Peer one speaks", heardFinal: true }, makeId);
turns = r.turns;
r = applyTranscriptTurnPatch(turns, other, "en", { heard: "Peer two speaks", heardFinal: true }, makeId);
turns = r.turns;
r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Peer one translated", translatedFinal: true }, makeId);
turns = r.turns;
assert.equal(turns[0].translated, "Peer one translated");
assert.equal(turns[1].translated, "");
assert.equal(turns[1].heard, "Peer two speaks");

// 5. A translation arriving before any heard text opens its own turn.
turns = [];
r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Early translation", translatedFinal: true }, makeId);
turns = r.turns;
assert.equal(turns.length, 1);
assert.equal(turns[0].translated, "Early translation");
assert.equal(turns[0].heard, "");

// 7. No repeats (Dec 4): a late duplicate final — the same
// translation text for DIFFERENT heard text — is dropped, never
// paired onto the next open turn. (The Dec 4 call: the rescue
// closed a turn and Live's slow final arrived after, landing on
// the next turn as "Say something." x2.)
{
  const delivered = new Map();
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Sentence one", heardFinal: true }, makeId, delivered);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Sentence two", heardFinal: true }, makeId, delivered);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Translation one", translatedFinal: true }, makeId, delivered);
  turns = r.turns;
  assert.equal(turns[0].translated, "Translation one");
  assert.equal(turns[0].final, true);
  const before = JSON.stringify(turns);
  r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Translation one", translatedFinal: true }, makeId, delivered);
  assert.equal(r.dropped, true, "late duplicate final is dropped");
  assert.equal(JSON.stringify(r.turns), before, "dropped final changes nothing");
  assert.equal(r.turns[1].translated, "", "turn 2 keeps no translation from the duplicate");
}

// 8. A genuine repeat of the same sentence is KEPT: same
// translation text AND same heard text is a real second turn,
// not a re-delivery.
{
  const delivered = new Map();
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Yes", heardFinal: true }, makeId, delivered);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Yes", heardFinal: true }, makeId, delivered);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Yes.", translatedFinal: true }, makeId, delivered);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Yes.", translatedFinal: true }, makeId, delivered);
  turns = r.turns;
  assert.equal(r.dropped, undefined, "genuine repeat is not dropped");
  assert.equal(turns[1].translated, "Yes.");
  assert.equal(turns[1].final, true);
}

// 9. Interim -> final refine still works with the delivered map
// passed (the final refines the turn's own interim, it is not a
// duplicate of anything delivered before).
{
  const delivered = new Map();
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Sentence nine", heardFinal: true }, makeId, delivered);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Trans", translatedFinal: false }, makeId, delivered);
  turns = r.turns;
  assert.equal(turns[0].translated, "Trans");
  r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Translation nine", translatedFinal: true }, makeId, delivered);
  turns = r.turns;
  assert.equal(r.dropped, undefined);
  assert.equal(turns[0].translated, "Translation nine");
  assert.equal(turns[0].final, true);
}

// 10. heardFinalAt is stamped when the heard side finalises —
// the lag watchdog measures staleness from here, not from turn
// creation (a long sentence must not be rescued mid-speech).
{
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Timed", heardFinal: false }, makeId, undefined, 1_000);
  turns = r.turns;
  assert.equal(turns[0].heardFinalAt, undefined, "interim heard has no final time");
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Timed sentence", heardFinal: true }, makeId, undefined, 1_234_567_890);
  turns = r.turns;
  assert.equal(turns[0].heardFinalAt, 1_234_567_890);
}

// 11. Dec 6 UAT (room 6yec32): a heard patch of "." — what Whisper
//     returns for silence — creates NO turn and is dropped, so the
//     transcript never fills with "English: ." entries.
{
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: " .", heardFinal: true }, makeId);
  turns = r.turns;
  assert.equal(r.dropped, true, "a '.' heard patch is dropped");
  assert.equal(turns.length, 0, "no turn is created for '.'");
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "00", heardFinal: true }, makeId);
  turns = r.turns;
  assert.equal(r.dropped, true, "a '00' heard patch is dropped");
  assert.equal(turns.length, 0, "no turn is created for '00'");
}

// 12. A dropped no-speech heard patch does not disturb a real
//     turn: real words after it open a normal turn, and a
//     translated patch riding along with a "." heard half keeps
//     its translated half.
{
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: ".", heardFinal: true }, makeId);
  turns = r.turns;
  assert.equal(turns.length, 0);
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "నమస్కారం", heardFinal: true }, makeId);
  turns = r.turns;
  assert.equal(turns.length, 1, "real words after '.' open a turn");
  assert.equal(turns[0].heard, "నమస్కారం");
  r = applyTranscriptTurnPatch(
    turns, peer, "te",
    { heard: ".", heardFinal: true, translated: "Hello", translatedFinal: true }, makeId,
  );
  turns = r.turns;
  assert.equal(r.dropped, undefined, "a translated half is not dropped with the heard half");
  assert.equal(turns[0].translated, "Hello");
  assert.equal(turns[0].final, true);
}

// 13. An empty heard ("") still applies — it clears a caption —
//     only non-empty letter-less text is dropped.
{
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Hello", heardFinal: false }, makeId);
  turns = r.turns;
  assert.equal(turns[0].heard, "Hello");
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "" }, makeId);
  turns = r.turns;
  assert.equal(r.dropped, undefined, "an empty heard patch is not dropped");
  assert.equal(turns.length, 1, "an empty heard patch does not open a new turn");
  assert.equal(turns[0].heard, "");
}

// 14. Dec 9 phone test, exact sequence, WITH engine turn ids:
// "Gracias."→"Thank you." then "Thank you."→"Thank you." then
// "Yeah."→"Yeah." must pair correctly — no shift, no drop. The
// old translated-only dedup dropped the second "Thank you."
// (same translation, different heard) and FIFO shifted every
// later turn by one. The pair-key dedup + by-id attach keep all
// three.
{
  const delivered = new Map();
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Gracias.", heardFinal: true, turnId: "v4-1" }, makeId, delivered);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Thank you.", heardFinal: true, turnId: "v4-2" }, makeId, delivered);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Yeah.", heardFinal: true, turnId: "v4-3" }, makeId, delivered);
  turns = r.turns;
  assert.equal(turns.length, 3, "three heard-finals open three turns");
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Thank you.", translatedFinal: true, turnId: "v4-1" }, makeId, delivered);
  turns = r.turns;
  assert.equal(r.dropped, undefined);
  assert.equal(turns[0].translated, "Thank you.");
  assert.equal(turns[0].final, true);
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Thank you.", translatedFinal: true, turnId: "v4-2" }, makeId, delivered);
  turns = r.turns;
  assert.equal(r.dropped, undefined, "same translation for a different heard text is kept when the turn id proves it");
  assert.equal(turns[1].translated, "Thank you.", "no shift: turn 2 keeps its own translation");
  assert.equal(turns[1].final, true);
  assert.equal(turns[2].translated, "", "turn 3 still awaits its translation");
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Yeah.", translatedFinal: true, turnId: "v4-3" }, makeId, delivered);
  turns = r.turns;
  assert.equal(turns[2].translated, "Yeah.");
  assert.equal(turns[2].final, true);
  assert.equal(turns[0].heard, "Gracias.");
  assert.equal(turns[1].heard, "Thank you.");
  assert.equal(turns[2].heard, "Yeah.");
}

// 15. Out-of-order translation attaches BY ID, never FIFO: the
// second turn's translation arriving first lands on the second
// turn, not the oldest open one.
{
  const delivered = new Map();
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "First sentence", heardFinal: true, turnId: "v4-10" }, makeId, delivered);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Second sentence", heardFinal: true, turnId: "v4-11" }, makeId, delivered);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Second translation", translatedFinal: true, turnId: "v4-11" }, makeId, delivered);
  turns = r.turns;
  assert.equal(turns[1].translated, "Second translation", "late/out-of-order translation lands on its own turn");
  assert.equal(turns[0].translated, "", "the older open turn is untouched");
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "First translation", translatedFinal: true, turnId: "v4-10" }, makeId, delivered);
  turns = r.turns;
  assert.equal(turns[0].translated, "First translation");
}

// 16. Pair-key dedup: the SAME (heard, translated) pair
// delivered twice for the same turn id is a late re-delivery
// and is dropped; a write to an already-closed turn is ignored.
{
  const delivered = new Map();
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Hello", heardFinal: true, turnId: "v4-20" }, makeId, delivered);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Hello", translatedFinal: true, turnId: "v4-20" }, makeId, delivered);
  turns = r.turns;
  assert.equal(turns[0].final, true);
  const before = JSON.stringify(turns);
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Hello", translatedFinal: true, turnId: "v4-20" }, makeId, delivered);
  assert.equal(r.dropped, true, "exact pair re-delivery is dropped");
  assert.equal(JSON.stringify(r.turns), before, "dropped re-delivery changes nothing");
}

// 17. Interim adoption: id-less interim patches open the turn,
// the heard-final with the engine turn id ADOPTS it (stamps
// the id on) instead of opening a duplicate — the partial and
// the final are one turn, and the translation then attaches
// by that id.
{
  const delivered = new Map();
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Graci", heardFinal: false }, makeId, delivered);
  turns = r.turns;
  assert.equal(turns.length, 1, "interim opens one turn");
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Gracias.", heardFinal: true, turnId: "v4-30", detectedLang: "hi" }, makeId, delivered);
  turns = r.turns;
  assert.equal(turns.length, 1, "the final adopts the interim turn, no duplicate");
  assert.equal(turns[0].id, "v4-30");
  assert.equal(turns[0].heard, "Gracias.");
  assert.equal(turns[0].detectedLang, "hi", "LID language is stamped on the turn");
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Thank you.", translatedFinal: true, turnId: "v4-30" }, makeId, delivered);
  turns = r.turns;
  assert.equal(turns[0].translated, "Thank you.");
  assert.equal(turns[0].final, true);
}

// 18. Two-line feed contract (Dec 9): a complete turn is
// exactly 2 lines with the DETECTED language name; a
// same-language turn is 1 line (heard only); a turn still
// translating is 1 line (heard — the feed shows a spinner,
// never another turn's translation); a final turn with no
// translation is hidden, never shown half-paired.
{
  const complete = { id: "t1", peerId: peer, fromLang: "hi", detectedLang: "en", heard: "Thank you.", translated: "धन्यवाद।", final: true, at: 1 };
  assert.deepEqual(twoLineFeedLines(complete, "English"), ["Thank you.", "धन्यवाद।"]); // Dec 11 hold: no "English:" prefix in bubble
  assert.equal(turnFeedState(complete), "complete");
  const sameLang = { id: "t2", peerId: peer, fromLang: "hi", detectedLang: "en", heard: "Thank you.", translated: "", final: true, sameLanguage: true, at: 2 };
  assert.deepEqual(twoLineFeedLines(sameLang, "English"), ["Thank you."]);
  assert.equal(turnFeedState(sameLang), "heard-only");
  const translating = { id: "t3", peerId: peer, fromLang: "hi", heard: "नमस्ते", translated: "", final: false, heardFinal: true, at: 3 };
  assert.deepEqual(twoLineFeedLines(translating, "Hindi"), ["नमस्ते"]);
  assert.equal(turnFeedState(translating), "translating");
  const halfPaired = { id: "t4", peerId: peer, fromLang: "hi", heard: "नमस्ते", translated: "", final: true, at: 4 };
  // Dec 11 hold: final heard-only is failed+visible, never hidden.
  assert.deepEqual(twoLineFeedLines(halfPaired, "Hindi"), ["नमस्ते"]);
  assert.equal(turnFeedState(halfPaired), "failed");
}

// 19. Interim rules (Dec 9 phone-test #2, P1): an interim
// patch NEVER closes a turn, NEVER overwrites a final, and
// NEVER pairs to another turn.
// (a) interim translated streams in but the turn stays open.
{
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Namaste", heardFinal: true, turnId: "v4-40" }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Hel", translatedFinal: false, turnId: "v4-40" }, makeId);
  turns = r.turns;
  assert.equal(turns[0].translated, "Hel");
  assert.equal(turns[0].final, false, "interim translated never closes the turn");
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Hello", translatedFinal: true, turnId: "v4-40" }, makeId);
  turns = r.turns;
  assert.equal(turns[0].translated, "Hello");
  assert.equal(turns[0].final, true, "only the final closes it");
}
// (b) a late interim for an already-CLOSED turn is dropped —
// it never overwrites the final text.
{
  const before = JSON.stringify(turns);
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Hel", translatedFinal: false, turnId: "v4-40" }, makeId);
  assert.equal(r.dropped, true, "late interim onto a closed turn is dropped");
  assert.equal(JSON.stringify(r.turns), before, "dropped interim changes nothing");
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Nam", heardFinal: false, turnId: "v4-40" }, makeId);
  assert.equal(r.dropped, true, "late interim heard onto a closed turn is dropped");
  assert.equal(JSON.stringify(r.turns), before, "dropped interim heard changes nothing");
}
// (c) an interim pairs to ITS turn id only, never to the
// oldest open turn — two turns in flight, the interim for
// the second must not land on the first.
{
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "One", heardFinal: true, turnId: "v4-50" }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Two", heardFinal: true, turnId: "v4-51" }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Tw", translatedFinal: false, turnId: "v4-51" }, makeId);
  turns = r.turns;
  assert.equal(turns[0].translated, "", "turn 1 keeps no translation from turn 2's interim");
  assert.equal(turns[1].translated, "Tw", "turn 2's interim lands on turn 2");
  assert.equal(turns[1].final, false);
  // And an interim heard for turn 2 never overwrites turn 1.
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Two more", heardFinal: false, turnId: "v4-51" }, makeId);
  turns = r.turns;
  assert.equal(turns[0].heard, "One");
  assert.equal(turns[1].heard, "Two more");
}

// 19. Dec 11 fix round (D3): a guard-dropped final removes its
// interim heard + speculative translated row — no stale LIVE
// row open forever. Completed turns are never removed; an
// unknown id creates nothing.
{
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Um um um um", heardFinal: false, turnId: "v4-60" }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Um um", translatedFinal: false, turnId: "v4-60" }, makeId);
  turns = r.turns;
  assert.equal(turns.length, 1);
  assert.equal(turnFeedState(turns[0]), "complete", "interim row is open/live before the drop");
  r = applyTranscriptTurnPatch(turns, peer, "hi", { remove: true, removeForce: true, turnId: "v4-60" }, makeId); // Dec 11 hold: filler/no-speech force-remove; plain remove holds
  turns = r.turns;
  assert.equal(turns.length, 0, "dropped final leaves no open row");
  // Unknown id: dropped, no phantom.
  r = applyTranscriptTurnPatch(turns, peer, "hi", { remove: true, turnId: "v4-999" }, makeId);
  assert.equal(r.dropped, true);
  assert.equal(r.turns.length, 0);
  // Completed turn: never removed.
  r = applyTranscriptTurnPatch(turns, peer, "hi", { heard: "Namaste", heardFinal: true, turnId: "v4-61" }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "hi", { translated: "Hello", translatedFinal: true, turnId: "v4-61" }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "hi", { remove: true, turnId: "v4-61" }, makeId);
  assert.equal(r.dropped, true, "completed turn survives a remove patch");
  assert.equal(r.turns.length, 1);
}

console.log("transcript-turns: 19 scenarios pass");

rmSync(outDir, { recursive: true, force: true });
