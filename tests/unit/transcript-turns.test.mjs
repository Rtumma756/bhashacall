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
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outDir = mkdtempSync(join(tmpdir(), "transcript-turns-"));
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

console.log("transcript-turns: 10 scenarios pass");
