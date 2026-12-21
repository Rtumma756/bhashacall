/**
 * Astra fix Dec 20, 2026 22:11 EST — JusTalk hardening round.
 * 1) Speculative provider translation 0 RPM all participants;
 *    final scheduler 8 finals + 2 retries of 10, finals first.
 * 2) Final 429 never dropped: alternate retry, retry-after
 *    backoff, visible Delayed, bounded terminal failed,
 *    idempotent late-final reconcile (no duplicate).
 * 3) Watchdog authoritative job state: delayed -> rescue/fail,
 *    no indefinite Translating.
 * 4) Validation gateway interim+final: script leakage,
 *    repetition x2/loop, echo fingerprint, stock hallucination.
 * 5) Bounded turn closure: 6s checkpoint / 2.5s no-progress.
 * Stubbed only — no provider calls, synthetic text only.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "astra-dec20");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/v5-latency.ts", "lib/validation-gateway.ts",
  "lib/transcript-turns.ts", "lib/echo-guard.ts",
  "lib/translation-quality.ts",
  "--target", "es2022", "--module", "nodenext",
  "--moduleResolution", "nodenext",
  "--outDir", outDir, "--skipLibCheck", "--strict",
], { cwd: ROOT, stdio: "pipe" });
const L = await import(join(outDir, "v5-latency.js"));
const G = await import(join(outDir, "validation-gateway.js"));
const T = await import(join(outDir, "transcript-turns.js"));
const E = await import(join(outDir, "echo-guard.js"));
const Q = await import(join(outDir, "translation-quality.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
const groq = readFileSync(join(ROOT, "lib/call-groq.ts"), "utf8");
const route = readFileSync(join(ROOT, "app/api/v4/translate/route.ts"), "utf8");

let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log(`ok ${checks} - ${name}`); };
const acheck = async (name, fn) => { await fn(); checks++; console.log(`ok ${checks} - ${name}`); };
const T0 = 1_700_000_000_000;

check("1a speculative 0 RPM all participants, route refuses speculative", () => {
  assert.equal(L.SPEC_MAX_PER_MIN, 0);
  for (const n of [1, 2, 3, 6]) assert.equal(L.speculativeMaxPerMin(n), 0);
  const st = L.newSpeculativeGateState();
  assert.equal(L.shouldSpeculate("we will meet tomorrow morning", st, T0), false);
  assert.match(route, /speculative_disabled/);
  assert.match(v4, /speculativeMaxPerMin\(this\.participantCount\(\)\) <= 0/);
  assert.equal(L.FINAL_BUDGET_PER_MIN, 8);
  assert.equal(L.RETRY_BUDGET_PER_MIN, 2);
  assert.equal(L.FINAL_BUDGET_PER_MIN + L.RETRY_BUDGET_PER_MIN, 10);
});

await acheck("1b scheduler: finals before queued retries, separate budgets, never drops", async () => {
  let now = T0;
  const sleeps = [];
  const sched = L.createFinalTranslateScheduler({
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    finalPerMin: 2, retryPerMin: 1, maxConcurrent: 1,
  });
  const order = [];
  let releaseFirst;
  const first = sched.run("final", async () => {
    order.push("final-1");
    await new Promise((r) => { releaseFirst = r; });
    return 1;
  });
  // Queue a retry, then a final: final must run before retry.
  const retry = sched.run("retry", async () => { order.push("retry-1"); return 2; });
  const second = sched.run("final", async () => { order.push("final-2"); return 3; });
  await new Promise((r) => setTimeout(r, 10));
  releaseFirst();
  assert.deepEqual(await Promise.all([first, retry, second]), [1, 2, 3]);
  assert.deepEqual(order, ["final-1", "final-2", "retry-1"]);
  // Budgets exhausted (2 finals, 1 retry this minute): next
  // final WAITS for the window instead of dropping.
  const third = sched.run("final", async () => { order.push("final-3"); return 4; });
  assert.equal(await third, 4);
  assert.ok(sleeps.length >= 1 && now >= T0 + 60_000, "waited out rolling window");
  assert.equal(sched.stats().finalsLastMin, 1);
});

check("2a retry-after parsing + bounded delay", () => {
  assert.equal(L.parseRetryAfterMs("6"), 6000);
  assert.equal(L.parseRetryAfterMs("try again in 6.5s"), 6500);
  assert.equal(L.parseRetryAfterMs({ retryAfterMs: 2500 }), 2500);
  assert.equal(L.parseRetryAfterMs({ retry_after: 3 }), 3000);
  assert.equal(L.parseRetryAfterMs(null), null);
  assert.equal(L.parseRetryAfterMs("nonsense"), null);
  // Floor is the backoff; hint raises it; cap bounds it.
  assert.equal(L.final429DelayMs(0, null), L.FINAL_429_RETRY_DELAYS_MS[0]);
  assert.equal(L.final429DelayMs(0, 6000), 6000);
  assert.equal(L.final429DelayMs(1, 999_000), L.FINAL_429_MAX_DELAY_MS);
  assert.match(v4, /sharedFinalTranslateScheduler\.run\(/);
  assert.match(v4, /attempt === 0 \? "final" : "retry"/);
  assert.match(page, /sharedFinalTranslateScheduler\.run\(/);
  assert.match(groq, /sharedFinalTranslateScheduler\.run\(/);
  assert.match(route, /retryAfterMs/);
});

check("2b/3 watchdog: delayed visible, then bounded terminal, never indefinite", () => {
  const hf = { final: false, heard: "hello there friend", translated: "", at: T0, heardFinal: true, heardFinalAt: T0 };
  assert.equal(L.staleTurnAction(hf, { nowMs: T0 + 2000, lastActivityAt: T0, ownsRescue: true }), "none");
  assert.equal(L.staleTurnAction(hf, { nowMs: T0 + L.DELAYED_TURN_MS, lastActivityAt: T0, ownsRescue: true }), "delayed");
  assert.equal(L.staleTurnAction({ ...hf, delayed: true }, { nowMs: T0 + 20000, lastActivityAt: T0, ownsRescue: true }), "none");
  assert.equal(L.staleTurnAction({ ...hf, delayed: true }, { nowMs: T0 + L.STALE_HEARD_FINAL_MS, lastActivityAt: T0, ownsRescue: true }), "fail");
  assert.equal(L.staleTurnAction({ ...hf, delayed: true }, { nowMs: T0 + L.STALE_OWN_TURN_MS, lastActivityAt: T0, ownsRescue: false }), "fail");
  const interim = { final: false, heard: "hello there", translated: "", at: T0 };
  assert.equal(L.staleTurnAction(interim, { nowMs: T0 + L.DELAYED_TURN_MS, lastActivityAt: T0, ownsRescue: true }), "delayed");
  assert.equal(L.staleTurnAction(interim, { nowMs: T0 + L.STALE_INTERIM_MS, lastActivityAt: T0, ownsRescue: true }), "promote-and-rescue");
  assert.match(page, /Delayed — retrying…/);
  assert.match(page, /feed-turn-delayed/);
});

check("2c delayed feed state + late final reconciles failed, idempotent", () => {
  let turns = [];
  const apply = (patch) => {
    const r = T.applyTranscriptTurnPatch(turns, "peer1", "en", patch, () => "x1", new Map(), T0);
    turns = r.turns;
    return r;
  };
  apply({ heard: "we will meet tomorrow", heardFinal: true, turnId: "v4-e-1" });
  apply({ delayed: true, turnId: "v4-e-1" });
  assert.equal(T.turnFeedState(turns[0]), "delayed");
  apply({ failed: true, turnId: "v4-e-1" });
  assert.equal(T.turnFeedState(turns[0]), "failed");
  assert.equal(turns[0].delayed, false);
  // Late final reconciles the failed row.
  const delivered = new Map();
  let r = T.applyTranscriptTurnPatch(turns, "peer1", "en",
    { translated: "हम कल मिलेंगे", translatedFinal: true, turnId: "v4-e-1" },
    () => "x2", delivered, T0 + 50000);
  turns = r.turns;
  assert.equal(r.dropped, undefined);
  assert.equal(T.turnFeedState(turns[0]), "complete");
  assert.equal(turns[0].failed, false);
  // Exact re-delivery drops (no duplicate text/TTS trigger).
  r = T.applyTranscriptTurnPatch(turns, "peer1", "en",
    { translated: "हम कल मिलेंगे", translatedFinal: true, turnId: "v4-e-1" },
    () => "x3", delivered, T0 + 51000);
  assert.equal(r.dropped, true);
  assert.equal(turns.length, 1);
});

check("4 validation gateway interim+final: script, x2, loop, credit, stock, echo", () => {
  // Script leakage interim stripped; all-foreign withheld/rejected.
  let v = G.validateTranslatedText("I will come tomorrow. ના", { isFinal: false, targetLang: "en" });
  assert.equal(v.action, "pass");
  assert.equal(v.text.includes("ના"), false);
  v = G.validateTranslatedText("બોલી", { isFinal: false, targetLang: "hi" });
  assert.equal(v.action, "withhold");
  v = G.validateTranslatedText("બોલી", { isFinal: true, targetLang: "hi" });
  assert.equal(v.action, "reject");
  // Quoted foreign word inside target final stands.
  v = G.validateTranslatedText("She said ના and left", { isFinal: true, targetLang: "en" });
  assert.equal(v.action, "pass");
  // guardTranslation no longer restores all-foreign leakage.
  assert.equal(Q.guardTranslation("બોલી", "she spoke", "hi"), "");
  // Repetition x2: interim dedupes, final rejects (heard confirm-pass exempt).
  const x2 = "the train leaves at five the train leaves at five";
  v = G.validateHeardText(x2, { isFinal: false });
  assert.deepEqual([v.action, v.text], ["pass", "the train leaves at five"]);
  assert.equal(G.validateHeardText(x2, { isFinal: true }).action, "reject");
  assert.equal(G.validateHeardText(x2, { isFinal: true, x2Final: "pass" }).action, "pass");
  assert.equal(G.validateTranslatedText(x2, { isFinal: true, targetLang: "en" }).action, "reject");
  // Loop + credit: withhold interim, reject final, both sides.
  const loop = "teremo de deem teremo de deem teremo de deem";
  assert.equal(G.validateHeardText(loop, { isFinal: false }).action, "withhold");
  assert.equal(G.validateHeardText(loop, { isFinal: true }).action, "reject");
  assert.equal(G.validateTranslatedText("thanks for watching", { isFinal: false, targetLang: "en" }).action, "withhold");
  assert.equal(G.validateTranslatedText("thanks for watching", { isFinal: true, targetLang: "en" }).action, "reject");
  // Stock: heard interim withheld, heard final passes to engine
  // evidence guard, translated stock passes (legit rendering).
  assert.equal(G.validateHeardText("thank you", { isFinal: false }).action, "withhold");
  assert.equal(G.validateHeardText("thank you", { isFinal: true }).action, "pass");
  assert.equal(G.validateTranslatedText("thank you", { isFinal: false, targetLang: "en" }).action, "pass");
  // Genuine code-mix / long sentence passes interim+final.
  assert.equal(G.validateHeardText("haan we will meet tomorrow office mein pakka", { isFinal: false }).action, "pass");
  // Echo fingerprint verdict flows through gateway.
  assert.equal(G.validateHeardText("we will meet tomorrow morning at the office",
    { isFinal: false, echoSuppress: true }).action, "withhold");
  assert.equal(G.validateHeardText("we will meet tomorrow morning at the office",
    { isFinal: true, echoSuppress: true }).action, "reject");
  // Registry: concurrent near-verbatim suppresses, genuine later repeat passes.
  const reg = new E.EchoGuardRegistry();
  reg.recordPlayed("we will meet tomorrow morning at the office", "peer-source", T0,
    { speakerId: "peer1", turnKey: "peer1|sync-peer1-v4-1" });
  assert.equal(reg.check("we will meet tomorrow morning at the office",
    { isFinal: true, nowMs: T0 + 1500, speakerId: "me", turnKey: "me|v4-2" }).suppress, true);
  assert.equal(reg.check("we will meet tomorrow morning at the office",
    { isFinal: true, nowMs: T0 + 8000, speakerId: "me", turnKey: "me|v4-3" }).suppress, false);
  // Wiring: store + engine + live callbacks all use the gateway.
  assert.match(page, /validateHeardText\(origPatch\.heard/);
  assert.match(page, /validateTranslatedText\(text/);
  assert.match(v4, /validateHeardText\(text, \{ isFinal: false \}\)/);
  assert.match(v4, /validateTranslatedText\(translated, \{/);
});

check("5 bounded turn closure: checkpoint/no-progress/silence/max/roll", () => {
  const base = {
    turnAgeMs: 1000, silentMs: 0, silenceMs: 400, maxTurnMs: 15000,
    hasSpeechOrText: true, hasInterimText: true, msSinceProgress: 0,
  };
  assert.equal(L.turnClosureAction(base), "none");
  assert.equal(L.turnClosureAction({ ...base, silentMs: 400 }), "silence");
  assert.equal(L.turnClosureAction({ ...base, turnAgeMs: L.TURN_CHECKPOINT_MS }), "checkpoint");
  assert.equal(L.TURN_CHECKPOINT_MS >= 4000 && L.TURN_CHECKPOINT_MS <= 6000, true);
  assert.equal(L.turnClosureAction({ ...base, msSinceProgress: L.TURN_NO_PROGRESS_MS }), "no-progress");
  assert.equal(L.TURN_NO_PROGRESS_MS >= 2000 && L.TURN_NO_PROGRESS_MS <= 3000, true);
  // No interim text: no-progress does not flush audio-only windows early.
  assert.equal(L.turnClosureAction({ ...base, hasInterimText: false, msSinceProgress: 9999 }), "none");
  assert.equal(L.turnClosureAction({ ...base, turnAgeMs: 15000 }), "max-age");
  assert.equal(L.turnClosureAction({ ...base, hasSpeechOrText: false, silentMs: 400 }), "roll-silent");
  assert.match(v4, /turnClosureAction\(/);
  assert.match(groq, /turnClosureAction\(/);
  // Mic never held by voice-over (overlap preserved).
  assert.ok(!/micHeldForAudibleTts|ttsMicTail/.test(page));
});

console.log(`astra-dec20: ${checks} checks pass`);
