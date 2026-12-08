/**
 * V5 Phase 3 scorer unit test (Dec 8, 2026, Worker B) — v4-trials/score.mjs
 * (audit §9.1 F-7 + §4.5 D5): Telugu ౦→ం normalisation, de-join,
 * zero-width strip, raw WER alongside ex-artefacts WER, and the
 * nearest-rank P95 / standard-median convention.
 *
 * Pure arithmetic on strings — no files, no network, no provider calls.
 * Run: node tests/unit/v5-scorer.test.mjs (also in `npm run test:unit`).
 */
import assert from "node:assert/strict";
import { wer, rawWer, cer, median, p95, dejoin, norm } from "../../v4-trials/score.mjs";

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`ok: ${name}`);
}

check("te-02 artefact: ౦→ం must change the score (normalised 0, raw 1)", () => {
  // FLEURS te-02 reference uses digit-zero ౦ for anusvara ం (7×).
  const ref = "ప్రప౦చవ్యాప్త౦గా ప్రఖ్యాతిగా౦చబడిన స్థల౦";
  const hyp = "ప్రపంచవ్యాప్తంగా ప్రఖ్యాతిగాంచబడిన స్థలం";
  assert.equal(wer(ref, hyp, "te"), 0, "normalised WER must be 0 after ౦→ం");
  assert.equal(rawWer(ref, hyp), 1, "raw WER must stay 1 (no normalisation)");
  assert.equal(norm(ref, "te"), norm(hyp, "te"));
});

check("de-join: split vs joined tokens score 0 (both directions)", () => {
  // ref split, hyp joined — exact concatenation.
  assert.equal(wer("స్థలం ను", "స్థలంను", "te"), 0);
  // ref joined, hyp split.
  assert.equal(wer("స్థలంను", "స్థలం ను", "te"), 0);
  // Without the join the same pair is an error (guard: de-join is load-bearing).
  const [r, h] = dejoin(["స్థలం", "ను"], ["స్థలంను"]);
  assert.deepEqual([r, h], [["స్థలంను"], ["స్థలంను"]]);
  // Non-matching tokens are untouched by de-join.
  assert.equal(wer("నేను వస్తాను", "నేను వెళ్తాను", "te") > 0, true);
});

check("zero-width strip: \\u200b in the reference is not an error", () => {
  const ref = "એટલે \u200b\u200bકે શ્વાસ બહાર કાઢે";
  const hyp = "એટલે કે શ્વાસ બહાર કાઢે";
  assert.equal(wer(ref, hyp, "gu"), 0);
  assert.equal(rawWer(ref, hyp) > 0, true, "raw must still see the difference");
});

check("digits→words still apply (regression guard for §16.7 gate 3)", () => {
  assert.equal(wer("तीन बजे मिलते हैं", "3 बजे मिलते हैं", "hi"), 0);
  assert.equal(wer("Hello", "hello", "en"), 0);
});

check("median is STANDARD (even n = mean of two middles)", () => {
  // Audit §4 intro: Live gu AE values [94, 130, 341, 360] — old upper
  // median was 341; standard median is 235.5.
  assert.equal(median([94, 130, 341, 360]), 235.5);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([1, 2, 3]), 2);
  assert.equal(median([]), null);
});

check("p95 is NEAREST-RANK (ceil(0.95*n)th smallest)", () => {
  assert.equal(p95([94, 130, 341, 360]), 360); // ceil(3.8)=4th
  assert.equal(p95(Array.from({ length: 20 }, (_, i) => i + 1)), 19); // ceil(19)=19th
  assert.equal(p95([5]), 5);
  assert.equal(p95([]), null);
  // Old floor-based p95 on 20 values gave index 19 (value 20 = max);
  // nearest-rank gives 19 — the convention change is measurable.
  assert.notEqual(p95(Array.from({ length: 20 }, (_, i) => i + 1)), 20);
});

check("raw WER is unvarnished: case + punctuation count", () => {
  assert.equal(rawWer("Hello, World!", "hello world"), 1);
  assert.equal(wer("Hello, World!", "hello world", "en"), 0);
});

check("CER is unaffected by the WER changes", () => {
  assert.equal(cer("abc", "abc", "en"), 0);
  assert.ok(cer("abc", "abd", "en") > 0);
});

console.log(`\nV5 scorer: ${passed} checks passed.`);
