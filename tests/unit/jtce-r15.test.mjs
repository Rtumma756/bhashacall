/** JTCE r15 guards — TESTER-R14 NOT READY + TESTER-R13
 * residuals. Behavioral (compiled modules driven with fresh
 * cases), not regex-only. Synthetic only; physical verdict
 * ~30% unchanged, Rakesh realtime verdict still gates. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-r15");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/jtce-vnext/speaker.ts", "lib/jtce-vnext/context-engine.ts",
  "lib/jtce-vnext/flag.ts", "lib/jtce-vnext/live.ts",
  "lib/translate-chain.ts", "lib/peer.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"],
  { cwd: ROOT, stdio: "pipe" });
const S = await import(join(outDir, "jtce-vnext/speaker.js"));
const CE = await import(join(outDir, "jtce-vnext/context-engine.js"));
const FLAG = await import(join(outDir, "jtce-vnext/flag.js"));
const LIVE = await import(join(outDir, "jtce-vnext/live.js"));
const TC = await import(join(outDir, "translate-chain.js"));
const PEER = await import(join(outDir, "peer.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
let n = 0;
const check = (name, fn) => { fn(); n++; console.log("ok", name); };
const acheck = async (name, fn) => { await fn(); n++; console.log("ok", name); };
const cm = (heard, sl, tl, candidate) =>
  CE.checkMeaning({ heard, sourceLang: sl, targetLang: tl, candidate });

check("marker r15", () => {
  assert.match(FLAG.JTCE_SPEAKER_MARKER, /20261230-r15/);
  assert.match(FLAG.JTCE_BUILD_MARKER, /20261230-r15/);
});

// TESTER-R14 HIGH dead pill: en-en targets + same-language room.
check("same-language EN-EN actually fires (both phones)", () => {
  assert.deepEqual(S.filterTargetLangs(["en"], "en"), []);
  assert.equal(S.isSameLanguageRoom(["en"], "en"), true);
  assert.equal(S.isSameLanguageRoom(["te"], "en"), false);
  assert.equal(S.isSameLanguageRoom([null], "en"), false);
  assert.equal(S.isSameLanguageRoom(["en", "te"], "en"), false);
  assert.deepEqual(S.filterTargetLangs(["en", "te", "te"], "en"), ["te"]);
  // page wiring uses the helper, not the dead length test
  assert.match(page, /isSameLanguageRoom\(peerLangs\(\)/);
  assert.doesNotMatch(page, /targetLangs\(\)\.length === 0/);
});

// Generation convergence not data-channel-only.
check("roster carries generation; guest adopts host gen", () => {
  const roster = { type: "roster", v: 1, host: "bc-x",
    jtceGeneration: "hostgen1",
    peers: [{ id: "bc-x", lang: "en" }, { id: "g1", lang: "te" }] };
  assert.equal(PEER.isRosterMessage(roster), true);
  assert.equal(PEER.isRosterMessage({ ...roster, jtceGeneration: 42 }), false);
  const guest = new LIVE.JtceCallSession({ nowMs: 0 });
  const before = guest.generation;
  assert.notEqual(before, "hostgen1");
  assert.equal(guest.negotiateGeneration("hostgen1",
    { authoritative: true }), "adopted");
  assert.equal(guest.generation, "hostgen1");
  // guest placeholder never moves anyone (non-authoritative)
  const host = new LIVE.JtceCallSession(
    { generation: "hostgen1", nowMs: 0 });
  assert.equal(host.negotiateGeneration("guestplaceholder",
    { authoritative: false }), "ignored");
  assert.equal(host.generation, "hostgen1");
  // wiring: roster + media metadata + envelope fallback paths
  assert.match(page, /jtceGeneration: jtceSessionRef\.current\.generation/);
  assert.match(page, /jtceEnvelope: obj/);
  assert.match(page, /meta\.jtceEnvelope && isJtceEnvelopeMessage/);
  assert.match(page, /jtceNegotiateGenerationRef\.current\(\s*meta\.jtceGeneration/);
});

// Server deadlines align client; reroute budget.
check("deadline constants align server <= client", () => {
  assert.ok(TC.TRANSLATE_CHAIN_BUDGET_MS <= S.TRANSLATE_LEG_TIMEOUT_MS);
  assert.ok(TC.TRANSCRIBE_UPSTREAM_TIMEOUT_MS < S.ASR_LEG_TIMEOUT_MS);
  assert.ok(TC.TRANSCRIBE_UPSTREAM_TIMEOUT_MS >= 5000);
  // first of 3 legs reserves for later legs; last gets remainder
  assert.equal(TC.planLegTimeoutMs(
    { remainingMs: 7500, legsAfter: 2 }), 4500);
  assert.equal(TC.planLegTimeoutMs(
    { remainingMs: 3000, legsAfter: 0 }), 3000);
  assert.equal(TC.planLegTimeoutMs(
    { remainingMs: 300, legsAfter: 2 }), 0);
});

await acheck("translate chain total <= budget, slow leg lands", async () => {
  // Groq 429 fast, ERNIE slow-but-inside-budget succeeds:
  // total elapsed must stay within the (scaled) budget.
  const budget = 600;
  const fetchFn = async (url) => {
    if (String(url).includes("groq")) {
      return { status: 429, json: async () => ({}) };
    }
    await new Promise((r) => setTimeout(r, 300));
    return { status: 200, json: async () => ({
      choices: [{ message: { content: "సరే" } }] }) };
  };
  const t0 = Date.now();
  const res = await TC.translateWithFallback({
    systemPrompt: "x", userText: "ok", groqKey: "k",
    openRouterKey: "k", geminiKey: null,
    totalBudgetMs: budget, fetchFn,
  });
  assert.equal(res.ok, true);
  assert.equal(res.via, "ernie");
  assert.ok(Date.now() - t0 <= budget + 150,
    `elapsed ${Date.now() - t0} > budget ${budget}`);
});

await acheck("reroute never starts a leg past the budget", async () => {
  // Every leg hangs: chain must stop inside total budget and
  // not burn a third leg start after the deadline.
  const budget = 450;
  let starts = 0;
  const fetchFn = async () => {
    starts++;
    await new Promise((r) => setTimeout(r, 5000));
    return { status: 200, json: async () => ({
      choices: [{ message: { content: "late" } }] }) };
  };
  const t0 = Date.now();
  const res = await TC.translateWithFallback({
    systemPrompt: "x", userText: "ok", groqKey: "k",
    openRouterKey: "k", geminiKey: "k",
    totalBudgetMs: budget, fetchFn,
  });
  assert.equal(res.ok, false);
  assert.ok(Date.now() - t0 <= budget + 200,
    `elapsed ${Date.now() - t0} > budget ${budget}`);
  assert.ok(starts <= 3, `starts ${starts}`);
});

// 400: no held retry burn, terminal reject.
await acheck("ASR 400 terminal: no held retry, interim cleared", async () => {
  let asrCalls = 0;
  const events = [];
  const cap = new S.SpeakerCapture({
    generation: "gen15", participantId: "me", speakerLang: "en",
    targetLangs: ["te"],
    asr: async () => { asrCalls++; throw new Error("asr-400:groq-whisper"); },
    translate: async () => ({ text: "x" }),
    onHeldEvent: (ev) => events.push(ev),
    onLocalEnvelope: (env) => events.push(env),
  });
  const clause = { type: "clause", id: "gen15:me:1", seq: 1,
    clauseSeq: 0, onsetMs: 0, clauseStartMs: 0, clauseEndMs: 1000,
    evidence: { voicedMs: 800, meanRms: 0.05, peakRms: 0.2 } };
  const res = await cap.handleClause(clause, "audio",
    { kind: "own-mic", participantId: "me" });
  assert.equal(res.action, "reject");
  assert.equal(res.reason, "asr-shape-400");
  assert.equal(cap.heldCount, 0);
  assert.equal(await cap.retryHeld(Date.now() + 999999), 0);
  assert.equal(asrCalls, 1, "same audio never re-uploaded");
  assert.ok(events.some((e) => e.kind === "interim-clear"));
  assert.equal(S.isDeterministicAsrShapeError(
    new Error("asr-415:gemini-transcribe")), true);
  assert.equal(S.isDeterministicAsrShapeError(
    new Error("asr-429:groq-whisper")), false);
  // page: 400/415 never increments capture-failure budget
  assert.match(page,
    /isDeterministicAsrShapeError\(err\)\) throw err;\s*speakerFailuresRef/);
});

// Second leg: opposite provider, no double Groq spend.
await acheck("second leg corroborates via other provider", async () => {
  assert.equal(S.chooseSecondLeg("groq-whisper"), "gemini-transcribe");
  assert.equal(S.chooseSecondLeg("gemini-transcribe"), "groq-whisper");
  let seenPrimary = null;
  const cap = new S.SpeakerCapture({
    generation: "gen15", participantId: "me", speakerLang: "en",
    targetLangs: ["te"],
    asr: async () => ({ text: "Thank you", confidence: 0.9,
      servedBy: "groq-whisper" }),
    secondLegAsr: async (input) => {
      seenPrimary = input.primaryServedBy;
      return { text: "Thank you", servedBy: "gemini-transcribe" };
    },
    translate: async () => ({ text: "ధన్యవాదాలు" }),
    translateMulti: async () => ({
      translations: { te: "ధన్యవాదాలు" }, servedBy: "groq" }),
  });
  const clause = { type: "clause", id: "gen15:me:2", seq: 2,
    clauseSeq: 0, onsetMs: 0, clauseStartMs: 0, clauseEndMs: 1000,
    evidence: { voicedMs: 800, meanRms: 0.05, peakRms: 0.2 } };
  const res = await cap.handleClause(clause, "audio",
    { kind: "own-mic", participantId: "me" });
  assert.equal(seenPrimary, "groq-whisper");
  assert.equal(res.action, "commit");
});

// Plain/speaker Hear convergence wiring (behavioral in Playwright).
check("stamped Hear pushes to default-Original plain host only", () => {
  assert.match(page, /hearPushCountRef\.current < 3/);
  assert.match(page, /msg\.mode === "call" && \(msg\.modeAt \?\? 0\) === 0/);
  assert.match(page, /modePush: true,\s*mode: "translated"/);
});

// Romanized negation scoping (TESTER-R13 D1 HIGH).
check("romanized hi/te/gu negation polarity", () => {
  for (const [heard, sl] of [
    ["paise ke bina aao", "hi"], ["dabbu lekunda raa", "te"],
    ["paisa vagar aavo", "gu"],
    ["ત્યાં ના જાઓ", "gu"],
  ]) {
    assert.equal(cm(heard, sl, "en", "Come with the money").ok,
      false, heard);
  }
  assert.equal(cm("paise ke bina aao", "hi", "en",
    "Come without the money").ok, true);
  assert.equal(cm("dabbu lekunda raa", "te", "en",
    "Come without money").ok, true);
  assert.equal(cm("paisa vagar aavo", "gu", "en",
    "Come without money").ok, true);
  assert.equal(cm("ત્યાં ના જાઓ", "gu", "en",
    "Do not go there").ok, true);
  // scope: negated name stays negated (romanized word order)
  assert.equal(cm("Ravi ki ivvakandi, Sravan ki ivvandi", "te", "en",
    "Do not give to Sravan, give to Ravi").ok, false);
  assert.equal(cm("Ravi ki ivvakandi, Sravan ki ivvandi", "te", "en",
    "Do not give to Ravi, give to Sravan").ok, true);
});

check("rendu ara / dodha lakh numbers", () => {
  assert.deepEqual(CE.numbersIn("rendu ara lakshalu"), ["250000"]);
  assert.deepEqual(CE.numbersIn("దోఢ లక్ష"), ["150000"]);
  assert.deepEqual(CE.numbersIn("dodha lakh"), ["150000"]);
  assert.deepEqual(CE.numbersIn("రెండు అర లక్షలు"), ["250000"]);
  assert.equal(cm("rendu ara lakshalu ivvu", "te", "en",
    "Give one lakh").ok, false);
  assert.equal(cm("దోఢ లక్ష ఇవ్వు", "te", "en",
    "Give 150000 rupees").ok, true);
});

check("at-least/role/before-after/left-right guards", () => {
  assert.equal(cm("Bring at least fifty boxes", "en", "en",
    "Bring at most fifty boxes").ok, false);
  assert.equal(cm("Bring at least fifty boxes", "en", "te",
    "కనీసం యాభై పెట్టెలు తీసుకురా").ok, true);
  assert.equal(cm("Come before five", "en", "en",
    "Come after five").ok, false);
  assert.equal(cm("Turn left at the gate", "en", "en",
    "Turn right at the gate").ok, false);
  assert.equal(cm("Meet tomorrow morning", "en", "en",
    "Meet yesterday morning").ok, false);
  assert.equal(cm("Ravi told Sravan about the money", "en", "en",
    "Sravan told Ravi about the money").ok, false);
  assert.equal(cm("Ravi told Sravan about the money", "en", "en",
    "Sravan was told by Ravi about the money").ok, true);
  assert.equal(cm("15 boxes and 20 bags", "en", "en",
    "20 boxes and 15 bags").ok, false);
});

check("sister Priya case + junk starters", () => {
  assert.deepEqual(CE.extractEntities("My sister Priya is coming"),
    [{ kind: "name", value: "Priya (sister)" }]);
  assert.deepEqual(CE.extractEntities("my sister Priya is coming"),
    [{ kind: "name", value: "Priya (sister)" }]);
  assert.deepEqual(CE.extractEntities("Tell Ravi the update"),
    [{ kind: "name", value: "Ravi" }]);
});

check("ten past / ten to clock idioms", () => {
  assert.deepEqual(CE.numbersIn("ten past five"), ["5.166667"]);
  assert.deepEqual(CE.numbersIn("ten to six"), ["5.833333"]);
  assert.equal(cm("meet at ten past five", "en", "en",
    "meet at 5:10").ok, true);
  assert.equal(cm("meet at ten to six", "en", "en",
    "meet at 5:50").ok, true);
  assert.equal(cm("meet at ten past five", "en", "en",
    "meet at five").ok, false);
  // quantity, not clock
  assert.deepEqual(CE.numbersIn("give ten to six people"),
    ["10", "6"]);
});

console.log(`jtce-r15: ${n} checks passed`);
