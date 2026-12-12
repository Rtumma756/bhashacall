/**
 * V5 Phase 3 unit tests (Dec 8, 2026) — the outcome ledger,
 * weighted budget, §7.5 derivation table (every cell + the
 * no-match row-13 case), mode-policy applicator, live-exhaustion
 * state machine, bounded queue, committed-text registry, and the
 * coordinator rules (R1 ordering, R2 dedup, R3 late-response
 * handling, R6 queue caps).
 *
 * Runs in plain node (no browser, no provider calls): compiles
 * the pure V5 modules with tsc. Run: npm run test:unit (or
 * node tests/unit/v5-phase3.test.mjs).
 *
 * Stubbed legs only — these prove the counting/derivation logic,
 * never a live provider. A green run here is a gate, not live
 * proof (see tests/v5-phase3.spec.ts for the Playwright gates).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outDir = mkdtempSync(join(tmpdir(), "v5-phase3-"));
execFileSync(
  "npx",
  [
    "tsc",
    "lib/v5-outcome-ledger.ts",
    "lib/v5-mode-policy.ts",
    "lib/v5-feature-flag.ts",
    "--target",
    "es2022",
    "--module",
    "nodenext",
    "--moduleResolution",
    "nodenext",
    "--outDir",
    outDir,
    "--skipLibCheck",
    "--strict",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);

const ledgerMod = await import(join(outDir, "v5-outcome-ledger.js"));
const policyMod = await import(join(outDir, "v5-mode-policy.js"));
const flagMod = await import(join(outDir, "v5-feature-flag.js"));

const {
  V5OutcomeLedger,
  V5_FAILURE_BUDGET,
  V5_DROP_WEIGHTS,
  V5_DECODE_TIMEOUT_MS,
  V5_LIVE_MAX_FAILURES,
  V5_LIVE_REPROBE_INTERVAL_MS,
  V5_WATCHDOG,
  V5TurnQueue,
  V5CommittedRegistry,
  classifyNoHeard,
  createV5TurnRecord,
  terminalLifecycleForOutcome,
  deriveTranslationDisplay,
  withTimeout,
  newLiveExhaustion,
  recordLiveFailure,
  recordLiveReprobeAttempt,
  recordLiveReprobeSuccess,
} = ledgerMod;
const { deriveRecipientPolicy, newRecipientState, applyModePolicy } = policyMod;
const { resolveEngineFlag, V5_ENGINE_FLAG_DEFAULT } = flagMod;

let checks = 0;
function check(name, fn) {
  fn();
  checks++;
  console.log(`ok - ${name}`);
}

// -- D2: outcome ledger + weighted budget -------------------------

check("D2: every dropped-* increments the consecutive counter; delivered resets it", () => {
  const l = new V5OutcomeLedger();
  l.record("t1", "dropped-quiet-speech");
  l.record("t2", "dropped-translate-failed");
  assert.equal(l.snapshot().consecutiveWeight, 2);
  assert.equal(l.snapshot().consecutiveDrops, 2);
  l.record("t3", "delivered");
  assert.equal(l.snapshot().consecutiveWeight, 0);
  assert.equal(l.snapshot().consecutiveDrops, 0);
  assert.equal(l.snapshot().delivered, 1);
});

check("D2: no-speech-detected weighs 1/3 — three silent turns = 1 full failure", () => {
  const l = new V5OutcomeLedger();
  l.record("t1", "dropped-no-speech-detected");
  l.record("t2", "dropped-no-speech-detected");
  l.record("t3", "dropped-no-speech-detected");
  assert.equal(l.snapshot().consecutiveWeight, 1);
  assert.equal(l.snapshot().budgetExhausted, false);
  // Nine consecutive truly-silent turns exhaust the budget.
  for (let i = 4; i <= 9; i++) l.record(`t${i}`, "dropped-no-speech-detected");
  assert.equal(l.snapshot().consecutiveWeight, 3);
  assert.equal(l.snapshot().budgetExhausted, true);
});

check("D2: silent-room control does NOT exhaust the budget on 3 turns", () => {
  const l = new V5OutcomeLedger();
  l.record("t1", "dropped-no-speech-detected");
  l.record("t2", "dropped-no-speech-detected");
  l.record("t3", "dropped-no-speech-detected");
  assert.equal(l.snapshot().budgetExhausted, false);
});

check("D2: quiet speech is full weight — 3 quiet turns exhaust the budget", () => {
  const l = new V5OutcomeLedger();
  l.record("t1", "dropped-quiet-speech");
  l.record("t2", "dropped-quiet-speech");
  assert.equal(l.snapshot().budgetExhausted, false);
  l.record("t3", "dropped-quiet-speech");
  assert.equal(l.snapshot().budgetExhausted, true);
  assert.equal(l.snapshot().byReason["dropped-quiet-speech"], 3);
});

check("D2: dedup weighs 0 but is a surfaced terminal event", () => {
  const l = new V5OutcomeLedger();
  const e = l.record("t1", "dropped-duplicate", "canonical match seg-9");
  assert.equal(e.weight, 0);
  assert.equal(l.snapshot().consecutiveWeight, 0);
  assert.equal(l.snapshot().dropped, 1);
  assert.equal(l.snapshot().byReason["dropped-duplicate"], 1);
  assert.equal(e.detail, "canonical match seg-9");
});

check("D2: empty translation is a full-weight failure", () => {
  assert.equal(V5_DROP_WEIGHTS["dropped-empty-translation"], 1);
  const l = new V5OutcomeLedger();
  l.record("t1", "dropped-empty-translation");
  l.record("t2", "dropped-empty-translation");
  l.record("t3", "dropped-empty-translation");
  assert.equal(l.snapshot().budgetExhausted, true);
});

check("D2: decode timeout + queue shed + stt-all-legs-failed are full weight", () => {
  assert.equal(V5_DROP_WEIGHTS["dropped-decode-timeout"], 1);
  assert.equal(V5_DROP_WEIGHTS["dropped-queue-shed"], 1);
  assert.equal(V5_DROP_WEIGHTS["dropped-stt-all-legs-failed"], 1);
  assert.equal(V5_FAILURE_BUDGET, 3);
});

// Dec 9 (V5 seamless fix): bleed is filtered input, not an
// engine failure — 0 weight, surfaced as a terminal event, and
// any number of bleed drops must never exhaust the budget.
check("D2: dropped-bleed weighs 0 and never exhausts the budget", () => {
  assert.equal(V5_DROP_WEIGHTS["dropped-bleed"], 0);
  const l = new V5OutcomeLedger();
  for (let i = 0; i < 10; i++) l.record(`b${i}`, "dropped-bleed", "en at rms 0.009");
  assert.equal(l.snapshot().consecutiveWeight, 0);
  assert.equal(l.snapshot().budgetExhausted, false);
  assert.equal(l.snapshot().byReason["dropped-bleed"], 10);
});

// Dec 9 (phone-test #2, P1): the consecutive weight is CAPPED
// at the budget — the Dec 9 guest side showed 11.00/3, a
// number that told triage nothing 3.00/3 did not. Capping
// preserves the 9-silences-read-3.0 assertion above.
check("D2: consecutive weight caps at the budget (never 11.00/3)", () => {
  const l = new V5OutcomeLedger();
  for (let i = 0; i < 12; i++) l.record(`q${i}`, "dropped-quiet-speech");
  assert.equal(l.snapshot().consecutiveWeight, 3);
  assert.equal(l.snapshot().budgetExhausted, true);
  assert.equal(l.snapshot().byReason["dropped-quiet-speech"], 12);
  // A delivery still resets the capped weight to zero.
  l.record("d1", "delivered");
  assert.equal(l.snapshot().consecutiveWeight, 0);
  assert.equal(l.snapshot().budgetExhausted, false);
});

// Dec 9 (phone-test #2, P1): quiet speech and silence are
// input conditions, not engine failures — any number of them
// must never exhaust the ENGINE budget (the only budget that
// fails the session). Only engine-side drops accrue it.
check("D2: quiet/no-speech drops never exhaust the engine budget", () => {
  const l = new V5OutcomeLedger();
  for (let i = 0; i < 12; i++) l.record(`q${i}`, "dropped-quiet-speech");
  for (let i = 0; i < 9; i++) l.record(`s${i}`, "dropped-no-speech-detected");
  assert.equal(l.snapshot().budgetExhausted, true, "total weight still exhausts (diagnostic)");
  assert.equal(l.snapshot().consecutiveEngineWeight, 0);
  assert.equal(l.snapshot().engineBudgetExhausted, false);
  // Queue sheds and stale drops are queue/session conditions too.
  l.record("qs1", "dropped-queue-shed");
  l.record("st1", "dropped-stale");
  assert.equal(l.snapshot().engineBudgetExhausted, false);
  // Three engine failures DO exhaust it.
  l.record("e1", "dropped-stt-all-legs-failed");
  l.record("e2", "dropped-translate-failed");
  assert.equal(l.snapshot().engineBudgetExhausted, false);
  l.record("e3", "dropped-decode-timeout");
  assert.equal(l.snapshot().consecutiveEngineWeight, 3);
  assert.equal(l.snapshot().engineBudgetExhausted, true);
  // A delivery resets the engine weight too.
  l.record("d1", "delivered");
  assert.equal(l.snapshot().consecutiveEngineWeight, 0);
  assert.equal(l.snapshot().engineBudgetExhausted, false);
});

// D2 classification fix (found by the V5-D2 Playwright gate):
// the no-heard classification is by AUDIO ENERGY, never by
// blob presence — a silence-flush turn (RMS ~0, blobs of
// encoded silence) is no-speech (1/3), not quiet speech.
check("D2/classifyNoHeard: digital silence (RMS 0) is no-speech, not quiet speech", () => {
  assert.equal(classifyNoHeard(0, "", 0.02, 0.001), "dropped-no-speech-detected");
  assert.equal(classifyNoHeard(0.0005, "", 0.02, 0.001), "dropped-no-speech-detected");
  assert.equal(classifyNoHeard(0, "   ", 0.02, 0.001), "dropped-no-speech-detected");
});

check("D2/classifyNoHeard: real energy below the gate is quiet speech (full weight)", () => {
  assert.equal(classifyNoHeard(0.005, "", 0.02, 0.001), "dropped-quiet-speech");
  assert.equal(classifyNoHeard(0.015, "", 0.02, 0.001), "dropped-quiet-speech");
  // A Live partial with no final means the model heard
  // something, even at RMS 0.
  assert.equal(classifyNoHeard(0, "um", 0.02, 0.001), "dropped-quiet-speech");
});

check("D2/classifyNoHeard: speech-level audio with no text is all-legs-failed (full weight)", () => {
  assert.equal(classifyNoHeard(0.02, "", 0.02, 0.001), "dropped-stt-all-legs-failed");
  assert.equal(classifyNoHeard(0.21, "", 0.02, 0.001), "dropped-stt-all-legs-failed");
});

check("D2: silence-flush storm does NOT exhaust the budget — 8 silent flushes at RMS 0 stay under 3", () => {
  const l = new V5OutcomeLedger();
  for (let i = 1; i <= 8; i++) {
    l.record(`v4-${i}`, classifyNoHeard(0, "", 0.02, 0.001));
  }
  assert.equal(l.snapshot().byReason["dropped-no-speech-detected"], 8);
  assert.equal(l.snapshot().byReason["dropped-quiet-speech"] ?? 0, 0);
  // 8 × 1/3 ≈ 2.67 — under the budget of 3 (float-safe check).
  assert.ok(l.snapshot().consecutiveWeight < 3);
  assert.equal(l.snapshot().budgetExhausted, false);
});

check("D2: turn records exist before heard text (created at segmentation)", () => {
  const r = createV5TurnRecord({ turnId: "v4-1", sequenceNumber: 1, audioRms: 0.21, hadAudio: true });
  assert.equal(r.lifecycle, "listening");
  assert.equal(r.outcome, null);
  assert.equal(r.sequenceNumber, 1);
  assert.equal(terminalLifecycleForOutcome("delivered"), "done");
  assert.equal(terminalLifecycleForOutcome("delivered-original-only"), "failed-open");
  assert.equal(terminalLifecycleForOutcome("dropped-duplicate"), "duplicate-suppressed");
  assert.equal(terminalLifecycleForOutcome("dropped-no-speech-detected"), "no-speech");
  assert.equal(terminalLifecycleForOutcome("dropped-translate-failed"), "failed");
});

// -- D3: §7.5 derivation table — every cell -----------------------

function baseInput(overrides = {}) {
  return {
    mode: "translated",
    modeName: "Hear translation",
    noPeerConnected: false,
    peers: [{ state: "live", cause: null, engine: "v4", deadLeg: null, servingLeg: "Transcribe Live", reProbeInSec: null }],
    liveState: "listening",
    translatingSecs: 0,
    translatingTurnId: null,
    speakingTurnId: null,
    queueDepth: 0,
    sessionAgeSec: 30,
    // A session is starting by default (rows 10/11 need it);
    // the no-session cases pass sessionStarting: false.
    sessionStarting: true,
    mediaDown: false,
    ...overrides,
  };
}

check("D3/table row 1: mode call → off BY MODE wording only", () => {
  const d = deriveTranslationDisplay(baseInput({ mode: "call", modeName: "Original voice" }));
  assert.equal(d.row, 1);
  assert.equal(d.pill, "Original voice");
  assert.equal(d.diagnostics, "Translation off by mode — Original voice selected");
});

check("D3/table row 2: waiting room", () => {
  const d = deriveTranslationDisplay(baseInput({ noPeerConnected: true }));
  assert.equal(d.row, 2);
  assert.equal(d.pill, "Waiting for someone to join…");
  assert.equal(d.diagnostics, "Translation idle — no peer connected");
});

check("D3/table row 3: failed-open, no live peer", () => {
  const d = deriveTranslationDisplay(
    baseInput({
      peers: [{ state: "failed-open", cause: "all-engines-failed", engine: null, deadLeg: null, servingLeg: null, reProbeInSec: 42 }],
    }),
  );
  assert.equal(d.row, 3);
  assert.equal(d.pill, "Original audio only — translation unavailable");
  assert.equal(d.diagnostics, "Translation failed-open — all engines failed (all-engines-failed) • re-probe in 42s");
});

check("D3/table row 4: failed-over, no live peer", () => {
  const d = deriveTranslationDisplay(
    baseInput({
      peers: [{ state: "failed-over", cause: "v4-failed", engine: "groq", deadLeg: null, servingLeg: "OpenRouter", reProbeInSec: null }],
    }),
  );
  assert.equal(d.row, 4);
  assert.equal(d.pill, "Translation via fallback");
  assert.equal(d.diagnostics, "Translation via fallback • Groq failed (v4-failed)");
});

check("D3/table row 4a: paused (non-core, no backup) — pill/diagnostics paused, never fallback", () => {
  const d = deriveTranslationDisplay(
    baseInput({
      peers: [{ state: "paused", cause: "rate-limited", engine: "gemini4", deadLeg: null, servingLeg: null, reProbeInSec: null }],
    }),
  );
  assert.equal(d.row, 4);
  assert.equal(d.pill, "Translation paused — retrying");
  assert.equal(
    d.diagnostics,
    "Translation paused — retrying Gemini 4 Live Translate • Gemini 4 Live Translate failed (rate-limited) • no backup engine for this language pair",
  );
  assert.ok(!d.pill.includes("fallback") && !d.diagnostics.includes("via fallback"));
  // Paused beats failed-over (a peer with no translation outranks
  // one served by a fallback); a live peer suppresses it, like row 4.
  const mixed = deriveTranslationDisplay(
    baseInput({
      peers: [
        { state: "failed-over", cause: "rate-limited", engine: "gemini4", deadLeg: null, servingLeg: null, reProbeInSec: null },
        { state: "paused", cause: "rate-limited", engine: "gemini4", deadLeg: null, servingLeg: null, reProbeInSec: null },
      ],
    }),
  );
  assert.equal(mixed.pill, "Translation paused — retrying");
  const withLive = deriveTranslationDisplay(
    baseInput({
      peers: [
        { state: "paused", cause: "rate-limited", engine: "gemini4", deadLeg: null, servingLeg: null, reProbeInSec: null },
        { state: "live", cause: null, engine: "gemini4", deadLeg: null, servingLeg: null, reProbeInSec: null },
      ],
    }),
  );
  assert.equal(withLive.row, 9);
});

check("D3/table row 5: degraded peer", () => {
  const d = deriveTranslationDisplay(
    baseInput({
      peers: [
        { state: "degraded", cause: "live-stall", engine: "v4", deadLeg: "Transcribe Live", servingLeg: "Transcribe Live (chunked)", reProbeInSec: null },
      ],
    }),
  );
  assert.equal(d.row, 5);
  assert.equal(d.pill, "Listening via V4 · Transcribe Live (chunked)");
  assert.equal(d.diagnostics, "Translation degraded — Transcribe Live dead (live-stall) • serving: V4 · Transcribe Live (chunked)");
});

check("D3/table row 6: live + translating > 1s", () => {
  const d = deriveTranslationDisplay(baseInput({ translatingSecs: 3, translatingTurnId: "v4-7" }));
  assert.equal(d.row, 6);
  assert.equal(d.pill, "Translating (3s)");
  assert.equal(d.diagnostics, "Translation live via V4 · Transcribe Live • turn v4-7 translating 3s");
});

check("D3/table row 7: live + speaking", () => {
  const d = deriveTranslationDisplay(baseInput({ liveState: "speaking", speakingTurnId: "v4-7" }));
  assert.equal(d.row, 7);
  assert.equal(d.pill, "Speaking");
  assert.equal(d.diagnostics, "Translation live via V4 · Transcribe Live • speaking turn v4-7");
});

check("D3/table row 8: live + queue depth > 0", () => {
  const d = deriveTranslationDisplay(baseInput({ queueDepth: 2 }));
  assert.equal(d.row, 8);
  assert.equal(d.pill, "Translation queued…");
  assert.equal(d.diagnostics, "Translation live via V4 · Transcribe Live • queue depth 2");
});

check("D3/table row 9: live, otherwise", () => {
  const d = deriveTranslationDisplay(baseInput());
  assert.equal(d.row, 9);
  assert.equal(d.pill, "Listening via V4 · Transcribe Live");
  assert.equal(d.diagnostics, "Translation live via V4 · Transcribe Live");
});

check("H1: pill/diagnostics name Gemini 4 while it serves, never V4", () => {
  const g4 = [{ state: "live", cause: null, engine: "gemini4", deadLeg: null, servingLeg: null, reProbeInSec: null }];
  const d9 = deriveTranslationDisplay(baseInput({ peers: g4 }));
  assert.equal(d9.pill, "Listening via Gemini 4 Live Translate");
  assert.equal(d9.diagnostics, "Translation live via Gemini 4 Live Translate");
  const d6 = deriveTranslationDisplay(baseInput({ peers: g4, translatingSecs: 3, translatingTurnId: "g4-1" }));
  assert.equal(d6.diagnostics, "Translation live via Gemini 4 Live Translate • turn g4-1 translating 3s");
  const d7 = deriveTranslationDisplay(baseInput({ peers: g4, liveState: "speaking", speakingTurnId: "g4-1" }));
  assert.equal(d7.diagnostics, "Translation live via Gemini 4 Live Translate • speaking turn g4-1");
  const d8 = deriveTranslationDisplay(baseInput({ peers: g4, queueDepth: 2 }));
  assert.equal(d8.diagnostics, "Translation live via Gemini 4 Live Translate • queue depth 2");
  const d5 = deriveTranslationDisplay(baseInput({ peers: [{ ...g4[0], state: "degraded", cause: "stall" }] }));
  assert.equal(d5.pill, "Listening via Gemini 4 Live Translate");
  assert.ok(!d5.diagnostics.includes("V4"), d5.diagnostics);
  const d4 = deriveTranslationDisplay(baseInput({ peers: [{ state: "failed-over", cause: "rate-limited", engine: "gemini4", deadLeg: null, servingLeg: null, reProbeInSec: null }] }));
  assert.equal(d4.diagnostics, "Translation via fallback • Gemini 4 Live Translate failed (rate-limited)");
  // Other engines are named accurately too (no V4 hardcode).
  for (const [engine, name] of [["live", "Gemini Live"], ["groq", "Groq"], ["webspeech", "Web Speech"]]) {
    const d = deriveTranslationDisplay(baseInput({ peers: [{ state: "live", cause: null, engine, deadLeg: null, servingLeg: null, reProbeInSec: null }] }));
    assert.equal(d.pill, `Listening via ${name}`, engine);
  }
});

check("D3/table row 10: starting < 10s, no peer flag", () => {
  const d = deriveTranslationDisplay(baseInput({ peers: [], sessionAgeSec: 4, sessionStarting: true }));
  assert.equal(d.row, 10);
  assert.equal(d.pill, "Starting translation…");
  assert.equal(d.diagnostics, "Translation starting — session connecting");
});

check("D3/table row 11: starting ≥ 10s, no peer flag", () => {
  const d = deriveTranslationDisplay(baseInput({ peers: [], sessionAgeSec: 12, sessionStarting: true }));
  assert.equal(d.row, 11);
  assert.equal(d.pill, "Translation paused — tap Retry");
  assert.equal(d.diagnostics, "Translation stalled at start — no session flag in 10s (bug if repeated)");
});

check("D3/table row 12: media down (reachable once rows 10/11 are gated on a session starting)", () => {
  // With the Dec 5 gate, row 12 IS reachable: no session is
  // starting (so rows 10/11 cannot fire) and media is down.
  // When a session IS starting and old, row 11 still wins over
  // row 12 (table priority is top-to-bottom).
  const down = deriveTranslationDisplay(
    baseInput({
      peers: [{ state: "unknown", cause: null, engine: null, deadLeg: null, servingLeg: null, reProbeInSec: null }],
      sessionAgeSec: 30,
      sessionStarting: false,
      mediaDown: true,
    }),
  );
  assert.equal(down.row, 12);
  assert.equal(down.pill, "Connection lost — tap to rejoin");
  assert.equal(down.diagnostics, "Translation paused — connection lost");
  const stalled = deriveTranslationDisplay(
    baseInput({
      peers: [{ state: "unknown", cause: null, engine: null, deadLeg: null, servingLeg: null, reProbeInSec: null }],
      sessionAgeSec: 30,
      sessionStarting: true,
      mediaDown: true,
    }),
  );
  assert.equal(stalled.row, 11);
});

check("D3/table row 13: no row matched renders the mode name + bug line", () => {
  // Row 13 fires when no session is starting (rows 10/11 cannot
  // fire), no peer flag is set, and media is not down — the
  // 1aa/1ae shape: mic blocked, no session, no stream. The mode
  // name is the pill, never a start that never began.
  const d = deriveTranslationDisplay(
    baseInput({
      peers: [{ state: "unknown", cause: null, engine: null, deadLeg: null, servingLeg: null, reProbeInSec: null }],
      sessionAgeSec: 30,
      sessionStarting: false,
      mediaDown: false,
    }),
  );
  assert.equal(d.row, 13);
  assert.equal(d.pill, "Hear translation");
  assert.equal(d.diagnostics, "Translation unknown — no flag set (bug)");
});

check("D3: no session starting → mode name at ANY age (1aa/1ae, Dec 5/6 UAT)", () => {
  for (const age of [2, 30]) {
    const d = deriveTranslationDisplay(baseInput({ peers: [], sessionAgeSec: age, sessionStarting: false }));
    assert.equal(d.row, 13, `age ${age}s with no session starting must reach row 13`);
    assert.equal(d.pill, "Hear translation");
  }
});

check("D3: 'Translation off' as a bare string never appears except row 1's by-mode wording", () => {
  const cases = [
    baseInput({ mode: "translated" }),
    baseInput({ peers: [{ state: "failed-open", cause: "all-engines-failed", engine: null, deadLeg: null, servingLeg: null, reProbeInSec: 60 }] }),
    baseInput({ peers: [{ state: "failed-over", cause: "v4-failed", engine: "groq", deadLeg: null, servingLeg: null, reProbeInSec: null }] }),
    baseInput({ peers: [], sessionAgeSec: 30 }),
  ];
  for (const c of cases) {
    const d = deriveTranslationDisplay(c);
    assert.ok(!d.pill.includes("Translation off"), `pill must not say "Translation off": ${d.pill}`);
    assert.ok(!d.diagnostics.startsWith("Translation off"), `diag must not start "Translation off": ${d.diagnostics}`);
  }
  const row1 = deriveTranslationDisplay(baseInput({ mode: "call" }));
  assert.ok(row1.diagnostics.includes("off by mode"));
});

check("D3: priority — failed-open beats failed-over; live peer suppresses rows 3/4", () => {
  const d = deriveTranslationDisplay(
    baseInput({
      peers: [
        { state: "failed-open", cause: "all-engines-failed", engine: null, deadLeg: null, servingLeg: null, reProbeInSec: 60 },
        { state: "failed-over", cause: "v4-failed", engine: "groq", deadLeg: null, servingLeg: null, reProbeInSec: null },
      ],
    }),
  );
  assert.equal(d.row, 3);
  const withLive = deriveTranslationDisplay(
    baseInput({
      peers: [
        { state: "failed-open", cause: "all-engines-failed", engine: null, deadLeg: null, servingLeg: null, reProbeInSec: 60 },
        { state: "live", cause: null, engine: "v4", deadLeg: null, servingLeg: "Transcribe Live", reProbeInSec: null },
      ],
    }),
  );
  assert.equal(withLive.row, 9);
});

// -- D1: mode-policy applicator -----------------------------------

check("D1: applyModePolicy flips speakTranslation per mode with read-back", () => {
  const r = newRecipientState("peer-1", "call", "open");
  const applied = applyModePolicy(r, "text", "open");
  assert.equal(applied.speakTranslation, false);
  assert.equal(applied.audioPolicy, "read");
  assert.equal(applied.readBackOk, true);
  assert.equal(r.policy.speakTranslation, false);
  const applied2 = applyModePolicy(r, "translated", "open");
  assert.equal(applied2.speakTranslation, true);
  assert.equal(applied2.audioPolicy, "hear");
  assert.equal(applied2.readBackOk, true);
  const applied3 = applyModePolicy(r, "call", "open");
  assert.equal(applied3.audioPolicy, "original");
  assert.equal(applied3.speakTranslation, false);
});

check("D1: moderated gates are recipient state (floor theirs holds the mic)", () => {
  const pHeld = deriveRecipientPolicy("moderated", "theirs");
  assert.equal(pHeld.micHeld, true);
  assert.equal(pHeld.remoteInputAllowed, true);
  assert.equal(pHeld.uninterruptiblePlayback, true);
  const pMine = deriveRecipientPolicy("moderated", "mine");
  assert.equal(pMine.micHeld, false);
  assert.equal(pMine.remoteInputAllowed, false);
  const pOpen = deriveRecipientPolicy("moderated", "open");
  assert.equal(pOpen.micHeld, false);
  assert.equal(pOpen.remoteInputAllowed, true);
});

check("D1: policy lives on the recipient — a fresh session inherits it (no session default to repair)", () => {
  const r = newRecipientState("peer-1", "translated", "open");
  // A (re)created session reads the recipient policy at
  // construction; the applicator is not re-run for the session.
  const fresh = newRecipientState("peer-1", r.mode, r.floor);
  assert.equal(fresh.policy.speakTranslation, true);
  assert.equal(fresh.policy.audioPolicy, "hear");
});

// -- S1: bounded decode -------------------------------------------

check("S1: withTimeout rejects a hung decode at the 5 s design bound", async () => {
  const start = Date.now();
  const hung = new Promise(() => {});
  await assert.rejects(withTimeout(hung, 50, "decodeAudioData"), /timeout after 50ms/);
  assert.ok(Date.now() - start < 1000, "timeout fired promptly");
  assert.equal(V5_DECODE_TIMEOUT_MS, 5000);
});

check("S1: withTimeout passes a fast decode through untouched", async () => {
  const v = await withTimeout(Promise.resolve("wav-ok"), 5000, "decodeAudioData");
  assert.equal(v, "wav-ok");
});

// -- S3: live exhaustion ------------------------------------------

check("S3: 3rd Live failure enters live-exhausted with a 60 s re-probe", () => {
  let s = newLiveExhaustion();
  s = recordLiveFailure(s, 1000);
  assert.equal(s.health, "degraded");
  s = recordLiveFailure(s, 2000);
  assert.equal(s.health, "degraded");
  s = recordLiveFailure(s, 3000);
  assert.equal(s.health, "exhausted");
  assert.equal(s.failures, 3);
  assert.equal(s.reProbeAtMs, 3000 + V5_LIVE_REPROBE_INTERVAL_MS);
  assert.equal(V5_LIVE_MAX_FAILURES, 3);
  assert.equal(V5_LIVE_REPROBE_INTERVAL_MS, 60000);
});

check("S3: re-probe failure does NOT reset the budget; success clears exhausted", () => {
  let s = newLiveExhaustion();
  s = recordLiveFailure(s, 0);
  s = recordLiveFailure(s, 0);
  s = recordLiveFailure(s, 0);
  assert.equal(s.health, "exhausted");
  s = recordLiveReprobeAttempt(s, 61000);
  assert.equal(s.health, "exhausted");
  assert.equal(s.failures, 3);
  assert.equal(s.reProbesAttempted, 1);
  s = recordLiveReprobeSuccess(s);
  assert.equal(s.health, "up");
  assert.equal(s.failures, 0);
  assert.equal(s.reProbeAtMs, null);
});

// -- Watchdog thresholds (§7.7) -----------------------------------

check("watchdog thresholds match the §7.7 table", () => {
  assert.equal(V5_WATCHDOG.turnNoTerminalMs, 3500); // Dec 12 STT fix: rescue before leg timeout
  assert.equal(V5_WATCHDOG.liveStallMs, 8000);
  assert.equal(V5_WATCHDOG.legTimeoutMs, 4000);
  assert.equal(V5_WATCHDOG.decodeTimeoutMs, 5000);
  assert.equal(V5_WATCHDOG.queueCapOneToOne, 3);
  assert.equal(V5_WATCHDOG.queueCapGroup, 5);
});

// -- §7.8 queue health --------------------------------------------

check("queue: cap 3 (1:1) sheds the oldest unstarted turn as dropped-queue-shed", () => {
  const q = new V5TurnQueue(3);
  q.enqueue({ turnId: "t1", createdAt: 1000, payload: 1 });
  q.enqueue({ turnId: "t2", createdAt: 2000, payload: 2 });
  q.enqueue({ turnId: "t3", createdAt: 3000, payload: 3 });
  assert.equal(q.depth, 3);
  const shed = q.enqueue({ turnId: "t4", createdAt: 4000, payload: 4 });
  assert.equal(shed?.turnId, "t1");
  assert.equal(q.shed, 1);
  assert.equal(q.depth, 3);
  assert.deepEqual(q.shedIds, ["t1"]);
  const snap = q.snapshot(5000);
  assert.equal(snap.depth, 3);
  assert.equal(snap.shed, 1);
  assert.equal(snap.oldestTurnAgeMs, 3000);
});

check("queue: cap 5 (group) holds five before shedding", () => {
  const q = new V5TurnQueue(5);
  for (let i = 1; i <= 5; i++) q.enqueue({ turnId: `t${i}`, createdAt: i * 1000, payload: i });
  assert.equal(q.enqueue({ turnId: "t6", createdAt: 6000, payload: 6 })?.turnId, "t1");
});

check("queue: dequeue removes the head so it can never be shed mid-flight", () => {
  const q = new V5TurnQueue(1);
  q.enqueue({ turnId: "t1", createdAt: 1000, payload: 1 });
  assert.equal(q.dequeue()?.turnId, "t1");
  assert.equal(q.enqueue({ turnId: "t2", createdAt: 2000, payload: 2 }), null);
  assert.equal(q.shed, 0);
});

// -- §4.5 committed-text registry (coordinator R2) ----------------

check("R2/dedup: same segment ID is a duplicate by definition (no time expiry)", () => {
  const reg = new V5CommittedRegistry();
  reg.record({ segmentId: "seg-1", canonicalText: "hello there", status: "committed", committedAt: 1000, audioStartMs: 0, audioEndMs: 1000 });
  assert.equal(
    reg.classify({ segmentId: "seg-1", canonicalText: "hello there", audioStartMs: 2000, audioEndMs: 3000, otherSpeechSince: true }),
    "duplicate",
  );
});

check("R2/dedup: same text + overlapping audio is a system re-delivery", () => {
  const reg = new V5CommittedRegistry();
  reg.record({ segmentId: "seg-1", canonicalText: "hello there", status: "committed", committedAt: 1000, audioStartMs: 0, audioEndMs: 1000 });
  assert.equal(
    reg.classify({ segmentId: "seg-2", canonicalText: "hello there", audioStartMs: 500, audioEndMs: 1500, otherSpeechSince: false }),
    "duplicate",
  );
});

check("R2/dedup: same text, different segment, non-overlapping audio, other speech since = genuine repeat", () => {
  const reg = new V5CommittedRegistry();
  reg.record({ segmentId: "seg-1", canonicalText: "hello there", status: "committed", committedAt: 1000, audioStartMs: 0, audioEndMs: 1000 });
  assert.equal(
    reg.classify({ segmentId: "seg-2", canonicalText: "hello there", audioStartMs: 5000, audioEndMs: 6000, otherSpeechSince: true }),
    "genuine-repeat",
  );
});

check("R2/D3: a failed turn arms dedup but its retry (new segment, same text) is NOT a duplicate", () => {
  const reg = new V5CommittedRegistry();
  reg.record({ segmentId: "seg-1", canonicalText: "hello there", status: "failed", committedAt: 1000, audioStartMs: 0, audioEndMs: 1000 });
  assert.equal(
    reg.classify({ segmentId: "seg-2", canonicalText: "hello there", audioStartMs: 5000, audioEndMs: 6000, otherSpeechSince: false }),
    "new",
  );
  // …but the late original (same segment ID) is suppressed.
  assert.equal(
    reg.classify({ segmentId: "seg-1", canonicalText: "hello there", audioStartMs: 0, audioEndMs: 1000, otherSpeechSince: false }),
    "duplicate",
  );
});

// -- Feature flag (§1.3) ------------------------------------------

check("flag: default is v4; ?engine=v5 selects V5; stored preference respected", () => {
  assert.equal(V5_ENGINE_FLAG_DEFAULT, "v4");
  assert.equal(resolveEngineFlag(null, null), "v4");
  assert.equal(resolveEngineFlag("?engine=v5", null), "v5");
  assert.equal(resolveEngineFlag("?engine=v4", "v5"), "v4");
  assert.equal(resolveEngineFlag(null, "v5"), "v5");
  assert.equal(resolveEngineFlag("?engine=bogus", null), "v4");
});

console.log(`\nV5 Phase 3 unit tests: ${checks} checks passed`);
