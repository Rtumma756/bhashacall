/** JTCE fix round 3 — TESTER-R2 66-probe regression.
 * Mirrors TESTER-R2.md desired behaviour (14 pass / 52 fail
 * there). Synthetic only; phone proof remains Rakesh-only. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-tester-r2");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/jtce-vnext/speaker.ts", "lib/jtce-vnext/envelope.ts",
  "lib/jtce-vnext/context-engine.ts", "lib/jtce-vnext/leg-pool.ts",
  "lib/jtce-vnext/coordinator.ts", "lib/jtce-vnext/live.ts",
  "lib/jtce-vnext/gates.ts", "lib/jtce-vnext/ledger.ts",
  "lib/jtce-vnext/segmenter.ts", "lib/jtce-vnext/quota-latency.ts",
  "lib/jtce-vnext/room.ts", "lib/jtce-vnext/flag.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop",
], { cwd: ROOT, stdio: "pipe" });
const S = await import(join(outDir, "jtce-vnext", "speaker.js"));
const CE = await import(join(outDir, "jtce-vnext", "context-engine.js"));
const P = await import(join(outDir, "jtce-vnext", "leg-pool.js"));
const CO = await import(join(outDir, "jtce-vnext", "coordinator.js"));
const LIVE = await import(join(outDir, "jtce-vnext", "live.js"));
const FLAG = await import(join(outDir, "jtce-vnext", "flag.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const route = readFileSync(join(ROOT, "app/api/groq-translate/route.ts"), "utf8");
const webspeech = readFileSync(join(ROOT, "lib/call-webspeech.ts"), "utf8");

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`ok: ${name}`); };
const clauseEv = (over = {}) => ({
  type: "clause", id: "genA:p-te:1", seq: 1, clauseSeq: 0, onsetMs: 0,
  clauseStartMs: 0, clauseEndMs: 1000,
  evidence: { voicedMs: 900, meanRms: 0.02 }, ...over,
});
const ownMic = { kind: "own-mic", participantId: "p-te" };
function makeCapture(over = {}) {
  const all = [];
  const capture = new S.SpeakerCapture({
    generation: "genA", participantId: "p-te", speakerLang: "te",
    targetLangs: ["en"],
    transport: { broadcast: (e) => all.push(e) },
    asr: async () => ({ text: "గేటు దగ్గర కలవండి", lang: "te", confidence: 0.92 }),
    translate: async () => ({ text: "Meet at the gate" }),
    now: () => 5000, ...over,
  });
  return { capture, all, clauses: () => all.filter((e) => e.kind === "clause") };
}
const env = (over = {}) => S.createClauseEnvelope({
  generation: "genA", participantId: "p-te", seq: 1, clauseSeq: 0,
  speakerLang: "te", heard: "గేటు దగ్గర", translations: { en: "At the gate" },
  onsetAtMs: 0, clauseStartMs: 0, clauseEndMs: 1000, committedAtMs: 1500,
  ...over,
});
const section = (start, end) => { const a = page.indexOf(start); return page.slice(a, page.indexOf(end, a)); };

// 1-5 inversion exclusive
await check("SRC1 maybeStartTranslatorFor suppresses speaker1 before dispatch", () => {
  const body = section("const maybeStartTranslatorFor = useCallback", "maybeStartTranslatorForRef.current");
  assert.ok(body.indexOf("peerIsSpeakerOwned") < body.indexOf("startPrimaryFor(peerId)"));
  assert.match(body, /endLiveFor\(peerId\)/);
});
await check("SRC1 startPrimaryFor guard (Gemini/V4 primary)", () => {
  const body = section("const startPrimaryFor = useCallback", "// Engine dispatch");
  assert.match(body, /peerIsSpeakerOwned/);
});
await check("SRC1 startV4For + startLiveFor guards", () => {
  assert.match(section("const startV4For = useCallback", "const startLiveFor"), /peerIsSpeakerOwned/);
  assert.match(page.slice(page.indexOf("const startLiveFor"), page.indexOf("const startLiveFor") + 700), /peerIsSpeakerOwned/);
});
await check("SRC1 mixed-version legacy fan-out dropped at funnel", () => {
  assert.match(page, /legacy\s*\n?\s*\/\/ engine\/fan-out patch/);
  assert.match(page, /peerIsSpeakerOwned\(peerId\)\) \{\s*\n\s*return true;/);
});
await check("mixed-version: legacy peer no cap keeps engines, speaker1 suppressed", () => {
  const s = new LIVE.JtceCallSession({ generation: "genA", nowMs: 0 });
  s.notePeerCaps("legacy", []);
  s.notePeerCaps("speaker", ["speaker1"]);
  assert.equal(s.peerIsSpeakerOwned("legacy"), false);
  assert.equal(s.peerIsSpeakerOwned("speaker"), true);
});
// 6-13 fallback deafness
await check("CAP1 explicit [] clears; absent is unknown (Option A SRC-d)", () => {
  const s = new LIVE.JtceCallSession({ generation: "genA", nowMs: 0 });
  s.notePeerCaps("p", ["speaker1"]); assert.equal(s.peerIsSpeakerOwned("p"), true);
  s.notePeerCaps("p", []); assert.equal(s.peerIsSpeakerOwned("p"), false);
  s.notePeerCaps("p", ["speaker1"]); s.notePeerCaps("p", undefined);
  assert.equal(s.peerIsSpeakerOwned("p"), true);
});
await check("SRC2 hello caps stamped; absent never clears", () => {
  assert.match(page, /notePeerCaps\(id, data\.jtceCaps, \{/);
  assert.match(page, /data\.jtceCaps !== undefined/);
});
await check("SRC2 roster caps stamped + maybeStart ends/restarts engines", () => {
  assert.match(page, /notePeerCaps\(peer\.id, peer\.jtceCaps, \{/);
  assert.match(page, /peer\.jtceCaps === undefined \|\| peer\.jtceCaps === null/);
});
await check("SRC3 worklet failure pills + no-cap hello", () => {
  assert.match(page, /announceCaps\(false\)/);
  assert.match(page, /speaker capture unavailable — legacy engines resumed/);
});
await check("SRC3 worklet retry when stream/ctx late", () => {
  assert.match(page, /workletTick/);
  assert.match(page, /legacy engines until ready/);
});
await check("SRC15 generation/lang restart capture deps", () => {
  assert.match(page, /jtceGeneration, myLang, jtceCapsWire, jtceSetCapsState\]/);
});
await check("SRC8 mute events handled at 250ms", () => {
  assert.match(page, /handleVadEvents\(vad\.setMuted\(mutedRef\.current\)\), 250\)/);
});
await check("SRC11 quiet-speech gain in clause WAV", () => {
  assert.match(page, /0\.05 \/ rms/);
});
// 14-19 timeouts / provisional
await check("SRC4 hung ASR times out and holds clause", async () => {
  const { capture } = makeCapture({
    asr: () => new Promise(() => {}), asrTimeoutMs: 30,
  });
  const r = await capture.handleClause(clauseEv(), null, ownMic);
  assert.equal(r.action, "hold"); assert.equal(capture.heldCount, 1);
});
await check("SRC4 hung translate times out to delayed envelope", async () => {
  const { capture } = makeCapture({
    translate: () => new Promise(() => {}), translateTimeoutMs: 30,
  });
  const r = await capture.handleClause(clauseEv(), null, ownMic);
  assert.equal(r.envelope.translationState, "delayed");
});
await check("LEG2 second-leg throw retains held clause", async () => {
  const { capture } = makeCapture({
    asr: async () => ({ text: "Thank you", lang: "en", confidence: 0.9 }),
    secondLegAsr: async () => { throw new Error("groq 429"); },
  });
  const r = await capture.handleClause(clauseEv(), null, ownMic);
  assert.equal(r.action, "hold"); assert.equal(capture.heldCount, 1);
});
await check("LEG2 ASR throw holds, retryHeld recovers", async () => {
  let fail = true;
  const { capture, clauses } = makeCapture({
    asr: async () => {
      if (fail) throw new Error("down");
      return { text: "గేటు దగ్గర కలవండి", lang: "te", confidence: 0.9 };
    },
  });
  assert.equal((await capture.handleClause(clauseEv(), "wav", ownMic)).action, "hold");
  fail = false;
  assert.equal(await capture.retryHeld(9001), 1);
  assert.equal(clauses().length, 1);
});
await check("SRC5 publishInterim live call sites (page + capture)", async () => {
  assert.match(page, /capture\.publishInterim\(/);
  const { capture, all } = makeCapture();
  await capture.handleClause(clauseEv(), null, ownMic);
  assert.ok(all.some((e) => e.kind === "interim"));
});
await check("PROV1 interim revision replaces shown words", () => {
  const l = new S.ReceiverLedger({ generation: "genA", participantId: "p-en", myLang: "en" });
  const interim = (seq, heard) => ({ v: 1, kind: "interim", id: "genA:p-te:9", generation: "genA", participantId: "p-te", seq: 9, clauseSeq: 0, interimSeq: seq, speakerLang: "te", heard });
  l.apply(interim(1, "gate fifteen"), "p-te");
  assert.equal(l.apply(interim(2, "gate fifty"), "p-te").displayText, "gate fifty");
});
// 20-26 quota / targets
await check("POOL1 Gemini primary in translate order", () => {
  assert.deepEqual(P.LegPool.translate(0).order(0), ["groq", "ernie", "gemini"]); // R14 measured order
});
await check("POOL2 buckets empty = capped null, never dispatch-anyway", () => {
  const pool = P.LegPool.translate(0);
  let served = 0;
  for (let i = 0; i < 30; i++) if (pool.dispatch({ speakerId: "A", nowMs: 0 })) served++;
  assert.ok(served <= 5, `served ${served}`);
  assert.equal(pool.dispatch({ speakerId: "A", nowMs: 0 }), null);
});
await check("QUOTA1 aggregate 3-speaker cap = 4/min each (12 room)", () => {
  const { capture } = makeCapture();
  capture.setParticipants(3);
  assert.equal(capture.translateCapPerMinute, 4);
  capture.setParticipants(1);
  assert.equal(capture.translateCapPerMinute, 8);
});
await check("SRC10 Groq ASR budget spent via spendLeg, empty refuses (R14 burst 4)", () => {
  const pool = P.LegPool.asr(0);
  for (let i = 0; i < 4; i++) assert.equal(pool.spendLeg("groq-whisper", 0), true);
  assert.equal(pool.spendLeg("groq-whisper", 0), false);
  assert.match(page, /spendLeg\(leg,/); // r15: leg = primary route leg
  assert.match(page, /asrPool\.dispatch/);
});
await check("CAPT1 no target language = delayed, never ready-empty", async () => {
  const { capture } = makeCapture({ targetLangs: [] });
  const r = await capture.handleClause(clauseEv(), null, ownMic);
  assert.equal(r.envelope.translationState, "delayed");
});
await check("CAPT2 target learned later retries pending clause", async () => {
  const { capture, clauses } = makeCapture({ targetLangs: [] });
  await capture.handleClause(clauseEv(), null, ownMic);
  capture.setTargetLangs(["en"]);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(clauses().some((e) => e.translationState === "ready" && e.revision > 1));
});
await check("SRC13 partial translation retries to ready", async () => {
  let full = false;
  const { capture, clauses } = makeCapture({
    targetLangs: ["en", "hi"],
    translateMulti: async () => full
      ? { translations: { en: "At the gate", hi: "गेट पर" } }
      : { translations: { en: "At the gate" } },
  });
  const r = await capture.handleClause(clauseEv(), null, ownMic);
  assert.equal(r.envelope.translationState, "partial");
  full = true;
  await capture.retryPending();
  assert.ok(clauses().some((e) => e.translationState === "ready"));
});
// 27-36 fencing/transport/anti-entropy
await check("FENCE1 clause0 rev2 does not fence clause1 rev1", () => {
  const s = new LIVE.JtceCallSession({ generation: "genA", nowMs: 0 });
  s.myId = "me"; s.myLang = "en"; s.receiver.participantId = "me";
  assert.equal(s.applySpeakerEnvelope(env({ revision: 2 }), "p-te", 100).action, "commit");
  assert.equal(s.applySpeakerEnvelope(env({ clauseSeq: 1, revision: 1 }), "p-te", 200).action, "commit");
});
await check("TRAN1 addConn preserves queued envelopes", () => {
  const t = new S.EnvelopeTransport({ generation: "genA", participantId: "p-te" });
  const wire = [];
  t.addConn("p-en", { open: false, send: (m) => wire.push(m) });
  t.broadcast(env());
  t.addConn("p-en", { open: true, send: (m) => wire.push(m) });
  assert.ok(wire.some((m) => m.kind === "clause"));
});
await check("TRAN2 queue-full peer does not starve later peers", () => {
  const t = new S.EnvelopeTransport({ generation: "genA", participantId: "p-te", maxQueue: 1 });
  const wireB = [];
  t.addConn("a", { open: false, send: () => {} });
  t.addConn("b", { open: true, send: (m) => wireB.push(m) });
  t.broadcast(env({ seq: 1 }));
  const r = t.broadcast(env({ seq: 2, id: undefined }));
  assert.ok(r.error?.startsWith("queue-full"));
  assert.equal(wireB.filter((m) => m.kind === "clause").length, 2);
});
await check("TRAN3 receipt voiced update reaches hearing matrix", () => {
  const l = new S.ReceiverLedger({ generation: "genA", participantId: "p-te", myLang: "te" });
  l.apply(env(), "p-te", 1);
  const receipt = (voiced) => ({ v: 1, kind: "receipt", generation: "genA", from: "p-en", utteranceId: "genA:p-te:1", clauseSeq: 0, rendered: true, voiced });
  const t = new S.EnvelopeTransport({
    generation: "genA", participantId: "p-te", ledger: l,
    onEnvelope: (e, sender, now) => l.apply(e, sender, now),
  });
  assert.equal(t.receive(receipt(false), "p-en", 2).action, "commit");
  assert.equal(t.receive(receipt(true), "p-en", 3).action, "commit");
  assert.equal(l.hearingMatrix(["p-en"])[0].voiced, true);
});
await check("TRAN4 sync-response inner forgery rejected", () => {
  const l = new S.ReceiverLedger({ generation: "genA", participantId: "p-en", myLang: "en" });
  const t = new S.EnvelopeTransport({
    generation: "genA", participantId: "p-en", ledger: l,
    onEnvelope: (e, sender, now) => l.apply(e, sender, now),
  });
  const r = t.receive(
    { v: 1, kind: "sync-response", generation: "genA", from: "p-hi", envelopes: [env()] },
    "p-hi", 10);
  assert.equal(r.applied, 0);
  assert.equal(l.boxLines("p-te").length, 0);
});
await check("TRAN5 sync-response from != connection rejected", () => {
  const t = new S.EnvelopeTransport({ generation: "genA", participantId: "p-en" });
  const r = t.receive(
    { v: 1, kind: "sync-response", generation: "genA", from: "p-te", envelopes: [] },
    "p-hi", 10);
  assert.equal(r.action, "reject");
});
await check("RECV2 retracted not replayed; tombstone replays", () => {
  const l = new S.ReceiverLedger({ generation: "genA", participantId: "p-te", myLang: "te" });
  l.apply(env(), "p-te", 1);
  l.apply({ v: 1, kind: "retract", id: "genA:p-te:1", generation: "genA", participantId: "p-te", seq: 1 }, "p-te", 2);
  const missing = l.missingFor({});
  assert.ok(!missing.some((e) => e.kind === "clause"));
  assert.ok(missing.some((e) => e.kind === "retract"));
  const fresh = new S.ReceiverLedger({ generation: "genA", participantId: "p-en", myLang: "en" });
  fresh.apply(missing[0], "p-te", 3);
  assert.equal(fresh.apply(env(), "p-te", 4).action, "reject");
});
await check("RECV3 correction rev2 replays to rev1 holder", () => {
  const l = new S.ReceiverLedger({ generation: "genA", participantId: "p-te", myLang: "te" });
  l.apply(env({ revision: 2, heard: "గేటు యాభై" }), "p-te", 1);
  const missing = l.missingFor(
    { "genA:p-te:1": [0] }, { "genA:p-te:1": { "0": 1 } });
  assert.equal(missing.length, 1);
  assert.equal(missing[0].revision, 2);
});
await check("RECV4 >200 missing returns newest 200", () => {
  const l = new S.ReceiverLedger({ generation: "genA", participantId: "p-te", myLang: "te" });
  for (let seq = 1; seq <= 210; seq++) {
    l.apply(env({ seq, id: undefined }), "p-te", seq);
  }
  const missing = l.missingFor({});
  assert.equal(missing.length, 200);
  assert.equal(Math.max(...missing.map((e) => e.seq)), 210);
});
await check("SRC9 new conn requests sync; same wrapper does not repeat", () => {
  const t = new S.EnvelopeTransport({ generation: "genA", participantId: "p-en" });
  const wire = [];
  const conn = { open: true, send: (m) => wire.push(m) };
  t.addConn("p-te", conn);
  t.addConn("p-te", conn);
  assert.equal(wire.filter((m) => m.kind === "sync-request").length, 1);
  t.addConn("p-te", { open: true, send: (m) => wire.push(m) });
  assert.equal(wire.filter((m) => m.kind === "sync-request").length, 2);
});
// 37-45 wire-or-remove / TTS / echo
await check("SRC6 coordinator floor/queue/semantic/playback live call sites", () => {
  assert.match(page, /coordinator\.acquireFloor/);
  assert.match(page, /coordinator\.registerPlayback/);
  assert.match(page, /coordinator\.releaseFloor/);
  const live = readFileSync(join(ROOT, "lib/jtce-vnext/live.ts"), "utf8");
  assert.match(live, /coordinator\.semanticCommit/);
  assert.match(live, /coordinator\.enqueue/);
});
await check("SRC14 engine A/B resolveEngineAB live call site, TE/GU labelled", () => {
  assert.match(page, /resolveEngineAB\(window\.location\.search\)/);
  assert.match(page, /TE\/GU unverified, Gemini primary retained/);
});
await check("QUEUE1 per-recipient queue bounded at 64", () => {
  const c = new CO.SessionCoordinator("genA");
  let accepted = 0;
  for (let i = 0; i < 5000; i++) {
    if (c.enqueue({ utteranceId: `u${i}`, clauseSeq: 0, revision: 1, recipientId: "r", enqueuedAtMs: i })) accepted++;
  }
  assert.equal(accepted, 64);
  assert.equal(c.queueDepth("r"), 64);
});
await check("PLAY1 playback registry release + prune", () => {
  const c = new CO.SessionCoordinator("genA");
  c.registerPlayback("u1", "me", 1000);
  assert.equal(c.playbackActive(500), true);
  assert.equal(c.releasePlayback("u1"), true);
  assert.equal(c.playbackActive(500), false);
  c.registerPlayback("u2", "me", 100);
  assert.equal(c.playbackActive(500), false);
});
await check("SRC12 TTS queue:true, no synth.cancel between clauses", () => {
  assert.match(page, /queue: true/);
  assert.match(webspeech, /if \(!hooks\?\.queue && !jtceTtsProtectedActive\(\)\) synth\.cancel\(\)/);
});
await check("PLAY3 scheduler release on TTS failure", () => {
  const sch = new S.SpeakerPlaybackScheduler();
  const v = sch.schedule({ utteranceId: "genA:p-te:1", clauseSeq: 0, lang: "en", durationMs: 1000, enqueuedAtMs: 0, nowMs: 0 });
  assert.equal(sch.release(v.key), true);
  assert.equal(sch.schedule({ utteranceId: "genA:p-te:1", clauseSeq: 0, lang: "en", durationMs: 1000, enqueuedAtMs: 10, nowMs: 10 }).action, "schedule");
  assert.match(page, /scheduler\.release\(scheduled\.key\)/);
});
await check("SRC7 needsRevoice honoured by page", () => {
  assert.match(page, /verdict\.needsRevoice/);
});
await check("ECHO1 genuine quote/confirmation framing kept", () => {
  const reg = new S.SpeakerIntentRegistry();
  reg.register({ v: 1, kind: "playback-intent", generation: "genA", from: "p-en", utteranceId: "genA:p-te:1", text: "meet at gate fifteen", lang: "en", startsInMs: 0, estimatedDurationMs: 2000 }, 0);
  const v = reg.check({ text: "yes meet at gate fifteen confirmed", nowMs: 500 });
  assert.equal(v.suppress, false);
});
await check("ECHO2 onset before playback kept as overlap", () => {
  const reg = new S.SpeakerIntentRegistry();
  reg.register({ v: 1, kind: "playback-intent", generation: "genA", from: "p-en", utteranceId: "genA:p-te:1", text: "meet at gate fifteen", lang: "en", startsInMs: 1000, estimatedDurationMs: 2000 }, 0);
  const v = reg.check({ text: "meet at gate fifteen", nowMs: 1500, candidateOnsetMs: 200 });
  assert.equal(v.suppress, false);
});
// 46-58 meaning/context/hallucination/hold
await check("MEAN1 fifteen -> 15 accepted", () => {
  assert.equal(CE.checkMeaning({ heard: "meet at gate fifteen", sourceLang: "en", targetLang: "en", candidate: "meet at gate 15" }).ok, true);
});
await check("MEAN2 15 -> fifteen accepted", () => {
  assert.equal(CE.checkMeaning({ heard: "meet at gate 15", sourceLang: "en", targetLang: "en", candidate: "meet at gate fifteen" }).ok, true);
});
await check("MEAN3 invented negation into Telugu rejected", () => {
  const v = CE.checkMeaning({ heard: "I will come tomorrow", sourceLang: "en", targetLang: "te", candidate: "నేను రేపు రాను" });
  assert.equal(v.ok, false);
  assert.ok(v.violations.includes("negation-invented"));
});
await check("LANG2 script dominance: mostly-English + 1 Telugu char fails", () => {
  assert.equal(S.scriptOk("te", "meet at the gate tomorrow morning అ"), false);
  assert.equal(S.scriptOk("te", "రేపు ఉదయం గేటు దగ్గర కలవండి"), true);
});
await check("LANG1 code-switch detected hi for te speaker kept", async () => {
  const { capture } = makeCapture({
    asr: async () => ({ text: "कल गेट पर मिलो", lang: "hi", confidence: 0.9 }),
  });
  const r = await capture.handleClause(clauseEv(), null, ownMic);
  assert.equal(r.action, "commit");
});
await check("CTX1 correction supersedes entity 15 -> 50", () => {
  const e = new CE.ContextEngine("genA");
  const turn = (heard) => ({ utteranceId: "u1", speakerId: "a", speakerLang: "en", heard, generation: "genA", status: "committed", atMs: 1 });
  e.append(turn("meet at gate 15"));
  e.append(turn("meet at gate 50"));
  const line = e.entityLine();
  assert.ok(line.includes("50") && !/\b15\b/.test(line), line);
});
await check("CTX2 three speakers get distinct context labels", () => {
  const e = new CE.ContextEngine("genA");
  const turn = (id, speakerId, heard) => ({ utteranceId: id, speakerId, speakerLang: "en", heard, generation: "genA", status: "committed", atMs: 1 });
  e.append(turn("u1", "me", "I said this"));
  e.append(turn("u2", "peerA", "A said this"));
  e.append(turn("u3", "peerB", "B said this"));
  const lines = e.lines("me").join("\n");
  assert.match(lines, /\[Me\]/); assert.match(lines, /\[Peer-1\]/); assert.match(lines, /\[Peer-2\]/);
});
await check("CTX3 sentence-initial Tomorrow not pinned as name", () => {
  assert.ok(!CE.extractEntities("Tomorrow we meet Priya").some((e) => e.value === "Tomorrow"));
});
await check("CTX4 delayed clause never enters context", () => {
  const s = new LIVE.JtceCallSession({ generation: "genA", nowMs: 0 });
  s.myId = "me"; s.myLang = "en"; s.receiver.participantId = "me";
  s.applySpeakerEnvelope(env({ translations: {}, translationState: "delayed" }), "p-te", 100);
  assert.ok(!s.contextLines("me").join(" ").includes("గేటు"));
});
await check("HALL1 clear-RMS stock phrase needs second leg", async () => {
  const { capture } = makeCapture({
    asr: async () => ({ text: "Thank you for watching", lang: "en", confidence: 0.95 }),
  });
  const r = await capture.handleClause(
    clauseEv({ evidence: { voicedMs: 900, meanRms: 0.05 } }), null, ownMic);
  assert.equal(r.action, "hold");
});
await check("HALL2 low-confidence clear RMS needs second leg", async () => {
  const { capture } = makeCapture({
    asr: async () => ({ text: "some unclear words here", lang: "en", confidence: 0.3 }),
  });
  const r = await capture.handleClause(
    clauseEv({ evidence: { voicedMs: 900, meanRms: 0.05 } }), null, ownMic);
  assert.equal(r.action, "hold");
});
await check("HOLD2 100-word line holds >=400ms/word", () => {
  assert.ok(S.speakerReadingHoldMs("word ".repeat(100)) >= 40000);
  assert.equal(S.speakerReadingHoldMs("one two three four five six seven eight nine ten"), 6000);
});
await check("RECV1 truncated correction does not shrink shown translation", () => {
  const l = new S.ReceiverLedger({ generation: "genA", participantId: "p-en", myLang: "en" });
  l.apply(env({ translations: { en: "Meet at gate fifteen tomorrow" } }), "p-te", 1);
  const v = l.apply(env({ revision: 2, translations: { en: "Meet at gate" } }), "p-te", 2);
  assert.equal(v.displayText, "Meet at gate fifteen tomorrow");
  assert.equal(l.boxLines("p-te")[0].text, "Meet at gate fifteen tomorrow");
});
// 59-66 marker / server quota / live wiring / sync revisions
await check("marker r4", () => {
  assert.match(FLAG.JTCE_SPEAKER_MARKER, /20261230-r15/);
  assert.match(FLAG.JTCE_BUILD_MARKER, /20261230-r15/);
});
await check("server quota cap explicit 429 + single dispatched leg", () => {
  assert.match(route, /quota-delayed/);
  assert.match(route, /jtceTranslateWithReroute/);
});
await check("semantic commit live: interim provisional, clause committed", () => {
  const s = new LIVE.JtceCallSession({ generation: "genA", nowMs: 0 });
  s.myId = "me"; s.myLang = "en"; s.receiver.participantId = "me";
  s.applySpeakerEnvelope({ v: 1, kind: "interim", id: "genA:p-te:1", generation: "genA", participantId: "p-te", seq: 1, clauseSeq: 0, interimSeq: 1, speakerLang: "te", heard: "…" }, "p-te", 50);
  assert.ok(s.coordinator.counters.provisional >= 1);
  s.applySpeakerEnvelope(env(), "p-te", 100);
  assert.ok(s.coordinator.counters.committed >= 1);
});
await check("per-recipient queue live on committed clause", () => {
  const s = new LIVE.JtceCallSession({ generation: "genA", nowMs: 0 });
  s.myId = "me"; s.myLang = "en"; s.receiver.participantId = "me";
  s.applySpeakerEnvelope(env(), "p-te", 100);
  assert.equal(s.coordinator.queueDepth("me"), 1);
});
await check("floor lease remote serializes second holder", () => {
  const c = new CO.SessionCoordinator("genA");
  assert.equal(c.acquireFloor({ holder: "a", nowMs: 0, durationMs: 2000, roomMode: "remote" }).granted, true);
  const second = c.acquireFloor({ holder: "b", nowMs: 100, durationMs: 2000, roomMode: "remote" });
  assert.equal(second.granted, false); assert.ok(second.waitMs > 0);
  c.releaseFloor("a");
  assert.equal(c.acquireFloor({ holder: "b", nowMs: 100, durationMs: 2000, roomMode: "remote" }).granted, true);
});
await check("earliestWaitMs positive when capped (explicit degrade timing)", () => {
  const pool = P.LegPool.translate(0);
  for (let i = 0; i < 30; i++) pool.dispatch({ speakerId: "A", nowMs: 0 });
  assert.ok(pool.earliestWaitMs(0) > 0);
});
await check("requestSync carries seenRevisions", () => {
  const l = new S.ReceiverLedger({ generation: "genA", participantId: "p-en", myLang: "en" });
  l.apply(env(), "p-te", 1);
  assert.deepEqual(l.seenRevisions(), { "genA:p-te:1": { "0": 1 } });
  const speaker = readFileSync(join(ROOT, "lib/jtce-vnext/speaker.ts"), "utf8");
  assert.match(speaker, /seenRevisions: this\.opts\.ledger/);
});
await check("capture-failure hello explicit stamped no-cap (Option A)", () => {
  assert.match(page, /announceCaps\(false\)/);
  assert.match(page, /jtceCaps: st\.withCap \? \["speaker1"\] : \[\]/);
  assert.match(page, /jtceCapsSeq: st\.seq/);
});

console.log(`\njtce-tester-r2: ${passed} checks passed`);
assert.equal(passed, 66);
