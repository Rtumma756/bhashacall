/**
 * Diag turn-post pairing unit test (QUALITY-BAR.md Translation:
 * FIFO pairing — the realtime turn post must carry the heard text
 * its translation actually belongs to).
 *
 * Proves CallDiag pairs a translated turn with the OLDEST pending
 * heard turn from the same peer — including in the post's `heard`
 * field. The old code read the LATEST heard line for the peer, so
 * under lag every turn post was shifted by one (live call e6e826:
 * "Mom." was logged against "Tell me").
 *
 * Runs in plain node (no browser): compiles lib/call-diag.ts with
 * tsc, stubs fetch to capture the posts, and asserts the pairing.
 * Run: node tests/unit/diag-pairing.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outDir = mkdtempSync(join(tmpdir(), "diag-pairing-"));
execFileSync(
  "npx",
  ["tsc", "lib/call-diag.ts", "--outDir", outDir, "--module", "nodenext", "--target", "es2022", "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: process.cwd(), stdio: "pipe" },
);
const { CallDiag } = await import(join(outDir, "call-diag.js"));

const posts = [];
globalThis.fetch = async (_url, opts) => {
  posts.push(JSON.parse(opts.body));
  return { ok: true };
};

const diag = new CallDiag();
diag.start({ room: "repro", mode: "text", myLang: "en", peerLang: "te" });
const peer = "bc-test1";
// Lagged order, as in the failing call: heard-final 2 lands while
// translation 1 is still generating.
diag.noteHeard("Sentence one in Telugu", true, peer);
diag.noteHeard("Sentence two in Telugu", true, peer);
diag.noteTranslated("Translation of sentence one", true, peer);
diag.noteTranslated("Translation of sentence two", true, peer);

const turns = posts.filter((p) => p.kind === "turn");
assert.equal(turns.length, 2);
assert.equal(turns[0].heard, "Sentence one in Telugu", "turn 1 post carries its own heard text");
assert.equal(turns[0].translated, "Translation of sentence one");
assert.equal(turns[1].heard, "Sentence two in Telugu");
assert.equal(turns[1].translated, "Translation of sentence two");

console.log("diag-pairing: lagged turn posts pair correctly");

// -- Dec 9 (phone-test #2, P0): the diag mis-paired when the V4
// session and the Groq fallback ran concurrently on one peer.
// Host call 2, 23:38:30–23:39:22 UTC: every host turn from
// 23:38:30 carried the NEXT turn's translation in the diag,
// while the on-screen feed (by-id) was correct. The sequence
// below is the same shape: V4's heard-final for turn A is
// noted, the Groq fallback's heard-final + translation for the
// NEXT speech (turn B) arrive while A's translation is still
// pending, then A's translation lands. By-id pairing must
// attach each translation to its own heard text — never FIFO —
// and each latency must be measured against its own heard-final.
{
  const posts2 = [];
  globalThis.fetch = async (_url, opts) => {
    posts2.push(JSON.parse(opts.body));
    return { ok: true };
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const diag2 = new CallDiag();
  diag2.start({ room: "repro2", mode: "text", myLang: "hi", peerLang: "en" });
  const hostPeer = "bc-host1";
  // V4 heard-final for the Hindi turn (its translation lags).
  diag2.noteHeard("हां, वो तो हमें दिख ही रहा है।", true, hostPeer, "v4-7");
  await sleep(120);
  // Groq fallback heard-final + translation for the NEXT
  // speech arrive while v4-7 is still untranslated.
  diag2.noteHeard("How the life is going?", true, hostPeer, "groq-3");
  await sleep(30);
  diag2.noteTranslated("ज़िंदगी कैसी चल रही है?", true, hostPeer, "groq-3");
  await sleep(30);
  diag2.noteTranslated("हाँ, वो तो हमें दिख ही रहा है।", true, hostPeer, "v4-7");
  const turns2 = posts2.filter((p) => p.kind === "turn");
  assert.equal(turns2.length, 2);
  assert.equal(
    turns2[0].heard,
    "How the life is going?",
    "groq-3 translation pairs with groq-3 heard, not the oldest pending (v4-7)",
  );
  assert.equal(turns2[0].turnId, "groq-3");
  assert.equal(turns2[1].heard, "हां, वो तो हमें दिख ही रहा है।", "v4-7 translation pairs with v4-7 heard");
  assert.equal(turns2[1].turnId, "v4-7");
  const snap2 = diag2.snapshot();
  assert.equal(snap2.summary.translationLatenciesMs.length, 2);
  // groq-3's latency (~30 ms) is measured against its own
  // heard-final, so it is SMALLER than v4-7's (~180 ms) — the
  // old FIFO rule measured both against v4-7's heard-final and
  // inflated the first one.
  assert.ok(
    snap2.summary.translationLatenciesMs[0] < snap2.summary.translationLatenciesMs[1],
    `latencies by-id: ${JSON.stringify(snap2.summary.translationLatenciesMs)}`,
  );
  assert.ok(snap2.summary.translationLatenciesMs[0] < 1000);
  console.log("diag-pairing: Dec 9 V4+Groq interleaved sequence pairs by id");
}

// -- Dec 9 (P0): a translation whose turn id has no pending
// heard pairs with NOTHING — it must never steal another
// turn's original (the old code shifted the oldest pending
// heard of ANY peer), and it records no latency.
{
  const posts3 = [];
  globalThis.fetch = async (_url, opts) => {
    posts3.push(JSON.parse(opts.body));
    return { ok: true };
  };
  const diag3 = new CallDiag();
  diag3.start({ room: "repro3", mode: "text", myLang: "hi", peerLang: "en" });
  const p = "bc-host1";
  diag3.noteHeard("First turn still waiting", true, p, "v4-1");
  // A translation for a turn whose heard-final was never noted
  // (dropped by a guard upstream) arrives.
  diag3.noteTranslated("Translation of a dropped turn", true, p, "v4-99");
  const turns3 = posts3.filter((x) => x.kind === "turn");
  assert.equal(turns3.length, 1);
  assert.equal(turns3[0].heard, null, "unpaired translation posts heard null, never another turn's text");
  assert.equal(turns3[0].turnId, "v4-99");
  const snap3 = diag3.snapshot();
  assert.equal(snap3.summary.translationLatenciesMs.length, 0, "no latency measured for an unpaired turn");
  // The still-waiting turn is untouched — it is missed at
  // finalize, not silently consumed by the stray translation.
  const fin3 = diag3.finalize("test");
  assert.equal(fin3.summary.turnsMissed, 1);
  console.log("diag-pairing: unknown turn id never steals another turn's original");
}
