/**
 * Translation-quality round (Dec 13, 2026, Hindi host /
 * Gujarati guest phone test, 6:55 p.m. EST): "It's not
 * translating well."
 *
 * Screenshot turn (diag 18:55:33 EST): guest selected Gujarati,
 * code-mixed "तुम क्यों हिंदी में बात कर रहे हो? ના હું તો
 * ગુજરાતીમાં બોલી. इंदू" — badged HI (detected, not selected),
 * translation flipped her gender (બોલી -> बोलता हूँ) and
 * carried the stray STT token इंदू. Top language cards
 * duplicated the transcript text.
 *
 * Fixed-phrase meaning battery, scored per direction with
 * mocks (the deterministic guards + prompt contract); the
 * small live battery against the Preview route is reported in
 * FIX-REPORT-2026-12-13-TRANSLATION-QUALITY.md.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const outDir = join(process.cwd(), ".unit-tmp", "translation-quality");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  [
    "tsc",
    "lib/translation-quality.ts",
    "lib/transcript-turns.ts",
    "lib/v5-latency.ts",
    "lib/v4-live-chunk.ts",
    "--outDir", outDir,
    "--module", "nodenext",
    "--target", "es2022",
    "--moduleResolution", "nodenext",
    "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);
const Q = await import(join(outDir, "translation-quality.js"));
const T = await import(join(outDir, "transcript-turns.js"));
const L = await import(join(outDir, "v5-latency.js"));
const C = await import(join(outDir, "v4-live-chunk.js"));

let checks = 0;
function check(name, fn) {
  fn();
  checks++;
  console.log(`ok: ${name}`);
}

// 1. Badge = speaker's SELECTED language, never detected/target.
check("tq badge: guest GU code-mix opening in Hindi badges GU; host HI badges HI", () => {
  assert.equal(
    T.turnBadgeLang({
      heard: "तुम क्यों हिंदी में बात कर रहे हो? ના હું તો ગુજરાતીમાં બોલી.",
      detectedLang: "hi",
      fromLang: "gu",
    }),
    "gu",
  );
  assert.equal(
    T.turnBadgeLang({ heard: "तुम क्यों हिंदी में बात कर रही हो?", detectedLang: "hi", fromLang: "hi" }),
    "hi",
  );
  // Selection unknown: detected/script fallback still works.
  assert.equal(T.turnBadgeLang({ heard: "નમસ્તે", detectedLang: null, fromLang: null }), "gu");
  assert.equal(T.turnBadgeLang({ heard: "", detectedLang: "en", fromLang: "te" }), "te");
});

// 2. Stray trailing token (इंदू class) stripped; real speech stands.
check("tq stray: cross-script lone token after complete sentence stripped", () => {
  assert.equal(
    Q.stripStrayTrailingToken("તુમ ક્યૉં? ના હું તો ગુજરાતીમાં બોલી. इंदू"),
    "તુમ ક્યૉં? ના હું તો ગુજરાતીમાં બોલી.",
  );
  assert.equal(
    Q.stripStrayTrailingToken("तुम हिंदी में बात क्यों कर रहे हो? नहीं, मैं तो गुजराती में बोलती हूँ। इंदू"),
    // Same-script trailing name: NOT stripped deterministically
    // (could be a vocative) — the prompt + input-side strip own it.
    "तुम हिंदी में बात क्यों कर रहे हो? नहीं, मैं तो गुजराती में बोलती हूँ। इंदू",
  );
  // Real trailing sentence, repeated name, vocative: stand.
  assert.equal(Q.stripStrayTrailingToken("હું કાલે આવીશ. તમે પણ આવજો."), "હું કાલે આવીશ. તમે પણ આવજો.");
  assert.equal(Q.stripStrayTrailingToken("રાકેશ કાલે આવશે. રાકેશ"), "રાકેશ કાલે આવશે. રાકેશ");
  assert.equal(Q.stripStrayTrailingToken("मैं कल आऊँगी, Rakesh"), "मैं कल आऊँगी, Rakesh");
  // Store-level: the stray never enters a turn (heard or translated).
  let turns = T.applyTranscriptTurnPatch([], "guest", "gu", {
    heard: "ના હું તો ગુજરાતીમાં બોલી. इंदू", heardFinal: true, turnId: "v4-1",
  }, () => "x1").turns;
  assert.equal(turns[0].heard, "ના હું તો ગુજરાતીમાં બોલી.");
  turns = T.applyTranscriptTurnPatch(turns, "guest", "gu", {
    translated: "नहीं, मैं तो गुजराती में बोलती हूँ।", translatedFinal: true, turnId: "v4-1",
  }, () => "x2").turns;
  assert.equal(turns[0].translated, "नहीं, मैं तो गुजराती में बोलती हूँ।");
  assert.equal(turns[0].final, true);
});

// 3. Pure target script: code-mix leakage removed, names/Latin stand.
check("tq script: translation pure target script, whole utterance", () => {
  assert.equal(
    Q.enforceTargetScript("तुम हिंदी में बात क्यों कर रहे हो? ના मैं गुजराती में बोलती हूँ।", "hi"),
    "तुम हिंदी में बात क्यों कर रहे हो? मैं गुजराती में बोलती हूँ।",
  );
  assert.equal(
    Q.enforceTargetScript("તમે હિન્દીમાં કેમ વાત કરી રહી છો? रही", "gu"),
    "તમે હિન્દીમાં કેમ વાત કરી રહી છો?",
  );
  assert.equal(Q.enforceTargetScript("I will come tomorrow. నేను", "en"), "I will come tomorrow.");
  // Latin names/words inside Hindi stand; empty-guard never blanks.
  assert.equal(Q.enforceTargetScript("Rakesh कल 5:30 बजे आएगा।", "hi"), "Rakesh कल 5:30 बजे आएगा।");
  assert.equal(Q.enforceTargetScript("બોલી", "hi"), ""); // all-foreign interim never displays (QA Dec20)
});

// 4. Gender preserved both directions; addressee forms untouched.
check("tq gender: GU fem -> HI fem, HI fem -> GU fem, masc symmetric", () => {
  const guestSrc = "तुम क्यों हिंदी में बात कर रहे हो? ના હું તો ગુજરાતીમાં બોલી.";
  assert.equal(
    Q.guardTranslation("तुम हिंदी में बात क्यों कर रहे हो? नहीं, मैं तो गुजराती में बोलता हूँ।", guestSrc, "hi"),
    "तुम हिंदी में बात क्यों कर रहे हो? नहीं, मैं तो गुजराती में बोलती हूँ।",
  );
  assert.equal(
    Q.fixSpeakerGender("હું ગુજરાતીમાં બોલી રહ્યો છું.", "मैं गुजराती में बोल रही हूँ।", "gu"),
    "હું ગુજરાતીમાં બોલી રહી છું.",
  );
  assert.equal(
    Q.fixSpeakerGender("मैं गुजराती में बोलती हूँ।", "હું ગુજરાતીમાં બોલ્યો.", "hi"),
    "मैं गुजराती में बोलता हूँ।",
  );
  // Addressee feminine (रही हो) is not the speaker: untouched.
  assert.equal(
    Q.fixSpeakerGender("तुम क्यों हिंदी में बात कर रही हो?", "તમે હિન્દીમાં કેમ વાત કરી રહી છો?", "hi"),
    "तुम क्यों हिंदी में बात कर रही हो?",
  );
  // No gender marker in source: hands off (prompt/context own it).
  assert.equal(Q.fixSpeakerGender("मैं कल आऊँगा।", "હું કાલે આવીશ.", "hi"), "मैं कल आऊँगा।");
});

// 5. Meaning battery (fixed phrases, mock-scored per direction):
// each row = source phrase, a model-shaped raw translation with
// the known defect class injected, and the scored expectation
// after guards. Negation/numbers/names must survive untouched.
check("tq battery HI<->GU + TE<->EN: code-mix/gender/negation/numbers/names/idiom", () => {
  const rows = [
    // GU->HI code-mix + gender (the screenshot shape)
    ["ના હું તો ગુજરાતીમાં બોલી, હિન્દીમાં નહીં.", "नहीं, मैं तो गुजराती में बोलता हूँ, हिंदी में नहीं।", "hi",
     "नहीं, मैं तो गुजराती में बोलती हूँ, हिंदी में नहीं।"],
    // HI->GU negation + number + name preserved
    ["Rakesh कल 5:30 बजे नहीं आएगा।", "Rakesh કાલે 5:30 વાગ્યે નહીં આવે.", "gu",
     "Rakesh કાલે 5:30 વાગ્યે નહીં આવે."],
    // GU->HI negation + number
    ["હું કાલે ૫ વાગ્યે નહીં આવું.", "मैं कल 5 बजे नहीं आऊँगी।", "hi",
     "मैं कल 5 बजे नहीं आऊँगी।"],
    // TE->EN idiom rendered by meaning, Indic leakage stripped
    ["నాకు కడుపులో ఎలుకలు పరుగెడుతున్నాయి.", "I am very hungry. ఎలుకలు", "en",
     "I am very hungry."],
    // EN->TE negation + name/number, Devanagari leakage stripped
    ["Priya will not come at 10 tomorrow.", "Priya రేపు 10 గంటలకు రాదు. नहीं", "te",
     "Priya రేపు 10 గంటలకు రాదు."],
    // TE->EN person: నేను = I
    ["నేను రేపు రాను.", "I will not come tomorrow.", "en",
     "I will not come tomorrow."],
  ];
  for (const [src, raw, to, want] of rows) {
    assert.equal(Q.guardTranslation(raw, src, to), want, `${src} -> ${to}`);
  }
});

// 6. Prompt contract: pure target, gender, no-invent, compact.
check("tq prompt: pure target script + gender + never invent, bounded", () => {
  const prompt = L.buildInterpreterPrompt("Gujarati", "Hindi", "\nctx");
  assert.match(prompt, /ONLY Hindi language\/script/);
  assert.match(prompt, /preserve speaker gender\/person/);
  assert.match(prompt, /never default masculine/);
  assert.match(prompt, /બોલી\/રહી છું=feminine: Hindi बोलती\/रही हूँ not बोलता\/रहा हूँ/);
  assert.match(prompt, /never invent words\/names or add trailing words/);
  assert.match(prompt, /mix languages in one sentence/);
  assert.match(prompt, /Never drop negation, numbers, names, or the final verb/);
  assert.ok(prompt.length < 900, `prompt compact: ${prompt.length}`);
});

// 7. Wiring: routes guard + speakerLang; tiles status-only.
check("tq wiring: routes/clients/tiles carry the fix", () => {
  const v4route = readFileSync("app/api/v4/translate/route.ts", "utf8");
  const groqroute = readFileSync("app/api/groq-translate/route.ts", "utf8");
  for (const route of [v4route, groqroute]) {
    assert.match(route, /guardTranslation\(/);
    assert.match(route, /stripStrayTrailingToken\(text\)/);
    assert.match(route, /speakerLang/);
  }
  const v4 = readFileSync("lib/call-v4.ts", "utf8");
  assert.match(v4, /speakerLang: this\.sourceLang/);
  assert.match(v4, /src=\$\{this\.sourceLang\} tgt=\$\{this\.targetLang\}/);
  const stage = readFileSync("components/conference/ConferenceStage.tsx", "utf8");
  assert.doesNotMatch(stage, /heardLine|translatedLine|conference-tile-bubble/);
  assert.match(stage, /conference-tile-status/);
  const page = readFileSync("app/page.tsx", "utf8");
  assert.doesNotMatch(page, /heardLine:|translatedLine:/);
  assert.match(page, /speakerLang: turn\.fromLang/);
});

// 8. Accent/fast-speech robustness (Dec 13 7:06 p.m.: "not
// picking the accent", "words have to be spoken slow"):
// selected-language hint on every STT leg (never a pin),
// 300 ms onset prefix padding, 500 ms end-of-turn silence so
// natural clause pauses do not split fast sentences.
check("tq accent: language hint + onset padding + silence window", () => {
  const v4 = readFileSync("lib/call-v4.ts", "utf8");
  assert.match(v4, /languageCodes: asrLanguageCodes\(this\.sourceLang, \[this\.sourceLang, this\.targetLang\]\)/);
  assert.match(v4, /export const V4_SILENCE_MS = 400;/);
  assert.match(v4, /prefixPaddingMs: 300,/);
  for (const f of ["lib/call-live.ts", "lib/gemini4-live-translate.ts", "lib/v4-live-chunk.ts"]) {
    assert.match(readFileSync(f, "utf8"), /prefixPaddingMs: 300,/, f);
  }
  assert.match(readFileSync("lib/call-groq.ts", "utf8"), /export const GROQ_SILENCE_MS = 400;/);
  const capture = readFileSync("lib/stt-capture.ts", "utf8");
  assert.match(capture, /fields\.speakerLang = speakerLang/);
  assert.match(capture, /noiseSuppression: false/); // NS off: consonants intact
  const whisper = readFileSync("app/api/groq-transcribe/route.ts", "utf8");
  assert.match(whisper, /conversational speed with an Indian accent/);
  assert.match(readFileSync("lib/openrouter-client.ts", "utf8"), /fast, accented/);
  assert.match(readFileSync("lib/gemini-client.ts", "utf8"), /fast, accented/);
});

// 9. Live-battery catches (Dec 13 evening, Preview route):
// code-mixed head hid the stray from head-dominant script
// comparison; first-person future masculine escaped the
// -ता हूँ gender rule.
check("tq live-battery: code-mix stray strip + future gender flip", () => {
  assert.equal(
    Q.stripStrayTrailingToken("तुम क्यों हिंदी में बात कर रहे हो? ના હું તો ગુજરાતીમાં બોલી. इंदू"),
    "तुम क्यों हिंदी में बात कर रहे हो? ના હું તો ગુજરાતીમાં બોલી.",
  );
  assert.equal(
    Q.guardTranslation(
      "तुम हिंदी में क्यों बात कर रहे हो? नहीं, मैं तो गुजराती में बोलूँगा।",
      "तुम क्यों हिंदी में बात कर रहे हो? ના હું તો ગુજરાતીમાં બોલી.",
      "hi",
    ),
    "तुम हिंदी में क्यों बात कर रहे हो? नहीं, मैं तो गुजराती में बोलूँगी।",
  );
  // Neutral source: future form stands (prompt-owned).
  assert.equal(Q.fixSpeakerGender("मैं कल आऊँगा।", "હું કાલે આવું.", "hi"), "मैं कल आऊँगा।");
});

// 10. QA D1 (Dec 13): Gujarati masculine progressive — the -ી
//     participle (કરી/બોલી) is gender-neutral before રહ્યો/રહી;
//     it counted feminine, both genders fired, guard handed off.
check("tq QA-D1: GU masc progressive કરી/બોલી રહ્યો છું flips HI fem back", () => {
  assert.equal(Q.speakerGender("હું વાત કરી રહ્યો છું."), "m");
  assert.equal(Q.speakerGender("હું બોલી રહ્યો છું."), "m");
  assert.equal(Q.speakerGender("હું વાત કરી રહી છું."), "f");
  assert.equal(
    Q.fixSpeakerGender("मैं बात कर रही हूँ।", "હું વાત કરી રહ્યો છું.", "hi"),
    "मैं बात कर रहा हूँ।",
  );
  assert.equal(
    Q.fixSpeakerGender("मैं गुजराती में बोलती हूँ।", "હું ગુજરાતીમાં બોલી રહ્યો છું.", "hi"),
    "मैं गुजराती में बोलता हूँ।",
  );
  // Plain feminine past still votes feminine (screenshot shape).
  assert.equal(Q.speakerGender("ના હું તો ગુજરાતીમાં બોલી."), "f");
});

// 11. QA D2: Hindi future with independent ऊ (U+090A) —
//     आऊँगा/जाऊँगा/आऊँगी — flips like the ू forms.
check("tq QA-D2: Hindi future आऊँगा/जाऊँगी (ऊ) flips both ways", () => {
  assert.equal(Q.fixSpeakerGender("मैं कल आऊँगा।", "હું કાલે બોલી.", "hi"), "मैं कल आऊँगी।");
  assert.equal(Q.fixSpeakerGender("मैं कल जाऊँगा।", "मैं गुजराती बोलती हूँ।", "hi"), "मैं कल जाऊँगी।");
  assert.equal(Q.fixSpeakerGender("मैं कल आऊँगी।", "હું ગુજરાતી બોલતો છું.", "hi"), "मैं कल आऊँगा।");
  assert.equal(Q.fixSpeakerGender("मैं कल जाऊँगी।", "હું વાત કરી રહ્યો છું.", "hi"), "मैं कल जाऊँगा।");
  // Future form itself is a first-person gender marker.
  assert.equal(Q.speakerGender("मैं कल आऊँगी।"), "f");
  assert.equal(Q.speakerGender("मैं कल जाऊँगा।"), "m");
  // Neutral source: stands (prompt-owned).
  assert.equal(Q.fixSpeakerGender("मैं कल आऊँगा।", "હું કાલે આવીશ.", "hi"), "मैं कल आऊँगा।");
});

// 12. QA D4: HI->GU habitual -તો/-તી છું flips (asymmetric
//     with the Hindi side before); addressee છો untouched.
check("tq QA-D4: GU habitual બોલતો/બોલતી છું flips both ways", () => {
  assert.equal(
    Q.fixSpeakerGender("હું ગુજરાતી બોલતો છું.", "मैं गुजराती बोलती हूँ।", "gu"),
    "હું ગુજરાતી બોલતી છું.",
  );
  assert.equal(
    Q.fixSpeakerGender("હું ગુજરાતી બોલતી છું.", "मैं गुजराती बोलता हूँ।", "gu"),
    "હું ગુજરાતી બોલતો છું.",
  );
  assert.equal(
    Q.fixSpeakerGender("હું રોજ ખાતો છું.", "मैं कल आऊँगी।", "gu"),
    "હું રોજ ખાતી છું.",
  );
  // Addressee habitual stands.
  assert.equal(
    Q.fixSpeakerGender("તમે ગુજરાતી બોલતો છો.", "मैं गुजराती बोलती हूँ।", "gu"),
    "તમે ગુજરાતી બોલતો છો.",
  );
});

// 13. QA D3: live-chunk STT leg consumes speakerLang —
//     selected-first candidate codes, never bare auto-detect
//     when the client sent the hint; route reads the field.
check("tq QA-D3: stt-live speakerLang hint -> selected-first codes", () => {
  assert.deepEqual(C.liveChunkLanguageCodes("auto", "gu"), ["gu-IN", "hi-IN", "te-IN", "en-IN"]);
  assert.deepEqual(C.liveChunkLanguageCodes("auto", "hi"), ["hi-IN", "te-IN", "gu-IN", "en-IN"]);
  assert.deepEqual(C.liveChunkLanguageCodes("auto", null), []);
  assert.deepEqual(C.liveChunkLanguageCodes("te", null), ["te-IN"]); // trial pin stands
  assert.deepEqual(C.liveChunkLanguageCodes("auto", "xx"), []);
  const route = readFileSync("app/api/v4/stt-live/route.ts", "utf8");
  assert.match(route, /form\.get\("speakerLang"\)/);
  assert.match(route, /speakerLang,\n  \}\);/);
  assert.match(readFileSync("lib/v4-live-chunk.ts", "utf8"),
    /languageCodes: liveChunkLanguageCodes\(language, speakerLang\)/);
});

// 14. QA D5: speakerLang wired route -> chain -> Gemini leg
//     (functional anchor pinned in gemini-client.test.mjs #11).
check("tq QA-D5: speakerLang wired through translate chain", () => {
  assert.match(readFileSync("app/api/groq-translate/route.ts", "utf8"),
    /speakerLang: typeof speakerLang === "string"/);
  const chain = readFileSync("lib/translate-chain.ts", "utf8");
  assert.match(chain, /opts\.speakerLang/);
  assert.match(chain, /geminiTranslateText\(\{[^}]*speakerLang \}\)/);
  assert.match(readFileSync("lib/gemini-client.ts", "utf8"), /speaker selected \$\{speakerName\}/);
});

// 15. QA R1 (re-QA round 2): emphatic જ — કરી રહ્યો જ છું read
//     feminine (જ broke the D1 strip + masc marker) and actively
//     flipped a CORRECT "मैं बात कर रहा हूँ" to रही. Same family:
//     habitual બોલતો/બોલતી જ છું. Pin masc/fem, no-pronoun, past.
check("tq QA-R1: emphatic જ progressive+habitual masc/fem, no-pronoun, past", () => {
  // Progressive, with and without pronoun.
  assert.equal(Q.speakerGender("હું વાત કરી રહ્યો જ છું."), "m");
  assert.equal(Q.speakerGender("હું વાત કરી રહી જ છું."), "f");
  assert.equal(Q.speakerGender("વાત કરી રહ્યો જ છું."), "m");
  assert.equal(Q.speakerGender("વાત કરી રહી જ છું."), "f");
  // The proven active corruption, both directions.
  assert.equal(
    Q.fixSpeakerGender("मैं बात कर रहा हूँ।", "હું વાત કરી રહ્યો જ છું.", "hi"),
    "मैं बात कर रहा हूँ।",
  );
  assert.equal(
    Q.fixSpeakerGender("मैं बात कर रही हूँ।", "હું વાત કરી રહ્યો જ છું.", "hi"),
    "मैं बात कर रहा हूँ।",
  );
  assert.equal(
    Q.fixSpeakerGender("मैं बात कर रहा हूँ।", "હું વાત કરી રહી જ છું.", "hi"),
    "मैं बात कर रही हूँ।",
  );
  // Habitual emphatic, incl. generic verb without pronoun.
  assert.equal(Q.speakerGender("હું ગુજરાતી બોલતો જ છું."), "m");
  assert.equal(Q.speakerGender("હું ગુજરાતી બોલતી જ છું."), "f");
  assert.equal(Q.speakerGender("રોજ વાંચતો જ છું."), "m");
  assert.equal(Q.speakerGender("રોજ વાંચતી જ છું."), "f");
  // Past emphatic with pronoun votes; without pronoun the
  // progressive is 1st/3rd-person ambiguous — safe handoff.
  assert.equal(Q.speakerGender("હું વાત કરી રહ્યો જ હતો."), "m");
  assert.equal(Q.speakerGender("હું વાત કરી રહી જ હતી."), "f");
  assert.equal(Q.speakerGender("વાત કરી રહ્યો જ હતો."), null);
  assert.equal(Q.speakerGender("હું બોલતો જ હતો."), "m");
  assert.equal(Q.speakerGender("હું બોલતી જ હતી."), "f");
  // Gujarati target: emphatic flips preserve જ, both directions.
  assert.equal(
    Q.fixSpeakerGender("હું વાત કરી રહ્યો જ છું.", "मैं बात कर रही हूँ।", "gu"),
    "હું વાત કરી રહી જ છું.",
  );
  assert.equal(
    Q.fixSpeakerGender("હું વાત કરી રહી જ છું.", "मैं बात कर रहा हूँ।", "gu"),
    "હું વાત કરી રહ્યો જ છું.",
  );
  assert.equal(
    Q.fixSpeakerGender("હું ગુજરાતી બોલતો જ છું.", "मैं गुजराती बोलती हूँ।", "gu"),
    "હું ગુજરાતી બોલતી જ છું.",
  );
  assert.equal(
    Q.fixSpeakerGender("હું ગુજરાતી બોલતી જ છું.", "मैं गुजराती बोलता हूँ।", "gu"),
    "હું ગુજરાતી બોલતો જ છું.",
  );
  assert.equal(
    Q.fixSpeakerGender("હું બોલતો જ હતો.", "मैं गुजराती बोलती हूँ।", "gu"),
    "હું બોલતી જ હતી.",
  );
  assert.equal(
    Q.fixSpeakerGender("હું બોલતી જ હતી.", "मैं गुजराती बोलता हूँ।", "gu"),
    "હું બોલતો જ હતો.",
  );
});

// 16. QA R2: generic /ता\s+हूँ/ read the common-gender noun नेता
//     as masculine (and the flip would make नेती). -ता nouns
//     neither vote nor flip; -ता verbs still do both.
check("tq QA-R2: नेता-class -ता nouns neither vote nor flip", () => {
  assert.equal(Q.speakerGender("मैं नेता हूँ।"), null);
  assert.equal(Q.speakerGender("मैं देवता हूँ।"), null);
  assert.equal(Q.speakerGender("मैं अभिनेता हूँ।"), null);
  assert.equal(Q.speakerGender("मैं कर्ता हूँ।"), null);
  // QA's proven corruption: feminine GU target stands.
  assert.equal(
    Q.fixSpeakerGender("હું ગુજરાતી બોલતી છું.", "मैं नेता हूँ।", "gu"),
    "હું ગુજરાતી બોલતી છું.",
  );
  // Flip side: नेता never becomes नेती from a feminine source.
  assert.equal(
    Q.fixSpeakerGender("मैं नेता हूँ।", "હું ગુજરાતી બોલતી છું.", "hi"),
    "मैं नेता हूँ।",
  );
  // A real marker beside the noun still votes.
  assert.equal(Q.speakerGender("मैं नेता हूँ और गुजराती बोलती हूँ।"), "f");
  // Verbs keep voting and flipping (करता vs कर्ता, generic पढ़ता).
  assert.equal(Q.speakerGender("मैं काम करता हूँ।"), "m");
  assert.equal(Q.speakerGender("मैं रोज़ पढ़ता हूँ।"), "m");
  assert.equal(
    Q.fixSpeakerGender("मैं गुजराती बोलता हूँ।", "હું ગુજરાતી બોલતી છું.", "hi"),
    "मैं गुजराती बोलती हूँ।",
  );
});

// 17. Dec 20 realtime: partial English fused with untranslated
// Gujarati tail is source leakage — reject for full re-translate;
// interim strip leaves pure English; one quoted word stands.
check("tq Dec20: code-mix source-script leakage rejects, strip is pure target", () => {
  const mixed = "How is the translation coming along? એ જ તો તને કીધું ગુજરાતીમાં વાત કરતા હોઈએ ને તો બહુ";
  assert.match(Q.transliterationViolation(mixed, "en") ?? "", /source leakage/);
  assert.equal(Q.enforceTargetScript(mixed, "en"), "How is the translation coming along?");
  assert.equal(Q.transliterationViolation("She said નમસ્તે to everyone today.", "en"), null);
  // Split-utterance final + duplicate LIVE merge to one card.
  const t0 = 1_700_000_000_000;
  const merged = T.dedupeFeedTurns([
    { id: "a", peerId: "g", fromLang: "gu", heard: "એ જ તો તને કીધું ગુજરાતીમાં વાત કરતા હોઈએ ને તો બહુ", translated: mixed, final: true, heardFinal: true, at: t0 },
    { id: "b", peerId: "g", fromLang: "gu", heard: "એ જ તો તને કીધું ગુજરાતીમાં વાત કરતા હોઈએ ને તો બહુ શું કહેવાય પ્રોપર બોલવું", translated: "", final: false, at: t0 + 5_000 },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].final, false, "merged card still translating until extension lands");
  assert.match(merged[0].heard, /પ્રોપર બોલવું/);
  assert.equal(merged[0].translated, "How is the translation coming along?");
  // Genuine repeat minutes later and other peer never merge.
  const repeat = T.dedupeFeedTurns([
    { id: "a", peerId: "g", fromLang: "gu", heard: "એ જ તો તને કીધું ગુજરાતીમાં વાત કરતા હોઈએ", translated: "x", final: true, at: t0 },
    { id: "b", peerId: "g", fromLang: "gu", heard: "એ જ તો તને કીધું ગુજરાતીમાં વાત કરતા હોઈએ", translated: "", final: false, at: t0 + 300_000 },
    { id: "c", peerId: "h", fromLang: "gu", heard: "એ જ તો તને કીધું ગુજરાતીમાં વાત કરતા હોઈએ", translated: "", final: false, at: t0 + 301_000 },
  ]);
  assert.equal(repeat.length, 3);
  // QA Dec20: quoted 2-word phrase mid-sentence stands; negation
  // pair and genuine repeat at +20s never merge.
  assert.equal(Q.transliterationViolation("He said કેમ છો to me today.", "en"), null);
  const neg = T.dedupeFeedTurns([
    { id: "a", peerId: "g", fromLang: "gu", heard: "આજે સાંજે આપણે બજારમાં જવાનું છે", translated: "We have to go", final: true, at: t0 },
    { id: "b", peerId: "g", fromLang: "gu", heard: "આજે સાંજે આપણે બજારમાં જવાનું નથી", translated: "We do not have to go", final: true, at: t0 + 9_000 },
    { id: "c", peerId: "g", fromLang: "en", heard: "please call me when you reach home", translated: "x", final: true, at: t0 + 20_000 },
    { id: "d", peerId: "g", fromLang: "en", heard: "please call me when you reach home", translated: "x", final: true, at: t0 + 40_000 },
  ]);
  assert.equal(neg.length, 4);
  assert.equal(Q.transliterationViolation('She replied, "કેમ છો તમે."', "en"), null);
  const chain = T.dedupeFeedTurns([
    { id: "a", peerId: "g", fromLang: "en", heard: "one two three four five", translated: "1", final: true, at: t0 },
    { id: "b", peerId: "g", fromLang: "en", heard: "one two three four five six", translated: "", final: false, at: t0 + 3000 },
    { id: "c", peerId: "g", fromLang: "en", heard: "one two three four five six seven", translated: "full", final: true, at: t0 + 6000 },
  ]);
  assert.equal(chain.length, 1); assert.equal(chain[0].final, true); assert.equal(chain[0].translated, "full");
});

console.log(`translation-quality: ${checks} checks passed`);
