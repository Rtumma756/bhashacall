/**
 * V5 latency-first unit test (Dec 11, 2026) — lib/v5-latency.ts
 * pure helpers (speculative gate, clause splitter, context
 * builder, stream parsers, STT race, voice condense, code-mix
 * interpreter prompt), the Groq streaming leg + reasoning_effort
 * guard (lib/v4-trial.ts), translateV4Stream fallback/reset
 * (lib/v4-translate.ts), translate-chain reasoning_effort, and
 * LID dominant-language labelling on code-mixed samples.
 *
 * Stubbed fetch only — no provider calls. Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = mkdtempSync(join(tmpdir(), "v5-latency-"));
execFileSync(
  "npx",
  [
    "tsc",
    "lib/v5-latency.ts",
    "lib/v5-lid.ts",
    "lib/v4-translate.ts",
    "lib/translate-chain.ts",
    "--target", "es2022",
    "--module", "nodenext",
    "--moduleResolution", "nodenext",
    "--outDir", outDir,
    "--skipLibCheck",
    "--strict",
  ],
  { cwd: ROOT, stdio: "pipe" },
);
const latency = await import(join(outDir, "v5-latency.js"));
const lid = await import(join(outDir, "v5-lid.js"));
const v4translate = await import(join(outDir, "v4-translate.js"));
const chain = await import(join(outDir, "translate-chain.js"));
const trial = await import(join(outDir, "v4-trial.js"));

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`ok: ${name}`);
}
async function checkAsync(name, fn) {
  await fn();
  passed++;
  console.log(`ok: ${name}`);
}

// --- A. Speculative gate -------------------------------------------
check("speculative: needs >=4 words or clause punctuation", () => {
  const st = latency.newSpeculativeGateState();
  assert.equal(latency.shouldSpeculate("kal meeting hai", st, 1000), false);
  assert.equal(latency.shouldSpeculate("kal meeting hai subah", st, 1000), true);
  assert.equal(latency.shouldSpeculate("theek hai.", st, 1000), true);
  assert.equal(latency.shouldSpeculate("", st, 1000), false);
});
check("speculative: throttle gap + new-words rule + same text", () => {
  const st = latency.newSpeculativeGateState();
  latency.recordSpeculativeCall(st, "kal meeting hai subah das", 1000);
  // Too soon.
  assert.equal(latency.shouldSpeculate("kal meeting hai subah das baje", st, 1500), false);
  // Gap ok but only 1 new word and no clause end.
  assert.equal(latency.shouldSpeculate("kal meeting hai subah das baje", st, 3000), false);
  // 2 new words.
  assert.equal(latency.shouldSpeculate("kal meeting hai subah das baje office", st, 3000), true);
  // Clause closed re-arms even with 1 new word.
  assert.equal(latency.shouldSpeculate("kal meeting hai subah das baje.", st, 3000), true);
  // Same text never re-fires.
  assert.equal(latency.shouldSpeculate("kal meeting hai subah das", st, 9000), false);
});
check("speculative: rolling cap 8/min + 429 shed + turn reset keeps cap", () => {
  const st = latency.newSpeculativeGateState();
  for (let i = 0; i < 8; i++) {
    latency.recordSpeculativeCall(st, `word one two three ${i} extra words here`, i * 2000);
  }
  assert.equal(
    latency.shouldSpeculate("completely new sentence with enough words", st, 20000),
    false,
    "9th speculative call inside a minute is capped",
  );
  assert.equal(
    latency.shouldSpeculate("completely new sentence with more than enough words in it now", st, 70000),
    true,
    "cap window slides",
  );
  st.shedUntilMs = 80000;
  assert.equal(latency.shouldSpeculate("another new sentence with more than enough words in it now", st, 70000), false);
  latency.resetSpeculativeTurn(st);
  assert.equal(st.lastText, "");
  assert.ok(st.callTimesMs.length > 0, "rolling cap survives turn reset");
});

// --- D. Clause splitter --------------------------------------------
check("clause: sentence end closes, short comma fragment does not", () => {
  assert.deepEqual(latency.nextClause("Yes. I will come tomorrow"), {
    clause: "Yes.",
    endIndex: 4,
  });
  assert.equal(latency.nextClause("Well, I think"), null);
  const c = latency.nextClause("I will reach the office by ten, and then we can start the meeting");
  assert.equal(c.clause, "I will reach the office by ten,");
  // Trailing comma with nothing after it is not proven complete.
  assert.equal(latency.nextClause("I will reach the office by ten,"), null);
  // Devanagari danda closes a clause.
  const h = latency.nextClause("मैं कल आऊँगा। फिर बात करेंगे");
  assert.equal(h.clause, "मैं कल आऊँगा।");
});
check("clause: scan-from offset finds the next clause only", () => {
  const text = "First part is done. Second part follows here. Third";
  const first = latency.nextClause(text, 0);
  const second = latency.nextClause(text, first.endIndex);
  assert.equal(second.clause, "Second part follows here.");
});
check("remainder: suffix after spoken prefix; revised final never double-speaks", () => {
  assert.equal(
    latency.unspokenRemainder("I will come tomorrow morning.", "I will come"),
    "tomorrow morning.",
  );
  assert.equal(latency.unspokenRemainder("Full final text.", ""), "Full final text.");
  assert.equal(latency.unspokenRemainder("Same text.", "Same text."), "");
  // Fallback revised the opening: speak only after its first clause.
  assert.equal(
    latency.unspokenRemainder("Tomorrow I will come. Then we talk.", "I will come tomorrow."),
    "Then we talk.",
  );
});

// --- E. Context builder --------------------------------------------
check("context: both sides, speaker-tagged, last 4, truncated", () => {
  const turns = [
    { peerId: "me", heard: "Kal meeting hai", translated: "Meeting is tomorrow", final: true },
    { peerId: "peer", heard: "Theek hai, das baje", translated: "Okay, at ten", final: true },
    { peerId: "peer", heard: "unfinished", translated: "", final: false },
    { peerId: "me", heard: "x".repeat(100), translated: "y".repeat(100), final: true },
    { peerId: "peer", heard: "same lang", translated: "", final: true, sameLanguage: true },
    { peerId: "me", heard: "last one", translated: "last translated", final: true },
  ];
  const lines = latency.buildConversationContext(turns, "me");
  assert.equal(lines.length, 4);
  assert.ok(lines[0].startsWith("[Peer] Theek hai"));
  assert.ok(lines[1].startsWith("[Me] " + "x".repeat(38)));
  assert.ok(lines[1].length <= 90, `line compact: ${lines[1].length}`);
  assert.equal(lines[2], "[Peer] same lang");
  assert.equal(lines[3], "[Me] last one => last translated");
});

// --- B. Stream parsers ---------------------------------------------
check("sse parser: split chunks, DONE, reasoning delta ignored", () => {
  const p = latency.createSseDeltaParser();
  const a = p.push('data: {"choices":[{"delta":{"reasoning":"think"}}]}\ndata: {"cho');
  assert.deepEqual(a, []);
  const b = p.push('ices":[{"delta":{"content":"नम"}}]}\n\ndata: [DONE]\n');
  assert.deepEqual(b, ["नम"]);
});
check("ndjson parser + assembly: reset replaces partial whole", () => {
  const p = latency.createNdjsonEventParser();
  const events = [
    ...p.push('{"t":"delta","text":"partial "}\n{"t":"del'),
    ...p.push('ta","text":"text"}\n{"t":"reset"}\n{"t":"delta","text":"final"}\n{"t":"done","via":"openrouter-d"}\n'),
  ];
  const assembled = latency.assembleStreamEvents(events);
  assert.equal(assembled.text, "final");
  assert.equal(assembled.via, "openrouter-d");
  const err = latency.assembleStreamEvents([{ t: "error", error: "rate_limited", status: 429 }]);
  assert.equal(err.error, "rate_limited");
  assert.equal(err.status, 429);
});

// --- C. STT race ----------------------------------------------------
await checkAsync("race: first success wins, loser aborted", async () => {
  let loserAborted = false;
  const winner = await latency.raceFirstSuccess([
    {
      name: "slow",
      run: (signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            loserAborted = true;
            resolve(null);
          });
          setTimeout(() => resolve("slow text"), 5000);
        }),
    },
    { name: "fast", run: async () => "fast text" },
  ]);
  assert.equal(winner.name, "fast");
  assert.equal(winner.value, "fast text");
  assert.equal(loserAborted, true);
});
await checkAsync("race: all fail -> null; throw counts as fail", async () => {
  const r = await latency.raceFirstSuccess([
    { name: "a", run: async () => null },
    {
      name: "b",
      run: async () => {
        throw new Error("boom");
      },
    },
  ]);
  assert.equal(r, null);
});

// --- F. Voice condense ---------------------------------------------
check("voice condense: >=3 pending joins, transcript untouched", () => {
  assert.equal(latency.shouldCondenseVoiceQueue(2), false);
  assert.equal(latency.shouldCondenseVoiceQueue(3), true);
  assert.equal(latency.joinVoiceTexts([" One. ", "", "Two."]), "One. Two.");
});

// --- Code-mix prompt -------------------------------------------------
check("prompt: code-mix instruction, names/numbers, output-only, compact", () => {
  const prompt = latency.buildInterpreterPrompt("Hindi", "English", "\nctx");
  assert.match(prompt, /mix languages/);
  assert.match(prompt, /Hinglish/);
  assert.match(prompt, /exact meaning/);
  assert.match(prompt, /keep names\/numbers/);
  assert.match(prompt, /leave no fragment untranslated/);
  assert.match(prompt, /output ONLY the translation/);
  assert.ok(prompt.length < 800, `prompt compact: ${prompt.length} chars`);
});
check("routes use the shared prompt builder (no drift)", () => {
  for (const route of ["app/api/v4/translate/route.ts", "app/api/groq-translate/route.ts"]) {
    const src = readFileSync(join(ROOT, route), "utf8");
    assert.ok(src.includes("buildInterpreterPrompt(fromName, toName, contextBlock)"), route);
  }
});
check("STT legs send language auto (code-mix capture), Live auto-detect", () => {
  const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
  assert.ok(v4.includes("inputAudioTranscription: { languageCodes: [] }"), "live auto");
  assert.ok(!v4.includes('form.append("language", this.sourceLang)'), "no pinned chunked leg");
  assert.ok((v4.match(/form\.append\("language", "auto"\)/g) ?? []).length >= 3);
  const groq = readFileSync(join(ROOT, "lib/call-groq.ts"), "utf8");
  assert.ok(groq.includes('form.append("language", "auto")'));
  const orClient = readFileSync(join(ROOT, "lib/openrouter-client.ts"), "utf8");
  assert.match(orClient, /preserve code-mixed words as heard/);
});

// --- LID on code-mixed samples ---------------------------------------
check("lid: native-script mixes label dominant language, not flip-flop", () => {
  const empty = { priorSegments: [] };
  assert.equal(lid.tagStableSegment("मुझे कल office जाना है, meeting दस बजे है", empty).dominant, "hi");
  assert.equal(lid.tagStableSegment("నేను రేపు office కి వస్తాను, meeting ఉంది", empty).dominant, "te");
  assert.equal(lid.tagStableSegment("કાલે meeting છે, તમે time પર આવજો", empty).dominant, "gu");
  assert.equal(lid.tagStableSegment("One sentence I translated was there", empty).dominant, "en");
});
check("lid: Roman Hinglish is detected code-switched (same-lang guard exempt)", () => {
  const r = lid.tagStableSegment("Kal meeting hai, please time par aa jana", { priorSegments: [] });
  assert.equal(r.codeSwitch, true);
  const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
  assert.ok(v4.includes("detectedLang === this.targetLang && !lid.codeSwitch"));
});

// --- Groq streaming leg + reasoning_effort guard ---------------------
function sseResponse(deltas, status = 200) {
  const body = deltas
    .map((d) => `data: ${JSON.stringify({ choices: [{ delta: { content: d } }] })}\n`)
    .join("") + "data: [DONE]\n";
  return new Response(body, { status, headers: { "Content-Type": "text/event-stream" } });
}
await checkAsync("groq stream: reasoning_effort low + stream:true, deltas in order", async () => {
  let seenBody = null;
  const got = [];
  const r = await trial.groqTranslateLlamaStream({
    apiKey: "k",
    systemPrompt: "s",
    userText: "u",
    fetchFn: async (_url, init) => {
      seenBody = JSON.parse(init.body);
      return sseResponse(["नम", "स्ते"]);
    },
    onDelta: (d) => got.push(d),
  });
  assert.equal(r.ok, true);
  assert.equal(r.text, "नमस्ते");
  assert.deepEqual(got, ["नम", "स्ते"]);
  assert.equal(seenBody.reasoning_effort, "low");
  assert.equal(seenBody.stream, true);
});
await checkAsync("groq stream: 400 on reasoning_effort retries without it", async () => {
  const bodies = [];
  const r = await trial.groqTranslateLlamaStream({
    apiKey: "k",
    systemPrompt: "s",
    userText: "u",
    fetchFn: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      if (bodies.length === 1) return new Response("{}", { status: 400 });
      return sseResponse(["ok"]);
    },
    onDelta: () => {},
  });
  assert.equal(r.ok, true);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].reasoning_effort, "low");
  assert.equal("reasoning_effort" in bodies[1], false);
});
await checkAsync("groq non-stream: reasoning_effort low sent", async () => {
  let seenBody = null;
  const r = await trial.groqTranslateLlama({
    apiKey: "k",
    systemPrompt: "s",
    userText: "u",
    fetchFn: async (_url, init) => {
      seenBody = JSON.parse(init.body);
      return Response.json({ choices: [{ message: { content: "done" } }] });
    },
  });
  assert.equal(r.ok, true);
  assert.equal(seenBody.reasoning_effort, "low");
});

// --- translateV4Stream fallback semantics ----------------------------
await checkAsync("stream chain: groq fails pre-token -> openrouter whole delta", async () => {
  const events = [];
  const r = await v4translate.translateV4Stream({
    systemPrompt: "s",
    userText: "u",
    groqKey: "g",
    openRouterKey: "o",
    fetchFn: async (url) => {
      if (String(url).includes("groq.com")) return new Response("{}", { status: 502 });
      return Response.json({ choices: [{ message: { content: "fallback text" } }] });
    },
    onDelta: (t) => events.push(["delta", t]),
    onReset: () => events.push(["reset"]),
  });
  assert.equal(r.ok, true);
  assert.equal(r.via, "openrouter-d");
  assert.deepEqual(events, [["delta", "fallback text"]]);
});
await checkAsync("stream chain: mid-stream failure -> reset then fallback", async () => {
  const events = [];
  const r = await v4translate.translateV4Stream({
    systemPrompt: "s",
    userText: "u",
    groqKey: "g",
    openRouterKey: "o",
    fetchFn: async (url) => {
      if (String(url).includes("groq.com")) {
        // One delta, then the body dies.
        let pulls = 0;
        const stream = new ReadableStream({
          pull(controller) {
            pulls += 1;
            if (pulls === 1) {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: "part" } }] })}\n`,
                ),
              );
            } else {
              controller.error(new Error("upstream died"));
            }
          },
        });
        return new Response(stream, { status: 200 });
      }
      return Response.json({ choices: [{ message: { content: "whole fallback" } }] });
    },
    onDelta: (t) => events.push(["delta", t]),
    onReset: () => events.push(["reset"]),
  });
  assert.equal(r.ok, true);
  assert.deepEqual(events, [["delta", "part"], ["reset"], ["delta", "whole fallback"]]);
});
await checkAsync("stream chain: groqOnly (speculative) never calls openrouter", async () => {
  let openRouterCalled = false;
  const r = await v4translate.translateV4Stream({
    systemPrompt: "s",
    userText: "u",
    groqKey: "g",
    openRouterKey: "o",
    groqOnly: true,
    fetchFn: async (url) => {
      if (String(url).includes("openrouter")) openRouterCalled = true;
      return new Response("{}", { status: 502 });
    },
    onDelta: () => {},
    onReset: () => {},
  });
  assert.equal(r.ok, false);
  assert.equal(openRouterCalled, false);
});

// --- translate-chain reasoning_effort --------------------------------
await checkAsync("translate-chain groq leg: reasoning_effort low, 400 retry sans param", async () => {
  const bodies = [];
  const r = await chain.translateWithFallback({
    systemPrompt: "s",
    userText: "u",
    groqKey: "g",
    openRouterKey: null,
    fetchFn: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      if (bodies.length === 1) return new Response("{}", { status: 400 });
      return Response.json({ choices: [{ message: { content: "done" } }] });
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.via, "groq");
  assert.equal(bodies[0].reasoning_effort, "low");
  assert.equal("reasoning_effort" in bodies[1], false);
});

console.log(`\nv5-latency: ${passed} checks passed`);
