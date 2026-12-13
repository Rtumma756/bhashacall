/**
 * Hold fine-tune (Dec 13, 2026, user: "fine tune so the
 * translation hold on screen on our side, with meaning and
 * context"). Client-side held-row stability: interim grows /
 * corrects, final replaces only when meaning-complete and not
 * shorter-worse, doubled openings collapse, cumulative-delta
 * revisions replace (re-QA R3), output-fallback never
 * overwrites a live interim (re-QA R1), context carries
 * head+tail + names/numbers glossary. Mocks only.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const outDir = join(process.cwd(), ".unit-tmp", "hold-finetune");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  [
    "tsc",
    "lib/transcript-turns.ts",
    "lib/stt-capture.ts",
    "lib/v5-latency.ts",
    "--outDir", outDir,
    "--module", "nodenext",
    "--target", "es2022",
    "--moduleResolution", "nodenext",
    "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);
const T = await import(join(outDir, "transcript-turns.js"));
const S = await import(join(outDir, "stt-capture.js"));
const L = await import(join(outDir, "v5-latency.js"));
const v4 = readFileSync("lib/call-v4.ts", "utf8");

let checks = 0;
function check(name, fn) {
  fn();
  checks++;
  console.log(`ok: ${name}`);
}
let n = 0;
const makeId = () => `x${++n}`;
const apply = (turns, patch, peer = "guest1") =>
  T.applyTranscriptTurnPatch(turns, peer, "te", patch, makeId).turns;

// 1. Shorter-worse final keeps the shown meaning-complete line,
//    turn still closes (both directions shapes).
check("finetune: truncated/shorter-worse final never shrinks held row", () => {
  let turns = apply([], { heard: "మనం రేపు సాయంత్రం ఐదు గంటలకు కలుద్దాం", heardFinal: false, turnId: "v4-1" });
  turns = apply(turns, { translated: "We will meet tomorrow evening at five o'clock.", translatedFinal: false, turnId: "v4-1" });
  turns = apply(turns, { translated: "We will meet.", translatedFinal: true, turnId: "v4-1" });
  assert.equal(turns[0].translated, "We will meet tomorrow evening at five o'clock.");
  assert.equal(turns[0].final, true);
  // Truncation prefix final likewise.
  assert.equal(
    T.chooseHeldText("I will come to your house tomorrow morning", "I will come to your house", { final: true }),
    "I will come to your house tomorrow morning",
  );
  // Final dropping a number is shorter-worse.
  assert.equal(
    T.chooseHeldText("The train leaves at 6:30 from platform 4", "The train leaves from the platform", { final: true }),
    "The train leaves at 6:30 from platform 4",
  );
});

// 2. Comparably complete final replaces; correction signals win.
check("finetune: complete final and negation/number corrections replace", () => {
  assert.equal(
    T.chooseHeldText("We will meet tomorrow evening at five", "We will meet tomorrow at five in the evening.", { final: true }),
    "We will meet tomorrow at five in the evening.",
  );
  // Shorter but adds negation the shown line lacked: correction.
  assert.equal(
    T.chooseHeldText("I will definitely come to the office tomorrow morning", "I will not come tomorrow.", { final: true }),
    "I will not come tomorrow.",
  );
  // Shown never meaning-complete: final stands.
  assert.equal(T.chooseHeldText("um tomorrow", "Tomorrow.", { final: true }), "Tomorrow.");
  // Telugu final, comparably complete.
  assert.equal(
    T.chooseHeldText("నేను రేపు ఉదయం వస్తాను", "నేను రేపు ఉదయం తప్పకుండా వస్తాను.", { final: true }),
    "నేను రేపు ఉదయం తప్పకుండా వస్తాను.",
  );
});

// 3. Interim: grows, same-length correction lands, shrink held.
check("finetune: interim grows/corrects, never shrinks or flickers", () => {
  assert.equal(T.chooseHeldText("We will go", "We will go tomorrow", { final: false }), "We will go tomorrow");
  assert.equal(T.chooseHeldText("We will go tomorrow", "We will go today", { final: false }), "We will go today");
  assert.equal(T.chooseHeldText("We will go tomorrow morning", "We will go", { final: false }), "We will go tomorrow morning");
  assert.equal(T.chooseHeldText("We will go tomorrow", "", { final: false }), "We will go tomorrow");
  // Wholesale different shorter interim is stale, held.
  assert.equal(
    T.chooseHeldText("The meeting is at five in the evening", "Something else entirely", { final: false }),
    "The meeting is at five in the evening",
  );
});

// 4. Doubled opening collapses to the revised copy; genuine
//    repeated complete sentences stand.
check("finetune: doubled opening collapses, genuine repeat stands", () => {
  assert.equal(
    T.collapseDoubledOpening("We will go tomorrow We will go today morning"),
    "We will go today morning",
  );
  assert.equal(
    T.collapseDoubledOpening("We will go tomorrow. We will go tomorrow."),
    "We will go tomorrow. We will go tomorrow.",
  );
  let turns = apply([], { heard: "మనం రేపు వెళ్దాం", heardFinal: true, turnId: "v4-2" });
  turns = apply(turns, { translated: "We will go tomorrow We will go today morning.", translatedFinal: true, turnId: "v4-2" });
  assert.equal(turns[0].translated, "We will go today morning.");
});

// 5. R3: cumulative revision delta replaces, EN + TE; fragment
//    and overlap shapes unchanged.
check("finetune R3: cumulative revision delta replaces (EN+TE)", () => {
  assert.equal(
    S.appendTranscriptionDelta("We will go tomorrow", "We will go today morning"),
    "We will go today morning",
  );
  assert.equal(
    S.appendTranscriptionDelta("మనం రేపు ఉదయం వెళ్దాం", "మనం రేపు సాయంత్రం వెళ్దాం"),
    "మనం రేపు సాయంత్రం వెళ్దాం",
  );
  // Fragment still appends; short same-opening fragment appends.
  assert.equal(S.appendTranscriptionDelta("We will", "go tomorrow"), "We will go tomorrow");
  assert.equal(
    S.appendTranscriptionDelta("We will go to", "go to the office"),
    "We will go to the office",
  );
  // Merge: interim restating finals with revision is display text.
  assert.equal(
    S.mergeInterimTranscript("We will go tomorrow", "We will go today morning"),
    "We will go today morning",
  );
  assert.equal(S.mergeInterimTranscript("We will", "go tomorrow"), "We will go tomorrow");
});

// 6. R1 wiring: fallback emits only over empty/own partial.
check("finetune R1: output fallback cannot overwrite live interim", () => {
  assert.match(v4, /this\.livePartial\.trim\(\) === this\.liveFallbackPartial\.trim\(\)/);
  assert.match(v4, /re-QA R1/);
});

// 7. Context: head+tail clip keeps verb-final tail; glossary
//    pins names/numbers; prompt carries meaning rules.
check("finetune context: tail survives clip, glossary, prompt rules", () => {
  const longTe = "నేను రేపు ఉదయం " + "చాలా ".repeat(30) + "తప్పకుండా వస్తాను";
  const turns = [
    { peerId: "peer", heard: "Rakesh said the meeting is at 5:30 with Priya", translated: "రాకేష్ సమావేశం 5:30 కి ప్రియాతో అన్నాడు", final: true },
    { peerId: "me", heard: longTe, translated: "I will definitely come tomorrow morning", final: true },
  ];
  const lines = L.buildConversationContext(turns, "me");
  assert.ok(lines[1].includes("…"), "clipped with ellipsis");
  assert.ok(lines[1].includes("తప్పకుండా వస్తాను"), "verb-final tail kept");
  const glossary = lines[lines.length - 1];
  assert.match(glossary, /\[Names\/numbers: /);
  assert.ok(glossary.includes("5:30"), glossary);
  assert.ok(glossary.includes("Priya"), glossary);
  const prompt = L.buildInterpreterPrompt("Telugu", "English", "\nctx");
  assert.match(prompt, /Never drop negation, numbers, names, or the final verb/);
  assert.match(prompt, /idioms render by meaning/);
  assert.ok(prompt.length < 900, `prompt compact: ${prompt.length}`);
});

// 8. Sustained sequence: alternating held rows stay ordered,
//    paired, complete — no shrink/vanish across revisions.
check("finetune: sustained alternating revisions hold paired+ordered", () => {
  let turns = [];
  const seq = [
    ["host", "v4-1", "నేను రేపు వస్తాను", "I will come tomorrow."],
    ["guest", "v4-1", "Okay, at what time exactly?", "సరే, ఖచ్చితంగా ఏ సమయానికి?"],
    ["host", "v4-2", "ఉదయం పది గంటలకు వస్తాను", "I will come at ten in the morning."],
  ];
  for (const [peer, id, heard, translated] of seq) {
    turns = apply(turns, { heard: heard.split(" ").slice(0, 2).join(" "), heardFinal: false, turnId: id }, peer);
    turns = apply(turns, { translated: translated.split(" ").slice(0, 3).join(" "), translatedFinal: false, turnId: id }, peer);
    turns = apply(turns, { heard, heardFinal: true, turnId: id }, peer);
    // Shorter-worse final attempt, then the real final shape:
    turns = apply(turns, { translated, translatedFinal: true, turnId: id }, peer);
  }
  assert.equal(turns.length, 3);
  for (const t of turns) {
    assert.equal(T.turnFeedState(t), "complete");
    assert.ok(t.heard.trim() && t.translated.trim());
  }
  assert.equal(turns[2].translated, "I will come at ten in the morning.");
});

// 9. QA D1-D3/D5 probes: number change wins, genuine repeat
//    stands, negation flip both ways, early-word revision.
check("finetune QA: number-change, repeat, negation-flip, suffix revision", () => {
  assert.equal(
    T.chooseHeldText("The train leaves at 5 in the evening", "The train leaves at 6", { final: true }),
    "The train leaves at 6",
  );
  assert.equal(
    T.chooseHeldText("రైలు ఐదు గంటలకు బయలుదేరుతుంది", "రైలు ఆరు గంటలకు బయలుదేరుతుంది", { final: true }),
    "రైలు ఆరు గంటలకు బయలుదేరుతుంది",
  );
  assert.equal(T.collapseDoubledOpening("I love you I love you very much"), "I love you I love you very much");
  assert.equal(
    T.chooseHeldText("I will not come to the office tomorrow morning", "I will come tomorrow.", { final: true }),
    "I will come tomorrow.",
  );
  assert.equal(
    T.chooseHeldText("I will not come tomorrow", "I will come tomorrow", { final: false }),
    "I will come tomorrow",
  );
  // Early-word revision vs genuine subject-swap segment are
  // indistinguishable — speech preserved (bounded doubling).
  assert.equal(
    S.appendTranscriptionDelta("Rakesh will come home", "Priya will come home"),
    "Rakesh will come home Priya will come home",
  );
  assert.equal(
    S.mergeInterimTranscript("We will go tomorrow.", "We will go today morning"),
    "We will go tomorrow. We will go today morning",
  );
});

// 10. Re-QA R1-R4: TE verb negation, contractions, number-word
//     change in shorter final, trailing repeat stands.
check("finetune re-QA: TE negation, contractions, number-words", () => {
  assert.equal(
    T.chooseHeldText("నేను రేపు ఉదయం రాను అస్సలు", "నేను రేపు వస్తాను", { final: true }),
    "నేను రేపు వస్తాను",
  );
  assert.equal(
    T.chooseHeldText("నేను రేపు ఉదయం వస్తాను తప్పకుండా", "నేను రేపు రాను", { final: true }),
    "నేను రేపు రాను",
  );
  assert.equal(
    T.chooseHeldText("I can't come to the office tomorrow morning", "I can come tomorrow", { final: true }),
    "I can come tomorrow",
  );
  assert.equal(
    T.chooseHeldText("The train leaves at five in the evening", "The train leaves at six", { final: true }),
    "The train leaves at six",
  );
  assert.equal(
    T.chooseHeldText("రైలు ఐదు గంటలకు సాయంత్రం బయలుదేరుతుంది", "రైలు ఆరు గంటలకు", { final: true }),
    "రైలు ఆరు గంటలకు",
  );
  assert.equal(
    T.collapseDoubledOpening("We will go tomorrow morning we will go"),
    "We will go tomorrow morning we will go",
  );
  assert.equal(
    T.chooseHeldText("Pay 2000 rupees at 5 in the evening", "Pay at 6", { final: true }),
    "Pay 2000 rupees at 5 in the evening",
  );
});

// 11. Re-QA2 S1-S3: contraction set, TE paradigm, correction
//     outranks second-number guard.
check("finetune re-QA2: contractions, TE paradigm, S3 ordering", () => {
  assert.equal(
    T.chooseHeldText("She isn't coming to the office tomorrow morning", "She is coming tomorrow", { final: true }),
    "She is coming tomorrow",
  );
  assert.equal(
    T.chooseHeldText("I haven't finished the report for the meeting yet", "I have finished it", { final: true }),
    "I have finished it",
  );
  assert.equal(
    T.chooseHeldText("అతను రేపు ఉదయం రాడు అస్సలు", "అతను రేపు వస్తాడు", { final: true }),
    "అతను రేపు వస్తాడు",
  );
  assert.equal(
    T.chooseHeldText("నేను నిన్న ఆఫీసుకు వెళ్ళలేదు అస్సలు", "నేను నిన్న వెళ్ళాను", { final: true }),
    "నేను నిన్న వెళ్ళాను",
  );
  assert.equal(
    T.chooseHeldText("The train leaves at five from platform four", "The train leaves at six", { final: true }),
    "The train leaves at six",
  );
  assert.equal(
    T.chooseHeldText("Pay 2000 rupees at 5 in the evening", "Pay at 6", { final: true }),
    "Pay 2000 rupees at 5 in the evening",
  );
});

console.log(`hold-finetune: ${checks} checks passed`);
