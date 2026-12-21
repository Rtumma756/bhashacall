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
import { romanisedMarkerCount } from "./v5-lid";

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
  // Dec 20 QA: all-foreign interim must not display as the
  // translation — empty reads as Translating, rescue owns final.
  return out;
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
  // Astra Dec 20: all-foreign output is script leakage, never a
  // translation — return "" so the leg fails and the next leg /
  // rescue serves the turn. (The old restore-the-original rule
  // delivered the leaked source script as the final.)
  return out;
}

// ----------------------------------------------------------------
// Coverage guard (Dec 16): invented entity / number / negation.
// A translation must not invent a number, name, or negation the
// speaker never said, and must not drop/negate-flip one they did.
// Deterministic strong signals only — a false positive here
// rejects a good translation and burns the next leg, so:
// - Numbers: digit values (any of the four scripts' digits) and
//   unambiguous number words (two.. / दो / రెండు / બે ...; "one"
//   and homographs excluded — articles/idioms render them away).
//   Invented (in translation, not source) or dropped (in source,
//   not translation) digit/number-word values are violations.
//   A value rendered as digits on one side and a word on the
//   other still matches (5 <-> five / ఐదు / पाँच).
// - Negation: presence must match across en/hi/te/gu + roman.
//   Telugu negative verb forms are curated stems (never a suffix
//   rule — affirmative వస్తాను also ends -ను).
// - Entities: capitalised Latin names in the translation absent
//   from a Latin-script source. Indic-script sources are exempt
//   (a transliterated name is legitimate rendering, not invention).
// Applied to FINAL translations on every path (v4 chain legs,
// old chain, Gemini 4 final in the page) — a violating leg is
// rejected and the next leg / rescue serves the turn instead of
// delivering invented content as the speaker's words.
// ----------------------------------------------------------------

const DIGIT_SCRIPT_OFFSETS = [0x30, 0x966, 0xc66, 0xae6]; // latin, devanagari, telugu, gujarati
function normalizeDigits(text: string): string {
  return [...(text ?? "")]
    .map((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      for (const base of DIGIT_SCRIPT_OFFSETS) {
        if (c >= base && c <= base + 9) return String(c - base);
      }
      return ch;
    })
    .join("");
}

// Language-aware coverage (fix round 2, Dec 16 QA NO-SHIP):
// romanised Hindi number words collide with ordinary English
// (do / teen / char / bees / tees) and romanised "mat" collides
// with the English noun — counting them on an English side
// rejected correct EN->TE translations on every leg. Collision
// words now count ONLY on a side whose language is the romanised
// language (explicit source/target lang, or inferred from
// unambiguous romanised markers under "auto"); unambiguous
// romanised words still count on any side (code-mix is real).
type CoverageLang = Lang | undefined;

const ROMAN_LANG_MARKERS: Record<"hi" | "te" | "gu", Set<string>> = {
  hi: new Set(["hai", "hain", "kya", "mein", "aur", "nahi", "nahin", "bhi", "kal", "aaj", "mera", "meri", "tum", "aap", "kaise", "kyun", "raha", "rahi", "karna", "hoga"]),
  te: new Set(["undi", "ledu", "nenu", "meeru", "ela", "emi", "repu", "ninna", "ippudu", "cheppu", "vastanu", "vellu", "kaadu", "vaddu", "avunu", "sare", "chala", "ekkuva"]),
  gu: new Set(["chhe", "nathi", "kem", "tame", "ame", "aaje", "kale", "have", "pachhi", "saras", "mane", "tamne", "bau", "ghare", "khabar"]),
};

function inferCoverageLang(text: string, given?: Lang): CoverageLang {
  if (given) return given;
  const script = dominantScript(text ?? "");
  if (script === "devanagari") return "hi";
  if (script === "telugu") return "te";
  if (script === "gujarati") return "gu";
  if (script !== "latin") return undefined;
  const words = coverageWords(text);
  let best: "hi" | "te" | "gu" | undefined;
  let bestN = 1; // need >=2 markers to call a latin side romanised
  for (const lang of ["hi", "te", "gu"] as const) {
    const n = words.filter((w) => ROMAN_LANG_MARKERS[lang].has(w)).length;
    if (n > bestN) { best = lang; bestN = n; }
  }
  return best ?? "en";
}

type NumKind = "unit" | "teen" | "tens" | "hundred" | "scale" | "compound";
interface NumTok { value: number; kind: NumKind; weakOne?: boolean }
const num = (value: number, kind: NumKind): NumTok => ({ value, kind });
const weakOne = (): NumTok => ({ value: 1, kind: "unit", weakOne: true });

const NUMBER_WORDS = new Map<string, NumTok>();
function addNums(kind: NumKind, entries: Array<[string, number]>): void {
  for (const [w, v] of entries) NUMBER_WORDS.set(w, num(v, kind));
}
// English (+ Indian English lakh/crore). "one" is weak: it counts
// only inside a compound (twenty-one, one thousand), never as the
// article/pronoun ("one day" -> ఒక రోజు must not read as dropped 1).
NUMBER_WORDS.set("one", weakOne());
addNums("unit", [["couple",2],["two",2],["three",3],["four",4],["five",5],["six",6],["seven",7],["eight",8],["nine",9]]);
addNums("teen", [["ten",10],["eleven",11],["twelve",12],["thirteen",13],["fourteen",14],["fifteen",15],["sixteen",16],["seventeen",17],["eighteen",18],["nineteen",19]]);
addNums("tens", [["twenty",20],["thirty",30],["forty",40],["fifty",50],["sixty",60],["seventy",70],["eighty",80],["ninety",90]]);
addNums("hundred", [["hundred",100]]);
addNums("scale", [["thousand",1000],["lakh",100000],["million",1000000],["crore",10000000],["billion",1000000000]]);
// Hindi (Devanagari). 21-99 are single irregular words (पच्चीस).
NUMBER_WORDS.set("एक", weakOne());
addNums("unit", [["दो",2],["तीन",3],["चार",4],["पाँच",5],["पांच",5],["छह",6],["सात",7],["आठ",8],["नौ",9],
  ["दोनों",2],["तीनों",3],["चारों",4],["पाँचों",5],["पांचों",5],["छहों",6],["सातों",7],["आठों",8],["दसों",10]]);
addNums("teen", [["दस",10],["ग्यारह",11],["बारह",12],["तेरह",13],["चौदह",14],["पंद्रह",15],["सोलह",16],["सत्रह",17],["अठारह",18],["उन्नीस",19]]);
addNums("tens", [["बीस",20],["तीस",30],["चालीस",40],["पचास",50],["साठ",60],["सत्तर",70],["अस्सी",80],["नब्बे",90]]);
addNums("compound", [["इक्कीस",21],["बाईस",22],["तेईस",23],["चौबीस",24],["पच्चीस",25],["छब्बीस",26],["सत्ताईस",27],["अट्ठाईस",28],["उनतीस",29],
  ["इकतीस",31],["बत्तीस",32],["तैंतीस",33],["चौंतीस",34],["पैंतीस",35],["छत्तीस",36],["सैंतीस",37],["अड़तीस",38],["उनतालीस",39],
  ["इकतालीस",41],["बयालीस",42],["तैंतालीस",43],["चौवालीस",44],["पैंतालीस",45],["छियालीस",46],["सैंतालीस",47],["अड़तालीस",48],["उनचास",49],
  ["इक्यावन",51],["बावन",52],["तिरपन",53],["चौवन",54],["पचपन",55],["छप्पन",56],["सत्तावन",57],["अट्ठावन",58],["उनसठ",59],
  ["इकसठ",61],["बासठ",62],["तिरसठ",63],["चौंसठ",64],["पैंसठ",65],["छियासठ",66],["सड़सठ",67],["अड़सठ",68],["उनहत्तर",69],
  ["इकहत्तर",71],["बहत्तर",72],["तिहत्तर",73],["चौहत्तर",74],["पचहत्तर",75],["छिहत्तर",76],["सतहत्तर",77],["अठहत्तर",78],["उनासी",79],
  ["इकासी",81],["बयासी",82],["तिरासी",83],["चौरासी",84],["पचासी",85],["छियासी",86],["सत्तासी",87],["अट्ठासी",88],["नवासी",89],
  ["इक्यानवे",91],["बानवे",92],["तिरानवे",93],["चौरानवे",94],["पंचानवे",95],["छियानवे",96],["सत्तानवे",97],["अट्ठानवे",98],["निन्यानवे",99]]);
addNums("hundred", [["सौ",100]]);
addNums("scale", [["हज़ार",1000],["हजार",1000],["लाख",100000],["करोड़",10000000]]);
// Telugu. పాతిక = 25 and ముప్పాతిక = 75 are single words; human
// classifier forms (ఐదుగురు = five people) are inflected cardinals.
NUMBER_WORDS.set("ఒకటి", weakOne());
NUMBER_WORDS.set("ఒక", weakOne());
addNums("unit", [["రెండు",2],["మూడు",3],["నాలుగు",4],["ఐదు",5],["ఆరు",6],["ఏడు",7],["ఎనిమిది",8],["తొమ్మిది",9],
  ["ఇద్దరు",2],["ఇద్దరూ",2],["ముగ్గురు",3],["ముగ్గురూ",3],["నలుగురు",4],["నలుగురూ",4],["ఐదుగురు",5],["ఐదుగురూ",5],
  ["ఆరుగురు",6],["ఏడుగురు",7],["ఎనమండుగురు",8],
  // Inclusive "we N" forms (round 3 QA: "both" = 2 read on the
  // English side, ఇద్దరం unread on the Telugu side dropped it):
  // ఇద్దరం/ముగ్గురం, emphatic -మూ, solid మేమిద్దరం/మనిద్దరం,
  // oblique ఇద్దరినీ/ఇద్దరికీ.
  ["ఇద్దరం",2],["ఇద్దరమూ",2],["మేమిద్దరం",2],["మనిద్దరం",2],["ఇద్దరిని",2],["ఇద్దరినీ",2],["ఇద్దరికీ",2],
  ["ముగ్గురం",3],["ముగ్గురమూ",3],["ముగ్గురిని",3],["ముగ్గురినీ",3],
  ["నలుగురం",4],["నలుగురమూ",4],["ఐదుగురం",5],["ఐదుగురమూ",5],["ఆరుగురం",6],["ఏడుగురం",7]]);
addNums("teen", [["పది",10],["పదకొండు",11],["పన్నెండు",12],["పదమూడు",13],["పద్నాలుగు",14],["పదిహేను",15],["పదహారు",16],["పదిహేడు",17],["పద్దెనిమిది",18],["పందొమ్మిది",19]]);
addNums("tens", [["ఇరవై",20],["ముప్పై",30],["నలభై",40],["యాభై",50],["అరవై",60],["డెబ్బై",70],["ఎనభై",80],["తొంభై",90]]);
addNums("compound", [["పాతిక",25],["ముప్పాతిక",75]]);
addNums("hundred", [["వంద",100],["వందల",100],["వందలు",100],["నూట",100]]);
addNums("scale", [["వెయ్యి",1000],["వేయి",1000],["వేల",1000],["వేలు",1000],["లక్ష",100000],["లక్షలు",100000],["కోటి",10000000],["కోట్లు",10000000]]);
// Gujarati. 21-99 single irregular words (પચ્ચીસ).
NUMBER_WORDS.set("એક", weakOne());
addNums("unit", [["બે",2],["ત્રણ",3],["ચાર",4],["પાંચ",5],["છ",6],["સાત",7],["આઠ",8],["નવ",9],
  ["બંને",2],["ત્રણેય",3],["ચારેય",4],["પાંચેય",5]]);
addNums("teen", [["દસ",10],["અગિયાર",11],["બાર",12],["તેર",13],["ચૌદ",14],["પંદર",15],["સોળ",16],["સત્તર",17],["અઢાર",18],["ઓગણીસ",19]]);
addNums("tens", [["વીસ",20],["ત્રીસ",30],["ચાલીસ",40],["પચાસ",50],["સાઠ",60],["સિત્તેર",70],["એંસી",80],["નેવું",90]]);
addNums("compound", [["એકવીસ",21],["બાવીસ",22],["તેવીસ",23],["ચોવીસ",24],["પચ્ચીસ",25],["છવ્વીસ",26],["સત્તાવીસ",27],["અઠ્ઠાવીસ",28],["ઓગણત્રીસ",29],
  ["એકત્રીસ",31],["બત્રીસ",32],["તેત્રીસ",33],["ચોત્રીસ",34],["પાંત્રીસ",35],["છત્રીસ",36],["સાડત્રીસ",37],["આડત્રીસ",38],["ઓગણચાલીસ",39],
  ["એકતાલીસ",41],["બેતાલીસ",42],["તેતાલીસ",43],["ચુમ્માલીસ",44],["પિસ્તાળીસ",45],["છેતાલીસ",46],["સુડતાલીસ",47],["અડતાલીસ",48],["ઓગણપચાસ",49],
  ["એકાવન",51],["બાવન",52],["ત્રેપન",53],["ચોપન",54],["પંચાવન",55],["છપ્પન",56],["સત્તાવન",57],["અઠ્ઠાવન",58],["ઓગણસાઠ",59],
  ["એકસઠ",61],["બાસઠ",62],["ત્રેસઠ",63],["ચોસઠ",64],["પાંસઠ",65],["છાસઠ",66],["સડસઠ",67],["અડસઠ",68],["ઓગણસિત્તેર",69],
  ["એકોતેર",71],["બોંતેર",72],["તોતેર",73],["ચુમ્મોતેર",74],["પંચોતેર",75],["છોંતેર",76],["સિત્યોતેર",77],["ઇઠ્યોતેર",78],["ઓગણએંસી",79],
  ["એક્યાસી",81],["બ્યાસી",82],["ત્યાસી",83],["ચોર્યાસી",84],["પંચાસી",85],["છ્યાસી",86],["સિત્યાસી",87],["ઇઠ્યાસી",88],["નેવ્યાસી",89],
  ["એકાણું",91],["બાણું",92],["ત્રાણું",93],["ચોરાણું",94],["પંચાણું",95],["છન્નું",96],["સત્તાણું",97],["અઠ્ઠાણું",98],["નવ્વાણું",99]]);
addNums("hundred", [["સો",100],
  // Solid hundreds (round 4 QA): બસો/ત્રણસો, દોઢસો/અઢીસો.
  // Hundred kind so a following tens composes (બસો પચાસ = 250);
  // the composition multiplies by the token value, not 100.
  ["બસો",200],["ત્રણસો",300],["ચારસો",400],["પાંચસો",500],["છસો",600],
  ["સાતસો",700],["આઠસો",800],["નવસો",900],["દોઢસો",150],["અઢીસો",250]]);
addNums("scale", [["હજાર",1000],["લાખ",100000],["કરોડ",10000000]]);
// Romanised, unambiguous spellings only (code-mix on any side).
NUMBER_WORDS.set("ek", weakOne());
addNums("unit", [["paanch",5],["panch",5],["chha",6],["saat",7],["aath",8],["nau",9],
  ["rendu",2],["moodu",3],["nalugu",4],["aidu",5],["aaru",6],["edu",7],["enimidi",8],["tommidi",9],
  ["iddaru",2],["iddaram",2],["mugguru",3],["mugguram",3],["naluguru",4],["aiduguru",5],["tran",3],["chaar",4],["nav",9],["twice",2],["both",2]]);
addNums("teen", [["das",10],["gyarah",11],["barah",12],["terah",13],["chaudah",14],["pandrah",15],["solah",16],["satrah",17],["atharah",18],["unnees",19],
  ["padi",10],["padakondu",11],["pannendu",12]]);
addNums("tens", [["chaalis",40],["chaalees",40],["pachaas",50],["saath",60],["sattar",70],["assi",80],["nabbe",90],["navvu",90],
  ["iravai",20],["muppai",30],["nalabhai",40],["yabhai",50],["aravai",60],["debbai",70],["enabhai",80],["tombhai",90],["vees",20],["aensi",80]]);
addNums("compound", [["ikkees",21],["baees",22],["teees",23],["chaubees",24],["pachees",25],["pachis",25],["chhabbees",26],["sattaees",27],["atthaaees",28],["untees",29],
  ["iktees",31],["paintees",35],["paintaalees",45],["pachpan",55],["painsath",65],["pachhattar",75],["pachaasi",85],["panchaanve",95],
  ["pathika",25],["paathika",25],["patika",25]]);
addNums("hundred", [["sau",100],["vanda",100]]);
addNums("scale", [["hazaar",1000],["hajaar",1000],["veyyi",1000],["laakh",100000]]);
// Romanised collisions: count ONLY when that side is that language.
const ROMAN_COLLISION_NUMBERS: Record<"hi" | "gu", Map<string, NumTok>> = {
  hi: new Map([["do", num(2, "unit")], ["teen", num(3, "unit")], ["char", num(4, "unit")],
    ["bees", num(20, "tens")], ["tees", num(30, "tens")]]),
  gu: new Map([["be", num(2, "unit")], ["trees", num(30, "tens")],
    ["sitter", num(70, "tens")], ["so", num(100, "hundred")]]),
};

// Telugu inflected cardinals written solid: ఐదుగురికి (to five
// people), ఐదుసార్లు (five times), ఐదుగంటలకు (at five o'clock).
const TELUGU_NUM_STEMS: Array<[string, number]> = [
  ["ఎనిమిది",8],["తొమ్మిది",9],["నాలుగు",4],["రెండు",2],["మూడు",3],["ఐదు",5],["ఆరు",6],["ఏడు",7],["పది",10],
  ["ఇరవై",20],["ముప్పై",30],["నలభై",40],["యాభై",50],["అరవై",60],["డెబ్బై",70],["ఎనభై",80],["తొంభై",90],["పాతిక",25],
];
const TELUGU_NUM_SUFFIXES = ["గురికి","గురిలో","గురితో","గురు","గురూ","సార్లు","గంటలకు","గంటలు","రోజుల్లో","రోజులు","నిమిషాలు","మంది","కి","కు","లో","తో"];

function coverageWords(text: string): string[] {
  return normalizeDigits(text ?? "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[.,!?;:।॥"“”‘’()[\]]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** Number tokens with list/time boundaries kept: "20, 30" and
 * "5:30" are two numbers, "twenty-five" is one compound. */
function coverageNumberTokens(text: string): string[] {
  return normalizeDigits(text ?? "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/(\d)\.(\d)/g, "$1\u0000$2")
    .replace(/[-–—]/g, " ")
    .replace(/[.,!?;:।॥"“”‘’()[\]]/g, " | ")
    .replace(/\u0000/g, ".")
    .split(/\s+/)
    .filter(Boolean);
}

// Number + postposition written solid: છવ્વીસમાં (in 26),
// पच्चीसमें, పాతికలో. Strip the postposition, look up the stem.
const NUM_POSTPOSITION_SUFFIXES = ["માંથી","માં","થી","ને","નો","ની","નું","में","से","को","का","की","के","నుండి","మీద","లో","కి","కు","తో"];
function numTokFor(word: string, lang: CoverageLang): NumTok | null {
  const direct = NUMBER_WORDS.get(word);
  if (direct) return direct;
  if (lang === "hi" || lang === "gu") {
    const collision = ROMAN_COLLISION_NUMBERS[lang].get(word);
    if (collision) return collision;
  }
  for (const suffix of NUM_POSTPOSITION_SUFFIXES) {
    if (word.length > suffix.length && word.endsWith(suffix)) {
      const stem = NUMBER_WORDS.get(word.slice(0, -suffix.length));
      if (stem) return stem;
    }
  }
  for (const [stem, value] of TELUGU_NUM_STEMS) {
    if (word.length > stem.length && word.startsWith(stem) &&
        TELUGU_NUM_SUFFIXES.some((s) => word === stem + s)) {
      return num(value, value >= 20 ? (value === 25 ? "compound" : "tens") : value === 10 ? "teen" : "unit");
    }
  }
  return null;
}

/** Numeric values in text, language-aware: digit runs, number
 * words composed as compounds (twenty-five / ఇరవై ఐదు / पच्चीस /
 * పాతిక = 25; two thousand twenty-six / రెండు వేల ఇరవై ఆరు =
 * 2026; twenty twenty-six = 2026), inflected forms (ఐదుగురు),
 * and clock forms (5:30 = five thirty = ఐదున్నర = साढ़े पाँच =
 * half past five). A lone weak "one" never counts. */
export function coverageNumbers(text: string, lang?: Lang): number[] {
  const sideLang = inferCoverageLang(text, lang);
  const tokens = coverageNumberTokens(text);
  const out: number[] = [];
  const tokAt = (i: number): NumTok | null =>
    i < tokens.length && tokens[i] !== "|" ? numTokFor(tokens[i], sideLang) : null;
  const digitAt = (i: number): number | null => {
    if (i >= tokens.length) return null;
    const m = tokens[i].match(/^\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
  };
  let i = 0;
  while (i < tokens.length) {
    const w = tokens[i];
    if (w === "|") { i++; continue; }
    // Hindi infinitive + दो is the permissive imperative, not
    // the number two: रहने दो (never mind / let it be), जाने दो,
    // करने दो. मैंने दो किताबें keeps दो = 2 (pronoun, not in list).
    if (w === "दो" && ["रहने","जाने","करने","होने","खाने","पीने","सोने","बोलने","देखने","सुनने","आने","बैठने","चलने","पढ़ने","लिखने","खेलने","रुकने","गाने"].includes(tokens[i - 1] ?? "")) {
      i++; continue;
    }
    // Indic fractional hundreds (round 4 QA): डेढ़ सौ = 150,
    // ढाई सौ = 250, सवा सौ = 125 (पौने सौ = 75), દોઢ/અઢી/સવા/
    // પોણા સો likewise. Without this the डेढ़/ढाई 1:30/2:30 clock
    // specials below misfire before सौ and सवा सौ reads as 100.
    // Hundred-kind start so a following tens composes
    // (ढाई सौ पचास = 300).
    const fracHundred = new Map<string, number>([
      ["डेढ़", 150], ["देढ़", 150], ["ढाई", 250], ["सवा", 125], ["पौने", 75],
      ["દોઢ", 150], ["અઢી", 250], ["સવા", 125], ["પોણા", 75],
    ]);
    const fracValue = fracHundred.get(w);
    const specialStart: { tok: NumTok; consumed: number } | null =
      fracValue !== undefined && (tokens[i + 1] === "सौ" || tokens[i + 1] === "સો")
        ? { tok: num(fracValue, "hundred"), consumed: 2 }
        : null;
    // Clock idioms: half/quarter past|to X, साढ़े/સાડા X, Xన్నర/Xంపావు.
    if (!specialStart && ((w === "half" || w === "quarter") && (tokens[i + 1] === "past" || tokens[i + 1] === "to"))) {
      const hour = digitAt(i + 2) ?? tokAt(i + 2)?.value ?? null;
      if (hour !== null) {
        if (tokens[i + 1] === "past") out.push(hour, w === "half" ? 30 : 15);
        else out.push(hour - 1, w === "half" ? 30 : 45);
        i += 3;
        continue;
      }
    }
    if (!specialStart && (w === "साढ़े" || w === "साडे" || w === "સાડા" || w === "saadhe")) {
      const hour = digitAt(i + 1) ?? tokAt(i + 1)?.value ?? null;
      if (hour !== null) { out.push(hour, 30); i += 2; continue; }
    }
    // Quarter clocks (round 3 QA): पौने पाँच / પોણા પાંચ = 4:45
    // (quarter TO the named hour), सवा पाँच / સવા પાંચ = 5:15.
    if (!specialStart && (w === "पौने" || w === "પોણા" || w === "paune" || w === "pona")) {
      const hour = digitAt(i + 1) ?? tokAt(i + 1)?.value ?? null;
      if (hour !== null && hour >= 1 && hour <= 12) { out.push(hour - 1, 45); i += 2; continue; }
    }
    if (!specialStart && (w === "सवा" || w === "સવા" || w === "sava" || w === "sawaa")) {
      const hour = digitAt(i + 1) ?? tokAt(i + 1)?.value ?? null;
      if (hour !== null && hour >= 1 && hour <= 12) { out.push(hour, 15); i += 2; continue; }
    }
    // Hindi/Gujarati 1:30 / 2:30 specials: डेढ़/ढाई, દોઢ/અઢી.
    if (!specialStart && (w === "डेढ़" || w === "देढ़" || w === "દોઢ")) { out.push(1, 30); i++; continue; }
    if (!specialStart && (w === "ढाई" || w === "અઢી")) { out.push(2, 30); i++; continue; }
    // Telugu పావు తక్కువ ఆరు = quarter to six = 5:45.
    if (w === "పావు" && tokens[i + 1] === "తక్కువ") {
      const hour = digitAt(i + 2) ?? tokAt(i + 2)?.value ?? null;
      if (hour !== null && hour >= 1 && hour <= 12) { out.push(hour - 1, 45); i += 3; continue; }
    }
    // Teen hours పదకొండు/పన్నెండు (round 4 QA): పదకొండున్నర =
    // 11:30, పన్నెండున్నర = 12:30, పన్నెండుంపావు = 12:15.
    const clockStems: Array<[string, number]> = [["ఒకటి", 1], ["పదకొండు", 11], ["పన్నెండు", 12], ...TELUGU_NUM_STEMS];
    const halfPast = clockStems.find(([stem]) =>
      w === `${stem}న్నర` || w === `${stem}న్నరకు` || w === `${stem}న్నరకి`);
    if (halfPast) { out.push(halfPast[1], 30); i++; continue; }
    const quarterPast = clockStems.find(([stem]) =>
      w === `${stem}ంపావు` || w === `${stem}ంబావు` ||
      w === `${stem}ంపావుకు` || w === `${stem}ంబావుకు`);
    if (quarterPast) { out.push(quarterPast[1], 15); i++; continue; }
    // Telugu ఐదు ముప్పావు = 5:45 (hour + three-quarters), solid
    // ఐదుముప్పావు, dative ముప్పావుకు.
    const threeQuarterSolid = clockStems.find(([stem]) =>
      w === `${stem}ముప్పావు` || w === `${stem}ముప్పావుకు` || w === `${stem}ముప్పావుకి`);
    if (threeQuarterSolid) { out.push(threeQuarterSolid[1], 45); i++; continue; }
    if ((w === "ముప్పావు" || w === "ముప్పావుకు" || w === "ముప్పావుకి") && out.length > 0) {
      // Hour already emitted as the previous number (ఐదు ముప్పావు
      // read ఐదు first) — append the 45. Only directly after an
      // hour-valued token, never a bare fraction.
      const prev = tokAt(i - 1)?.value ?? digitAt(i - 1);
      if (prev !== null && prev !== undefined && prev >= 1 && prev <= 12) {
        out.push(45); i++; continue;
      }
    }

    const digit = specialStart ? null : digitAt(i);
    const start: NumTok | null = specialStart
      ? specialStart.tok
      : digit !== null
        ? num(digit, digit >= 100 ? "compound" : digit >= 20 ? "tens" : digit >= 10 ? "teen" : "unit")
        : tokAt(i);
    if (!start) { i++; continue; }

    // Year reading: twenty twenty-six / nineteen ninety-nine.
    if ((start.value === 19 || start.value === 20) && digit === null) {
      const second = tokAt(i + 1);
      if (second && (second.kind === "tens" || second.kind === "teen")) {
        let rest = second.value;
        let consumed = 2;
        const unit = second.kind === "tens" ? tokAt(i + 2) : null;
        if (unit && unit.kind === "unit") { rest += unit.value; consumed = 3; }
        const after = tokAt(i + consumed);
        if (!after || (after.kind !== "scale" && after.kind !== "hundred")) {
          out.push(start.value * 100 + rest);
          i += consumed;
          continue;
        }
      }
    }

    // Compound composition with adjacency validity: five thirty
    // (unit+tens) stays [5,30] for clocks/lists; twenty five,
    // two hundred fifty, రెండు వేల ఇరవై ఆరు compose.
    let total = 0;
    let current = 0;
    let lastKind: NumKind | null = null;
    let count = 0;
    let weakOnly = false;
    let j = i;
    while (j < tokens.length) {
      // Canonical Indian English "and"-compounds (round 3 QA):
      // two hundred and fifty = 250, two thousand and
      // twenty-six = 2026, one hundred and five = 105. Skip
      // "and" only when the next token validly continues this
      // composition — "five and thirty" (list) stays [5, 30]
      // because tens cannot follow a unit.
      if (tokens[j] === "and" && count > 0 && lastKind !== null) {
        const next = tokAt(j + 1);
        const continues = next !== null && (
          (next.kind === "unit" && (lastKind === "tens" || lastKind === "hundred" || lastKind === "scale")) ||
          (next.kind === "teen" && (lastKind === "hundred" || lastKind === "scale")) ||
          (next.kind === "compound" && (lastKind === "hundred" || lastKind === "scale")) ||
          (next.kind === "tens" && (lastKind === "hundred" || lastKind === "scale")));
        if (continues) { j++; continue; }
        break;
      }
      const d = j === i ? digit : null;
      const t: NumTok | null = j === i && (d !== null || specialStart) ? start : tokAt(j);
      if (!t) break;
      const valid =
        lastKind === null ||
        (t.kind === "unit" && (lastKind === "tens" || lastKind === "hundred" || lastKind === "scale")) ||
        (t.kind === "teen" && (lastKind === "hundred" || lastKind === "scale")) ||
        (t.kind === "compound" && (lastKind === "hundred" || lastKind === "scale")) ||
        (t.kind === "tens" && (lastKind === "hundred" || lastKind === "scale")) ||
        (t.kind === "hundred" && lastKind !== "hundred" && lastKind !== "scale") ||
        (t.kind === "scale" && lastKind !== "scale");
      if (!valid) break;
      // Hundred token value carries magnitude: వంద/सौ = 100,
      // બસો = 200, દોઢસો/ढाई सौ = 150/250 (round 4 QA).
      if (t.kind === "hundred") current = (current || 1) * t.value;
      else if (t.kind === "scale") { total += (current || 1) * t.value; current = 0; }
      else current += t.value;
      weakOnly = count === 0 && t.weakOne === true;
      if (count > 0) weakOnly = false;
      lastKind = t.kind;
      count++;
      j = j === i && specialStart ? i + specialStart.consumed : j + 1;
      if (d !== null && tokAt(j)?.kind !== "hundred" && tokAt(j)?.kind !== "scale") break;
    }
    if (!weakOnly) out.push(total + current);
    i = Math.max(j, i + 1);
  }
  return out;
}

const COVERAGE_NEGATIONS = new Set([
  "no","not","never","dont","cant","cannot","wont","isnt","arent","didnt","doesnt","havent","hasnt",
  "couldnt","wouldnt","shouldnt","wasnt","werent","aint","without","nobody","nothing","nowhere","neither","nor","none","noone",
  "नहीं","नही","मत","बिना","न",
  "కాదు","లేదు","లేను","లేవు","లేడు","లేరు","లేము","వద్దు","ఒద్దు","లేక","లేకుండా","లేకపోతే","కాకపోతే",
  "రాను","రాదు","రాలేను","వెళ్ళను","వెళ్లను","వెళ్ళదు","వెళ్లదు","చేయను","చేయదు","తెలియదు","కుదరదు","అవదు","అవ్వదు",
  "ఇవ్వను","ఇవ్వదు","తీసుకోను","తీసుకోదు","చూడను","చూడదు","వినను","వినదు","అనను","అనదు","పెట్టను","పెట్టదు","రాయను","రాయదు","రాడు","రావు","రారు","వెళ్ళడు","వెళ్లడు",
  "చేయడు","చెప్పను",
  // Negative future/habitual 1pl -ము / 2-3pl -రు (round 4 QA:
  // మేము వెళ్లము/రాము, వాళ్లు వెళ్లరు). Curated verb stems only —
  // a bare -ము/-రు suffix rule would read affirmative
  // వస్తాము/వస్తారు as negation.
  "వెళ్లము","వెళ్ళము","వెళ్లరు","వెళ్ళరు","రాము","చేయము","చేయరు","ఇవ్వము","ఇవ్వరు",
  "తీసుకోము","తీసుకోరు","చూడము","చూడరు","చెప్పము","చెప్పరు","మాట్లాడము","మాట్లాడరు",
  "తినము","తినరు","పోము","పోరు","ఉండము","ఉండరు","వినము","వినరు","అనము","అనరు",
  "పెట్టము","పెట్టరు","రాయము","రాయరు","తాగము","తాగరు","ఆగము","ఆగరు","కూర్చోము","కూర్చోరు","చెప్పదు","మాట్లాడను","మాట్లాడదు","తినను","తినదు","పోను","పోదు","తాగను","తాగదు","ఆగను","ఆగదు","ఉండను","ఉండదు","కూర్చోను",
  "చేయకు","వెళ్లకు","వెళ్ళకు","రాకు","చూడకు","భయపడకు","చింతించకు","తినకు","చెప్పకు","మాట్లాడకు","ఆగకు","తీసుకోకు","ఇవ్వకు","పెట్టకు","రాయకు","వినకు","అనకు","పోకు","తాగకు","ఏడవకు",
  "નહીં","નથી","નહિ","ના","ન","વગર","વિના",
  "nahi","nahin","bina","nathi","vagar","vina",
  "kaadu","ledu","vaddu","oddu","lekunda","lekapothe","leru",
]);

// Telugu negative morphology (fix round 2): suffix classes that
// are unambiguously negative — లేదు-family (past/existential:
// కాలేదు not yet done, ఎవరూ లేరు nobody), కూడదు (should not:
// వెళ్లకూడదు), కండి (negative imperative: చింతించకండి don't
// worry, వెళ్లకండి don't go), వద్దు/ఒద్దు, లేకుండా (without),
// కపోతే (if not). Never a bare -ను/-దు suffix rule: affirmative
// వస్తాను/వస్తుంది share those endings.
const TELUGU_NEG_SUFFIXES = ["లేకుండా","లేకపోతే","కాకపోతే","కపోతే","కూడదు","కండి","వద్దు","ఒద్దు","లేదు","లేను","లేవు","లేడు","లేరు","లేము"];
// Negative ability past -లేకపోయా- (round 4 QA: రాలేకపోయాను =
// I couldn't come, చేయలేకపోయాను = I couldn't do it) and
// -లేకపోతున్న- (am unable). Contains-match: person endings
// -ను/-వు/-డు/-ది/-ము/-రు ride after the stem.
const TELUGU_NEG_CONTAINS = ["లేకపోయా", "లేకపోయి", "లేకపోతున్న"];
const ROMAN_TE_NEG_SUFFIXES = ["lekunda","lekapothe","kudadu","kandi","vaddu","oddu","ledu","ledhu"];

// Negation classes (round 3 QA — idiom asymmetry). A boolean
// cannot satisfy both renderings of a discourse idiom: "No
// need" renders అవసరం లేదు (negation word present) and "No
// worries" renders పర్వాలేదు / ఏం కాదు / చింతించకండి, while
// "Never mind" / "Not bad" render పర్వాలేదు / బాగుంది (no
// negation word). Three classes, compared pairwise:
// - idiom: discourse phrase whose negation may render away
//   (no problem/need/trouble/worries, never mind, don't
//   mention it, not bad; పర్వాలేదు/పర్లేదు; कोई बात नहीं;
//   કોઈ વાંધો નહીં). Compatible with none, idiom, literal.
// - literal: negation inside a discourse-capable literal
//   phrase (అవసరం/ఇబ్బంది/సమస్య లేదు, ఏం కాదు, చెడ్డది కాదు,
//   చింతించకండి; जरूरत/समस्या/चिंता नहीं, चिंता मत करो;
//   જરૂર નથી, ચિંતા ન કરો). It IS a negation — incompatible
//   with none ("అవసరం లేదు" vs "It is needed" still flips) —
//   but compatible with idiom and with real ("Don't worry"
//   = చింతించకండి, "I don't need money" = డబ్బు అవసరం లేదు).
// - real: any other negation. Compatible only with real and
//   literal — "I will not come" -> పర్వాలేదు and "Don't go,
//   no problem" -> పర్వాలేదు still reject (real dominates a
//   co-occurring idiom/literal on the same side).
type NegClass = "none" | "idiom" | "literal" | "real";
const NEG_RANK: Record<NegClass, number> = { none: 0, idiom: 1, literal: 2, real: 3 };

const NEGATION_IDIOM_TOKENS = new Set([
  "పర్వాలేదు","ఫర్వాలేదు","పరవాలేదు","పర్లేదు","ఫర్లేదు",
  "parvaledu","farvaledu","parledu","parledhu","farledu",
]);
const NEGATION_IDIOM_NEXT: Record<string, Set<string>> = {
  no: new Set(["problem","problems","worries","worry","issue","issues","trouble","need","fear","thanks"]),
  never: new Set(["mind"]),
  dont: new Set(["mention"]),
  not: new Set(["bad"]),
};
const NEGATION_IDIOM_PREV: Record<string, Set<string>> = {
  "नहीं": new Set(["बात"]),
  "નહીં": new Set(["વાંધો"]),
  nahi: new Set(["baat"]),
  nahin: new Set(["baat"]),
};
// Literal phrases: negation token -> allowed preceding word.
const NEGATION_LITERAL_PREV: Record<string, Set<string>> = {
  // Emphatic forms (round 4 QA): ఏ ఇబ్బందీ/ఇబ్బందే లేదు, ఏ
  // సమస్యా/సమస్యే లేదు, అవసరమే లేదు; చెడ్డగా లేదు = not bad.
  "లేదు": new Set(["అవసరం","అవసరమే","ఇబ్బంది","ఇబ్బందీ","ఇబ్బందే","సమస్య","సమస్యా","సమస్యే","చింత","చింతే","భయం","భయమే","భయమూ","చెడ్డగా","చెడుగా"]),
  "కాదు": new Set(["ఏం","ఏమీ","చెడ్డది","చెడు"]),
  "नहीं": new Set(["समस्या","परेशानी","तकलीफ","दिक्कत","जरूरत","ज़रूरत","चिंता","फिक्र","बुरा"]),
  "नही": new Set(["समस्या","परेशानी","तकलीफ","दिक्कत","जरूरत","ज़रूरत","चिंता","फिक्र","बुरा"]),
  "मत": new Set(["चिंता","फिक्र"]),
  "न": new Set(["चिंता","फिक्र"]),
  "નહીં": new Set(["તકલીફ","જરૂર","ચિંતા","ખરાબ","બુરું","સમસ્યા"]),
  "નથી": new Set(["જરૂર","ચિંતા","ખરાબ","બુરું","સમસ્યા","તકલીફ"]),
  "ન": new Set(["ચિંતા"]),
  nahi: new Set(["pareshani","takleef","dikkat","zaroorat","chinta","fikr","bura"]),
  nahin: new Set(["pareshani","takleef","dikkat","zaroorat","chinta","fikr","bura"]),
  mat: new Set(["chinta","fikr"]),
};
// Telugu reassurance imperatives are literal-class, not real:
// చింతించకండి/భయపడకండి (and -కు forms) render both "Don't
// worry" (real) and "No worries" (idiom). వెళ్లకండి stays real.
const TELUGU_LITERAL_STEMS = ["చింతించ","భయపడ","పట్టించుకో"]; // పట్టించుకోకండి = never mind (round 4 QA)

function coverageNegationClass(text: string, lang?: Lang): NegClass {
  const sideLang = inferCoverageLang(text, lang);
  const words = coverageWords(text);
  let best: NegClass = "none";
  const raise = (c: NegClass) => { if (NEG_RANK[c] > NEG_RANK[best]) best = c; };
  words.forEach((w, idx) => {
    const prev = words[idx - 1] ?? "";
    const next = words[idx + 1] ?? "";
    if (NEGATION_IDIOM_TOKENS.has(w)) { raise("idiom"); return; }
    if (NEGATION_IDIOM_NEXT[w]?.has(next)) { raise("idiom"); return; }
    // "not a problem / not an issue" — idiom across the article.
    if (w === "not" && (next === "a" || next === "an") &&
        ["problem","issue","trouble"].includes(words[idx + 2] ?? "")) { raise("idiom"); return; }
    // चिंता की कोई बात नहीं = don't worry (literal), while bare
    // कोई बात नहीं = no problem (idiom) — round 4 QA minor.
    if ((w === "नहीं" || w === "नही") && prev === "बात" &&
        (words[idx - 4] === "चिंता" || words[idx - 4] === "फिक्र")) { raise("literal"); return; }
    if ((w === "nahi" || w === "nahin") && prev === "baat" &&
        (words[idx - 4] === "chinta" || words[idx - 4] === "fikr")) { raise("literal"); return; }
    if (NEGATION_IDIOM_PREV[w]?.has(prev)) { raise("idiom"); return; }
    if (NEGATION_LITERAL_PREV[w]?.has(prev)) { raise("literal"); return; }
    // Standalone వద్దు/ఒద్దు ("no / don't want") is literal-class;
    // suffixed వెళ్లవద్దు (don't go) stays real via suffix below.
    if (w === "వద్దు" || w === "ఒద్దు" || w === "vaddu" || w === "oddu") { raise("literal"); return; }
    if (TELUGU_LITERAL_STEMS.some((s) => w.startsWith(s) &&
        (w.endsWith("కండి") || w.endsWith("కు")))) { raise("literal"); return; }
    // Romanised collisions count only on their own language's
    // side: English "mat" (rug) is not Hindi मत, roman "na"
    // is not a name.
    if (w === "mat") { if (sideLang === "hi") raise("real"); return; }
    if (w === "na") { if (sideLang === "hi" || sideLang === "gu") raise("real"); return; }
    if (COVERAGE_NEGATIONS.has(w)) { raise("real"); return; }
    if (TELUGU_NEG_CONTAINS.some((s) => w.includes(s))) { raise("real"); return; }
    if (TELUGU_NEG_SUFFIXES.some((s) => w.length > s.length && w.endsWith(s))) { raise("real"); return; }
    if (/^[a-z]+$/.test(w) && ROMAN_TE_NEG_SUFFIXES.some((s) => w.length > s.length && w.endsWith(s))) { raise("real"); }
  });
  return best;
}

function negationClassesCompatible(a: NegClass, b: NegClass): boolean {
  if (a === b) return true;
  const pair = [a, b].sort().join("|");
  // idiom renders away (none) or literally (literal); literal
  // is a real negation for flip purposes but renders an idiom
  // or a real negation. idiom|real and literal|none flip.
  return pair === "idiom|none" || pair === "idiom|literal" || pair === "literal|real";
}

export function hasCoverageNegation(text: string, lang?: Lang): boolean {
  const c = coverageNegationClass(text, lang);
  return c === "literal" || c === "real";
}

const ENTITY_STOPWORDS = new Set([
  "i","english","hindi","telugu","gujarati","india","indian",
  "monday","tuesday","wednesday","thursday","friday","saturday","sunday",
  "january","february","march","april","may","june","july","august","september","october","november","december",
]);

/** Capitalised Latin name tokens (not sentence-initial, not
 * stopwords) — only meaningful against a Latin-script source. */
function latinEntities(text: string): string[] {
  const out: string[] = [];
  const sentences = (text ?? "").split(/[.!?।॥]+/);
  for (const sentence of sentences) {
    const words = sentence.trim().split(/\s+/).filter(Boolean);
    words.forEach((raw, i) => {
      if (i === 0) return; // sentence-initial capital is grammar
      const w = raw.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, "");
      if (/^[A-Z][a-z]{2,}$/.test(w) && !ENTITY_STOPWORDS.has(w.toLowerCase())) {
        out.push(w.toLowerCase());
      }
    });
  }
  return out;
}

export interface CoverageViolation {
  kind: "invented-number" | "dropped-number" | "negation-flip" | "invented-entity" | "transliteration";
  detail: string;
}

/**
 * Transliteration is not translation (Dec 16 logs): Telugu words
 * written in English letters instead of rendered by meaning —
 * TE->EN "Dinner dinner ayinda?" / "Weather ela undi?" (romanised
 * Telugu passed through), EN->TE romanised Telugu in Latin script
 * instead of Telugu script (QUALITY-BAR #62 pure target script).
 * - English target: >=2 romanised hi/te/gu markers, or 1 marker
 *   that is >=1/3 of the words, is transliteration. One borrowed
 *   word in a real English sentence ("Sare, let us go now") stands.
 * - Indic target: no target-script word at all with >=2 Latin
 *   words, or Latin-majority with a romanised marker, is
 *   transliteration. Names/numbers/meeting-class code-mix inside
 *   a target-script sentence stand.
 */
export function transliterationViolation(
  translated: string,
  target: Lang,
): string | null {
  const words = (translated ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const latinWords = words.filter((w) => /[A-Za-z]/.test(w) && dominantScript(w) === "latin");
  const markers = romanisedMarkerCount(translated);
  // Dec 16 language lock on output: dominant foreign Indic
  // script (Gujarati sentence in an EN/TE call) is not a
  // translation into the target. A minority quoted word stands.
  const wantScript = TARGET_SCRIPT[target];
  const foreignWords = words.filter((w) => {
    const sc = dominantScript(w);
    return sc !== null && sc !== "latin" && sc !== wantScript;
  });
  const targetScriptWords = words.filter((w) => dominantScript(w) === wantScript);
  // Dec 20 realtime (GU guest -> EN host): a PARTIAL translation
  // fused with the untranslated source tail ("How is the
  // translation coming along? એ જ તો તને કીધું ગુજરાતીમાં વાત
  // કરતા હોઈએ ને તો બહુ") passed because the old rule required
  // foreign words to outnumber target+Latin (double-counting
  // English). Pure target script is the bar: 2+ foreign-script
  // words is source leakage, however much correct target text
  // precedes it — reject so rescue re-translates the WHOLE
  // code-mixed utterance. One quoted/name word still stands.
  // QA Dec 20: quoted names/phrases mid-sentence stand
  // (QUALITY-BAR foreign minority code-mix). Leakage is the
  // screenshot shape: a contiguous foreign TAIL (>=2 words at
  // the end, the untranslated remainder) or foreign majority.
  let foreignTail = 0;
  for (let i = words.length - 1; i >= 0; i--) {
    const sc = dominantScript(words[i]);
    if (sc !== null && sc !== "latin" && sc !== wantScript) foreignTail++;
    else break;
  }
  const tailWords = words.slice(words.length - foreignTail);
  const quotedTail = foreignTail >= 2 && (/["“‘]/.test(tailWords.join(" ")) || /["“‘]\s*$/.test(words.slice(0, words.length - foreignTail).join(" ")));
  if (!quotedTail && (foreignTail >= 2 || foreignWords.length > words.length / 2)) {
    return `foreign-script source leakage in ${target} output (${foreignWords.length} words)`;
  }
  if (foreignWords.length > 0 &&
      foreignWords.length >= targetScriptWords.length + (target === "en" ? latinWords.length : 0)) {
    return `foreign-script output for ${target} target (language lock)`;
  }
  if (target === "en") {
    if (markers >= 2) return `romanised source words in English output (${markers} markers)`;
    if (markers === 1 && latinWords.length > 0 && markers / latinWords.length >= 1 / 3) {
      return "romanised source word passed through as English";
    }
    return null;
  }
  const want = TARGET_SCRIPT[target];
  const targetWords = words.filter((w) => dominantScript(w) === want);
  if (targetWords.length === 0 && latinWords.length >= 2) {
    return `no ${target} script in output — romanised transliteration`;
  }
  if (latinWords.length >= 3 && latinWords.length > words.length / 2 && markers >= 1) {
    return `Latin-majority romanised output for ${target} target`;
  }
  return null;
}

/** Coverage violations of `translated` against `sourceText`.
 * Empty = the translation invents/drops nothing checkable.
 * Language-aware (fix round 2): each side is read in its own
 * language (`sourceLang` = speaker's selected language under
 * "auto" detection), so romanised collisions (do/teen/char/
 * bees/tees/mat) never read as numbers/negation on an English
 * side, and still count on a romanised Hindi side. */
export function translationCoverageViolations(
  translated: string,
  sourceText: string,
  target?: Lang,
  sourceLang?: Lang,
): CoverageViolation[] {
  const out: CoverageViolation[] = [];
  if (!translated?.trim() || !sourceText?.trim()) return out;
  if (target) {
    const translit = transliterationViolation(translated, target);
    if (translit) out.push({ kind: "transliteration", detail: translit });
  }
  const srcNums = coverageNumbers(sourceText, sourceLang);
  const dstNums = coverageNumbers(translated, target);
  const unmatched = (a: number[], b: number[]): number[] => {
    const pool = [...b];
    const miss: number[] = [];
    for (const v of a) {
      const i = pool.indexOf(v);
      if (i >= 0) pool.splice(i, 1);
      else miss.push(v);
    }
    return miss;
  };
  for (const v of unmatched(dstNums, srcNums)) {
    out.push({ kind: "invented-number", detail: `number ${v} not in source` });
  }
  for (const v of unmatched(srcNums, dstNums)) {
    out.push({ kind: "dropped-number", detail: `source number ${v} missing` });
  }
  const srcNegClass = coverageNegationClass(sourceText, sourceLang);
  const dstNegClass = coverageNegationClass(translated, target);
  if (!negationClassesCompatible(srcNegClass, dstNegClass)) {
    out.push({
      kind: "negation-flip",
      detail: NEG_RANK[srcNegClass] > NEG_RANK[dstNegClass]
        ? "source negation dropped"
        : "negation invented",
    });
  }
  // Entities only when the source is Latin-script (comparable);
  // an Indic source legitimately transliterates names.
  const srcScript = dominantScript(sourceText);
  if (srcScript === "latin") {
    const srcWords = new Set(coverageWords(sourceText));
    for (const e of latinEntities(translated)) {
      if (!srcWords.has(e)) {
        out.push({ kind: "invented-entity", detail: `name "${e}" not in source` });
      }
    }
  }
  return out;
}

export function translationCoverageOk(
  translated: string,
  sourceText: string,
  target?: Lang,
  sourceLang?: Lang,
): boolean {
  return translationCoverageViolations(translated, sourceText, target, sourceLang).length === 0;
}

/** Round 4 structural guard: a leg's coverage verdict as a
 * ranking, not only a kill. `hard` = transliteration / foreign
 * script (never shown); soft violations carry a score so that
 * when EVERY leg fails only coverage the chain can show the
 * least-violating leg at exhaustion instead of leaving the turn
 * untranslated (unknown morphology then degrades gracefully).
 * Weights: a negation flip is the worst soft error, invented
 * number/name next, a dropped number least — it loses content
 * without inventing any. */
export interface CoverageValidation {
  reason: string;
  score: number;
  hard: boolean;
}
const COVERAGE_SCORE: Record<CoverageViolation["kind"], number> = {
  "transliteration": 100,
  "negation-flip": 4,
  "invented-number": 3,
  "invented-entity": 3,
  "dropped-number": 2,
};
export function coverageValidation(
  translated: string,
  sourceText: string,
  target?: Lang,
  sourceLang?: Lang,
): CoverageValidation | null {
  const violations = translationCoverageViolations(translated, sourceText, target, sourceLang);
  if (violations.length === 0) return null;
  return {
    reason: violations.map((v) => `${v.kind}:${v.detail}`).join(","),
    score: violations.reduce((n, v) => n + COVERAGE_SCORE[v.kind], 0),
    hard: violations.some((v) => v.kind === "transliteration"),
  };
}
