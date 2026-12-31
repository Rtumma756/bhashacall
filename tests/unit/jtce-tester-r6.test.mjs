/** JTCE r6 — TESTER-R5 §3 edges + docked-item audit close-out.
 * Actual route handler, mocked providers, page source checks.
 * Synthetic; phone verdict = Rakesh. Latency = mocked model,
 * labelled as such, never phone proof. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-tester-r6");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(ROOT, ".unit-tmp"), { recursive: true });
const tsconfigPath = join(ROOT, ".unit-tmp", "jtce-tester-r6-tsconfig.json");
writeFileSync(tsconfigPath, JSON.stringify({
  compilerOptions: { outDir, module: "commonjs", target: "es2022",
    moduleResolution: "node", skipLibCheck: true, esModuleInterop: true,
    baseUrl: ROOT, paths: { "@/*": ["./*"] }, strict: true },
  files: ["app/api/groq-translate/route.ts",
    "lib/jtce-vnext/speaker.ts", "lib/jtce-vnext/envelope.ts",
    "lib/jtce-vnext/context-engine.ts", "lib/jtce-vnext/leg-pool.ts",
    "lib/jtce-vnext/coordinator.ts", "lib/jtce-vnext/live.ts",
    "lib/jtce-vnext/gates.ts", "lib/jtce-vnext/ledger.ts",
    "lib/jtce-vnext/segmenter.ts", "lib/jtce-vnext/quota-latency.ts",
    "lib/jtce-vnext/room.ts", "lib/jtce-vnext/flag.ts",
    "lib/jtce-vnext/translate-contract.ts",
  ].map((f) => join(ROOT, f)),
}));
execFileSync("npx", ["tsc", "-p", tsconfigPath], { cwd: ROOT, stdio: "pipe" });
const rewrite = (dir) => {
  for (const name of readdirSync(dir)) {
    const f = join(dir, name);
    if (statSync(f).isDirectory()) rewrite(f);
    else if (name.endsWith(".js")) {
      const src = readFileSync(f, "utf8");
      const out = src.replace(/require\("@\/([^"]+)"\)/g, (_m, rest) => {
        let rel = relative(dirname(f), join(outDir, rest));
        if (!rel.startsWith(".")) rel = `./${rel}`;
        return `require(${JSON.stringify(rel)})`;
      });
      if (out !== src) writeFileSync(f, out);
    }
  }
};
rewrite(outDir);
process.env.GEMINI_API_KEY = "test-gemini-key";
process.env.GROQ_API_KEY = "test-groq-key";
process.env.OPENROUTER_API_KEY = "test-or-key";
delete process.env.TRANSLATE_FORCE_GEMINI;
const S = await import(join(outDir, "lib", "jtce-vnext", "speaker.js"));
const CTX = await import(join(outDir, "lib", "jtce-vnext", "context-engine.js"));
const FLAG = await import(join(outDir, "lib", "jtce-vnext", "flag.js"));
const GATES = await import(join(outDir, "lib", "jtce-vnext", "gates.js"));
const TC = await import(join(outDir, "lib", "jtce-vnext", "translate-contract.js"));
const route = await import(join(outDir, "app", "api", "groq-translate", "route.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`ok: ${name}`); };
let providerReply = "{}";
const providerCalls = [];
globalThis.fetch = async (url, init) => {
  providerCalls.push({ url: String(url), body: JSON.parse(init.body) });
  if (String(url).includes("generativelanguage")) {
    return { status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: providerReply }] } }] }) };
  }
  return { status: 200, json: async () => ({ choices: [{ message: { content: providerReply } }] }) };
};
async function pageLeg({ text, from = "en", tos, speakerId }) {
  const body = TC.buildTranslateMultiBody({ text, from, tos, context: [], speakerId });
  const res = await route.POST(new Request("http://test/api/groq-translate", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
  const data = await res.json();
  return { status: res.status, data, parsed: TC.parseTranslateMultiResponse(data, tos) };
}

await check("marker r7", () => {
  assert.match(FLAG.JTCE_SPEAKER_MARKER, /20261230-r14/);
  assert.match(FLAG.JTCE_BUILD_MARKER, /20261230-r14/);
});

// ---- 6 contract E2E first (pool freshness) + 1 meaning ----
await check("contract: 'two hundred and fifty' correct 250 accepted tos=1", async () => {
  providerReply = JSON.stringify({ te: "గేటు 4 దగ్గర 250 రూపాయలు చెల్లించండి" });
  const r = await pageLeg({ text: "Pay two hundred and fifty rupees at gate four",
    tos: ["te"], speakerId: "r6c250" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.match(r.parsed.translations.te, /250/);
});
await check("contract: 'one thousand five hundred' correct 1500 accepted tos=2", async () => {
  providerReply = JSON.stringify({ te: "1500 పెట్టెలు పంపండి", hi: "1500 बक्से भेजो" });
  const r = await pageLeg({ text: "Send one thousand five hundred boxes",
    tos: ["te", "hi"], speakerId: "r6c1500" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.parsed.missing, []);
});
await check("contract: wrong 200 for 250 still rejected (never shown)", async () => {
  providerReply = JSON.stringify({ te: "200 రూపాయలు చెల్లించండి" });
  const r = await pageLeg({ text: "Pay two hundred and fifty rupees",
    tos: ["te"], speakerId: "r6w250" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.te, undefined);
});
await check("contract: wrong 1005 for 1500 still rejected", async () => {
  providerReply = JSON.stringify({ te: "1005 పెట్టెలు పంపండి" });
  const r = await pageLeg({ text: "Send one thousand five hundred boxes",
    tos: ["te"], speakerId: "r6w1500" });
  assert.notEqual(r.status, 200);
  assert.equal(r.parsed.translations.te, undefined);
});
await check("MEAN compounds: and/thousand/lakh/crore/a-hundred/lists", () => {
  const n = (t) => CTX.numbersIn(t);
  assert.deepEqual(n("two hundred and fifty"), ["250"]);
  assert.deepEqual(n("one thousand five hundred"), ["1500"]);
  assert.deepEqual(n("one thousand and five hundred"), ["1500"]);
  assert.deepEqual(n("one thousand five hundred and twenty five"), ["1525"]);
  assert.deepEqual(n("two thousand and twenty five"), ["2025"]);
  assert.deepEqual(n("twenty five hundred"), ["2500"]);
  assert.deepEqual(n("two hundred and fifty thousand"), ["250000"]);
  assert.deepEqual(n("two lakh rupees"), ["200000"]);
  assert.deepEqual(n("one lakh fifty thousand"), ["150000"]);
  assert.deepEqual(n("one crore twenty lakh"), ["12000000"]);
  assert.deepEqual(n("a hundred"), ["100"]);
  assert.deepEqual(n("a thousand"), ["1000"]);
  assert.deepEqual(n("hundred and fifty"), ["150"]);
  assert.deepEqual(n("ten boxes"), ["10"]);
  // lists / multiplicity never merge
  assert.deepEqual(n("fifteen and fifteen"), ["15", "15"]);
  assert.deepEqual(n("two hundred and two hundred"), ["200", "200"]);
  assert.deepEqual(n("fifty thousand and fifty thousand"), ["50000", "50000"]);
  assert.deepEqual(n("gate four and gate five"), ["4", "5"]);
  assert.deepEqual(n("four five hundred"), ["4", "500"]);
  assert.deepEqual(n("fifteen boxes and fifteen bags"), ["15", "15"]);
  // correct accepted, wrong rejected at guard level
  assert.equal(CTX.checkMeaning({ heard: "Pay two lakh rupees",
    sourceLang: "en", targetLang: "te",
    candidate: "200000 రూపాయలు చెల్లించండి" }).ok, true);
  assert.equal(CTX.checkMeaning({ heard: "Pay two lakh rupees",
    sourceLang: "en", targetLang: "te",
    candidate: "200 రూపాయలు చెల్లించండి" }).ok, false);
  assert.equal(CTX.checkMeaning({ heard: "do not pay two hundred and fifty",
    sourceLang: "en", targetLang: "te",
    candidate: "250 చెల్లించవద్దు" }).ok, true);
});

// ---- 2 iOS provisional shake ----
await check("accelerator: interim-after-final rejected iOS, idle rejected, desktop next utterance ok", () => {
  const a = new S.InterimAccelerator({ isIOS: true });
  assert.equal(a.onInterim("before start").publish, false);
  a.requestStart({ fromGesture: true, nowMs: 0 });
  assert.equal(a.onInterim("Deliver fifteen").publish, true);
  a.onFinal();
  const after = a.onInterim("stale shake words");
  assert.equal(after.publish, false);
  assert.equal(after.reason, "interim-after-final");
  // next tap re-arms
  a.requestStart({ fromGesture: true, nowMs: 1000 });
  assert.equal(a.onInterim("next utterance").publish, true);
  const b = new S.InterimAccelerator({ isIOS: false });
  b.requestStart({ fromGesture: false, nowMs: 0 });
  assert.equal(b.onInterim("first").publish, true);
  b.onFinal();
  assert.equal(b.onInterim("second utterance").publish, true);
  b.stop();
  assert.equal(b.onInterim("after stop").publish, false);
});
await check("onset binding: expiry, buffered expiry, clauseSeq advance, clear", () => {
  const bind = new S.InterimOnsetBinding();
  bind.buffer("early words", 0);
  assert.equal(bind.bindOnset("genA:me:1", 1, 1000), "early words");
  assert.deepEqual(bind.current(2000), { id: "genA:me:1", seq: 1, clauseSeq: 0 });
  bind.advanceClause("genA:me:1", 1, 3000);
  assert.equal(bind.current(4000).clauseSeq, 1);
  // stale onset expires (15 s after last advance)
  assert.equal(bind.current(3000 + S.ONSET_BINDING_TTL_MS + 1), null);
  // buffered interim expires in 2.5 s
  const b2 = new S.InterimOnsetBinding();
  b2.buffer("stale first words", 0);
  assert.equal(b2.bindOnset("genA:me:2", 2, S.BUFFERED_INTERIM_TTL_MS + 1), "");
  b2.clear("genA:me:2");
  assert.equal(b2.current(3000), null);
  // page wiring: binding + talk-surface + no clauseSeq:0 interim publish
  assert.match(page, /new InterimOnsetBinding\(\)/);
  assert.match(page, /interimBinding\.advanceClause/);
  assert.match(page, /clauseSeq: bound\.clauseSeq/);
  assert.doesNotMatch(page, /let lastOnset/);
  assert.doesNotMatch(page, /let bufferedInterim/);
});
await check("talk-surface tap: boxes/pill yes, mute/End/toggle/button no", () => {
  const fake = (hits) => ({ closest: (sel) =>
    hits.some((h) => sel.includes(h)) ? {} : null });
  assert.equal(S.isTalkSurfaceTap(fake([".jt-person-box"])), true);
  assert.equal(S.isTalkSurfaceTap(fake([".jtce-marker-pill"])), true);
  assert.equal(S.isTalkSurfaceTap(fake(["button", ".jt-person-box"])), false);
  assert.equal(S.isTalkSurfaceTap(fake(["[data-jtce-no-talk]"])), false);
  assert.equal(S.isTalkSurfaceTap(fake([])), false);
  assert.equal(S.isTalkSurfaceTap(null), false);
  assert.match(page, /isTalkSurfaceTap\(e\.target/);
  assert.match(page, /data-jtce-talk-surface="true"/);
});

// ---- 3 same-room intent cap ----
await check("same-room: forged 1h intent wait capped 15s, own excluded, page validates", () => {
  const reg = new S.SpeakerIntentRegistry(400);
  reg.register({ v: 1, kind: "playback-intent", generation: "genA", from: "p2",
    utteranceId: "genA:p2:1", text: "x", lang: "te",
    startsInMs: 0, estimatedDurationMs: 3_600_000 }, 1000);
  assert.equal(reg.activeUntilMs(1000) - 1000, S.SAME_ROOM_MAX_WAIT_MS);
  assert.equal(S.SAME_ROOM_MAX_WAIT_MS, 15_000);
  const own = new S.SpeakerIntentRegistry(400);
  own.register({ v: 1, kind: "playback-intent", generation: "genA", from: "me",
    utteranceId: "genA:me:1", text: "x", lang: "te",
    startsInMs: 0, estimatedDurationMs: 5000 }, 0);
  assert.equal(own.activeUntilMs(100, { excludeFrom: "me" }), 0);
  assert.ok(own.activeUntilMs(100) > 0); // echo registry still sees it
  // validator rejects >60s / wrong sender / foreign generation
  const bad = { v: 1, kind: "playback-intent", generation: "genA", from: "p2",
    utteranceId: "genA:p2:1", text: "x", lang: "te",
    startsInMs: 0, estimatedDurationMs: 3_600_000 };
  assert.equal(S.validateSpeakerEnvelope(bad,
    { generation: "genA", senderId: "p2" }).ok, false);
  assert.equal(S.validateSpeakerEnvelope({ ...bad, estimatedDurationMs: 2000 },
    { generation: "genA", senderId: "p3" }).ok, false);
  assert.equal(S.validateSpeakerEnvelope({ ...bad, estimatedDurationMs: 2000 },
    { generation: "genB", senderId: "p2" }).ok, false);
  assert.match(page, /validateSpeakerEnvelope\(env, \{\s*generation: session\.generation, senderId,/);
  assert.match(page, /excludeFrom: myPeerIdRef\.current/);
});

// ---- 4 cleared-cap gate ----
await check("cleared-cap: interim/interim-clear/retract/final gated like clause", () => {
  for (const kind of ["clause", "interim", "interim-clear", "retract", "utterance-final"]) {
    assert.equal(S.shouldDropClearedCapEnvelope(
      { kind, participantId: "p2", myId: "me", peerState: "cleared" }), true, kind);
    assert.equal(S.shouldDropClearedCapEnvelope(
      { kind, participantId: "p2", myId: "me", peerState: "unknown" }), false, kind);
    assert.equal(S.shouldDropClearedCapEnvelope(
      { kind, participantId: "p2", myId: "me", peerState: "speaker" }), false, kind);
    assert.equal(S.shouldDropClearedCapEnvelope(
      { kind, participantId: "me", myId: "me", peerState: "cleared" }), false, kind);
  }
  for (const kind of ["receipt", "playback-intent", "sync-request"]) {
    assert.equal(S.shouldDropClearedCapEnvelope(
      { kind, participantId: "p2", myId: "me", peerState: "cleared" }), false, kind);
  }
  assert.match(page, /shouldDropClearedCapEnvelope\(\{/);
  assert.doesNotMatch(page, /env\.kind === "clause" &&\s*env\.participantId !== myPeerIdRef/);
});

// ---- 5 latency ----
await check("hedgedRace: fast primary no hedge spend, slow hedge wins, failure immediate, all-fail rejects", async () => {
  const sleep = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
  let secondStarted = 0;
  const fast = await S.hedgedRace([
    () => sleep(5, "primary"),
    () => { secondStarted++; return sleep(5, "second"); },
  ], { hedgeMs: 50 });
  assert.equal(fast.value, "primary");
  assert.equal(secondStarted, 0);
  let loserAborted = false;
  const slow = await S.hedgedRace([
    (sig) => { sig.addEventListener("abort", () => { loserAborted = true; });
      return sleep(200, "slow-primary"); },
    () => sleep(5, "hedge"),
  ], { hedgeMs: 20 });
  assert.equal(slow.value, "hedge");
  assert.equal(loserAborted, true);
  const failFirst = await S.hedgedRace([
    () => Promise.reject(new Error("429")),
    () => sleep(5, "fallback"),
  ], { hedgeMs: 10_000 });
  assert.equal(failFirst.value, "fallback");
  await assert.rejects(S.hedgedRace([
    () => Promise.reject(new Error("a")),
    () => Promise.reject(new Error("b")),
  ], { hedgeMs: 5 }), /b/);
  assert.match(page, /hedgedRace\(starters, \{ hedgeMs: 900 \}\)/);
});
await check("retry delays: transient fast, quota/disagree slow, pending first 2s", () => {
  assert.equal(S.heldRetryDelayMs("asr-failed:leg-timeout:2500", 0), 1200);
  assert.equal(S.heldRetryDelayMs("second-leg-failed", 1), 2400);
  assert.equal(S.heldRetryDelayMs("asr-failed:asr-429:gemini", 0), 4000);
  assert.equal(S.heldRetryDelayMs("second-leg-disagrees", 0), 4000);
  assert.equal(S.heldRetryDelayMs("awaiting-corroboration", 2), 16000);
  assert.equal(S.pendingRetryDelayMs(1), 2000);
  assert.equal(S.pendingRetryDelayMs(2), 4000);
  assert.equal(S.pendingRetryDelayMs(6), 16000);
  assert.match(page, /pendingRetryDelayMs\(attempt\)/);
  assert.match(page, /retryHeld\(\)\.catch/);
});
await check("latency mocked model p50/p95: caption hedge, held recovery, voice cap", () => {
  // Deterministic seeded model of assumed legs (NOT phone):
  // primary ASR mostly 600-900ms, 20% slow tail 1500-2600;
  // alternate 700-1100; translate 600-1000, 10% 1800 tail.
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pct = (arr, q) => [...arr].sort((a, b) => a - b)[Math.floor(q * arr.length)];
  const seqCap = [], hedgeCap = [], heldOld = [], heldNew = [], voiceOld = [], voiceNew = [];
  for (let i = 0; i < 2000; i++) {
    const primary = rnd() < 0.8 ? 600 + rnd() * 300 : 1500 + rnd() * 1100;
    const alt = 700 + rnd() * 400;
    const translate = rnd() < 0.9 ? 600 + rnd() * 400 : 1800;
    seqCap.push((primary > 2500 ? 2500 + alt : primary) + translate);
    hedgeCap.push(Math.min(primary, 900 + alt) + translate);
    heldOld.push(4000 + rnd() * 4000); // 4s backoff + 4s tick phase
    heldNew.push(1300); // 1.2s due + scheduled 1.3s timer
    const intent = rnd() < 0.05 ? 3_600_000 : 1000 + rnd() * 6000;
    voiceOld.push(intent);
    voiceNew.push(Math.min(intent, S.SAME_ROOM_MAX_WAIT_MS));
  }
  const line = (name, a, b) =>
    `${name} p50 ${Math.round(pct(a, 0.5))}->${Math.round(pct(b, 0.5))}ms ` +
    `p95 ${Math.round(pct(a, 0.95))}->${Math.round(pct(b, 0.95))}ms`;
  console.log("LATENCY-MOCKED " + [
    line("caption", seqCap, hedgeCap),
    line("held-recovery-start", heldOld, heldNew),
    line("same-room-voice-wait", voiceOld, voiceNew),
  ].join(" · "));
  assert.ok(pct(hedgeCap, 0.95) < pct(seqCap, 0.95));
  assert.ok(pct(hedgeCap, 0.5) <= pct(seqCap, 0.5) + 1);
  assert.ok(pct(heldNew, 0.95) < pct(heldOld, 0.95) / 3);
  assert.ok(pct(voiceNew, 0.95) <= S.SAME_ROOM_MAX_WAIT_MS);
});

// ---- docked-item audit close-outs ----
await check("retryAfter per-clause: hint floors own clause only", async () => {
  const mk = (translateMulti) => new S.SpeakerCapture({
    generation: "genA", participantId: "p-en", speakerLang: "en",
    targetLangs: ["te"], transport: { broadcast: () => {} },
    asr: async () => ({ text: "Meet at the gate", lang: "en", confidence: 0.92 }),
    translate: async () => ({ text: "x" }), translateMulti,
    now: () => 5000 });
  const ev = (seq) => ({ type: "clause", id: `genA:p-en:${seq}`, seq,
    clauseSeq: 0, onsetMs: 0, clauseStartMs: 0, clauseEndMs: 1000,
    evidence: { voicedMs: 900, meanRms: 0.02 } });
  const cap = mk(async () => {
    throw Object.assign(new Error("translate-multi 502"), { retryAfterMs: 30000 });
  });
  await cap.handleClause(ev(1), "wav", { kind: "own-mic", participantId: "p-en" });
  assert.equal(cap.retryAfterFor("genA:p-en:1#0"), 30000);
  assert.equal(cap.retryAfterFor("genA:p-en:2#0"), 0);
  assert.doesNotMatch(page, /jtceRetryAfterRef/);
  assert.match(page, /capture\.retryAfterFor/);
});
await check("stored-speaker: plain link legacy, room/gen join keeps mode", () => {
  assert.equal(FLAG.resolveJtceMode({ search: "", stored: "speaker" }).mode, "off");
  assert.equal(FLAG.resolveJtceMode({ search: "?room=abc123", stored: "speaker" }).mode, "speaker");
  assert.equal(FLAG.resolveJtceMode({ search: "?gen=abc12345", stored: "speaker" }).mode, "speaker");
  assert.equal(FLAG.resolveJtceMode({ search: "?jtce=speaker", stored: null }).mode, "speaker");
  assert.equal(FLAG.resolveJtceMode({ search: "?jtce=0&room=abc123", stored: "speaker" }).mode, "off");
});
await check("quota aggregate: per-phone caps sum <= room cap (server pool is backstop)", () => {
  for (const participants of [1, 2, 3, 4]) {
    const cap = new S.SpeakerCapture({
      generation: "genA", participantId: "p", speakerLang: "en",
      targetLangs: ["te"], transport: { broadcast: () => {} },
      asr: async () => ({ text: "x" }), translate: async () => ({ text: "y" }) });
    cap.setParticipants(participants);
    assert.ok(cap.translateCapPerMinute * participants <= 12,
      `${participants} phones x ${cap.translateCapPerMinute} > 12`);
  }
});
await check("HALL-b bound: stock phrase + second-leg disagree held, never committed", async () => {
  const sent = [];
  const cap = new S.SpeakerCapture({
    generation: "genA", participantId: "p-en", speakerLang: "en",
    targetLangs: ["te"], transport: { broadcast: (e) => sent.push(e) },
    asr: async () => ({ text: "Thank you for watching", lang: "en", confidence: 0.95 }),
    secondLegAsr: async () => ({ text: "Gate three please", lang: "en", confidence: 0.9 }),
    translate: async () => ({ text: "x" }),
    translateMulti: async () => ({ translations: { te: "x" } }),
    now: () => 5000 });
  const r = await cap.handleClause(
    { type: "clause", id: "genA:p-en:1", seq: 1, clauseSeq: 0,
      onsetMs: 0, clauseStartMs: 0, clauseEndMs: 1000,
      evidence: { voicedMs: 900, meanRms: 0.05 } },
    "wav", { kind: "own-mic", participantId: "p-en" });
  assert.equal(r.action, "hold");
  assert.equal(sent.filter((e) => e.kind === "clause").length, 0);
});
await check("NLMS module proven, not claimed live; Live Translate not in committed path", () => {
  assert.equal(typeof GATES.NlmsCanceller, "function");
  assert.doesNotMatch(page, /NlmsCanceller|NLMS/);
  // Engine A/B is label-only: page pills and retains Gemini
  // primary; no live-translate leg serves a clause.
  assert.match(page, /Live Translate A\/B requested — TE\/GU unverified, Gemini primary retained/);
  assert.equal(FLAG.LIVE_TRANSLATE_TE_GU_VERIFIED, false);
});
console.log(`jtce-tester-r6: ${passed} checks passed`);
