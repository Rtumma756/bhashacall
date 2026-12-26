/**
 * Common-sentence battery (fix round 2, Dec 16 QA NO-SHIP D1-D5).
 * Correct everyday translations must PASS the coverage guard on
 * every leg; invented/dropped numbers, negation flips and
 * invented names must still REJECT. Plus: language-lock/bleed
 * shown speculative retracts at any energy (D4), and a stream
 * whose every leg is rejected emits reset (D5).
 * Stubbed fetch only — no provider calls. Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "common-sentences");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/translation-quality.ts", "lib/v5-lid.ts", "lib/transcript-turns.ts",
  "lib/peer.ts", "lib/v4-translate.ts", "lib/translate-chain.ts",
  "--target", "es2022", "--module", "nodenext", "--moduleResolution", "nodenext",
  "--outDir", outDir, "--skipLibCheck", "--strict",
], { cwd: ROOT, stdio: "pipe" });
const Q = await import(join(outDir, "translation-quality.js"));
const T = await import(join(outDir, "transcript-turns.js"));
const VT = await import(join(outDir, "v4-translate.js"));
const TC = await import(join(outDir, "translate-chain.js"));
const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");

let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log(`ok ${checks} - ${name}`); };
const checkAsync = async (name, fn) => { await fn(); checks++; console.log(`ok ${checks} - ${name}`); };
const kinds = (tr, src, target, sourceLang) =>
  Q.translationCoverageViolations(tr, src, target, sourceLang).map((v) => v.kind);
const okPair = (tr, src, target, sourceLang) =>
  assert.deepEqual(kinds(tr, src, target, sourceLang), [],
    `${src} -> ${tr} must pass coverage`);

// --- D1: roman Hindi collisions are ordinary English -------------
check("D1 collisions: do/teen/char/bees/tees/mat in English are not numbers/negation", () => {
  okPair("మీరు రేపు వస్తారా?", "Do you come tomorrow?", "te", "en");
  okPair("ఆ టీనేజర్ చాలా పొడవుగా ఉన్నాడు", "The teen is very tall", "te", "en");
  okPair("కూర కొంచెం మాడింది", "The curry has a little char", "te", "en");
  okPair("తేనెటీగలు తోటలో ఉన్నాయి", "The bees are in the garden", "te", "en");
  okPair("అతను రెండు టీ షర్టులు కొన్నాడు", "He bought two tees", "te", "en"); // two counts, tees does not
  okPair("చాప నేలపై ఉంది", "The mat is on the floor", "te", "en");
  okPair("మీరు ఏం చేస్తారు?", "What do you do?", "te", "en");
  assert.deepEqual(Q.coverageNumbers("Do the teen bees char tees", "en"), []);
  assert.equal(Q.hasCoverageNegation("The mat is here", "en"), false);
});
check("D1 collisions still count on a romanised Hindi side", () => {
  assert.deepEqual(Q.coverageNumbers("do log aaye", "hi"), [2]);
  assert.deepEqual(Q.coverageNumbers("teen log aaye", "hi"), [3]);
  assert.deepEqual(Q.coverageNumbers("bees log aaye", "hi"), [20]);
  assert.equal(Q.hasCoverageNegation("wahan mat jao", "hi"), true);
  okPair("Don't go there", "wahan mat jao", "en", "hi");
  okPair("Two people came", "do log aaye hain", "en", "hi");
  // Inferred under auto: unambiguous Hindi markers anchor the side.
  assert.deepEqual(Q.coverageNumbers("do log kal aaye hain"), [2]);
});

// --- D2: negation morphology + discourse idioms ------------------
check("D2 negation: No problem / Don't worry / Don't go (EN->TE/HI/GU)", () => {
  okPair("పర్వాలేదు", "No problem", "te", "en");
  okPair("It's fine", "పర్వాలేదు", "en", "te");
  okPair("No problem", "పర్వాలేదు", "en", "te");
  okPair("చింతించకండి", "Don't worry", "te", "en");
  okPair("భయపడకండి", "Don't worry", "te", "en");
  okPair("వెళ్లకండి", "Don't go", "te", "en");
  okPair("వెళ్లకు", "Don't go", "te", "en");
  okPair("వెళ్లవద్దు", "Don't go", "te", "en");
  okPair("चिंता मत करो", "Don't worry", "hi", "en");
  okPair("मत जाओ", "Don't go", "hi", "en");
  okPair("ચિંતા ન કરો", "Don't worry", "gu", "en");
  okPair("ન જાઓ", "Don't go", "gu", "en");
  okPair("कोई बात नहीं", "No problem", "hi", "en");
  okPair("કોઈ વાંધો નહીં", "No problem", "gu", "en");
});
check("D2 negation: should not / not yet / nobody / without", () => {
  okPair("మీరు వెళ్లకూడదు", "You should not go", "te", "en");
  okPair("ఇది చేయకూడదు", "You should not do this", "te", "en");
  okPair("ఇంకా కాలేదు", "Not yet", "te", "en");
  okPair("ఇంకా రాలేదు", "He has not come yet", "te", "en");
  okPair("ఎవరూ లేరు", "Nobody is here", "te", "en");
  okPair("ఎవరూ రాలేదు", "Nobody came", "te", "en");
  okPair("నేను లేకుండా వెళ్లకండి", "Don't go without me", "te", "en");
  okPair("నీరు లేకుండా బతకలేము", "We cannot live without water", "te", "en");
  okPair("तुम्हें नहीं जाना चाहिए", "You should not go", "hi", "en");
  okPair("अभी नहीं हुआ", "Not yet", "hi", "en");
  okPair("कोई नहीं आया", "Nobody came", "hi", "en");
  okPair("मेरे बिना मत जाओ", "Don't go without me", "hi", "en");
  okPair("તમારે ન જવું જોઈએ", "You should not go", "gu", "en");
  okPair("હજુ નહીં થયું", "Not yet", "gu", "en");
  okPair("કોઈ નહીં આવ્યું", "Nobody came", "gu", "en");
  okPair("મારા વગર ન જાઓ", "Don't go without me", "gu", "en");
  // Reverse direction: Telugu morphology read as negation.
  okPair("Don't worry", "చింతించకండి", "en", "te");
  okPair("You should not go", "మీరు వెళ్లకూడదు", "en", "te");
  okPair("Nobody is here", "ఎవరూ లేరు", "en", "te");
});
check("D2 negation flips still reject", () => {
  assert.ok(kinds("మీరు వెళ్లండి", "Don't go", "te", "en").includes("negation-flip"));
  assert.ok(kinds("నేను వస్తాను", "I will not come", "te", "en").includes("negation-flip"));
  assert.ok(kinds("I will come", "నేను రాను", "en", "te").includes("negation-flip"));
  assert.ok(kinds("అందరూ వచ్చారు", "Nobody came", "te", "en").includes("negation-flip"));
});

// --- D3: compound / inflected numbers, clocks, years -------------
check("D3 numbers: 25 = twenty-five = ఇరవై ఐదు = పాతిక = पच्चीस = પચ્ચીસ", () => {
  okPair("ఇరవై ఐదు మంది వచ్చారు", "25 people came", "te", "en");
  okPair("పాతిక మంది వచ్చారు", "25 people came", "te", "en");
  okPair("Twenty-five people came", "25 people came", "en", "en");
  okPair("25 people came", "Twenty five people came", "en", "en");
  okPair("पच्चीस लोग आए", "25 people came", "hi", "en");
  okPair("પચ્ચીસ લોકો આવ્યા", "25 people came", "gu", "en");
  okPair("ఇరవై ఐదు రూపాయలు", "Twenty-five rupees", "te", "en");
  assert.deepEqual(Q.coverageNumbers("twenty-five", "en"), [25]);
  assert.deepEqual(Q.coverageNumbers("ఇరవై ఐదు", "te"), [25]);
  assert.deepEqual(Q.coverageNumbers("పాతిక", "te"), [25]);
});
check("D3 numbers: inflected human forms (five people = ఐదుగురు)", () => {
  okPair("ఐదుగురు వచ్చారు", "Five people came", "te", "en");
  okPair("ఇద్దరు వచ్చారు", "Two people came", "te", "en");
  okPair("ముగ్గురు పిల్లలు ఉన్నారు", "There are three children", "te", "en");
  okPair("Five people came", "ఐదుగురు వచ్చారు", "en", "te");
  okPair("ఐదుగురికి చెప్పండి", "Tell five people", "te", "en");
  okPair("दोनों आए", "Both came", "hi", "en");
});
check("D3 numbers: clock 5:30 = five thirty = ఐదున్నర = साढ़े पाँच", () => {
  okPair("సాయంత్రం ఐదున్నరకు కలుద్దాం", "Let us meet at 5:30 in the evening", "te", "en");
  okPair("ఐదు ముప్పైకి కలుద్దాం", "Let us meet at five thirty", "te", "en");
  okPair("Let us meet at half past five", "ఐదున్నరకు కలుద్దాం", "en", "te");
  okPair("साढ़े पाँच बजे मिलते हैं", "Let us meet at 5:30", "hi", "en");
  okPair("સાડા પાંચ વાગ્યે મળીએ", "Let us meet at 5:30", "gu", "en");
  assert.deepEqual(Q.coverageNumbers("5:30", "en"), [5, 30]);
  assert.deepEqual(Q.coverageNumbers("ఐదున్నర", "te"), [5, 30]);
});
check("D3 numbers: year 2026 in words, both directions", () => {
  okPair("రెండు వేల ఇరవై ఆరులో కలుద్దాం", "Let us meet in 2026", "te", "en");
  okPair("Let us meet in two thousand twenty-six", "2026లో కలుద్దాం", "en", "te");
  okPair("Let us meet in twenty twenty-six", "2026లో కలుద్దాం", "en", "te");
  okPair("दो हज़ार छब्बीस में मिलते हैं", "Let us meet in 2026", "hi", "en");
  okPair("બે હજાર છવ્વીસમાં મળીએ", "Let us meet in 2026", "gu", "en");
  assert.deepEqual(Q.coverageNumbers("two thousand twenty-six", "en"), [2026]);
  assert.deepEqual(Q.coverageNumbers("రెండు వేల ఇరవై ఆరు", "te"), [2026]);
  assert.deepEqual(Q.coverageNumbers("twenty twenty-six", "en"), [2026]);
});
check("D3 numbers: compounds, scales, weak one, lists stay separate", () => {
  okPair("రెండు వందల యాభై రూపాయలు", "250 rupees", "te", "en");
  okPair("Two hundred fifty rupees", "250 రూపాయలు", "en", "te");
  okPair("ఐదు వేల రూపాయలు", "5000 rupees", "te", "en");
  okPair("ఒక రోజు ఆగండి", "Wait one day", "te", "en");
  okPair("ఇరవై ఒకటి మంది", "Twenty-one people", "te", "en");
  assert.deepEqual(Q.coverageNumbers("20, 30", "en"), [20, 30]);
  assert.deepEqual(Q.coverageNumbers("five thirty", "en"), [5, 30]);
  assert.deepEqual(Q.coverageNumbers("one day", "en"), []);
  assert.deepEqual(Q.coverageNumbers("one thousand", "en"), [1000]);
});
check("D3 numbers: invented/dropped still reject", () => {
  assert.ok(kinds("ఇరవై ఆరు మంది వచ్చారు", "25 people came", "te", "en").includes("invented-number"));
  assert.ok(kinds("మంది వచ్చారు", "25 people came", "te", "en").includes("dropped-number"));
  assert.ok(kinds("ఆరున్నరకు కలుద్దాం", "Let us meet at 5:30", "te", "en").includes("invented-number"));
  assert.ok(kinds("రెండు వేల ఇరవై ఏడులో", "in 2026", "te", "en").includes("invented-number"));
});

// --- Common sentences across the four languages ------------------
check("common sentences EN<->TE/HI/GU pass coverage", () => {
  const pairs = [
    ["మీరు ఎలా ఉన్నారు?", "How are you?", "te", "en"],
    ["నేను బాగున్నాను, ధన్యవాదాలు", "I am fine, thank you", "te", "en"],
    ["రేపు కలుద్దాం", "Let us meet tomorrow", "te", "en"],
    ["డిన్నర్ అయిందా?", "Have you eaten dinner?", "te", "en"],
    ["వాతావరణం చాలా చలిగా ఉంది", "The weather is very cold", "te", "en"],
    ["నేను ఇంటికి వెళ్తున్నాను", "I am going home", "te", "en"],
    ["దయచేసి నీరు ఇవ్వండి", "Please give me water", "te", "en"],
    ["How are you?", "మీరు ఎలా ఉన్నారు?", "en", "te"],
    ["I will come tomorrow", "నేను రేపు వస్తాను", "en", "te"],
    ["तुम कैसे हो?", "How are you?", "hi", "en"],
    ["मैं ठीक हूँ, धन्यवाद", "I am fine, thank you", "hi", "en"],
    ["कल मिलते हैं", "Let us meet tomorrow", "hi", "en"],
    ["How are you?", "तुम कैसे हो?", "en", "hi"],
    ["તમે કેમ છો?", "How are you?", "gu", "en"],
    ["હું સારો છું, આભાર", "I am fine, thank you", "gu", "en"],
    ["કાલે મળીએ", "Let us meet tomorrow", "gu", "en"],
    ["How are you?", "તમે કેમ છો?", "en", "gu"],
    ["నేను రేపు ఐదు గంటలకు వస్తాను", "I will come tomorrow at five", "te", "en"],
    ["मुझे पाँच बजे आना है", "I have to come at five", "hi", "en"],
  ];
  for (const [tr, src, target, sourceLang] of pairs) okPair(tr, src, target, sourceLang);
});

// --- Round 3 QA blockers 1-4: exact pairs ------------------------
check("R3-1 and-compounds: 250 / 2026 / 105 (Indian English)", () => {
  okPair("రెండు వందల యాభై రూపాయలు", "Two hundred and fifty rupees", "te", "en");
  okPair("Two hundred and fifty rupees", "రెండు వందల యాభై రూపాయలు", "en", "te");
  okPair("రెండు వేల ఇరవై ఆరులో కలుద్దాం", "Let us meet in two thousand and twenty-six", "te", "en");
  okPair("Let us meet in two thousand and twenty-six", "2026లో కలుద్దాం", "en", "te");
  okPair("నూట ఐదు మంది వచ్చారు", "One hundred and five people came", "te", "en");
  okPair("One hundred and five people came", "105 మంది వచ్చారు", "en", "te");
  assert.deepEqual(Q.coverageNumbers("two hundred and fifty", "en"), [250]);
  assert.deepEqual(Q.coverageNumbers("two thousand and twenty-six", "en"), [2026]);
  assert.deepEqual(Q.coverageNumbers("one hundred and five", "en"), [105]);
  // "and" between list items does not compose.
  assert.deepEqual(Q.coverageNumbers("five and thirty", "en"), [5, 30]);
  assert.ok(kinds("రెండు వందల అరవై రూపాయలు", "Two hundred and fifty rupees", "te", "en")
    .includes("invented-number"), "260 for 250 still rejects");
});
check("R3-2 idiom asymmetry: No need/trouble/worries, Never mind, Not bad, పర్లేదు", () => {
  okPair("అవసరం లేదు", "No need", "te", "en");
  okPair("ఏ ఇబ్బంది లేదు", "No trouble", "te", "en");
  okPair("ఏం కాదు", "No worries", "te", "en");
  okPair("పర్వాలేదు", "Never mind", "te", "en");
  okPair("బాగుంది", "Never mind", "te", "en");
  okPair("పర్వాలేదు", "Don't mention it", "te", "en");
  okPair("బాగుంది", "Don't mention it", "te", "en");
  okPair("పర్వాలేదు", "Not bad", "te", "en");
  okPair("బాగుంది", "Not bad", "te", "en");
  okPair("No problem", "పర్లేదు", "en", "te");
  okPair("No problem", "ఏం పర్లేదు", "en", "te");
  // Same class, other renderings/directions.
  okPair("No need", "అవసరం లేదు", "en", "te");
  okPair("ఏ సమస్య లేదు", "No problem", "te", "en");
  okPair("పర్వాలేదు", "No worries", "te", "en");
  okPair("చింతించకండి", "No worries", "te", "en");
  okPair("చెడ్డది కాదు", "Not bad", "te", "en");
  okPair("रहने दो", "Never mind", "hi", "en"); // infinitive+दो is not 2
  okPair("जरूरत नहीं है", "No need", "hi", "en");
  okPair("कोई तकलीफ नहीं", "No trouble", "hi", "en");
  okPair("બુરું નહીં", "Not bad", "gu", "en");
  // Flips in the same class still reject.
  assert.ok(kinds("It is needed", "అవసరం లేదు", "en", "te").includes("negation-flip"));
  assert.ok(kinds("అవసరం ఉంది", "I don't need it", "te", "en").includes("negation-flip"));
  assert.ok(kinds("పర్వాలేదు", "I will not come", "te", "en").includes("negation-flip"));
  assert.ok(kinds("పర్వాలేదు", "Don't go, no problem", "te", "en").includes("negation-flip"));
  assert.ok(kinds("Worry", "చింతించకండి", "en", "te").includes("negation-flip"));
  assert.ok(kinds("నేను రాను", "No problem", "te", "en").includes("negation-flip"));
});
check("R3-3 both: Telugu ఇద్దరం inclusive forms", () => {
  okPair("మేమిద్దరం వస్తాం", "We both will come", "te", "en");
  okPair("ఇద్దరం కలుద్దాం", "Let us both meet", "te", "en");
  okPair("We both will come", "మేమిద్దరం వస్తాం", "en", "te");
  okPair("Let us both meet", "ఇద్దరం కలుద్దాం", "en", "te");
  okPair("ముగ్గురం కలుద్దాం", "Let us three meet", "te", "en");
  assert.deepEqual(Q.coverageNumbers("ఇద్దరం", "te"), [2]);
  assert.deepEqual(Q.coverageNumbers("మేమిద్దరం", "te"), [2]);
  assert.ok(kinds("ముగ్గురం వస్తాం", "We both will come", "te", "en")
    .includes("invented-number"), "three for both still rejects");
});
check("R3-4 quarter clocks: ఐదు ముప్పావు, पौने/सवा, પોણા/સવા", () => {
  okPair("ఐదు ముప్పావుకు కలుద్దాం", "Let us meet at quarter to six", "te", "en");
  okPair("Let us meet at quarter to six", "ఐదు ముప్పావుకు కలుద్దాం", "en", "te");
  okPair("पौने पाँच बजे मिलते हैं", "Let us meet at 4:45", "hi", "en");
  okPair("सवा पाँच बजे मिलते हैं", "Let us meet at 5:15", "hi", "en");
  okPair("પોણા પાંચ વાગ્યે મળીએ", "Let us meet at 4:45", "gu", "en");
  okPair("સવા પાંચ વાગ્યે મળીએ", "Let us meet at 5:15", "gu", "en");
  assert.deepEqual(Q.coverageNumbers("ఐదు ముప్పావు", "te"), [5, 45]);
  assert.deepEqual(Q.coverageNumbers("पौने पाँच", "hi"), [4, 45]);
  assert.deepEqual(Q.coverageNumbers("सवा पाँच", "hi"), [5, 15]);
  assert.ok(kinds("ఆరు ముప్పావుకు కలుద్దాం", "quarter to six", "te", "en")
    .includes("invented-number"), "6:45 for quarter to six still rejects");
});


// --- Round 4 QA exact pairs --------------------------------------
check("R4-1 couldn't: రాలేకపోయాను / చేయలేకపోయాను both directions", () => {
  okPair("నేను రాలేకపోయాను", "I couldn't come", "te", "en");
  okPair("I couldn't come", "నేను రాలేకపోయాను", "en", "te");
  okPair("నేను చేయలేకపోయాను", "I couldn't do it", "te", "en");
  okPair("I couldn't do it", "నేను చేయలేకపోయాను", "en", "te");
  assert.ok(kinds("నేను వచ్చాను", "I couldn't come", "te", "en").includes("negation-flip"));
  assert.ok(kinds("I could come", "నేను రాలేకపోయాను", "en", "te").includes("negation-flip"));
});
check("R4-2 negative future 1pl/3pl: వెళ్లము / రాము / వెళ్లరు", () => {
  okPair("మేము వెళ్లము", "We will not go", "te", "en");
  okPair("We will not go", "మేము వెళ్లము", "en", "te");
  okPair("మేము రాము", "We will not come", "te", "en");
  okPair("We will not come", "మేము రాము", "en", "te");
  okPair("వాళ్లు వెళ్లరు", "They will not go", "te", "en");
  okPair("They will not go", "వాళ్లు వెళ్లరు", "en", "te");
  // Affirmative -ము/-రు forms are NOT negation.
  assert.ok(kinds("మేము వెళ్తాము", "We will not go", "te", "en").includes("negation-flip"));
  assert.ok(kinds("వాళ్లు వెళ్తారు", "They will not go", "te", "en").includes("negation-flip"));
  assert.ok(kinds("మేము వస్తాము", "We will not come", "te", "en").includes("negation-flip"));
});
check("R4-3 emphatic idiom: ఏ ఇబ్బందీ / సమస్యా / అవసరమే లేదు", () => {
  okPair("ఏ ఇబ్బందీ లేదు", "No trouble at all", "te", "en");
  okPair("No trouble at all", "ఏ ఇబ్బందీ లేదు", "en", "te");
  okPair("ఏ సమస్యా లేదు", "No problem at all", "te", "en");
  okPair("సమస్యే లేదు", "No problem at all", "te", "en");
  okPair("ఇబ్బందే లేదు", "No trouble at all", "te", "en");
  okPair("అవసరమే లేదు", "No need at all", "te", "en");
  okPair("No need at all", "అవసరమే లేదు", "en", "te");
  assert.ok(kinds("It is needed", "అవసరమే లేదు", "en", "te").includes("negation-flip"));
  assert.ok(kinds("అవసరమే లేదు", "It is needed", "te", "en").includes("negation-flip"));
});
check("R4-4 clocks 11:30/12:30: పదకొండున్నర / పన్నెండున్నర", () => {
  okPair("పదకొండున్నరకు కలుద్దాం", "Let us meet at 11:30", "te", "en");
  okPair("Let us meet at 11:30", "పదకొండున్నరకు కలుద్దాం", "en", "te");
  okPair("పన్నెండున్నరకు కలుద్దాం", "Let us meet at 12:30", "te", "en");
  okPair("Let us meet at 12:30", "పన్నెండున్నరకు కలుద్దాం", "en", "te");
  okPair("పన్నెండుంపావుకు కలుద్దాం", "Let us meet at 12:15", "te", "en");
  assert.deepEqual(Q.coverageNumbers("పదకొండున్నర", "te"), [11, 30]);
  assert.deepEqual(Q.coverageNumbers("పన్నెండున్నర", "te"), [12, 30]);
  assert.ok(kinds("పన్నెండున్నరకు కలుద్దాం", "Let us meet at 11:30", "te", "en")
    .includes("invented-number"), "12:30 for 11:30 still rejects");
});
check("R4-5 plural scales: వేలు / వందలు", () => {
  okPair("రెండు వేలు ఇవ్వండి", "Give two thousand", "te", "en");
  okPair("Give two thousand", "రెండు వేలు ఇవ్వండి", "en", "te");
  okPair("ఐదు వేలు ఇవ్వండి", "Give five thousand", "te", "en");
  okPair("మూడు వందలు ఇవ్వండి", "Give three hundred", "te", "en");
  okPair("Give three hundred", "మూడు వందలు ఇవ్వండి", "en", "te");
  assert.deepEqual(Q.coverageNumbers("రెండు వేలు", "te"), [2000]);
  assert.deepEqual(Q.coverageNumbers("మూడు వందలు", "te"), [300]);
  assert.ok(kinds("మూడు వేలు ఇవ్వండి", "Give two thousand", "te", "en")
    .includes("invented-number"), "three thousand for two still rejects");
});
check("R4-6 minors: పట్టించుకోకండి, చెడ్డగా లేదు, couple=2, Indic hundreds", () => {
  okPair("పట్టించుకోకండి", "Never mind", "te", "en");
  okPair("Never mind", "పట్టించుకోకండి", "en", "te");
  okPair("చెడ్డగా లేదు", "Not bad", "te", "en");
  okPair("Not bad", "చెడ్డగా లేదు", "en", "te");
  okPair("రెండు రోజులు ఆగండి", "Wait a couple of days", "te", "en");
  okPair("Wait a couple of days", "రెండు రోజులు ఆగండి", "en", "te");
  assert.ok(kinds("మూడు రోజులు ఆగండి", "Wait a couple of days", "te", "en")
    .includes("invented-number"), "three days for a couple still rejects");
  okPair("બસો રૂપિયા", "200 rupees", "gu", "en");
  okPair("ત્રણસો રૂપિયા", "300 rupees", "gu", "en");
  okPair("દોઢસો રૂપિયા", "150 rupees", "gu", "en");
  okPair("અઢીસો રૂપિયા", "250 rupees", "gu", "en");
  okPair("ढाई सौ रुपये", "250 rupees", "hi", "en");
  okPair("डेढ़ सौ रुपये", "150 rupees", "hi", "en");
  okPair("सवा सौ रुपये", "125 rupees", "hi", "en");
  okPair("250 rupees", "ढाई सौ रुपये", "en", "hi");
  assert.deepEqual(Q.coverageNumbers("બસો", "gu"), [200]);
  assert.deepEqual(Q.coverageNumbers("દોઢસો", "gu"), [150]);
  assert.deepEqual(Q.coverageNumbers("ढाई सौ", "hi"), [250]);
  assert.deepEqual(Q.coverageNumbers("सवा सौ", "hi"), [125]);
  // Clock specials still read as clocks, not hundreds.
  assert.deepEqual(Q.coverageNumbers("ढाई बजे", "hi"), [2, 30]);
  assert.deepEqual(Q.coverageNumbers("દોઢ વાગ્યે", "gu"), [1, 30]);
  okPair("चिंता की कोई बात नहीं", "Don't worry", "hi", "en");
  okPair("Don't worry", "चिंता की कोई बात नहीं", "en", "hi");
  okPair("कोई बात नहीं", "No problem", "hi", "en");
  assert.ok(kinds("Worry", "चिंता की कोई बात नहीं", "en", "hi").includes("negation-flip"));
});

// --- D4: language-lock / bleed retract at any energy -------------
check("D4 hold: bleed/language-lock shown speculative retracts, never promotes", () => {
  const shown = { heard: "તમે કેમ છો", translated: "How are you", final: false };
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-bleed",
    "retract-invented: bleed gu at rms 0.050"), "retract");
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-bleed"), "retract");
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-no-speech-detected",
    "retract-invented: language-lock: gu script outside selected pair en/te"), "retract");
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-no-speech-detected",
    "language-lock romanised gu"), "retract", "detail alone retracts at real energy");
  // Genuine-speech holds unchanged.
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-duplicate"), "promote-final");
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-quiet-speech"), "hold-failed");
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-no-speech-detected"), "promote-final");
  // Engine: no speculative-shown bleed bypass, retract detail at any rms.
  assert.doesNotMatch(v4, /speculativeShownIds\.has\(turnId\) && turnRms >=/);
  assert.match(v4, /retract-invented: bleed/);
  assert.match(v4, /retract-invented: \$\{lockViolation\}/);
});

// --- D5: stream all-reject emits reset; client clears ------------
const sseDelta = (text) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
await checkAsync("D5 stream: every leg coverage-rejected -> reset after deltas", async () => {
  VT.resetV4TranslateCooldownsForTest();
  const events = [];
  const validate = (t) => Q.translationCoverageViolations(t, "Meet tomorrow", "te", "en")
    .map((v) => v.kind).join(",") || null;
  const r = await VT.translateV4Stream({
    systemPrompt: "s", userText: "Meet tomorrow",
    groqKey: "g", openRouterKey: "o", geminiKey: null, validate,
    fetchFn: async (url) => {
      if (String(url).includes("groq")) {
        return new Response(sseDelta("రేపు ఐదు గంటలకు కలుద్దాం"), { status: 200 });
      }
      return Response.json({ choices: [{ message: { content: "రేపు ఆరు గంటలకు కలుద్దాం" } }] });
    },
    onDelta: (t) => events.push(["delta", t]),
    onReset: () => events.push(["reset"]),
  });
  assert.equal(r.ok, false, "invented-number legs all rejected");
  assert.deepEqual(events.map((e) => e[0]), ["delta", "reset"],
    "reset emitted so invented streamed text is abandoned");
});
await checkAsync("D5 stream: fallback success still resets once then replaces", async () => {
  VT.resetV4TranslateCooldownsForTest();
  const events = [];
  const validate = (t) => Q.translationCoverageViolations(t, "Meet tomorrow", "te", "en")
    .map((v) => v.kind).join(",") || null;
  const r = await VT.translateV4Stream({
    systemPrompt: "s", userText: "Meet tomorrow",
    groqKey: "g", openRouterKey: "o", geminiKey: null, validate,
    fetchFn: async (url) => {
      if (String(url).includes("groq")) {
        return new Response(sseDelta("రేపు ఐదు గంటలకు కలుద్దాం"), { status: 200 });
      }
      return Response.json({ choices: [{ message: { content: "రేపు కలుద్దాం" } }] });
    },
    onDelta: (t) => events.push(["delta", t]),
    onReset: () => events.push(["reset"]),
  });
  assert.equal(r.ok, true);
  assert.deepEqual(events.map((e) => e[0]), ["delta", "reset", "delta"]);
});
check("D5 store: clearTranslated clears interim, heard row stands", () => {
  let turns = T.applyTranscriptTurnPatch([], "p1", "en",
    { heard: "Meet tomorrow", heardFinal: true, turnId: "t1" }, () => "r1").turns;
  turns = T.applyTranscriptTurnPatch(turns, "p1", "en",
    { translated: "రేపు ఐదు గంటలకు కలుద్దాం", turnId: "t1" }, () => "r2").turns;
  assert.ok(turns[0].translated.trim());
  turns = T.applyTranscriptTurnPatch(turns, "p1", "en",
    { translated: "", clearTranslated: true, turnId: "t1" }, () => "r3").turns;
  assert.equal(turns[0].translated, "", "invented streamed text cleared");
  assert.equal(turns[0].heard, "Meet tomorrow", "heard row stands for rescue");
  assert.equal(turns[0].final, false);
  // R3-5 seq race: clear advances translatedSeq, so a throttled
  // trailing interim (older patchSeq) cannot re-add abandoned
  // text; a fresher interim (fallback leg) still lands.
  let seq = T.applyTranscriptTurnPatch([], "p1", "en",
    { heard: "Meet tomorrow", heardFinal: true, turnId: "t9" }, () => "s1").turns;
  seq = T.applyTranscriptTurnPatch(seq, "p1", "en",
    { translated: "", clearTranslated: true, turnId: "t9", patchSeq: 10 }, () => "s2").turns;
  seq = T.applyTranscriptTurnPatch(seq, "p1", "en",
    { translated: "రేపు ఐదు గంటలకు కలుద్దాం", turnId: "t9", patchSeq: 5 }, () => "s3").turns;
  assert.equal(seq[0].translated, "", "stale trailing interim does not re-add cleared text");
  seq = T.applyTranscriptTurnPatch(seq, "p1", "en",
    { translated: "రేపు కలుద్దాం", turnId: "t9", patchSeq: 11 }, () => "s4").turns;
  assert.equal(seq[0].translated, "రేపు కలుద్దాం", "fresher fallback interim lands");
  // Client + sync wiring.
  assert.match(v4, /clearTranslated: true/);
  assert.match(v4, /if \(resetPending\) onInterim\?\.\(""\)/);
  assert.match(page, /clearTranslated: meta\?\.clearTranslated/);
  assert.match(page, /clearTranslated: msg\.clearTranslated/);
});


// --- Round 4 structural: coverage ranking at exhaustion ---------
const rankedValidate = (src) => (t) => Q.coverageValidation(t, src, "te", "en");
await checkAsync("R4-7 stream: all legs soft-coverage -> least-violating shown", async () => {
  VT.resetV4TranslateCooldownsForTest();
  const events = [];
  // Source has 5: Groq invents 6 + drops 5 (score 5), OpenRouter
  // drops 5 only (score 2) — OpenRouter is least-violating.
  const r = await VT.translateV4Stream({
    systemPrompt: "s", userText: "Meet at five tomorrow",
    groqKey: "g", openRouterKey: "o", geminiKey: null,
    validate: rankedValidate("Meet at five tomorrow"),
    fetchFn: async (url) => String(url).includes("groq")
      ? new Response(sseDelta("రేపు ఆరు గంటలకు కలుద్దాం"), { status: 200 })
      : Response.json({ choices: [{ message: { content: "రేపు కలుద్దాం" } }] }),
    onDelta: (t) => events.push(["delta", t]),
    onReset: () => events.push(["reset"]),
  });
  assert.equal(r.ok, true, "turn shown instead of untranslated");
  assert.equal(r.via, "openrouter-d", "least-violating leg wins");
  assert.equal(r.translated, "రేపు కలుద్దాం");
  assert.equal(r.coverageFallback.score, 2);
  assert.deepEqual(events.map((e) => e[0]), ["delta", "reset", "delta"]);
  assert.equal(events[2][1], "రేపు కలుద్దాం");
});
await checkAsync("R4-7 tie: earliest leg wins; non-stream + old chain same rule", async () => {
  VT.resetV4TranslateCooldownsForTest();
  const fetchFn = async (url) => String(url).includes("groq")
    ? Response.json({ choices: [{ message: { content: "రేపు ఐదు గంటలకు కలుద్దాం" } }] })
    : Response.json({ choices: [{ message: { content: "రేపు ఆరు గంటలకు కలుద్దాం" } }] });
  const r = await VT.translateV4({
    systemPrompt: "s", userText: "Meet tomorrow", groqKey: "g",
    openRouterKey: "o", geminiKey: null,
    validate: rankedValidate("Meet tomorrow"), fetchFn,
  });
  assert.equal(r.ok, true);
  assert.equal(r.via, "groq-b", "equal score: earliest leg");
  assert.ok(r.coverageFallback);
  // Old chain (groq -> ernie -> gemini), all soft: least wins.
  const chainFetch = async (url) => {
    const u = String(url);
    if (u.includes("groq")) return Response.json(
      { choices: [{ message: { content: "రేపు ఆరు గంటలకు కలుద్దాం" } }] });
    if (u.includes("openrouter")) return Response.json(
      { choices: [{ message: { content: "రేపు కలుద్దాం" } }] });
    return Response.json({ candidates: [{ content: { parts: [{ text: "రేపు ఏడు గంటలకు కలుద్దాం" }] } }] });
  };
  const r2 = await TC.translateWithFallback({
    systemPrompt: "s", userText: "Meet at five tomorrow", groqKey: "g",
    openRouterKey: "o", geminiKey: "gm",
    validate: rankedValidate("Meet at five tomorrow"), fetchFn: chainFetch,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.via, "ernie", "dropped-only beats invented+dropped");
  assert.ok(r2.coverageFallback);
});
await checkAsync("R4-7 hard/mixed/speculative never show the pick", async () => {
  VT.resetV4TranslateCooldownsForTest();
  // Transliteration (hard) on Groq + soft on OpenRouter: no pick.
  const events = [];
  const r = await VT.translateV4Stream({
    systemPrompt: "s", userText: "Meet tomorrow", groqKey: "g",
    openRouterKey: "o", geminiKey: null,
    validate: rankedValidate("Meet tomorrow"),
    fetchFn: async (url) => String(url).includes("groq")
      ? new Response(sseDelta("Repu kaluddam"), { status: 200 })
      : Response.json({ choices: [{ message: { content: "రేపు ఐదు గంటలకు కలుద్దాం" } }] }),
    onDelta: (t) => events.push(["delta", t]),
    onReset: () => events.push(["reset"]),
  });
  assert.equal(r.ok, false, "transliteration leg poisons the pick");
  assert.deepEqual(events.map((e) => e[0]), ["delta", "reset"], "D5 reset stands");
  // Dec26 live: Groq 429 + soft-coverage alternate DELIVERS
  // (script-clean) instead of 502/Delayed rescue park.
  const r2 = await VT.translateV4({
    systemPrompt: "s", userText: "Meet tomorrow", groqKey: "g",
    openRouterKey: "o", geminiKey: null,
    validate: rankedValidate("Meet tomorrow"),
    fetchFn: async (url) => String(url).includes("groq")
      ? Response.json({}, { status: 429 })
      : Response.json({ choices: [{ message: { content: "రేపు ఐదు గంటలకు కలుద్దాం" } }] }),
  });
  assert.equal(r2.ok, true, "429 + soft coverage delivers Dec26"); assert.ok(r2.coverageFallback);
  // Speculative groqOnly soft partial: never shown as the turn.
  const r3 = await VT.translateV4({
    systemPrompt: "s", userText: "Meet tomorrow", groqKey: "g",
    openRouterKey: "o", geminiKey: "gm", groqOnly: true,
    validate: rankedValidate("Meet tomorrow"),
    fetchFn: async () => Response.json(
      { choices: [{ message: { content: "రేపు ఐదు గంటలకు కలుద్దాం" } }] }),
  });
  assert.equal(r3.ok, false, "speculative coverage-failing partial rejected");
  // Clean leg still wins outright with no fallback flag.
  const r4 = await VT.translateV4({
    systemPrompt: "s", userText: "Meet tomorrow", groqKey: "g",
    openRouterKey: "o", geminiKey: null,
    validate: rankedValidate("Meet tomorrow"),
    fetchFn: async (url) => String(url).includes("groq")
      ? Response.json({ choices: [{ message: { content: "రేపు ఐదు గంటలకు కలుద్దాం" } }] })
      : Response.json({ choices: [{ message: { content: "రేపు కలుద్దాం" } }] }),
  });
  assert.equal(r4.ok, true);
  assert.equal(r4.via, "openrouter-d");
  assert.equal(r4.coverageFallback, undefined);
});

console.log(`\ncommon-sentences: ${checks} checks passed`);
