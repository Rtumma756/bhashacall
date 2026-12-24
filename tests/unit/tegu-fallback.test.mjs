/**
 * Dec 24 te/gu fallback audit: Hindi/English chunked STT is
 * covered by the parallel Groq Whisper leg, but Telugu/Gujarati
 * backup legs are BOTH Google (live-chunk + gemini-transcribe).
 * A plain 502 cooled nothing, so with OpenRouter cooled a Gemini
 * outage burned a serial probe on both Google legs every turn —
 * no transcript, dropped turns. Fix: plain 502 cools the leg
 * 60 s; a Google leg's plain 502 also cools its Google sibling
 * so the second Google leg is skipped while cooled. Fail fast,
 * re-probe after 60 s, no turn waits on a known-dead leg.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const outDir = join(process.cwd(), ".unit-tmp", "tegu-fallback");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  [
    "tsc", "lib/leg-cooldown.ts",
    "--outDir", outDir,
    "--module", "nodenext", "--target", "es2022",
    "--moduleResolution", "nodenext", "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);
const C = await import(join(outDir, "leg-cooldown.js"));
const v4 = readFileSync("lib/call-v4.ts", "utf8");
const groq = readFileSync("lib/call-groq.ts", "utf8");

let checks = 0;
function check(name, fn) { fn(); checks++; console.log(`ok ${checks} - ${name}`); }
const T0 = 1_700_000_000_000;

check("plain-502 matrix: 502 w/ 5xx-or-absent upstream only", () => {
  assert.equal(C.PLAIN_502_LEG_COOLDOWN_MS, 60_000);
  assert.equal(C.isPlain502(502, null), true);
  assert.equal(C.isPlain502(502, undefined), true);
  assert.equal(C.isPlain502(502, 500), true);
  assert.equal(C.isPlain502(502, 503), true);
  assert.equal(C.isPlain502(502, 502), true);
  assert.equal(C.isPlain502(502, 400), false, "deterministic shape — 10min path");
  assert.equal(C.isPlain502(502, 415), false, "deterministic shape — 10min path");
  assert.equal(C.isPlain502(502, 429), false, "quota — 429 path");
  assert.equal(C.isPlain502(429, null), false);
  assert.equal(C.isPlain502(503, null), false, "no-key stays 503, never cooled");
  assert.equal(C.isPlain502(200, null), false);
  assert.equal(C.isPlain502(null, null), false);
});

check("Google leg plain 502 cools BOTH Google legs 60s (sibling skipped)", () => {
  C.resetLegCooldownsForTest(null);
  const cooled = C.coolLegOnPlain502("v4:live-chunk", 502, 503, T0);
  assert.deepEqual([...cooled].sort(), ["gemini-transcribe", "live-chunk"]);
  assert.equal(C.isLegCooled("v4:live-chunk", T0 + 1_000), true);
  assert.equal(C.isLegCooled("v4:gemini-transcribe", T0 + 1_000), true, "second Google leg skipped while cooled");
  assert.equal(C.isLegCooled("groq:gemini-transcribe", T0 + 1_000), true, "cross-engine same leg");
  assert.equal(C.isLegCooled("v4:openrouter", T0 + 1_000), false, "OpenRouter untouched — te/gu primary still serves");
  assert.equal(C.isLegCooled("v4:groq-whisper", T0 + 1_000), false, "hi/en Groq leg untouched");
  assert.equal(C.isLegCooled("v4:live-chunk", T0 + 59_999), true);
  assert.equal(C.isLegCooled("v4:live-chunk", T0 + 60_001), false, "re-probe after 60s");
  assert.equal(C.isLegCooled("v4:gemini-transcribe", T0 + 60_001), false);
});

check("gemini-transcribe plain 502 (Groq engine) also cools live-chunk sibling", () => {
  C.resetLegCooldownsForTest(null);
  const cooled = C.coolLegOnPlain502("groq:gemini-transcribe", 502, null, T0);
  assert.deepEqual([...cooled].sort(), ["gemini-transcribe", "live-chunk"]);
  assert.equal(C.isLegCooled("v4:live-chunk", T0 + 1_000), true);
});

check("non-Google leg plain 502 cools only itself 60s", () => {
  C.resetLegCooldownsForTest(null);
  assert.deepEqual(C.coolLegOnPlain502("v4:openrouter", 502, 500, T0), ["openrouter"]);
  assert.equal(C.isLegCooled("v4:openrouter", T0 + 1_000), true);
  assert.equal(C.isLegCooled("v4:live-chunk", T0 + 1_000), false, "Google backup still serves te/gu");
  assert.equal(C.isLegCooled("v4:openrouter", T0 + 60_001), false);
  C.resetLegCooldownsForTest(null);
  assert.deepEqual(C.coolLegOnPlain502("groq:whisper", 502, null, T0), ["groq-whisper"]);
  assert.equal(C.isLegCooled("v4:groq-whisper", T0 + 1_000), true);
  assert.equal(C.isLegCooled("groq:gemini-transcribe", T0 + 1_000), false, "Gemini leg still serves");
});

check("deterministic/429/503 responses cool nothing via plain-502 path", () => {
  C.resetLegCooldownsForTest(null);
  assert.deepEqual(C.coolLegOnPlain502("v4:live-chunk", 502, 400, T0), []);
  assert.deepEqual(C.coolLegOnPlain502("v4:live-chunk", 429, null, T0), []);
  assert.deepEqual(C.coolLegOnPlain502("v4:live-chunk", 503, null, T0), []);
  assert.equal(C.isLegCooled("v4:live-chunk", T0 + 1_000), false);
  assert.equal(C.isLegCooled("v4:gemini-transcribe", T0 + 1_000), false, "no sibling cool without plain 502");
});

check("plain-502 cool never shortens a longer deterministic cool", () => {
  C.resetLegCooldownsForTest(null);
  C.coolLeg("v4:live-chunk", C.DETERMINISTIC_LEG_COOLDOWN_MS, T0);
  C.coolLegOnPlain502("v4:gemini-transcribe", 502, null, T0);
  assert.equal(C.isLegCooled("v4:live-chunk", T0 + 61_000), true, "10min deterministic cool stands");
  assert.equal(C.isLegCooled("v4:gemini-transcribe", T0 + 61_000), false, "sibling 60s expired");
});

check("wiring: both engines route plain 502 through the helper + diag", () => {
  assert.match(v4, /coolLegOnPlain502\(`v4:\$\{name\}`, res\.status, upstreamStatus\)/);
  assert.match(v4, /plain 502 — cooled 60s/);
  assert.match(v4, /Google sibling skipped while cooled/);
  assert.match(groq, /coolLegOnPlain502\("groq:gemini-transcribe", res\.status, upstreamStatus\)/);
  assert.match(groq, /coolLegOnPlain502\(name, res\.status, upstreamStatus\)/);
  // Legs still check cooldown before probing (skip while cooled).
  assert.match(v4, /if \(legCooled\("live-chunk"\)\) return null;/);
  assert.match(v4, /if \(legCooled\("gemini-transcribe"\)\) return null;/);
  assert.match(v4, /if \(legCooled\("openrouter"\)\) return null;/);
});

console.log(`tegu-fallback: ${checks} checks pass`);
