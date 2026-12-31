/** JTCE Option A — TESTER-R3 §5 items 1–3 regression.
 * Bounded defect pass: (1) translate contract tos=1 + partial
 * + page↔route E2E driving the ACTUAL route handler with
 * mocked providers and the page's exact leg shapes (shared
 * translate-contract helper the page imports); (2) mixed-mode
 * peer-cap gating / roster cap ends engines / cap staleness /
 * no speaker1 before worklet proven; (3) ASR abort honoured,
 * held retain-audio bounded retry/expiry pill, retry failure
 * never erases shown translation, interim stale/clear.
 * §5 items 4–7 are NOT covered here (named residuals).
 * Synthetic only; phone proof remains Rakesh-only. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-tester-r3");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(ROOT, ".unit-tmp"), { recursive: true });
const tsconfigPath = join(ROOT, ".unit-tmp", "jtce-tester-r3-tsconfig.json");
writeFileSync(tsconfigPath, JSON.stringify({
  compilerOptions: {
    outDir, module: "commonjs", target: "es2022",
    moduleResolution: "node", skipLibCheck: true, esModuleInterop: true,
    baseUrl: ROOT, paths: { "@/*": ["./*"] }, strict: true,
  },
  files: [
    "app/api/groq-translate/route.ts",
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
// Rewrite "@/..." requires in compiled JS to relative paths so
// node can load the actual route handler + its real deps.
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
process.env.OPENROUTER_API_KEY = "test-ernie-key";
delete process.env.TRANSLATE_FORCE_GEMINI;

const S = await import(join(outDir, "lib", "jtce-vnext", "speaker.js"));
const LIVE = await import(join(outDir, "lib", "jtce-vnext", "live.js"));
const TC = await import(join(outDir, "lib", "jtce-vnext", "translate-contract.js"));
const route = await import(join(outDir, "app", "api", "groq-translate", "route.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`ok: ${name}`); };

/** Mocked providers: scripted reply text, real provider shapes. */
let providerReply = "{}";
const providerCalls = [];
globalThis.fetch = async (url, init) => {
  providerCalls.push({ url: String(url), body: JSON.parse(init.body) });
  if (String(url).includes("generativelanguage")) {
    return { status: 200, json: async () => ({
      candidates: [{ content: { parts: [{ text: providerReply }] } }],
    }) };
  }
  return { status: 200, json: async () => ({
    choices: [{ message: { content: providerReply } }],
  }) };
};
/** Drive the actual route handler with the page's exact body. */
async function pageLeg({ text, from, tos, speakerId = "p-en" }) {
  const body = TC.buildTranslateMultiBody({
    text, from, tos, context: [], speakerId,
  });
  const res = await route.POST(new Request("http://test/api/groq-translate", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
  const data = await res.json();
  return { status: res.status, data, parsed: TC.parseTranslateMultiResponse(data, tos) };
}

const clauseEv = (over = {}) => ({
  type: "clause", id: "genA:p-en:1", seq: 1, clauseSeq: 0, onsetMs: 0,
  clauseStartMs: 0, clauseEndMs: 1000,
  evidence: { voicedMs: 900, meanRms: 0.02 }, ...over,
});
const ownMic = { kind: "own-mic", participantId: "p-en" };
function makeCapture(over = {}) {
  const all = [];
  const capture = new S.SpeakerCapture({
    generation: "genA", participantId: "p-en", speakerLang: "en",
    targetLangs: ["te"],
    transport: { broadcast: (e) => all.push(e) },
    asr: async () => ({ text: "Meet at the gate", lang: "en", confidence: 0.92 }),
    translate: async () => ({ text: "గేటు దగ్గర కలవండి" }),
    now: () => 5000, ...over,
  });
  return { capture, all, clauses: () => all.filter((e) => e.kind === "clause") };
}

// ---- §5.1 translate contract ----
await check("QUOTA-g tos=1 (2-person) returns translations map", async () => {
  providerReply = JSON.stringify({ te: "గేటు దగ్గర కలవండి" });
  const { status, data, parsed } = await pageLeg({
    text: "Meet at the gate", from: "en", tos: ["te"], speakerId: "s1",
  });
  assert.equal(status, 200);
  assert.equal(data.translations.te, "గేటు దగ్గర కలవండి");
  assert.equal(parsed.translations.te, "గేటు దగ్గర కలవండి");
  assert.deepEqual(parsed.missing, []);
});
await check("QUOTA-g tos=2 (3-person) returns both langs", async () => {
  providerReply = JSON.stringify({ te: "గేటు దగ్గర కలవండి", hi: "गेट पर मिलो" });
  const { status, parsed } = await pageLeg({
    text: "Meet at the gate", from: "en", tos: ["te", "hi"], speakerId: "s2",
  });
  assert.equal(status, 200);
  assert.equal(parsed.translations.te, "గేటు దగ్గర కలవండి");
  assert.equal(parsed.translations.hi, "गेट पर मिलो");
  assert.deepEqual(parsed.missing, []);
});
await check("QUOTA-h multi partial: missing lang named, present lang usable", async () => {
  providerReply = JSON.stringify({ te: "గేటు దగ్గర కలవండి" });
  const { status, data, parsed } = await pageLeg({
    text: "Meet at the gate", from: "en", tos: ["te", "hi"], speakerId: "s3",
  });
  assert.equal(status, 200);
  assert.deepEqual(data.missing, ["hi"]);
  assert.equal(parsed.translations.te, "గేటు దగ్గర కలవండి");
  assert.deepEqual(parsed.missing, ["hi"]);
});
await check("QUOTA-h meaning-failed lang drops to missing, other lang survives", async () => {
  providerReply = JSON.stringify({ te: "గేటు దగ్గర కలవండి", hi: "गेट 99 पर मिलो" });
  const { status, parsed } = await pageLeg({
    text: "Meet at the gate", from: "en", tos: ["te", "hi"], speakerId: "s4",
  });
  assert.equal(status, 200);
  assert.equal(parsed.translations.te, "గేటు దగ్గర కలవండి");
  assert.deepEqual(parsed.missing, ["hi"]);
});
await check("page↔route E2E: capture clause ready at tos=1 via actual handler", async () => {
  providerReply = JSON.stringify({ te: "గేటు దగ్గర కలవండి" });
  const { capture, clauses } = makeCapture({
    translateMulti: async ({ text, from, tos }) => {
      const { parsed } = await pageLeg({ text, from, tos, speakerId: "s5" });
      return { translations: parsed.translations, servedBy: parsed.servedBy };
    },
  });
  const r = await capture.handleClause(clauseEv(), "wav", ownMic);
  assert.equal(r.envelope.translationState, "ready");
  assert.equal(r.envelope.translations.te, "గేటు దగ్గర కలవండి");
  assert.equal(clauses().length, 1);
});
await check("legacy single shape {translated} still parses to tos[0]", () => {
  const parsed = TC.parseTranslateMultiResponse(
    { translated: "గేటు దగ్గర కలవండి", via: "groq" }, ["te"]);
  assert.equal(parsed.translations.te, "గేటు దగ్గర కలవండి");
  assert.equal(parsed.servedBy, "groq");
});
await check("page leg uses shared contract helper (no drift copy)", () => {
  assert.match(page, /buildTranslateMultiBody\(\{/);
  assert.match(page, /parseTranslateMultiResponse\(data, tos\)/);
});

// ---- §5.2 mixed-mode gating ----
await check("SRC-f delayed speaker1 after clear does not re-suppress", () => {
  const s = new LIVE.JtceCallSession({ generation: "genA", nowMs: 0 });
  assert.equal(s.notePeerCaps("p", ["speaker1"], { seq: 2, epoch: "e1" }), true);
  assert.equal(s.peerIsSpeakerOwned("p"), true);
  assert.equal(s.notePeerCaps("p", [], { seq: 3, epoch: "e1" }), true);
  assert.equal(s.peerIsSpeakerOwned("p"), false);
  // Delayed seq-2 speaker1 hello/roster arrives after the clear.
  assert.equal(s.notePeerCaps("p", ["speaker1"], { seq: 2, epoch: "e1" }), false);
  assert.equal(s.peerIsSpeakerOwned("p"), false);
  // Delayed clear after a fresh speaker1 likewise cannot rewind.
  assert.equal(s.notePeerCaps("p", ["speaker1"], { seq: 4, epoch: "e1" }), true);
  assert.equal(s.notePeerCaps("p", [], { seq: 3, epoch: "e1" }), false);
  assert.equal(s.peerIsSpeakerOwned("p"), true);
});
await check("SRC-f new epoch accepted, retired epoch rejected", () => {
  const s = new LIVE.JtceCallSession({ generation: "genA", nowMs: 0 });
  s.notePeerCaps("p", ["speaker1"], { seq: 5, epoch: "e1" });
  assert.equal(s.notePeerCaps("p", [], { seq: 1, epoch: "e2" }), true);
  assert.equal(s.peerIsSpeakerOwned("p"), false);
  assert.equal(s.notePeerCaps("p", ["speaker1"], { seq: 9, epoch: "e1" }), false);
  assert.equal(s.peerIsSpeakerOwned("p"), false);
});
await check("SRC-d legacy roster absent caps never clears hello caps", () => {
  const s = new LIVE.JtceCallSession({ generation: "genA", nowMs: 0 });
  s.notePeerCaps("p", ["speaker1"], { seq: 2, epoch: "e1" });
  assert.equal(s.notePeerCaps("p", undefined), false);
  assert.equal(s.peerIsSpeakerOwned("p"), true);
  assert.equal(s.notePeerCaps("p", []), false); // unstamped vs stamped
  assert.equal(s.peerIsSpeakerOwned("p"), true);
});
await check("SRC-c suppression+envelope keyed on peer cap, any JTCE mode", () => {
  assert.ok(!/jtceModeRef\.current === "speaker" &&\s*\n?\s*jtceSessionRef\.current\?\.peerIsSpeakerOwned/.test(page));
  assert.match(page, /if \(!jtceOn\(jtceModeRef\.current\)\) return;\s*\n\s*const session = jtceSession\(\);/);
  assert.match(page, /jtceNegotiateGenerationRef\.current\(envGen, true\);[\s\S]{0,200}const transport = envelopeTransportRef\.current;/);
});
await check("SRC-e roster cap arrival ends engines (maybeStart both ways)", () => {
  const roster = page.slice(page.indexOf("host-relayed speaker1 caps"),
    page.indexOf("host-relayed speaker1 caps") + 900);
  assert.match(roster, /maybeStartTranslatorForRef\.current\(peer\.id\)/);
  assert.ok(!roster.includes('!peer.jtceCaps?.includes("speaker1")'));
});
await check("CAP-c speaker1 only after worklet proven (first PCM frame)", () => {
  assert.match(page, /const jtceCaptureFailedRef = useRef\(true\)/);
  assert.match(page, /workletProvenRef\.current = true;\s*\n\s*workletAnnouncedDown = false;\s*\n\s*announceCaps\(true\)/);
  assert.ok(!page.includes("Recovered capture re-announces speaker1"));
});
await check("CAP-d worklet ctor retry bounded, announce once", () => {
  assert.match(page, /workletCtorFailures >= 3/);
  assert.match(page, /source\?\.disconnect\(\)/);
});

// ---- §5.3 leg survival ----
await check("LEG-b combineAbortSignals honours module signal + timeout", async () => {
  const ctl = new AbortController();
  const a = S.combineAbortSignals([ctl.signal], 60_000);
  assert.equal(a.signal.aborted, false);
  ctl.abort();
  assert.equal(a.signal.aborted, true);
  a.cleanup();
  const b = S.combineAbortSignals([undefined], 10);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(b.signal.aborted, true);
  b.cleanup();
});
await check("LEG-b page ASR leg checks abort between legs, no orphan", () => {
  assert.match(page, /if \(input\.signal\?\.aborted\) throw new Error\("asr-aborted"\)/);
  assert.match(page, /combineAbortSignals\(\s*\[input\.signal, hedgeSignal\], ASR_LEG_TIMEOUT_MS\)/); // r6 hedge
});
await check("LEG-b module deadline aborts ASR leg signal, clause held", async () => {
  let sawAbort = false;
  const { capture } = makeCapture({
    participantId: "p-en",
    asr: ({ signal }) => new Promise((_res, rej) => {
      signal.addEventListener("abort", () => {
        sawAbort = true; rej(new Error("aborted"));
      });
    }),
    asrTimeoutMs: 20,
  });
  const r = await capture.handleClause(clauseEv(), "wav", ownMic);
  assert.equal(r.action, "hold");
  assert.equal(sawAbort, true);
  assert.equal(capture.heldSnapshot()[0].hasAudio, true);
});
await check("LEG-d second-leg-disagrees retains audio, bounded retry recovers", async () => {
  let agree = false;
  const { capture, clauses } = makeCapture({
    asr: async () => ({ text: "Thank you", lang: "en", confidence: 0.9 }),
    secondLegAsr: async () => ({ text: agree ? "Thank you" : "something else entirely" }),
  });
  const r = await capture.handleClause(clauseEv(), "wav", ownMic);
  assert.equal(r.action, "hold");
  assert.equal(capture.heldSnapshot()[0].hasAudio, true);
  assert.equal(capture.heldSnapshot()[0].reason, "second-leg-disagrees");
  assert.equal(await capture.retryHeld(5000), 0); // not due (backoff)
  agree = true;
  assert.equal(await capture.retryHeld(9001), 1);
  assert.equal(clauses().length, 1);
  assert.equal(capture.heldCount, 0);
});
await check("LEG-d/e held expiry: interim clears, pill event, no quota burn", async () => {
  const events = [];
  const { capture, all } = makeCapture({
    asr: async () => { throw new Error("down"); },
    onHeldEvent: (e) => events.push(e),
    heldExpiryMs: 10_000,
  });
  await capture.handleClause(clauseEv(), "wav", ownMic);
  assert.equal(capture.heldCount, 1);
  // Attempts exhaust via due retries that keep holding.
  let now = 5000;
  for (let i = 0; i < 6; i++) { now += 40_000; await capture.retryHeld(now); }
  assert.equal(capture.heldCount, 0);
  assert.ok(events.some((e) => e.type === "expired"));
  assert.ok(all.some((e) => e.kind === "interim-clear" && e.reason === "held-expired"));
  assert.equal(await capture.retryHeld(now + 40_000), 0);
});
await check("LEG-f receiver: empty/missing/non-prefix partial never erases shown", () => {
  const l = new S.ReceiverLedger({ generation: "genA", participantId: "p-te", myLang: "te" });
  const env = (over = {}) => S.createClauseEnvelope({
    generation: "genA", participantId: "p-en", seq: 1, clauseSeq: 0,
    speakerLang: "en", heard: "Meet at gate fifteen tomorrow",
    translations: { te: "రేపు పదిహేను గేటు దగ్గర కలవండి" },
    translationState: "partial",
    onsetAtMs: 0, clauseStartMs: 0, clauseEndMs: 1000, committedAtMs: 1500,
    ...over,
  });
  l.apply(env(), "p-en", 1);
  const v2 = l.apply(env({ revision: 2, translations: {}, translationState: "delayed" }), "p-en", 2);
  assert.equal(v2.envelope.translations.te, "రేపు పదిహేను గేటు దగ్గర కలవండి");
  const v3 = l.apply(env({ revision: 3, translations: { te: "కలవండి" }, translationState: "partial" }), "p-en", 3);
  assert.equal(v3.envelope.translations.te, "రేపు పదిహేను గేటు దగ్గర కలవండి");
  // Ready correction may still replace with shorter text.
  const v4 = l.apply(env({ revision: 4, translations: { te: "గేటు దగ్గర కలవండి" }, translationState: "ready" }), "p-en", 4);
  assert.equal(v4.envelope.translations.te, "గేటు దగ్గర కలవండి");
});
await check("LEG-f capture retry failure keeps shown partial, fills missing only", async () => {
  let mode = "partial";
  const { capture, clauses } = makeCapture({
    targetLangs: ["te", "hi"],
    translateMulti: async () => {
      if (mode === "fail") throw new Error("down");
      if (mode === "partial") return { translations: { te: "గేటు దగ్గర కలవండి" } };
      return { translations: { te: "వేరే వాక్యం ఇది", hi: "गेट पर मिलो" } };
    },
  });
  const r1 = await capture.handleClause(clauseEv(), "wav", ownMic);
  assert.equal(r1.envelope.translationState, "partial");
  mode = "fail";
  await capture.retryPending();
  const failed = clauses().at(-1);
  assert.equal(failed.translationState, "partial");
  assert.equal(failed.translations.te, "గేటు దగ్గర కలవండి");
  mode = "full";
  await capture.retryPending();
  const ready = clauses().at(-1);
  assert.equal(ready.translationState, "ready");
  assert.equal(ready.translations.te, "గేటు దగ్గర కలవండి"); // not re-worded
  assert.equal(ready.translations.hi, "गेट पर मिलो");
});
await check("PROV-b interimSeq advances onset→clause-cut (never stale reuse)", async () => {
  const { capture, all } = makeCapture();
  capture.publishInterim({ id: "genA:p-en:1", seq: 1, clauseSeq: 0, interimSeq: 1, heard: "…" });
  await capture.handleClause(clauseEv(), "wav", ownMic);
  const seqs = all.filter((e) => e.kind === "interim").map((e) => e.interimSeq);
  assert.deepEqual(seqs, [1, 2]);
  const l = new S.ReceiverLedger({ generation: "genA", participantId: "p-te", myLang: "te" });
  for (const e of all.filter((x) => x.kind === "interim")) {
    assert.equal(l.apply(e, "p-en").action, "commit");
  }
});
await check("PROV-c reject/echo clears interim row at receiver", async () => {
  const { capture, all } = makeCapture({
    asr: async () => ({ text: "గేటు దగ్గర కలవండి", lang: "en", confidence: 0.9 }),
    echoCheck: () => ({ suppress: true, reason: "played" }),
  });
  const r = await capture.handleClause(clauseEv(), "wav", ownMic);
  assert.equal(r.action, "reject");
  assert.ok(all.some((e) => e.kind === "interim-clear" && e.reason === "echo"));
  const l = new S.ReceiverLedger({ generation: "genA", participantId: "p-te", myLang: "te" });
  for (const e of all) l.apply(e, "p-en");
  assert.equal(l.interimCount, 0);
});
await check("pending retry bounded with pill event", async () => {
  const events = [];
  let nowMs = 5000;
  const { capture } = makeCapture({
    targetLangs: ["te", "hi"],
    translateMulti: async () => ({ translations: { te: "గేటు దగ్గర కలవండి" } }),
    onHeldEvent: (e) => events.push(e),
    now: () => nowMs,
  });
  await capture.handleClause(clauseEv(), "wav", ownMic);
  // R13 D6: attempts are not burned while the quota window
  // is closed; advancing past the window lets them burn
  // and the bounded expiry + pill still fire.
  for (let i = 0; i < 10; i++) { nowMs += 61_000; await capture.retryPending(); }
  assert.equal(capture.pendingRetryCount, 0);
  assert.ok(events.some((e) => e.type === "pending-expired"));
});
await check("marker r4", async () => {
  const FLAG = await import(join(outDir, "lib", "jtce-vnext", "flag.js"));
  assert.match(FLAG.JTCE_SPEAKER_MARKER, /20261230-r15/);
});

console.log(`jtce-tester-r3: ${passed} checks passed`);
