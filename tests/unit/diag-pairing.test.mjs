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
