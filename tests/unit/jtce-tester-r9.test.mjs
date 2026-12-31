/** JTCE r9 — TESTER-R8 §5 FINAL bounded meaning remainder:
 * denominator/part-word fractions (EN fourth..tenth,
 * bare third of a lakh, HI चौथाई/तिहाई + हिस्सा,
 * TE వంతు, GU ભાગ) and EN and-three-quarter variants.
 * Freeze after r9: eleventh+, unit conversions, >2^53,
 * bare ordinals = standing limit. Actual route handler,
 * mocked providers. Synthetic; phone verdict = Rakesh. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-tester-r9");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(ROOT, ".unit-tmp"), { recursive: true });
const tsconfigPath = join(ROOT, ".unit-tmp", "jtce-tester-r9-tsconfig.json");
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
const fmt = (v) => String(Math.round(v * 1e6) / 1e6);

await check("marker r9", () => {
  assert.match(FLAG.JTCE_SPEAKER_MARKER, /20261230-r14/);
  assert.match(FLAG.JTCE_BUILD_MARKER, /20261230-r14/);
});

// ---- route: correct accepted (tos=1 and tos=2) ----
await check("route tos=2: HI चौथाई लाख correct en+te accepted", async () => {
  providerReply = JSON.stringify({ en: "Give twenty five thousand rupees",
    te: "ఇరవై ఐదు వేలు ఇవ్వండి" });
  const r = await pageLeg({ text: "चौथाई लाख रुपये दीजिए", from: "hi",
    tos: ["en", "te"], speakerId: "r9hichauthai" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.parsed.missing, []);
});
await check("route tos=2: EN a fifth of a lakh correct te+hi accepted", async () => {
  providerReply = JSON.stringify({ te: "ఇరవై వేలు రూపాయలు చెల్లించండి",
    hi: "बीस हज़ार रुपये दीजिए" });
  const r = await pageLeg({ text: "Pay a fifth of a lakh rupees",
    tos: ["te", "hi"], speakerId: "r9fifth" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.parsed.missing, []);
});
await check("route tos=2: TE నాలుగో వంతు లక్ష correct en+hi accepted", async () => {
  providerReply = JSON.stringify({ en: "Give twenty five thousand rupees",
    hi: "पच्चीस हज़ार रुपये दीजिए" });
  const r = await pageLeg({ text: "నాలుగో వంతు లక్ష ఇవ్వండి", from: "te",
    tos: ["en", "hi"], speakerId: "r9tevantu" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.parsed.missing, []);
});
await check("route tos=1: GU ચોથો ભાગ લાખ correct 'twenty five thousand' accepted", async () => {
  providerReply = JSON.stringify({ en: "Give twenty five thousand rupees" });
  const r = await pageLeg({ text: "ચોથો ભાગ લાખ રૂપિયા આપો", from: "gu",
    tos: ["en"], speakerId: "r9gubhag" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.parsed.translations.en);
});
await check("route tos=2: EN one and three-quarter lakh correct te+hi accepted", async () => {
  providerReply = JSON.stringify({ te: "లక్ష డెబ్బై ఐదు వేలు చెల్లించండి",
    hi: "एक लाख पचहत्तर हज़ार रुपये दीजिए" });
  const r = await pageLeg({ text: "Pay one and three-quarter lakh rupees",
    tos: ["te", "hi"], speakerId: "r9threequarter" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.parsed.missing, []);
});

// ---- route: wrong still rejected, never shown ----
await check("route: HI चौथाई लाख wrong 'one lakh' rejected (r8 wrong-accept)", async () => {
  providerReply = JSON.stringify({ en: "Give one lakh rupees" });
  const r = await pageLeg({ text: "चौथाई लाख रुपये दीजिए", from: "hi",
    tos: ["en"], speakerId: "r9hiw" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.en, undefined);
});
await check("route tos=2: EN a fifth of a lakh wrong one-lakh/one-lakh rejected", async () => {
  providerReply = JSON.stringify({ te: "ఒక లక్ష రూపాయలు చెల్లించండి",
    hi: "एक लाख रुपये दीजिए" });
  const r = await pageLeg({ text: "Pay a fifth of a lakh rupees",
    tos: ["te", "hi"], speakerId: "r9fifthw" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.te, undefined);
  assert.equal(r.parsed.translations.hi, undefined);
});
await check("route: TE నాలుగో వంతు లక్ష wrong 'one lakh' rejected", async () => {
  providerReply = JSON.stringify({ en: "Give one lakh rupees" });
  const r = await pageLeg({ text: "నాలుగో వంతు లక్ష ఇవ్వండి", from: "te",
    tos: ["en"], speakerId: "r9tew" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.en, undefined);
});
await check("route: GU ચોથો ભાગ લાખ wrong 'one lakh' rejected", async () => {
  providerReply = JSON.stringify({ en: "Give one lakh rupees" });
  const r = await pageLeg({ text: "ચોથો ભાગ લાખ રૂપિયા આપો", from: "gu",
    tos: ["en"], speakerId: "r9guw" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.en, undefined);
});
await check("route tos=2: EN one and three-quarter lakh wrong 75000/75000 rejected", async () => {
  providerReply = JSON.stringify({ te: "75000 రూపాయలు చెల్లించండి",
    hi: "75000 रुपये दीजिए" });
  const r = await pageLeg({ text: "Pay one and three-quarter lakh rupees",
    tos: ["te", "hi"], speakerId: "r9threequarterw" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.te, undefined);
  assert.equal(r.parsed.translations.hi, undefined);
});

// ---- EN denominator matrix (generated, exhaustive in scope) ----
await check("EN denominator third..tenth x numerator x target matrix", () => {
  const DEN = [["third", 3], ["fourth", 4], ["fifth", 5], ["sixth", 6],
    ["seventh", 7], ["eighth", 8], ["ninth", 9], ["tenth", 10]];
  const NUMW = ["one", "two", "three", "four", "five", "six", "seven",
    "eight", "nine"];
  const TGT = [["hundred", 100], ["thousand", 1e3], ["lakh", 1e5],
    ["crore", 1e7], ["dozen", 12]];
  for (const [dw, d] of DEN) {
    for (let num = 1; num < d; num++) {
      for (const [tw, tv] of TGT) {
        assert.deepEqual(n(`${NUMW[num - 1]} ${dw}${num > 1 ? "s" : ""} of a ${tw}`),
          [fmt(num / d * tv)], `${num} ${dw} of ${tw}`);
        assert.deepEqual(n(`${NUMW[num - 1]} ${dw}${num > 1 ? "s" : ""} ${tw}`),
          [fmt(num / d * tv)]);
      }
      assert.deepEqual(n(`${NUMW[num - 1]} ${dw}${num > 1 ? "s" : ""} percent`),
        [fmt(num / d)]);
      assert.deepEqual(n(`${NUMW[num - 1]} ${dw}${num > 1 ? "s" : ""} of an hour`),
        [fmt(num / d)]);
    }
    for (const [tw, tv] of TGT) {
      assert.deepEqual(n(`a ${dw} of a ${tw}`), [fmt(tv / d)]);
      assert.deepEqual(n(`${dw} of a ${tw}`), [fmt(tv / d)]); // bare denom-of
      assert.deepEqual(n(`${dw} of the ${tw}`), [fmt(tv / d)]);
      assert.deepEqual(n(`a ${dw} ${tw}`), [fmt(tv / d)]);
    }
    assert.deepEqual(n(`a ${dw} of an hour`), [fmt(1 / d)]);
    assert.deepEqual(n(`one and a ${dw} lakh`), [fmt((1 + 1 / d) * 1e5)]);
    assert.deepEqual(n(`one and a ${dw} of a lakh`), [fmt((1 + 1 / d) * 1e5)]);
    for (let num = 2; num < d; num++) {
      assert.deepEqual(n(`one and ${NUMW[num - 1]}-${dw}s lakh`),
        [fmt((1 + num / d) * 1e5)]);
      assert.deepEqual(n(`one and ${NUMW[num - 1]} ${dw}s of a lakh`),
        [fmt((1 + num / d) * 1e5)]);
    }
  }
  assert.deepEqual(n("one and three-quarter lakh"), ["175000"]);
  assert.deepEqual(n("one and three quarters of a lakh"), ["175000"]);
  assert.deepEqual(n("one and three quarters lakh"), ["175000"]);
  assert.deepEqual(n("five fourths lakh"), ["125000"]); // improper
  assert.deepEqual(n("2 fifths lakh"), ["40000"]); // digit numerator
  assert.deepEqual(n("a fifth of a billion"), ["200000000"]);
  assert.deepEqual(n("two fifths thousand crore"), ["4000000000"]); // stacking
});

// ---- Indic part-word matrix (generated, exhaustive in scope) ----
await check("Indic part ordinal 3..10 x TE/HI/GU, fraction-first + scale-first", () => {
  const TE = ["మూడో", "నాలుగో", "ఐదో", "ఆరో", "ఏడో", "ఎనిమిదో", "తొమ్మిదో", "పదో"];
  const HI = ["तीसरा", "चौथा", "पाँचवाँ", "छठा", "सातवाँ", "आठवाँ", "नौवाँ", "दसवाँ"];
  const GU = ["ત્રીજો", "ચોથો", "પાંચમો", "છઠ્ઠો", "સાતમો", "આઠમો", "નવમો", "દસમો"];
  for (let k = 0; k < 8; k++) {
    const d = k + 3;
    assert.deepEqual(n(`${TE[k]} వంతు లక్ష`), [fmt(1e5 / d)]);
    assert.deepEqual(n(`${TE[k]} వంతు వేలు`), [fmt(1e3 / d)]);
    assert.deepEqual(n(`${TE[k]} వంతు గంట`), [fmt(1 / d)]);
    assert.deepEqual(n(`${TE[k]} వంతు`), [fmt(1 / d)]); // bare share
    assert.deepEqual(n(`లక్షలో ${TE[k]} వంతు`), [fmt(1e5 / d)]);
    assert.deepEqual(n(`ఒక లక్షలో ${TE[k]} వంతు`), [fmt(1e5 / d)]);
    assert.deepEqual(n(`${HI[k]} हिस्सा लाख`), [fmt(1e5 / d)]);
    assert.deepEqual(n(`${HI[k]} हिस्सा`), [fmt(1 / d)]);
    assert.deepEqual(n(`लाख का ${HI[k]} हिस्सा`), [fmt(1e5 / d)]);
    assert.deepEqual(n(`एक लाख का ${HI[k]} हिस्सा`), [fmt(1e5 / d)]);
    assert.deepEqual(n(`लाख में ${HI[k]} हिस्सा`), [fmt(1e5 / d)]);
    assert.deepEqual(n(`${GU[k]} ભાગ લાખ`), [fmt(1e5 / d)]);
    assert.deepEqual(n(`${GU[k]} ભાગ`), [fmt(1 / d)]);
    assert.deepEqual(n(`લાખનો ${GU[k]} ભાગ`), [fmt(1e5 / d)]);
    assert.deepEqual(n(`લાખમાં ${GU[k]} ભાગ`), [fmt(1e5 / d)]);
    assert.deepEqual(n(`લાખ નો ${GU[k]} ભાગ`), [fmt(1e5 / d)]);
  }
  assert.deepEqual(n("चौथाई लाख"), ["25000"]);
  assert.deepEqual(n("तिहाई लाख"), [fmt(100000 / 3)]);
  assert.deepEqual(n("चौथाई घंटा"), ["0.25"]);
  assert.deepEqual(n("चौथाई हिस्सा लाख"), ["25000"]);
  assert.deepEqual(n("लाख का चौथाई हिस्सा"), ["25000"]);
  assert.deepEqual(n("लाख का चौथाई"), ["25000"]);
  assert.deepEqual(n("लाख का आधा हिस्सा"), ["50000"]);
  assert.deepEqual(n("दो तिहाई लाख"), [fmt(200000 / 3)]);
  assert.deepEqual(n("तीन चौथाई लाख"), ["75000"]);
  assert.deepEqual(n("पाँच लाख का चौथा हिस्सा"), ["125000"]);
  assert.deepEqual(n("एक लाख पचास हज़ार का चौथाई हिस्सा"), ["37500"]);
  assert.deepEqual(n("हज़ार करोड़ का चौथाई हिस्सा"), ["2500000000"]); // stacked
  assert.deepEqual(n("మూడోవంతు లక్ష"), [fmt(100000 / 3)]); // fused
  assert.deepEqual(n("లక్షలోని మూడో వంతు"), [fmt(100000 / 3)]);
  assert.deepEqual(n("అర వంతు లక్ష"), ["50000"]);
  assert.deepEqual(n("અડધો ભાગ લાખ"), ["50000"]);
});

// ---- lists never merge; ordinals/polysemy held; freeze limits ----
await check("lists never merge; bare ordinals held; freeze dispositions", () => {
  assert.deepEqual(n("a fifth of a lakh and a fourth of a lakh"),
    ["20000", "25000"]);
  assert.deepEqual(n("चौथाई लाख और तिहाई लाख"), ["25000", fmt(100000 / 3)]);
  assert.deepEqual(n("మూడో వంతు లక్ష, నాలుగో వంతు లక్ష"),
    [fmt(100000 / 3), "25000"]);
  assert.deepEqual(n("one and three-quarter lakh and two lakh"),
    ["175000", "200000"]);
  assert.deepEqual(n("fourth gate"), []);
  assert.deepEqual(n("fifth gate"), []);
  assert.deepEqual(n("a fifth gate"), []);
  assert.deepEqual(n("నాలుగో గేటు"), []);
  assert.deepEqual(n("चौथा गेट"), []);
  assert.deepEqual(n("ચોથો ગેટ"), []);
  assert.deepEqual(n("a fifth of the boxes"), []);
  assert.deepEqual(n("third of the boxes"), []);
  assert.deepEqual(n("quarter past four"), ["4.25"]); // R13 D4 time idiom
  // Frozen standing limits (TESTER-R8 §5): eleventh+
  // denominators stay guard-blind, never wrong-merged.
  assert.deepEqual(n("eleventh of a lakh"), ["100000"]);
});

// ---- guard level cross-form ----
await check("checkMeaning cross-form r9: correct accepted, wrong rejected", () => {
  const ok = (heard, s, t, cand) =>
    CTX.checkMeaning({ heard, sourceLang: s, targetLang: t, candidate: cand }).ok;
  assert.equal(ok("चौथाई लाख रुपये दीजिए", "hi", "en", "Give twenty five thousand rupees"), true);
  assert.equal(ok("चौथाई लाख रुपये दीजिए", "hi", "en", "Give one lakh rupees"), false);
  assert.equal(ok("Pay a fifth of a lakh rupees", "en", "te", "ఇరవై వేలు రూపాయలు"), true);
  assert.equal(ok("Pay a fifth of a lakh rupees", "en", "te", "ఒక లక్ష రూపాయలు"), false);
  assert.equal(ok("third of a lakh", "en", "hi", "तिहाई लाख"), true);
  assert.equal(ok("लाख का चौथाई हिस्सा", "hi", "en", "a quarter of a lakh"), true);
  assert.equal(ok("Pay one and three quarters of a lakh", "en", "gu", "પોણા બે લાખ"), true);
  assert.equal(ok("चौथाई लाख मत दीजिए", "hi", "en", "Do not give twenty five thousand"), true);
  assert.equal(ok("चौथाई लाख मत दीजिए", "hi", "en", "Give twenty five thousand"), false);
});
console.log(`jtce-tester-r9: ${passed} checks passed`);
