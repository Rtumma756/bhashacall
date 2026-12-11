/**
 * Independent QA harness — JusTalk latency-first build (Dec 11, 2026).
 * Fix-round update (Dec 11, builder): defect probes whose defect
 * was fixed (D1-D7) are now PASS assertions with the fixed
 * expectation — each conversion is marked FIXED inline. No probe
 * was deleted; a regression re-opens it as a failure.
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
ok("spec gate >=4 words, gap, new-words, cap 4/min (D6), shed", () => {
  const st = L.newSpeculativeGateState();
  assert.equal(L.shouldSpeculate("one two three", st, 10000), false);
  assert.equal(L.shouldSpeculate("one two three four", st, 10000), true);
  L.recordSpeculativeCall(st, "one two three four", 10000);
  assert.equal(L.shouldSpeculate("one two three four five six", st, 10500), false); // gap
  assert.equal(L.shouldSpeculate("one two three four five", st, 12000), false); // 1 new
  assert.equal(L.shouldSpeculate("one two three four five six", st, 12000), true);
});
ok("FIXED D7 spec gate gap enforced across turns", () => {
  const st = L.newSpeculativeGateState();
  L.recordSpeculativeCall(st, "kal meeting hai subah das", 1000);
  L.resetSpeculativeTurn(st); // flushTurn does this
  assert.equal(L.shouldSpeculate("dusri baat hai abhi suno", st, 1200), false);
});
ok("FIXED D3 speculative filler/same-language guards wired", () => {
  assert.equal(L.speculativeBlockedReason({ fillerOnly: true, detectedLang: "en", targetLang: "en", codeSwitch: false, romanTeGuMarkers: false }), "filler-only");
  assert.equal(L.speculativeBlockedReason({ fillerOnly: false, detectedLang: "en", targetLang: "en", codeSwitch: false, romanTeGuMarkers: false }), "same-language");
  assert.equal(L.speculativeBlockedReason({ fillerOnly: false, detectedLang: "en", targetLang: "en", codeSwitch: true, romanTeGuMarkers: false }), null);
  const maybe = callV4.slice(callV4.indexOf("private maybeSpeculate"), callV4.indexOf("private maybeSpeculate") + 4000);
  assert.ok(maybe.includes("isFillerOnly(text)"));
});

// 2. Streaming assembly: delta/reset/error + JSON-mode chain + groqOnly.
ok("ndjson delta/reset/done/error assembly", () => {
  const p = L.createNdjsonEventParser();
  const ev = [...p.push('{"t":"delta","text":"par'), ...p.push('tial"}\n{"t":"reset"}\n{"t":"delta","text":"whole"}\n{"t":"done","via":"openrouter-d"}\n')];
  assert.deepEqual(L.assembleStreamEvents(ev), { text: "whole", via: "openrouter-d", error: null, status: undefined });
  const e = L.assembleStreamEvents([{ t: "delta", text: "x" }, { t: "error", error: "rate_limited", status: 429 }]);
  assert.equal(e.error, "rate_limited"); assert.equal(e.status, 429);
});
ok("FIXED D7 ndjson/sse final line without trailing newline parsed on flush", () => {
  const p = L.createNdjsonEventParser();
  assert.deepEqual(p.push('{"t":"delta","text":"tail"}'), []);
  assert.deepEqual(p.flush(), [{ t: "delta", text: "tail" }]);
  const sse = L.createSseDeltaParser();
  assert.deepEqual(sse.push('data: {"choices":[{"delta":{"content":"tail"}}]}'), []);
  assert.deepEqual(sse.flush(), ["tail"]);
});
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
ok("FIXED D5 Roman Telugu case 8 + Roman Gujarati detected code-switch", () => {
  assert.equal(lid.tagStableSegment(cases[7][1], { priorSegments: [] }).codeSwitch, true);
  assert.equal(lid.tagStableSegment("Traffic bau vadhaare chhe, I will be late by ten minutes.", { priorSegments: [] }).codeSwitch, true);
});

// 6. Clause TTS pure logic + revised-final opening loss probe.
ok("clause order scan + remainder suffix, no double-speak same-prefix", () => {
  const text = "First clause is ready. Second clause follows now. Third bit";
  const a = L.nextClause(text, 0); const b = L.nextClause(text, a.endIndex);
  assert.equal(a.clause, "First clause is ready."); assert.equal(b.clause, "Second clause follows now.");
  assert.equal(L.unspokenRemainder(text, "First clause is ready."), "Second clause follows now. Third bit");
});
ok("FIXED D4 revised/fallback final opening clause voiced whole", () => {
  assert.equal(
    L.unspokenRemainder("Tomorrow I will come. Then we talk.", "I will come tomorrow."),
    "Tomorrow I will come. Then we talk.");
  assert.ok(callV4.includes("onStreamReset"), "stream reset resets clause state");
});
ok("FIXED D1 voice-gate skip cannot poison gate / orphan seq1", () => {
  const gate = L.newVoiceGateState(1);
  const pending = new Map();
  L.voiceGateSkip(gate, 2); // silent seq2 terminates while seq1 translates
  assert.equal(gate.nextSeq, 1);
  assert.equal(L.voiceGateAdvanceSkipped(gate), 0);
  pending.set(1, ["translated seq1"]);
  assert.deepEqual(pending.get(gate.nextSeq), ["translated seq1"], "seq1 still reachable by drain");
  gate.nextSeq += 1; // seq1 played -> delivered
  assert.equal(L.voiceGateAdvanceSkipped(gate), 1);
  assert.equal(gate.nextSeq, 3);
  assert.ok(callV4.includes("newVoiceGateState(1)"));
});
ok("FIXED D2 rescue terminal path when declared languages match + after fail-over", () => {
  assert.ok(!page.includes("if (!from || from === to) return;"));
  assert.ok(page.includes("isRescuableHeardFinal"));
  assert.ok(page.includes("rescue regardless of which engine is up"));
  const turn = { peerId: "p", final: false, heard: "Kal meeting hai", heardFinal: true, heardFinalAt: 0, at: 0 };
  assert.equal(L.isRescuableHeardFinal(turn, "p", 10000, 6000), true);
});
ok("catch-up parallel + bounded constants + concurrency cap (source)", () => {
  assert.ok(page.includes("await Promise.all(pending.map(async (turn) => {"));
  assert.equal(L.RESCUE_MAX_CONCURRENT, 3);
  assert.ok(page.includes("rescueLimiterRef.current.acquire()"));
  assert.ok(page.includes("const RESCUE_MAX_ATTEMPTS = 3;"));
  assert.ok(page.includes("const RESCUE_429_PARK_MS = 60000;"));
});
ok("overlap: translate detached from pump; page pairing by turn id (source)", () => {
  assert.ok(callV4.includes("void this.translateAndDeliver(turnId"));
  assert.ok(page.includes("turnId: turn.id"));
});

// 7. Rate math + micro-latency.
ok("rate math arithmetic", () => {
  const normalPerDir = 7.5 + L.SPEC_MAX_PER_MIN; // 11.5 (D6 cap 4)
  assert.equal(normalPerDir, 11.5);
  assert.ok(normalPerDir * 2 < 30, "normal pace both directions under Groq 30/min");
  console.log(`  normal both directions=${normalPerDir * 2}/min vs Groq 30/min cap (7/min headroom); fast finals alone=${15 * 2}/min, speculative sheds; guard burst 60/min hourly 2400`);
});
{
  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) { L.buildConversationContext(turns, "me"); lid.tagStableSegment(cases[0][1], { priorSegments: [] }); }
  console.log(`  context+LID micro: ${((performance.now() - t0) / 1000).toFixed(3)}ms per turn (1000 iters)`);
}
console.log(`\nQA harness: ${pass} PASS, ${probes.length} defect probes: ${probes.join("; ")}`);
