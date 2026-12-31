/** JTCE r14 voice root-cause guards (Dec 30 23:09 EST r12
 *  call: no voice + no translation). Synthetic only; Rakesh
 *  realtime verdict still gates, verdict ~30% unchanged. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-r14-voice");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/jtce-vnext/speaker.ts", "lib/jtce-vnext/leg-pool.ts",
  "lib/jtce-vnext/flag.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"],
  { cwd: ROOT, stdio: "pipe" });
const S = await import(join(outDir, "speaker.js"));
const LP = await import(join(outDir, "leg-pool.js"));
const FLAG = await import(join(outDir, "flag.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const webspeech = readFileSync(join(ROOT, "lib/call-webspeech.ts"), "utf8");
let n = 0;
const check = (name, fn) => { fn(); n++; console.log("ok", name); };

check("marker r14", () => {
  assert.match(FLAG.JTCE_SPEAKER_MARKER, /20261230-r15/);
});

// Exact r12 failure 1: ring clock desync -> 44-byte WAV.
// Frames flow, stall 40 s (backgrounding), resume; a clause
// in the resumed window must slice real samples, and a
// pre-gap window must slice empty (audio gap, not ASR).
check("slicePcmRing end-anchored after stall", () => {
  const rate = 16000, chunk = 320; // 20 ms frames
  const chunks = [];
  // 2 s of resumed audio ending at wall t=100_000 (post-stall)
  for (let i = 0; i < 100; i++) chunks.push(new Float32Array(chunk).fill(0.5));
  const out = S.slicePcmRing({
    chunks, ringEndMs: 100000, fromMs: 98500, toMs: 99500 });
  assert.ok(out.length >= 15000 && out.length <= 17000, `got ${out.length}`);
  assert.ok(out.length >= S.MIN_CLAUSE_SAMPLES);
  // pre-gap clause window: empty, caller treats as audio gap
  const stale = S.slicePcmRing({
    chunks, ringEndMs: 100000, fromMs: 50000, toMs: 51000 });
  assert.equal(stale.length, 0);
  // degenerate windows
  assert.equal(S.slicePcmRing({ chunks: [], ringEndMs: 1, fromMs: 0, toMs: 9 }).length, 0);
  assert.equal(S.slicePcmRing({ chunks, ringEndMs: 100000, fromMs: 99000, toMs: 99000 }).length, 0);
});

check("empty clause never uploads / burns failure budget", () => {
  assert.match(page, /wav\.samples < MIN_CLAUSE_SAMPLES/);
  assert.match(page, /publishInterimClear\(ev, "audio-gap"\)/);
  assert.match(page, /audio gap — please repeat that/);
  // frame gap drops pre-gap PCM
  assert.match(page, /nowMs - ring\.endMs > 1000\) ring\.chunks = \[\]/);
  assert.match(page, /ring\.endMs = nowMs/);
});

// Exact r12 failure 2: leg deadlines below measured latency.
check("leg deadlines above measured provider latency", () => {
  assert.ok(S.ASR_LEG_TIMEOUT_MS >= 6000);
  assert.ok(S.TRANSLATE_LEG_TIMEOUT_MS >= 8000);
  assert.match(page, /combineAbortSignals\(\s*\[input\.signal, hedgeSignal\], ASR_LEG_TIMEOUT_MS\)/);
  assert.match(page, /AbortSignal\.timeout\(TRANSLATE_LEG_TIMEOUT_MS\)/);
});

// Exact r12 failure 3: slow Gemini primary, starved Groq hedge.
check("measured-fast legs lead both pools", () => {
  const asr = LP.LegPool.asr(0);
  assert.equal(asr.order(0)[0], "groq-whisper");
  const tr = LP.LegPool.translate(0);
  assert.equal(tr.order(0)[0], "groq");
  // hedge budget: groq ASR burst covers a clause burst
  const g = LP.ASR_LEG_BUDGETS.find((b) => b.leg === "groq-whisper");
  assert.ok(g.burst >= 4 && g.perMinute >= 12 && g.perMinute <= g.capPerMinute);
});

check("ASR 400 does not cool the leg", () => {
  assert.match(page, /if \(res\.status !== 400 && res\.status !== 415\) \{\s*session\.asrPool\.recordFailure/);
});

// Exact r12 failure 4: Hear default unstamped, overridden to
// call + en->en silently.
check("Hear default stamped; same-language pill", () => {
  assert.match(page, /R14: Hear-by-default is an explicit stamped choice[\s\S]{0,300}modeStampRef\.current = Date\.now\(\)/);
  assert.match(page, /Both phones are set to/);
  assert.match(page, /change one phone's language to translate/);
});

// Voice: iOS speechSynthesis primed inside the join gesture.
check("TTS primed in unlockAudio gesture", () => {
  assert.match(webspeech, /export function primeSpeechSynthesis/);
  assert.match(page, /const unlockAudio = useCallback\(\(\) => \{\s*\/\/ R14: prime iOS speechSynthesis[\s\S]{0,200}primeSpeechSynthesis\(\)/);
});

console.log(`jtce-r14-voice: ${n} checks passed`);
