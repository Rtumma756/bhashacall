/**
 * Dec 17, 2026 — hallucination round 2 + session lifecycle.
 * Room gzse79 (23:04 EST): stock phrases delivered above the
 * adaptive gate on ambient energy; room 6jnns8 reopened into
 * the old session after End. Pure modules + page/engine wiring
 * assertions. Stubbed only — no provider calls.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "dec17");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/hallucination-guard.ts", "lib/session-lifecycle.ts", "lib/no-speech-audio.ts",
  "--target", "es2022", "--module", "nodenext", "--moduleResolution", "nodenext",
  "--outDir", outDir, "--skipLibCheck", "--strict",
], { cwd: ROOT, stdio: "pipe" });
const H = await import(join(outDir, "hallucination-guard.js"));
const S = await import(join(outDir, "session-lifecycle.js"));
const NS = await import(join(outDir, "no-speech-audio.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
const groqRoute = readFileSync(join(ROOT, "app/api/groq-transcribe/route.ts"), "utf8");

let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log(`ok ${checks} - ${name}`); };

// Ambient evidence like tonight: above adaptive gate (0.0012),
// below clear speech (0.004), short above-gate bursts.
const ambient = { turnRms: 0.002, gate: 0.0012, speechMs: 300, peakRms: 0.003 };
const clear = { turnRms: 0.02, gate: 0.0012, speechMs: 1200, peakRms: 0.05 };
const quietSentence = { turnRms: 0.0018, gate: 0.0012, speechMs: 2400, peakRms: 0.004 };

check("tonight's delivered inventions now require corroboration or reject", () => {
  for (const t of ["Thank you.", "Okay.", "That's okay.", "Good evening, Ms.", "Bello."]) {
    assert.equal(H.classifyHeardRisk(t, ambient).risk, "confirm", t);
  }
  assert.equal(H.classifyHeardRisk("Teremo de Deem, Teremo de Deem, Teremo de Deem.", ambient).risk, "reject");
  assert.equal(H.classifyHeardRisk("There you go.", { ...ambient, turnRms: 0.0001, speechMs: 0 }).risk, "confirm");
});

check("subtitle credits reject at any energy", () => {
  assert.equal(H.classifyHeardRisk("Subtitles by Amara.org", clear).risk, "reject");
  assert.equal(H.classifyHeardRisk("Thanks for watching, please subscribe", clear).risk, "reject");
});

check("real speech passes: clear stock, quiet long sentence, code-mix", () => {
  assert.equal(H.classifyHeardRisk("Thank you.", clear).risk, "none");
  assert.equal(H.classifyHeardRisk("Okay.", { ...ambient, speechMs: 900, peakRms: 0.01 }).risk, "none", "voice-like sustained");
  // Quiet Telugu sentence (Dec 13 host profile rms ~0.0018)
  assert.equal(H.classifyHeardRisk("నేను రేపు ఉదయం ఆఫీసుకి వెళ్తాను, మీరు కూడా రండి", quietSentence).risk, "none");
  // Code-mix sentence in ambient band, sustained
  assert.equal(H.classifyHeardRisk("haan theek hai, main kal morning office aa jaunga", quietSentence).risk, "none");
  assert.equal(H.classifyHeardRisk("Thank you so much for calling me today evening", quietSentence).risk, "none");
});

check("implausible duration: words over a cough burst corroborate", () => {
  const cough = { turnRms: 0.002, gate: 0.0012, speechMs: 100, peakRms: 0.003 };
  assert.equal(H.classifyHeardRisk("the meeting is tomorrow morning", cough).risk, "confirm");
  assert.equal(H.classifyHeardRisk("the meeting is tomorrow morning", quietSentence).risk, "none");
});

check("stock phrases EN/HI/TE/GU native + roman, exact short only", () => {
  for (const t of ["धन्यवाद", "ठीक है।", "ధన్యవాదాలు", "సరే", "આભાર", "બરાબર", "shukriya", "theek hai", "sari", "aabhar"]) {
    assert.equal(H.isStockPhrase(t), true, t);
    assert.equal(H.classifyHeardRisk(t, ambient).risk, "confirm", t);
  }
  assert.equal(H.isStockPhrase("thank you for the update on the project"), false);
});

check("repetition loop shape, genuine repeats survive", () => {
  assert.equal(H.isRepetitionLoop("no no no"), false);
  assert.equal(H.isRepetitionLoop("I said no no no, not today at all please"), false);
  assert.equal(H.isRepetitionLoop("thank you thank you thank you thank you"), true, "2-word unit loop");
});

check("whisper segment confidence filter (no_speech + logprob + compression)", () => {
  const r = H.filterWhisperSegments([
    { text: " Thank you.", no_speech_prob: 0.92, avg_logprob: -1.4, compression_ratio: 1.1 },
    { text: " I will come tomorrow.", no_speech_prob: 0.05, avg_logprob: -0.2, compression_ratio: 1.3 },
    { text: " blah blah blah blah", no_speech_prob: 0.1, avg_logprob: -0.3, compression_ratio: 3.1 },
  ]);
  assert.equal(r.text, "I will come tomorrow.");
  assert.equal(r.droppedSegments, 2);
  assert.equal(r.noSpeechBucket, "high");
  // High no_speech alone (good logprob) is kept — OpenAI rule needs both.
  const kept = H.filterWhisperSegments([{ text: "quiet words here", no_speech_prob: 0.8, avg_logprob: -0.2 }]);
  assert.equal(kept.text, "quiet words here");
});

check("server no-speech stats: silence/ambient burst vs quiet speech", () => {
  const wav = (samples, rate = 16000) => {
    const buf = Buffer.alloc(44 + samples.length * 2);
    buf.write("RIFF", 0); buf.writeUInt32LE(36 + samples.length * 2, 4);
    buf.write("WAVEfmt ", 8); buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28);
    buf.writeUInt32LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write("data", 36); buf.writeUInt32LE(samples.length * 2, 40);
    samples.forEach((s, i) => buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2));
    return buf;
  };
  assert.equal(NS.isNoSpeechWav(wav(new Array(16000).fill(0))), true, "digital silence");
  const speech = Array.from({ length: 16000 }, (_, i) => 0.01 * Math.sin(i / 10));
  assert.equal(NS.isNoSpeechWav(wav(speech)), false, "quiet speech energy passes server gate");
});

check("engine wiring: evidence, interim withhold, confirm, diag buckets", () => {
  assert.match(v4, /classifyHeardRisk\(heard\.text, evidence\)/);
  assert.match(v4, /interim withheld — no audio energy/);
  assert.match(v4, /v4 turn-gate leg=/);
  assert.match(v4, /retract-invented: \$\{risk\.reason\}/);
  assert.match(groqRoute, /filterWhisperSegments/);
  assert.match(groqRoute, /"verbose_json"/);
  assert.doesNotMatch(groqRoute, /console\.log\([^)]*text/);
});

// --- Session lifecycle ---
const mem = () => {
  const m = new Map();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => m.set(k, v),
    removeItem: (k) => m.delete(k),
  };
};
const base = {
  savedRoom: "abc123", urlRoom: null, savedAgeMs: 60_000,
  autoFreshMs: 300_000, tombstoned: false, duplicateTab: false,
  urlOnlyRestore: false,
};

check("drop (bare URL, fresh) auto-rejoins same code — multi-drop preserved", () => {
  assert.equal(S.decideRestore(base), "auto-rejoin");
  assert.equal(S.decideRestore({ ...base, savedAgeMs: 600_000 }), "restore-card");
});

check("explicit End tombstone: reopening same link starts fresh", () => {
  assert.equal(S.decideRestore({ ...base, tombstoned: true }), "ended-fresh");
  assert.equal(S.decideRestore({ ...base, savedRoom: null, urlRoom: "abc123", tombstoned: true }), "ended-fresh");
  const st = mem();
  S.writeTombstone(st, "ABC123", 1000);
  assert.equal(S.isTombstoned(st, "abc123", 2000), true);
  assert.equal(S.isTombstoned(st, "other1", 2000), false);
  assert.equal(S.isTombstoned(st, "abc123", 1000 + S.TOMBSTONE_TTL_MS + 1), false, "expires");
  S.writeTombstone(st, "abc123", 1000);
  S.clearTombstone(st);
  assert.equal(S.isTombstoned(st, "abc123", 2000), false, "explicit join clears");
});

check("URL arrival (Safari handoff) confirms, never auto-joins; reload auto-rejoins", () => {
  assert.equal(S.decideRestore({ ...base, urlRoom: "abc123" }), "restore-card");
  assert.equal(S.decideRestore({ ...base, urlRoom: "abc123", sameTabReload: true }), "auto-rejoin");
  assert.equal(S.decideRestore({ ...base, savedRoom: null, urlRoom: "abc123", urlOnlyRestore: true }), "restore-card");
  assert.equal(S.decideRestore({ ...base, savedRoom: null, urlRoom: "abc123" }), "none", "join link = joiner question");
});

check("duplicate tab prompts instead of second auto-join", () => {
  assert.equal(S.decideRestore({ ...base, duplicateTab: true }), "restore-card");
  const st = mem();
  S.stampTabLock(st, "tab-a", 1000);
  assert.equal(S.otherTabHoldsCall(st, "tab-b", 2000), true);
  assert.equal(S.otherTabHoldsCall(st, "tab-a", 2000), false);
  assert.equal(S.otherTabHoldsCall(st, "tab-b", 1000 + S.TAB_LOCK_FRESH_MS + 1), false, "stale lock");
  S.clearTabLock(st, "tab-b");
  assert.equal(S.otherTabHoldsCall(st, "tab-b", 2000), true, "only owner clears");
  S.clearTabLock(st, "tab-a");
  assert.equal(S.otherTabHoldsCall(st, "tab-b", 2000), false);
});

check("page wiring: tombstone on explicit end only, ended notice, confirm gates", () => {
  assert.match(page, /clearSessionForExplicitEnd\(roomCodeRef\.current\)/);
  assert.match(page, /Previous call ended/);
  assert.match(page, /data-testid="ended-notice"/);
  assert.match(page, /if \(!restoreAutoAllowed\) return;/);
  assert.match(page, /decideRestore\(/);
  // Pagehide path must not tombstone (drop/rejoin preserved).
  const pagehide = page.slice(page.indexOf("const onPageHide"), page.indexOf("const onPageHide") + 1200);
  assert.doesNotMatch(pagehide, /Tombstone|clearSessionForExplicitEnd/);
});

console.log(`hallucination-session: ${checks} checks passed`);
