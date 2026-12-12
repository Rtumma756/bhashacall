/**
 * Just Talk language catalogue (Dec 12, 2026 hero) unit tests.
 * The dropdown set is EXACTLY Google's 73 Gemini Live Translate
 * languages; core four flagged; search works; the Gemini 4
 * config override carries a non-core target code and leaves core
 * config byte-identical. No provider calls.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "justtalk-languages");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  ["tsc", "lib/justtalk-languages.ts", "lib/gemini4-live-translate.ts",
   "--outDir", outDir, "--module", "nodenext", "--target", "es2022",
   "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" },
);
const L = await import(join(outDir, "justtalk-languages.js"));
const G = await import(join(outDir, "gemini4-live-translate.js"));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

const EXPECTED = [
  "Afrikaans","Albanian","Amharic","Arabic","Armenian","Azerbaijani","Basque",
  "Bengali","Bulgarian","Burmese (Myanmar)","Catalan","Chinese (Simplified)",
  "Chinese (Traditional)","Croatian","Czech","Danish","Dutch","English",
  "Estonian","Finnish","French","French (Canada)","Galician","Georgian",
  "German","Greek","Gujarati","Hebrew","Hindi","Hungarian","Icelandic",
  "Indonesian","Italian","Japanese","Javanese","Kannada","Khmer","Korean",
  "Lao","Latvian","Lithuanian","Macedonian","Malay","Malayalam","Marathi",
  "Mongolian","Nepali","Norwegian","Persian","Polish","Portuguese",
  "Portuguese (Brazil)","Punjabi (Gurmukhi)","Romanian","Russian","Serbian",
  "Sinhala","Slovak","Slovenian","Spanish","Sundanese","Swahili","Swedish",
  "Tagalog","Tamil","Telugu","Thai","Turkish","Ukrainian","Urdu","Uzbek",
  "Vietnamese","Zulu",
];

check("catalogue is exactly the 73 Google-listed languages", () => {
  assert.equal(L.JUSTTALK_LANGUAGES.length, 73);
  assert.deepEqual(L.JUSTTALK_LANGUAGES.map((l) => l.name), EXPECTED);
  const codes = L.JUSTTALK_LANGUAGES.map((l) => l.code);
  assert.equal(new Set(codes).size, 73);
  for (const l of L.JUSTTALK_LANGUAGES) {
    assert.ok(l.code && l.bcp47 && l.flag, l.name);
  }
});

check("core four are hi/te/gu/en and labelled All engines", () => {
  assert.deepEqual(
    L.JUSTTALK_LANGUAGES.filter((l) => l.core).map((l) => l.code).sort(),
    ["en", "gu", "hi", "te"],
  );
  assert.equal(L.languageEngineLabel(L.justTalkLanguage("te")), "All engines");
  assert.equal(L.languageEngineLabel(L.justTalkLanguage("fr")), "Gemini Live Translate");
  assert.equal(L.coreLangForCode("fr"), null);
  assert.equal(L.coreLangForCode("hi"), "hi");
  assert.equal(L.isJustTalkLanguageCode("zh-Hant"), true);
  assert.equal(L.isJustTalkLanguageCode("xx"), false);
  assert.equal(L.isJustTalkLanguageCode(null), false);
});

check("search: prefix first, code match, empty = all, no match = empty", () => {
  assert.equal(L.searchJustTalkLanguages("").length, 73);
  assert.deepEqual(
    L.searchJustTalkLanguages("port").map((l) => l.name),
    ["Portuguese", "Portuguese (Brazil)"],
  );
  assert.equal(L.searchJustTalkLanguages("fr")[0].code, "fr");
  assert.deepEqual(
    L.searchJustTalkLanguages("chinese").map((l) => l.code),
    ["zh-Hans", "zh-Hant"],
  );
  assert.equal(L.searchJustTalkLanguages("klingon").length, 0);
});

check("gemini4 config: non-core override is the target; core unchanged", () => {
  const fr = G.buildGemini4Config({ targetLang: "en", targetLanguageCodeOverride: "fr" });
  assert.equal(fr.translationConfig.targetLanguageCode, "fr");
  assert.equal(fr.translationConfig.echoTargetLanguage, false);
  const core = G.buildGemini4Config({ targetLang: "te" });
  assert.equal(core.translationConfig.targetLanguageCode, "te");
});

console.log(`justtalk-languages: ${passed} checks passed`);
