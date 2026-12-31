/** JTCE r13 regression guards — UAT-R13 + ADVERSARIAL-R13.
 * Synthetic only; Rakesh realtime verdict still gates. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-tester-r13");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/jtce-vnext/context-engine.ts", "lib/jtce-vnext/envelope.ts",
  "lib/jtce-vnext/speaker.ts", "lib/jtce-vnext/coordinator.ts",
  "lib/jtce-vnext/leg-pool.ts", "lib/jtce-vnext/flag.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"],
  { cwd: ROOT, stdio: "pipe" });
const CE = await import(join(outDir, "context-engine.js"));
const S = await import(join(outDir, "speaker.js"));
const CO = await import(join(outDir, "coordinator.js"));
const LP = await import(join(outDir, "leg-pool.js"));
const FLAG = await import(join(outDir, "flag.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const css = readFileSync(join(ROOT, "app/globals.css"), "utf8");
let n = 0;
const check = (name, fn) => { fn(); n++; console.log("ok", name); };
const cm = (heard, s, t, cand) =>
  CE.checkMeaning({ heard, sourceLang: s, targetLang: t, candidate: cand });

// Marker bumped r14 (voice root-cause round); r13 guards otherwise stand
check("marker r14", () => {
  assert.match(FLAG.JTCE_SPEAKER_MARKER, /20261230-r14/);
  assert.match(FLAG.JTCE_BUILD_MARKER, /20261230-r14/);
});

// UAT D1/D2/D5/D6 CSS unhide + targets + z-index
check("UAT D1/D2 connected controls unhidden", () => {
  assert.match(css, /\.jt-connected \.ref-mode-pills \{ display: flex !important; \}/);
  assert.match(css, /\.jt-connected \.ref-lang-row \{\s+display: flex !important;/);
  assert.match(css, /\.jt-connected \[data-testid="participants-list"\] \{\s+display: block !important;/);
  assert.match(css, /\.jt-connected \[data-testid="add-someone-sms-btn"\] \{\s+display: inline-flex !important;/);
});
check("UAT D5 lang menu z-index above transcript", () => {
  assert.match(css, /\.jt-connected \.ref-lang-menu \{\s+z-index: 200;/);
  assert.match(css, /\.jt-connected \.ref-lang-row \{[^}]*z-index: 60;/);
});
check("UAT D6 44px targets touched controls", () => {
  for (const re of [/\.jt-connected \.ref-swap-btn \{ width: 44px/,
    /\.jt-connected \.ref-info-btn \{ width: 44px/,
    /\.jt-connected \.ref-mode-pill \{ min-height: 44px/,
    /host-end-all-btn.*min-height: 44px/s,
    /jtce-my-lang-select.*min-height: 44px/]) assert.match(css, re);
});
check("UAT D2 participants from 2, labelled host controls", () => {
  assert.match(page, /participants\.length >= 2 && \(\s+<div className="card mb-3" data-testid="participants-list">/);
  assert.match(page, /Ask to mute/);
  assert.match(page, /aria-label="End call for everyone"/);
});
check("UAT D3 pre-join choice preserved + override notice", () => {
  assert.match(page, /preJoinMode = modeStampRef\.current > 0/);
  assert.match(page, /pendingModeRef\.current = preJoinMode/);
  assert.match(page, /your earlier choice was changed to match/);
});
check("UAT D4 invalid code timely terminal", () => {
  assert.match(page, /attemptNow < 4/);
  assert.match(page, /Room code not found — nobody is waiting/);
  assert.match(page, /attempt \{joinRetry\} of 4/);
  assert.doesNotMatch(page, /attempt \{joinRetry\} of 10/);
});
check("Settings Esc closes", () => {
  assert.match(page, /e\.key === "Escape"\) setSettingsOpen\(false\)/);
});

// Adversarial D1 negation
check("ADV D1 nobody/nothing/neither/none/nowhere/hardly", () => {
  for (const [h, bad] of [
    ["nobody came to the office", "somebody came to the office"],
    ["nothing happened", "something happened"],
    ["neither of them came", "both of them came"],
    ["none of the boxes arrived", "all of the boxes arrived"],
    ["he went nowhere", "he went here"],
    ["she hardly eats", "she eats a lot"],
  ]) assert.equal(cm(h, "en", "en", bad).ok, false, h);
  assert.equal(cm("Nobody came", "en", "te", "ఎవరూ రాలేదు").ok, true);
});
check("ADV D1 without forms EN/HI/TE/GU", () => {
  assert.equal(cm("Come without the money", "en", "hi", "पैसे के बिना आओ").ok, true);
  assert.equal(cm("Come without the money", "en", "te", "డబ్బు లేకుండా రా").ok, true);
  assert.equal(cm("पैसे के बिना आओ", "hi", "en", "Come without the money").ok, true);
  assert.equal(cm("డబ్బు లేకుండా రా", "te", "en", "Come without the money").ok, true);
  assert.equal(cm("પૈસા વગર આવો", "gu", "en", "Come without the money").ok, true);
  assert.equal(cm("पैसे के बिना आओ", "hi", "en", "Come with the money").ok, false);
});

// Adversarial D2 romanized code-mix
check("ADV D2 romanized numbers", () => {
  const nums = (t) => CE.numbersIn(t);
  assert.deepEqual(nums("paanch lakh bhej do"), ["500000"]);
  assert.deepEqual(nums("teen lakh bhej do"), ["300000"]);
  assert.deepEqual(nums("aidu lakshalu ivvandi"), ["500000"]);
  assert.deepEqual(nums("rendu lakshalu"), ["200000"]);
  assert.deepEqual(nums("sava lakh"), ["125000"]);
  assert.deepEqual(nums("paune do lakh"), ["175000"]);
  assert.deepEqual(nums("iravai aidu velu"), ["25000"]);
  assert.deepEqual(nums("do not pay him"), []);
  assert.equal(cm("paanch lakh bhej do", "en", "en", "send one lakh").ok, false);
  assert.equal(cm("paanch lakh bhej do", "en", "en", "send five lakh").ok, true);
});

// Adversarial D4 time/fraction/imperative/name variant
check("ADV D4 half-past/quarter-to/1.5 lakh/sava lakh do", () => {
  assert.deepEqual(CE.numbersIn("meet at half past five"), ["5.5"]);
  assert.deepEqual(CE.numbersIn("quarter to six"), ["5.75"]);
  assert.deepEqual(CE.numbersIn("five forty five"), ["5.75"]);
  assert.deepEqual(CE.numbersIn("pay 1 1/2 lakh"), ["150000"]);
  assert.deepEqual(CE.numbersIn("सवा लाख दो"), ["125000"]);
  assert.equal(cm("meet at half past five", "en", "te", "ఐదున్నరకు కలవండి").ok, true);
  assert.equal(cm("meet at half past five", "en", "en", "meet at five").ok, false);
  assert.equal(cm("quarter to six", "en", "en", "five forty five").ok, true);
  assert.equal(cm("pay Sravan tomorrow", "en", "en", "pay Shravan tomorrow").ok, true);
});

// Adversarial D3 guard-blind deterministic subset
check("ADV D3 question/comparative/gender/unit-binding", () => {
  assert.equal(cm("Will she come tomorrow?", "en", "hi", "वह कल आएगा").ok, false);
  assert.equal(cm("Will she come tomorrow?", "en", "hi", "क्या वह कल आएगी?").ok, true);
  assert.equal(cm("more than fifty", "en", "en", "less than fifty").ok, false);
  assert.equal(cm("More than fifty, less than a hundred", "en", "en",
    "Less than fifty, more than a hundred").ok, false);
  assert.equal(cm("Do not pay Ravi, pay Sravan", "en", "en",
    "Pay Ravi, do not pay Sravan").ok, false);
  assert.equal(cm("Do not pay Ravi, pay Sravan", "en", "en",
    "Do not pay Ravi, pay Sravan please").ok, true);
  assert.equal(cm("2 kg sugar and half kg tea", "en", "en",
    "half kg sugar and 2 kg tea").ok, false);
  assert.equal(cm("2 kg sugar and half kg tea", "en", "en",
    "2 kg sugar and half kg tea").ok, true);
});

// Adversarial D8 context
check("ADV D8 relation pin, junk starters, name eviction, truncation", () => {
  assert.deepEqual(
    CE.extractEntities("my sister Priya called").map((e) => e.value),
    ["Priya (sister)"]);
  assert.deepEqual(CE.extractEntities("Filler Box Gate").map((e) => e.value), []);
  const eng = new CE.ContextEngine("g1");
  eng.append({ utteranceId: "u0", speakerId: "a", heard: "my sister Priya lives in Pune",
    generation: "g1", status: "committed", atMs: 0 });
  for (let i = 1; i <= 20; i++) eng.append({
    utteranceId: `u${i}`, speakerId: "a",
    heard: `gate ${100 + i} code ${200 + i}`,
    generation: "g1", status: "committed", atMs: i });
  assert.match(eng.entityLine() ?? "", /Priya \(sister\)/);
  const long = `${"word ".repeat(30)}do not pay gate 15 ${"more ".repeat(30)}`;
  assert.match(CE.sanitizeContextData(long), /do not pay gate 15/);
});

// Adversarial D9 hold visible <=4
check("ADV D9 visible lines <=4", () => {
  const hold = new S.SpeakerDisplayHold(4);
  for (let i = 0; i < 6; i++) hold.push({ key: `k${i}`, text: `line ${i}` }, i * 100);
  const vis = hold.visible(600);
  assert.ok(vis.length <= 4, `visible ${vis.length}`);
  assert.equal(vis.at(-1).key, "k5");
});

// Adversarial D7 floor waiter reservation
check("ADV D7 floor waiters reserve distinct slots", () => {
  const c = new CO.SessionCoordinator("g");
  assert.equal(c.acquireFloor({ holder: "a", nowMs: 0, durationMs: 2000, roomMode: "remote" }).granted, true);
  const f2 = c.acquireFloor({ holder: "b", nowMs: 100, durationMs: 2000, roomMode: "remote" });
  const f3 = c.acquireFloor({ holder: "c", nowMs: 100, durationMs: 2000, roomMode: "remote" });
  assert.ok(f3.waitMs > f2.waitMs, `f2 ${f2.waitMs} f3 ${f3.waitMs}`);
});

// Adversarial D5 stall deadlines at budget (honest, not faked latency)
check("ADV D5 stall deadlines at budget", () => {
  assert.equal(LP.STALL_DEADLINES_MS.caption, 600);
  assert.equal(LP.STALL_DEADLINES_MS.held, 1500);
  assert.equal(LP.STALL_DEADLINES_MS.voice, 2000);
  assert.equal(LP.stallVerdict({ stage: "held", elapsedMs: 1501 }).stalled, true);
});

// Adversarial D6 retry attempts not burned on closed quota window
check("ADV D6 pending retry waits on closed quota", () => {
  const src = readFileSync(join(ROOT, "lib/jtce-vnext/speaker.ts"), "utf8");
  assert.match(src, /if \(!this\.quotaAvailable\(\)\) break;/);
});

console.log(`jtce-tester-r13: ${n} checks passed`);
