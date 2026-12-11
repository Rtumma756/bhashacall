/**
 * Independent QA harness — JusTalk latency-first build (Dec 11, 2026).
 * Stubbed legs only; NO provider calls, no keys. Compiles the pure /
 * stubbable modules and executes targeted checks beyond the builder's
 * unit suite, plus defect probes (labelled PROBE: they document a
 * defect by executing the gate/pure logic, they are not passes).
 * Run: node v5-live-proof/qa-latency-2026-12-11.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "qa-latency-"));
execFileSync("npx", ["tsc", "lib/v5-latency.ts", "lib/v5-lid.ts", "lib/v4-translate.ts",
  "--target", "es2022", "--module", "nodenext", "--moduleResolution", "nodenext",
  "--outDir", outDir, "--skipLibCheck", "--strict"], { cwd: ROOT, stdio: "pipe" });
const L = await import(join(outDir, "v5-latency.js"));
const lid = await import(join(outDir, "v5-lid.js"));
const v4t = await import(join(outDir, "v4-translate.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const callV4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");

let pass = 0; const probes = [];
function ok(name, fn) { fn(); pass++; console.log(`PASS ${name}`); }
async function okA(name, fn) { await fn(); pass++; console.log(`PASS ${name}`); }
function probe(name, detail) { probes.push(name); console.log(`PROBE ${name} :: ${detail}`); }

// 1. Speculative gate: throttle/cap/stale-shape at pure level.
ok("spec gate >=4 words, gap, new-words, cap 8/min, shed", () => {
  const st = L.newSpeculativeGateState();
  assert.equal(L.shouldSpeculate("one two three", st, 10000), false);
  assert.equal(L.shouldSpeculate("one two three four", st, 10000), true);
  L.recordSpeculativeCall(st, "one two three four", 10000);
  assert.equal(L.shouldSpeculate("one two three four five six", st, 10500), false); // gap
  assert.equal(L.shouldSpeculate("one two three four five", st, 12000), false); // 1 new
  assert.equal(L.shouldSpeculate("one two three four five six", st, 12000), true);
});
probe("spec gate gap resets across turns",
  (() => { const st = L.newSpeculativeGateState();
    L.recordSpeculativeCall(st, "kal meeting hai subah das", 1000);
    L.resetSpeculativeTurn(st); // flushTurn does this
    return `next-turn partial 200ms later speculates=${L.shouldSpeculate("dusri baat hai abhi suno", st, 1200)} (1100ms gap not enforced across turns; 8/min cap still applies)`; })());
probe("spec gate has no filler/same-language guard",
  `shouldSpeculate("um um um um")=${L.shouldSpeculate("um um um um", L.newSpeculativeGateState(), 0)}; ` +
  `maybeSpeculate checks neither isFillerOnly nor detectedLang===targetLang (source grep: ${!/isFillerOnly/.test(callV4.slice(callV4.indexOf("private maybeSpeculate"), callV4.indexOf("private maybeSpeculate") + 3000))})`);

// 2. Streaming assembly: delta/reset/error + JSON-mode chain + groqOnly.
ok("ndjson delta/reset/done/error assembly", () => {
  const p = L.createNdjsonEventParser();
  const ev = [...p.push('{"t":"delta","text":"par'), ...p.push('tial"}\n{"t":"reset"}\n{"t":"delta","text":"whole"}\n{"t":"done","via":"openrouter-d"}\n')];
  assert.deepEqual(L.assembleStreamEvents(ev), { text: "whole", via: "openrouter-d", error: null, status: undefined });
  const e = L.assembleStreamEvents([{ t: "delta", text: "x" }, { t: "error", error: "rate_limited", status: 429 }]);
  assert.equal(e.error, "rate_limited"); assert.equal(e.status, 429);
});
probe("ndjson/sse final line without trailing newline is dropped",
  (() => { const p = L.createNdjsonEventParser();
    const ev = p.push('{"t":"delta","text":"tail"}'); // no \n
    const s = L.createSseDeltaParser();
    const d = s.push('data: {"choices":[{"delta":{"content":"tail"}}]}');
    return `ndjson events=${ev.length}, sse deltas=${d.length} (route/Groq normally newline-terminate)`; })());
await okA("stream chain: mid-stream fail -> reset+fallback; groqOnly never OpenRouter; JSON mode intact", async () => {
  const events = [];
  const r = await v4t.translateV4Stream({ systemPrompt: "s", userText: "u", groqKey: "g", openRouterKey: "o",
    fetchFn: async (url) => String(url).includes("groq.com")
      ? new Response(new ReadableStream({ pull(c) { this.n = (this.n ?? 0) + 1; if (this.n === 1) c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"part "}}]}\n')); else c.error(new Error("die")); } }), { status: 200 })
      : Response.json({ choices: [{ message: { content: "whole fallback" } }] }),
    onDelta: (t) => events.push(["delta", t]), onReset: () => events.push(["reset"]) });
  assert.equal(r.ok, true); assert.deepEqual(events, [["delta", "part "], ["reset"], ["delta", "whole fallback"]]);
  let orCalled = false;
  const r2 = await v4t.translateV4({ systemPrompt: "s", userText: "u", groqKey: "g", openRouterKey: "o", groqOnly: true,
    fetchFn: async (url) => { if (String(url).includes("openrouter")) orCalled = true; return new Response("{}", { status: 502 }); } });
  assert.equal(r2.ok, false); assert.equal(orCalled, false);
  const r3 = await v4t.translateV4({ systemPrompt: "s", userText: "u", groqKey: "g", openRouterKey: "o",
    fetchFn: async () => Response.json({ choices: [{ message: { content: "json ok" } }] }) });
  assert.equal(r3.ok, true); assert.equal(r3.translated, "json ok");
});

// 3. STT race timing + abort; all-fail -> null (caller then OpenRouter).
await okA("race first-wins timing, loser aborted, all-fail null", async () => {
  let aborted = false; const t0 = Date.now();
  const w = await L.raceFirstSuccess([
    { name: "live-chunk", run: (sig) => new Promise((res) => { sig.addEventListener("abort", () => { aborted = true; res(null); }); setTimeout(() => res("slow"), 600); }) },
    { name: "groq-whisper", run: async () => { await new Promise((r) => setTimeout(r, 50)); return "fast"; } }]);
  const ms = Date.now() - t0;
  assert.equal(w.name, "groq-whisper"); assert.equal(aborted, true); assert.ok(ms < 400, `${ms}ms`);
  console.log(`  race stub winner in ${ms}ms (loser would have taken 600ms)`);
  assert.equal(await L.raceFirstSuccess([{ name: "a", run: async () => null }, { name: "b", run: async () => { throw new Error("x"); } }]), null);
});
ok("te/gu + confirmOnly stay serial, silence gate present (source)", () => {
  assert.ok(callV4.includes("if (hiEn && !confirmOnly)"));
  assert.ok(callV4.includes("shouldSendToOpenRouter(turnRms)"));
  assert.ok((callV4.match(/form\.append\("language", "auto"\)/g) ?? []).length >= 4);
});

// 4. Context: both sides last-4 reaches prompt; pronoun case prompt capture.
const turns = [
  { peerId: "peer", heard: "Rahul ko file bhejni hai", translated: "The file must go to Rahul", final: true },
  { peerId: "me", heard: "Theek hai, main bhej dunga", translated: "Okay, I will send it", final: true },
  { peerId: "peer", heard: "Usse kal tak chahiye", translated: "He needs it by tomorrow", final: true },
  { peerId: "me", heard: "Samajh gaya", translated: "Understood", final: true },
  { peerId: "peer", heard: "extra older turn that must drop out of last four", translated: "x", final: true },
];
ok("context both-sides last-4 speaker-tagged compact", () => {
  const lines = L.buildConversationContext(turns.slice(0, 4), "me");
  assert.equal(lines.length, 4);
  assert.ok(lines[0].startsWith("[Peer] Rahul")); assert.ok(lines[1].startsWith("[Me]"));
  assert.ok(lines.every((l) => l.length <= 90));
});
await okA("pronoun prompt capture: context + code-mix instruction in stubbed model request", async () => {
  const lines = L.buildConversationContext(turns.slice(0, 4), "me");
  const ctxBlock = `\nConversation context (resolve pronouns/references; do not translate it):\n${lines.join("\n")}`;
  const prompt = L.buildInterpreterPrompt("Hindi", "English", ctxBlock);
  let body = null;
  const r = await v4t.translateV4Stream({ systemPrompt: prompt, userText: "Use bhej diya maine.", groqKey: "g", openRouterKey: null,
    fetchFn: async (_url, init) => { body = JSON.parse(init.body);
      return new Response('data: {"choices":[{"delta":{"content":"I have sent it to him."}}]}\ndata: [DONE]\n', { status: 200 }); },
    onDelta: () => {}, onReset: () => {} });
  assert.equal(r.ok, true);
  const sys = body.messages[0].content;
  assert.ok(sys.includes("[Peer] Rahul ko file bhejni hai")); assert.ok(sys.includes("[Me]"));
  assert.ok(sys.includes("mix languages")); assert.ok(sys.includes("Use context for pronouns"));
  assert.equal(body.reasoning_effort, "low"); assert.equal(body.stream, true);
  console.log(`  prompt chars=${sys.length} (context ${lines.join(" | ").length} chars, 4 lines)`);
});

// 5. Code-mix 8 cases: LID dominant/codeSwitch + prompt wiring (meaning NOT live-tested: no keys).
const cases = [
  ["hi->en", "Kal meeting hai, please time par aa jana, boss naraz hoga."],
  ["hi->en", "मुझे कल office जाना है, file ready रखना।"],
  ["en->hi", "I will reach kal subah, tension mat lo."],
  ["en->hi", "Please send the report, mujhe abhi chahiye."],
  ["hi->en", "Rahul ko 500 rupees de dena, kal tak."],
  ["te->en", "నేను రేపు office కి వస్తాను, meeting ఉంది."],
  ["gu->en", "કાલે meeting છે, તમે time પર આવજો."],
  ["en->te", "Traffic chala ekkuva undi, I will be late by ten minutes."],
];
console.log("code-mix LID (label only; meaning requires live model — no keys in VM env):");
for (const [dir, text] of cases) {
  const r = lid.tagStableSegment(text, { priorSegments: [] });
  console.log(`  ${dir} dominant=${r.dominant} codeSwitch=${r.codeSwitch} :: ${text}`);
}
ok("interim label: native hi/te/gu mixes dominant correct; no English:English shape for Hindi interim", () => {
  assert.equal(lid.tagStableSegment(cases[1][1], { priorSegments: [] }).dominant, "hi");
  assert.equal(lid.tagStableSegment(cases[5][1], { priorSegments: [] }).dominant, "te");
  assert.equal(lid.tagStableSegment(cases[6][1], { priorSegments: [] }).dominant, "gu");
  assert.ok(callV4.includes("detectedLang") && callV4.includes("emitHeardInterim"));
});

// 6. Clause TTS pure logic + revised-final opening loss probe.
ok("clause order scan + remainder suffix, no double-speak same-prefix", () => {
  const text = "First clause is ready. Second clause follows now. Third bit";
  const a = L.nextClause(text, 0); const b = L.nextClause(text, a.endIndex);
  assert.equal(a.clause, "First clause is ready."); assert.equal(b.clause, "Second clause follows now.");
  assert.equal(L.unspokenRemainder(text, "First clause is ready."), "Second clause follows now. Third bit");
});
probe("revised/fallback final opening clause is never voiced",
  `unspokenRemainder("Tomorrow I will come. Then we talk.", "I will come tomorrow.")="${L.unspokenRemainder("Tomorrow I will come. Then we talk.", "I will come tomorrow.")}" — opening meaning spoken only in the abandoned wording`);
probe("voice-gate skip can poison an uninitialised gate (simulation of skipVoiceOverSeq/drain)",
  (() => { // exact state transitions from lib/call-v4.ts:2006-2029
    let nextSeq = null; const skipped = new Set(); const pending = new Map();
    const skip = (seq) => { if (nextSeq === null) nextSeq = seq; if (seq >= nextSeq) skipped.add(seq); };
    const drain = () => { while (skipped.has(nextSeq)) { skipped.delete(nextSeq); nextSeq++; } };
    skip(2); drain(); // silent seq2 terminates while seq1 translate in flight
    pending.set(1, ["translated seq1"]); // seq1 clause/final enqueues after
    drain();
    return `nextSeq=${nextSeq}, seq1 pending=${pending.has(1)} -> seq1 voice orphaned, onPlayed never fires`; })());
probe("rescue-first has no terminal path when declared languages match",
  `page rescuePendingTurns early-returns on from===to (${page.includes("if (!from || from === to) return;")}); ` +
  `engine-failure handler defers to catchUpPendingTurns when heardFinal (${page.includes("void catchUpPendingTurns(peerId)")}) ` +
  `-> code-mix turn with both sides declared same language can sit in Translating after engine failure`);
ok("catch-up parallel + bounded constants (source)", () => {
  assert.ok(page.includes("await Promise.all(pending.map(async (turn) => {"));
  assert.ok(page.includes("const RESCUE_MAX_ATTEMPTS = 3;"));
  assert.ok(page.includes("const RESCUE_429_PARK_MS = 60000;"));
});
ok("overlap: translate detached from pump; page pairing by turn id (source)", () => {
  assert.ok(callV4.includes("void this.translateAndDeliver(turnId"));
  assert.ok(page.includes("turnId: turn.id"));
});

// 7. Rate math + micro-latency.
ok("rate math arithmetic", () => {
  const normalPerDir = 7.5 + L.SPEC_MAX_PER_MIN; // 15.5
  assert.equal(normalPerDir, 15.5);
  console.log(`  normal both directions=${normalPerDir * 2}/min vs Groq 30/min cap; fast=${(15 + 8) * 2}/min; guard burst 60/min hourly 2400`);
});
{
  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) { L.buildConversationContext(turns, "me"); lid.tagStableSegment(cases[0][1], { priorSegments: [] }); }
  console.log(`  context+LID micro: ${((performance.now() - t0) / 1000).toFixed(3)}ms per turn (1000 iters)`);
}
console.log(`\nQA harness: ${pass} PASS, ${probes.length} defect probes: ${probes.join("; ")}`);
