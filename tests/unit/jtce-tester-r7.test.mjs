/** JTCE r7 — TESTER-R6 exact remainder, meaning-only:
 * Indic (TE/HI/GU) number compounds, English decimal-scale,
 * billion/trillion. Actual route handler, mocked providers.
 * Synthetic; phone verdict = Rakesh. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-tester-r7");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(ROOT, ".unit-tmp"), { recursive: true });
const tsconfigPath = join(ROOT, ".unit-tmp", "jtce-tester-r7-tsconfig.json");
writeFileSync(tsconfigPath, JSON.stringify({
  compilerOptions: { outDir, module: "commonjs", target: "es2022",
    moduleResolution: "node", skipLibCheck: true, esModuleInterop: true,
    baseUrl: ROOT, paths: { "@/*": ["./*"] }, strict: true },
  files: ["app/api/groq-translate/route.ts",
    "lib/jtce-vnext/context-engine.ts", "lib/jtce-vnext/flag.ts",
    "lib/jtce-vnext/translate-contract.ts",
  ].map((f) => join(ROOT, f)),
}));
execFileSync("npx", ["tsc", "-p", tsconfigPath], { cwd: ROOT, stdio: "pipe" });
const rewrite = (dir) => {
  for (const name of readdirSync(dir)) {
    const f = join(dir, name);
    if (statSync(f).isDirectory()) rewrite(f);
    else if (name.endsWith(".js")) {
      const src = readFileSync(f, "utf8");
      const out = src.replace(/require\("@\/([^"]+)"\)/g, (_m, rest) => {
        let rel = relative(dirname(f), join(outDir, rest));
        if (!rel.startsWith(".")) rel = `./${rel}`;
        return `require(${JSON.stringify(rel)})`;
      });
      if (out !== src) writeFileSync(f, out);
    }
  }
};
rewrite(outDir);
process.env.GEMINI_API_KEY = "test-gemini-key";
process.env.GROQ_API_KEY = "test-groq-key";
process.env.OPENROUTER_API_KEY = "test-or-key";
delete process.env.TRANSLATE_FORCE_GEMINI;
const CTX = await import(join(outDir, "lib", "jtce-vnext", "context-engine.js"));
const FLAG = await import(join(outDir, "lib", "jtce-vnext", "flag.js"));
const TC = await import(join(outDir, "lib", "jtce-vnext", "translate-contract.js"));
const route = await import(join(outDir, "app", "api", "groq-translate", "route.js"));
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`ok: ${name}`); };
let providerReply = "{}";
globalThis.fetch = async (url) => {
  if (String(url).includes("generativelanguage")) {
    return { status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: providerReply }] } }] }) };
  }
  return { status: 200, json: async () => ({ choices: [{ message: { content: providerReply } }] }) };
};
async function pageLeg({ text, from = "en", tos, speakerId }) {
  const body = TC.buildTranslateMultiBody({ text, from, tos, context: [], speakerId });
  const res = await route.POST(new Request("http://test/api/groq-translate", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
  const data = await res.json();
  return { status: res.status, data, parsed: TC.parseTranslateMultiResponse(data, tos) };
}
const n = (t) => CTX.numbersIn(t);

await check("marker r7", () => {
  assert.match(FLAG.JTCE_SPEAKER_MARKER, /20261230-r14/);
  assert.match(FLAG.JTCE_BUILD_MARKER, /20261230-r14/);
});

// ---- route: correct accepted (tos=1 and tos=2) ----
await check("route tos=1: TE యాభై వేలు correct 'fifty thousand' accepted", async () => {
  providerReply = JSON.stringify({ en: "Give fifty thousand rupees" });
  const r = await pageLeg({ text: "యాభై వేలు ఇవ్వండి", from: "te",
    tos: ["en"], speakerId: "r7te50k" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.match(r.parsed.translations.en, /fifty thousand/);
});
await check("route tos=2: EN one point five lakh correct 150000 te+hi accepted", async () => {
  providerReply = JSON.stringify({ te: "150000 రూపాయలు చెల్లించండి",
    hi: "150000 रुपये दीजिए" });
  const r = await pageLeg({ text: "Pay one point five lakh rupees",
    tos: ["te", "hi"], speakerId: "r7dec" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.parsed.missing, []);
});
await check("route tos=1: EN two billion correct రెండు వందల కోట్లు accepted", async () => {
  providerReply = JSON.stringify({ te: "రెండు వందల కోట్లు రూపాయలు చెల్లించండి" });
  const r = await pageLeg({ text: "Pay two billion rupees",
    tos: ["te"], speakerId: "r7bil" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.parsed.translations.te);
});
await check("route tos=2: HI पचास हज़ार correct en+te accepted", async () => {
  providerReply = JSON.stringify({ en: "Give fifty thousand rupees",
    te: "యాభై వేలు ఇవ్వండి" });
  const r = await pageLeg({ text: "पचास हज़ार रुपये दीजिए", from: "hi",
    tos: ["en", "te"], speakerId: "r7hi50k" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.parsed.missing, []);
});
await check("route tos=1: GU પચાસ હજાર correct 'fifty thousand' accepted", async () => {
  providerReply = JSON.stringify({ en: "Give fifty thousand rupees" });
  const r = await pageLeg({ text: "પચાસ હજાર રૂપિયા આપો", from: "gu",
    tos: ["en"], speakerId: "r7gu50k" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.parsed.translations.en);
});

// ---- route: wrong still rejected, never shown ----
await check("route: TE యాభై వేలు wrong 'Give 50' rejected (r6 wrong-accept)", async () => {
  providerReply = JSON.stringify({ en: "Give 50 rupees" });
  const r = await pageLeg({ text: "యాభై వేలు ఇవ్వండి", from: "te",
    tos: ["en"], speakerId: "r7tew" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.en, undefined);
});
await check("route: EN two billion wrong '2 రూపాయలు' rejected", async () => {
  providerReply = JSON.stringify({ te: "2 రూపాయలు చెల్లించండి" });
  const r = await pageLeg({ text: "Pay two billion rupees",
    tos: ["te"], speakerId: "r7bilw" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.te, undefined);
});
await check("route: EN one point five lakh wrong 15000 rejected", async () => {
  providerReply = JSON.stringify({ te: "15000 రూపాయలు చెల్లించండి" });
  const r = await pageLeg({ text: "Pay one point five lakh rupees",
    tos: ["te"], speakerId: "r7decw" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.te, undefined);
});

// ---- Indic compound grammar ----
await check("TE compounds: tens x hundred/thousand/lakh/crore, oblique, fused, half, decimal", () => {
  assert.deepEqual(n("యాభై వేలు"), ["50000"]);
  assert.deepEqual(n("యాభై వేల రూపాయలు"), ["50000"]);
  assert.deepEqual(n("రెండు వందల యాభై"), ["250"]);
  assert.deepEqual(n("రెండు వందల యాభై ఐదు"), ["255"]);
  assert.deepEqual(n("రెండు వందల యాభై వేలు"), ["250000"]);
  assert.deepEqual(n("ఒక లక్ష యాభై వేలు"), ["150000"]);
  assert.deepEqual(n("రెండు లక్షల యాభై వేల రూపాయలు"), ["250000"]);
  assert.deepEqual(n("ఇరవై ఐదు"), ["25"]);
  assert.deepEqual(n("యాభై ఐదు వేలు"), ["55000"]);
  assert.deepEqual(n("నూట యాభై"), ["150"]);
  assert.deepEqual(n("వెయ్యి ఐదు వందలు"), ["1500"]);
  assert.deepEqual(n("రెండు వేల ఇరవై ఆరు"), ["2026"]);
  assert.deepEqual(n("ఒక కోటి ఇరవై లక్షలు"), ["12000000"]);
  assert.deepEqual(n("ఒకటిన్నర లక్ష"), ["150000"]);
  assert.deepEqual(n("రెండున్నర లక్షలు"), ["250000"]);
  assert.deepEqual(n("ఒకటి పాయింట్ ఐదు లక్షలు"), ["150000"]);
  assert.deepEqual(n("యాభైవేలు"), ["50000"]); // fused, no space
  assert.deepEqual(n("యాభై వేలకు"), ["50000"]); // glued postposition
  assert.deepEqual(n("ఒక లక్ష"), ["100000"]);
  assert.deepEqual(n("ఒక పెట్టె"), []); // article, not a number
  assert.deepEqual(n("50 వేలు"), ["50000"]); // digit + Indic scale
  assert.deepEqual(n("fifty వేలు"), ["50000"]); // code-mix
  assert.deepEqual(n("యాభై thousand"), ["50000"]); // code-mix
});
await check("HI compounds: distinct 21-99, scales, half-forms, modifiers, decimal, arab", () => {
  assert.deepEqual(n("पचास हज़ार"), ["50000"]);
  assert.deepEqual(n("दो सौ पचास"), ["250"]);
  assert.deepEqual(n("दो सौ और पचास"), ["250"]);
  assert.deepEqual(n("एक लाख पचास हज़ार"), ["150000"]);
  assert.deepEqual(n("पचपन हज़ार"), ["55000"]);
  assert.deepEqual(n("पच्चीस हज़ार"), ["25000"]);
  assert.deepEqual(n("इक्यावन"), ["51"]);
  assert.deepEqual(n("उनतालीस"), ["39"]);
  assert.deepEqual(n("उनचालीस"), ["39"]);
  assert.deepEqual(n("इकहत्तर"), ["71"]);
  assert.deepEqual(n("निन्यानवे"), ["99"]);
  assert.deepEqual(n("एक हज़ार पाँच सौ"), ["1500"]);
  assert.deepEqual(n("दो हज़ार छब्बीस"), ["2026"]);
  assert.deepEqual(n("एक करोड़ बीस लाख"), ["12000000"]);
  assert.deepEqual(n("ढाई लाख"), ["250000"]);
  assert.deepEqual(n("डेढ़ लाख"), ["150000"]);
  assert.deepEqual(n("साढ़े तीन लाख"), ["350000"]);
  assert.deepEqual(n("सवा लाख"), ["125000"]);
  assert.deepEqual(n("पौने दो लाख"), ["175000"]);
  assert.deepEqual(n("एक दशमलव पाँच लाख"), ["150000"]);
  assert.deepEqual(n("दो अरब"), ["2000000000"]);
});
await check("GU compounds: distinct 21-99, fused hundreds, half-forms, decimal, abaj", () => {
  assert.deepEqual(n("પચાસ હજાર"), ["50000"]);
  assert.deepEqual(n("બસો પચાસ"), ["250"]);
  assert.deepEqual(n("બે સો પચાસ"), ["250"]);
  assert.deepEqual(n("એક લાખ પચાસ હજાર"), ["150000"]);
  assert.deepEqual(n("પંચાવન હજાર"), ["55000"]);
  assert.deepEqual(n("પચ્ચીસ હજાર"), ["25000"]);
  assert.deepEqual(n("એકાવન"), ["51"]);
  assert.deepEqual(n("ઓગણચાલીસ"), ["39"]);
  assert.deepEqual(n("એકોતેર"), ["71"]);
  assert.deepEqual(n("નવાણું"), ["99"]);
  assert.deepEqual(n("બે હજાર છવ્વીસ"), ["2026"]);
  assert.deepEqual(n("અઢી લાખ"), ["250000"]);
  assert.deepEqual(n("દોઢ લાખ"), ["150000"]);
  assert.deepEqual(n("સાડા ત્રણ લાખ"), ["350000"]);
  assert.deepEqual(n("એક દશાંશ પાંચ લાખ"), ["150000"]);
  assert.deepEqual(n("બે અબજ"), ["2000000000"]);
});
await check("lists never merge (Indic + EN, connector/equal/barrier)", () => {
  assert.deepEqual(n("పదిహేను మరియు పదిహేను"), ["15", "15"]);
  assert.deepEqual(n("యాభై వేలు మరియు యాభై వేలు"), ["50000", "50000"]);
  assert.deepEqual(n("యాభై వేలు, ఇరవై వేలు"), ["50000", "20000"]);
  assert.deepEqual(n("पंद्रह और पंद्रह"), ["15", "15"]);
  assert.deepEqual(n("પંદર અને પંદર"), ["15", "15"]);
  assert.deepEqual(n("fifteen and fifteen"), ["15", "15"]);
  assert.deepEqual(n("fifty thousand and fifty thousand"), ["50000", "50000"]);
  assert.deepEqual(n("fifty thousand and twenty thousand"), ["50000", "20000"]);
  assert.deepEqual(n("fifty thousand, twenty thousand"), ["50000", "20000"]);
  assert.deepEqual(n("two hundred, fifty"), ["200", "50"]);
  assert.deepEqual(n("two hundred and two hundred"), ["200", "200"]);
  assert.deepEqual(n("gate four and gate five"), ["4", "5"]);
  assert.deepEqual(n("gate 4, 5"), ["4", "5"]);
  assert.deepEqual(n("Pay fifty thousand. Twenty boxes"), ["50000", "20"]);
  // connector is the explicit join: still compounds
  assert.deepEqual(n("one lakh, and fifty thousand"), ["150000"]);
  assert.deepEqual(n("a lakh and fifty thousand"), ["150000"]);
});

// ---- English decimal-scale / billion / trillion / dozen ----
await check("EN decimal-scale, billion/trillion, digit+scale, dozen, minus", () => {
  assert.deepEqual(n("one point five lakh"), ["150000"]);
  assert.deepEqual(n("one point five million"), ["1500000"]);
  assert.deepEqual(n("two point five thousand"), ["2500"]);
  assert.deepEqual(n("point five lakh"), ["50000"]);
  assert.deepEqual(n("one point five five lakh"), ["155000"]);
  assert.deepEqual(n("one point five"), ["1.5"]);
  assert.deepEqual(n("two billion"), ["2000000000"]);
  assert.deepEqual(n("two trillion"), ["2000000000000"]);
  assert.deepEqual(n("one point five billion"), ["1500000000"]);
  assert.deepEqual(n("one billion two hundred million"), ["1200000000"]);
  assert.deepEqual(n("1.5 lakh"), ["150000"]);
  assert.deepEqual(n("1.50 lakh"), ["150000"]);
  assert.deepEqual(n("50 thousand"), ["50000"]);
  assert.deepEqual(n("1,50,000"), ["150000"]);
  assert.deepEqual(n("50,000"), ["50000"]);
  assert.deepEqual(n("a dozen"), ["12"]);
  assert.deepEqual(n("two dozen"), ["24"]);
  assert.deepEqual(n("half a dozen"), ["6"]);
  assert.deepEqual(n("half a lakh"), ["50000"]);
  assert.deepEqual(n("half the boxes"), []);
  assert.deepEqual(n("fifty lakhs"), ["5000000"]);
  assert.deepEqual(n("lakhs of rupees"), []);
  assert.deepEqual(n("minus five"), ["-5"]);
  assert.deepEqual(n("-5 degrees"), ["-5"]);
  assert.deepEqual(n("4-5"), ["4", "5"]);
  // deliberate: year-style stays a list (wrong-accept guard)
  assert.deepEqual(n("twenty twenty six"), ["20", "26"]);
  assert.deepEqual(n("two thousand twenty six"), ["2026"]);
});
await check("r6 English compounds unchanged", () => {
  assert.deepEqual(n("two hundred and fifty"), ["250"]);
  assert.deepEqual(n("one thousand five hundred"), ["1500"]);
  assert.deepEqual(n("one thousand and five hundred"), ["1500"]);
  assert.deepEqual(n("one thousand five hundred and twenty five"), ["1525"]);
  assert.deepEqual(n("twenty five hundred"), ["2500"]);
  assert.deepEqual(n("two lakh rupees"), ["200000"]);
  assert.deepEqual(n("one crore twenty lakh"), ["12000000"]);
  assert.deepEqual(n("a hundred"), ["100"]);
  assert.deepEqual(n("hundred and fifty"), ["150"]);
  assert.deepEqual(n("four five hundred"), ["4", "500"]);
  assert.deepEqual(n("ten thousand and ten"), ["10010"]);
  assert.deepEqual(n("two hundred five hundred"), ["200", "500"]);
});

// ---- guard level: cross-form correct accepted, wrong rejected ----
await check("checkMeaning cross-form: correct accepted, wrong rejected, negation held", () => {
  const ok = (heard, s, t, cand) =>
    CTX.checkMeaning({ heard, sourceLang: s, targetLang: t, candidate: cand }).ok;
  assert.equal(ok("యాభై వేలు ఇవ్వండి", "te", "en", "Give fifty thousand rupees"), true);
  assert.equal(ok("యాభై వేలు ఇవ్వండి", "te", "en", "Give 50 rupees"), false);
  assert.equal(ok("యాభై వేలు ఇవ్వండి", "te", "en", "Give five thousand rupees"), false);
  assert.equal(ok("Pay one point five lakh rupees", "en", "te", "150000 రూపాయలు చెల్లించండి"), true);
  assert.equal(ok("Pay one point five lakh rupees", "en", "hi", "डेढ़ लाख रुपये दीजिए"), true);
  assert.equal(ok("Pay one point five lakh rupees", "en", "gu", "દોઢ લાખ રૂપિયા આપો"), true);
  assert.equal(ok("Pay one point five lakh rupees", "en", "te", "15000 రూపాయలు చెల్లించండి"), false);
  assert.equal(ok("Pay two billion rupees", "en", "te", "రెండు వందల కోట్లు రూపాయలు చెల్లించండి"), true);
  assert.equal(ok("Pay two billion rupees", "en", "hi", "दो अरब रुपये दीजिए"), true);
  assert.equal(ok("Pay two billion rupees", "en", "te", "2 రూపాయలు చెల్లించండి"), false);
  assert.equal(ok("पचास हज़ार रुपये दीजिए", "hi", "te", "యాభై వేలు ఇవ్వండి"), true);
  assert.equal(ok("પચાસ હજાર રૂપિયા આપો", "gu", "en", "Give fifty thousand rupees"), true);
  assert.equal(ok("પચાસ હજાર રૂપિયા આપો", "gu", "en", "Give fifty rupees"), false);
  assert.equal(ok("యాభై వేలు ఇవ్వవద్దు", "te", "en", "Do not give fifty thousand"), true);
  assert.equal(ok("యాభై వేలు ఇవ్వవద్దు", "te", "en", "Give fifty thousand"), false);
});
console.log(`jtce-tester-r7: ${passed} checks passed`);
