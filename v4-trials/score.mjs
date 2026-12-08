#!/usr/bin/env node
/**
 * JusTalk V4 trials — Phase 1 scorer (Dec 8, 2026).
 * Reads v4-trials/results-phase1.json + audio/manifest.json and
 * prints per-leg, per-language tables: WER (CER for te/gu),
 * audio-end -> final latency (median + p95), time-to-first-partial
 * (live leg only), hallucination counts on silence, and
 * translation-arm latency. Meaning scores (0-2) are scored by
 * hand from the transcripts in the report — this script does the
 * arithmetic, not the judgement.
 *
 * Normalisation for WER/CER: lowercase (Latin only), strip
 * punctuation (.,!?;:"'"'।॥-), collapse whitespace. Numbers
 * stay as written — a leg returning "3" for spoken "तीन" counts
 * as an error and is flagged in the report.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const AUDIO = join(DIR, "audio");
const manifest = JSON.parse(readFileSync(join(AUDIO, "manifest.json"), "utf-8"));
const results = JSON.parse(readFileSync(join(DIR, "results-phase1.json"), "utf-8"));

const PUNCT = /[.,!?;:"'"'।॥…–—\-()[\]]/g;
function norm(s) {
  return (s ?? "")
    .replace(PUNCT, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
function lev(a, b) {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}
function wer(ref, hyp) {
  const r = norm(ref).split(" ").filter(Boolean);
  const h = norm(hyp).split(" ").filter(Boolean);
  if (r.length === 0) return h.length === 0 ? 0 : 1;
  return lev(r, h) / r.length;
}
function cer(ref, hyp) {
  const r = norm(ref).replace(/\s+/g, "");
  const h = norm(hyp).replace(/\s+/g, "");
  if (r.length === 0) return h.length === 0 ? 0 : 1;
  return lev([...r], [...h]) / [...r].length;
}
function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function p95(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
}

const refById = Object.fromEntries(
  [...manifest.stt, ...manifest.silence].map((i) => [i.id, i]),
);

// --- STT tables ---------------------------------------------------
const legs = ["groq", "gemini", "openrouter", "live"];
const out = { stt: {}, silence: {}, translateLatency: {}, usage: {} };
for (const leg of legs) {
  for (const lang of ["hi", "en", "te", "gu"]) {
    const rows = results.stt.filter((r) => {
      const ref = refById[r.item];
      return r.leg === leg && ref && ref.lang === lang && !r.item.includes("silence") && !r.item.includes("-sil") && !r.item.includes("-8k");
    });
    const ok = rows.filter((r) => r.http === 200);
    const wers = [], cers = [], lat = [], ttft = [];
    for (const r of ok) {
      const ref = refById[r.item];
      const text = leg === "live" ? (r.body?.finalText ?? "") : (r.body?.text ?? "");
      wers.push(wer(ref.reference, text));
      if (lang === "te" || lang === "gu") cers.push(cer(ref.reference, text));
      // audio-end -> final: live leg reports it directly; other
      // legs report whole-call ms (upload + inference) — kept
      // separate, labelled roundtrip.
      if (leg === "live" && typeof r.body?.audioEndToFinalMs === "number") lat.push(r.body.audioEndToFinalMs);
      else lat.push(r.ms);
      if (leg === "live" && typeof r.body?.timeToFirstPartialMs === "number") ttft.push(r.body.timeToFirstPartialMs);
    }
    const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
    out.stt[`${leg}/${lang}`] = {
      n: rows.length,
      ok: ok.length,
      http: [...new Set(rows.map((r) => r.http))],
      meanWer: mean(wers) === null ? null : +mean(wers).toFixed(3),
      meanCer: cers.length ? +mean(cers).toFixed(3) : null,
      medianMs: median(lat),
      p95Ms: p95(lat),
      medianTtftMs: ttft.length ? median(ttft) : null,
      latencyKind: leg === "live" ? "audioEndToFinal" : "roundtrip",
    };
  }
}

// Silence / endpointing probes
for (const item of manifest.silence) {
  for (const r of results.stt.filter((x) => x.item === item.id)) {
    const text = r.leg === "live" ? (r.body?.finalText ?? "") : (r.body?.text ?? "");
    out.silence[`${r.leg}/${item.id}`] = {
      http: r.http,
      text: (text ?? "").slice(0, 120),
      hallucinated: r.http === 200 && norm(text).length > 0,
    };
  }
}
for (const item of manifest.stt.filter((i) => i.id.includes("-sil"))) {
  for (const r of results.stt.filter((x) => x.item === item.id)) {
    const text = r.leg === "live" ? (r.body?.finalText ?? "") : (r.body?.text ?? "");
    out.silence[`${r.leg}/${item.id}`] = { http: r.http, text: (text ?? "").slice(0, 120) };
  }
}
// 8kHz degraded-audio items
for (const lang of ["hi", "en"]) {
  for (const leg of legs) {
    const rows = results.stt.filter((r) => r.leg === leg && r.item.includes("-8k") && refById[r.item]?.lang === lang);
    for (const r of rows) {
      const ref = refById[r.item];
      const text = leg === "live" ? (r.body?.finalText ?? "") : (r.body?.text ?? "");
      out.stt[`${leg}/${lang}-8k`] = { n: rows.length, http: r.http, wer: +wer(ref.reference, text).toFixed(3) };
    }
  }
}

// --- Translation latency ------------------------------------------
for (const arm of ["A", "B", "D", "chain"]) {
  const rows = results.translate.filter((r) => r.arm === arm && r.http === 200);
  out.translateLatency[arm] = {
    n: rows.length,
    medianMs: median(rows.map((r) => r.ms)),
    p95Ms: p95(rows.map((r) => r.ms)),
    errors: results.translate.filter((r) => r.arm === arm && r.http !== 200).length,
  };
}

// --- Usage counts --------------------------------------------------
const usage = {};
for (const r of results.stt) {
  const k = `${r.leg}:${r.http}`;
  usage[k] = (usage[k] ?? 0) + 1;
  if (r.body?.usage) {
    usage[`${r.leg}:promptTokens`] = (usage[`${r.leg}:promptTokens`] ?? 0) + (r.body.usage.promptTokens ?? 0);
    usage[`${r.leg}:completionTokens`] = (usage[`${r.leg}:completionTokens`] ?? 0) + (r.body.usage.completionTokens ?? 0);
  }
}
for (const r of results.translate) {
  const k = `arm${r.arm}:${r.http}`;
  usage[k] = (usage[k] ?? 0) + 1;
  if (r.body?.usage) {
    usage[`arm${r.arm}:promptTokens`] = (usage[`arm${r.arm}:promptTokens`] ?? 0) + (r.body.usage.promptTokens ?? 0);
    usage[`arm${r.arm}:completionTokens`] = (usage[`arm${r.arm}:completionTokens`] ?? 0) + (r.body.usage.completionTokens ?? 0);
  }
}
out.usage = usage;

console.log(JSON.stringify(out, null, 2));
writeFileSync(join(DIR, "results-phase1-scored.json"), JSON.stringify(out, null, 2));
