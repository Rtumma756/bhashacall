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
 * Normalisation for WER/CER (Dec 8, §16.7 gate 3 — mirrors
 * lib/v4-normalize.ts): lowercase (Latin only), strip
 * punctuation (.,!?;:"'"'।॥-), collapse whitespace, spelling
 * variants (हाँ/हां, हैलो/हेलो), \u200b strip, Telugu U+0C66
 * "౦"→"ం", and digits→words in the reference language
 * (standalone integers 0–20 + tens + 100). A leg returning "3"
 * for spoken "तीन" no longer counts as an error — digits↔words
 * are display, not meaning loss. Times ("3:00") stay digits: a
 * known residual artefact, not silently fixed.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const AUDIO = join(DIR, "audio");
const manifest = JSON.parse(readFileSync(join(AUDIO, "manifest.json"), "utf-8"));
const results = JSON.parse(readFileSync(join(DIR, "results-phase1.json"), "utf-8"));

const PUNCT = /[.,!?;:"'"'।॥…–—\-()[\]]/g;
/**
 * WER normalisation (Dec 8, §16.7 gate 3 — mirrors
 * lib/v4-normalize.ts, the source of truth; keep in sync).
 * The raw WER "failures" were artefacts: digits rendered as
 * digits ("3") vs words ("तीन"), spelling variants (हैलो/हेलो,
 * हाँ/हां), zero-width spaces in FLEURS references, and Telugu
 * U+0C66 DIGIT ZERO "౦" where anusvara "ం" belongs (te-02, 7×).
 * Standalone integers 0–20 + tens + 100 are expanded to words in
 * the reference language; times ("3:00"), decimals and other
 * numbers stay digits on both sides (a known residual artefact,
 * documented in the report — not silently fixed).
 */
const NUMBER_WORDS = {
  hi: { 0: "शून्य", 1: "एक", 2: "दो", 3: "तीन", 4: "चार", 5: "पाँच", 6: "छह", 7: "सात", 8: "आठ", 9: "नौ", 10: "दस", 11: "ग्यारह", 12: "बारह", 13: "तेरह", 14: "चौदह", 15: "पंद्रह", 16: "सोलह", 17: "सत्रह", 18: "अठारह", 19: "उन्नीस", 20: "बीस", 30: "तीस", 40: "चालीस", 50: "पचास", 60: "साठ", 70: "सत्तर", 80: "अस्सी", 90: "नब्बे", 100: "सौ" },
  te: { 0: "సున్నా", 1: "ఒకటి", 2: "రెండు", 3: "మూడు", 4: "నాలుగు", 5: "ఐదు", 6: "ఆరు", 7: "ఏడు", 8: "ఎనిమిది", 9: "తొమ్మిది", 10: "పది", 11: "పదకొండు", 12: "పన్నెండు", 13: "పదమూడు", 14: "పద్నాలుగు", 15: "పదిహేను", 16: "పదహారు", 17: "పదిహేడు", 18: "పద్దెనిమిది", 19: "పందొమ్మిది", 20: "ఇరవై", 30: "ముప్పై", 40: "నలభై", 50: "యాభై", 60: "అరవై", 70: "డెబ్బై", 80: "ఎనభై", 90: "తొంభై", 100: "వంద" },
  gu: { 0: "શૂન્ય", 1: "એક", 2: "બે", 3: "ત્રણ", 4: "ચાર", 5: "પાંચ", 6: "છ", 7: "સાત", 8: "આઠ", 9: "નવ", 10: "દસ", 11: "અગિયાર", 12: "બાર", 13: "તેર", 14: "ચૌદ", 15: "પંદર", 16: "સોળ", 17: "સત્તર", 18: "અઢાર", 19: "ઓગણીસ", 20: "વીસ", 30: "ત્રીસ", 40: "ચાલીસ", 50: "પચાસ", 60: "સાઠ", 70: "સિત્તેર", 80: "એંસી", 90: "નેવું", 100: "સો" },
  en: { 0: "zero", 1: "one", 2: "two", 3: "three", 4: "four", 5: "five", 6: "six", 7: "seven", 8: "eight", 9: "nine", 10: "ten", 11: "eleven", 12: "twelve", 13: "thirteen", 14: "fourteen", 15: "fifteen", 16: "sixteen", 17: "seventeen", 18: "eighteen", 19: "nineteen", 20: "twenty", 30: "thirty", 40: "forty", 50: "fifty", 60: "sixty", 70: "seventy", 80: "eighty", 90: "ninety", 100: "one hundred" },
};
const SCRIPT_DIGITS = {
  "०": "0", "१": "1", "२": "2", "३": "3", "४": "4", "५": "5", "६": "6", "७": "7", "८": "8", "९": "9",
  "౦": "0", "౧": "1", "౨": "2", "౩": "3", "౪": "4", "౫": "5", "౬": "6", "౭": "7", "౮": "8", "౯": "9",
  "૦": "0", "૧": "1", "૨": "2", "૩": "3", "૪": "4", "૫": "5", "૬": "6", "૭": "7", "૮": "8", "૯": "9",
};
function normalizeSpelling(s) {
  return (s ?? "")
    .replace(/[\u200b\u200c\u200d\ufeff]/g, "")
    .replace(/[ँ]/g, "ं")
    .replace(/हैलो/g, "हेलो")
    // Context-aware (mirrors lib/v4-normalize.ts): ౦→ం only
    // touching a Telugu letter (the anusvara typo); a standalone
    // ౦ stays a digit. A global digit fold before this step
    // would corrupt the typo to "0" — order matters.
    .replace(/([\u0c00-\u0c7f])\u0c66/g, "$1\u0c02")
    .replace(/\u0c66([\u0c00-\u0c7f])/g, "\u0c02$1");
}
function norm(s, lang = "en") {
  const table = NUMBER_WORDS[lang] ?? NUMBER_WORDS.en;
  // Spelling first, then per-token digit conversion (whole-token
  // match, so digits inside words never convert).
  const spelled = normalizeSpelling(s ?? "");
  const words = spelled
    .split(/\s+/)
    .map((tok) => {
      const m = tok.match(/^([०-९౦-౯૦-૯0-9]+)([.,!?:;%\)\]]*)$/);
      if (!m) return tok;
      const ascii = m[1].replace(/[०-९౦-౯૦-૯]/g, (ch) => SCRIPT_DIGITS[ch] ?? ch);
      const w = table[Number(ascii)];
      return w !== undefined ? w + m[2] : tok;
    })
    .join(" ");
  return words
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
function wer(ref, hyp, lang = "en") {
  const r = norm(ref, lang).split(" ").filter(Boolean);
  const h = norm(hyp, lang).split(" ").filter(Boolean);
  if (r.length === 0) return h.length === 0 ? 0 : 1;
  return lev(r, h) / r.length;
}
function cer(ref, hyp, lang = "en") {
  const r = norm(ref, lang).replace(/\s+/g, "");
  const h = norm(hyp, lang).replace(/\s+/g, "");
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
      wers.push(wer(ref.reference, text, lang));
      if (lang === "te" || lang === "gu") cers.push(cer(ref.reference, text, lang));
      // audio-end -> final: live leg reports it directly; other
      // legs report whole-call ms (upload + inference) — kept
      // separate, labelled roundtrip.
      // §16.4 FIX: p95/median over NON-NULL audioEndToFinalMs
      // only — a null used to fall back to the row's wall-clock
      // ms, inflating live/gu p95 to 14,633 ms on one null row.
      // A live row with no measurement contributes nothing.
      if (leg === "live") {
        if (typeof r.body?.audioEndToFinalMs === "number") lat.push(r.body.audioEndToFinalMs);
      } else lat.push(r.ms);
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
      out.stt[`${leg}/${lang}-8k`] = { n: rows.length, http: r.http, wer: +wer(ref.reference, text, lang).toFixed(3) };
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
