/**
 * Dec 20, 2026 — JusTalk fix hardening (Preview only).
 * Gemini leg flapped on upstream 502s while Groq fallback held;
 * audit found: retry budget refilled on every brief
 * "listening" (infinite flap pre-empting the fallback),
 * Live/Gemini4 finals missing the repetition/credit page net
 * Groq/V4 had, other-person-left not tombstoning the dead
 * room, single-room tombstone overwrite, NaN evidence
 * failing open, far-future cooldowns cooling a leg forever.
 * Stubbed only — no provider calls, synthetic text only.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "dec20");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/hallucination-guard.ts", "lib/session-lifecycle.ts",
  "lib/gemini4-live-translate.ts", "lib/leg-cooldown.ts",
  "--target", "es2022", "--module", "nodenext", "--moduleResolution", "nodenext",
  "--outDir", outDir, "--skipLibCheck", "--strict",
], { cwd: ROOT, stdio: "pipe" });
const H = await import(join(outDir, "hallucination-guard.js"));
const S = await import(join(outDir, "session-lifecycle.js"));
const G = await import(join(outDir, "gemini4-live-translate.js"));
const L = await import(join(outDir, "leg-cooldown.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");

let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log(`ok ${checks} - ${name}`); };
const ambient = { turnRms: 0.002, gate: 0.0012, speechMs: 300, peakRms: 0.003 };
const clear = { turnRms: 0.02, gate: 0.0012, speechMs: 1200, peakRms: 0.05 };

check("flap budget: brief establishment never refills retries", () => {
  const t0 = 1_000_000;
  // Establish, die 5 s later on a 502: spent budget carries.
  assert.equal(G.retryCountAfterFailure(1, t0, t0 + 5_000), 1);
  assert.equal(G.retryCountAfterFailure(2, t0, t0 + 59_999), 2);
  // Sustained health refills.
  assert.equal(G.retryCountAfterFailure(2, t0, t0 + G.SUSTAINED_HEALTHY_MS), 0);
  // Unknown start / garbage never refills.
  assert.equal(G.retryCountAfterFailure(2, null, t0), 2);
  assert.equal(G.retryCountAfterFailure(2, Number.NaN, t0), 2);
  // Simulated flap loop exhausts: fallbackDecision stops retrying.
  let spent = 0;
  for (let flap = 0; flap < 10; flap++) {
    spent = G.retryCountAfterFailure(spent, t0, t0 + 3_000);
    const d = G.fallbackDecision("unavailable", spent);
    assert.equal(d.fallbackNow, true, "fallback serves immediately every flap");
    if (!d.retryGemini4) break;
    spent++;
  }
  assert.equal(spent, G.GEMINI4_RETRY_MAX, "flap loop bounded, fallback stays primary");
});

check("transient 5xx is retryable even when body says model unavailable", () => {
  assert.equal(G.classifyGemini4Error(new Error("502 model unavailable")), "unavailable");
  assert.equal(G.classifyGemini4Error(new Error("503 UNAVAILABLE")), "unavailable");
  assert.equal(G.classifyGemini4Error(new Error("404 model not found")), "model-unavailable");
  assert.equal(G.classifyGemini4Error(new Error("403 PERMISSION_DENIED")), "model-unavailable");
  assert.equal(G.classifyGemini4Error(new Error("429 RESOURCE_EXHAUSTED")), "rate-limited");
});

check("hallucination: missing/NaN evidence fails closed for short turns", () => {
  const nan = { turnRms: Number.NaN, gate: 0.0012, speechMs: 300, peakRms: 0.003 };
  assert.equal(H.classifyHeardRisk("Thank you.", nan).risk, "confirm");
  assert.equal(H.classifyHeardRisk("Okay.", { ...ambient, speechMs: Number.NaN }).risk, "confirm");
  // Long genuine sentence with missing evidence still passes.
  assert.equal(
    H.classifyHeardRisk("the meeting moved to tomorrow morning at ten", nan).risk,
    "none",
  );
  // Zero speech energy, several words, loud ambient: corroborate.
  assert.equal(
    H.classifyHeardRisk("the meeting is tomorrow", { turnRms: 0.02, gate: 0.03, speechMs: 0, peakRms: 0.025 }).risk,
    "confirm",
  );
});

check("hallucination: repetition loop at any offset, genuine repeats survive", () => {
  assert.equal(H.isRepetitionLoop("hello teremo de deem teremo de deem teremo de deem"), true);
  assert.equal(H.isRepetitionLoop("I said no no no, not today at all please"), false);
  assert.equal(H.classifyHeardRisk("hello teremo de deem teremo de deem teremo de deem", clear).risk, "reject");
});

check("hallucination: missing silence-stock variants corroborate in ambient only", () => {
  for (const t of ["You.", "Thank you so much.", "Okay, thank you.", "Hello hello.", "Bye bye."]) {
    assert.equal(H.classifyHeardRisk(t, ambient).risk, "confirm", t);
    assert.equal(H.classifyHeardRisk(t, clear).risk, "none", `${t} at clear energy is real speech`);
  }
});

check("hallucination: Gujarati greeting stock corroborates in ambient only", () => {
  // Dec 20 tester probe: "kem cho" at ambient returned none.
  for (const t of [
    "Kem cho?", "kem chho", "Kemcho.", "Kem cho, majama?",
    "Majama.", "Maja ma chhu.", "Saras che.", "Aavjo.",
    "Jai Shree Krishna.", "કેમ છો?", "મજામાં.", "આવજો.",
  ]) {
    assert.equal(H.classifyHeardRisk(t, ambient).risk, "confirm", t);
    assert.equal(H.classifyHeardRisk(t, clear).risk, "none", `${t} at clear energy is real speech`);
  }
  // Longer Gujarati sentence containing the greeting is not stock.
  assert.equal(
    H.classifyHeardRisk("kem cho tame aaje office aavso ke nahi", ambient).risk,
    "none",
  );
});

check("session: multi-room tombstones, per-room clear, legacy shape reads", () => {
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  const now = 2_000_000;
  S.writeTombstone(storage, "abc123", now);
  S.writeTombstone(storage, "def456", now + 1000);
  assert.equal(S.isTombstoned(storage, "abc123", now + 2000), true, "ending B keeps A tombstoned");
  assert.equal(S.isTombstoned(storage, "def456", now + 2000), true);
  S.clearTombstoneForRoom(storage, "def456", now + 2000);
  assert.equal(S.isTombstoned(storage, "def456", now + 2000), false);
  assert.equal(S.isTombstoned(storage, "abc123", now + 2000), true, "explicit join of B keeps A ended");
  // Legacy single-object storage from the Dec 17 build.
  store.set(S.ENDED_TOMBSTONE_KEY, JSON.stringify({ room: "old111", at: now }));
  assert.equal(S.isTombstoned(storage, "old111", now + 1000), true);
  // Future-corrupt stamp does not tombstone forever.
  store.set(S.ENDED_TOMBSTONE_KEY, JSON.stringify([{ room: "fut111", at: now + 365 * 24 * 3600 * 1000 }]));
  assert.equal(S.isTombstoned(storage, "fut111", now), false);
});

check("session: terminal end reasons tombstone, drop/quiet do not", () => {
  assert.equal(S.isTerminalEndReason("You ended the call."), true);
  assert.equal(S.isTerminalEndReason("You ended the call for everyone."), true);
  assert.equal(S.isTerminalEndReason("The host ended the call."), true);
  assert.equal(S.isTerminalEndReason("The other person left the call."), true);
  assert.equal(S.isTerminalEndReason("This call moved to another tab.", true), false);
  assert.equal(S.isTerminalEndReason("The call dropped — the connection didn't come back. Try again."), false);
});

check("session: negative saved age never auto-rejoins; future tab lock ignored", () => {
  const base = {
    savedRoom: "abc123", urlRoom: null, savedAgeMs: -60_000,
    autoFreshMs: 120_000, tombstoned: false, duplicateTab: false,
    urlOnlyRestore: false,
  };
  assert.equal(S.decideRestore(base), "restore-card");
  assert.equal(S.decideRestore({ ...base, savedAgeMs: 30_000 }), "auto-rejoin");
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  const now = 3_000_000;
  S.stampTabLock(storage, "other-tab", now + 365 * 24 * 3600 * 1000);
  assert.equal(S.otherTabHoldsCall(storage, "my-tab", now), false);
  S.stampTabLock(storage, "other-tab", now);
  assert.equal(S.otherTabHoldsCall(storage, "my-tab", now + 1000), true);
});

check("cooldown: far-future stored expiry is capped, NaN arm is a no-op", () => {
  const now = 4_000_000;
  const store = new Map([[L.LEG_COOLDOWN_STORAGE_KEY,
    JSON.stringify({ "groq-whisper": now + 365 * 24 * 3600 * 1000 })]]);
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  L.resetLegCooldownsForTest(storage);
  const until = L.legCoolUntilMs("groq-whisper", now);
  assert.ok(until > now && until <= now + L.MAX_LEG_COOLDOWN_MS, `capped: ${until - now}`);
  L.resetLegCooldownsForTest(null);
  L.coolLeg("groq-whisper", Number.NaN, now);
  assert.equal(L.isLegCooled("groq-whisper", now), false);
  L.resetLegCooldownsForTest(undefined);
});

check("page wiring: flap budget, live final net, terminal tombstone", () => {
  assert.match(page, /retryCountAfterFailure\(rec\.gemini4Retries, rec\.liveListeningSinceAt/);
  assert.match(page, /retryCountAfterFailure\(rec\.liveRetries, rec\.v4ListeningSinceAt/);
  assert.match(page, /retryCountAfterFailure\(rec\.liveRetries, rec\.liveListeningSinceAt/);
  assert.doesNotMatch(page, /rec\.gemini4Retries = 0;\n\s+\/\/ M5/);
  assert.match(page, /invented final retracted at page \(repetition\/credit, live\)/);
  assert.match(page, /invented translated final retracted at page/);
  assert.match(page, /isTerminalEndReason\(reason, opts\?\.quiet === true\)/);
  assert.match(page, /clearTombstoneForRoom\(localStorage, code\)/);
  assert.match(v4, /classifyHeardRisk\(confirmed\.text, evidence\)\.risk === "none"/);
});

console.log(`dec20-hardening: ${checks} checks passed`);
