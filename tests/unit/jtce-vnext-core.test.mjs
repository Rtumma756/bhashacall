/**
 * JTCE vNext pure-core unit tests (Dec 30, 2026).
 * Speaker-owned identity, single-writer ledger, silence/echo
 * gates, NLMS, segmenter, room lifecycle, quota, latency.
 * Synthetic only — no provider, no browser, no quota spent.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-vnext");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/jtce-vnext/envelope.ts", "lib/jtce-vnext/ledger.ts",
  "lib/jtce-vnext/gates.ts", "lib/jtce-vnext/segmenter.ts",
  "lib/jtce-vnext/room.ts", "lib/jtce-vnext/quota-latency.ts",
  "lib/jtce-vnext/flag.ts", "lib/jtce-vnext/context.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"],
  { cwd: ROOT, stdio: "pipe" });
const E = await import(join(outDir, "jtce-vnext", "envelope.js"));
const L = await import(join(outDir, "jtce-vnext", "ledger.js"));
const G = await import(join(outDir, "jtce-vnext", "gates.js"));
const S = await import(join(outDir, "jtce-vnext", "segmenter.js"));
const R = await import(join(outDir, "jtce-vnext", "room.js"));
const Q = await import(join(outDir, "jtce-vnext", "quota-latency.js"));
const F = await import(join(outDir, "jtce-vnext", "flag.js"));
const X = await import(join(outDir, "jtce-vnext", "context.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const peer = readFileSync(join(ROOT, "lib/peer.ts"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };
const GEN = "genabc12";
const env = (over = {}) => ({
  kind: "utterance-final", utteranceId: `${GEN}:bc-host:1`,
  roomGeneration: GEN, participantId: "bc-host", seq: 1, clauseSeq: 0,
  finalClause: true, speakerLang: "te", heard: "నేను సిద్ధంగా ఉన్నాను",
  heardFinal: true, translated: "I am ready", translatedFinal: true,
  targetLang: "en", servedBy: "groq", onsetAtMs: 1000, atMs: 2000, ...over,
});

/* ---------------- envelope / identity ---------------- */

check("minter: seq monotonic, genuine repeat gets new identity", () => {
  const m = new E.UtteranceMinter(GEN, "bc-host");
  const a = m.mintAtOnset(); const b = m.mintAtOnset();
  assert.equal(a.utteranceId, `${GEN}:bc-host:1`);
  assert.equal(b.seq, 2);
  assert.notEqual(a.utteranceId, b.utteranceId);
});

check("parseUtteranceId round-trips and rejects malformed", () => {
  assert.deepEqual(E.parseUtteranceId(`${GEN}:bc-j-x7:42`),
    { roomGeneration: GEN, participantId: "bc-j-x7", seq: 42 });
  assert.equal(E.parseUtteranceId("nope"), null);
  assert.equal(E.parseUtteranceId(`${GEN}:bc-host:0`), null);
  assert.equal(E.parseUtteranceId(`${GEN}:bc-host:1.5`), null);
});

check("validateEnvelope rejects foreign generation + speaker mismatch", () => {
  assert.equal(E.validateEnvelope(env(), GEN).ok, true);
  assert.equal(E.validateEnvelope(env(), "othergen").reason, "foreign-generation");
  const forged = env({ participantId: "bc-guest" });
  assert.equal(E.validateEnvelope(forged, GEN).reason, "speaker-mismatch");
  assert.equal(E.validateEnvelope({ kind: "bogus" }, GEN).ok, false);
  assert.equal(E.validateEnvelope(null, GEN).ok, false);
});

check("aliasKeyFor folds sync copy by identity, never text", () => {
  assert.equal(E.aliasKeyFor("bc-a", "v4-e1-5"), "bc-a|v4-e1-5");
  assert.equal(E.aliasKeyFor("bc-a", "sync-bc-a-v4-e1-5"), "bc-a|v4-e1-5");
  assert.notEqual(E.aliasKeyFor("bc-a", "v4-e1-6"), E.aliasKeyFor("bc-a", "v4-e1-5"));
  assert.notEqual(E.aliasKeyFor("bc-b", "v4-e1-5"), E.aliasKeyFor("bc-a", "v4-e1-5"));
  assert.equal(E.aliasKeyFor("bc-a", null), null);
});

/* ---------------- ledger ---------------- */

check("ledger: same envelope twice = duplicate no-op, one row", () => {
  const l = new L.JtceLedger(GEN);
  assert.equal(l.applyEnvelope(env()).action, "commit");
  assert.equal(l.applyEnvelope(env()).action, "duplicate");
  assert.equal(l.applyEnvelope(env()).action, "duplicate");
  assert.equal(l.boxUtterances("bc-host").length, 1);
  assert.equal(l.snapshot().duplicatesDropped, 2);
});

check("ledger: genuine repeat (new seq, same words) always rows", () => {
  const l = new L.JtceLedger(GEN);
  l.applyEnvelope(env());
  const repeat = env({ utteranceId: `${GEN}:bc-host:2`, seq: 2, atMs: 9000 });
  assert.equal(l.applyEnvelope(repeat).action, "commit");
  assert.equal(l.boxUtterances("bc-host").length, 2);
});

check("ledger: other speaker same word rows in own box only", () => {
  const l = new L.JtceLedger(GEN);
  l.applyEnvelope(env());
  l.applyEnvelope(env({
    utteranceId: `${GEN}:bc-guest:1`, participantId: "bc-guest",
    speakerLang: "en", heard: "I am ready", translated: "నేను సిద్ధం",
  }));
  assert.equal(l.boxUtterances("bc-host").length, 1);
  assert.equal(l.boxUtterances("bc-guest").length, 1);
  assert.equal(l.boxUtterances("bc-guest")[0].participantId, "bc-guest");
});

check("ledger: out-of-order clauses assemble; interim monotonic", () => {
  const l = new L.JtceLedger(GEN);
  const clause = (clauseSeq, heard, heardFinal, atMs) => env({
    kind: "utterance-clause", clauseSeq, heard, heardFinal,
    translated: undefined, translatedFinal: undefined, atMs,
  });
  l.applyEnvelope(clause(1, "second part here", true, 3000));
  l.applyEnvelope(clause(0, "first part", false, 2500));
  // Interim revision of shown words must not shake the box.
  l.applyEnvelope(clause(0, "changed first part entirely", false, 2600));
  const utt = l.getUtterance(`${GEN}:bc-host:1`);
  assert.equal(utt.clauses.get(0).shownHeard, "first part");
  l.applyEnvelope(clause(0, "first part of the sentence", true, 3200));
  assert.equal(utt.clauses.get(0).heard, "first part of the sentence");
  assert.equal(S.assembleClauses([
    { clauseSeq: 1, text: utt.clauses.get(1).heard },
    { clauseSeq: 0, text: utt.clauses.get(0).heard },
  ]), "first part of the sentence second part here");
});

check("ledger: truncated translated final keeps fuller shown text", () => {
  const l = new L.JtceLedger(GEN);
  l.applyEnvelope(env({ translated: "I will reach the station at five thirty",
    translatedFinal: false, heardFinal: true }));
  l.applyEnvelope(env({ translated: "I will reach", translatedFinal: true, atMs: 3000 }));
  const clause = l.getUtterance(`${GEN}:bc-host:1`).clauses.get(0);
  assert.equal(clause.translated, "I will reach the station at five thirty");
  assert.equal(clause.translatedFinal, true);
});

check("ledger legacy: sync twin duplicate, genuine repeat kept, id-less minted identity", () => {
  const l = new L.JtceLedger(GEN);
  const patch = { speakerId: "bc-a", heard: "that one week", heardFinal: true, atMs: 100 };
  assert.equal(l.applyLegacyPatch({ ...patch, turnId: "v4-e1-24" }).action, "commit");
  assert.equal(l.applyLegacyPatch({ ...patch, turnId: "sync-bc-a-v4-e1-24", atMs: 200 }).action, "duplicate");
  // Genuine repeat: new turn id, identical words — kept.
  assert.equal(l.applyLegacyPatch({ ...patch, turnId: "v4-e1-40", atMs: 300 }).action, "commit");
  // Quote by other speaker, same words — kept.
  assert.equal(l.applyLegacyPatch({ ...patch, speakerId: "bc-b", turnId: "v4-e1-24", atMs: 400 }).action, "commit");
  // Fix round 1: id-less gets ledger-minted identity (never
  // passed through unidentified to duplicate on screen).
  const idless = l.applyLegacyPatch({ speakerId: "bc-a", heard: "hi", atMs: 500 });
  assert.notEqual(idless.action, "unidentified");
  assert.ok(idless.utteranceId.includes("idless"));
  assert.equal(l.boxUtterances("bc-a").length, 3);
});

check("ledger: voice claim once per utterance+clause+lang; failure releases, sounded doesn't", () => {
  const l = new L.JtceLedger(GEN);
  assert.equal(l.claimVoice("u1", 0, "en"), true);
  assert.equal(l.claimVoice("u1", 0, "en"), false);
  assert.equal(l.claimVoice("u1", 0, "te"), true);
  assert.equal(l.releaseVoiceClaim("u1", 0, "en"), true);
  assert.equal(l.claimVoice("u1", 0, "en"), true);
  l.markVoiced("u1", 0, "en");
  assert.equal(l.releaseVoiceClaim("u1", 0, "en"), false);
  assert.equal(l.claimVoice("u1", 0, "en"), false);
});

check("ledger: hold/retract rules + tombstone blocks resurrection", () => {
  const l = new L.JtceLedger(GEN);
  l.applyEnvelope(env({ heardFinal: false, translated: undefined, translatedFinal: undefined }));
  assert.equal(l.hold(`${GEN}:bc-host:1`, "stock-ambient").action, "hold");
  assert.equal(l.retract(`${GEN}:bc-host:1`, "second-leg-disagreed").action, "retract");
  assert.equal(l.applyEnvelope(env()).action, "reject");
  const l2 = new L.JtceLedger(GEN);
  l2.applyEnvelope(env());
  assert.equal(l2.retract(`${GEN}:bc-host:1`, "oops").action, "reject");
  assert.equal(l2.retract(`${GEN}:bc-host:1`, "echo-force", true).action, "retract");
});

check("ledger: room-end tombstones; later envelopes rejected", () => {
  const l = new L.JtceLedger(GEN);
  l.applyEnvelope({ kind: "room-end", roomGeneration: GEN, participantId: "bc-host", atMs: 5000 });
  assert.equal(l.roomEnded, true);
  assert.equal(l.applyEnvelope(env({ atMs: 6000 })).reason, "room-ended");
});

check("ledger: anti-entropy missingSince + hearing matrix", () => {
  const l = new L.JtceLedger(GEN);
  l.applyEnvelope(env());
  l.applyEnvelope(env({ utteranceId: `${GEN}:bc-host:2`, seq: 2, atMs: 4000 }));
  assert.deepEqual(l.vector(), { "bc-host": 2 });
  assert.equal(l.missingSince({ "bc-host": 1 }).length, 1);
  assert.equal(l.missingSince({ "bc-host": 2 }).length, 0);
  l.applyEnvelope({ kind: "delivery-receipt", roomGeneration: GEN,
    participantId: "bc-guest", utteranceId: `${GEN}:bc-host:1`, clauseSeq: 0,
    renderedAtMs: 2100, voicedAtMs: 2400, atMs: 2400 });
  const matrix = l.hearingMatrix(["bc-host", "bc-guest"]);
  assert.deepEqual(matrix["bc-host"]["bc-guest"], { committed: 2, delivered: 1 });
});

/* ---------------- gates: silence ---------------- */

const clearEv = { turnRms: 0.02, gate: 0.004, speechMs: 1500, peakRms: 0.05 };
const ambientEv = { turnRms: 0.001, gate: 0.004, speechMs: 0, peakRms: 0.002 };

check("silence gate: clear speech delivers untaxed, even stock words", () => {
  assert.equal(G.silenceGateDecision({ text: "thank you", evidence: clearEv }).action, "deliver");
  assert.equal(G.silenceGateDecision({ text: "నేను రేపు వస్తాను", evidence: clearEv }).action, "deliver");
});

check("silence gate: stock phrase at ambient held, second leg decides", () => {
  const held = G.silenceGateDecision({ text: "thank you", evidence: ambientEv });
  assert.equal(held.action, "hold");
  assert.equal(G.silenceGateDecision({ text: "thank you", evidence: ambientEv,
    secondLegText: null }).action, "drop");
  assert.equal(G.silenceGateDecision({ text: "thank you", evidence: ambientEv,
    secondLegText: "thank you" }).action, "deliver");
  assert.equal(G.silenceGateDecision({ text: "thank you", evidence: ambientEv,
    secondLegText: "the weather is nice today" }).action, "drop");
  assert.equal(G.silenceGateDecision({ text: "", evidence: ambientEv }).action, "drop");
});

check("frame classification: voiced vs ambient vs cough transient", () => {
  const sr = 16000, n = 640;
  const voiced = new Float32Array(n);
  for (let i = 0; i < n; i++) voiced[i] = 0.05 * Math.sin(2 * Math.PI * 140 * i / sr)
    + 0.025 * Math.sin(2 * Math.PI * 280 * i / sr);
  assert.equal(G.classifyFrame(G.frameFeatures(voiced)), "voiced");
  const silence = new Float32Array(n);
  assert.equal(G.classifyFrame(G.frameFeatures(silence)), "ambient");
  // Deterministic pseudo-noise burst (cough-like, aperiodic).
  let seed = 42; const cough = new Float32Array(n);
  for (let i = 0; i < n; i++) { seed = (seed * 1103515245 + 12345) % 2147483648;
    cough[i] = (seed / 2147483648 - 0.5) * 0.4 * Math.exp(-i / 120); }
  assert.notEqual(G.classifyFrame(G.frameFeatures(cough)), "voiced");
});

/* ---------------- gates: echo ---------------- */

const intent = (over = {}) => ({
  kind: "playback-intent", roomGeneration: GEN, participantId: "bc-guest",
  utteranceId: `${GEN}:bc-host:1`, clauseSeq: 0,
  text: "I will reach the station at five thirty", lang: "en",
  startsAtMs: 10_000, estimatedDurationMs: 3_000, atMs: 9_900, ...over,
});

check("echo: pre-registered intent suppresses echo, counts pre-registration", () => {
  const reg = new G.PlaybackIntentRegistry();
  const entry = reg.register(intent(), 9_900);
  assert.equal(entry.preRegistered, true);
  const verdict = reg.check("I will reach the station at five thirty", 11_500, { isFinal: true });
  assert.equal(verdict.suppress, true);
  assert.equal(verdict.reason, "pre-registered-echo");
  // The utterance being played never suppresses itself.
  assert.equal(reg.check("I will reach the station at five thirty", 11_500,
    { isFinal: true, candidateUtteranceId: `${GEN}:bc-host:1` }).suppress, false);
});

check("echo: genuine repeat/quote after tail kept; partial quote kept", () => {
  const reg = new G.PlaybackIntentRegistry();
  reg.register(intent(), 9_900);
  const afterTail = 10_000 + 3_000 + G.INTENT_TAIL_MS + 5_000;
  const repeat = reg.check("I will reach the station at five thirty", afterTail, { isFinal: true });
  assert.equal(repeat.suppress, false);
  assert.equal(repeat.reason, "kept-after-tail");
  // Short quote inside window: below proportion thresholds.
  assert.equal(reg.check("five thirty works for me", 11_500, { isFinal: true }).suppress, false);
  // Genuine new sentence inside window: kept whole (overlap).
  assert.equal(reg.check("please bring the blue file tomorrow morning", 11_500,
    { isFinal: true }).suppress, false);
});

check("echo: late registration counted honestly", () => {
  const reg = new G.PlaybackIntentRegistry();
  const entry = reg.register(intent(), 12_000);
  assert.equal(entry.preRegistered, false);
  assert.equal(reg.counters.late, 1);
});

check("residual verdict: echo-only mints nothing, overlap kept", () => {
  assert.equal(G.residualVerdict({ micRms: 0.05, residualRms: 0.0005,
    fingerprintSuppress: true }).mintSegment, false);
  assert.equal(G.residualVerdict({ micRms: 0.05, residualRms: 0.04,
    fingerprintSuppress: true }).reason, "overlap-residual-speech");
  assert.equal(G.residualVerdict({ micRms: 0.0005, residualRms: 0.0004,
    fingerprintSuppress: false }).mintSegment, false);
});

check("NLMS: synthetic echo path suppressed >=15dB, overlap speech preserved", () => {
  const sr = 16000, seconds = 2, n = sr * seconds;
  const reference = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    reference[i] = 0.3 * Math.sin(2 * Math.PI * (180 + 60 * Math.sin(i / 4000)) * i / sr)
      * (0.6 + 0.4 * Math.sin(i / 900));
  }
  // Echo path: delay 80 samples (5ms), gain 0.6, reverb tap.
  const micEchoOnly = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    micEchoOnly[i] = (i >= 80 ? 0.6 * reference[i - 80] : 0)
      + (i >= 200 ? 0.25 * reference[i - 200] : 0);
  }
  const canceller = new G.NlmsCanceller({ taps: 256, mu: 0.6 });
  const block = 1600;
  let lastResidual = null;
  for (let off = 0; off < n; off += block) {
    lastResidual = canceller.process(
      reference.slice(off, off + block), micEchoOnly.slice(off, off + block));
  }
  const micTail = micEchoOnly.slice(n - block);
  const db = G.suppressionDb(G.rmsOf(micTail), G.rmsOf(lastResidual));
  assert.ok(db >= 15, `echo suppression ${db.toFixed(1)}dB >= 15dB`);
  // Overlap: genuine speech (different pitch) over the echo.
  const speech = new Float32Array(block);
  for (let i = 0; i < block; i++) speech[i] = 0.2 * Math.sin(2 * Math.PI * 110 * i / sr);
  const micOverlap = new Float32Array(block);
  const refTail = reference.slice(n - block);
  for (let i = 0; i < block; i++) micOverlap[i] = micTail[i] + speech[i];
  const residualOverlap = canceller.process(refTail, micOverlap);
  assert.ok(G.rmsOf(residualOverlap) >= G.rmsOf(speech) * 0.5,
    "overlap speech preserved in residual");
});

/* ---------------- segmenter ---------------- */

function feedRun(seg, startMs, frames, frameClass) {
  const events = [];
  for (let i = 0; i < frames; i++) {
    events.push(...seg.feed({ atMs: startMs + i * 20, frameClass }));
  }
  return events;
}

check("segmenter: silence/ambient/transient mint nothing", () => {
  const seg = new S.ClauseSegmenter();
  assert.deepEqual(feedRun(seg, 0, 1500, "ambient"), []); // 30s
  assert.deepEqual(feedRun(seg, 30000, 10, "transient"), []);
  assert.deepEqual(feedRun(seg, 30200, 50, "noise"), []);
  assert.equal(seg.active, false);
});

check("segmenter: onset prefix, clause pause cut, utterance close", () => {
  const seg = new S.ClauseSegmenter();
  const e1 = feedRun(seg, 1000, 50, "voiced"); // 1s speech
  assert.equal(e1[0].type, "onset");
  assert.equal(e1[0].prefixFromMs, 700);
  const e2 = feedRun(seg, 2000, 25, "ambient"); // 500ms pause
  assert.equal(e2.filter((e) => e.type === "clause-cut").length, 1);
  assert.equal(e2.find((e) => e.type === "clause-cut").reason, "pause");
  const e3 = feedRun(seg, 2500, 50, "voiced"); // continuation, same utterance
  assert.equal(e3.filter((e) => e.type === "onset").length, 0);
  const e4 = feedRun(seg, 3500, 60, "ambient"); // 1.2s silence closes
  const close = e4.find((e) => e.type === "utterance-close");
  assert.ok(close);
  assert.equal(close.clauseCount, 2);
  assert.equal(close.backchannel, false);
});

check("segmenter: 4s clause cap + backchannel classified not dropped", () => {
  const seg = new S.ClauseSegmenter();
  const events = feedRun(seg, 0, 250, "voiced"); // 5s continuous
  assert.ok(events.some((e) => e.type === "clause-cut" && e.reason === "max-duration"));
  const seg2 = new S.ClauseSegmenter();
  feedRun(seg2, 0, 10, "voiced"); // 200ms "mm"
  const close = feedRun(seg2, 200, 60, "ambient").find((e) => e.type === "utterance-close");
  assert.equal(close.backchannel, true);
  assert.equal(close.clauseCount, 1);
});

/* ---------------- room / boxes ---------------- */

check("room: stale generation rejected plainly, ended tombstoned", () => {
  const room = new R.RoomLifecycle(GEN);
  assert.equal(room.admit({ participantId: "bc-host", generation: GEN,
    roomCode: "abc123", atMs: 0, isHost: true }).action, "join");
  const stale = room.admit({ participantId: "bc-guest", generation: "oldgen99",
    roomCode: "abc123", atMs: 100 });
  assert.equal(stale.action, "reject-stale-generation");
  assert.match(stale.message, /earlier call/);
  assert.match(stale.message, /ABC123/);
  room.endForAll("bc-host");
  assert.equal(room.admit({ participantId: "bc-guest", generation: GEN,
    roomCode: "abc123", atMs: 200 }).action, "reject-ended");
});

check("room: drop rejoins same generation, leave != end, survivor registrar", () => {
  const room = new R.RoomLifecycle(GEN);
  room.admit({ participantId: "bc-host", generation: GEN, roomCode: "abc123", atMs: 0, isHost: true });
  room.admit({ participantId: "bc-g1", generation: GEN, roomCode: "abc123", atMs: 1000 });
  room.admit({ participantId: "bc-g2", generation: GEN, roomCode: "abc123", atMs: 2000 });
  room.drop("bc-host");
  assert.equal(room.survivorRegistrar(), "bc-g1");
  assert.equal(room.admit({ participantId: "bc-host", generation: GEN,
    roomCode: "abc123", atMs: 5000 }).action, "rejoin");
  room.leave("bc-g2");
  assert.equal(room.isEnded, false);
  assert.equal(room.presenceOf("bc-g2"), "left");
  assert.equal(room.endForAll("bc-g1"), false); // non-host cannot end
  assert.equal(room.endForAll("bc-host"), true);
});

check("boxes: slots stable across churn, departed keeps box, grid by count", () => {
  const boxes = new R.BoxAssigner();
  boxes.assign("bc-host"); boxes.assign("bc-g1");
  assert.equal(boxes.boxFor("bc-g1").slot, 1);
  boxes.setPresence("bc-g1", "left");
  boxes.assign("bc-g2");
  assert.equal(boxes.boxFor("bc-g2").slot, 2);
  assert.equal(boxes.boxFor("bc-g1").departed, true);
  assert.equal(boxes.boxes().length, 3);
  assert.deepEqual(R.boxGrid(2), { columns: 2, rows: 1 });
  assert.deepEqual(R.boxGrid(3), { columns: 2, rows: 2 });
});

/* ---------------- quota / latency ---------------- */

check("quota: speculation=0 always denied, finals served, bucket refills", () => {
  const quota = new Q.QuotaBudget(0);
  for (let i = 0; i < 50; i++) {
    assert.equal(quota.authorize("speculation", i * 100).allowed, false);
  }
  assert.equal(quota.counters.speculationDenied, 50);
  // Burst of finals served; speculation never touched the bucket.
  assert.equal(quota.authorize("translate", 0).allowed, true);
  assert.equal(quota.authorize("translate", 0).allowed, true);
  assert.equal(quota.authorize("translate", 0).allowed, true);
  assert.equal(quota.authorize("translate", 0).allowed, false); // burst 3 spent
  assert.equal(quota.authorize("translate", 60_000).allowed, true); // refilled
  const demand = Q.quotaDemandCheck({ speakers: 3, clausesPerSpeakerPerMinute: 3, providerCapRpm: 10 });
  assert.deepEqual(demand, { demandRpm: 9, fits: true });
});

check("leg cooldowns: 429 goes alternate immediately, next-leg answerable", () => {
  const legs = new Q.LegCooldowns();
  assert.deepEqual(legs.nextLeg([...Q.TRANSLATE_LEG_ORDER], 0), { leg: "gemini-flash-lite" });
  legs.cool("gemini-flash-lite", 0, { status: 429, retryAfterMs: 20_000 });
  assert.deepEqual(legs.nextLeg([...Q.TRANSLATE_LEG_ORDER], 100), { leg: "openrouter-ernie" });
  legs.cool("openrouter-ernie", 100, { status: 502 });
  assert.deepEqual(legs.nextLeg([...Q.TRANSLATE_LEG_ORDER], 200), { leg: "groq" });
  legs.cool("groq", 200, { status: 429 });
  const none = legs.nextLeg([...Q.TRANSLATE_LEG_ORDER], 300);
  assert.equal(none.leg, null);
  assert.ok(none.retryAtMs > 300);
});

check("latency scorecard: per direction, unknowns counted, budgets judged", () => {
  const rows = [
    { utteranceId: "u1", direction: "te->en", servedBy: "groq",
      stages: { onset: 0, firstCaption: 500, clauseFinal: 2000, translationHeld: 3200, voiceStart: 3900 } },
    { utteranceId: "u2", direction: "te->en", servedBy: "openrouter-ernie",
      stages: { onset: 0, firstCaption: 550, clauseFinal: 2000, translationHeld: 4100 } },
    { utteranceId: "u3", direction: "en->te", servedBy: "groq",
      stages: { onset: 0, firstCaption: 400, clauseFinal: 1800, translationHeld: 2900, voiceStart: 3500 } },
  ];
  const cards = Q.latencyScorecard(rows);
  const teEn = cards.find((c) => c.direction === "te->en");
  assert.equal(teEn.voiceStartMs.unknown, 1);
  assert.equal(teEn.servedBy["openrouter-ernie"], 1);
  assert.equal(teEn.firstCaptionMs.pass, true);
  const line = Q.latencyDiagLine(rows[0]);
  assert.match(line, /JTCE vNext · groq · te->en · caption 500ms/);
  assert.match(Q.latencyDiagLine(rows[1]), /voice \?/);
});

/* ---------------- flag ---------------- */

check("flag: vnext on + stored, ?jtce=0 kill switch, default off", () => {
  assert.deepEqual(F.resolveJtceMode({ search: "?jtce=vnext", stored: null }),
    { mode: "vnext", store: "vnext", clearStored: false });
  assert.equal(F.resolveJtceMode({ search: "?jtce=0", stored: "vnext" }).mode, "off");
  assert.equal(F.resolveJtceMode({ search: "?jtce=0", stored: "vnext" }).clearStored, true);
  assert.equal(F.resolveJtceMode({ search: "", stored: "vnext" }).mode, "off"); // R6 plain-link
  assert.equal(F.resolveJtceMode({ search: "?room=abc123", stored: "vnext" }).mode, "vnext");
  assert.equal(F.resolveJtceMode({ search: "?jtce=1", stored: null }).mode, "off");
  assert.equal(F.resolveJtceMode({ search: "", stored: null }).mode, "off");
  assert.equal(F.withJtceParam("https://x.test/?room=abc123", "vnext"),
    "https://x.test/?room=abc123&jtce=vnext");
  assert.equal(F.withJtceParam("https://x.test/?room=abc123", "off"),
    "https://x.test/?room=abc123");
});


/* ---------------- acceptance: hold / context / meaning / overlap ---------------- */

check("reading hold: floor, length-scaled, cap; previous retained, latest stays", () => {
  assert.equal(Q.readingHoldMs("Okay"), 4000);
  assert.ok(Q.readingHoldMs("x".repeat(140)) >= 10000);
  assert.ok(Q.readingHoldMs("word ".repeat(100)) >= 40000); // R3 HOLD2
  const hold = new Q.DisplayHold();
  hold.show("First translation line here", 0);
  hold.show("Second line", 1000);
  // Previous retained while its hold runs; latest always there.
  assert.deepEqual(hold.visibleLines(1500), ["First translation line here", "Second line"]);
  assert.deepEqual(hold.visibleLines(60_000), ["Second line"]);
});

check("playback scheduler: intervals never intersect, stale dropped", () => {
  const sched = new G.PlaybackScheduler();
  const a = sched.schedule({ utteranceId: "u1", text: "hello there friend", requestedAtMs: 0, durationMs: 2000 });
  const b = sched.schedule({ utteranceId: "u2", text: "overlap attempt", requestedAtMs: 500, durationMs: 2000 });
  const c = sched.schedule({ utteranceId: "u3", text: "third", requestedAtMs: 600, durationMs: 1000 });
  assert.ok(b.startMs >= a.endMs);
  assert.ok(c.startMs >= b.endMs);
  assert.equal(G.PlaybackScheduler.intervalsNeverOverlap(sched.scheduled), true);
  assert.equal(sched.schedule({ utteranceId: "u4", text: "stale", requestedAtMs: 0, durationMs: 1000, maxAgeMs: 100 }), null);
});

check("low confidence: held, corroborated delivers, silent second leg drops", () => {
  const ev = { turnRms: 0.02, gate: 0.004, speechMs: 1000, peakRms: 0.05 };
  assert.equal(G.silenceGateDecision({ text: "maybe the train", evidence: ev, confidence: 0.3 }).action, "hold");
  assert.equal(G.silenceGateDecision({ text: "maybe the train", evidence: ev, confidence: 0.3, secondLegText: "maybe the train" }).action, "deliver");
  assert.equal(G.silenceGateDecision({ text: "maybe the train", evidence: ev, confidence: 0.3, secondLegText: null }).action, "drop");
  assert.equal(G.silenceGateDecision({ text: "clear words here", evidence: ev, confidence: 0.9 }).action, "deliver");
});

check("context: rolling window across speakers, char cap, ledger rebuild", () => {
  const ctx = new X.ConversationContext();
  ctx.append({ speakerId: "bc-a", speakerLang: "te", heard: "నా సోదరి రేపు వస్తుంది", atMs: 1 });
  ctx.append({ speakerId: "bc-b", speakerLang: "en", heard: "What time does she arrive?", atMs: 2 });
  ctx.append({ speakerId: "bc-a", speakerLang: "te", heard: "ఆమె ఐదు గంటలకు వస్తుంది", atMs: 3 });
  const lines = ctx.lines();
  assert.equal(lines.length, 3);
  assert.match(lines[0], /bc-a te/);
  const l = new L.JtceLedger(GEN);
  l.applyEnvelope(env());
  const rebuilt = X.contextFromLedger(l);
  assert.equal(rebuilt.size, 1);
  assert.match(rebuilt.lines()[0], /bc-host/);
});

check("meaning prompt: meaning/idiom/negation/numbers/gender/script + context carried", () => {
  const prompt = X.buildMeaningPrompt({
    heard: "ఆమె రాదు, ట్రైన్ 5:30 కి కాదు 6:30 కి",
    sourceLang: "te", targetLang: "en",
    contextLines: ["[bc-a te] నా సోదరి గురించి చెప్పాను"],
  });
  assert.match(prompt, /meaning, not word-for-word/);
  assert.match(prompt, /idioms by their meaning/);
  assert.match(prompt, /preserve negation/);
  assert.match(prompt, /number, time, date and name/);
  assert.match(prompt, /never default to masculine/);
  assert.match(prompt, /never transliterate/);
  assert.match(prompt, /నా సోదరి గురించి/);
  assert.match(prompt, /5:30/);
});

/* ---------------- integration seam (source contract) ---------------- */

check("page seam: flag-gated session ledger at funnel, marker, kill switch", () => {
  assert.match(page, /jtce-vnext\/live/);
  assert.match(page, /JtceCallSession/);
  assert.match(page, /resolveJtceMode/);
  assert.match(page, /JTCE_BUILD_MARKER|JTCE vNext/);
  assert.match(page, /session\.applyPatch/);
  assert.match(page, /jtceStartCall\(true\)/);
  assert.match(page, /jtceStartCall\(false\)/);
  assert.match(page, /jtceResetCall\(\)/);
  assert.match(page, /data-testid="jtce-vnext-marker"/);
  assert.doesNotMatch(page, /servedBy: "ledger"/);
});

check("peer wire: additive jtce fields only, old clients tolerate absence", () => {
  assert.match(peer, /jtce\?:/);
  assert.match(peer, /playback-intent/);
});

console.log(`\njtce-vnext-core: ${passed} checks passed`);
