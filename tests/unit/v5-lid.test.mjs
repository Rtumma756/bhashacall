/**
 * V5 Phase 3 LID unit test (Dec 8, 2026, Worker B) — lib/v5-lid.ts:
 * phrase/span-level language identification (Architecture §3.4).
 *
 * Runs in plain node (no browser): compiles lib/v5-lid.ts with tsc
 * and runs labelled cases + every manifest `lid` row through the
 * tagger, scoring per-span accuracy, switch-point error (±1 word),
 * false switches, entity preservation, hysteresis, and the 30/60 ms
 * budget. No provider calls, no network.
 *
 * Run: node tests/unit/v5-lid.test.mjs
 * (also wired into `npm run test:unit`.)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = mkdtempSync(join(tmpdir(), "v5-lid-"));
execFileSync(
  "npx",
  ["tsc", "lib/v5-lid.ts", "--target", "es2022", "--module", "nodenext",
   "--moduleResolution", "nodenext", "--outDir", outDir],
  { cwd: ROOT, stdio: "pipe" },
);
const lid = await import(join(outDir, "v5-lid.js"));
const { tagStableSegment, lidSettled, isBorrowedWord,
        checkEntityPreservation, scoreLid } = lid;

const EMPTY = { priorSegments: [] };
let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`ok: ${name}`);
}

// --- script detection -------------------------------------------------
check("Devanagari -> hi, Telugu script -> te, Gujarati script -> gu", () => {
  assert.equal(tagStableSegment("नमस्ते, आप कैसे हैं?", EMPTY).dominant, "hi");
  assert.equal(tagStableSegment("నేను రేపు వస్తాను.", EMPTY).dominant, "te");
  assert.equal(tagStableSegment("કેમ છો, મજામાં?", EMPTY).dominant, "gu");
  assert.equal(tagStableSegment("Hello, how are you today?", EMPTY).dominant, "en");
});

// --- code-switch: architecture worked examples ------------------------
check("te+en worked example: 2 spans, switch at word 2", () => {
  const r = tagStableSegment("రేపు వస్తాను, but I might be a little late.", EMPTY);
  assert.equal(r.spans.length, 2);
  assert.equal(r.spans[0].lang, "te");
  assert.equal(r.spans[1].lang, "en");
  assert.deepEqual(r.switchWordIndices, [2]);
  assert.equal(r.dominant, "en"); // en span is longer (7 words vs 2)
  assert.equal(r.codeSwitch, true);
  assert.equal(lidSettled(r), true);
});

check("hi+en: Kal meeting hai / but I won't… — switch at 3, no flip on 'meeting'", () => {
  const r = tagStableSegment("Kal meeting hai, but I won't be able to attend.", EMPTY);
  assert.equal(r.spans.length, 2);
  assert.equal(r.spans[0].lang, "hi");
  assert.equal(r.spans[1].lang, "en");
  assert.deepEqual(r.switchWordIndices, [3]);
  assert.equal(lidSettled(r), true);
});

// --- borrowed-word traps: no switch ------------------------------------
check("borrowed-word trap hi (Devanagari): 1 span, no switch", () => {
  const r = tagStableSegment("कल मीटिंग है, प्लीज़ स्लाइड्स भेज दो", EMPTY);
  assert.equal(r.spans.length, 1);
  assert.equal(r.spans[0].lang, "hi");
  assert.equal(r.codeSwitch, false);
  assert.equal(lidSettled(r), true);
});

check("borrowed-word trap hi (romanised): 'meeting' absorbed, no switch", () => {
  const r = tagStableSegment("Kal meeting hai", EMPTY);
  assert.equal(r.spans.length, 1);
  assert.equal(r.spans[0].lang, "hi");
  assert.equal(r.codeSwitch, false);
});

check("borrowed-word trap te: 1 span, no switch", () => {
  const r = tagStableSegment("రేపు మీటింగ్ ఉంది, ప్లీజ్ స్లైడ్స్ పంపించు", EMPTY);
  assert.equal(r.spans.length, 1);
  assert.equal(r.spans[0].lang, "te");
  assert.equal(r.codeSwitch, false);
});

// --- multi-switch + numbers/entities ------------------------------------
check("gu+en two switches: 3 spans at 3 and 5", () => {
  const r = tagStableSegment("કાલે મીટિંગ છે, please slides મોકલી દો", EMPTY);
  assert.equal(r.spans.length, 3);
  assert.deepEqual(r.spans.map((s) => s.lang), ["gu", "en", "gu"]);
  assert.deepEqual(r.switchWordIndices, [3, 5]);
});

check("numbers/times are neutral: '3 pm' starts no span", () => {
  const r = tagStableSegment("his flight is at 3 pm", EMPTY);
  assert.equal(r.spans.length, 1);
  assert.equal(r.spans[0].lang, "en");
  const r2 = tagStableSegment("రాహుల్ రేపు ఢిల్లీ నుండి ముంబై వెళ్తున్నాడు, his flight is at 3 pm", EMPTY);
  assert.equal(r2.spans.length, 2);
  assert.deepEqual(r2.switchWordIndices, [6]);
});

// --- hysteresis ----------------------------------------------------------
check("hysteresis: 1-word foreign run mid-segment is absorbed", () => {
  const r = tagStableSegment("राहुल file भेज दो", EMPTY);
  assert.equal(r.spans.length, 1);
  assert.equal(r.spans[0].lang, "hi");
});

check("hysteresis: high-confidence recogniser change overrides absorption", () => {
  const r = tagStableSegment("राहुल file भेज दो", {
    priorSegments: [],
    recogniserLangChange: { lang: "en", confidence: 0.9 },
  });
  assert.equal(r.spans.length, 3);
  assert.deepEqual(r.spans.map((s) => s.lang), ["hi", "en", "hi"]);
});

check("rolling context: known code-switcher still tags a clean switch", () => {
  const ctx = { priorSegments: [
    { dominant: "hi", codeSwitch: true, langs: ["hi", "en"] },
    { dominant: "te", codeSwitch: false, langs: ["te"] },
  ] };
  const r = tagStableSegment("రేపు వస్తాను, but I might be a little late.", ctx);
  assert.equal(r.spans.length, 2);
  assert.deepEqual(r.switchWordIndices, [2]);
});

// --- entities + borrowed words -------------------------------------------
check("entity check: all forms found -> rate 1; missing entity -> low-confidence", () => {
  const entities = [
    { text: "రాహుల్", forms: ["రాహుల్", "Rahul"] },
    { text: "ఢిల్లీ", forms: ["ఢిల్లీ", "Delhi"] },
    { text: "ముంబై", forms: ["ముంబై", "Mumbai"] },
    { text: "3 pm", forms: ["3 pm", "3pm", "3 p.m."] },
  ];
  const full = checkEntityPreservation(entities,
    "Rahul is going from Delhi to Mumbai tomorrow, his flight is at 3 pm");
  assert.equal(full.rate, 1);
  assert.equal(full.lowConfidence, false);
  const missing = checkEntityPreservation(entities,
    "Rahul is going from Delhi to Pune tomorrow, his flight is at 3 pm");
  assert.equal(missing.rate, 0.75);
  assert.equal(missing.lowConfidence, true);
  assert.equal(missing.checks.find((c) => c.entity === "ముంబై").found, false);
});

check("isBorrowedWord: seed word true; unseen word false without context", () => {
  assert.equal(isBorrowedWord("meeting", "en", EMPTY), true);
  assert.equal(isBorrowedWord("zebra", "en", EMPTY), false);
  assert.equal(isBorrowedWord("slides", "hi", EMPTY), true);
});

// --- S3 settled ------------------------------------------------------------
check("lidSettled: false only when a span is uncertain", () => {
  assert.equal(lidSettled(tagStableSegment("Kal meeting hai", EMPTY)), true);
  assert.equal(lidSettled({ spans: [{ text: "x", lang: "hi", confidence: 0.9, startWord: 0, endWord: 1, uncertain: true }], dominant: "hi", codeSwitch: false, switchWordIndices: [], lowConfidence: true, elapsedMs: 0 }), false);
});

// --- manifest lid rows: the bench's labelled set ---------------------------
const manifest = JSON.parse(readFileSync(join(ROOT, "v4-trials", "audio", "manifest.json"), "utf-8"));
const lidRows = manifest.lid ?? [];
assert.ok(lidRows.length >= 8, `expected >= 8 lid rows, got ${lidRows.length}`);
const timings = [];
let totalWords = 0, totalCorrect = 0, totalFalseSwitches = 0;
let totalSwitches = 0, totalSwitchesOk = 0, dominantOk = 0;
for (const row of lidRows) {
  const r = tagStableSegment(row.text, EMPTY);
  timings.push(r.elapsedMs);
  const s = scoreLid(r, row.expectedSpans, row.switchWordIndices);
  totalWords += s.wordsTotal;
  totalCorrect += s.wordsCorrect;
  totalFalseSwitches += s.falseSwitches;
  totalSwitches += s.switchesExpected;
  totalSwitchesOk += s.switchesWithin1Word;
  if (s.dominantCorrect) dominantOk++;
  console.log(`lid ${row.id}: spans=${r.spans.map((x) => x.lang).join("+")} ` +
    `perWord=${s.wordsCorrect}/${s.wordsTotal} ` +
    `switch ${s.switchesWithin1Word}/${s.switchesExpected} within ±1 ` +
    `falseSwitches=${s.falseSwitches} dominantOk=${s.dominantCorrect} ` +
    `elapsedMs=${r.elapsedMs}`);
  assert.equal(s.perWordAccuracy, 1, `${row.id}: per-word accuracy ${s.perWordAccuracy}`);
  assert.equal(s.switchesWithin1Word, s.switchesExpected, `${row.id}: switch missed`);
  assert.equal(s.falseSwitches, 0, `${row.id}: false switch`);
  assert.equal(s.dominantCorrect, true, `${row.id}: dominant wrong`);
}
check(`manifest lid rows: ${lidRows.length}/8 dominant correct, ` +
  `${totalSwitchesOk}/${totalSwitches} switches within ±1 word, ` +
  `${totalCorrect}/${totalWords} words, ${totalFalseSwitches} false switches`, () => {
  assert.equal(dominantOk, lidRows.length);
  assert.equal(totalSwitchesOk, totalSwitches);
  assert.equal(totalFalseSwitches, 0);
});

// --- budget: P50 30 ms / P95 60 ms -------------------------------------------
check("LID budget: P95 elapsedMs <= 60 ms on labelled rows", () => {
  const sorted = [...timings].sort((a, b) => a - b);
  const p50 = sorted[Math.floor((sorted.length - 1) / 2)];
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
  console.log(`LID timing over ${timings.length} rows: P50=${p50}ms P95=${p95}ms max=${sorted[sorted.length - 1]}ms`);
  assert.ok(p95 <= 60, `P95 ${p95}ms exceeds 60 ms budget`);
});

console.log(`\nV5 LID: ${passed} checks passed. ` +
  `Manifest lid: ${dominantOk}/${lidRows.length} dominant, ` +
  `${totalSwitchesOk}/${totalSwitches} switches ±1 word, ` +
  `${totalCorrect}/${totalWords} words, ${totalFalseSwitches} false switches.`);
