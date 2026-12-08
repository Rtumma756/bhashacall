/**
 * v4-normalize.ts — JusTalk V4 (Dec 8, 2026, branch
 * justalk-v4-trial ONLY). Display + WER normalisation for the
 * V4 engine and the trial scorer (V4-TRIAL-REPORT §16.7 gate 3).
 *
 * The bench proved the raw WER "failures" on Hindi were artefacts,
 * not model errors: digits rendered as digits ("3") vs words
 * ("तीन"), spelling variants (हैलो/हेलो, हाँ/हां), zero-width
 * spaces in the FLEURS references, and Telugu U+0C66 DIGIT ZERO
 * "౦" written where anusvara "ం" belongs (te-02, 7×). Digits↔words
 * are DISPLAY, not meaning loss: the engine shows words in the
 * transcript (the user reads "तीन बजे", not "3 बजे") and scores
 * against the same normalisation, while the translation leg always
 * receives the raw heard text.
 *
 * Pure: no Next.js, no env reads, no DOM — unit-tested in node
 * (tests/unit/v4-engine.test.mjs). The trial scorer
 * (v4-trials/score.mjs) and the bench page (public/v4-bench.html)
 * duplicate this logic in plain JS; this module is the source of
 * truth — keep the three in sync when the tables change.
 */
import type { Lang } from "./peer";

/** Words for 0–20 + multiples of 10, per language. Standalone
 * integer tokens in this range are rendered as words; anything
 * else (21–99 non-tens, times like "3:00", decimals, years)
 * stays digits — a display gap, not a meaning loss, and the
 * scorer documents it the same way. */
const NUMBER_WORDS: Record<Lang, Record<number, string>> = {
  hi: {
    0: "शून्य", 1: "एक", 2: "दो", 3: "तीन", 4: "चार", 5: "पाँच",
    6: "छह", 7: "सात", 8: "आठ", 9: "नौ", 10: "दस", 11: "ग्यारह",
    12: "बारह", 13: "तेरह", 14: "चौदह", 15: "पंद्रह", 16: "सोलह",
    17: "सत्रह", 18: "अठारह", 19: "उन्नीस", 20: "बीस", 30: "तीस",
    40: "चालीस", 50: "पचास", 60: "साठ", 70: "सत्तर", 80: "अस्सी",
    90: "नब्बे", 100: "सौ",
  },
  te: {
    0: "సున్నా", 1: "ఒకటి", 2: "రెండు", 3: "మూడు", 4: "నాలుగు",
    5: "ఐదు", 6: "ఆరు", 7: "ఏడు", 8: "ఎనిమిది", 9: "తొమ్మిది",
    10: "పది", 11: "పదకొండు", 12: "పన్నెండు", 13: "పదమూడు",
    14: "పద్నాలుగు", 15: "పదిహేను", 16: "పదహారు", 17: "పదిహేడు",
    18: "పద్దెనిమిది", 19: "పందొమ్మిది", 20: "ఇరవై", 30: "ముప్పై",
    40: "నలభై", 50: "యాభై", 60: "అరవై", 70: "డెబ్బై",
    80: "ఎనభై", 90: "తొంభై", 100: "వంద",
  },
  gu: {
    0: "શૂન્ય", 1: "એક", 2: "બે", 3: "ત્રણ", 4: "ચાર", 5: "પાંચ",
    6: "છ", 7: "સાત", 8: "આઠ", 9: "નવ", 10: "દસ", 11: "અગિયાર",
    12: "બાર", 13: "તેર", 14: "ચૌદ", 15: "પંદર", 16: "સોળ",
    17: "સત્તર", 18: "અઢાર", 19: "ઓગણીસ", 20: "વીસ", 30: "ત્રીસ",
    40: "ચાલીસ", 50: "પચાસ", 60: "સાઠ", 70: "સિત્તેર", 80: "એંસી",
    90: "નેવું", 100: "સો",
  },
  en: {
    0: "zero", 1: "one", 2: "two", 3: "three", 4: "four", 5: "five",
    6: "six", 7: "seven", 8: "eight", 9: "nine", 10: "ten",
    11: "eleven", 12: "twelve", 13: "thirteen", 14: "fourteen",
    15: "fifteen", 16: "sixteen", 17: "seventeen", 18: "eighteen",
    19: "nineteen", 20: "twenty", 30: "thirty", 40: "forty",
    50: "fifty", 60: "sixty", 70: "seventy", 80: "eighty",
    90: "ninety", 100: "one hundred",
  },
};

/** Devanagari / Telugu / Gujarati digits → ASCII digits, so one
 * table covers every script the legs render. */
const SCRIPT_DIGITS: Record<string, string> = {
  "०": "0", "१": "1", "२": "2", "३": "3", "४": "4",
  "५": "5", "६": "6", "७": "7", "८": "8", "९": "9",
  "౦": "0", "౧": "1", "౨": "2", "౩": "3", "౪": "4",
  "౫": "5", "౬": "6", "౭": "7", "౮": "8", "౯": "9",
  "૦": "0", "૧": "1", "૨": "2", "૩": "3", "૪": "4",
  "૫": "5", "૬": "6", "૭": "7", "૮": "8", "૯": "9",
};

function asciiDigits(s: string): string {
  return s.replace(/[०-९౦-౯૦-૯]/g, (ch) => SCRIPT_DIGITS[ch] ?? ch);
}

/**
 * Spelling-variant normalisation (WER + display): chandrabindu
 * vs anusvara (हाँ/हां — U+0901 vs U+0902, same sound), the
 * हैलो/हेलो vowel-length pair, Telugu U+0C66 "౦" (DIGIT ZERO)
 * where anusvara "ం" (U+0C02) belongs — the te-02 reference
 * artefact (§16.2) — and zero-width / format characters the
 * FLEURS references carry (gu-01's \u200b). Applied before any
 * comparison, so a leg is never charged for the reference's
 * spelling.
 *
 * The ౦→ం fix is CONTEXT-AWARE, not blanket: it fires only when
 * the ౦ touches a Telugu letter (the anusvara typo sits inside a
 * word, e.g. "చేస్తా౦" → "చేస్తాం"). A STANDALONE ౦ token stays
 * a digit — it is a real zero ("సున్నా" via digitTokenToWords),
 * and a blanket replace would have corrupted it to "ం" (and a
 * global digit fold before this step would have corrupted the
 * word-internal typo to "0" instead — the order matters).
 */
export function normalizeSpelling(s: string): string {
  return (s ?? "")
    .replace(/[\u200b\u200c\u200d\ufeff]/g, "")
    .replace(/[\u0901]/g, "\u0902")
    .replace(/हैलो/g, "हेलो")
    .replace(/([\u0c00-\u0c7f])\u0c66/g, "$1\u0c02")
    .replace(/\u0c66([\u0c00-\u0c7f])/g, "\u0c02$1");
}

/** Word for a standalone integer token in `lang`, or null when
 * the number is outside the table (stays digits). */
export function digitTokenToWords(token: string, lang: Lang): string | null {
  const ascii = asciiDigits(token);
  if (!/^\d+$/.test(ascii)) return null;
  const n = Number(ascii);
  if (!Number.isSafeInteger(n)) return null;
  return NUMBER_WORDS[lang][n] ?? null;
}

/**
 * Display normalisation: spelling variants + standalone digit
 * tokens rendered as words in `lang`. The transcript shows
 * "तीन बजे" for heard "3 बजे". Times ("3:00"), decimals and
 * out-of-table numbers keep their digits — documented, not
 * hidden: a digit on screen is never a wrong word.
 */
export function normalizeDisplayText(text: string, lang: Lang): string {
  const spelled = normalizeSpelling(text);
  return spelled
    .split(/(\s+)/)
    .map((tok) => {
      if (/^\s+$/.test(tok) || tok === "") return tok;
      // A trailing punctuation mark rides the token ("3," / "20%.").
      const m = tok.match(/^([०-९౦-౯૦-૯0-9]+)([.,!?:;%\)\]]*)$/);
      if (!m) return tok;
      const words = digitTokenToWords(m[1], lang);
      return words ? words + m[2] : tok;
    })
    .join("");
}

const PUNCT = /[.,!?;:"'"'।॥…–—\-()[\]]/g;

/**
 * WER/CER normalisation: spelling variants, digits→words in the
 * reference language, punctuation stripped, whitespace collapsed,
 * Latin lowercased. `lang` is the reference item's language —
 * the scorer passes it per row. A digit token outside the table
 * stays a digit on both sides, so "20%" vs "बीस प्रतिशत" still
 * scores as an error only where the words genuinely differ.
 */
export function normalizeForWer(text: string, lang: Lang): string {
  // Spelling FIRST, then per-token digit conversion: a global
  // digit fold before this step would turn the word-internal
  // ౦ typo into "0" instead of letting normalizeSpelling fix
  // it to "ం" (see above). Tokens are matched whole, so digits
  // inside words never convert.
  const spelled = normalizeSpelling(text ?? "");
  const words = spelled
    .split(/\s+/)
    .map((tok) => {
      const m = tok.match(/^([०-९౦-౯૦-૯0-9]+)([.,!?:;%\)\]]*)$/);
      if (!m) return tok;
      return digitTokenToWords(m[1], lang) ?? tok;
    })
    .join(" ");
  return words.replace(PUNCT, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Compare two transcripts for "the same turn" (te disagreement
 * resolution, dedup): spelling + digit normalisation, case and
 * spacing ignored. */
export function sameTurnText(a: string, b: string, lang: Lang): boolean {
  return normalizeForWer(a, lang) === normalizeForWer(b, lang);
}
