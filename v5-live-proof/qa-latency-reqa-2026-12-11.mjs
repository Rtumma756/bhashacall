/**
 * Independent RE-QA probes — JusTalk latency fix round (Dec 11, 2026).
 * Beyond the QA harness (qa-latency-2026-12-11.mjs): own executions
 * for D1-D7 (+D8-1c wiring) and regression spot-checks. Stubbed legs
 * only; NO provider calls, no keys.
 * Run: node v5-live-proof/qa-latency-reqa-2026-12-11.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Under the repo (not /tmp): transcript-turns -> peer -> peerjs
// must resolve from project node_modules (same as unit suite).
const outDir = join(ROOT, ".unit-tmp", "qa-latency-reqa");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/v5-latency.ts", "lib/v5-lid.ts", "lib/v4-translate.ts",
  "lib/v4-trial.ts", "lib/transcript-turns.ts",
  "--target", "es2022", "--module", "nodenext", "--moduleResolution", "nodenext",
  "--outDir", outDir, "--skipLibCheck", "--strict"], { cwd: ROOT, stdio: "pipe" });
const L = await import(join(outDir, "v5-latency.js"));
const lid = await import(join(outDir, "v5-lid.js"));
const trial = await import(join(outDir, "v4-trial.js"));
const tt = await import(join(outDir, "transcript-turns.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const callV4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
const callGroq = readFileSync(join(ROOT, "lib/call-groq.ts"), "utf8");

let pass = 0;
function ok(name, fn) { fn(); pass++; console.log(`PASS ${name}`); }
async function okA(name, fn) { await fn(); pass++; console.log(`PASS ${name}`); }

// ---- D1: full drain simulation (gate + pending + delivered order)
ok("D1 seq1 translating, silent seq2 + seq3 complete first: seq1 voices+delivers, order 1,3", () => {
  const gate = L.newVoiceGateState(1);
  const pending = new Map(); const spoken = []; const delivered = [];
  const drain = () => {
    for (;;) {
      if (L.voiceGateAdvanceSkipped(gate) > 0) continue;
      const e = pending.get(gate.nextSeq);
      if (!e) return;
      pending.delete(gate.nextSeq); gate.nextSeq += 1;
      spoken.push(...e.parts); delivered.push(e.seq);
    }
  };
  // seq2 silent window terminates while seq1 still translating
  L.voiceGateSkip(gate, 2); drain();
  assert.equal(gate.nextSeq, 1); assert.deepEqual(spoken, []);
  // seq3 completes before seq1 (overlap) — must wait behind seq1
  pending.set(3, { seq: 3, parts: ["third"] }); drain();
  assert.deepEqual(spoken, []);
  // seq1 clause + final remainder land
  pending.set(1, { seq: 1, parts: ["first clause.", "rest of first"] }); drain();
  assert.deepEqual(spoken, ["first clause.", "rest of first", "third"]);
  assert.deepEqual(delivered, [1, 3]); assert.equal(gate.nextSeq, 4);
  assert.ok(callV4.includes("newVoiceGateState(1)"));
  // skip of an already-passed seq is a no-op record-wise
  L.voiceGateSkip(gate, 2); assert.equal(gate.skipped.size, 0);
  // silent FIRST turn: skip(1) advances, seq2 speaks
  const g2 = L.newVoiceGateState(1); L.voiceGateSkip(g2, 1);
  assert.equal(L.voiceGateAdvanceSkipped(g2), 1); assert.equal(g2.nextSeq, 2);
});

// ---- D2a/D2b
ok("D2a rescuable heard-final has no declared-language input; stale boundary exact", () => {
  const t = { peerId: "p", final: false, heard: "Kal meeting hai, time par aa jana", heardFinal: true, heardFinalAt: 1000, at: 1000 };
  assert.equal(L.isRescuableHeardFinal(t, "p", 1000 + 6000, 6000), true);
  assert.equal(L.isRescuableHeardFinal(t, "p", 1000 + 5999, 6000), false);
  assert.equal(L.isRescuableHeardFinal({ ...t, final: true }, "p", 99999, 6000), false);
  assert.equal(L.isRescuableHeardFinal({ ...t, heardFinal: false }, "p", 99999, 6000), false);
  assert.equal(L.isRescuableHeardFinal({ ...t, heard: "  " }, "p", 99999, 6000), false);
  assert.equal(L.isRescuableHeardFinal(t, "other", 99999, 6000), false);
  // page: no declared-match bail anywhere in rescue; POST from auto
  const rescue = page.slice(page.indexOf("const rescuePendingTurns"), page.indexOf("const rescuePendingTurns") + 14000);
  assert.ok(!rescue.includes("if (!from || from === to) return"));
  assert.ok(rescue.includes('from: "auto"'));
});
ok("D2b sweep engine/mode-independent + bounded terminal (attempts/park/backoff/failed)", () => {
  const sweep = page.slice(page.indexOf("rescue regardless of which engine is up") - 2000,
    page.indexOf("rescue regardless of which engine is up") + 1600);
  assert.ok(sweep.includes("void rescuePendingTurns(rec.id"));
  assert.ok(!/if \(rec\.live \|\| rec\.v4\)[^{]*\{[^}]*rescuePendingTurns/.test(sweep));
  assert.ok(page.includes("peersRef.current.has(t.peerId)")); // peer-gone sweep
  assert.ok(page.includes("const RESCUE_MAX_ATTEMPTS = 3;"));
  assert.ok(page.includes("const RESCUE_429_PARK_MS = 60000;"));
  assert.ok(page.includes("RESCUE_BACKOFF_BASE_MS * 2 ** (attempts - 1)"));
  // exhaustion marks failed + syncs (both safety-net and recordFailure paths)
  assert.ok((page.match(/updateTranscriptTurn\(peerId, labelLang, \{ failed: true, turnId: turn\.id \}\)/g) ?? []).length >= 2);
  // parked turn skipped until nextAt, then re-fires via 1s sweep (elapsed dep)
  assert.ok(page.includes("if (attemptState && now < attemptState.nextAt) return;"));
  assert.ok(page.includes("}, [elapsed]);"));
});

// ---- D3
ok("D3 speculative guards: filler/same-lang 0 POST (guard before fetch), code-mix exempt", () => {
  const maybe = callV4.slice(callV4.indexOf("private maybeSpeculate"), callV4.indexOf("private maybeSpeculate") + 6000);
  const guardAt = maybe.indexOf("speculativeBlockedReason");
  const fetchAt = maybe.indexOf("this.fetchFn");
  const recordAt = maybe.indexOf("recordSpeculativeCall");
  assert.ok(guardAt > -1 && guardAt < recordAt && recordAt < fetchAt, "guards precede budget+POST");
  assert.ok(maybe.includes("isFillerOnly(text)"));
  assert.ok(maybe.includes("isBleedSegment") && maybe.includes("sameTurnText"));
  assert.equal(L.speculativeBlockedReason({ fillerOnly: true, detectedLang: "hi", targetLang: "en", codeSwitch: true, romanTeGuMarkers: true }), "filler-only");
  assert.equal(L.speculativeBlockedReason({ fillerOnly: false, detectedLang: "en", targetLang: "en", codeSwitch: false, romanTeGuMarkers: true }), null);
  assert.equal(L.speculativeBlockedReason({ fillerOnly: false, detectedLang: null, targetLang: "en", codeSwitch: false, romanTeGuMarkers: false }), null);
});
ok("D3 dropped final removes interim row; final/unknown rows never removed", () => {
  const mk = (id, final) => ({ id, peerId: "p", fromLang: "hi", heard: "um um um um", translated: "spec interim", final, at: 1 });
  let r = tt.applyTranscriptTurnPatch([mk("a", false), mk("b", false)], "p", "hi",
    { remove: true, turnId: "a" }, () => "x");
  assert.deepEqual(r.turns.map((t) => t.id), ["b"]); assert.ok(!r.dropped);
  r = tt.applyTranscriptTurnPatch([mk("a", true)], "p", "hi", { remove: true, turnId: "a" }, () => "x");
  assert.equal(r.turns.length, 1); assert.equal(r.dropped, true);
  r = tt.applyTranscriptTurnPatch([mk("a", false)], "p", "hi", { remove: true, turnId: "nope" }, () => "x");
  assert.equal(r.turns.length, 1); assert.equal(r.dropped, true);
  // page: only non-final, not-heard-final rows removed + synced; heard-final stays rescue's
  assert.ok(page.includes("if (turn && !turn.final && !turn.heardFinal)"));
  assert.ok(page.includes("sendTurnSync(turn.peerId, { turnId }, { remove: true })"));
  // guard-dropped finals never emitted heard-final (guards precede onHeardText final)
  const deliver = callV4.slice(callV4.indexOf("private async deliverHeardTurn"), callV4.indexOf("private async deliverHeardTurn") + 16000);
  assert.ok(deliver.indexOf("dropped-no-speech-detected") < deliver.indexOf("onHeardText(displayText, true"));
});

// ---- D4
ok("D4 reset voices replacement opening whole, no double-speak same-prefix", () => {
  // abandoned partial clause-voiced, then reset: state cleared, scan from 0
  let spokenPrefix = "I will come tomorrow."; let scanFrom = spokenPrefix.length;
  spokenPrefix = ""; scanFrom = 0; // onStreamReset
  const replacement = "Tomorrow I will come. Then we talk.";
  const clause = L.nextClause(replacement, scanFrom);
  assert.equal(clause.clause, "Tomorrow I will come.");
  assert.equal(L.unspokenRemainder(replacement, clause.clause), "Then we talk.");
  // revised final without reset still whole; same-prefix only suffix
  assert.equal(L.unspokenRemainder(replacement, "I will come tomorrow."), replacement);
  assert.equal(L.finalRevisesSpokenPrefix(replacement, "I will come tomorrow."), true);
  assert.equal(L.finalRevisesSpokenPrefix(replacement, "Tomorrow I will come."), false);
  assert.equal(L.unspokenRemainder("Same start. More here.", "Same start."), "More here.");
  assert.equal(L.unspokenRemainder("", "x"), "");
  // wiring: reset callback + queued-parts clear on reset and revised final
  assert.ok(callV4.includes("const onStreamReset"));
  assert.ok((callV4.match(/clearQueuedVoiceClauses\(seq\)/g) ?? []).length >= 2);
  assert.ok(callV4.includes("onStreamReset?.()"));
});

// ---- D5
ok("D5 Roman te/gu code-mix detected/not passed through; pure English clean", () => {
  const te = [
    "Traffic chala ekkuva undi, I will be late by ten minutes.",
    "Nenu repu office ki vastanu, meeting undi.",
    "Konchem wait cheyyi, I am coming now.",
  ];
  const gu = [
    "Traffic bau vadhaare chhe, I will be late by ten minutes.",
    "Hu kaale office aavis, meeting chhe.",
    "Mane khabar nathi, please tell me.",
  ];
  // Known-limitation tail (logged, not asserted): lexicon misses
  // thodu/raah/jovo — into an English target this shape would
  // still pass through. Named D5 cases above are fixed; the
  // lexicon tail is a residual for the phone test / next round.
  const tail = "Thodu raah jovo, I am coming now.";
  const tr = lid.tagStableSegment(tail, { priorSegments: [] });
  console.log(`  D5-RESIDUAL dominant=${tr.dominant} codeSwitch=${tr.codeSwitch} markers=${lid.hasRomanTeGuMarkers(tail, "en")} :: ${tail}`);
  for (const s of [...te, ...gu]) {
    const r = lid.tagStableSegment(s, { priorSegments: [] });
    const exempt = r.codeSwitch || lid.hasRomanTeGuMarkers(s, "en");
    console.log(`  D5 dominant=${r.dominant} codeSwitch=${r.codeSwitch} markers=${lid.hasRomanTeGuMarkers(s, "en")} :: ${s}`);
    assert.ok(exempt, `not exempt: ${s}`);
  }
  for (const s of ["I will be late by ten minutes because of traffic.",
                   "Please send the report to me tomorrow morning.",
                   "Rahul will come at ten for our meeting tomorrow."]) {
    const r = lid.tagStableSegment(s, { priorSegments: [] });
    assert.equal(r.codeSwitch, false, s);
    assert.equal(lid.hasRomanTeGuMarkers(s, "en"), false, s);
  }
  // both engines exempt markers from same-language + bleed
  for (const src of [callV4, callGroq]) {
    assert.ok((src.match(/hasRomanTeGuMarkers\(/g) ?? []).length >= 2);
  }
});

// ---- D6
ok("D6 speculative cap 4/min enforced in gate; normal pace under Groq 30/min", () => {
  const st = L.newSpeculativeGateState();
  let t = 100000;
  for (let i = 0; i < 4; i++) {
    L.resetSpeculativeTurn(st); // new turn; cap+gap survive
    const text = `turn${i} alpha beta gamma delta epsilon zeta`;
    assert.equal(L.shouldSpeculate(text, st, t), true, `call ${i}`);
    L.recordSpeculativeCall(st, text, t); t += 2000;
  }
  L.resetSpeculativeTurn(st);
  assert.equal(L.shouldSpeculate("fresh words here now please today", st, t), false); // cap
  assert.equal(L.shouldSpeculate("fresh words here now please today", st, 100000 + 61000), true); // window slid
  assert.equal(L.SPEC_MAX_PER_MIN, 4);
  assert.ok((7.5 + L.SPEC_MAX_PER_MIN) * 2 < 30);
});
await okA("D6 rescue concurrency limiter: max 3 active, FIFO, all complete", async () => {
  const lim = L.createConcurrencyLimiter(L.RESCUE_MAX_CONCURRENT);
  assert.equal(L.RESCUE_MAX_CONCURRENT, 3);
  let active = 0, maxActive = 0; const order = [];
  await Promise.all(Array.from({ length: 10 }, (_, i) => (async () => {
    await lim.acquire(); active++; maxActive = Math.max(maxActive, active); order.push(i);
    await new Promise((r) => setTimeout(r, 15));
    active--; lim.release();
  })()));
  assert.equal(maxActive, 3); assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(lim.active(), 0);
});

// ---- D7
ok("D7 trailing-line parse (ndjson+sse, split chunks) + 400 discrimination", () => {
  const p = L.createNdjsonEventParser();
  assert.deepEqual(p.push('{"t":"delta","text":"a"}\n{"t":"done","via":"groq-b"}'),
    [{ t: "delta", text: "a" }]);
  assert.deepEqual(p.flush(), [{ t: "done", via: "groq-b" }]);
  assert.deepEqual(p.flush(), []);
  const s = L.createSseDeltaParser();
  s.push('data: {"choices":[{"delta":{"content":"hel');
  assert.deepEqual(s.push('lo"}}]}'), []);
  assert.deepEqual(s.flush(), ["hello"]);
  assert.equal(L.isReasoningEffortRejection(400, '{"error":"reasoning_effort unsupported"}'), true);
  assert.equal(L.isReasoningEffortRejection(400, { error: { param: "reasoning_effort" } }), true);
  assert.equal(L.isReasoningEffortRejection(400, '{"error":"model not found"}'), false);
  assert.equal(L.isReasoningEffortRejection(400, ""), false);
  assert.equal(L.isReasoningEffortRejection(429, "reasoning_effort"), false);
});
await okA("D7 Groq legs: generic 400 = 1 POST; named 400 retries sans param (stream+non-stream)", async () => {
  for (const stream of [false, true]) {
    for (const named of [false, true]) {
      const bodies = [];
      const fetchFn = async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        if (bodies.length === 1) {
          return new Response(JSON.stringify({ error: named ? "reasoning_effort not supported" : "bad model" }), { status: 400 });
        }
        return stream
          ? new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: [DONE]\n', { status: 200 })
          : Response.json({ choices: [{ message: { content: "ok" } }] });
      };
      const r = stream
        ? await trial.groqTranslateLlamaStream({ apiKey: "k", systemPrompt: "s", userText: "u", fetchFn, onDelta: () => {} })
        : await trial.groqTranslateLlama({ apiKey: "k", systemPrompt: "s", userText: "u", fetchFn });
      assert.equal(bodies.length, named ? 2 : 1, `stream=${stream} named=${named}`);
      if (named) {
        assert.equal(bodies[0].reasoning_effort, "low");
        assert.equal(bodies[1].reasoning_effort, undefined);
        assert.equal(r.ok, true);
      }
    }
  }
});
ok("D7 stale speculative guard at start+land; gap across turns", () => {
  const maybe = callV4.slice(callV4.indexOf("private maybeSpeculate"), callV4.indexOf("private maybeSpeculate") + 6000);
  assert.ok((maybe.match(/finalTranslateStartedIds\.has\(turnId\)/g) ?? []).length >= 2);
  assert.ok(callV4.includes("this.finalTranslateStartedIds.add(turnId)"));
  assert.ok(callV4.includes("this.specInFlight.abort()"));
  const st = L.newSpeculativeGateState();
  L.recordSpeculativeCall(st, "kal meeting hai subah das baje", 5000);
  L.resetSpeculativeTurn(st);
  assert.equal(L.shouldSpeculate("dusri baat hai abhi suno please", st, 5200), false);
  assert.equal(L.shouldSpeculate("dusri baat hai abhi suno please", st, 6200), true);
});

// ---- Regression spot-checks
ok("REG guest-stall: filler final terminates pre-translate; failed UI + retry present", () => {
  const deliver = callV4.slice(callV4.indexOf("private async deliverHeardTurn"), callV4.indexOf("private async deliverHeardTurn") + 16000);
  assert.ok(deliver.indexOf("isFillerOnly(heard.text)") < deliver.indexOf("translateAndDeliver"));
  assert.ok(page.includes("{ failed: true, turnId }") || page.includes("failed: true, turnId"));
  assert.ok(/retry/i.test(page));
});
ok("REG pairing/overlap ordered landing + speculative never OpenRouter + context/prompt", () => {
  assert.ok(callV4.includes("void this.translateAndDeliver(turnId"));
  const route = readFileSync(join(ROOT, "app/api/v4/translate/route.ts"), "utf8");
  assert.ok(route.includes("speculative") && route.includes("groqOnly"));
  const groqRoute = readFileSync(join(ROOT, "app/api/groq-translate/route.ts"), "utf8");
  assert.ok(route.includes("buildInterpreterPrompt") && groqRoute.includes("buildInterpreterPrompt"));
  const lines = L.buildConversationContext([
    { peerId: "peer", heard: "Rahul ko file bhejni hai", translated: "file to Rahul", final: true },
    { peerId: "me", heard: "bhej dunga", translated: "will send", final: true },
  ], "me");
  assert.ok(lines[0].startsWith("[Peer]") && lines[1].startsWith("[Me]"));
  assert.ok(L.buildInterpreterPrompt("Hindi", "English", "").includes("mix languages"));
});

console.log(`\nRE-QA probes: ${pass} PASS, 0 FAIL`);
