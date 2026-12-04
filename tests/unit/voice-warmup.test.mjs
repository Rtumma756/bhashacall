/**
 * Voice-pick unit test (QUALITY-BAR.md Translation item 6).
 * Proves pickVoiceForLang returns the right voice INSTANTLY from
 * the warmed-up cache — no re-race of the async voice load.
 *
 * Runs in plain node (no browser): compiles lib/voice-warmup.ts
 * with tsc, mocks window.speechSynthesis, and asserts the pick.
 * Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outDir = mkdtempSync(join(tmpdir(), "voice-warmup-"));
execFileSync(
  "npx",
  [
    "tsc",
    "lib/voice-warmup.ts",
    "--target",
    "es2022",
    "--module",
    "nodenext",
    "--moduleResolution",
    "nodenext",
    "--outDir",
    outDir,
    "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);

// Mock speechSynthesis: voices load ASYNC (like iOS — the first
// getVoices() call returns [], the list arrives on voiceschanged).
// The en-US list puts a legacy voice FIRST and a natural one
// second (Dec 4: the pick must prefer the natural voice, not the
// first match).
const voices = [
  { lang: "te-IN", name: "Telugu" },
  { lang: "en-US", name: "English US" },
  { lang: "en-US", name: "Microsoft Aria Online (Natural) - English (United States)" },
  { lang: "hi-IN", name: "Hindi" },
];
let getVoicesCalls = 0;
let loaded = false;
let voicesChangedHandler = null;
globalThis.window = {
  speechSynthesis: {
    getVoices() {
      getVoicesCalls++;
      return loaded ? voices : [];
    },
    addEventListener(_type, fn) {
      voicesChangedHandler = fn;
    },
  },
};

const mod = await import(join(outDir, "voice-warmup.js"));

// Before load: no voice matches (the old code returned the
// browser default here — the pick silently missed).
assert.equal(mod.pickVoiceForLang("te-IN"), null);

// Warm up at app start (getVoices returns [] on iOS until the
// load finishes)… then the voices arrive.
mod.warmUpVoices();
loaded = true;
assert.equal(typeof voicesChangedHandler, "function");
voicesChangedHandler();

const callsBeforePick = getVoicesCalls;
// The pick is synchronous and instant, from the cache…
const start = Date.now();
const te = mod.pickVoiceForLang("te-IN");
const en = mod.pickVoiceForLang("en-US");
const hi = mod.pickVoiceForLang("hi-IN");
const ms = Date.now() - start;
assert.equal(te?.lang, "te-IN");
assert.equal(en?.lang, "en-US");
assert.equal(hi?.lang, "hi-IN");
// Dec 4: within a language the pick prefers a natural voice over
// the first (legacy) match — the translated voice-over must not
// sound robotic when a natural voice is on the phone.
assert.equal(en?.name, "Microsoft Aria Online (Natural) - English (United States)");
assert.ok(ms < 50, `pick took ${ms}ms, expected < 50ms`);
// …and it does NOT re-call getVoices() (no re-race of the load).
assert.equal(getVoicesCalls, callsBeforePick);
// Unknown language -> null (caller uses the browser default).
assert.equal(mod.pickVoiceForLang("xx-YY"), null);
assert.equal(mod.pickVoiceForLang(""), null);

console.log("voice-warmup unit: PASS (pick instant from cache, no getVoices re-race)");
