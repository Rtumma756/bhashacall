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
const { applyTranscriptTurnPatch } = await import(join(outDir, "transcript-turns.js"));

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

// 8. A genuine repeat of the same sentence AFTER the dedup window
// is KEPT: same translation text AND same heard text is a real
// second turn, not a re-delivery. (Before the Dec 6 dedup fix this
// was asserted with no time gap — but a repeat within the 10 s
// window is now dropped by design, see scenario 14: the
// mode-flip restart re-delivers the same sentence, and the two
// cannot be told apart inside the window. The repeat here is
// 15 s after the first, at BOTH the heard and the translated
// stage — a real repeat is late at both, a re-hearing is
// immediate at both.)
{
  const delivered = new Map();
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Yes", heardFinal: true }, makeId, delivered, 1_000_000);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Yes", heardFinal: true }, makeId, delivered, 1_015_000);
  turns = r.turns;
  assert.equal(r.dropped, undefined, "repeat after the window opens its own turn");
  r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Yes.", translatedFinal: true }, makeId, delivered, 1_000_000);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Yes.", translatedFinal: true }, makeId, delivered, 1_015_000);
  turns = r.turns;
  assert.equal(r.dropped, undefined, "genuine repeat after the window is not dropped");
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

// 14. Dec 6 dedup fix: a translated-final matching the previous
//     final from the SAME peer within the 10 s window is a
//     re-delivery — the mode-flip restart re-hears the tail of a
//     sentence the old session already translated, so the same
//     translation finalises twice (shown twice + spoken twice).
//     The duplicate is dropped, its turn is closed so the next
//     translation does not FIFO onto it, and the next turn pairs
//     correctly. A different peer, or different text, is kept.
{
  const delivered = new Map();
  turns = [];
  const deliver = (p, heard, translated, now) => {
    let x = applyTranscriptTurnPatch(turns, p, "te", { heard, heardFinal: true }, makeId, delivered, now);
    turns = x.turns;
    x = applyTranscriptTurnPatch(turns, p, "te", { translated, translatedFinal: true }, makeId, delivered, now);
    turns = x.turns;
    return x;
  };
  r = deliver(peer, "namaste", "Hello", 1_000_000);
  assert.equal(r.dropped, undefined, "first final kept");
  assert.equal(turns.length, 1);
  r = deliver(peer, "namaste", "Hello", 1_005_000);
  assert.equal(r.dropped, true, "duplicate within the window is dropped");
  // Dec 6 stall fix: the re-hearing is dropped at the HEARD
  // stage now, so no duplicate turn ever opens (before, the
  // heard patch opened it and only the translated final was
  // dropped). No phantom empty turn is left behind either.
  assert.equal(turns.length, 1, "the re-heard turn never opens");
  r = deliver(peer, "phir milenge", "See you again", 1_008_000);
  assert.equal(r.dropped, undefined, "the next turn is not dropped");
  assert.equal(turns[1].heard, "phir milenge", "the next translation pairs with its own heard text");
  assert.equal(turns[1].translated, "See you again");
  // Same text, different peer, within the window — kept.
  r = deliver(other, "namaste", "Hello", 1_009_000);
  assert.equal(r.dropped, undefined, "same text from another peer is kept");
  // Normalisation: case + spacing must not hide the duplicate.
  r = deliver(peer, "namaste", "  hello   world ", 2_000_000);
  assert.equal(r.dropped, undefined, "normalised first final kept");
  r = deliver(peer, "namaste", "HELLO WORLD", 2_005_000);
  assert.equal(r.dropped, true, "normalised duplicate is dropped");
  assert.equal(turns.length, 4, "no phantom turn left by the dropped duplicate");
}

// 15. Dec 6 stall fix (room 5MSEFM): a turn whose translation
//     FAILED stays open — but the next turn's translation must
//     NOT land on it. Pairing by source (forHeard): turn 2's
//     translation lands on turn 2 even though turn 1 is the
//     oldest open turn with heard text.
{
  const delivered = new Map();
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Sentence one", heardFinal: true }, makeId, delivered, 1_000_000);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { translateFailed: true, forHeard: "Sentence one" }, makeId, delivered, 1_001_000);
  turns = r.turns;
  assert.equal(r.dropped, undefined, "marking a turn failed is not a drop");
  assert.equal(turns[0].translateFailed, true, "turn 1 is marked failed");
  assert.equal(turns[0].final, false, "a failed turn stays open for the rescue");
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Sentence two", heardFinal: true }, makeId, delivered, 1_002_000);
  turns = r.turns;
  r = applyTranscriptTurnPatch(
    turns, peer, "te",
    { translated: "Translation two", translatedFinal: true, forHeard: "Sentence two" },
    makeId, delivered, 1_003_000,
  );
  turns = r.turns;
  assert.equal(turns[0].translated, "", "the failed turn does not steal the next translation");
  assert.equal(turns[1].translated, "Translation two", "turn 2's translation pairs with turn 2");
  assert.equal(turns[1].heard, "Sentence two");
  assert.equal(turns[1].final, true);
}

// 16. A rescue-style write for a failed turn lands on THAT turn
//     (by source) and clears the failed flag — the turn can
//     still be rescued after its engine translate failed.
{
  const delivered = new Map();
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Rescue me", heardFinal: true }, makeId, delivered, 1_000_000);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { translateFailed: true, forHeard: "Rescue me" }, makeId, delivered, 1_001_000);
  turns = r.turns;
  assert.equal(turns[0].translateFailed, true);
  r = applyTranscriptTurnPatch(
    turns, peer, "te",
    { translated: "Rescued", translatedFinal: true, forHeard: "Rescue me" },
    makeId, delivered, 1_002_000,
  );
  turns = r.turns;
  assert.equal(r.dropped, undefined);
  assert.equal(turns[0].translated, "Rescued");
  assert.equal(turns[0].final, true);
  assert.equal(turns[0].translateFailed, false, "the failed flag clears when a translation lands");
}

// 17. Dec 6 stall fix (room 5MSEFM): the same speech heard twice
//     within the window — restart tail, peer ws-text echo, Live
//     re-emit — opens NO duplicate turn. A different sentence,
//     and the same sentence after the window, still open turns.
{
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Mari ade kada", heardFinal: true }, makeId, undefined, 1_000_000);
  turns = r.turns;
  assert.equal(turns.length, 1);
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Mari ade kada", heardFinal: true }, makeId, undefined, 1_005_000);
  turns = r.turns;
  assert.equal(r.dropped, true, "re-heard within the window is dropped");
  assert.equal(turns.length, 1, "no duplicate turn opens");
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Undaa? Naa bhaasha?", heardFinal: true }, makeId, undefined, 1_006_000);
  turns = r.turns;
  assert.equal(r.dropped, undefined, "a different sentence still opens a turn");
  assert.equal(turns.length, 2);
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Mari ade kada", heardFinal: true }, makeId, undefined, 1_020_000);
  turns = r.turns;
  assert.equal(r.dropped, undefined, "the same sentence after the window is a genuine repeat");
  assert.equal(turns.length, 3);
}

// 18. FIFO without a source (Live / peer ws-text carry none)
//     skips a failed turn — the next translation goes to the
//     next open turn, not the dangling failed one.
{
  turns = [];
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Sentence one", heardFinal: true }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { translateFailed: true, forHeard: "Sentence one" }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { heard: "Sentence two", heardFinal: true }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "te", { translated: "Translation two", translatedFinal: true }, makeId);
  turns = r.turns;
  assert.equal(turns[0].translated, "", "FIFO skips the failed turn");
  assert.equal(turns[1].translated, "Translation two");
}

console.log("transcript-turns: 18 scenarios pass");

rmSync(outDir, { recursive: true, force: true });
