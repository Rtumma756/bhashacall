#!/usr/bin/env node
/**
 * JTCE evaluation seed runner (Jan 1, 2027). Offline by default:
 * validates eval/jtce-scenarios.json (24 core + 12 directed pairs,
 * meaning battery negation/numbers/names) and scores the reference
 * translations as a harness self-check. Score real model outputs:
 *   node scripts/jtce-eval.mjs --results results.json
 * where results.json maps scenario/sample id -> output text.
 * Sample ids: core ids as-is; pair samples "en>hi:negation" etc.
 * Checks: non-empty (silence scenario must stay empty), mustContain
 * tokens, target script present (Devanagari/Gujarati/Telugu/Latin).
 * This is a seed harness, not a live-model benchmark and not 570.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = {
  hi: /[\u0900-\u097F]/, gu: /[\u0A80-\u0AFF]/,
  te: /[\u0C00-\u0C7F]/, en: /[A-Za-z]/,
};
export function scoreOutput({ to, source, mustContain = [] }, output) {
  const out = String(output ?? "").trim();
  const reasons = [];
  if (!String(source ?? "").trim()) {
    if (out) reasons.push("silence produced text");
    return { pass: reasons.length === 0, reasons };
  }
  if (!out) reasons.push("empty output");
  for (const token of mustContain)
    if (!out.includes(token)) reasons.push(`missing "${token}"`);
  if (out && SCRIPT[to] && !SCRIPT[to].test(out))
    reasons.push(`no ${to} script`);
  return { pass: reasons.length === 0, reasons };
}
export function flattenScenarios(doc) {
  const rows = doc.core.map((c) => ({ id: c.id, ...c }));
  for (const pair of doc.pairs)
    for (const s of pair.samples)
      rows.push({ id: `${pair.from}>${pair.to}:${s.category}`,
        from: pair.from, to: pair.to, ...s });
  return rows;
}
export function scoreAll(doc, outputs) {
  const rows = flattenScenarios(doc).map((row) => ({
    id: row.id, ...scoreOutput(row, outputs[row.id] ?? ""),
  }));
  return { rows, passed: rows.filter((r) => r.pass).length, total: rows.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const doc = JSON.parse(readFileSync(join(root, "eval/jtce-scenarios.json"), "utf8"));
  const idx = process.argv.indexOf("--results");
  const outputs = idx >= 0
    ? JSON.parse(readFileSync(process.argv[idx + 1], "utf8"))
    : Object.fromEntries(flattenScenarios(doc).map((r) => [r.id, r.reference]));
  const { rows, passed, total } = scoreAll(doc, outputs);
  for (const r of rows) if (!r.pass) console.log(`FAIL ${r.id}: ${r.reasons.join(", ")}`);
  console.log(`jtce-eval ${idx >= 0 ? "results" : "reference self-check"}: ${passed}/${total} pass`
    + ` (core ${doc.core.length}, pairs ${doc.pairs.length})`);
  process.exit(passed === total ? 0 : 1);
}
