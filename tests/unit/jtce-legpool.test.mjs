/** JTCE round 2 leg-pool tests — latency/quota checks adapted
 * from prototypes/latency (21 checks) + Boost B reconciliation
 * (Gemini primary, Groq fallback only). Synthetic only. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-legpool");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce-vnext/leg-pool.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"],
  { cwd: ROOT, stdio: "pipe" });
const P = await import(join(outDir, "leg-pool.js"));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

check("budgets: stricter compatible (caption600 held1200/1500 voice2000 spec0)", () => {
  assert.equal(P.JTCE_BUDGETS.captionMs, 600);
  assert.equal(P.JTCE_BUDGETS.heldP50Ms, 1200);
  assert.equal(P.JTCE_BUDGETS.heldP95Ms, 1500);
  assert.equal(P.JTCE_BUDGETS.voiceMs, 2000);
  assert.equal(P.JTCE_BUDGETS.speculationPerMinute, 0);
});

check("R14 measured: Groq primary translate, Gemini fallback", () => {
  const pool = P.LegPool.translate(0);
  const order = pool.order(0);
  assert.equal(order[0], "groq");
  const groq = P.TRANSLATE_LEG_BUDGETS.find((b) => b.leg === "groq");
  assert.ok(groq.perMinute <= groq.capPerMinute);
  assert.match(groq.assumption, /MEASURED/);
  for (const b of P.TRANSLATE_LEG_BUDGETS) {
    assert.ok(b.perMinute + b.burst <= b.capPerMinute + 2, b.leg);
    assert.ok(b.assumption.length > 10, `${b.leg} assumption labelled`);
  }
});

check("pool rotation spreads load within real cap (R3)", () => {
  const pool = P.LegPool.translate(0);
  assert.equal(pool.order(0)[0], "groq"); // R14 POOL1 measured Groq primary
  const legs = new Set();
  for (let i = 0; i < 12; i++) {
    const d = pool.dispatch({ speakerId: i % 3 === 0 ? "A" : "B", nowMs: i * 5000 });
    assert.ok(d, `dispatch ${i}`);
    legs.add(d.leg);
  }
  assert.ok(legs.size >= 2, `rotation legs ${[...legs]}`);
});

check("dynamic lending: active speaker not starved by static division", () => {
  const pool = P.LegPool.translate(0);
  // A speaks 8 clauses in a minute, B/C idle: room bucket lends.
  let served = 0;
  for (let i = 0; i < 8; i++) {
    if (pool.dispatch({ speakerId: "A", nowMs: i * 5000 })) served++;
  }
  assert.equal(served, 8);
  assert.equal(pool.roomRateFor("A", 40000), 8);
});

check("429 cooldown >=60s, alternate serves, no same-leg retry in window", () => {
  const pool = P.LegPool.translate(0);
  const first = pool.dispatch({ speakerId: "A", nowMs: 0 });
  const until = pool.recordFailure(first.leg, 0, { status: 429, retryAfterMs: 5000 });
  assert.ok(until >= 60000, `cool until ${until}`);
  const next = pool.dispatch({ speakerId: "A", nowMs: 1000 });
  assert.notEqual(next.leg, first.leg);
  assert.ok(pool.isCooled(first.leg, 30000));
});

check("502 exponential cooldown, success resets", () => {
  const pool = P.LegPool.translate(0);
  const u1 = pool.recordFailure("ernie", 0, { status: 502 });
  assert.equal(u1, 30000);
  const u2 = pool.recordFailure("ernie", 30000, { status: 502 });
  assert.equal(u2, 30000 + 60000);
  pool.recordSuccess("ernie");
  assert.equal(pool.isCooled("ernie", 30000), false);
});

check("timeout + shape + daily-exhausted cooldowns", () => {
  const pool = P.LegPool.translate(0);
  assert.equal(pool.recordFailure("gemini", 0, { timeout: true }), 15000);
  assert.ok(pool.recordFailure("gemini", 15000, { timeout: true }) >= 15000 + 60000);
  assert.equal(pool.recordFailure("groq", 0, { deterministicShape: true }), 600000);
  assert.ok(pool.recordFailure("ernie", 0, { authOrDailyExhausted: true }) >= 1800000);
});

check("all legs cooled -> dispatch null (heard+delayed, never invented)", () => {
  const pool = P.LegPool.translate(0);
  for (const leg of ["gemini", "ernie", "groq"]) {
    pool.recordFailure(leg, 0, { status: 429 });
  }
  assert.equal(pool.dispatch({ speakerId: "A", nowMs: 1000 }), null);
});

check("coalescing arms only under quota pressure with pending clauses", () => {
  const pool = P.LegPool.translate(0);
  assert.equal(pool.shouldCoalesce(0, 3), false);
  for (let i = 0; i < 30; i++) pool.dispatch({ speakerId: "A", nowMs: 0 });
  assert.equal(pool.shouldCoalesce(0, 1), false);
  // buckets drained at t=0: best wait > 1.5s
  assert.equal(pool.shouldCoalesce(0, 3), true);
});

check("stall watchdogs: pill+reroute, never drop", () => {
  assert.equal(P.stallVerdict({ stage: "held", elapsedMs: 1000 }).stalled, false);
  const held = P.stallVerdict({ stage: "held", elapsedMs: 2500 });
  assert.equal(held.stalled, true);
  assert.equal(held.pill, "translation delayed");
  assert.equal(P.stallVerdict({ stage: "asr", elapsedMs: 2000 }).action, "alternate-asr-leg");
  assert.equal(P.stallVerdict({ stage: "receipt", elapsedMs: 6000 }).action, "anti-entropy-replay");
  assert.equal(P.stallVerdict({ stage: "voice", elapsedMs: 4000 }).action, "tts-rate-step-up");
});

check("TTS policy: adaptive rate, ducking, mic never muted, caption-first", () => {
  assert.equal(P.ttsRateForBacklog(0), 1.1);
  assert.equal(P.ttsRateForBacklog(1), 1.25);
  assert.equal(P.ttsRateForBacklog(3), 1.4);
  assert.equal(P.TTS_POLICY.duckGain, 0.15);
  assert.equal(P.TTS_POLICY.micNeverMuted, true);
  assert.equal(P.TTS_POLICY.captionFirst, true);
  assert.equal(P.TTS_POLICY.staleSkipMs, 12000);
});

check("fairness burst cap: other speaker not starved behind 5", () => {
  const q = [
    ...Array.from({ length: 5 }, (_, i) => ({ speakerId: "A", id: `a${i}` })),
    { speakerId: "B", id: "b0" },
  ];
  const order = P.fairnessOrder(q).map((x) => x.id);
  assert.ok(order.indexOf("b0") <= 2, order.join(","));
});

check("ASR pool R14 measured: Groq primary, Gemini hedge", () => {
  const pool = P.LegPool.asr(0);
  assert.equal(pool.order(0)[0], "groq-whisper");
  const snap = pool.snapshot(0);
  assert.equal(snap.speculationPerMinute, 0);
});

console.log(`\n${passed} passed, 0 failed`);
