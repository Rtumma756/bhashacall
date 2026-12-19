/** JTCE D6 clarification shadow engine. Shadow only:
 * executed prompts 0, provider calls 0, observable-only.
 * Physical precision/recall are reserved for a physical-phone
 * benchmark and are NOT claimed or measured here; fixtures
 * and randomized runs assert mechanical invariants only. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-d6-shadow");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce/index.ts", "--outDir", outDir,
  "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node10", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" });
const J = createRequire(import.meta.url)(join(outDir, "index.js"));
const src = readFileSync(join(ROOT, "lib/jtce/d6-shadow.ts"), "utf8");
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };
const ACTIONABLE = new Set(["OFFER_REPLAY", "REQUEST_REPETITION",
  "REQUEST_CONFIRMATION"]);
let fixtureCount = 0;
const base = (over = {}) => ({
  listenerId: "listener-a", segmentId: "seg-1",
  decisionTimeMs: 100000, overlapMs: 0, renderedMs: 2000,
  missingMs: 0, unknownMs: 0, queueDepth: 0, queueAgeMs: 0,
  revisionState: "current", revisionId: 1,
  lifecycleState: "active", disruption: "none",
  echoSuspected: false, clockUncertaintyMs: 10,
  ...over,
});
const expectKind = (engine, input, kind, label) => {
  fixtureCount++;
  const d = engine.evaluate(input);
  assert.equal(d.kind, kind,
    `${label}: want ${kind} got ${d.kind} (${d.reasons})`);
  assert.equal(d.executedPrompts, 0);
  assert.equal(d.unsupportedSpecificPrompts, 0);
  assert.equal(d.providerCalls, 0);
  assert.equal(d.prompt, null);
  assert.equal(d.semanticConfidence, null);
  assert.equal(d.semanticEligibility, "unavailable");
  assert.ok(d.observableConfidence >= 0.05 &&
    d.observableConfidence <= 0.95);
  assert.ok(d.evidenceRefs.every(
    (r) => r.atMs <= d.decisionTimeMs));
  if (kind === "OFFER_REPLAY") {
    assert.equal(d.promptTemplateId, "generic-replay-offer");
  } else if (kind === "REQUEST_REPETITION") {
    assert.equal(d.promptTemplateId,
      "generic-repetition-request");
  } else if (kind === "REQUEST_CONFIRMATION") {
    assert.equal(d.promptTemplateId,
      "generic-confirmation-request");
  } else assert.equal(d.promptTemplateId, null);
  return d;
};

/* --- exports / honesty labels / flag-off --- */
check("exports present via index", () => {
  for (const k of ["D6ClarificationShadow", "evaluateD6Shadow",
    "replayD6Shadow", "verifyD6AuditChain",
    "whitelistD6ShadowInput", "D6_DECISION_KINDS",
    "D6_SHADOW_INPUT_FIELDS", "D6_GENERIC_TEMPLATE_IDS"]) {
    assert.ok(J[k] !== undefined, k);
  }
  assert.deepEqual([...J.D6_DECISION_KINDS], ["NO_ACTION",
    "OBSERVE_UNCERTAINTY", "OFFER_REPLAY", "REQUEST_REPETITION",
    "REQUEST_CONFIRMATION", "SUPPRESS_DUPLICATE"]);
});
check("shadow-only source: no provider/storage/clock/random", () => {
  for (const bad of ["fetch(", "Date.now", "Math.random",
    "localStorage", "indexedDB", "WebSocket", "getUserMedia"]) {
    assert.ok(!src.includes(bad), bad);
  }
  assert.ok(src.includes("reserved"));
  assert.ok(src.includes("NOT claimed"));
});
check("flag-off: live page does not wire the D6 engine", () => {
  assert.ok(!page.includes("D6ClarificationShadow"));
  assert.ok(!page.includes("noteD6ShadowDecision"));
});

/* --- fixture families (>=200 decisions) --- */
check("fixtures: no overlap -> NO_ACTION (x36)", () => {
  const e = new J.D6ClarificationShadow();
  for (let i = 0; i < 36; i++) {
    expectKind(e, base({
      segmentId: `seg-no-${i}`, decisionTimeMs: 100000 + i * 1000,
      renderedMs: 500 + i * 100, cancelledMs: i % 3 ? 0 : 400,
      queueDepth: i % 5, echoSuspected: i % 4 === 0,
      clockUncertaintyMs: i % 4 === 0 ? 500 : 10,
    }), "NO_ACTION", `no-overlap ${i}`);
  }
});
check("fixtures: brief ack-like overlap -> NO_ACTION (x36)", () => {
  const e = new J.D6ClarificationShadow();
  for (let i = 0; i < 36; i++) {
    expectKind(e, base({
      segmentId: `seg-brief-${i}`,
      decisionTimeMs: 200000 + i * 1000,
      overlapMs: 20 + (i % 14) * 20, // 20..280 <= brief 300
      missingMs: (i % 4) * 40, unknownMs: (i % 3) * 50,
    }), "NO_ACTION", `brief ${i}`);
  }
});
check("fixtures: brief overlap + disruption/queue -> OBSERVE (x16)", () => {
  const e = new J.D6ClarificationShadow();
  for (let i = 0; i < 16; i++) {
    expectKind(e, base({
      segmentId: `seg-briefd-${i}`,
      decisionTimeMs: 300000 + i * 1000, overlapMs: 150,
      ...(i % 2 ? { disruption: "drop",
          lifecycleState: "reconnected" }
        : { queueDepth: 12 }),
    }), "OBSERVE_UNCERTAINTY", `brief-disrupted ${i}`);
  }
});
check("fixtures: overlap+missing+replayable -> OFFER_REPLAY (x36)", () => {
  const e = new J.D6ClarificationShadow();
  for (let i = 0; i < 36; i++) {
    expectKind(e, base({
      listenerId: `listener-${i % 6}`,
      segmentId: `seg-replay-${i}`,
      attemptId: `att-${i}`, eventId: `evt-replay-${i}`,
      decisionTimeMs: 400000 + i * 20000,
      overlapMs: 400 + (i % 10) * 150,
      missingMs: 300 + (i % 8) * 200,
      replayEvidenceAvailable: true,
      replayableMs: 2000,
      ...(i % 3 === 0 ? { disruption: "reconnect",
        lifecycleState: "reconnected" } : {}),
    }), "OFFER_REPLAY", `replay ${i}`);
  }
});
check("fixtures: overlap+missing, no replay -> REPETITION (x36)", () => {
  const e = new J.D6ClarificationShadow();
  for (let i = 0; i < 36; i++) {
    expectKind(e, base({
      listenerId: `listener-${i % 6}`,
      segmentId: `seg-rep-${i}`,
      decisionTimeMs: 500000 + i * 20000,
      overlapMs: 350 + (i % 10) * 120,
      missingMs: 250 + (i % 8) * 250,
      replayEvidenceAvailable: false, replayableMs: 0,
      cancelledMs: i % 4 === 0 ? 600 : 0,
    }), "REQUEST_REPETITION", `repetition ${i}`);
  }
});
check("fixtures: significant+missing+conflict -> CONFIRMATION (x24)", () => {
  const e = new J.D6ClarificationShadow();
  for (let i = 0; i < 24; i++) {
    const d = expectKind(e, base({
      segmentId: `seg-conf-${i}`,
      decisionTimeMs: 600000 + i * 20000,
      overlapMs: 900 + i * 60, missingMs: 500 + i * 40,
      revisionState: "conflict", replayEvidenceAvailable: true,
      replayableMs: 3000,
    }), "REQUEST_CONFIRMATION", `confirmation ${i}`);
    assert.ok(d.reasons.includes("revision-conflict-observable"));
  }
});
check("fixtures: conflict without missing/significance (x12)", () => {
  const e = new J.D6ClarificationShadow();
  for (let i = 0; i < 12; i++) {
    expectKind(e, base({
      segmentId: `seg-confx-${i}`,
      decisionTimeMs: 700000 + i * 20000,
      overlapMs: i % 2 ? 500 : 1500,
      missingMs: i % 2 ? 900 : 0,
      revisionState: "conflict",
    }), i % 2 ? "REQUEST_REPETITION" : "NO_ACTION",
    `conflict-gated ${i}`);
  }
});
check("fixtures: echo/clock/unknown/disrupted/queue/future OBSERVE (x48)", () => {
  const e = new J.D6ClarificationShadow();
  const variants = [
    { echoSuspected: true },
    { clockUncertaintyMs: 250 },
    { missingMs: 0, unknownMs: 900 },
    { lifecycleState: "dropped", disruption: "drop" },
    { lifecycleState: "backgrounded", disruption: "background" },
    { lifecycleState: "reconnecting", disruption: "reconnect" },
    { queueDepth: 20 },
    { queueAgeMs: 30000 },
  ];
  for (let i = 0; i < 48; i++) {
    const v = variants[i % variants.length];
    expectKind(e, base({
      segmentId: `seg-obs-${i}`,
      decisionTimeMs: 800000 + i * 20000,
      overlapMs: 1200, missingMs: 900,
      replayEvidenceAvailable: true, replayableMs: 2000,
      ...v,
    }), "OBSERVE_UNCERTAINTY", `observe ${i} ${JSON.stringify(v)}`);
  }
  for (let i = 0; i < 8; i++) {
    const d = expectKind(e, base({
      segmentId: `seg-future-${i}`,
      decisionTimeMs: 900000 + i * 20000,
      eventTimeMs: 900000 + i * 20000 + 5000,
      overlapMs: 1500, missingMs: 1000,
      replayEvidenceAvailable: true, replayableMs: 2000,
    }), "OBSERVE_UNCERTAINTY", `future ${i}`);
    assert.ok(d.reasons.includes("future-evidence-rejected"));
  }
});
check("fixtures: terminated/stale/superseded -> NO_ACTION invalidated (x30)", () => {
  const e = new J.D6ClarificationShadow();
  const variants = [
    { terminated: true }, { lifecycleState: "terminated" },
    { lifecycleState: "ended" }, { revisionState: "stale" },
    { revisionState: "superseded" },
  ];
  for (let i = 0; i < 30; i++) {
    const d = expectKind(e, base({
      segmentId: `seg-inv-${i}`,
      decisionTimeMs: 1000000 + i * 20000,
      overlapMs: 1500, missingMs: 1000,
      replayEvidenceAvailable: true, replayableMs: 2000,
      ...variants[i % variants.length],
    }), "NO_ACTION", `invalidated ${i}`);
    assert.equal(d.invalidated, true);
    assert.ok(d.suppressionReason);
    // Tombstone: a later actionable-looking input stays dead.
    const d2 = expectKind(e, base({
      segmentId: `seg-inv-${i}`,
      decisionTimeMs: 1000000 + i * 20000 + 60000,
      overlapMs: 1500, missingMs: 1000,
      replayEvidenceAvailable: true, replayableMs: 2000,
    }), "NO_ACTION", `tombstoned ${i}`);
    assert.equal(d2.invalidated, true);
  }
});
check("fixtures: duplicate within cooldown -> SUPPRESS (x24 seqs)", () => {
  for (let i = 0; i < 24; i++) {
    const e = new J.D6ClarificationShadow();
    const t = 2000000 + i * 100000;
    const first = expectKind(e, base({
      segmentId: `seg-dup-${i}`, eventId: `evt-dup-${i}`,
      decisionTimeMs: t, overlapMs: 1000, missingMs: 800,
      replayEvidenceAvailable: i % 2 === 0,
      replayableMs: i % 2 === 0 ? 2000 : 0,
    }), i % 2 === 0 ? "OFFER_REPLAY" : "REQUEST_REPETITION",
    `dup-first ${i}`);
    const dup = expectKind(e, base({
      segmentId: `seg-dup-${i}`, eventId: `evt-dup-${i}`,
      decisionTimeMs: t + 1000 + i * 100, overlapMs: 1100,
      missingMs: 900, replayEvidenceAvailable: true,
      replayableMs: 2000,
    }), "SUPPRESS_DUPLICATE", `dup ${i}`);
    assert.equal(dup.priorDecisionSeq, first.seq);
    assert.equal(dup.suppressionReason,
      "duplicate-unresolved-within-cooldown");
    // Different listener, same segment: not a duplicate.
    expectKind(e, base({
      listenerId: "listener-other", segmentId: `seg-dup-${i}`,
      decisionTimeMs: t + 2000, overlapMs: 1000, missingMs: 800,
      replayEvidenceAvailable: true, replayableMs: 2000,
    }), "OFFER_REPLAY", `dup-other-listener ${i}`);
    // After cooldown: actionable again.
    expectKind(e, base({
      segmentId: `seg-dup-${i}`, eventId: `evt-dup-${i}`,
      decisionTimeMs: t + 16000, overlapMs: 1000, missingMs: 800,
      replayEvidenceAvailable: true, replayableMs: 2000,
    }), "OFFER_REPLAY", `dup-after-cooldown ${i}`);
  }
});
check("fixtures: ranges-only evidence measures (x16)", () => {
  const e = new J.D6ClarificationShadow();
  for (let i = 0; i < 16; i++) {
    const t = 3000000 + i * 20000;
    expectKind(e, {
      listenerId: "listener-a", segmentId: `seg-range-${i}`,
      decisionTimeMs: t, overlapStartMs: t - 1500,
      overlapEndMs: t - 300,
      renderedRanges: [{ id: `r-${i}`, startMs: t - 5000,
        endMs: t - 3000 }],
      missingRanges: [{ id: `m-${i}`, startMs: t - 3000,
        endMs: t - 2000 }],
      unknownRanges: [], cancelledRanges: [],
      replayEvidenceAvailable: i % 2 === 0,
      clockUncertaintyMs: 5,
    }, i % 2 === 0 ? "OFFER_REPLAY" : "REQUEST_REPETITION",
    `ranges ${i}`);
  }
});
check("fixture count >= 200", () => {
  console.log(`fixtures: ${fixtureCount}`);
  assert.ok(fixtureCount >= 200, String(fixtureCount));
});

/* --- state semantics --- */
check("resolve + TTL expiry + per-listener unresolved", () => {
  const e = new J.D6ClarificationShadow();
  const inp = (t, seg = "seg-r") => base({
    segmentId: seg, decisionTimeMs: t, overlapMs: 1000,
    missingMs: 800, replayEvidenceAvailable: true,
    replayableMs: 2000 });
  assert.equal(e.evaluate(inp(10000)).kind, "OFFER_REPLAY");
  assert.equal(e.unresolvedFor("listener-a").length, 1);
  assert.equal(e.unresolvedFor("listener-b").length, 0);
  assert.equal(e.resolve("listener-a", "seg-r"), true);
  assert.equal(e.evaluate(inp(11000)).kind, "OFFER_REPLAY");
  // TTL: unresolved expires; far-future input is stale-evidence
  // gated only by its own timestamps, so use fresh event time.
  assert.equal(e.evaluate(inp(11000 + 121000)).kind,
    "OFFER_REPLAY");
  assert.equal(e.summary().executedPrompts, 0);
});
check("revision regression + newer revision revives tombstone", () => {
  const e = new J.D6ClarificationShadow();
  const inp = (t, rev, extra = {}) => base({
    segmentId: "seg-rev", decisionTimeMs: t, overlapMs: 1000,
    missingMs: 800, revisionId: rev,
    replayEvidenceAvailable: true, replayableMs: 2000,
    ...extra });
  assert.equal(e.evaluate(inp(10000, 5)).kind, "OFFER_REPLAY");
  const stale = e.evaluate(inp(40000, 3));
  assert.equal(stale.kind, "NO_ACTION");
  assert.equal(stale.invalidated, true);
  assert.equal(e.evaluate(inp(70000, 5)).kind, "NO_ACTION");
  assert.equal(e.evaluate(inp(100000, 6)).kind, "OFFER_REPLAY");
});
check("explicit invalidate(listener) clears + tombstones", () => {
  const e = new J.D6ClarificationShadow();
  const inp = (t, seg) => base({ segmentId: seg,
    decisionTimeMs: t, overlapMs: 1000, missingMs: 800,
    replayEvidenceAvailable: true, replayableMs: 2000 });
  e.evaluate(inp(10000, "seg-1"));
  e.evaluate(inp(10000, "seg-2"));
  assert.equal(e.invalidate("listener-a", null, "drop-end",
    11000), 2);
  assert.equal(e.unresolvedFor("listener-a").length, 0);
  assert.equal(e.evaluate(inp(50000, "seg-1")).kind, "NO_ACTION");
  assert.equal(e.evaluate(inp(50000, "seg-3")).kind,
    "OFFER_REPLAY");
});
check("stale evidence age -> NO_ACTION invalidated", () => {
  const e = new J.D6ClarificationShadow();
  const d = e.evaluate(base({ decisionTimeMs: 500000,
    eventTimeMs: 400000, overlapMs: 1200, missingMs: 900,
    replayEvidenceAvailable: true, replayableMs: 2000 }));
  assert.equal(d.kind, "NO_ACTION");
  assert.equal(d.suppressionReason, "invalidated-stale-evidence");
});
check("invalid identity / non-finite sanitized, never throws", () => {
  const e = new J.D6ClarificationShadow();
  for (const bad of [null, undefined, 42, "x", {},
    base({ listenerId: "" }), base({ segmentId: 7 }),
    base({ overlapMs: NaN, missingMs: Infinity,
      clockUncertaintyMs: NaN, queueDepth: -3 }),
    base({ revisionState: "bogus", lifecycleState: "bogus",
      disruption: "bogus", overlapMs: 1000, missingMs: 800 })]) {
    const d = e.evaluate(bad);
    assert.ok(J.D6_DECISION_KINDS.includes(d.kind));
    assert.equal(d.executedPrompts, 0);
  }
});
check("bounded audit + unresolved tracking", () => {
  const e = new J.D6ClarificationShadow({
    auditCapacity: 25, maxTrackedKeys: 10, maxUnresolvedKeys: 10 });
  for (let i = 0; i < 200; i++) {
    e.evaluate(base({ listenerId: `l-${i}`,
      segmentId: `s-${i}`, decisionTimeMs: 10000 + i * 20000,
      overlapMs: 1000, missingMs: 800,
      replayEvidenceAvailable: true, replayableMs: 2000 }));
  }
  const s = e.summary();
  assert.ok(s.audit.size <= 25);
  assert.ok(s.audit.evictions >= 175);
  assert.ok(s.unresolvedCount <= 10);
});

/* --- poisoned getters / leakage --- */
check("poisoned getters: only whitelisted fields read", () => {
  let poisonReads = 0;
  const input = base({ overlapMs: 1200, missingMs: 900,
    replayEvidenceAvailable: true, replayableMs: 2000,
    missingRanges: [{ id: "m-1", startMs: 99000, endMs: 99900 }] });
  for (const k of ["truth", "fixtureTruth", "label",
    "humanLabel", "semantic", "criticality", "boundary",
    "transcript", "audio", "pcm", "futureOutcome",
    "expectedDecision", "heard", "understood"]) {
    Object.defineProperty(input, k, { enumerable: true,
      get() { poisonReads++; throw new Error(`poison ${k}`); } });
  }
  Object.defineProperty(input.missingRanges[0], "text",
    { enumerable: true,
      get() { poisonReads++; throw new Error("poison text"); } });
  const d = new J.D6ClarificationShadow().evaluate(input);
  assert.equal(d.kind, "OFFER_REPLAY");
  assert.equal(poisonReads, 0);
});
check("proxy: accessed keys subset of whitelist", () => {
  const accessed = new Set();
  const target = base({ overlapMs: 1200, missingMs: 900,
    truth: "SECRET-TRUTH", humanLabel: "SECRET-LABEL" });
  const proxy = new Proxy(target, {
    get(t, k, r) { accessed.add(String(k));
      return Reflect.get(t, k, r); },
    ownKeys(t) { accessed.add("__ownKeys__");
      return Reflect.ownKeys(t); },
  });
  const d = new J.D6ClarificationShadow().evaluate(proxy);
  const allowed = new Set(J.D6_SHADOW_INPUT_FIELDS);
  for (const k of accessed) {
    assert.ok(allowed.has(k), `non-whitelisted read: ${k}`);
  }
  assert.ok(!JSON.stringify(d).includes("SECRET"));
});

/* --- deterministic replay / audit chain --- */
check("replay reproduces decisions exactly (incl. evictions)", () => {
  const inputs = [];
  for (let i = 0; i < 300; i++) {
    inputs.push(base({
      listenerId: `listener-${i % 4}`,
      segmentId: `seg-replay-${i % 37}`,
      eventId: `evt-${i % 53}`,
      decisionTimeMs: 100000 + i * 700,
      overlapMs: (i * 137) % 2000,
      missingMs: (i * 211) % 1500,
      unknownMs: (i * 89) % 900,
      replayEvidenceAvailable: i % 3 !== 0,
      replayableMs: (i * 53) % 2500,
      echoSuspected: i % 17 === 0,
      clockUncertaintyMs: (i * 29) % 200,
      revisionState: i % 23 === 0 ? "conflict" : "current",
      revisionId: 1 + Math.floor(i / 50),
    }));
  }
  const a = J.replayD6Shadow(inputs, { auditCapacity: 40 });
  const b = J.replayD6Shadow(inputs, { auditCapacity: 40 });
  assert.deepEqual(a, b);
  const e = new J.D6ClarificationShadow({ auditCapacity: 40 });
  const decisions = inputs.map((i) => e.evaluate(i));
  assert.deepEqual(decisions, a);
  const rep = e.replayAudit();
  assert.equal(rep.exact, true, JSON.stringify(rep));
  assert.equal(rep.replayed, 40);
  assert.ok(rep.evictions > 0);
  const log = e.auditLog();
  assert.equal(J.verifyD6AuditChain(log,
    e.summary().audit.chainBaseHash).valid, true);
  const tampered = JSON.parse(JSON.stringify(log));
  tampered[5].kind = "NO_ACTION";
  assert.equal(J.verifyD6AuditChain(tampered,
    e.summary().audit.chainBaseHash).valid, false);
});

/* --- observer + preflight integration --- */
check("observer integration: summary/export carry d6Shadow", () => {
  const obs = new J.ResearchObserver(
    { sessionId: "sess-d6001-a", buildCommit: "abc1234",
      languagePair: "hi-en", deviceClass: "ios" },
    { authorized: true });
  const d = obs.noteD6ShadowDecision(100000, base({
    overlapMs: 1200, missingMs: 900,
    replayEvidenceAvailable: true, replayableMs: 2000 }));
  assert.equal(d.kind, "OFFER_REPLAY");
  const dup = obs.noteD6ShadowDecision(101000, base({
    overlapMs: 1200, missingMs: 900,
    replayEvidenceAvailable: true, replayableMs: 2000 }));
  assert.equal(dup.kind, "SUPPRESS_DUPLICATE");
  const s = obs.summary();
  assert.equal(s.d6Shadow.decisions, 2);
  assert.equal(s.d6Shadow.byDecision.OFFER_REPLAY, 1);
  assert.equal(s.d6Shadow.byDecision.SUPPRESS_DUPLICATE, 1);
  assert.equal(s.d6Shadow.executedPrompts, 0);
  assert.equal(s.executedInterventions, 0);
  assert.equal(s.providerCalls, 0);
  const exp = obs.exportJson({ generatedAtMonoMs: 102000 });
  assert.equal(exp.summary.d6Shadow.decisions, 2);
  const sanitized = J.sanitizeObserverSummary(s);
  assert.equal(sanitized.d6Shadow.decisions, 2);
  assert.equal(sanitized.d6Shadow.executedPrompts, 0);
});
check("observer unauthorized/post-finalize: engine untouched", () => {
  const obs = new J.ResearchObserver(
    { sessionId: "sess-d6002-a" }, { authorized: false });
  const d = obs.noteD6ShadowDecision(100000, base({
    overlapMs: 1200, missingMs: 900,
    replayEvidenceAvailable: true, replayableMs: 2000 }));
  assert.equal(d.kind, "OFFER_REPLAY"); // stateless one-shot
  assert.equal(obs.summary().d6Shadow.decisions, 0);
  const obs2 = new J.ResearchObserver(
    { sessionId: "sess-d6003-a", buildCommit: "abc1234",
      languagePair: "hi-en", deviceClass: "ios" },
    { authorized: true });
  obs2.finalize(50000);
  obs2.noteD6ShadowDecision(100000, base({
    overlapMs: 1200, missingMs: 900,
    replayEvidenceAvailable: true, replayableMs: 2000 }));
  assert.equal(obs2.summary().d6Shadow.decisions, 0);
});
check("preflight tracker: engine summary + sanitize + clear", () => {
  const t = new J.D6ShadowPrepTracker();
  const prep = t.record({ overlapMs: 900 });
  assert.equal(prep.state,
    "observed-overlap-semantic-unavailable");
  const d = t.recordEngine(base({ overlapMs: 1200,
    missingMs: 900, replayEvidenceAvailable: true,
    replayableMs: 2000 }));
  assert.equal(d.kind, "OFFER_REPLAY");
  const s = t.summary();
  assert.equal(s.decisions, 1); // prep count unchanged
  assert.equal(s.engine.decisions, 1);
  assert.equal(s.engine.byDecision.OFFER_REPLAY, 1);
  assert.equal(s.executedPrompts, 0);
  const clean = J.sanitizeD6Summary({
    ...s, engine: { ...s.engine, truth: "SECRET",
      byDecision: { ...s.engine.byDecision, BOGUS: 99 } } });
  assert.equal(clean.engine.byDecision.OFFER_REPLAY, 1);
  assert.equal(clean.engine.byDecision.BOGUS, undefined);
  assert.ok(!JSON.stringify(clean).includes("SECRET"));
  assert.equal(clean.engine.physicalPrecisionRecall,
    "reserved-not-claimed");
  t.clear();
  assert.equal(t.summary().engine.decisions, 0);
  assert.equal(t.summary().decisions, 0);
});

/* --- randomized >=30k with gates + p95 --- */
check("randomized 30k: gates future/leak/unsupported/dup/stale/executed=0, p95<=5ms", () => {
  let seed = 0xd60001;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const e = new J.D6ClarificationShadow();
  const N = 30000;
  const times = new Float64Array(N);
  const gates = { future: 0, leakage: 0, unsupported: 0,
    duplicateExecuted: 0, stale: 0, executed: 0 };
  const byKind = {};
  const lastActionable = new Map(); // key -> {at, cleared}
  const maxRev = new Map();
  let now = 1000000;
  const recentKeys = [];
  for (let i = 0; i < N; i++) {
    now += Math.floor(rnd() * 3000);
    // Mostly fresh segments, ~35% repeats of a recent
    // listener/segment (duplicate/cooldown pressure).
    let listenerId = `listener-${Math.floor(rnd() * 8)}`;
    let segmentId = `seg-${Math.floor(rnd() * 5000)}`;
    if (recentKeys.length && rnd() < 0.35) {
      [listenerId, segmentId] =
        recentKeys[Math.floor(rnd() * recentKeys.length)];
    }
    recentKeys.push([listenerId, segmentId]);
    if (recentKeys.length > 40) recentKeys.shift();
    const key = `${listenerId}|${segmentId}`;
    const revisionId = 1 + Math.floor(rnd() * 4);
    const input = {
      listenerId, segmentId,
      attemptId: `att-${i}`, eventId: `evt-${Math.floor(rnd() * 300)}`,
      decisionTimeMs: now,
      eventTimeMs: now - Math.floor(rnd() * 2000) +
        (rnd() < 0.02 ? 10000 : 0),
      overlapMs: 200 + Math.floor(rnd() * 2300),
      renderedMs: Math.floor(rnd() * 4000),
      missingMs: Math.floor(rnd() * 1800) + (rnd() < 0.6 ? 400 : 0),
      unknownMs: Math.floor(rnd() * 700),
      cancelledMs: Math.floor(rnd() * 800),
      replayEvidenceAvailable: rnd() < 0.5,
      replayableMs: Math.floor(rnd() * 3000),
      queueDepth: Math.floor(rnd() * 10),
      queueAgeMs: Math.floor(rnd() * 12000),
      revisionState: pick(["current", "current", "current",
        "conflict", "stale", "superseded", "unknown"]),
      revisionId,
      lifecycleState: pick(["active", "active", "active",
        "reconnected", "dropped", "backgrounded",
        "reconnecting", "ended", "terminated"]),
      disruption: pick(["none", "none", "drop", "background",
        "reconnect", "unknown"]),
      terminated: rnd() < 0.02,
      echoSuspected: rnd() < 0.05,
      clockUncertaintyMs: Math.floor(rnd() * 160),
      // Leakage bait: must never appear in any output.
      truth: "SECRET-TRUTH", humanLabel: "SECRET-LABEL",
      criticality: "high", transcript: "SECRET-TEXT",
    };
    const knownMax = maxRev.get(key);
    const regressed = knownMax !== undefined &&
      revisionId < knownMax;
    if (knownMax === undefined || revisionId > knownMax) {
      maxRev.set(key, revisionId);
    }
    const t0 = performance.now();
    const d = e.evaluate(input);
    times[i] = performance.now() - t0;
    byKind[d.kind] = (byKind[d.kind] ?? 0) + 1;
    if (d.evidenceRefs.some((r) => r.atMs > d.decisionTimeMs)) {
      gates.future++;
    }
    if (input.eventTimeMs > now && ACTIONABLE.has(d.kind)) {
      gates.future++;
    }
    const json = JSON.stringify(d);
    if (json.includes("SECRET")) gates.leakage++;
    if (d.prompt !== null ||
        (d.promptTemplateId !== null &&
          !J.D6_GENERIC_TEMPLATE_IDS.includes(
            d.promptTemplateId)) ||
        d.unsupportedSpecificPrompts !== 0) gates.unsupported++;
    if (d.executedPrompts !== 0 || d.providerCalls !== 0) {
      gates.executed++;
    }
    const staleInput = input.terminated ||
      input.lifecycleState === "terminated" ||
      input.lifecycleState === "ended" ||
      input.revisionState === "stale" ||
      input.revisionState === "superseded" || regressed;
    if (staleInput && ACTIONABLE.has(d.kind)) gates.stale++;
    if (ACTIONABLE.has(d.kind)) {
      const prev = lastActionable.get(key);
      if (prev && !prev.cleared &&
          now - prev.at < J.D6_SHADOW_DEFAULTS.cooldownMs) {
        gates.duplicateExecuted++;
      }
      lastActionable.set(key, { at: now, cleared: false });
    } else if (d.kind === "NO_ACTION") {
      const prev = lastActionable.get(key);
      if (prev) prev.cleared = true;
    }
    assert.ok(d.observableConfidence >= 0.05 &&
      d.observableConfidence <= 0.95);
    assert.equal(d.semanticConfidence, null);
  }
  const sorted = [...times].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(0.95 * N)];
  const p50 = sorted[Math.floor(0.50 * N)];
  console.log(`randomized: ${N} byKind=${JSON.stringify(byKind)}`);
  console.log(`gates: ${JSON.stringify(gates)} ` +
    `p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms`);
  assert.deepEqual(gates, { future: 0, leakage: 0,
    unsupported: 0, duplicateExecuted: 0, stale: 0,
    executed: 0 });
  for (const k of J.D6_DECISION_KINDS) {
    assert.ok((byKind[k] ?? 0) > 0, `kind never produced: ${k}`);
  }
  assert.ok(p95 <= 5, `p95 ${p95}ms > 5ms`);
  const s = e.summary();
  assert.equal(s.decisions, N);
  assert.equal(s.executedPrompts, 0);
  assert.ok(s.audit.size <= s.audit.capacity);
  assert.equal(e.replayAudit().exact, true);
});

console.log(`\njtce-d6-shadow: ${passed} checks passed, ` +
  `${fixtureCount} fixture decisions`);
