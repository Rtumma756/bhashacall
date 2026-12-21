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
check("speculative: first of turn at 2 words, then >=3 or clause (Dec 13 parity)", () => {
  const st = latency.newSpeculativeGateState();
  assert.equal(latency.shouldSpeculate("kal meeting", st, 1000), false, "Astra: default cap 0 RPM");
  assert.equal(latency.shouldSpeculate("kal meeting", st, 1000, { maxPerMin: 10 }), true, "gate logic isolated");
  assert.equal(latency.shouldSpeculate("kal meeting hai", st, 1000, { maxPerMin: 10 }), true);
  assert.equal(latency.shouldSpeculate("kal meeting hai subah", st, 1000, { maxPerMin: 10 }), true);
  assert.equal(latency.shouldSpeculate("theek hai.", st, 1000, { maxPerMin: 10 }), true);
  assert.equal(latency.shouldSpeculate("", st, 1000), false);
});
check("speculative: throttle gap + new-words rule + same text", () => {
  const st = latency.newSpeculativeGateState();
  latency.recordSpeculativeCall(st, "kal meeting hai subah das", 1000);
  // Too soon (gap 300ms, Dec 20 pickup).
  assert.equal(latency.shouldSpeculate("kal meeting hai subah das baje", st, 1250, { maxPerMin: 10 }), false);
  // 1 new word re-arms (Dec 13 parity; cap lifted to isolate gap rule).
  assert.equal(latency.shouldSpeculate("kal meeting hai subah das baje", st, 3000, { maxPerMin: 10 }), true);
  // 2 new words.
  assert.equal(latency.shouldSpeculate("kal meeting hai subah das baje office", st, 3000, { maxPerMin: 10 }), true);
  // Clause closed re-arms even with 1 new word.
  assert.equal(latency.shouldSpeculate("kal meeting hai subah das baje.", st, 3000, { maxPerMin: 10 }), true);
  // Same text never re-fires.
  assert.equal(latency.shouldSpeculate("kal meeting hai subah das", st, 9000), false);
});
check("speculative: cap 0/min Astra + gate cap logic + 429 shed + turn reset", () => {
  // Dec 16 math: shared Groq gpt-oss is 10 RPM (not 30). Both
  // directions speculative = 2 x 2 = 4/min, leaving >=6/min for
  // finals/rescue; group calls disable speculation entirely.
  assert.equal(latency.SPEC_MAX_PER_MIN, 0);
  assert.equal(latency.speculativeMaxPerMin(2), 0);
  assert.equal(latency.speculativeMaxPerMin(3), 0);
  assert.equal(latency.speculativeMaxPerMin(1), 0);
  const st = latency.newSpeculativeGateState();
  for (let i = 0; i < 1; i++) {
    latency.recordSpeculativeCall(st, `word one two three ${i} extra words here`, i * 2000);
  }
  assert.equal(
    latency.shouldSpeculate("completely new sentence with enough words", st, 20000),
    false,
    "2nd speculative call inside a minute is capped",
  );
  assert.equal(
    latency.shouldSpeculate("completely new sentence with more than enough words in it now", st, 70000, { maxPerMin: 1 }),
    true,
    "cap window slides",
  );
  st.shedUntilMs = 80000;
  assert.equal(latency.shouldSpeculate("another new sentence with more than enough words in it now", st, 70000), false);
  latency.resetSpeculativeTurn(st);
  assert.equal(st.lastText, "");
  assert.ok(st.callTimesMs.length > 0, "rolling cap survives turn reset");
  // D7: the min gap survives turn reset too — a next-turn
  // partial 200 ms after the last speculative call cannot fire.
  const st2 = latency.newSpeculativeGateState();
  latency.recordSpeculativeCall(st2, "kal meeting hai subah das", 1000);
  latency.resetSpeculativeTurn(st2);
  assert.equal(latency.shouldSpeculate("dusri baat hai abhi suno", st2, 1200), false);
  assert.equal(latency.shouldSpeculate("dusri baat hai abhi suno", st2, 2300, { maxPerMin: 10 }), true);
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
check("remainder: suffix after spoken prefix; revised final voices opening (D4)", () => {
  assert.equal(
    latency.unspokenRemainder("I will come tomorrow morning.", "I will come"),
    "tomorrow morning.",
  );
  assert.equal(latency.unspokenRemainder("Full final text.", ""), "Full final text.");
  assert.equal(latency.unspokenRemainder("Same text.", "Same text."), "");
  // D4 (QA probe sentence): fallback revised the opening —
  // the WHOLE replacement is voiced, opening clause included
  // (the old rule returned only "Then we talk." and the
  // opening meaning was never spoken in the final wording).
  assert.equal(
    latency.unspokenRemainder("Tomorrow I will come. Then we talk.", "I will come tomorrow."),
    "Tomorrow I will come. Then we talk.",
  );
  assert.equal(
    latency.finalRevisesSpokenPrefix("Tomorrow I will come. Then we talk.", "I will come tomorrow."),
    true,
  );
  assert.equal(latency.finalRevisesSpokenPrefix("I will come tomorrow. Then we talk.", "I will come tomorrow."), false);
  assert.equal(latency.finalRevisesSpokenPrefix("Anything.", ""), false);
});

// --- E. Context builder --------------------------------------------
check("context: both sides, speaker-tagged, last 6, head+tail clip, glossary (Dec 13 fine-tune)", () => {
  const turns = [
    { peerId: "me", heard: "Kal meeting hai", translated: "Meeting is tomorrow", final: true },
    { peerId: "peer", heard: "Theek hai, das baje", translated: "Okay, at ten", final: true },
    { peerId: "peer", heard: "unfinished", translated: "", final: false },
    { peerId: "me", heard: "x".repeat(100), translated: "y".repeat(100), final: true },
    { peerId: "peer", heard: "same lang", translated: "", final: true, sameLanguage: true },
    { peerId: "me", heard: "last one", translated: "last translated", final: true },
  ];
  const lines = latency.buildConversationContext(turns, "me");
  // Dec 13 fine-tune pin change: window 4 -> 6 turns (all 5
  // final turns now ride), per-side 38 -> 80 head+tail clip
  // (verb-final tail survives), glossary line appended.
  assert.equal(lines.length, 5);
  assert.ok(lines[0].startsWith("[Me] Kal meeting hai"));
  assert.ok(lines[2].startsWith("[Me] " + "x".repeat(44) + "…"));
  assert.ok(lines[2].endsWith("x".repeat(35) + " => " + "y".repeat(44) + "…" + "y".repeat(35)));
  assert.equal(lines[3], "[Peer] same lang");
  assert.equal(lines[4], "[Me] last one => last translated");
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

check("parsers: final line without trailing newline is parsed on flush (D7)", () => {
  const p = latency.createNdjsonEventParser();
  assert.deepEqual(p.push('{"t":"delta","text":"tail"}'), []);
  assert.deepEqual(p.flush(), [{ t: "delta", text: "tail" }]);
  assert.deepEqual(p.flush(), [], "second flush is empty");
  const sse = latency.createSseDeltaParser();
  assert.deepEqual(sse.push('data: {"choices":[{"delta":{"content":"tail"}}]}'), []);
  assert.deepEqual(sse.flush(), ["tail"]);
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
  assert.ok(prompt.length < 900, `prompt compact: ${prompt.length} chars`); // Dec 13 fine-tune: meaning/person/idiom rules, still bounded
});
check("routes use the shared prompt builder (no drift)", () => {
  for (const route of ["app/api/v4/translate/route.ts", "app/api/groq-translate/route.ts"]) {
    const src = readFileSync(join(ROOT, route), "utf8");
    assert.ok(src.includes("buildInterpreterPrompt(fromName, toName, contextBlock)"), route);
  }
});
check("STT legs send language auto (code-mix capture), Live auto-detect", () => {
  const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
  // Dec 13 accent round: bare [] auto-detect misheard accented
  // HI/GU as other languages; selected-first candidates, all
  // pair + English kept so code-mix still transcribes; other
  // pair languages are not offered (Gujarati silence lock).
  assert.ok(v4.includes("asrLanguageCodes(this.sourceLang, [this.sourceLang, this.targetLang])"), "live pair-locked candidates (Dec 16)");
  assert.ok(!v4.includes('form.append("language", this.sourceLang)'), "no pinned chunked leg");
  assert.ok((v4.match(/buildSttFormData\(/g) ?? []).length >= 3); // Dec 13 parity: pinned payload builder (language=auto inside)
  const groq = readFileSync(join(ROOT, "lib/call-groq.ts"), "utf8");
  assert.ok(groq.includes('buildSttFormData("groq-whisper", wav, undefined, this.sourceLang)')); // pinned builder sends language=auto + speakerLang hint (Dec 13 accent)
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
      if (bodies.length === 1)
        return Response.json(
          { error: { message: "reasoning_effort is not supported", param: "reasoning_effort" } },
          { status: 400 },
        );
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
      if (bodies.length === 1)
        return Response.json(
          { error: { message: "reasoning_effort is not supported", param: "reasoning_effort" } },
          { status: 400 },
        );
      return Response.json({ choices: [{ message: { content: "done" } }] });
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.via, "groq");
  assert.equal(bodies[0].reasoning_effort, "low");
  assert.equal("reasoning_effort" in bodies[1], false);
});


// --- Dec 11 fix round (QA D1-D7) ------------------------------------
check("D1 voice gate: silent seq2 cannot orphan translating seq1", () => {
  // QA repro: seq1 flushes and is still translating; silent
  // seq2 terminates first and skips. The gate (initialised at
  // seq 1) must stay on seq1; seq1's voice then plays and the
  // turn delivers; only then does the gate pass seq2.
  const gate = latency.newVoiceGateState(1);
  const pending = new Map(); // seq -> parts (mirrors call-v4 drain)
  const played = [];
  latency.voiceGateSkip(gate, 2); // seq2 silent, terminates first
  assert.equal(gate.nextSeq, 1, "skip never jumps the gate past seq1");
  assert.equal(latency.voiceGateAdvanceSkipped(gate), 0, "drain waits on seq1");
  pending.set(1, ["seq1 translation"]); // seq1 clause/final enqueues late
  // Drain: speak gate seq, advance, then pass skipped seq2.
  played.push(...pending.get(gate.nextSeq));
  pending.delete(gate.nextSeq);
  gate.nextSeq += 1; // onPlayed -> delivered
  assert.equal(latency.voiceGateAdvanceSkipped(gate), 1, "gate passes skipped seq2 after seq1");
  assert.equal(gate.nextSeq, 3);
  assert.deepEqual(played, ["seq1 translation"], "seq1 voice played, not orphaned");
  // Source: gate initialised at construction, no lazy jump.
  const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
  assert.ok(v4.includes("newVoiceGateState(1)"));
  assert.ok(!v4.includes("voiceOverNextSeq"), "lazy gate init deleted");
});

check("D2 rescue eligibility: declared-language match never blocks rescue", () => {
  const turn = {
    peerId: "peer", final: false, heard: "Kal meeting hai, please time par aa jana",
    heardFinal: true, heardFinalAt: 1000, at: 900,
  };
  // (a) both sides declared English / code-mix: rescuable —
  // eligibility takes no declared-language input at all.
  assert.equal(latency.isRescuableHeardFinal(turn, "peer", 2000), true);
  assert.equal(latency.isRescuableHeardFinal(turn, "peer", 2000, 6000), false, "lag watchdog waits for staleness");
  assert.equal(latency.isRescuableHeardFinal(turn, "peer", 8000, 6000), true, "stale heard-final rescues");
  assert.equal(latency.isRescuableHeardFinal({ ...turn, heardFinal: false }, "peer", 8000), false);
  assert.equal(latency.isRescuableHeardFinal({ ...turn, final: true }, "peer", 8000), false);
  const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
  assert.ok(!page.includes("if (!from || from === to) return;"), "D2a early-return deleted");
  // Dec 13 translation-quality: rescue still detects from
  // "auto" (code-mix), now anchored by the speaker's selected
  // language so the pair never flips on a mixed opening.
  assert.ok(page.includes('text: turn.heard, from: "auto"') && page.includes("speakerLang: turn.fromLang ?? undefined"),
    "rescue runs from auto + speakerLang anchor");
  // (b) watchdog sweep is engine-independent: no live/v4 gate
  // on the rescue call, parked rescue re-fires after fail-over.
  assert.ok(!page.includes("continue;\n      }\n      void rescuePendingTurns(rec.id"),
    "watchdog does not skip engineless peers");
  assert.ok(page.includes("rescue regardless of which engine is up"));
});

check("D3 speculative guards: filler/same-language blocked, code-mix exempt", () => {
  const base = { fillerOnly: false, detectedLang: "hi", targetLang: "en", codeSwitch: false, romanTeGuMarkers: false };
  assert.equal(latency.speculativeBlockedReason(base), null);
  // Filler partial: gate alone would fire ("um um um um" is 4
  // words) — the guard blocks it, so 0 POSTs.
  const st = latency.newSpeculativeGateState();
  assert.equal(latency.shouldSpeculate("um um um um", st, 10000, { maxPerMin: 10 }), true, "pure gate alone would fire");
  assert.equal(latency.speculativeBlockedReason({ ...base, fillerOnly: true }), "filler-only");
  assert.equal(
    latency.speculativeBlockedReason({ ...base, detectedLang: "en" }),
    "same-language",
  );
  assert.equal(
    latency.speculativeBlockedReason({ ...base, detectedLang: "en", codeSwitch: true }),
    null,
    "code-switched partial exempt, as finals",
  );
  assert.equal(
    latency.speculativeBlockedReason({ ...base, detectedLang: "en", romanTeGuMarkers: true }),
    null,
    "Roman te/gu markers exempt (D5)",
  );
  const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
  const maybe = v4.slice(v4.indexOf("private maybeSpeculate"), v4.indexOf("private maybeSpeculate") + 4000);
  assert.ok(maybe.includes("isFillerOnly(text)"), "maybeSpeculate checks filler");
  assert.ok(maybe.includes("speculativeBlockedReason"), "maybeSpeculate applies guards");
  assert.ok(maybe.includes("isBleedSegment"), "maybeSpeculate checks bleed");
  // Dec 11 hold round: dropped turn HOLDS (promote/rescue);
  // only no-speech/bleed force-removes (page outcome handler).
  const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
  assert.ok(page.includes("holdActionForDroppedTurn(turn, outcome, detail)"), "dropped turn holds, not vanishes");
  assert.ok(page.includes("{ remove: true, removeForce: true, turnId }"), "no-speech/bleed force-remove only");
});

check("D5 Roman Telugu/Gujarati code-mix detected (QA case 8 + Gujarati)", () => {
  const empty = { priorSegments: [] };
  const te = lid.tagStableSegment(
    "Traffic chala ekkuva undi, I will be late by ten minutes.", empty);
  assert.equal(te.codeSwitch, true, "Roman Telugu mix is a code switch");
  assert.equal(lid.hasRomanTeGuMarkers(
    "Traffic chala ekkuva undi, I will be late by ten minutes.", "en"), true);
  const gu = lid.tagStableSegment(
    "Traffic bau vadhaare chhe, I will be late by ten minutes.", empty);
  assert.equal(gu.codeSwitch, true, "Roman Gujarati mix is a code switch");
  assert.equal(lid.hasRomanTeGuMarkers(
    "Traffic bau vadhaare chhe, I will be late by ten minutes.", "en"), true);
  // Scattered markers (absorbed 1-word runs) still trip the net.
  assert.equal(lid.hasRomanTeGuMarkers(
    "Traffic ekkuva hai and the situation undi bad", "en"), true);
  // Pure English / pure target speech does not.
  assert.equal(lid.hasRomanTeGuMarkers(
    "The main road is closed and traffic is very heavy today", "en"), false);
  assert.equal(lid.tagStableSegment(
    "The main road is closed and traffic is very heavy today", empty).dominant, "en");
  // Markers in the TARGET language are not a foreign mix.
  assert.equal(lid.hasRomanTeGuMarkers("Traffic chala ekkuva undi", "te"), false);
});

await checkAsync("D6 rescue concurrency cap: at most 3 in flight, FIFO", async () => {
  assert.equal(latency.RESCUE_MAX_CONCURRENT, 3);
  const limiter = latency.createConcurrencyLimiter(latency.RESCUE_MAX_CONCURRENT);
  let inFlight = 0;
  let maxInFlight = 0;
  const order = [];
  await Promise.all(
    Array.from({ length: 8 }, (_, i) => (async () => {
      await limiter.acquire();
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(i);
      await new Promise((r) => setTimeout(r, 10));
      inFlight -= 1;
      limiter.release();
    })()),
  );
  assert.equal(maxInFlight, 3, "never more than 3 rescue POSTs at once");
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7], "waiters granted FIFO");
  assert.equal(limiter.active(), 0);
});

check("D7 reasoning_effort rejection discrimination", () => {
  assert.equal(latency.isReasoningEffortRejection(400,
    { error: { message: "bad param", param: "reasoning_effort" } }), true);
  assert.equal(latency.isReasoningEffortRejection(400,
    { error: { message: "model not found" } }), false);
  assert.equal(latency.isReasoningEffortRejection(400, "{}"), false);
  assert.equal(latency.isReasoningEffortRejection(400, null), false);
  assert.equal(latency.isReasoningEffortRejection(429,
    "reasoning_effort"), false);
});

await checkAsync("D7 groq stream: generic 400 does NOT retry (1 POST)", async () => {
  let calls = 0;
  const r = await trial.groqTranslateLlamaStream({
    apiKey: "k",
    systemPrompt: "s",
    userText: "u",
    fetchFn: async () => {
      calls += 1;
      return Response.json({ error: { message: "model not found" } }, { status: 400 });
    },
    onDelta: () => {},
  });
  assert.equal(r.ok, false);
  assert.equal(calls, 1, "no double-cost retry on a generic 400");
});

await checkAsync("D7 groq stream: trailing delta without newline delivered", async () => {
  const got = [];
  const r = await trial.groqTranslateLlamaStream({
    apiKey: "k",
    systemPrompt: "s",
    userText: "u",
    fetchFn: async () =>
      new Response(
        'data: {"choices":[{"delta":{"content":"first "}}]}\n' +
          'data: {"choices":[{"delta":{"content":"tail"}}]}',
        { status: 200 },
      ),
    onDelta: (d) => got.push(d),
  });
  assert.equal(r.ok, true);
  assert.equal(r.text, "first tail");
  assert.deepEqual(got, ["first ", "tail"]);
});

console.log(`\nv5-latency: ${passed} checks passed`);
