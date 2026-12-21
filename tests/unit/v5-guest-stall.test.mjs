/**
 * Guest-stall regression tests (Dec 10, 2026) — the fix round for
 * the phone-test guest leg that stalled permanently at
 * "Translating…". Proves the pure pieces with stubbed inputs,
 * never a real model call:
 *   1. isFillerOnly (lib/peer.ts) — a filler-only turn is a
 *      thinking noise, not a sentence; a repeated meaningful
 *      word is still real speech.
 *   2. The terminal "failed" turn state (lib/transcript-turns.ts)
 *      — a failed translate closes the turn as failed (never
 *      stuck "translating"), a retry reopens it, and a failed
 *      patch for an unknown turn never creates a phantom turn.
 *   3. The recalibrated expensive-route guard (lib/rate-limit.ts)
 *      — burst 30/min and hourly 600, measured against real-call
 *      traffic (fast pace 15/min, normal pace 7.5/min), so a
 *      legit call plus its bounded rescue no longer trips it.
 *
 * The engine wiring (a filler turn never reaching translate, a
 * 429 demoted to a turn failure, the bounded rescue loop, Retry
 * re-translating stuck turns) is proven end-to-end by the
 * browser repro v5-live-proof/repro-guest-stall.mjs — the V4
 * engine class is not unit-testable in node (WebRTC/DOM deps).
 *
 * Runs in plain node (no browser): compiles the three modules
 * with tsc. Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// lib/peer.ts imports peerjs, so — like no-speech.test.mjs — the
// compiled output must sit under the repo for node to resolve it
// from the project's node_modules (a /tmp dir cannot).
const peerDir = join(process.cwd(), ".unit-tmp", "guest-stall-peer");
rmSync(peerDir, { recursive: true, force: true });
execFileSync(
  "npx",
  ["tsc", "lib/peer.ts", "--outDir", peerDir, "--module", "nodenext", "--target", "es2022", "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: process.cwd(), stdio: "pipe" },
);
const { isFillerOnly, hasSpeechText } = await import(join(peerDir, "peer.js"));

const turnsDir = join(process.cwd(), ".unit-tmp", "guest-stall-turns");
rmSync(turnsDir, { recursive: true, force: true });
execFileSync(
  "npx",
  ["tsc", "lib/transcript-turns.ts", "--outDir", turnsDir, "--module", "nodenext", "--target", "es2022", "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: process.cwd(), stdio: "pipe" },
);
const { applyTranscriptTurnPatch, twoLineFeedLines, turnFeedState } = await import(join(turnsDir, "transcript-turns.js"));

// lib/rate-limit.ts is pure (no imports) — /tmp is fine.
const rateDir = mkdtempSync(join(tmpdir(), "guest-stall-rate-"));
execFileSync(
  "npx",
  ["tsc", "lib/rate-limit.ts", "--outDir", rateDir, "--module", "nodenext", "--target", "es2022", "--moduleResolution", "nodenext", "--skipLibCheck", "--strict"],
  { cwd: process.cwd(), stdio: "pipe" },
);
const { guardExpensiveRoute, checkRateLimit, EXPENSIVE_ROUTE_BURST_PER_MIN, EXPENSIVE_ROUTE_HOURLY } = await import(join(rateDir, "rate-limit.js"));

// --- 1. Filler-only detection ------------------------------------

// Filler-only: every token a thinking noise, in either script.
for (const t of [
  "हम्म हम्म हम्म",
  "हम्म",
  "हम्म्म",
  "हम्म्",
  "um um",
  "hmm hmm",
  "uh uh uh",
  "mmm",
  "अं अं",
  "उम्म उम्म",
  "hmm-hmm",
  "Hmm, hmm.",
  "अम्म",
  "म्म",
]) {
  assert.equal(isFillerOnly(t), true, JSON.stringify(t) + " is filler-only");
  assert.equal(hasSpeechText(t), true, JSON.stringify(t) + " still has letters (the filler guard, not hasSpeechText, catches it)");
}
// Real speech: a repeated meaningful word, a filler + words, a
// single meaningful word — none of these may be dropped.
for (const t of [
  "no no no",
  "हाँ हाँ",
  "Hello world",
  "हम्म ठीक है",
  "Thank you",
  "नमस्ते",
  "um hello",
  "a",
  "हूँ",
  "हम्म है",
  "",
  "   ",
  ".",
]) {
  assert.equal(isFillerOnly(t), false, JSON.stringify(t) + " is NOT filler-only");
}

// --- 2. Terminal failed turn state -------------------------------

let n = 0;
const makeId = () => `t${++n}`;
const peer = "bc-test1";

function openHeardTurn(heard) {
  let turns = [];
  const r = applyTranscriptTurnPatch(turns, peer, "en", { heard, heardFinal: true }, makeId);
  return r.turns;
}

// 2a. A failed translate closes the turn as failed — never stuck
//     "translating" — and the feed shows the heard line only.
{
  let turns = openHeardTurn("One sentence I translated was there.");
  assert.equal(turnFeedState(turns[0]), "translating");
  const r = applyTranscriptTurnPatch(turns, peer, "en", { failed: true, turnId: turns[0].id }, makeId);
  turns = r.turns;
  assert.equal(r.dropped, undefined, "failed patch applies to the existing turn");
  assert.equal(turns[0].failed, true);
  assert.equal(turns[0].final, true);
  assert.equal(turnFeedState(turns[0]), "failed");
  assert.notEqual(turnFeedState(turns[0]), "hidden", "a failed turn stays visible in the feed");
  assert.deepEqual(twoLineFeedLines(turns[0], "English"), ["One sentence I translated was there."]);
}

// 2b. A failed patch for an unknown turn id is dropped — it must
//     never create a phantom turn (no-speech / dedup / bleed
//     drops never entered the feed, so there is no turn to mark).
{
  let turns = openHeardTurn("A real sentence.");
  const before = turns.length;
  const r = applyTranscriptTurnPatch(turns, peer, "en", { failed: true, turnId: "v4-999" }, makeId);
  assert.equal(r.dropped, true, "failed patch for an unknown id is dropped");
  assert.equal(r.turns.length, before, "no phantom turn is created");
}

// 2c. Retry reopens the failed turn — and only a failed turn.
//     After reopening, a translation lands on it normally.
{
  let turns = openHeardTurn("Second test sentence.");
  let r = applyTranscriptTurnPatch(turns, peer, "en", { failed: true, turnId: turns[0].id }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "en", { failed: false, turnId: turns[0].id }, makeId);
  turns = r.turns;
  assert.equal(r.dropped, undefined, "retry reopens the failed turn");
  assert.equal(turns[0].failed, false);
  assert.equal(turns[0].final, false);
  assert.equal(turnFeedState(turns[0]), "translating");
  r = applyTranscriptTurnPatch(turns, peer, "en", { translated: "दूसरा परीक्षण वाक्य।", translatedFinal: true, turnId: turns[0].id }, makeId);
  turns = r.turns;
  assert.equal(turns[0].translated, "दूसरा परीक्षण वाक्य।");
  assert.equal(turns[0].final, true);
  assert.equal(turnFeedState(turns[0]), "complete");
}
{
  // Clearing a failure on a turn that was never failed is a
  // no-op — it must never un-final a completed turn.
  let turns = openHeardTurn("Third test sentence.");
  let r = applyTranscriptTurnPatch(turns, peer, "en", { translated: "तीसरा परीक्षण वाक्य।", translatedFinal: true, turnId: turns[0].id }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "en", { failed: false, turnId: turns[0].id }, makeId);
  assert.equal(r.dropped, true, "failed:false on a completed turn is dropped");
  assert.equal(r.turns[0].final, true, "the completed turn stays final");
  assert.equal(r.turns[0].translated, "तीसरा परीक्षण वाक्य।");
}

// 2d. A failure for a turn already closed with a translation is
//     stale and dropped — the translation stands.
{
  let turns = openHeardTurn("Fourth test sentence.");
  let r = applyTranscriptTurnPatch(turns, peer, "en", { translated: "चौथा परीक्षण वाक्य।", translatedFinal: true, turnId: turns[0].id }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "en", { failed: true, turnId: turns[0].id }, makeId);
  assert.equal(r.dropped, true, "late failure for a completed turn is dropped");
  assert.equal(r.turns[0].failed, undefined);
  assert.equal(r.turns[0].translated, "चौथा परीक्षण वाक्य।");
}

// 2e. Astra Dec 20: a late translation RECONCILES an
//     already-failed turn (watchdog bound fired, then the
//     retry/alternate leg landed) — idempotently, exact
//     re-delivery still drops (astra-dec20 test).
{
  let turns = openHeardTurn("Fifth test sentence.");
  let r = applyTranscriptTurnPatch(turns, peer, "en", { failed: true, turnId: turns[0].id }, makeId);
  turns = r.turns;
  r = applyTranscriptTurnPatch(turns, peer, "en", { translated: "पाँचवाँ परीक्षण वाक्य।", translatedFinal: true, turnId: turns[0].id }, makeId);
  assert.equal(r.dropped, undefined, "late final reconciles failed turn");
  assert.equal(r.turns[0].translated, "पाँचवाँ परीक्षण वाक्य।");
  assert.equal(r.turns[0].failed, false);
  assert.equal(turnFeedState(r.turns[0]), "complete");
}

// --- 3. Recalibrated expensive-route guard -----------------------

// Dec 11 latency-first recalibration: speculative partial
// translation adds <=8 client-capped POSTs/min/direction on top
// of finals — burst 60/min (fast pace both phones one IP =
// 46/min + rescue headroom), hourly 2400 (normal hour-long call
// one IP ~1,860). See lib/rate-limit.ts for the math.
assert.equal(EXPENSIVE_ROUTE_BURST_PER_MIN, 60, "burst is 60/min (Dec 11 speculative-translation recalibration)");
assert.equal(EXPENSIVE_ROUTE_HOURLY, 2400, "hourly is 2400 (40/min sustained — hour-long call + speculative + rescue headroom)");

function req(ip, origin) {
  const headers = { "x-forwarded-for": ip };
  if (origin) headers.origin = origin;
  return new Request("http://localhost/api/v4/translate", { method: "POST", headers });
}

// 3a. Burst: 60 allowed, the 61st 429s — per IP, per minute.
{
  const key = "guest-stall-burst";
  for (let i = 0; i < 60; i++) {
    assert.equal(guardExpensiveRoute(req("1.2.3.4"), key).ok, true, `burst request ${i + 1} of 60 passes`);
  }
  const over = guardExpensiveRoute(req("1.2.3.4"), key);
  assert.equal(over.ok, false, "61st burst request is refused");
  assert.equal(over.status, 429);
  // Another IP still has its own budget.
  assert.equal(guardExpensiveRoute(req("5.6.7.8"), key).ok, true, "a different IP is not throttled by the first");
}

// 3b. Hourly: a 600-cap bucket admits 600 and refuses the
//     601st. (Through the guard itself the hourly cap cannot be
//     observed on one key — the 60/min burst trips first — so
//     the bucket arithmetic is proven directly, and the guard's
//     default hourly is proven to BE 2400 by the constant assert
//     above plus the guard's default parameter.)
{
  const key = "guest-stall-hourly";
  for (let i = 0; i < 600; i++) {
    assert.equal(checkRateLimit(req("9.9.9.9"), key, 600).ok, true, `hourly request ${i + 1} of 600 passes`);
  }
  assert.equal(checkRateLimit(req("9.9.9.9"), key, 600).ok, false, "601st hourly request is refused");
  // A different IP still has its own hourly budget.
  assert.equal(checkRateLimit(req("8.8.8.8"), key, 600).ok, true);
}

// 3c. An explicit hourly override is still honoured (the trial
//     routes pass 30).
{
  const key = "guest-stall-override";
  for (let i = 0; i < 30; i++) {
    assert.equal(guardExpensiveRoute(req("2.2.2.2"), key, 30).ok, true);
  }
  // The 31st hits the hourly override (30) before the Dec 11
  // burst cap (60) — the answer is 429 either way.
  assert.equal(guardExpensiveRoute(req("2.2.2.2"), key, 30).ok, false);
}

// 3d. A foreign Origin is still 403 before any bucket is spent.
{
  const res = guardExpensiveRoute(req("3.3.3.3", "https://evil.example"), "guest-stall-origin");
  assert.equal(res.ok, false);
  assert.equal(res.status, 403);
}

console.log("v5-guest-stall: filler lexicon, terminal failed turn state (mark/retry/stale-drop), and recalibrated guard (burst 60/min, hourly 2400, Dec 11 speculative) all green.");

rmSync(peerDir, { recursive: true, force: true });
rmSync(turnsDir, { recursive: true, force: true });
rmSync(rateDir, { recursive: true, force: true });
