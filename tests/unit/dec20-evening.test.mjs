/**
 * Dec 20, 2026 21:19 EST log — JusTalk systemic round (Preview).
 * Groq gpt-oss-120b RPM 10 exhausted: speculative 429, final
 * translate dropped 21:19:34/21:20:02, shed 60 s; echo both ways
 * (TTS self-pickup + same-room cross-talk), host hallucination
 * repeated x2, both phones stuck in "Translating…".
 * Stubbed only — no provider calls, synthetic text only.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "dec20-evening");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/v5-mode-policy.ts", "lib/echo-guard.ts",
  "lib/hallucination-guard.ts", "lib/v5-latency.ts",
  "lib/translation-quality.ts", "lib/v4-translate.ts",
  "--target", "es2022", "--module", "nodenext", "--moduleResolution", "nodenext",
  "--outDir", outDir, "--skipLibCheck", "--strict",
], { cwd: ROOT, stdio: "pipe" });
const P = await import(join(outDir, "v5-mode-policy.js"));
const E = await import(join(outDir, "echo-guard.js"));
const H = await import(join(outDir, "hallucination-guard.js"));
const L = await import(join(outDir, "v5-latency.js"));
const Q = await import(join(outDir, "translation-quality.js"));
const V4T = await import(join(outDir, "v4-translate.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
const route = readFileSync(join(ROOT, "app/api/v4/translate/route.ts"), "utf8");

let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log(`ok ${checks} - ${name}`); };
const acheck = async (name, fn) => { await fn(); checks++; console.log(`ok ${checks} - ${name}`); };
const T0 = 1_700_000_000_000;
const clear = { turnRms: 0.02, gate: 0.0012, speechMs: 1200, peakRms: 0.05 };
const ambient = { turnRms: 0.002, gate: 0.0012, speechMs: 300, peakRms: 0.003 };

check("1 QA NO SHIP d6faf61: mic never held by audible TTS in normal calls", () => {
  // Overlap/barge-in during a voice-over must leave the phone.
  assert.equal(P.micTrackEnabled({ userMuted: false, mode: "translated", floor: "open", voiceOverPlaying: true }), true);
  assert.equal(P.micTrackEnabled({ userMuted: false, mode: "moderated", floor: "mine", voiceOverPlaying: true }), true);
  assert.equal(P.micTrackEnabled({ userMuted: false, mode: "call", floor: "open", voiceOverPlaying: true }), true);
  // Only user mute + Moderated waiting floor hold.
  assert.equal(P.micTrackEnabled({ userMuted: true, mode: "translated", floor: "open", voiceOverPlaying: false }), false);
  assert.equal(P.micTrackEnabled({ userMuted: false, mode: "moderated", floor: "theirs", voiceOverPlaying: false }), false);
  assert.ok(!/micHeldForAudibleTts|ttsMicTail|TTS_MIC_TAIL_MS/.test(page), "no TTS mic hold/tail in page");
});

check("2 fingerprint registry: peer source + translated suppress other-turn interim+final, never self", () => {
  const r = new E.EchoGuardRegistry();
  r.recordPlayed("we will meet tomorrow morning at the office", "peer-source", T0,
    { speakerId: "peer1", turnKey: "peer1|sync-peer1-v4-1" });
  r.recordPlayed("हम कल सुबह ऑफिस में मिलेंगे", "peer-translated", T0,
    { speakerId: "peer1", turnKey: "peer1|sync-peer1-v4-1" });
  // Same turn growing/final: never self-suppresses.
  assert.equal(r.check("we will meet tomorrow morning at the office",
    { isFinal: true, nowMs: T0 + 1000, speakerId: "peer1", turnKey: "peer1|sync-peer1-v4-1" }).suppress, false);
  assert.equal(r.check("we will meet tomorrow morning",
    { isFinal: false, nowMs: T0 + 1000, speakerId: "peer1", turnKey: "peer1|sync-peer1-v4-1" }).suppress, false);
  // Cross-talk attributed to me (different turn): final suppressed.
  const fin = r.check("we will meet tomorrow morning at the office",
    { isFinal: true, nowMs: T0 + 2000, speakerId: "me", turnKey: "me|v4-9" });
  assert.equal(fin.suppress, true); assert.equal(fin.source, "peer-source");
  // Interim cross-talk suppressed in strong window.
  assert.equal(r.check("we will meet tomorrow morning at",
    { isFinal: false, nowMs: T0 + 1500, speakerId: "me", turnKey: "me|v4-9" }).suppress, true);
  // TTS pickup attributed to the peer on a different turn.
  const tts = r.check("हम कल सुबह ऑफिस में मिलेंगे",
    { isFinal: true, nowMs: T0 + 2500, speakerId: "peer1", turnKey: "peer1|v4-7" });
  assert.equal(tts.suppress, true); assert.equal(tts.source, "peer-translated");
  // Genuine reply quoting a few words survives.
  assert.equal(r.check("tomorrow morning works but the office is closed for me",
    { isFinal: true, nowMs: T0 + 2000, speakerId: "me", turnKey: "me|v4-10" }).suppress, false);
  // QA NO SHIP d6faf61 genuine-speech cases (normal remote call):
  // genuine repeat/agreement AFTER the concurrent window survives
  // (old window: duration + 12 s tail deleted it).
  assert.equal(r.check("we will meet tomorrow morning at the office",
    { isFinal: true, nowMs: T0 + 6000, speakerId: "me", turnKey: "me|v4-11" }).suppress, false,
    "genuine repeat 6s later survives");
  assert.equal(r.check("we will meet tomorrow morning at the office",
    { isFinal: true, nowMs: T0 + 6000, speakerId: "peer1", turnKey: "peer1|v4-12" }).suppress, false,
    "same speaker genuine repeat after window survives");
  // Quoting/agreeing with new words, and code-mix, survive even
  // inside the window (near-verbatim bar, not 80% containment).
  assert.equal(r.check("yes we will meet tomorrow morning at the office",
    { isFinal: true, nowMs: T0 + 2000, speakerId: "me", turnKey: "me|v4-13" }).suppress, false,
    "agreement quoting peer words survives");
  assert.equal(r.check("haan we will meet tomorrow morning office mein pakka",
    { isFinal: true, nowMs: T0 + 2000, speakerId: "me", turnKey: "me|v4-14" }).suppress, false,
    "code-mixed quote survives");
  // Short genuine phrase never fingerprint-suppresses.
  const r2 = new E.EchoGuardRegistry();
  r2.recordPlayed("thank you so", "peer-source", T0,
    { speakerId: "peer1", turnKey: "peer1|sync-peer1-v4-2" });
  assert.equal(r2.check("thank you so",
    { isFinal: true, nowMs: T0 + 1000, speakerId: "me", turnKey: "me|v4-15" }).suppress, false);
  // Same-room concurrent duplicate (same speaker, other turn,
  // near-verbatim, inside window) still suppresses.
  const r3 = new E.EchoGuardRegistry();
  r3.recordPlayed("we will meet tomorrow morning at the office", "peer-source", T0,
    { speakerId: "peer1", turnKey: "peer1|sync-peer1-v4-1" });
  assert.equal(r3.check("we will meet tomorrow morning at the office",
    { isFinal: true, nowMs: T0 + 1500, speakerId: "peer1", turnKey: "peer1|v4-16" }).suppress, true,
    "concurrent cross-talk duplicate suppresses");
  // Fingerprints register in voice modes only (page gate).
  assert.match(page, /voiceModeRef\.current === "translated" \|\|\s*voiceModeRef\.current === "moderated"/);
  // Page wiring: applyTurnSync (3 branches) + update path.
  assert.equal((page.match(/registerPeerFingerprint\(msg\.speaker, msg\.heard, msg\.translated, syncId\)/g) ?? []).length, 3);
  assert.match(page, /recordPlayed\(patch\.heard\.trim\(\), "peer-source"/);
  assert.match(page, /recordPlayed\(patch\.translated\.trim\(\), "peer-translated"/);
});

check("3 repetition x2 unit>=3 coverage100%: confirm final, interim dedupe display", () => {
  const x2 = "the train leaves at five the train leaves at five";
  assert.equal(H.isExactRepetitionX2(x2), true);
  assert.equal(H.isExactRepetitionX2("the train leaves at five. The train leaves at five."), true);
  assert.equal(H.classifyHeardRisk(x2, clear).risk, "confirm");
  assert.equal(H.classifyHeardRisk(x2, clear).reason, "repetition-x2");
  assert.equal(H.classifyHeardRisk(x2, ambient).risk, "confirm");
  // Unit <3 and coverage <100% are genuine shapes.
  assert.equal(H.isExactRepetitionX2("thank you thank you"), false);
  assert.equal(H.isExactRepetitionX2("I said the train leaves at five the train leaves at five today"), false);
  assert.equal(H.classifyHeardRisk("thank you thank you", clear).risk, "none");
  // Interim dedupe shows one unit; non-x2 untouched.
  assert.equal(H.dedupeRepetitionX2(x2), "the train leaves at five");
  assert.equal(H.dedupeRepetitionX2("the train leaves at five today"), "the train leaves at five today");
  // Page: interim dedupe in update path; Groq/Live finals reject
  // x2 (no confirm leg), V4 confirm path untouched.
  assert.match(page, /validateHeardText\(origPatch\.heard/); // Astra gateway at store
  assert.equal((page.match(/isExactRepetitionX2\(text\)/g) ?? []).length, 3);
});

check("4a stale Translating watchdog: interim/heard-final/own/shown all bounded terminal", () => {
  const base = { final: false, heard: "hello there friend", translated: "", at: T0 };
  // Fresh interim: none. Stale interim peer turn: promote+rescue.
  assert.equal(L.staleTurnAction(base, { nowMs: T0 + 3000, lastActivityAt: T0, ownsRescue: true }), "none");
  assert.equal(L.staleTurnAction(base, { nowMs: T0 + 5000, lastActivityAt: T0, ownsRescue: true }), "delayed");
  assert.equal(L.staleTurnAction(base, { nowMs: T0 + L.STALE_INTERIM_MS, lastActivityAt: T0, ownsRescue: true }), "promote-and-rescue");
  // Activity refreshes the clock (still speaking).
  assert.equal(L.staleTurnAction(base, { nowMs: T0 + 60000, lastActivityAt: T0 + 58000, ownsRescue: true }), "none");
  // Own synced interim stale: terminal fail, never infinite.
  assert.equal(L.staleTurnAction(base, { nowMs: T0 + L.STALE_INTERIM_MS, lastActivityAt: T0, ownsRescue: false }), "fail");
  // Heard-final: rescue owns until hard deadline, then fail.
  const hf = { ...base, heardFinal: true, heardFinalAt: T0 };
  assert.equal(L.staleTurnAction(hf, { nowMs: T0 + 30000, lastActivityAt: T0, ownsRescue: true }), "delayed");
  assert.equal(L.staleTurnAction({ ...hf, delayed: true }, { nowMs: T0 + 30000, lastActivityAt: T0, ownsRescue: true }), "none");
  assert.equal(L.staleTurnAction(hf, { nowMs: T0 + L.STALE_HEARD_FINAL_MS, lastActivityAt: T0, ownsRescue: true }), "fail");
  assert.equal(L.staleTurnAction(hf, { nowMs: T0 + L.STALE_OWN_TURN_MS, lastActivityAt: T0, ownsRescue: false }), "fail");
  // Shown interim translation closes on shown text.
  const shown = { ...base, translated: "नमस्ते दोस्त" };
  assert.equal(L.staleTurnAction(shown, { nowMs: T0 + L.STALE_SHOWN_TRANSLATION_MS, lastActivityAt: T0, ownsRescue: true }), "close-shown");
  // Terminal states never act.
  assert.equal(L.staleTurnAction({ ...base, final: true }, { nowMs: T0 + 999999, lastActivityAt: T0, ownsRescue: true }), "none");
  assert.equal(L.staleTurnAction({ ...base, failed: true }, { nowMs: T0 + 999999, lastActivityAt: T0, ownsRescue: true }), "none");
  assert.match(page, /staleTurnAction\(t, \{/);
  assert.match(page, /stale watchdog: turn/);
});

check("4b speculative budget prioritizes finals: cap lower, shed before finals", () => {
  assert.equal(L.SPEC_MAX_PER_MIN, 0); // Astra: 0 RPM
  assert.equal(L.speculativeMaxPerMin(2), 0);
  assert.equal(L.speculativeMaxPerMin(3), 0);
  assert.ok(L.FINAL_SPEC_SHED_MS > 0 && L.FINAL_429_RETRY_DELAYS_MS.length >= 2);
  assert.match(v4, /shedSpeculative\("final translate priority", FINAL_SPEC_SHED_MS\)/);
  assert.match(v4, /final translate 429 — retry/);
  assert.match(v4, /alternateLeg: true/);
  assert.match(route, /skipGroq: alternateLeg/);
  assert.match(page, /attempts > 1 \? \{ alternateLeg: true \}/, "rescue retry alternate leg");
});

await acheck("4c final 429 alternate leg: skipGroq serves OpenRouter, Groq untouched", async () => {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(String(url));
    return {
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: "नमस्ते" } }] }),
      text: async () => "",
    };
  };
  const r = await V4T.translateV4({
    systemPrompt: "x", userText: "hello",
    groqKey: "g", openRouterKey: "o", geminiKey: null,
    skipGroq: true, fetchFn,
  });
  assert.equal(r.ok, true);
  assert.equal(r.via, "openrouter-d");
  assert.ok(calls.every((u) => !u.includes("api.groq.com")), `groq untouched: ${calls}`);
  // Groq-only keyed: skipGroq ignored, Groq still serves.
  calls.length = 0;
  const r2 = await V4T.translateV4({
    systemPrompt: "x", userText: "hello",
    groqKey: "g", openRouterKey: null, geminiKey: null,
    skipGroq: true, fetchFn,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.via, "groq-b");
});

check("5 mixed source: source kept as spoken, translation pure target (existing guard)", () => {
  // Source side is never rewritten by the target-script guard:
  // the heard line stands as spoken (code-mixed), only the
  // translated side is purified / leakage-rejected.
  const mixedSource = "तुम क्यों हिंदी में बात कर रहे हो? ના હું તો ગુજરાતીમાં બોલી";
  assert.equal(Q.stripStrayTrailingToken(mixedSource), mixedSource);
  const leaked = "तुम हिंदी में क्यों बात कर रहे हो? ના હું ગુજરાતીમાં બોલી";
  assert.match(Q.transliterationViolation(leaked, "hi") ?? "", /source leakage|script/);
  assert.equal(Q.enforceTargetScript(leaked, "hi").includes("ના"), false);
  assert.match(L.buildInterpreterPrompt("Gujarati", "Hindi", ""), /ONLY Hindi/);
});

console.log(`dec20-evening: ${checks} checks pass`);
