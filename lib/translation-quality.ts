/**
 * translation-quality.ts — deterministic post-translation guards
 * (Dec 13, 2026 phone test, Hindi host / Gujarati guest).
 *
 * The screenshot turn: guest (selected Gujarati) code-mixed
 * "तुम क्यों हिंदी में बात कर रहे हो? ના હું તો ગુજરાતીમાં બોલી. इंदू"
 * and the Hindi translation flipped her gender
 * (બોલી feminine -> "बोलता हूँ" masculine) and carried the stray
 * trailing token इंदू, which entered in the STT heard text
 * (Vercel diag 18:55:33 EST: heard already ends "બોલી. इंदू").
 *
 * The interpreter prompt is the primary fix (pure target
 * language/script, gender/person preserved, never invent).
 * These pure guards are the deterministic net for the exact
 * failure classes, applied by both translate routes to every
 * leg's output (speculative, final, rescue, fallback) and to
 * the heard text the engines display / send for translation:
 *
 * 1. stripStrayTrailingToken — a lone token after sentence-final
 *    punctuation, in a different script from the sentence before
 *    it, that appears nowhere earlier in the utterance (the
 *    इंदू class: STT hallucination tacked onto a complete
 *    sentence). Same-script trailing words are NEVER stripped
 *    (a vocative name is real speech; the prompt covers those).
 * 2. enforceTargetScript — the translation is pure target
 *    language/script: tokens written entirely in another Indic
 *    script (or Indic script in an English target) are leakage
 *    from code-mixed input and are removed. If removal would
 *    empty the line, the original stands (never blank a turn).
 * 3. fixSpeakerGender — when the source utterance itself marks
 *    the speaker feminine/masculine (Gujarati બોલી/રહી છું,
 *    Hindi बोलती/रही हूँ, and masculine counterparts) and the
 *    Hindi/Gujarati translation's first-person verb disagrees,
 *    flip only that first-person form. No marker in the source
 *    = no change (the prompt's context rule owns those).
 */
import type { Lang } from "./peer";

type Script = "devanagari" | "gujarati" | "telugu" | "latin" | "other";

function scriptOfChar(ch: string): Script {
  const c = ch.codePointAt(0) ?? 0;
  if (c >= 0x0900 && c <= 0x097f) return "devanagari";
  if (c >= 0x0a80 && c <= 0x0aff) return "gujarati";
  if (c >= 0x0c00 && c <= 0x0c7f) return "telugu";
  if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) return "latin";
  return "other";
}

function dominantScript(text: string): Script | null {
  const counts = new Map<Script, number>();
  for (const ch of text) {
    const s = scriptOfChar(ch);
    if (s === "other") continue;
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  let best: Script | null = null;
  let bestN = 0;
  for (const [s, n] of counts) {
    if (n > bestN) {
      best = s;
      bestN = n;
    }
  }
  return best;
}

const SENTENCE_END = /[.!?।॥…]/;

/**
 * Strip a stray hallucinated token tacked after a complete
 * sentence: "...બોલી. इंदू" -> "...બોલી." Fires only when the
 * trailing fragment is a single word, follows sentence-final
 * punctuation, is written in a different script than the text
 * before it, and the word appears nowhere earlier. A trailing
 * fragment that is a real sentence (2+ words), same-script, or
 * a repeated name stands untouched.
 */
export function stripStrayTrailingToken(text: string): string {
  const t = (text ?? "").trim();
  if (!t) return text;
  // Last sentence-final punctuation that is not at the very end.
  let cut = -1;
  for (let i = t.length - 2; i >= 0; i--) {
    if (SENTENCE_END.test(t[i])) {
      cut = i;
      break;
    }
  }
  if (cut < 0) return text;
  const head = t.slice(0, cut + 1);
  const tail = t.slice(cut + 1).trim();
  if (!tail || /\s/.test(tail)) return text;
  const tailWord = tail.replace(/[.!?।॥…,;:]+$/u, "");
  if (!tailWord || tailWord.length < 2) return text;
  // The head must be a real sentence, not a fragment.
  if (head.replace(SENTENCE_END, " ").trim().split(/\s+/).filter(Boolean).length < 3) {
    return text;
  }
  // Compare against the LAST sentence before the cut, not the
  // whole head: a code-mixed utterance opens in one script and
  // closes in another ("तुम क्यों…? ના હું તો ગુજરાતીમાં બોલી.
  // इंदू" — head-dominant Devanagari hid the stray; the closing
  // sentence is Gujarati, the stray is not). Live battery
  // Dec 13 evening caught this.
  const headSentences = head.split(/[.!?।॥…]+/).filter((s) => s.trim());
  const lastSentence = headSentences[headSentences.length - 1] ?? head;
  const headScript = dominantScript(lastSentence);
  const tailScript = dominantScript(tailWord);
  if (!headScript || !tailScript || headScript === tailScript) return text;
  // A name already mentioned earlier is a vocative, not a stray.
  if (head.includes(tailWord)) return text;
  return head;
}

const TARGET_SCRIPT: Record<Lang, Script> = {
  hi: "devanagari",
  gu: "gujarati",
  te: "telugu",
  en: "latin",
};

/**
 * Pure target script: drop tokens written entirely in a foreign
 * Indic script (for an English target, any Indic token). Latin
 * words inside Hindi/Gujarati/Telugu (names, "pause", numbers)
 * stand — they are normal code-mix rendering, not leakage.
 * Never returns empty when the input was not.
 */
export function enforceTargetScript(text: string, target: Lang): string {
  const t = (text ?? "").trim();
  if (!t) return text;
  const want = TARGET_SCRIPT[target];
  const foreign: Script[] =
    want === "latin"
      ? ["devanagari", "gujarati", "telugu"]
      : (["devanagari", "gujarati", "telugu"] as Script[]).filter((s) => s !== want);
  const kept = t.split(/(\s+)/).filter((tok) => {
    if (!tok.trim()) return true;
    const s = dominantScript(tok);
    return !(s !== null && foreign.includes(s));
  });
  const out = kept
    .join("")
    .replace(/\s+([.!?।॥,;:])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  return out || text;
}

// Hindi -ता NOUNS (नेता/देवता class, QA R2 Dec 13): the generic
// habitual marker /ता\s+हूँ/ read "मैं नेता हूँ" as masculine —
// नेता is common-gender, and the flip side would corrupt it to
// नेती. These are nouns, not verb participles, so they neither
// vote as a source marker nor flip in a Hindi target. Verb
// lookalikes stay live: करता (no virama) vs कर्ता, देता vs दाता.
const HINDI_TA_NOUNS = new Set([
  "नेता", "देवता", "अभिनेता", "वक्ता", "श्रोता", "कर्ता", "दाता",
  "मतदाता", "उपभोक्ता", "निर्माता", "विधाता", "भर्ता", "पिता", "माता",
]);

// Speaker-gender markers in the SOURCE utterance. First-person
// anchored where the form is ambiguous; Gujarati/Hindi feminine
// past participles (બોલી/बोली "I spoke") count when a first-person
// pronoun is present in the utterance. Gujarati emphatic જ may sit
// between the gendered form and છું (રહ્યો જ છું, બોલતો જ છું —
// QA R1: without it the emphatic masculine read feminine and
// actively flipped a correct Hindi translation).
const FEM_MARKERS: RegExp[] = [
  /રહી\s+(?:જ\s+)?છું/, /બોલતી/, /કરતી/, /જતી/, /આવતી/,
  /[\u0A80-\u0AFF]તી\s+(?:જ\s+)?છું/, // any Gujarati habitual -તી (જ) છું
  /(?:હું|મેં)[^.!?।]{0,40}(?:બોલી|ગઈ|આવી|કરી|હતી)(?![\u0A80-\u0AFF])/,
  /रही\s+हूँ/, /बोलती/, /करती/, /जाती/, /आती/,
  /ती\s+हूँ/, // any Hindi habitual -ती हूँ
  /(?:ऊँ|ऊं|ूँ|ूं)गी(?=$|[\s.!?।,;:])/, // 1st-person future आऊँगी/बोलूँगी
  /(?:मैं|मैने|मैंने)[^.!?।]{0,40}(?:बोली|गई|आई|थी)(?![\u0900-\u097F])/,
];
const MASC_MARKERS: RegExp[] = [
  /રહ્યો\s+(?:જ\s+)?છું/, /બોલતો/, /કરતો/, /જતો/, /આવતો/,
  /[\u0A80-\u0AFF]તો\s+(?:જ\s+)?છું/, // any Gujarati habitual -તો (જ) છું
  /(?:હું|મેં)[^.!?।]{0,40}(?:બોલ્યો|ગયો|આવ્યો|કર્યો|હતો)(?![\u0A80-\u0AFF])/,
  /रहा\s+हूँ/, /बोलता/, /करता/, /जाता/, /आता/,
  /ता\s+हूँ/, // any Hindi habitual -ता हूँ (नेता class neutralised below)
  /(?:ऊँ|ऊं|ूँ|ूं)गा(?=$|[\s.!?।,;:])/, // 1st-person future आऊँगा/बोलूँगा
  /(?:मैं|मैने|मैंने)[^.!?।]{0,40}(?:बोला|गया|आया|था)(?![\u0900-\u097F])/,
];

export function speakerGender(sourceText: string): "f" | "m" | null {
  // Gujarati progressive: the -ી participle before રહ્યો/રહી is
  // gender-NEUTRAL (કરી રહ્યો છું = masc, કરી રહી છું = fem) —
  // gender rides on રહ્યો/રહી alone. Without this, કરી counted
  // feminine, fem+masc both fired, and the guard handed off on
  // every masculine progressive (QA D1, Dec 13). Strip the
  // participle so only રહ્યો/રહી votes.
  // Emphatic જ between રહ્યો/રહી and છું/હતો/હતી (કરી રહ્યો જ છું)
  // must not break the strip — QA R1, Dec 13: it did, કરી voted
  // feminine, and a correct "मैं बात कर रहा हूँ" flipped to रही.
  let t = (sourceText ?? "").replace(
    /[\u0A80-\u0AFF]*ી\s+(રહ્યો|રહી)(?=\s+(?:જ\s+)?(?:છું|હતો|હતી)(?=$|[\s.!?।,;:]))/g,
    "$1",
  );
  // -ता nouns before हूँ are not habitual verbs (QA R2): neutralise
  // so नेता/देवता/कर्ता never vote masculine. A real gender marker
  // elsewhere in the utterance still votes.
  t = t.replace(/([\u0900-\u097F]+?ता)(?=\s+हूँ)/g, (m) =>
    HINDI_TA_NOUNS.has(m) ? "व्यक्ति" : m,
  );
  const fem = FEM_MARKERS.some((re) => re.test(t));
  const masc = MASC_MARKERS.some((re) => re.test(t));
  if (fem === masc) return null; // both or neither: ambiguous, hands off
  return fem ? "f" : "m";
}

/**
 * Flip a disagreeing first-person verb in a Hindi/Gujarati
 * translation to the gender the source utterance marks.
 * Hindi: "बोलता हूँ" <-> "बोलती हूँ", "रहा हूँ" <-> "रही हूँ"
 * (any -ता/-ती habitual + हूँ), future "आऊँगा" <-> "आऊँगी".
 * Gujarati: "રહ્યો છું" <-> "રહી છું", habitual "બોલતો છું" <->
 * "બોલતી છું" (any -તો/-તી + છું).
 * Addressee forms (रही हो / રહી છો) are never touched.
 */
export function fixSpeakerGender(
  translated: string,
  sourceText: string,
  target: Lang,
): string {
  const gender = speakerGender(sourceText);
  if (!gender || !translated) return translated;
  if (target === "hi") {
    if (gender === "f") {
      return translated
        .replace(/रहा\s+हूँ/g, "रही हूँ")
        // -ता habitual flips, -ता nouns stand (नेता, not नेती — QA R2).
        .replace(/([\u0900-\u097F]+?)ता\s+हूँ/g, (m, stem: string) =>
          HINDI_TA_NOUNS.has(`${stem}ता`) ? m : `${stem}ती हूँ`,
        )
        // First-person future: बोलूँगा/आऊँगा -> बोलूँगी/आऊँगी
        // (live battery Dec 13: બોલી feminine rendered बोलूँगा).
        // Both spellings: matra ू (U+0942, बोलूँगा) AND the
        // independent vowel ऊ (U+090A, आऊँगा/जाऊँगा — QA D2:
        // the commonest future verbs escaped the flip).
        .replace(/(ऊँ|ऊं|\u0942\u0901|\u0942\u0902|\u0941\u0901)गा(?=$|[\s.!?।,;:])/g, "$1गी");
    }
    return translated
      .replace(/रही\s+हूँ/g, "रहा हूँ")
      .replace(/([\u0900-\u097F]+?)ती\s+हूँ/g, "$1ता हूँ")
      .replace(/(ऊँ|ऊं|\u0942\u0901|\u0942\u0902|\u0941\u0901)गी(?=$|[\s.!?।,;:])/g, "$1गा");
  }
  if (target === "gu") {
    // Progressive રહ્યો/રહી છું AND habitual -તો/-તી છું
    // (QA D4: બોલતો છું from a feminine Hindi source stood;
    // asymmetric with the Hindi side's any-ता हूँ flip).
    // Emphatic જ is preserved through the flip (રહ્યો જ છું ->
    // રહી જ છું, QA R1). Addressee forms (બોલતો છો) never touched.
    if (gender === "f") {
      return translated
        .replace(/રહ્યો\s+(જ\s+)?છું/g, "રહી $1છું")
        .replace(/([\u0A80-\u0AFF]+?)તો\s+(જ\s+)?છું/g, "$1તી $2છું")
        .replace(/([\u0A80-\u0AFF]+?)તો\s+(જ\s+)?હતો(?=$|[\s.!?।,;:])/g, "$1તી $2હતી");
    }
    return translated
      .replace(/રહી\s+(જ\s+)?છું/g, "રહ્યો $1છું")
      .replace(/([\u0A80-\u0AFF]+?)તી\s+(જ\s+)?છું/g, "$1તો $2છું")
      .replace(/([\u0A80-\u0AFF]+?)તી\s+(જ\s+)?હતી(?=$|[\s.!?।,;:])/g, "$1તો $2હતો");
  }
  return translated;
}

/**
 * The full output guard both translate routes apply to every
 * leg's result: stray trailing token out, pure target script,
 * speaker gender preserved.
 */
export function guardTranslation(
  translated: string,
  sourceText: string,
  target: Lang,
): string {
  if (!translated?.trim()) return translated;
  let out = stripStrayTrailingToken(translated);
  out = enforceTargetScript(out, target);
  out = fixSpeakerGender(out, sourceText, target);
  return out.trim() ? out : translated;
}
