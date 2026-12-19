/**
 * V5 hold fix round 2 (QA-REPORT-2026-12-11-HOLD D1-D8, D10):
 * restart id collision, voice-watchdog masking/long-utterance,
 * rescue sync + direction guard, failed-shows-speculative,
 * guard-drop terminal, freshness sequence, banner truth/latch,
 * bleed/no-speech hold. Pure helpers + store + source wiring —
 * no provider calls, no spend.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "v5-hold2");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  ["tsc", "lib/transcript-turns.ts", "lib/v5-latency.ts",
   "--outDir", outDir, "--module", "nodenext", "--target", "es2022",
   "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" },
);
const T = await import(join(outDir, "transcript-turns.js"));
const L = await import(join(outDir, "v5-latency.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
const groq = readFileSync(join(ROOT, "lib/call-groq.ts"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };
let n = 0;
const makeId = () => `x${++n}`;
const peer = "guest1";
const apply = (turns, patch, p = peer) =>
  T.applyTranscriptTurnPatch(turns, p, "en", patch, makeId);

// D1: engine restart (Retry/failover) mints a new epoch; its
// seq-1 turn must land as a NEW turn after the old finals, not
// collide with the closed v4-…-1 and vanish.
check("D1 restart epoch: new session turns land after old finals, ordered", () => {
  const epochA = T.newEngineSessionEpoch(1_700_000_000_000);
  const epochB = T.newEngineSessionEpoch(1_700_000_060_000);
  assert.notEqual(epochA, epochB);
  assert.ok(epochB > epochA, "epochs time-ordered");
  let turns = [];
  for (let seq = 1; seq <= 3; seq++) {
    const id = T.engineTurnId("v4", epochA, seq);
    turns = apply(turns, { heard: `Old sentence ${seq}`, heardFinal: true, turnId: id }).turns;
    turns = apply(turns, { translated: `पुराना ${seq}`, translatedFinal: true, turnId: id }).turns;
  }
  // Retry: fresh session, seq restarts at 1.
  const newId = T.engineTurnId("v4", epochB, 1);
  const r1 = apply(turns, { heard: "Brand new sentence after retry", heardFinal: true, turnId: newId });
  assert.notEqual(r1.dropped, true, "new heard-final must not drop on old final");
  turns = r1.turns;
  const r2 = apply(turns, { translated: "रिट्राई के बाद नया वाक्य", translatedFinal: true, turnId: newId });
  assert.notEqual(r2.dropped, true);
  turns = r2.turns;
  assert.equal(turns.length, 4);
  assert.equal(turns[3].id, newId, "restart turn appends after old finals");
  assert.equal(turns[3].translated, "रिट्राई के बाद नया वाक्य");
  assert.deepEqual(turns.slice(0, 3).map((t) => t.translated), ["पुराना 1", "पुराना 2", "पुराना 3"]);
  // Late straggler from the OLD session still inserts before B.
  const lateId = T.engineTurnId("v4", epochA, 4);
  turns = apply(turns, { heard: "Late old-session sentence", heardFinal: true, turnId: lateId }).turns;
  assert.deepEqual(turns.map((t) => t.id), [
    T.engineTurnId("v4", epochA, 1), T.engineTurnId("v4", epochA, 2),
    T.engineTurnId("v4", epochA, 3), lateId, newId,
  ]);
  // Sync ids and groq ids order by the same key; legacy bare ids first.
  assert.deepEqual(T.engineTurnOrderKey(`sync-${newId}`), [epochB, 1]);
  assert.deepEqual(T.engineTurnOrderKey(T.engineTurnId("groq", epochA, 7)), [epochA, 7]);
  assert.deepEqual(T.engineTurnOrderKey("v4-3"), ["", 3]);
  // Engines actually mint epoch ids (no bare v4-N / groq-N left).
  assert.match(v4, /newEngineSessionEpoch\(\)/);
  assert.match(groq, /newEngineSessionEpoch\(\)/);
  assert.doesNotMatch(v4, /`v4-\$\{/);
  assert.doesNotMatch(groq, /`groq-\$\{/);
});

// D1/D9: id-less open row adopted as seq-1 moves before seq-2.
check("D9 adoption ordering: adopted row repositions by engine order", () => {
  const epoch = T.newEngineSessionEpoch(1_700_000_100_000);
  let turns = apply([], { heard: "Second sentence", heardFinal: true, turnId: T.engineTurnId("v4", epoch, 2) }).turns;
  turns = apply(turns, { heard: "First partial" }).turns; // id-less FIFO row, appended
  turns = apply(turns, { heard: "First sentence", heardFinal: true, turnId: T.engineTurnId("v4", epoch, 1) }).turns;
  assert.deepEqual(turns.map((t) => t.id), [T.engineTurnId("v4", epoch, 1), T.engineTurnId("v4", epoch, 2)]);
});

// D2: progress = completion only; enqueues cannot mask a wedge;
// legitimate long speech is exempt; wedged speech recovers.
check("D2 watchdog: enqueue masking dead, long utterance exempt, wedge recovers", () => {
  // Wedged queue, finals arriving every 10 s for 10 min: with
  // progress = last completion (t=0), recovery fires — arrivals
  // are not an input to the decision at all.
  for (const nowMs of [16_000, 60_000, 600_000]) {
    assert.equal(L.voiceQueueNeedsRecovery({ pendingCount: 3, lastProgressMs: 0, nowMs }), true);
  }
  // Healthy: completion 5 s ago.
  assert.equal(L.voiceQueueNeedsRecovery({ pendingCount: 3, lastProgressMs: 25_000, nowMs: 30_000 }), false);
  // Legitimate 20 s+ utterance (300 chars -> ~32 s expected)
  // with turns queued behind it: no recovery at 16 s or 30 s.
  const expected = L.estimateUtteranceMs("x".repeat(300));
  assert.ok(expected >= 30_000);
  assert.equal(L.voiceQueueNeedsRecovery({
    pendingCount: 2, lastProgressMs: 0, nowMs: 16_000,
    inFlightStartedMs: 0, inFlightExpectedMs: expected,
  }), false, "long utterance must not be cancelled at 15s");
  assert.equal(L.voiceQueueNeedsRecovery({
    pendingCount: 2, lastProgressMs: 0, nowMs: expected + 10_000,
    inFlightStartedMs: 0, inFlightExpectedMs: expected,
  }), false);
  // Wedged past expected + stall: recover.
  assert.equal(L.voiceQueueNeedsRecovery({
    pendingCount: 2, lastProgressMs: 0, nowMs: expected + 16_000,
    inFlightStartedMs: 0, inFlightExpectedMs: expected,
  }), true);
  // Condensed joined utterance: expected scales with full text.
  assert.ok(L.estimateUtteranceMs("x".repeat(900)) > L.estimateUtteranceMs("x".repeat(90)) * 5);
  // Wiring: enqueue does not reset progress; recovery never
  // force-unlocks the single drain; in-flight is tracked.
  const enqueueBody = v4.slice(v4.indexOf("private enqueueVoiceOver"), v4.indexOf("private enqueueVoiceClause"));
  assert.doesNotMatch(enqueueBody, /lastVoiceProgressAt = Date\.now\(\)/, "enqueue must not reset progress clock");
  const watchdog = v4.slice(v4.indexOf("voice-queue\n      // watchdog"), v4.indexOf("AudioContext suspension"));
  assert.doesNotMatch(watchdog, /voiceOverDraining = false/, "recovery must not unlock concurrent drain");
  assert.match(v4, /voiceInFlight = \{/);
  assert.match(v4, /estimateUtteranceMs\(text\)/);
});

// D3: rescue success syncs to speaker; own synced turns are
// never rescued (wrong direction).
check("D3 rescue sync + direction guard", () => {
  assert.match(page, /rescue SUCCESS syncs/);
  const rescue = page.slice(page.indexOf("const rescuePendingTurns"), page.indexOf("const catchUpPendingTurns"));
  assert.match(rescue, /sendTurnSync\(peerId, \{ turnId: turn\.id \}, \{\s+heard: turn\.heard,\s+heardFinal: true,\s+translated,\s+translatedFinal: true,/);
  assert.match(rescue, /if \(peerId === myPeerIdRef\.current\) return;/);
  const base = { peerId: peer, final: false, heard: "Hello there", heardFinal: true, heardFinalAt: 0, at: 0 };
  assert.equal(L.isRescuableHeardFinal({ ...base, id: "v4-epoch-1" }, peer, 60_000, 6_000), true);
  assert.equal(L.isRescuableHeardFinal({ ...base, id: "sync-v4-epoch-1" }, peer, 60_000, 6_000), false,
    "synced own turn never rescuable");
  assert.equal(L.isRescuableHeardFinal({ ...base, id: "v4-epoch-2", guardDropped: true }, peer, 60_000, 6_000), false);
});

// D4: terminal failure keeps the shown speculative visible.
check("D4 failed turn holds shown speculative under retry", () => {
  let turns = apply([], { heard: "We meet tomorrow", heardFinal: true, turnId: "v4-e-1" }).turns;
  turns = apply(turns, { translated: "हम कल मिलेंगे", translatedFinal: false, turnId: "v4-e-1" }).turns;
  turns = apply(turns, { failed: true, turnId: "v4-e-1" }).turns;
  assert.equal(T.turnFeedState(turns[0]), "failed");
  assert.deepEqual(T.twoLineFeedLines(turns[0], "English"), ["We meet tomorrow", "हम कल मिलेंगे"],
    "shown speculative must stay visible on failure");
  assert.match(page, /Translation may be incomplete/);
});

// D5: duplicate/quiet guard drops stay dropped — no promote, no
// rescue; tombstone wiring in the page outcome handler.
check("D5 Dec 16 holding: quiet shown holds for rescue, duplicate promotes", () => {
  const shown = { heard: "Yes please", translated: "हाँ कृपया", final: false };
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-duplicate"), "promote-final");
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-quiet-speech"), "hold-failed");
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-quiet-speech", "retract-invented: rms~0"), "retract");
  assert.equal(T.holdActionForDroppedTurn({ ...shown, translated: "" }, "dropped-duplicate"), "hold-failed");
  // Queue-shed / STT-fail / stale still hold (real speech).
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-queue-shed"), "promote-final");
  assert.equal(T.holdActionForDroppedTurn({ ...shown, translated: "" }, "dropped-stt-all-legs-failed"), "hold-failed");
  assert.equal(T.holdActionForDroppedTurn({ ...shown, translated: "" }, "dropped-stale"), "hold-failed");
  // Store guardDropped mark: clean terminal, not rescuable.
  let turns = apply([], { heard: "Yes please", heardFinal: true, turnId: "v4-e-5" }).turns;
  turns = apply(turns, { guardDropped: true, turnId: "v4-e-5" }).turns;
  assert.equal(turns[0].final, true);
  assert.equal(T.turnFeedState(turns[0]), "hidden");
  // Page: guard-drop branch tombstones + removes, never catchUp.
  const outcome = page.slice(page.indexOf('outcome.startsWith("dropped-")'), page.indexOf("onTranslationState:"));
  assert.match(outcome, /action === "retract" \|\| action === "guard-drop" \|\| action === "remove"/);
  assert.match(outcome, /guardDroppedTurnIdsRef\.current\.add\(turnId\)/);
  assert.match(page, /guardDroppedTurnIdsRef\.current\.has\(patch\.turnId\)/);
});

// D6: longer stale interim never replaces fresher shown text.
check("D6 freshness sequence beats length", () => {
  let turns = apply([], { heard: "We will meet tomorrow at five", heardFinal: false, turnId: "v4-e-6", patchSeq: 10 }).turns;
  turns = apply(turns, { translated: "हम कल शाम पाँच बजे मिलेंगे", translatedFinal: false, turnId: "v4-e-6", patchSeq: 12 }).turns;
  // Stale speculative (seq 11, based on older partial), longer.
  turns = apply(turns, { translated: "हम कल शाम पाँच बजे मिलेंगे नहीं बिल्कुल नहीं", translatedFinal: false, turnId: "v4-e-6", patchSeq: 11 }).turns;
  assert.equal(turns[0].translated, "हम कल शाम पाँच बजे मिलेंगे", "longer stale must not replace fresher");
  // Fresher interim replaces.
  turns = apply(turns, { translated: "हम कल शाम पाँच बजे जरूर मिलेंगे", translatedFinal: false, turnId: "v4-e-6", patchSeq: 13 }).turns;
  assert.equal(turns[0].translated, "हम कल शाम पाँच बजे जरूर मिलेंगे");
  // Dec 13 fine-tune pin change: a shorter-WORSE final (drops
  // "evening five o'clock") no longer overwrites the shown
  // meaning-complete line; the turn still closes. A comparably
  // complete final still replaces (hold-finetune suite).
  turns = apply(turns, { translated: "हम कल मिलेंगे।", translatedFinal: true, turnId: "v4-e-6", patchSeq: 11 }).turns;
  assert.equal(turns[0].translated, "हम कल शाम पाँच बजे जरूर मिलेंगे");
  assert.equal(turns[0].final, true);
  // Engine captures speculative seq at request start, page syncs it.
  assert.match(v4, /freshness captured NOW, at request start/);
  assert.match(page, /patchSeq: meta\?\.patchSeq/);
});

// D7: quiet clears (peer silent / sentence forming), failure
// banner truthful per mode, single stacked-alert policy.
check("D7 banner truth, quiet latch, no stacked alerts", () => {
  // Peer stopped speaking: not quiet (latch must clear).
  assert.equal(L.isTranslationQuiet({ nowMs: 200_000, lastTranslationFinalMs: 80_000, lastRemoteSoundMs: 100_000, connectedMs: 0 }), false);
  // Mid-long-sentence: interim growth recent, no final for 20 s.
  assert.equal(L.isTranslationQuiet({
    nowMs: 100_000, lastTranslationFinalMs: 80_000, lastRemoteSoundMs: 99_500,
    connectedMs: 0, lastHeardInterimMs: 98_000,
  }), false, "sentence still forming is not quiet");
  // Genuinely stalled: sound recent, no interim, no final.
  assert.equal(L.isTranslationQuiet({
    nowMs: 100_000, lastTranslationFinalMs: 80_000, lastRemoteSoundMs: 99_500,
    connectedMs: 0, lastHeardInterimMs: 82_000,
  }), true);
  // Failure truth: liveFailed in translated mode must NOT claim
  // hearing them directly (raw muted); chainDead fail-open may.
  const muted = L.deriveStatusBanner({ mode: "translated", translationQuiet: false, liveFailed: true, chainDead: false });
  assert.doesNotMatch(muted.text, /hearing them directly/);
  assert.match(muted.text, /muted/);
  const failOpen = L.deriveStatusBanner({ mode: "translated", translationQuiet: false, liveFailed: true, chainDead: true, rawAudioFlowing: true });
  const failSilent = L.deriveStatusBanner({ mode: "translated", translationQuiet: false, liveFailed: true, chainDead: true });
  assert.doesNotMatch(failSilent.text, /hearing them directly/);
  assert.match(failOpen.text, /hearing them directly/);
  const textMode = L.deriveStatusBanner({ mode: "text", translationQuiet: false, liveFailed: true, chainDead: false, rawAudioFlowing: true });
  assert.match(textMode.text, /hearing them directly/);
  // Page: latch recomputed both directions; alerts mutually
  // exclusive; status banner hides in failure state.
  assert.match(page, /else if \(!quiet && rawFallbackRef\.current\)/);
  assert.match(page, /liveFailed && !chainDead && voiceMode !== "call"/);
  assert.match(page, /statusBanner\.kind !== "failed"/);
  assert.match(page, /remoteQuiet && !rawFallback && !liveFailed && !chainDead/);
});

// D8 + fix round 2 D4: bleed shown row RETRACTS (other peer's
// voice, any energy); other no-speech shown row holds;
// heard-final no-speech closes cleanly instead of sticking open.
check("D8 bleed retracts, no-speech shown holds, heard-final closes clean", () => {
  const shown = { heard: "Real sentence here", translated: "असली वाक्य", final: false };
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-bleed"), "retract");
  assert.equal(T.holdActionForDroppedTurn(shown, "dropped-no-speech-detected"), "promote-final");
  assert.equal(T.holdActionForDroppedTurn({ ...shown, translated: "" }, "dropped-no-speech-detected"), "remove");
  // Store: removeForce on a heard-final row removes it (the page
  // no longer skips removal when heardFinal).
  let turns = apply([], { heard: "Ghost words", heardFinal: true, turnId: "v4-e-8" }).turns;
  assert.equal(T.turnFeedState(turns[0]), "translating");
  turns = apply(turns, { remove: true, removeForce: true, turnId: "v4-e-8" }).turns;
  assert.equal(turns.length, 0, "heard-final no-speech row must not stick open");
  const outcome = page.slice(page.indexOf('outcome.startsWith("dropped-")'), page.indexOf("onTranslationState:"));
  assert.doesNotMatch(outcome, /if \(!turn\.heardFinal\)/, "heardFinal removal skip must be gone");
});

// D10: holo sources exist in-tree (tracked at commit) so the
// branch builds standalone.
check("D10 holo sources present for standalone branch build", () => {
  for (const f of ["components/holo/HoloCell.tsx", "components/holo/HoloFigure.tsx",
                   "components/holo/HoloStage.tsx", "lib/holo-lane.ts",
                   "tests/unit/holo-lane.test.mjs"]) {
    assert.ok(existsSync(join(ROOT, f)), `${f} must exist`);
    const src = readFileSync(join(ROOT, f), "utf8");
    assert.doesNotMatch(src, /(api[_-]?key|secret|password)\s*[:=]\s*["'][^"']+/i, `${f} must carry no secrets`);
  }
});

console.log(`v5-hold2: ${passed} checks passed`);
