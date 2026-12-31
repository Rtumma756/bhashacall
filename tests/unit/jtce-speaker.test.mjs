/** JTCE round 2 speaker-owned tests — port of
 * prototypes/speaker-owned (35 tests) against the repo TS
 * module lib/jtce-vnext/speaker.ts. Synthetic only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-speaker");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce-vnext/speaker.ts", "lib/jtce-vnext/envelope.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"],
  { cwd: ROOT, stdio: "pipe" });

const S = await import(join(outDir, "speaker.js"));
const {
  VadSegmenter, SpeakerCapture, ReceiverLedger, EnvelopeTransport,
  createClauseEnvelope, capturePlan, aecConstraintLadder, GestureGate,
  mapRecognitionError, estimateBulkDelay,
} = S;
const classifyFrame = S.classifySpeakerFrame;
const frameFeatures = S.speakerFrameFeatures;
const mintUtteranceId = S.mintSpeakerUtteranceId;
const parseUtteranceId = S.parseSpeakerUtteranceId;
const validateEnvelope = S.validateSpeakerEnvelope;
const textAgreement = S.orderedTextAgreement;
const contextLine = S.speakerContextLine;
const PlaybackIntentRegistry = S.SpeakerIntentRegistry;
const NlmsCanceller = S.SpeakerNlmsCanceller;
const rmsOf = S.speakerRmsOf;
const DisplayHold = S.SpeakerDisplayHold;
const PlaybackScheduler = S.SpeakerPlaybackScheduler;
const readingHoldMs = S.speakerReadingHoldMs;

const speech = (tMs, over = {}) => ({ tMs, rms: 0.02, harmonicity: 0.8, zcr: 0.08, ...over });
const silence = (tMs) => ({ tMs, rms: 0.0004, harmonicity: 0.05, zcr: 0.3 });
function feed(seg, frames) { return frames.flatMap((f) => seg.pushFrame(f)); }
function run(t0, n, fn) { return Array.from({ length: n }, (_, i) => fn(t0 + i * 20)); }

test("identity minted at onset, before ASR, with 300ms prefix", () => {
  const seg = new VadSegmenter({ generation: "genA", participantId: "bc-j-aaa" });
  const events = feed(seg, [...run(1000, 10, (t) => speech(t)), ...run(1200, 60, (t) => silence(t))]);
  const onset = events.find((e) => e.type === "onset");
  assert.equal(onset.id, "genA:bc-j-aaa:1");
  assert.equal(onset.audioStartMs, 700);
  assert.equal(events.filter((e) => e.type === "clause").length, 1);
  assert.equal(events.at(-1).type, "utterance-final");
});

test("30s silence + fan + cough mint nothing (no hallucination surface)", () => {
  const seg = new VadSegmenter({ generation: "g", participantId: "p1" });
  let events = [];
  events.push(...feed(seg, run(0, 1500, (t) => silence(t)))); // 30 s
  events.push(...feed(seg, run(30000, 250, (t) => ({ tMs: t, rms: 0.006, harmonicity: 0.12, zcr: 0.5 })))); // fan
  events.push(...feed(seg, [speech(35000), speech(35020), silence(35040), silence(35060)])); // cough: 2 frames
  events.push(...feed(seg, [{ tMs: 36000, rms: 0.09, harmonicity: 0.05, zcr: 0.7 }, silence(36020)])); // knock
  assert.equal(events.filter((e) => e.type === "onset").length, 0);
  assert.equal(seg.stats.minted, 0);
});

test("quiet breathy speech passes (rms .003 harm .3)", () => {
  assert.equal(classifyFrame({ rms: 0.003, harmonicity: 0.3, zcr: 0.25 }), "speech");
  assert.equal(classifyFrame({ rms: 0.004, harmonicity: 0.1, zcr: 0.55 }), "noise");
  const seg = new VadSegmenter({ generation: "g", participantId: "p1" });
  const events = feed(seg, [...run(0, 15, (t) => speech(t, { rms: 0.003, harmonicity: 0.35 })), ...run(300, 60, (t) => silence(t))]);
  assert.equal(events.filter((e) => e.type === "clause").length, 1);
});

test("clause pipelining: 350ms pause cuts clause, utterance continues", () => {
  const seg = new VadSegmenter({ generation: "g", participantId: "p1" });
  const events = feed(seg, [
    ...run(0, 50, (t) => speech(t)),            // 1s clause 0
    ...run(1000, 20, (t) => silence(t)),        // 400ms pause -> clause cut
    ...run(1400, 50, (t) => speech(t)),         // clause 1 same utterance
    ...run(2400, 60, (t) => silence(t)),
  ]);
  const clauses = events.filter((e) => e.type === "clause");
  assert.equal(clauses.length, 2);
  assert.equal(clauses[0].id, clauses[1].id);
  assert.deepEqual(clauses.map((c) => c.clauseSeq), [0, 1]);
  assert.equal(events.at(-1).clauseCount, 2);
});

test("4s max clause cut; long sentence never waits for sentence-final", () => {
  const seg = new VadSegmenter({ generation: "g", participantId: "p1" });
  const events = feed(seg, [...run(0, 300, (t) => speech(t)), ...run(6000, 60, (t) => silence(t))]);
  const clauses = events.filter((e) => e.type === "clause");
  assert.ok(clauses.length >= 2);
  assert.equal(clauses[0].reason, "max-clause");
});

test("frame gap closes utterance, never merges across suspend", () => {
  const seg = new VadSegmenter({ generation: "g", participantId: "p1" });
  const e1 = feed(seg, run(0, 25, (t) => speech(t)));
  const e2 = feed(seg, [...run(6000, 25, (t) => speech(t)), ...run(6500, 60, (t) => silence(t))]);
  assert.equal(e1.filter((e) => e.type === "onset").length, 1);
  assert.ok(e2.some((e) => e.type === "utterance-final" && e.reason === "frame-gap"));
  assert.equal(e2.filter((e) => e.type === "onset")[0].seq, 2);
});

test("backchannel classified, not dropped; muted mints nothing", () => {
  const seg = new VadSegmenter({ generation: "g", participantId: "p1" });
  const events = feed(seg, [...run(0, 8, (t) => speech(t)), ...run(160, 60, (t) => silence(t))]);
  assert.equal(events.at(-1).backchannel, true);
  seg.setMuted(true, 2000);
  assert.equal(feed(seg, run(2000, 25, (t) => speech(t))).length, 0);
});

test("echo-only residual frames mint nothing; overlap residual does", () => {
  const seg = new VadSegmenter({ generation: "g", participantId: "p1" });
  const echo = run(0, 50, (t) => speech(t, { rms: 0.03, residualRms: 0.0006 }));
  assert.equal(feed(seg, echo).filter((e) => e.type === "onset").length, 0);
  const overlap = run(2000, 25, (t) => speech(t, { rms: 0.03, residualRms: 0.012 }));
  assert.equal(feed(seg, overlap).filter((e) => e.type === "onset").length, 1);
});

test("frameFeatures: voiced sine harmonic, noise not", () => {
  const sr = 16000, n = 640;
  const sine = Float32Array.from({ length: n }, (_, i) => 0.05 * Math.sin(2 * Math.PI * 120 * i / sr));
  let seed = 42; const noise = Float32Array.from({ length: n }, () => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed / 2147483648 - 0.5) * 0.05; });
  assert.ok(frameFeatures(sine).harmonicity > 0.7);
  assert.ok(frameFeatures(noise).harmonicity < 0.35);
});

test("envelope validation rejects foreign gen, speaker mismatch, bad lang, NaN confidence", () => {
  const env = createClauseEnvelope({
    generation: "genA", participantId: "p1", seq: 1, clauseSeq: 0, speakerLang: "te",
    heard: "నమస్కారం", translations: { en: "Hello" },
    onsetAtMs: 0, clauseStartMs: 0, clauseEndMs: 900, committedAtMs: 1200, evidence: { confidence: 0.9 },
  });
  assert.equal(validateEnvelope(env, { generation: "genA", senderId: "p1" }).ok, true);
  assert.equal(validateEnvelope(env, { generation: "genB", senderId: "p1" }).ok, false);
  assert.equal(validateEnvelope(env, { generation: "genA", senderId: "p2" }).ok, false); // nobody publishes another's words
  assert.equal(validateEnvelope({ ...env, translations: { xx: "hi" } }).ok, false);
  assert.equal(validateEnvelope({ ...env, evidence: { confidence: NaN } }).ok, false);
  assert.equal(validateEnvelope({ ...env, finalClause: "yes" }).ok, false);
  assert.deepEqual(parseUtteranceId(mintUtteranceId("g1", "bc-j-x", 7)), { generation: "g1", participantId: "bc-j-x", seq: 7 });
  assert.equal(parseUtteranceId("g:p:01"), null);
});

test("textAgreement is ordered: scrambled negation and subsets do not corroborate", () => {
  assert.ok(textAgreement("do not go to gate fifteen", "go to gate fifteen do not") < 0.75);
  assert.ok(textAgreement("thank you", "thank you for watching this long invented sentence about trains") < 0.3);
  assert.equal(textAgreement("meet at gate fifteen", "meet at gate fifteen"), 1);
});


const clause = (over = {}) => ({
  type: "clause", id: "genA:p-te:1", seq: 1, clauseSeq: 0, onsetMs: 0,
  clauseStartMs: 0, clauseEndMs: 1000, evidence: { voicedMs: 900, meanRms: 0.02 }, ...over,
});
const ownMic = { kind: "own-mic", participantId: "p-te" };
function makeSpeaker(over = {}) {
  const sent = []; const all = [];
  const speaker = new SpeakerCapture({
    generation: "genA", participantId: "p-te", speakerLang: "te", targetLangs: ["en"],
    // R3: provisional interim rides the wire too; `sent` is clauses.
    transport: { broadcast: (e) => { all.push(e); if (e.kind === "clause") sent.push(e); } },
    asr: async () => ({ text: "గేటు పదిహేను దగ్గర కలవండి", lang: "te", confidence: 0.92, servedBy: "whisper" }),
    translate: async ({ to }) => ({ text: to === "en" ? "Meet at gate fifteen" : "?", servedBy: "groq" }),
    now: () => 5000,
    ...over,
  });
  return { speaker, sent, all };
}

test("speaker publishes clause envelope; listener renders + voices once, no listener ASR", async () => {
  const { speaker, sent } = makeSpeaker();
  const result = await speaker.handleClause(clause(), new Float32Array(10), ownMic);
  assert.equal(result.action, "commit");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].translations.en, "Meet at gate fifteen");
  const listener = new ReceiverLedger({ generation: "genA", participantId: "p-en", myLang: "en" });
  const v1 = listener.apply(sent[0], "p-te", 5100);
  assert.equal(v1.action, "commit");
  assert.equal(v1.voice.action, "schedule");
  const v2 = listener.apply(sent[0], "p-te", 5200); // gossip duplicate
  assert.equal(v2.action, "duplicate");
  assert.equal(listener.boxLines("p-te").length, 1);
  assert.equal(listener.boxLines("p-en").length, 0); // box purity
});

test("remote audio refused by construction", async () => {
  const { speaker } = makeSpeaker();
  await assert.rejects(() => speaker.handleClause(clause(), null, { kind: "remote-peer", participantId: "p-en" }), /refusing/);
  await assert.rejects(() => speaker.handleClause(clause(), null, { kind: "own-mic", participantId: "p-en" }), /refusing/);
});

test("genuine repeat rows twice; same envelope once", async () => {
  const { speaker, sent } = makeSpeaker({ asr: async () => ({ text: "సరే", lang: "te", confidence: 0.95 }), translate: async () => ({ text: "Okay" }) });
  await speaker.handleClause(clause(), null, ownMic);
  await speaker.handleClause(clause({ id: "genA:p-te:2", seq: 2 }), null, ownMic);
  const listener = new ReceiverLedger({ generation: "genA", participantId: "p-en", myLang: "en" });
  for (const e of sent) listener.apply(e, "p-te", 6000);
  assert.equal(listener.boxLines("p-te").length, 2);
});

test("stock phrase at ambient held, corroboration releases, disagreement keeps held", async () => {
  const quiet = clause({ evidence: { voicedMs: 400, meanRms: 0.002 } });
  const { speaker, sent } = makeSpeaker({ asr: async () => ({ text: "Thank you.", lang: "en", confidence: 0.6 }) });
  const held = await speaker.handleClause(quiet, null, ownMic);
  assert.equal(held.action, "hold");
  assert.equal(sent.length, 0);
  assert.equal((await speaker.corroborate("genA:p-te:1#0", "something else entirely")).action, "hold");
  const released = await speaker.corroborate("genA:p-te:1#0", "thank you");
  assert.equal(released.action, "commit");
  assert.equal(sent.length, 1);
});

test("second leg disagreement = no publish (hallucination gate)", async () => {
  const quiet = clause({ evidence: { voicedMs: 400, meanRms: 0.002 } });
  const { speaker, sent } = makeSpeaker({
    asr: async () => ({ text: "Thank you for watching", lang: "en", confidence: 0.5 }),
    secondLegAsr: async () => ({ text: "" }),
  });
  assert.equal((await speaker.handleClause(quiet, null, ownMic)).action, "hold");
  assert.equal(sent.length, 0);
});

test("language lock + transliteration + NaN confidence fail closed", async () => {
  // R3 LANG1: core-language code-switch kept; non-core locks.
  const gu = makeSpeaker({ asr: async () => ({ text: "merci beaucoup", lang: "fr", confidence: 0.9 }) });
  assert.match((await gu.speaker.handleClause(clause(), null, ownMic)).reason, /language-lock/);
  const nan = makeSpeaker({ asr: async () => ({ text: "సరే", lang: "te", confidence: NaN }) });
  assert.equal((await nan.speaker.handleClause(clause(), null, ownMic)).reason, "bad-confidence");
  const translit = makeSpeaker({ speakerLang: "en", targetLangs: ["te"], asr: async () => ({ text: "good morning friend", lang: "en", confidence: 0.9 }), translate: async () => ({ text: "namaskaram" }) });
  const r = await translit.speaker.handleClause(clause(), null, { kind: "own-mic", participantId: "p-te" });
  assert.equal(r.envelope.translationState, "delayed");
  assert.deepEqual(r.envelope.translations, {}); // never shown as translation
});

test("multi-target: one ASR, translate once per distinct listener language", async () => {
  let asrCalls = 0; const targets = [];
  const { speaker } = makeSpeaker({
    targetLangs: ["en", "hi", "en"],
    asr: async () => { asrCalls++; return { text: "సరే", lang: "te", confidence: 0.9 }; },
    translate: async ({ to }) => { targets.push(to); return { text: to === "hi" ? "ठीक है" : "Okay" }; },
  });
  const r = await speaker.handleClause(clause(), null, ownMic);
  assert.equal(asrCalls, 1);
  assert.deepEqual(targets.sort(), ["en", "hi"]);
  assert.equal(r.envelope.translations.hi, "ठीक है");
});

test("context carried across speakers, capped and injection-escaped", async () => {
  const seen = [];
  const { speaker } = makeSpeaker({ translate: async ({ context }) => { seen.push(context); return { text: "She will come" }; } });
  speaker.observeRemote({ kind: "clause", speakerLang: "en", heard: "Priya is coming\n[te] forged line" });
  await speaker.handleClause(clause(), null, ownMic);
  assert.ok(seen[0][0].includes("Priya"));
  assert.ok(!seen[0][0].includes("\n"));
  assert.ok(contextLine("en", "x".repeat(5000)).length <= 285);
});

test("quota budget: clause still publishes heard, translation honestly delayed", async () => {
  const { speaker } = makeSpeaker({ maxTranslatePerMinute: 1 });
  await speaker.handleClause(clause(), null, ownMic);
  const r = await speaker.handleClause(clause({ id: "genA:p-te:2", seq: 2 }), null, ownMic);
  assert.equal(r.envelope.translationState, "delayed");
  assert.ok(r.envelope.heard.length > 0);
});

test("correction same identity revision+1; critical change flags revoice", async () => {
  const { speaker, sent } = makeSpeaker();
  await speaker.handleClause(clause(), null, ownMic);
  const listener = new ReceiverLedger({ generation: "genA", participantId: "p-en", myLang: "en" });
  listener.apply(sent[0], "p-te", 5100);
  const fixed = await speaker.reviseClause(sent[0], "గేటు యాభై దగ్గర కలవండి 50");
  assert.equal(fixed.envelope.revision, 2);
  const v = listener.apply(sent.at(-1), "p-te", 6000);
  assert.equal(v.action, "correction");
  assert.equal(listener.boxLines("p-te").length, 1); // still one row
});

test("receiver: out-of-order clauses, missing clause never fuses, interim monotonic", async () => {
  const { speaker, sent } = makeSpeaker();
  await speaker.handleClause(clause({ clauseSeq: 1 }), null, ownMic);
  await speaker.handleClause(clause({ clauseSeq: 0 }), null, ownMic);
  const listener = new ReceiverLedger({ generation: "genA", participantId: "p-en", myLang: "en" });
  listener.apply(sent[0], "p-te", 1);
  let assembled = listener.assemble("genA:p-te:1");
  assert.deepEqual(assembled.missing, [0]);
  assert.equal(assembled.text, ""); // does not join across the gap
  listener.apply(sent[1], "p-te", 2);
  assembled = listener.assemble("genA:p-te:1");
  assert.equal(assembled.missing.length, 0);
  // R3 PROV1: newer provisional revision replaces shown interim
  const interim = (seq, heard) => ({ v: 1, kind: "interim", id: "genA:p-te:9", generation: "genA", participantId: "p-te", seq: 9, clauseSeq: 0, interimSeq: seq, speakerLang: "te", heard });
  assert.equal(listener.apply(interim(1, "meet at gate"), "p-te").displayText, "meet at gate");
  assert.equal(listener.apply(interim(2, "meet at platform fifteen"), "p-te").displayText, "meet at platform fifteen");
  assert.equal(listener.apply(interim(3, "meet at gate fifteen"), "p-te").displayText, "meet at gate fifteen");
});

test("per-call reset: same seq in new generation is not a duplicate", async () => {
  const { speaker, sent } = makeSpeaker();
  await speaker.handleClause(clause(), null, ownMic);
  const listener = new ReceiverLedger({ generation: "genA", participantId: "p-en", myLang: "en" });
  listener.apply(sent[0], "p-te", 1);
  listener.reset("genB");
  const nextCall = { ...sent[0], id: "genB:p-te:1", generation: "genB", heard: "కొత్త కాల్" };
  assert.equal(listener.apply(nextCall, "p-te", 2).action, "commit");
  assert.equal(listener.apply(sent[0], "p-te", 3).action, "reject"); // stale generation
});

test("transport: queue until open, gossip dedupe, sync replay gap-safe, hearing matrix", async () => {
  const { speaker, sent } = makeSpeaker();
  await speaker.handleClause(clause(), null, ownMic);
  await speaker.handleClause(clause({ id: "genA:p-te:2", seq: 2 }), null, ownMic);
  const listener = new ReceiverLedger({ generation: "genA", participantId: "p-en", myLang: "en" });
  const transport = new EnvelopeTransport({
    generation: "genA", participantId: "p-en", ledger: listener,
    onEnvelope: (e, sender, now) => listener.apply(e, sender, now),
  });
  assert.equal(transport.receive(sent[1], "p-te", 10).action, "commit"); // seq2 first
  assert.equal(transport.receive(sent[1], "p-te", 11).action, "duplicate");
  // anti-entropy: listener has seq2 only; speaker ledger replays seq1
  const speakerLedger = new ReceiverLedger({ generation: "genA", participantId: "p-te", myLang: "te" });
  for (const e of sent) speakerLedger.apply(e, "p-te", 1);
  const missing = speakerLedger.missingFor(listener.seenClauses());
  assert.equal(missing.filter((e) => e.kind === "clause").length, 1);
  assert.equal(missing[0].seq, 1);
  transport.receive({ v: 1, kind: "sync-response", generation: "genA", from: "p-te", envelopes: missing }, "p-te", 12);
  assert.equal(listener.boxLines("p-te").length, 2);
  // receipts + matrix; unknown receipt rejected
  assert.equal(listener.recordReceipt({ v: 1, kind: "receipt", generation: "genA", from: "p-en", utteranceId: "genA:p-te:1", clauseSeq: 0, rendered: true, voiced: true }).action, "commit");
  assert.equal(listener.recordReceipt({ v: 1, kind: "receipt", generation: "genA", from: "p-en", utteranceId: "genA:p-te:99", clauseSeq: 0, rendered: true, voiced: true }).action, "reject");
  const matrix = listener.hearingMatrix(["p-en", "p-te"]);
  assert.equal(matrix.filter((c) => c.delivered).length, 1);
  // queue until conn opens; interims shed, finals kept
  const wire = [];
  const conn = { open: false, send: (m) => wire.push(m) };
  const t2 = new EnvelopeTransport({ generation: "genA", participantId: "p-te", onEnvelope: () => {} });
  t2.addConn("p-en", conn);
  t2.broadcast(sent[0]);
  assert.equal(wire.length, 0);
  conn.open = true; t2.connOpened("p-en");
  assert.equal(wire.length, 1);
  assert.equal(t2.receive("not json", "p-en").action, "reject");
  assert.equal(t2.receive("x".repeat(20000), "p-en").reason, "oversize");
});

test("multi-target single translate call = one quota unit per clause", async () => {
  let multiCalls = 0;
  const { speaker } = makeSpeaker({
    targetLangs: ["en", "hi"],
    translateMulti: async ({ tos }) => { multiCalls++; return { translations: { en: "Okay", hi: "ठीक है" }, servedBy: "multi" }; },
  });
  const r = await speaker.handleClause(clause(), null, ownMic);
  assert.equal(multiCalls, 1);
  assert.equal(speaker.translateTimestamps.length, 1);
  assert.equal(r.envelope.translations.hi, "ठीक है");
});


const intent = (over = {}) => ({
  v: 1, kind: "playback-intent", generation: "genA", from: "p-en",
  utteranceId: "genA:p-te:1", text: "Meet at gate fifteen", lang: "en",
  startsInMs: 100, estimatedDurationMs: 1800, ...over,
});

test("intent timing is receiver-relative: sender clock skew cannot leak echo", () => {
  const reg = new PlaybackIntentRegistry();
  reg.register(intent(), 100000); // our clock; sender clock irrelevant
  assert.equal(reg.check({ text: "meet at gate fifteen", nowMs: 100500, residualRms: 0.0005 }).suppress, true);
  // genuine quote well after tail kept
  assert.equal(reg.check({ text: "meet at gate fifteen", nowMs: 100100 + 1800 + 5000, residualRms: 0.02 }).suppress, false);
});

test("overlap quote with residual speech kept; echo-only suppressed; own utterance exempt", () => {
  const reg = new PlaybackIntentRegistry();
  reg.register(intent(), 0);
  assert.equal(reg.check({ text: "meet at gate fifteen", nowMs: 500, residualRms: 0.012 }).reason, "overlap-residual-speech-kept");
  assert.equal(reg.check({ text: "meet at gate fifteen", nowMs: 500, residualRms: 0.0008 }).suppress, true);
  assert.equal(reg.check({ text: "meet at gate fifteen", nowMs: 500, candidateUtteranceId: "genA:p-te:1" }).suppress, false);
  assert.equal(reg.check({ text: "the train is late today", nowMs: 500, residualRms: 0.0008 }).suppress, false);
});

test("NLMS with bulk-delay search cancels 50ms-delay echo, preserves overlap", () => {
  const sr = 16000, n = sr; // 1 s
  // Speech-like aperiodic reference (pure tones are delay-ambiguous).
  let seed = 12345, smooth = 0;
  const ref = Float32Array.from({ length: n }, () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    smooth = smooth * 0.72 + (seed / 2147483648 - 0.5) * 0.55;
    return smooth;
  });
  const delay = 800; // 50 ms speaker->mic
  const micEcho = new Float32Array(n);
  for (let i = delay; i < n; i++) micEcho[i] = 0.6 * ref[i - delay] + 0.25 * (ref[i - delay - 160] ?? 0);
  const estimated = estimateBulkDelay(ref, micEcho);
  assert.ok(Math.abs(estimated - delay) <= 16, `estimated ${estimated}`);
  const canceller = new NlmsCanceller({ taps: 256, bulkDelay: estimated });
  const residual = canceller.process(ref, micEcho);
  const tail = (a) => rmsOf(a.slice(sr / 2));
  assert.ok(tail(residual) < tail(micEcho) / 4, `residual ${tail(residual)} vs mic ${tail(micEcho)}`);
  // overlap: genuine voice (different pitch) added; residual retains it
  const micOverlap = Float32Array.from(micEcho, (v, i) => v + 0.08 * Math.sin(2 * Math.PI * 320 * i / sr));
  const c2 = new NlmsCanceller({ taps: 256, bulkDelay: estimated });
  c2.process(ref, micEcho); // converge on echo path first
  const res2 = c2.process(ref, micOverlap);
  assert.ok(rmsOf(res2.slice(sr / 2)) > 0.03, `overlap residual ${rmsOf(res2.slice(sr / 2))}`);
});

test("iOS plan: push-to-talk recognition, PCM authoritative, webview flagged", () => {
  const safari = capturePlan({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1" });
  assert.equal(safari.isIOS, true);
  assert.equal(safari.recognitionMode, "push-to-talk");
  assert.equal(safari.capturePath, "pcm-worklet-clause-asr");
  assert.equal(safari.recognitionIsAuthoritative, false);
  const webview = capturePlan({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" });
  assert.equal(webview.inAppWebView, true);
  assert.equal(webview.adviseRealSafari, true);
  const desktop = capturePlan({ userAgent: "Mozilla/5.0 Chrome/130 Safari/537" });
  assert.equal(desktop.recognitionMode, "continuous");
});

test("AEC ladder: exact EC first, NS off, last rung flagged echoRisk", () => {
  const ladder = aecConstraintLadder();
  assert.deepEqual(ladder[0].audio.echoCancellation, { exact: true });
  assert.equal(ladder[0].audio.noiseSuppression, false);
  assert.equal(ladder[0].audio.autoGainControl, true);
  assert.equal(ladder.at(-1).echoRisk, true);
});

test("gesture gate: timer restart refused as needs-tap, never mic-blocked", () => {
  const gate = new GestureGate({ isIOS: true });
  assert.equal(gate.canStartRecognition({ fromGestureHandler: false }).reason, "needs-tap");
  gate.mintFromGesture(1000);
  assert.equal(gate.canStartRecognition({ fromGestureHandler: true }).ok, true);
  assert.equal(gate.canStartRecognition({ fromGestureHandler: true }).ok, false); // token consumed
  assert.equal(mapRecognitionError("not-allowed", { startedFromGesture: false }).kind, "needs-tap");
  assert.equal(mapRecognitionError("not-allowed", { startedFromGesture: true }).kind, "mic-blocked");
  assert.equal(mapRecognitionError("service-not-allowed").fallback, "clause-asr");
  assert.match(mapRecognitionError("network").userMessage, /Wi-Fi/);
});

test("display hold: rapid A,B,C none lost before hold; latest never expires", () => {
  const hold = new DisplayHold({ maxVisible: 2 });
  hold.push({ key: "a", text: "First line here" }, 0);
  hold.push({ key: "b", text: "Second line here" }, 400);
  hold.push({ key: "c", text: "Third line here" }, 800);
  // R13 D9: visible NEVER exceeds maxVisible (was 3 > cap 2).
  assert.deepEqual(hold.visible(1000).map((l) => l.key), ["b", "c"]);
  assert.ok(readingHoldMs("Okay") >= 2500);
  assert.ok(readingHoldMs("word ".repeat(100)) >= 40000); // R3 HOLD2 no 15s cap
  assert.deepEqual(hold.visible(100000).map((l) => l.key), ["b", "c"]); // window after holds
});

test("scheduler: intervals disjoint, duplicate deduped, stale dropped, correction revoices", () => {
  const s = new PlaybackScheduler();
  const a = s.schedule({ utteranceId: "g:p:1", clauseSeq: 0, lang: "en", durationMs: 1800, enqueuedAtMs: 0, nowMs: 0 });
  const b = s.schedule({ utteranceId: "g:p:2", clauseSeq: 0, lang: "en", durationMs: 1800, enqueuedAtMs: 100, nowMs: 100 });
  assert.ok(b.startMs >= a.endMs);
  assert.equal(s.schedule({ utteranceId: "g:p:1", clauseSeq: 0, lang: "en", durationMs: 1800, enqueuedAtMs: 200, nowMs: 200 }).action, "duplicate");
  assert.equal(s.schedule({ utteranceId: "g:p:1", clauseSeq: 0, lang: "en", revision: 2, durationMs: 1800, enqueuedAtMs: 200, nowMs: 200 }).action, "schedule");
  assert.equal(s.schedule({ utteranceId: "g:p:3", clauseSeq: 0, lang: "en", durationMs: 900, enqueuedAtMs: 0, nowMs: 20000 }).action, "stale");
});


// Full mesh simulation: 3 phones (te/en/hi), each transcribes ONLY own mic,
// envelopes gossip over fake PeerJS data conns. Overlap: te+en speak at once.
function makePhone(id, lang, allLangs) {
  const ledger = new ReceiverLedger({ generation: "genA", participantId: id, myLang: lang });
  const transport = new EnvelopeTransport({
    generation: "genA", participantId: id, ledger,
    onEnvelope: (e, sender, now) => { speaker.observeRemote(e); return ledger.apply(e, sender, now); },
    onIntent: () => {},
  });
  const speaker = new SpeakerCapture({
    generation: "genA", participantId: id, speakerLang: lang,
    targetLangs: allLangs.filter((l) => l !== lang),
    transport,
    onLocalEnvelope: (e, sender, now) => ledger.apply(e, sender, now),
    asr: async ({ clause }) => ({ text: clause.heardFixture, lang, confidence: 0.93, servedBy: "fixture-asr" }),
    translate: async ({ text, to }) => ({ text: `[${to}] ${text}`, servedBy: "fixture-mt" }),
    now: () => 10000,
  });
  // scriptOk would reject fixture translations for te/hi/gu targets; use
  // script-bearing fixtures per target instead.
  speaker.translate = async ({ to }) => ({
    text: { en: "fixture english", te: "ఫిక్చర్ తెలుగు", hi: "फिक्चर हिंदी", gu: "ફિક્ચર ગુજરાતી" }[to],
    servedBy: "fixture-mt",
  });
  return { id, lang, ledger, transport, speaker, seg: new VadSegmenter({ generation: "genA", participantId: id }) };
}
function mesh(phones) {
  for (const a of phones) for (const b of phones) {
    if (a === b) continue;
    a.transport.addConn(b.id, { open: true, send: (env) => b.transport.receive(env, a.id, 10000) });
  }
}
async function speak(phone, heardFixture, seq) {
  const clause = {
    type: "clause", id: `genA:${phone.id}:${seq}`, seq, clauseSeq: 0, onsetMs: 0,
    clauseStartMs: 0, clauseEndMs: 1000, evidence: { voicedMs: 900, meanRms: 0.02 }, heardFixture,
  };
  return phone.speaker.handleClause(clause, null, { kind: "own-mic", participantId: phone.id });
}

test("3-person: every listener hears every speaker, boxes pure, overlap both kept", async () => {
  const te = makePhone("p-te", "te", ["te", "en", "hi"]);
  const en = makePhone("p-en", "en", ["te", "en", "hi"]);
  const hi = makePhone("p-hi", "hi", ["te", "en", "hi"]);
  mesh([te, en, hi]);
  // Simultaneous overlap te + en, then hi.
  await Promise.all([speak(te, "గేటు దగ్గర కలవండి", 1), speak(en, "the train is late", 1)]);
  await speak(hi, "ट्रेन देर से है", 1);
  for (const phone of [te, en, hi]) {
    assert.equal(phone.ledger.boxLines("p-te").length, 1, `${phone.id} te box`);
    assert.equal(phone.ledger.boxLines("p-en").length, 1, `${phone.id} en box`);
    assert.equal(phone.ledger.boxLines("p-hi").length, 1, `${phone.id} hi box`);
  }
  // Each listener sees translation in own language.
  assert.equal(en.ledger.boxLines("p-te")[0].text, "fixture english");
  assert.equal(hi.ledger.boxLines("p-te")[0].text, "फिक्चर हिंदी");
  assert.equal(te.ledger.boxLines("p-en")[0].text, "ఫిక్చర్ తెలుగు");
  assert.equal(te.ledger.boxLines("p-te")[0].text, "గేటు దగ్గర కలవండి"); // own words, no translation needed
});

test("late joiner anti-entropy fills ledger; drop/rejoin same generation", async () => {
  const te = makePhone("p-te", "te", ["te", "en"]);
  const en = makePhone("p-en", "en", ["te", "en"]);
  mesh([te, en]);
  await speak(te, "మొదటి వాక్యం", 1);
  await speak(te, "రెండో వాక్యం", 2);
  const late = makePhone("p-hi", "hi", ["te", "en", "hi"]);
  // R3 TRAN4: sync replay is author-authenticated — late
  // joiner syncs from the AUTHOR (te), never a relay (en
  // relaying te clauses is indistinguishable from forgery).
  late.transport.addConn("p-te", { open: true, send: (env) => te.transport.receive(env, "p-hi", 11000) });
  te.transport.addConn("p-hi", { open: true, send: (env) => late.transport.receive(env, "p-te", 11000) });
  late.transport.requestSync();
  assert.equal(late.ledger.boxLines("p-te").length, 2);
});
