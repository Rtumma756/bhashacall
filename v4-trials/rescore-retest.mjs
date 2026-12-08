#!/usr/bin/env node
/**
 * JusTalk V5 Phase 3 (Worker B) — recompute the Dec 8 RETEST baseline
 * with the Phase 3 scorer (score.mjs: de-join + raw WER alongside +
 * standard median + nearest-rank P95, n alongside every P95).
 *
 * Reads v4-trials/bench-results-2026-12-08-tetegu-retest.json (row
 * level) + audio/manifest.json. NO provider calls, no network.
 * Writes v4-trials/retest-rescored-phase3.json and prints a table.
 *
 * Subset rule (audit §4 intro, kept for comparability): Live hi/en
 * and OpenRouter hi/en figures exclude the -8k probe rows and the
 * wer:null silence rows. Live "ms" is audioEndToFinal (non-null
 * values only — §16.4 fix); OpenRouter "ms" is roundtrip.
 *
 * Usage: node v4-trials/rescore-retest.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { wer, rawWer, cer, median, p95, norm, lev } from "./score.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(DIR, "audio", "manifest.json"), "utf-8"));
const retest = JSON.parse(
  readFileSync(join(DIR, "bench-results-2026-12-08-tetegu-retest.json"), "utf-8"),
);
const refById = Object.fromEntries(
  [...manifest.stt, ...manifest.silence].map((i) => [i.id, i]),
);
const oldSummary = retest.summary ?? {};
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const r3 = (x) => (x === null || x === undefined ? null : +x.toFixed(3));

const out = {
  source: "bench-results-2026-12-08-tetegu-retest.json",
  started: retest.started,
  finished: retest.finished,
  status: retest.status,
  conventions: {
    median: "standard median (mean of the two middle values for even n)",
    p95: "nearest-rank (ceil(0.95*n)th smallest value, 1-indexed)",
    meanWer: "ex-artefacts (normalised + de-join)",
    meanRawWer: "raw (no normalisation) — always alongside meanWer",
    subset: "excludes -8k probe rows and silence rows (audit section 4 rule)",
  },
  stt: {},
  notes: [],
};

for (const leg of ["openrouter", "live", "live-pinned"]) {
  for (const lang of ["hi", "en", "te", "gu"]) {
    const rows = retest.stt.filter((r) => {
      const ref = refById[r.item];
      return r.leg === leg && ref && ref.lang === lang &&
        !r.item.includes("silence") && !r.item.includes("-sil") && !r.item.includes("-8k");
    });
    const ok = rows.filter((r) => r.http === 200);
    const wers = [], rawWers = [], noDejoinWers = [], cers = [], lat = [], ttft = [];
    const perRow = [];
    for (const r of ok) {
      const ref = refById[r.item];
      const text = leg === "live" || leg === "live-pinned"
        ? (r.body?.finalText ?? "")
        : (r.body?.text ?? "");
      const w = wer(ref.reference, text, lang);
      const rw = rawWer(ref.reference, text);
      // Attribution: the same rows scored with the current
      // normalisation but WITHOUT de-join. (stored row.wer - noDejoin)
      // = the RETEST page's stale normalisation; (noDejoin - wer) =
      // the de-join effect. See the Phase 3 report §F-7.
      const nd = (() => {
        const a = norm(ref.reference, lang).split(" ").filter(Boolean);
        const b = norm(text, lang).split(" ").filter(Boolean);
        return a.length === 0 ? (b.length === 0 ? 0 : 1) : lev(a, b) / a.length;
      })();
      wers.push(w);
      rawWers.push(rw);
      noDejoinWers.push(nd);
      if (lang === "te" || lang === "gu") cers.push(cer(ref.reference, text, lang));
      perRow.push({ item: r.item, wer: r3(w), rawWer: r3(rw), werNoDejoin: r3(nd), storedRowWer: r.wer ?? null, text: text.slice(0, 80) });
      if (leg === "live" || leg === "live-pinned") {
        if (typeof r.body?.audioEndToFinalMs === "number") lat.push(r.body.audioEndToFinalMs);
        if (typeof r.body?.timeToFirstPartialMs === "number") ttft.push(r.body.timeToFirstPartialMs);
      } else lat.push(r.ms);
    }
    const key = `${leg}/${lang}`;
    const old = oldSummary.stt?.[key] ?? {};
    out.stt[key] = {
      n: rows.length,
      ok: ok.length,
      http: [...new Set(rows.map((r) => r.http))],
      meanWer: r3(mean(wers)),
      meanRawWer: r3(mean(rawWers)),
      // Same rows, current normalisation, no de-join — the middle
      // step of the attribution (stored -> noDejoin -> wer).
      meanWerNoDejoin: r3(mean(noDejoinWers)),
      meanCer: cers.length ? r3(mean(cers)) : null,
      medianMs: median(lat),
      p95Ms: p95(lat),
      medianTtftMs: ttft.length ? median(ttft) : null,
      latencyKind: leg === "openrouter" ? "roundtrip" : "audioEndToFinal",
      // Old-summary values (pre-Phase 3 conventions) for the delta.
      oldSummaryMeanWer: old.meanWer ?? null,
      oldSummaryMedianMs: old.medianMs ?? null,
      oldSummaryP95Ms: old.p95Ms ?? null,
      perRow,
    };
    // Ex-te-02 subsets (audit headline: te-02 is a reference artefact).
    if ((lang === "te" || lang === "gu") && ok.length) {
      const sub = perRow.filter((r) => r.item !== "fleurs-te-02" && r.item !== "fleurs-gu-02");
      const subWer = ok.filter((r) => r.item !== "fleurs-te-02" && r.item !== "fleurs-gu-02")
        .map((r) => {
          const ref = refById[r.item];
          const text = leg === "live" || leg === "live-pinned"
            ? (r.body?.finalText ?? "") : (r.body?.text ?? "");
          return wer(ref.reference, text, lang);
        });
      out.stt[key].exTe02 = {
        n: sub.length,
        meanWer: r3(mean(subWer)),
        note: "te-02 (and gu-02, same shape) excluded — FLEURS reference artefact",
      };
    }
  }
}

// Translation latency, same conventions.
out.translateLatency = {};
for (const arm of ["A", "B", "D"]) {
  const rows = retest.translate.filter((r) => r.arm === arm && r.http === 200);
  const old = oldSummary.translateLatency?.[arm] ?? {};
  out.translateLatency[arm] = {
    n: rows.length,
    medianMs: median(rows.map((r) => r.ms)),
    p95Ms: p95(rows.map((r) => r.ms)),
    errors: retest.translate.filter((r) => r.arm === arm && r.http !== 200).length,
    oldSummaryMedianMs: old.medianMs ?? null,
    oldSummaryP95Ms: old.p95Ms ?? null,
  };
}
out.usage = oldSummary.usage ?? null;

writeFileSync(join(DIR, "retest-rescored-phase3.json"), JSON.stringify(out, null, 2));

// --- human table -------------------------------------------------------
console.log("RETEST recomputed with Phase 3 scorer (standard median, nearest-rank P95)");
console.log("source:", out.source, retest.started, "->", retest.finished);
console.log("leg/lang           n  ok  meanWer  meanRawWer  meanCer  medMs  p95Ms  medTTFT | old meanWer/med/p95");
for (const [k, v] of Object.entries(out.stt)) {
  const pad = (x, n) => String(x ?? "—").padStart(n);
  console.log(
    `${k.padEnd(17)} ${pad(v.n, 2)} ${pad(v.ok, 3)}  ${pad(v.meanWer, 7)}  ${pad(v.meanRawWer, 9)}  ${pad(v.meanCer, 7)}  ${pad(v.medianMs, 6)} ${pad(v.p95Ms, 6)}  ${pad(v.medianTtftMs, 6)} | ${v.oldSummaryMeanWer} / ${v.oldSummaryMedianMs} / ${v.oldSummaryP95Ms}` +
    (v.exTe02 ? `  | ex-te-02 n=${v.exTe02.n} meanWer=${v.exTe02.meanWer}` : ""),
  );
}
console.log("arm  n  medianMs  p95Ms  errors | old median/p95");
for (const [k, v] of Object.entries(out.translateLatency)) {
  console.log(`${k.padEnd(4)} ${v.n}  ${v.medianMs}  ${v.p95Ms}  ${v.errors} | ${v.oldSummaryMedianMs} / ${v.oldSummaryP95Ms}`);
}
console.log("\nwrote v4-trials/retest-rescored-phase3.json");
