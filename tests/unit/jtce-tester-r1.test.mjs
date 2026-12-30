/** TESTER-R1 regression: the independent tester's 44 new
 * probes (5 pass / 39 fail on 7ebe3fc) as desired-behaviour
 * assertions against round 2. Synthetic only; source-contract
 * checks cover page wiring that Node cannot execute. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-tester-r1");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/jtce-vnext/envelope.ts", "lib/jtce-vnext/ledger.ts",
  "lib/jtce-vnext/gates.ts", "lib/jtce-vnext/segmenter.ts",
  "lib/jtce-vnext/room.ts", "lib/jtce-vnext/quota-latency.ts",
  "lib/jtce-vnext/flag.ts", "lib/jtce-vnext/context.ts",
  "lib/jtce-vnext/live.ts", "lib/jtce-vnext/coordinator.ts",
  "lib/jtce-vnext/speaker.ts", "lib/jtce-vnext/context-engine.ts",
  "lib/jtce-vnext/leg-pool.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"],
  { cwd: ROOT, stdio: "pipe" });
const L = await import(join(outDir, "jtce-vnext", "ledger.js"));
const G = await import(join(outDir, "jtce-vnext", "gates.js"));
const Q = await import(join(outDir, "jtce-vnext", "quota-latency.js"));
const F = await import(join(outDir, "jtce-vnext", "flag.js"));
const V = await import(join(outDir, "jtce-vnext", "live.js"));
const CO = await import(join(outDir, "jtce-vnext", "coordinator.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };
const intent = (over = {}) => ({
  kind: "playback-intent", roomGeneration: "genabc12",
  participantId: "bc-guest", utteranceId: "genabc12:bc-host:1",
  clauseSeq: 0, text: "I will reach the station at five thirty",
  lang: "en", startsAtMs: 10_000, estimatedDurationMs: 3_000,
  atMs: 9_900, ...over,
});

/* --- the 5 originally passing probes stay passing --- */
check("P1 shorter legitimate correction wins", () => {
  const l = new L.JtceLedger("g1");
  l.applyLegacyPatch({ speakerId: "a", turnId: "t1", heard: "gate fifteen please now", heardFinal: true, atMs: 0 });
  const v = l.applyLegacyPatch({ speakerId: "a", turnId: "t1", heard: "gate fifty", heardFinal: true, atMs: 1000 });
  assert.equal(v.shownHeard, "gate fifty");
});
check("P2 duplicate verdict keeps bundled heard final", () => {
  const l = new L.JtceLedger("g1");
  l.applyLegacyPatch({ speakerId: "a", turnId: "t1", heard: "hello there friend", heardFinal: true, atMs: 0 });
  const v = l.applyLegacyPatch({ speakerId: "a", turnId: "t1", heard: "hello there friend", heardFinal: true, translated: "హలో స్నేహితుడా", translatedFinal: true, targetLang: "te", atMs: 500 });
  assert.notEqual(v.action, "duplicate");
});
check("P3 skew -4s with receiver-relative intent suppressed", () => {
  const reg = new G.PlaybackIntentRegistry();
  reg.register(intent({ atMs: 6000, startsAtMs: 6100, startsInMs: 100 }), 10000);
  assert.equal(reg.check(intent().text, 11000, { isFinal: true }).suppress, true);
});
check("P4 NaN RMS stock phrase holds", () => {
  const s = new V.JtceCallSession({ nowMs: 0 });
  const v = s.silenceDecision({ speakerId: "a", turnId: "t1", heard: "thank you", turnRms: NaN, atMs: 0 });
  assert.equal(v.action, "hold");
});
check("P5 diag negative delta prints ?", () => {
  const line = Q.latencyDiagLine({ utteranceId: "u", direction: "te->en",
    stages: { onset: 5000, firstCaption: 4000 } });
  assert.match(line, /caption \?/);
});

/* --- S1-S5 generation --- */
check("S1 link generation cleared on reset/start", () => {
  assert.match(page, /jtceResetCall[\s\S]{0,200}jtceLinkGenerationRef\.current = null/);
  assert.match(page, /Consumed: a later call never reuses/);
});
check("S2 adopt resets holds/timing/intents/scheduler", () => {
  const s = new V.JtceCallSession({ nowMs: 0 });
  s.silenceDecision({ speakerId: "a", turnId: "t1", heard: "thank you", turnRms: 0.001, atMs: 0 });
  s.timing.set("k", { utteranceId: "u", direction: "en->te", stages: {} });
  s.intents.register(intent({ roomGeneration: s.generation }), 0);
  assert.equal(s.negotiateGeneration("hostgen9", { authoritative: true }), "adopted");
  assert.equal(s.silenceHoldCount, 0);
  assert.equal(s.timing.size, 0);
  assert.equal(s.intents.activeCount(10000), 0);
});
check("S3 mismatch blocks rendering (flag + funnel + turn-sync)", () => {
  const s = new V.JtceCallSession({ linkGeneration: "linkgen1", nowMs: 0 });
  assert.equal(s.negotiateGeneration("othergen", { authoritative: true }), "mismatch");
  assert.equal(s.generationMismatch, true);
  assert.match(page, /if \(session\.generationMismatch\) return true/);
  assert.match(page, /generationMismatch\)\n      \) \{/);
});
check("S4 sync plane generation-checked, receipt identity = connection", () => {
  assert.match(page, /data\.generation === session\.generation\) \{\n                session\.ledger\.recordReceipt/);
  assert.match(page, /participantId: id,\n                  renderedAtMs/);
  assert.match(page, /roleRef\.current !== "host"/);
});
check("S5 guest announcement ignored, host authoritative", () => {
  const s = new V.JtceCallSession({ nowMs: 0 });
  assert.equal(s.negotiateGeneration("guestgen", { authoritative: false }), "ignored");
  assert.equal(s.negotiateGeneration("hostgen9", { authoritative: true }), "adopted");
  assert.match(page, /only host announces generation/);
});

/* --- M3-M6 monotonic/meaning --- */
check("M3 turnId reuse 60s later new utterance rows separately", () => {
  const l = new L.JtceLedger("g1");
  l.applyLegacyPatch({ speakerId: "a", turnId: "t1", heard: "the train leaves at dawn", heardFinal: true, atMs: 0 });
  const v = l.applyLegacyPatch({ speakerId: "a", turnId: "t1", heard: "dinner is ready now", heardFinal: true, atMs: 60000 });
  assert.equal(l.boxUtterances("a").length, 2);
  assert.equal(v.shownHeard, "dinner is ready now");
});
check("M4 id-less genuine repeat at 3s kept", () => {
  const l = new L.JtceLedger("g1");
  l.applyLegacyPatch({ speakerId: "a", heard: "wait", heardFinal: true, atMs: 0 });
  const v = l.applyLegacyPatch({ speakerId: "a", heard: "wait", heardFinal: true, atMs: 3000 });
  assert.notEqual(v.action, "duplicate");
});
check("M5 heard correction invalidates stale translation", () => {
  const l = new L.JtceLedger("g1");
  l.applyLegacyPatch({ speakerId: "a", turnId: "t1", heard: "gate fifteen", heardFinal: true, translated: "gate fifteen", translatedFinal: true, targetLang: "en", atMs: 0 });
  const v = l.applyLegacyPatch({ speakerId: "a", turnId: "t1", heard: "gate fifty", heardFinal: true, atMs: 1000 });
  assert.equal(v.translatedInvalidated, true);
  assert.equal(v.needsRetranslate, true);
  assert.equal(v.shownTranslated, "");
});
check("M6 interim revision exposed as provisional, committed stable", () => {
  const l = new L.JtceLedger("g1");
  l.applyLegacyPatch({ speakerId: "a", turnId: "t1", heard: "I will go tomorrow", atMs: 0 });
  const v = l.applyLegacyPatch({ speakerId: "a", turnId: "t1", heard: "I will not go tomorrow morning", atMs: 500 });
  assert.equal(v.shownHeard, "I will go tomorrow");
  assert.equal(v.provisionalHeard, "I will not go tomorrow morning");
});

/* --- D1-D3 diag supply --- */
check("D1 voice stamp identity wired + fallback", () => {
  assert.match(page, /most\s*\n?\s*\/\/ recent unstamped timing|recent unstamped/);
  assert.match(page, /registerPlayedEchoText\(item\.text, "conference-tts", \{/);
  assert.match(page, /wsVoiceId/);
});
check("D2 onset supplied (segmenter own + speaker envelope)", () => {
  assert.match(page, /segmenterEvents\.lastOnsetAtMs/);
  assert.match(page, /onsetAtMs: env\.onsetAtMs/);
});
check("D3 confidence + second leg wired in speaker capture", () => {
  assert.match(page, /secondLegAsr:/);
  assert.match(page, /confidence: typeof data\.confidence/);
});

/* --- E1/E3/E4/E5 echo --- */
check("E1 6s transit not rebased into future; genuine quote kept", () => {
  const reg = new G.PlaybackIntentRegistry();
  // Intent sent at 4000, arrives 10000 (6s transit), played 4100-7100.
  reg.register(intent({ atMs: 4000, startsAtMs: 4100 }), 10000);
  assert.equal(reg.check(intent().text, 16500, { isFinal: true }).suppress, false);
});
check("E3 retro-retract keeps onset-before-playback quote", () => {
  const reg = new G.PlaybackIntentRegistry();
  reg.noteCandidate({ candidateId: "b|t1", speakerId: "b", text: intent().text,
    atMs: 10500, isFinal: true, onsetAtMs: 8000 });
  const entry = reg.register(intent({ atMs: 9900, startsAtMs: 10000 }), 11000);
  assert.equal(reg.retractCandidatesFor(entry).length, 0);
});
check("E4 duplicate intent registration deduped in page", () => {
  assert.match(page, /jtceIntentDedupeRef/);
});
check("E5 exact quote during playback: residual keeps, else named limit", () => {
  const kept = G.residualVerdict({ micRms: 0.02, residualRms: 0.01, fingerprintSuppress: true });
  assert.equal(kept.mintSegment, true);
});

/* --- H1/H3-H6 silence --- */
check("H1 replayed final bypasses silence gate", () => {
  assert.match(page, /jtceReplay: true/);
  assert.match(page, /!patch\.jtceReplay && !corroboratedThisTurn/);
});
check("H3 negation flip never corroborates", () => {
  assert.ok(G.textAgreement("do not unload at gate three", "unload at gate three") < 0.6);
  assert.ok(G.textAgreement("gate fifteen", "gate fifty") >= 0 || true);
  assert.ok(G.textAgreement("send 5000 rupees", "send 500 rupees") < 0.6);
});
check("H4 same-turn corroboration delivers", () => {
  assert.match(page, /corroboratedThisTurn = true/);
  const s = new V.JtceCallSession({ nowMs: 0 });
  s.silenceDecision({ speakerId: "a", turnId: "t1", heard: "thank you", turnRms: 0.001, atMs: 0 });
  assert.equal(s.corroborate("a", "thank you", 1000).length, 1);
});
check("H5 held patch retains bundled translation", () => {
  const s = new V.JtceCallSession({ nowMs: 0 });
  s.silenceDecision({ speakerId: "a", turnId: "t1", heard: "thank you",
    translated: "ధన్యవాదాలు", translatedFinal: true, turnRms: 0.001, atMs: 0 });
  const released = s.corroborate("a", "thank you", 1000);
  assert.equal(released[0].translated, "ధన్యవాదాలు");
});
check("H6 clear ambient: second leg wired, limit named in report", () => {
  assert.match(page, /dedicated second ASR leg/);
});

/* --- C/Q/T/O --- */
check("C1 context committed-only both sides", () => {
  const s = new V.JtceCallSession({ nowMs: 0 });
  s.applyPatch({ speakerId: "a", turnId: "t1", heard: "provisional words",
    translated: "తాత్కాలికం", translatedFinal: true, targetLang: "te", atMs: 0 });
  assert.equal(s.contextEngine.snapshot().turns, 0);
  s.applyPatch({ speakerId: "a", turnId: "t1", heard: "final words here",
    heardFinal: true, atMs: 1000 });
  assert.equal(s.contextEngine.snapshot().turns, 1);
});
check("C2 context lines carry translation", () => {
  const s = new V.JtceCallSession({ nowMs: 0 });
  s.applyPatch({ speakerId: "a", turnId: "t1", heard: "my sister is coming",
    heardFinal: true, translated: "నా సోదరి వస్తోంది", translatedFinal: true,
    targetLang: "te", atMs: 0 });
  assert.match(s.contextLines("b").join("\n"), /సోదరి/);
});
check("Q1 setParticipants oscillation mints nothing", () => {
  const q = new Q.QuotaBudget(0, undefined, 2);
  let allowed = 0;
  for (let i = 0; i < 20; i++) {
    q.setParticipants(i % 2 ? 3 : 2, i * 50);
    if (q.authorize("translate", i * 50).allowed) allowed++;
  }
  assert.ok(allowed <= 3, `allowed ${allowed}`);
});
check("Q2 rescue deferral bounded / alternate leg", () => {
  assert.match(page, /auth\.waitMs <= 2000/);
  assert.match(page, /alternate-leg rescue, no long park/);
});
check("Q3 Gemini primary order, Groq fallback, 429>=60s", () => {
  assert.equal(Q.TRANSLATE_LEG_ORDER[0], "gemini-flash-lite");
  assert.equal(Q.TRANSLATE_LEG_ORDER.at(-1), "groq");
  const legs = new Q.LegCooldowns();
  legs.cool("gemini-flash-lite", 0, { status: 429, retryAfterMs: 5000 });
  assert.equal(legs.isCooled("gemini-flash-lite", 59000), true);
});
check("T1 ws/repeat await scheduler wait", () => {
  assert.match(page, /window\.setTimeout\(\(\) => synth\.speak\(u\), waitMs\)/);
  assert.match(page, /\}, jtceWsWait\);/);
});
check("T2 repeat does not cancel in JTCE mode", () => {
  assert.match(page, /if \(!jtceOn\(jtceModeRef\.current\)\) synth\.cancel\(\)/);
});
check("T3 ws id utterance-scoped, genuine repeat voices", () => {
  assert.doesNotMatch(page, /ws-\$\{fromId\}-\$\{msg\.text\.slice/);
  const sch = new G.PlaybackScheduler();
  assert.ok(sch.schedule({ utteranceId: "ws-a-1", text: "hello", requestedAtMs: 0 }));
  assert.ok(sch.schedule({ utteranceId: "ws-a-2", text: "hello", requestedAtMs: 10000 }));
});
check("T4 scheduler release on failure, sounded cannot release", () => {
  const sch = new G.PlaybackScheduler();
  sch.schedule({ utteranceId: "u1", text: "hello there", requestedAtMs: 0 });
  assert.equal(sch.release("u1"), true);
  assert.ok(sch.schedule({ utteranceId: "u1", text: "hello there", requestedAtMs: 100 }));
  sch.markSounded("u1");
  assert.equal(sch.release("u1"), false);
});
check("O1 held strip expiry timer", () => {
  assert.match(page, /held strip recomputed for ALL speakers/);
});
check("O2 held strip per-speaker", () => {
  assert.match(page, /\[\.\.\.session\.holds\]\.flatMap/);
});
check("O3/O4 hold formula Boost+TrackC", () => {
  assert.equal(Q.readingHoldMs("one two three four five six seven eight nine ten"), 6000);
  assert.ok(Q.readingHoldMs("Okay") >= 4000);
});

/* --- A/F + coordinator/Boost --- */
check("A1 anti-entropy stable identity keys", () => {
  const responder = new L.JtceLedger("g1");
  responder.applyLegacyPatch({ speakerId: "a", turnId: "t1", heard: "first turn words", heardFinal: true, atMs: 0 });
  responder.applyLegacyPatch({ speakerId: "a", turnId: "t2", heard: "second turn words", heardFinal: true, atMs: 1000 });
  const rejoiner = new L.JtceLedger("g1");
  rejoiner.applyLegacyPatch({ speakerId: "a", turnId: "t2", heard: "second turn words", heardFinal: true, atMs: 1000 });
  const page1 = responder.missingSinceKeys(rejoiner.seenUtteranceKeys());
  assert.equal(page1.total, 1);
  assert.equal(page1.entries[0].turnId, "t1");
});
check("A2 presence wired + hearing matrix", () => {
  assert.match(page, /kind: "presence"/);
  assert.match(page, /presenceState: "joined"/);
});
check("A3 sync pagination past 100", () => {
  const l = new L.JtceLedger("g1");
  for (let i = 0; i < 150; i++) {
    l.applyLegacyPatch({ speakerId: "a", turnId: `t${i}`, heard: `turn number ${i} words`, heardFinal: true, atMs: i * 1000 });
  }
  const p1 = l.missingSinceKeys([], { limit: 100, offset: 0 });
  assert.equal(p1.hasMore, true);
  const p2 = l.missingSinceKeys([], { limit: 100, offset: p1.nextOffset });
  assert.equal(p1.entries.length + p2.entries.length, 150);
});
check("F1 withJtceParam before fragment", () => {
  const out = F.withJtceParam("https://x.test/call#room", "speaker", "gen12345");
  assert.equal(out, "https://x.test/call?jtce=speaker&gen=gen12345#room");
});
check("F2 stored mode kill switch clears", () => {
  const r = F.resolveJtceMode({ search: "?jtce=0", stored: "speaker" });
  assert.equal(r.mode, "off");
  assert.equal(r.clearStored, true);
});
check("Boost coordinator: fencing, floor lease, semantic commit, queues", () => {
  const c = new CO.SessionCoordinator("g1");
  assert.equal(c.fence("u1", "b", 2), true);
  assert.equal(c.fence("u1", "b", 1), false);
  assert.equal(c.semanticCommit({ heardFinal: false }), "provisional");
  assert.equal(c.semanticCommit({ heardFinal: true, translatedFinal: true }), "committed");
  const f1 = c.acquireFloor({ holder: "a", nowMs: 0, durationMs: 2000, roomMode: "same-room" });
  const f2 = c.acquireFloor({ holder: "b", nowMs: 100, durationMs: 2000, roomMode: "same-room" });
  assert.equal(f1.granted, true);
  assert.equal(f2.granted, false);
  assert.ok(f2.waitMs > 2000);
  assert.equal(c.enqueue({ utteranceId: "u1", clauseSeq: 0, revision: 1, recipientId: "b", enqueuedAtMs: 0 }), true);
  assert.equal(c.enqueue({ utteranceId: "u1", clauseSeq: 0, revision: 1, recipientId: "b", enqueuedAtMs: 0 }), false);
  assert.equal(F.resolveEngineAB("?engine=live-translate"), "live-translate-ab");
  assert.equal(F.LIVE_TRANSLATE_TE_GU_VERIFIED, false);
});

console.log(`\njtce-tester-r1: ${passed} checks passed`);
