/** JTCE r8 — TESTER-R7 exact remainder, meaning-only:
 * fraction-prefix amounts (అర లక్ష wrong-accept), scale
 * stacking, EN N and a half + scale; audit closes
 * (couple/twice/thirds/half-hour), ordinals dispositioned.
 * Actual route handler, mocked providers. Synthetic;
 * phone verdict = Rakesh. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-tester-r8");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(ROOT, ".unit-tmp"), { recursive: true });
const tsconfigPath = join(ROOT, ".unit-tmp", "jtce-tester-r8-tsconfig.json");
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


await check("marker r8", () => {
  assert.match(FLAG.JTCE_SPEAKER_MARKER, /20261230-r13/);
  assert.match(FLAG.JTCE_BUILD_MARKER, /20261230-r13/);
});

// ---- route: correct accepted (tos=1 and tos=2) ----
await check("route tos=2: TE అర లక్ష correct en+hi accepted", async () => {
  providerReply = JSON.stringify({ en: "Give fifty thousand rupees",
    hi: "पचास हज़ार रुपये दीजिए" });
  const r = await pageLeg({ text: "అర లక్ష ఇవ్వండి", from: "te",
    tos: ["en", "hi"], speakerId: "r8tehalf" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.parsed.missing, []);
});
await check("route tos=2: EN one and a half lakh correct te+hi accepted", async () => {
  providerReply = JSON.stringify({ te: "150000 రూపాయలు చెల్లించండి",
    hi: "डेढ़ लाख रुपये दीजिए" });
  const r = await pageLeg({ text: "Pay one and a half lakh rupees",
    tos: ["te", "hi"], speakerId: "r8andhalf" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.parsed.missing, []);
});
await check("route tos=1: EN one thousand crore correct పది బిలియన్లు accepted", async () => {
  providerReply = JSON.stringify({ te: "పది బిలియన్లు రూపాయలు చెల్లించండి" });
  const r = await pageLeg({ text: "Pay one thousand crore rupees",
    tos: ["te"], speakerId: "r8stack" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.parsed.translations.te);
});
await check("route tos=2: HI पौन लाख correct en+te accepted", async () => {
  providerReply = JSON.stringify({ en: "Give seventy five thousand rupees",
    te: "డెబ్బై ఐదు వేలు ఇవ్వండి" });
  const r = await pageLeg({ text: "पौन लाख रुपये दीजिए", from: "hi",
    tos: ["en", "te"], speakerId: "r8hipaun" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.parsed.missing, []);
});
await check("route tos=1: GU પા લાખ correct 'twenty five thousand' accepted", async () => {
  providerReply = JSON.stringify({ en: "Give twenty five thousand rupees" });
  const r = await pageLeg({ text: "પા લાખ રૂપિયા આપો", from: "gu",
    tos: ["en"], speakerId: "r8gupa" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.parsed.translations.en);
});

// ---- route: wrong still rejected, never shown ----
await check("route: TE అర లక్ష wrong 'one lakh' rejected (r7 wrong-accept)", async () => {
  providerReply = JSON.stringify({ en: "Give one lakh rupees" });
  const r = await pageLeg({ text: "అర లక్ష ఇవ్వండి", from: "te",
    tos: ["en"], speakerId: "r8tew" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.en, undefined);
});
await check("route tos=2: EN one and a half lakh wrong 50000/50000 rejected", async () => {
  providerReply = JSON.stringify({ te: "50000 రూపాయలు చెల్లించండి",
    hi: "50000 रुपये दीजिए" });
  const r = await pageLeg({ text: "Pay one and a half lakh rupees",
    tos: ["te", "hi"], speakerId: "r8andhalfw" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.te, undefined);
  assert.equal(r.parsed.translations.hi, undefined);
});
await check("route: EN one thousand crore wrong '1000' rejected", async () => {
  providerReply = JSON.stringify({ te: "1000 రూపాయలు చెల్లించండి" });
  const r = await pageLeg({ text: "Pay one thousand crore rupees",
    tos: ["te"], speakerId: "r8stackw" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.te, undefined);
});
await check("route: GU પોણો લાખ wrong 'one lakh' rejected", async () => {
  providerReply = JSON.stringify({ en: "Give one lakh rupees" });
  const r = await pageLeg({ text: "પોણો લાખ રૂપિયા આપો", from: "gu",
    tos: ["en"], speakerId: "r8guw" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.en, undefined);
});

// ---- fraction-prefix grammar (all four languages) ----
await check("fraction-prefix TE/HI/GU/EN x hundred/thousand/lakh/crore/dozen", () => {
  assert.deepEqual(n("అర లక్ష"), ["50000"]);
  assert.deepEqual(n("పావు లక్ష"), ["25000"]);
  assert.deepEqual(n("ముప్పావు లక్ష"), ["75000"]);
  assert.deepEqual(n("పాతిక లక్ష"), ["25000"]);
  assert.deepEqual(n("అర వంద"), ["50"]);
  assert.deepEqual(n("పావు వంద"), ["25"]);
  assert.deepEqual(n("ముప్పావు వేలు"), ["750"]);
  assert.deepEqual(n("అర కోటి"), ["5000000"]);
  assert.deepEqual(n("అరలక్ష"), ["50000"]); // fused
  assert.deepEqual(n("అర లక్షకు"), ["50000"]); // glued postposition
  assert.deepEqual(n("సగం లక్ష"), ["50000"]);
  assert.deepEqual(n("पौन लाख"), ["75000"]);
  assert.deepEqual(n("पाव लाख"), ["25000"]);
  assert.deepEqual(n("पौन सौ"), ["75"]);
  assert.deepEqual(n("आधा लाख"), ["50000"]);
  assert.deepEqual(n("पौने लाख"), ["75000"]); // r7 modifier form kept
  assert.deepEqual(n("પોણો લાખ"), ["75000"]);
  assert.deepEqual(n("પા લાખ"), ["25000"]);
  assert.deepEqual(n("પોણા લાખ"), ["75000"]); // r7 modifier form kept
  assert.deepEqual(n("અડધો લાખ"), ["50000"]);
  assert.deepEqual(n("quarter of a lakh"), ["25000"]);
  assert.deepEqual(n("a quarter lakh"), ["25000"]);
  assert.deepEqual(n("three-quarter lakh"), ["75000"]);
  assert.deepEqual(n("three quarters of a lakh"), ["75000"]);
  assert.deepEqual(n("half of a lakh"), ["50000"]);
  assert.deepEqual(n("quarter dozen"), ["3"]);
  assert.deepEqual(n("quarter crore"), ["2500000"]);
  assert.deepEqual(n("1/2 lakh"), ["50000"]);
  assert.deepEqual(n("3/4 crore"), ["7500000"]);
  assert.deepEqual(n("1/2"), ["1", "2"]); // date/list never merges
  // bare fraction words count nothing (no new blind spot)
  assert.deepEqual(n("half the boxes"), []);
  assert.deepEqual(n("पाव में दर्द"), []); // पाव = foot
  assert.deepEqual(n("quarter past four"), ["4.25"]); // R13 D4 time idiom
  assert.deepEqual(n("అర డజను"), ["6"]);
  assert.deepEqual(n("आधा दर्जन"), ["6"]);
  assert.deepEqual(n("બે ડઝન"), ["24"]);
  assert.deepEqual(n("రెండు డజన్లు"), ["24"]);
});

// ---- scale stacking ----
await check("scale stacking TE/HI/GU/EN, compound coefficient, remainder", () => {
  assert.deepEqual(n("one thousand crore"), ["10000000000"]);
  assert.deepEqual(n("thousand crore"), ["10000000000"]);
  assert.deepEqual(n("ten thousand crore"), ["100000000000"]);
  assert.deepEqual(n("one lakh crore"), ["1000000000000"]);
  assert.deepEqual(n("fifty thousand crore"), ["500000000000"]);
  assert.deepEqual(n("two thousand five hundred crore"), ["25000000000"]);
  assert.deepEqual(n("one lakh fifty thousand crore"), ["1500000000000"]);
  assert.deepEqual(n("thousand million"), ["1000000000"]);
  assert.deepEqual(n("వేయి కోట్లు"), ["10000000000"]);
  assert.deepEqual(n("లక్ష కోట్లు"), ["1000000000000"]);
  assert.deepEqual(n("యాభై వేల కోట్లు"), ["500000000000"]);
  assert.deepEqual(n("అర లక్ష కోట్లు"), ["500000000000"]);
  assert.deepEqual(n("हज़ार करोड़"), ["10000000000"]);
  assert.deepEqual(n("लाख करोड़"), ["1000000000000"]);
  assert.deepEqual(n("પચાસ હજાર કરોડ"), ["500000000000"]);
  assert.deepEqual(n("one thousand crore fifty lakh"), ["10005000000"]);
  assert.deepEqual(n("one thousand crore and fifty lakh"), ["10005000000"]);
  assert.deepEqual(n("one lakh crore fifty billion"), ["1050000000000"]);
});

// ---- EN N and a half/quarter ----
await check("EN and-a-half/quarter x scale/hundred/dozen/bare/elliptical", () => {
  assert.deepEqual(n("one and a half lakh"), ["150000"]);
  assert.deepEqual(n("two and a half thousand"), ["2500"]);
  assert.deepEqual(n("one and a quarter lakh"), ["125000"]);
  assert.deepEqual(n("one and three quarters lakh"), ["175000"]);
  assert.deepEqual(n("one and a half crore"), ["15000000"]);
  assert.deepEqual(n("twenty-five and a half lakh"), ["2550000"]);
  assert.deepEqual(n("1 and a half lakh"), ["150000"]);
  assert.deepEqual(n("two and a half dozen"), ["30"]);
  assert.deepEqual(n("one and a half hundred"), ["150"]);
  assert.deepEqual(n("one and a half"), ["1.5"]);
  assert.deepEqual(n("one lakh and a half"), ["150000"]);
  assert.deepEqual(n("two hundred and a half"), ["250"]);
  assert.deepEqual(n("dozen and a half"), ["18"]);
  assert.deepEqual(n("one hour and a half"), ["1.5"]);
  assert.deepEqual(n("an hour and a half"), ["1.5"]);
});

// ---- lists never merge (incl. stacked/fraction items) ----
await check("lists never merge: fraction/stacked/and-half items", () => {
  assert.deepEqual(n("అర లక్ష మరియు పావు లక్ష"), ["50000", "25000"]);
  assert.deepEqual(n("అర లక్ష, పావు లక్ష"), ["50000", "25000"]);
  assert.deepEqual(n("half lakh half lakh"), ["50000", "50000"]);
  assert.deepEqual(n("quarter lakh and quarter lakh"), ["25000", "25000"]);
  assert.deepEqual(n("one thousand crore and two thousand crore"),
    ["10000000000", "20000000000"]);
  assert.deepEqual(n("thousand crore, thousand crore"),
    ["10000000000", "10000000000"]);
  assert.deepEqual(n("one thousand crore fifty thousand crore"),
    ["10000000000", "500000000000"]);
  assert.deepEqual(n("one and a half lakh and two lakh"), ["150000", "200000"]);
  assert.deepEqual(n("fifty thousand and fifty thousand"), ["50000", "50000"]);
  assert.deepEqual(n("fifty, thousand"), ["50", "1000"]);
});

// ---- audit: couple/double/third/half-hour closed, ordinals held ----
await check("audit closes: couple/double coefficient, twice, thirds, units", () => {
  assert.deepEqual(n("a couple thousand"), ["2000"]);
  assert.deepEqual(n("couple of hundred"), ["200"]);
  assert.deepEqual(n("couple lakh"), ["200000"]);
  assert.deepEqual(n("double dozen"), ["24"]);
  assert.deepEqual(n("called twice"), ["2"]);
  assert.deepEqual(n("thrice"), ["3"]);
  assert.deepEqual(n("one third"), ["0.333333"]);
  assert.deepEqual(n("two thirds"), ["0.666667"]);
  assert.deepEqual(n("a third of a lakh"), ["33333.333333"]);
  assert.deepEqual(n("half an hour"), ["0.5"]);
  assert.deepEqual(n("అర గంట"), ["0.5"]);
  assert.deepEqual(n("అరగంట"), ["0.5"]); // fused
  assert.deepEqual(n("పావు గంట"), ["0.25"]);
  assert.deepEqual(n("ముప్పావు గంట"), ["0.75"]);
  assert.deepEqual(n("आधा घंटा"), ["0.5"]);
  assert.deepEqual(n("पौन घंटा"), ["0.75"]);
  assert.deepEqual(n("અડધો કલાક"), ["0.5"]);
  assert.deepEqual(n("સવા કલાક"), ["1.25"]);
  assert.deepEqual(n("three quarters of an hour"), ["0.75"]);
  assert.deepEqual(n("ఒక గంట"), ["1"]);
  assert.deepEqual(n("an hour"), ["1"]);
  assert.deepEqual(n("half percent"), ["0.5"]);
  assert.deepEqual(n("అర కిలో"), ["0.5"]);
  // dispositioned, deliberately not counted (polysemy):
  // ordinals first/second/other, bare couple/double.
  assert.deepEqual(n("fourth gate"), []);
  assert.deepEqual(n("నాలుగో గేటు"), []);
  assert.deepEqual(n("चौथा गेट"), []);
  assert.deepEqual(n("ચોથો ગેટ"), []);
  assert.deepEqual(n("a second gate"), []);
  assert.deepEqual(n("a couple of boxes"), []);
  assert.deepEqual(n("double bed"), []);
});

// ---- guard level cross-form ----
await check("checkMeaning cross-form r8: correct accepted, wrong rejected", () => {
  const ok = (heard, s, t, cand) =>
    CTX.checkMeaning({ heard, sourceLang: s, targetLang: t, candidate: cand }).ok;
  assert.equal(ok("అర లక్ష ఇవ్వండి", "te", "en", "Give fifty thousand rupees"), true);
  assert.equal(ok("అర లక్ష ఇవ్వండి", "te", "en", "Give one lakh rupees"), false);
  assert.equal(ok("పావు లక్ష ఇవ్వండి", "te", "hi", "पच्चीस हज़ार रुपये दीजिए"), true);
  assert.equal(ok("Pay one and a half lakh rupees", "en", "gu", "દોઢ લાખ રૂપિયા આપો"), true);
  assert.equal(ok("Pay one and a half lakh rupees", "en", "te", "50000 రూపాయలు చెల్లించండి"), false);
  assert.equal(ok("Pay one thousand crore rupees", "en", "hi", "दस अरब रुपये दीजिए"), true);
  assert.equal(ok("हज़ार करोड़ रुपये दीजिए", "hi", "en", "Give ten billion rupees"), true);
  assert.equal(ok("వేయి కోట్లు ఇవ్వండి", "te", "en", "Give ten billion rupees"), true);
  assert.equal(ok("અડધો કલાક રાહ જુઓ", "gu", "en", "Wait half an hour"), true);
  assert.equal(ok("అర లక్ష ఇవ్వవద్దు", "te", "en", "Do not give fifty thousand"), true);
  assert.equal(ok("అర లక్ష ఇవ్వవద్దు", "te", "en", "Give fifty thousand"), false);
});
console.log(`jtce-tester-r8: ${passed} checks passed`);
