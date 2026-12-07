/**
 * Sentence-buffer unit test (Dec 6, 2026, V2 near-real-time work).
 *
 * Proves lib/sentence-buffer.ts: a flushed transcript is complete
 * only when the sentence is complete (terminal punctuation, or
 * long enough to be a sentence on its own); anything else is a
 * fragment that must wait for its continuation instead of being
 * translated mid-sentence.
 *
 * Runs in plain node (no browser): compiles lib/sentence-buffer.ts
 * with tsc. Run: node tests/unit/sentence-buffer.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outDir = mkdtempSync(join(tmpdir(), "sentence-buffer-"));
execFileSync(
  "npx",
  [
    "tsc",
    "lib/sentence-buffer.ts",
    "--target",
    "es2022",
    "--module",
    "nodenext",
    "--moduleResolution",
    "nodenext",
    "--outDir",
    outDir,
    "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);
const { isSentenceComplete, mergeSentenceParts, SENTENCE_HOLD_MS, SENTENCE_MIN_WORDS } =
  await import(join(outDir, "sentence-buffer.js"));

// 1. Terminal punctuation completes the sentence — Latin and danda.
assert.equal(isSentenceComplete("Nenu intiki veltunnanu."), true);
assert.equal(isSentenceComplete("Are you coming?"), true);
assert.equal(isSentenceComplete("What a day!"), true);
assert.equal(isSentenceComplete("Main ghar ja raha hoon।"), true);
assert.equal(isSentenceComplete("He said that…"), true);
assert.equal(isSentenceComplete('She said "hello."'), true);

// 2. No punctuation, short text: a fragment — must wait.
assert.equal(isSentenceComplete("Nenu intiki"), false);
assert.equal(isSentenceComplete("I am going to the"), false);
assert.equal(isSentenceComplete("nenu"), false);
assert.equal(isSentenceComplete(""), false);
assert.equal(isSentenceComplete("   "), false);

// 3. Long unpunctuated text is a sentence on its own (Whisper
// often drops the final full stop in Telugu/Hindi).
const long = Array.from({ length: SENTENCE_MIN_WORDS }, (_, i) => `word${i}`).join(" ");
assert.equal(isSentenceComplete(long), true);
assert.equal(isSentenceComplete(long.slice(0, long.lastIndexOf(" "))), false);

// 4. The hold is a grace window, not a delay on the normal path.
assert.equal(SENTENCE_HOLD_MS, 1500);

// 5. Merge joins disjoint flushes with one space.
assert.equal(mergeSentenceParts("Nenu intiki", "veltunnanu."), "Nenu intiki veltunnanu.");
assert.equal(
  mergeSentenceParts("  Nenu intiki  ", "  veltunnanu.  "),
  "Nenu intiki veltunnanu.",
);
assert.equal(isSentenceComplete(mergeSentenceParts("Nenu intiki", "veltunnanu.")), true);

console.log("sentence-buffer: all assertions passed");
