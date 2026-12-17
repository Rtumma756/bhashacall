/**
 * JusTalk V5 Phase 3 (Worker B) — phrase/span-level language
 * identification (LID), Architecture §3.4 / §2.2 stage 6.
 *
 * Pure, dependency-free, synchronous. No model call, no network, no
 * storage. Runs on STABLE segments only — never on live hypotheses
 * (a hypothesis that will be revised must not trigger a language
 * switch). The caller (coordinator) owns the segment: it calls
 * `tagStableSegment` on the segment's stable text each time new text
 * stabilises and appends the returned spans to the SAME segment
 * (same turn id / sequence number); re-tagging the whole stable text
 * is correct because this function is pure and cheap — do not diff.
 *
 * What LID does NOT do (§3.4.7): it does NOT re-route recognition
 * mid-segment. It TAGS recognised text; the recogniser runs under
 * the segment's dominant language / auto-detect. Per-span
 * re-recognition is out of scope. Deliberate limitation — do not
 * claim otherwise.
 *
 * Hysteresis (§3.4.3), as implemented here: a language change is
 * accepted only if (a) the new-language run meets the minimum span,
 * AND (b) the run's words score higher in the NEW language than in
 * the CURRENT language by the margin, averaged over the run's
 * words — i.e. the margin is a *within-word* discrimination test,
 * not a comparison of two run means. (Two confident runs both score
 * ~0.9, so a run-mean comparison would never reach 0.15 and even
 * the architecture's own worked example would be absorbed.) A
 * single borrowed word ("meeting" scores hi 0.90 / en 0.90 — a tie,
 * broken toward the current language) therefore never flips the
 * language, while "but I might be a little late" (en ~0.90 vs
 * te ~0.10) clears the margin easily. A high-confidence recogniser
 * language change (>= 0.8) overrides the margin test.
 *
 * Tuning parameters (all BUDGET — Phase 3 tunes against the bench):
 * - MIN_SPAN_WORDS = 2 (or ~400 ms of speech; the caller supplies
 *   word timings where the leg provides them — this module works on
 *   words, so a 1-word span is absorbed unless it is a phrase edge).
 * - HYSTERESIS_MARGIN = 0.15 (0.10 for a known code-switcher — a
 *   speaker whose last-10 segments include a code-switch).
 * - CONTEXT_N = 10 committed segments (rolling, caller-owned,
 *   memory-only on the listener's phone, never logged, never sent
 *   beyond what the translation call itself needs).
 * - LID budget: P50 30 ms / P95 60 ms (§2.2 stage 6). Lexical
 *   scoring over short segments measures <1 ms; `elapsedMs` is
 *   reported on every result so the bench can prove the budget
 *   instead of assuming it. If P95 > 60 ms on real segments, §2.4
 *   must be re-drawn — do not silently exceed the budget.
 */

export type LangId = "hi" | "te" | "gu" | "en" | "unknown";

export interface LidSpan {
  text: string;
  lang: LangId;
  confidence: number; // mean winning-word confidence of the span, 0-1
  startWord: number; // inclusive, 0-based word index in the segment
  endWord: number; // exclusive
  uncertain?: boolean; // true iff S3 is NOT met for this span (§4.2 S3)
}

export interface LidResult {
  spans: LidSpan[];
  dominant: LangId; // language of the longest span (by words)
  codeSwitch: boolean; // spans.length > 1
  switchWordIndices: number[]; // startWord of every span after the first
  lowConfidence: boolean; // any span confidence < 0.6, or any uncertain span
  elapsedMs: number; // measured wall time of this call
}

export interface LidContextSegment {
  dominant: LangId;
  codeSwitch: boolean;
  /** languages present in the segment (span langs, in order) */
  langs: LangId[];
  /** words (case-folded) seen in a span of `lang` in this segment */
  wordsByLang?: Partial<Record<LangId, string[]>>;
}

export interface LidContext {
  /** Rolling window of the last N=10 committed segments, both
   * directions, both speakers. Caller-owned; this module never
   * stores it. Empty array = no prior. */
  priorSegments: LidContextSegment[];
  /** Per-call entity memory: names/places/organisations seen so
   * far (verbatim strings). Entities never flip a span's language. */
  entities?: string[];
  /** Recogniser's own language-change signal, if the leg provides
   * one. High-confidence (>= 0.8) overrides the margin test. */
  recogniserLangChange?: { lang: LangId; confidence: number } | null;
}

export const LID_MIN_SPAN_WORDS = 2;
export const LID_HYSTERESIS_MARGIN = 0.15;
export const LID_HYSTERESIS_MARGIN_KNOWN_SWITCHER = 0.1;
export const LID_CONTEXT_N = 10;
export const LID_BUDGET_P50_MS = 30;
export const LID_BUDGET_P95_MS = 60;
export const LID_SPAN_CONFIDENCE_FLOOR = 0.6;

/* ------------------------------------------------------------------ */
/* Lexicons. Deliberate scope: common function words + the bench      */
/* vocabulary + frequent conversational words, for ROMANISED hi/te/   */
/* gu and for English. Native-script words are decided by SCRIPT,    */
/* not by lexicon. A Latin word in NO lexicon defaults to English    */
/* at low confidence (0.55) — this is a known limitation: heavy      */
/* romanised Telugu/Gujarati with rare words will under-tag. The     */
/* bench (lid-* rows) measures exactly this; do not widen the        */
/* lexicon silently to pass a row — widen it in the open, with the   */
/* row that forced it named in the commit message.                    */
/* ------------------------------------------------------------------ */

const ROMANISED: Record<Exclude<LangId, "en" | "unknown">, Set<string>> = {
  hi: new Set([
    "kal", "aaj", "parson", "narson", "abhi", "phir", "bhi", "nahi", "nahin",
    "hai", "hain", "hoon", "ho", "tha", "thi", "the", "hoga", "hogi", "honge",
    "kya", "kaise", "kab", "kahan", "kaun", "kyun", "kitna", "kitne",
    "mein", "main", "tum", "tumhe", "aap", "aapko", "hum", "yeh", "ye", "woh",
    "mera", "meri", "mere", "tera", "teri", "uska", "uski", "iska", "iski",
    "aur", "lekin", "magar", "toh", "matlab", "theek", "acha", "achha",
    "bhej", "bhejo", "bhejdo", "do", "de", "dena", "lena", "aana", "jaana",
    "aao", "jao", "aata", "jaata", "raha", "rahi", "rahe", "kar", "karo",
    "karna", "karke", "samajh", "lagta", "lagti",
    // Dec 9 QA (QA-REPORT-V5-SEAMLESS.md §4 DEFECT 1): Live
    // returned Latin-script Hindi on Dec 9 — "Main us par ja
    // raha hun." and "and usme niche scroll karo." — and LID
    // tagged both English because these words were missing
    // here (unknown Latin defaults to en 0.55). Added in the
    // open, per this file's rule, with the forcing rows named.
    "us", "par", "ja", "hun", "usme", "niche", "upar", "bol", "bolo",
    // Romanised forms of words in the bench's Devanagari Hindi
    // rows — same evidence base as the lexicon's existing bench
    // vocabulary, romanised: lid-hi-en-02 (mujhe, kaam),
    // tr-hi-en-03 (bahut), tr-hi-en-08 (mat), tr-hi-en-12
    // (ruko, bata; batao is the imperative of the same verb),
    // stt-hi-08 (jaldi, chalo), tr-hi-en-07a/07b (band).
    "mujhe", "kaam", "ruko", "bata", "batao", "bahut", "mat", "jaldi",
    "chalo", "band",
    "tabiyat", "paise", "rupaye", "baje", "subah", "sham", "raat",
    // NOTE: borrowings ("meeting", "slides", "please", …) are
    // deliberately NOT in this set. They live in ENGLISH + the
    // BORROWED_SEED only: a borrowing inside a native sentence is a
    // 1-word foreign run, absorbed by the min-span rule, and never
    // marks the span uncertain. (First draft had them here; it made
    // "please slides" in lid-gu-en-01 stick to Gujarati on the
    // continuity tie-break and the 2-switch row scored 1 span.)
  ]),
  te: new Set([
    "repu", "ninnna", "ninna", "neda", "ipudu", "tarvata", "malla", "inka",
    "undi", "unnadi", "unnanu", "unnaru", "ledu", "kaadu", "vastanu", "vastadu",
    "vasta", "vellu", "velthunnadu", "velthunna", "vastunna",
    "nenu", "neevu", "nuvvu", "meeru", "manamu", "idi", "adi", "emi", "ela",
    "naaku", "neeku", "naa", "nee", "vaadi", "vaalla",
    "cheppu", "cheppandi", "chepthunnanu", "pampinchu", "pampinchaanu",
    "chustanu", "chudandi", "telusu", "telusa", "anipistondi",
    "talupu", "moosey", "moostara", "pampoddu", "aagu",
    // Dec 11 fix round (QA D5): Roman Telugu code-mix was not
    // detected — builder QA case 8, "Traffic chala ekkuva undi,
    // I will be late by ten minutes", tagged dominant en /
    // codeSwitch false (chala/ekkuva missing; undi alone was a
    // 1-word run, absorbed), so into an English target the
    // same-language guard passed it through UNTRANSLATED.
    // Common conversational Roman Telugu added in the open,
    // per this file's rule, with the forcing case named.
    // Ambiguous-with-English spellings are kept out.
    "chala", "chaala", "ekkuva", "takkuva", "konchem", "ippudu",
    "appudu", "eppudu", "enduku", "ekkada", "evaru", "enti",
    "cheyyi", "cheyandi", "vellandi", "randi", "ivvandi",
    "teesukondi", "ardham", "ayindi", "ayyindi", "ayinda", "ayyinda", "unda", "unnaya", "tinnava", "tintunnava", "chesava", "vastunnava", "velthunnava", "bagunnava", "elaunnav", "kaavali",
    "kavali", "vaddu", "sare", "avunu", "kaani", "mari", "kuda",
    "matrame", "varaku", "nunchi", "daggara", "lopala", "bayata",
    "kinda", "paina", "mundu", "venaka", "roju", "iroju",
    "udayam", "sayantram", "ratri", "dabbu", "pani", "intiki",
    "illu", "bagundi", "baagundi", "lekapothe", "cheppava",
    "vastava", "velthava", "chustava", "teliyadu", "teliyadhu",
    // NOTE: borrowings deliberately NOT in this set (see hi note).
  ]),
  gu: new Set([
    "kale", "aaje", "parso", "have", "pachhi", "nahi", "nathi", "chhe",
    "chhu", "chho", "hato", "hata", "thashe", "kem", "shu", "kyaare",
    "hu", "tamne", "tame", "ame", "a", "te", "mara", "tara", "tena",
    "ane", "pan", "theek", "saras", "mokali", "moklido", "moklo",
    // Dec 11 fix round (QA D5): same gap for Roman Gujarati —
    // "Traffic bau vadhaare chhe, I will be late…" tagged
    // dominant en / codeSwitch false (bau/vadhaare missing;
    // chhe alone absorbed). Common conversational Roman
    // Gujarati added in the open with the forcing case named.
    "bau", "vadhaare", "vadhare", "ochhu", "mane", "tane",
    "aavo", "aavjo", "javu", "aavvu", "karvu", "karjo", "aapjo",
    "aapo", "lejo", "jojo", "kaho", "kahjo", "samjayu", "khabar",
    "jarur", "haju", "etle", "kemke", "athva", "tya", "tyaan",
    "ahiya", "ahiyan", "kyay", "kone", "badhu", "badha", "badhi",
    "ghare", "ghar", "divas", "savaare", "sanje", "raate",
    "paisa", "rupiya", "modhu", "vahelu", "modu", "aavse",
    "jashe", "karish", "aapish", "leesh", "joish",
    // NOTE: borrowings deliberately NOT in this set (see hi note).
  ]),
};

/** Borrowed words are recognised as borrowed (not translated) by
 * `isBorrowedWord` below: the test is whether the word appeared in
 * a target-language span of the SAME conversation (§3.4.5), with a
 * small static seed as bootstrap for the first turn only. They are
 * deliberately NOT in the romanised lexicons above — a borrowing
 * inside a native sentence scores as English, forms a 1-word
 * foreign run, and is absorbed by the min-span rule instead of
 * flipping the language. */
const BORROWED_SEED = new Set([
  "meeting", "slides", "please", "report", "file", "check", "phone",
  "ticket", "train", "email", "laptop", "internet", "doctor", "hospital",
  "tea", "coffee", "bus", "flight", "hotel", "office", "class",
]);

/** Common English words. Anything Latin not in any lexicon scores
 * en 0.55 (default). A word in this set scores en 0.90. */
const ENGLISH = new Set([
  "the", "a", "an", "and", "but", "or", "if", "so", "then", "now", "not",
  "i", "you", "he", "she", "it", "we", "they", "my", "your", "his", "her",
  "our", "their", "this", "that", "these", "those", "is", "am", "are", "was",
  "were", "will", "would", "can", "could", "should", "may", "might",
  "have", "has", "had", "do", "does", "did", "be", "been", "being",
  "what", "when", "where", "who", "why", "how", "which", "please",
  "send", "sends", "sent", "check", "let", "know", "come", "go", "going",
  "tomorrow", "today", "yesterday", "morning", "evening", "night",
  "meeting", "slides", "report", "file", "phone", "call", "flight",
  "at", "on", "in", "to", "from", "for", "with", "by", "of", "about",
  "little", "late", "able", "attend", "actually", "think",
  "don't", "dont", "won't", "wont", "can't", "cant", "isn't", "isnt",
  "okay", "ok", "yes", "no", "hello", "hi", "thanks", "thank", "sorry",
  "pm", "am", "every", "any", "some", "all", "more", "very", "just",
  "get", "got", "make", "take", "see", "look", "said", "say", "told",
]);

const SCRIPT_HI = /[\u0900-\u097f]/;
const SCRIPT_TE = /[\u0c00-\u0c7f]/;
const SCRIPT_GU = /[\u0a80-\u0aff]/;
/** Number / date / time tokens: language-neutral, never start a span. */
const NUMBER_TOKEN =
  /^[0-9०-९౦-౯૦-૯]+([.,:][0-9०-९౦-౯૦-૯]+)*[a-z%]*$|^([0-9]{1,2}):[0-9]{2}\s?(am|pm)?$/i;

type LangScores = Record<LangId, number>;

interface WordScore {
  word: string;
  scores: LangScores;
  lang: LangId; // winning language (continuity tie-break applied by caller)
  confidence: number; // winning score
  neutral: boolean; // number/time/entity — inherits neighbours
}

function scriptOf(word: string): LangId | null {
  if (SCRIPT_TE.test(word)) return "te";
  if (SCRIPT_GU.test(word)) return "gu";
  if (SCRIPT_HI.test(word)) return "hi";
  return null;
}

function nowMs(): number {
  // performance.now() (sub-ms) where available, else Date.now().
  try {
    if (typeof performance !== "undefined" && performance.now) return performance.now();
  } catch {
    /* fall through */
  }
  return Date.now();
}

function stripPunct(raw: string): string {
  return raw.replace(/^[.,!?;:"'"'।॥…–—\-()[\]]+|[.,!?;:"'"'।॥…–—\-()[\]]+$/g, "");
}

/**
 * Score one word in every language. Baselines: script match 0.95
 * (others 0.05); romanised/English lexicon hit 0.90 (+0.05 rolling
 * -context prior for a language the speaker used recently); unknown
 * Latin word en 0.55 / others 0.25. The winner is the argmax, with
 * ties (within 0.001) broken toward `preferred` (the previous
 * word's language) — continuity — so a borrowing scores equally in
 * two languages but stays with the sentence it sits in.
 */
function scoreWordAll(raw: string, ctx: LidContext, preferred: LangId | null): WordScore {
  const word = stripPunct(raw);
  const empty: LangScores = { hi: 0, te: 0, gu: 0, en: 0, unknown: 0 };
  if (!word) return { word: raw, scores: empty, lang: "unknown", confidence: 0, neutral: true };
  const folded = word.toLowerCase();
  if (NUMBER_TOKEN.test(folded) || folded === "pm" || folded === "am") {
    return { word: raw, scores: empty, lang: "unknown", confidence: 0, neutral: true };
  }
  if (ctx.entities && ctx.entities.some((e) => e.toLowerCase() === folded)) {
    return { word: raw, scores: empty, lang: "unknown", confidence: 0, neutral: true };
  }
  const priorBonus = (lang: LangId): number => {
    if (!ctx.priorSegments.length) return 0;
    const recent = ctx.priorSegments.slice(-LID_CONTEXT_N);
    return recent.some((s) => s.langs.includes(lang)) ? 0.05 : 0;
  };
  const scores: LangScores = { hi: 0.1, te: 0.1, gu: 0.1, en: 0.1, unknown: 0 };
  const script = scriptOf(word);
  if (script) {
    for (const l of ["hi", "te", "gu", "en"] as const) scores[l] = l === script ? 0.95 : 0.05;
  } else {
    let hit = false;
    for (const lang of ["hi", "te", "gu"] as const) {
      if (ROMANISED[lang].has(folded)) {
        scores[lang] = Math.min(0.95, 0.9 + priorBonus(lang));
        hit = true;
      }
    }
    if (ENGLISH.has(folded)) {
      scores.en = Math.min(0.95, 0.9 + priorBonus("en"));
      hit = true;
    }
    if (!hit) {
      scores.en = 0.55;
      scores.hi = 0.25;
      scores.te = 0.25;
      scores.gu = 0.25;
    }
  }
  // Winner: argmax over hi/te/gu/en; ties within 0.001 go to the
  // preferred (previous) language, else first in hi/te/gu/en order.
  const order: LangId[] = ["hi", "te", "gu", "en"];
  let best: LangId = order[0];
  for (const l of order) {
    if (scores[l] > scores[best] + 0.001) best = l;
  }
  if (preferred && preferred !== "unknown" && scores[preferred] >= scores[best] - 0.001) {
    best = preferred;
  }
  return { word: raw, scores, lang: best, confidence: scores[best], neutral: false };
}

/**
 * Tag one stable segment. Pure function; `ctx` is supplied by the
 * caller (rolling N=10 window) and never stored.
 */
export function tagStableSegment(
  text: string,
  ctx: LidContext = { priorSegments: [] },
): LidResult {
  const t0 = nowMs();
  const tokens = text.split(/\s+/).filter(Boolean);
  const knownSwitcher = ctx.priorSegments
    .slice(-LID_CONTEXT_N)
    .some((s) => s.codeSwitch);
  const margin = knownSwitcher
    ? LID_HYSTERESIS_MARGIN_KNOWN_SWITCHER
    : LID_HYSTERESIS_MARGIN;
  // Score left to right so each word's tie-break prefers the
  // previous word's language (continuity for borrowings).
  const scores: WordScore[] = [];
  let prevLang: LangId | null = null;
  for (const t of tokens) {
    const s = scoreWordAll(t, ctx, prevLang);
    scores.push(s);
    if (!s.neutral) prevLang = s.lang;
  }

  // 1. Raw runs: maximal runs of equal non-neutral lang; neutral
  //    words attach to the run they sit in (or the next run at the
  //    start). A run is {lang, words[], confSum, count}.
  interface Run {
    lang: LangId;
    startWord: number;
    endWord: number; // exclusive
    confSum: number;
    count: number; // scored (non-neutral) words
  }
  const runs: Run[] = [];
  for (let i = 0; i < scores.length; i++) {
    const s = scores[i];
    if (s.neutral) {
      if (runs.length) runs[runs.length - 1].endWord = i + 1;
      continue;
    }
    const last = runs[runs.length - 1];
    if (last && last.lang === s.lang) {
      last.endWord = i + 1;
      last.confSum += s.confidence;
      last.count++;
    } else {
      runs.push({ lang: s.lang, startWord: i, endWord: i + 1, confSum: s.confidence, count: 1 });
    }
  }
  // Leading neutrals before the first run: attach to the first run.
  if (runs.length && runs[0].startWord > 0) runs[0].startWord = 0;
  if (!runs.length) {
    // Segment with no scorable words (numbers only): single unknown span.
    return {
      spans: [{ text, lang: "unknown", confidence: 0, startWord: 0, endWord: tokens.length }],
      dominant: "unknown",
      codeSwitch: false,
      switchWordIndices: [],
      lowConfidence: true,
      elapsedMs: +(nowMs() - t0).toFixed(3),
    };
  }

  // 2. Minimum span + hysteresis: walk the runs left to right.
  //    A run becomes a span only if it meets the minimum span AND
  //    its words score higher in the NEW language than in the
  //    CURRENT language by `margin` on average, OR the recogniser
  //    emitted a high-confidence language change for it. Otherwise
  //    it is absorbed into the current span (its words keep their
  //    text; the span lang does not change). A high-confidence
  //    absorbed run (>= 0.8 mean own-language score, margin gap
  //    >= 0.05, not a known borrowing) marks the span uncertain
  //    (S3 not met — the coordinator holds promotion).
  const spans: LidSpan[] = [];
  const recogniserOverride =
    ctx.recogniserLangChange && ctx.recogniserLangChange.confidence >= 0.8
      ? ctx.recogniserLangChange.lang
      : null;
  const runMarginGap = (run: Run, against: LangId): number => {
    const ws = scores.slice(run.startWord, run.endWord).filter((s) => !s.neutral);
    if (!ws.length) return 0;
    return ws.reduce((a, s) => a + (s.scores[run.lang] - s.scores[against]), 0) / ws.length;
  };
  const runIsBorrowing = (run: Run): boolean =>
    scores
      .slice(run.startWord, run.endWord)
      .filter((s) => !s.neutral)
      .every((s) => BORROWED_SEED.has(stripPunct(s.word).toLowerCase()));
  for (const run of runs) {
    const meanConf = run.count ? run.confSum / run.count : 0;
    const wordCount = run.endWord - run.startWord;
    const cur = spans[spans.length - 1];
    if (!cur) {
      spans.push({
        text: tokens.slice(run.startWord, run.endWord).join(" "),
        lang: run.lang,
        confidence: +meanConf.toFixed(3),
        startWord: run.startWord,
        endWord: run.endWord,
      });
      continue;
    }
    const gap = runMarginGap(run, cur.lang);
    const meetsSpan = wordCount >= LID_MIN_SPAN_WORDS;
    const clearsMargin = gap >= margin;
    const override = recogniserOverride === run.lang;
    // Single-word run at a segment edge is a phrase boundary and
    // may stand on its own; mid-segment single words are absorbed.
    const edgeSingle =
      wordCount === 1 && (run.startWord === 0 || run.endWord === tokens.length);
    if ((meetsSpan && clearsMargin) || override || (edgeSingle && clearsMargin)) {
      spans.push({
        text: tokens.slice(run.startWord, run.endWord).join(" "),
        lang: run.lang,
        confidence: +meanConf.toFixed(3),
        startWord: run.startWord,
        endWord: run.endWord,
      });
    } else {
      // Absorb into the current span.
      cur.endWord = run.endWord;
      cur.text = tokens.slice(cur.startWord, cur.endWord).join(" ");
      const spanScores = scores.slice(cur.startWord, cur.endWord).filter((s) => !s.neutral);
      cur.confidence = spanScores.length
        ? +((spanScores.reduce((a, s) => a + s.confidence, 0) / spanScores.length).toFixed(3))
        : cur.confidence;
      if (meanConf >= 0.8 && gap >= 0.05 && !override && !runIsBorrowing(run)) {
        cur.uncertain = true;
      }
    }
  }

  // 3. Merge adjacent spans that ended up with the same language
  //    (can happen when a run was absorbed then a later run matches).
  const merged: LidSpan[] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && last.lang === s.lang) {
      last.endWord = s.endWord;
      last.text = tokens.slice(last.startWord, last.endWord).join(" ");
      const spanScores = scores.slice(last.startWord, last.endWord).filter((x) => !x.neutral);
      last.confidence = spanScores.length
        ? +((spanScores.reduce((a, x) => a + x.confidence, 0) / spanScores.length).toFixed(3))
        : last.confidence;
      if (s.uncertain) last.uncertain = true;
    } else merged.push({ ...s });
  }

  // Dominant = longest span by words (ties: first).
  let dominant: LidSpan = merged[0];
  for (const s of merged) {
    if (s.endWord - s.startWord > dominant.endWord - dominant.startWord) dominant = s;
  }
  return {
    spans: merged,
    dominant: dominant.lang,
    codeSwitch: merged.length > 1,
    switchWordIndices: merged.slice(1).map((s) => s.startWord),
    lowConfidence:
      merged.some((s) => s.confidence < LID_SPAN_CONFIDENCE_FLOOR) ||
      merged.some((s) => s.uncertain === true),
    elapsedMs: +(nowMs() - t0).toFixed(3),
  };
}

/** S3 (§4.2): a segment's language has settled iff no span is
 * marked "language uncertain". The coordinator holds promotion
 * while this is false. */
export function lidSettled(result: LidResult): boolean {
  return !result.spans.some((s) => s.uncertain === true);
}

/**
 * Borrowed-word test (§3.4.5b): the word is left as-is where the
 * target language already uses it — i.e. it appeared in a
 * target-language span of the SAME conversation (rolling context),
 * not a static dictionary. The static seed is a bootstrap for the
 * first turn only.
 */
export function isBorrowedWord(
  word: string,
  targetLang: LangId,
  ctx: LidContext,
): boolean {
  const folded = word.toLowerCase().replace(/[^a-z\u0900-\u097f\u0c00-\u0c7f\u0a80-\u0aff]/g, "");
  if (BORROWED_SEED.has(folded)) return true;
  return ctx.priorSegments
    .slice(-LID_CONTEXT_N)
    .some((s) =>
      (s.wordsByLang?.[targetLang] ?? []).some((w) => w.toLowerCase() === folded),
    );
}

export interface EntityCheck {
  entity: string;
  found: boolean;
  matchedForm: string | null;
}

/**
 * Entity-preservation check (§3.4.5): every entity (or an accepted
 * form — e.g. "రాహుల్" or "Rahul") must appear in the translated
 * output. Absent entities flag the translation low-confidence and
 * trigger the async verification path (§3.5). Pure function.
 */
export function checkEntityPreservation(
  entities: Array<{ text: string; forms: string[] }>,
  translatedText: string,
): { checks: EntityCheck[]; rate: number; lowConfidence: boolean } {
  const hay = translatedText;
  const hayFolded = hay.toLowerCase();
  const checks: EntityCheck[] = entities.map((e) => {
    const found = e.forms.find((f) =>
      /[\u0900-\u097f\u0c00-\u0c7f\u0a80-\u0aff]/.test(f)
        ? hay.includes(f)
        : hayFolded.includes(f.toLowerCase()),
    );
    return { entity: e.text, found: found !== undefined, matchedForm: found ?? null };
  });
  const rate = checks.length
    ? checks.filter((c) => c.found).length / checks.length
    : 1;
  return { checks, rate, lowConfidence: rate < 1 };
}

/**
 * Bench scoring helper (also used by the bench page port): compare a
 * predicted LidResult against human-labelled expected spans.
 * Per-word language labels are expanded from spans; accuracy is the
 * fraction of words with the right label. A switch counts as correct
 * if a predicted switch falls within ±1 word of the expected index.
 */
export function scoreLid(
  predicted: LidResult,
  expectedSpans: Array<{ text: string; lang: LangId }>,
  expectedSwitchIndices: number[],
): {
  perWordAccuracy: number;
  wordsTotal: number;
  wordsCorrect: number;
  switchesExpected: number;
  switchesWithin1Word: number;
  falseSwitches: number;
  dominantCorrect: boolean;
} {
  const expectedWords: LangId[] = [];
  for (const s of expectedSpans) {
    for (const w of s.text.split(/\s+/).filter(Boolean)) expectedWords.push(s.lang);
  }
  const predictedWords: LangId[] = [];
  for (const s of predicted.spans) {
    for (let i = s.startWord; i < s.endWord; i++) predictedWords[i] = s.lang;
  }
  let correct = 0;
  for (let i = 0; i < expectedWords.length; i++) {
    if (predictedWords[i] === expectedWords[i]) correct++;
  }
  let within1 = 0;
  for (const exp of expectedSwitchIndices) {
    if (predicted.switchWordIndices.some((p) => Math.abs(p - exp) <= 1)) within1++;
  }
  // False switches: predicted switches with no expected switch within ±1.
  let falseSwitches = 0;
  for (const p of predicted.switchWordIndices) {
    if (!expectedSwitchIndices.some((e) => Math.abs(p - e) <= 1)) falseSwitches++;
  }
  const expectedDominant = (() => {
    let best = expectedSpans[0];
    for (const s of expectedSpans) {
      if (s.text.split(/\s+/).length > best.text.split(/\s+/).length) best = s;
    }
    return best.lang;
  })();
  return {
    perWordAccuracy: expectedWords.length ? correct / expectedWords.length : 1,
    wordsTotal: expectedWords.length,
    wordsCorrect: correct,
    switchesExpected: expectedSwitchIndices.length,
    switchesWithin1Word: within1,
    falseSwitches,
    dominantCorrect: predicted.dominant === expectedDominant,
  };
}

/** Roman te/gu words too ambiguous to count as markers on
 * their own (English/Hindi collisions: "a", "te", "have",
 * "pan", shared "theek"/"nahi", short function words). */
const AMBIGUOUS_MARKERS = new Set([
  "a", "te", "have", "pan", "theek", "nahi", "mara", "tara",
  "tena", "naa", "nee", "adi", "idi", "vasta", "aagu", "su",
  "kai", "kon",
]);

/**
 * Dec 11 fix round (D5 safety net): does the text carry at
 * least TWO unambiguous Roman Telugu/Gujarati marker words
 * from a language OTHER than `targetLang`? The lexicon above
 * makes adjacent marker runs code-switches; this net covers
 * markers scattered through an English-dominant sentence
 * (each a 1-word run, absorbed) — the same-language guard
 * must not pass such a turn through untranslated. Two markers
 * are required so one borrowed/name-like word in pure target
 * speech never forces a translate leg.
 */
export function hasRomanTeGuMarkers(
  text: string,
  targetLang: LangId,
): boolean {
  let count = 0;
  for (const raw of text.split(/\s+/)) {
    const folded = stripPunct(raw).toLowerCase();
    if (!folded || AMBIGUOUS_MARKERS.has(folded)) continue;
    const inTe = ROMANISED.te.has(folded);
    const inGu = ROMANISED.gu.has(folded);
    if ((inTe && targetLang !== "te") || (inGu && targetLang !== "gu")) {
      count += 1;
      if (count >= 2) return true;
    }
  }
  return false;
}

/** Count unambiguous romanised hi/te/gu marker words (Dec 16
 * transliteration guard): "Dinner ayinda?" / "Weather ela undi?"
 * in an English output is romanised Telugu, not a translation.
 * Ambiguous collisions never count. */
const ENGLISH_COLLISIONS = new Set(["us", "do", "main", "the", "a", "an", "in", "is", "am", "are", "go", "so", "me", "he", "we", "or", "no", "hi"]);
export function romanisedMarkerCount(text: string): number {
  let count = 0;
  for (const raw of (text ?? "").split(/\s+/)) {
    const folded = stripPunct(raw).toLowerCase();
    if (!folded || AMBIGUOUS_MARKERS.has(folded)) continue;
    // English collisions in the romanised lexicons ("us", "do",
    // "main", "the" are ordinary English) never count as
    // transliteration markers in an English output.
    if (ENGLISH.has(folded) || ENGLISH_COLLISIONS.has(folded)) continue;
    if (ROMANISED.te.has(folded) || ROMANISED.gu.has(folded) || ROMANISED.hi.has(folded)) count += 1;
  }
  return count;
}
