/**
 * Dec 26 utterance registry: one canonical identity + one voice
 * claim per utterance across local/sync/fanout/rescue/late-final.
 * Shapes from the Dec 26 3-person EN/Telugu live call.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "utterance-registry");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/utterance-registry.ts", "lib/transcript-turns.ts", "lib/conference.ts",
  "--outDir", outDir, "--module", "nodenext", "--target", "es2022", "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" });
const U = await import(join(outDir, "utterance-registry.js"));
const T = await import(join(outDir, "transcript-turns.js"));
const C = await import(join(outDir, "conference.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const css = readFileSync(join(ROOT, "app/globals.css"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };
const SP = "bc-speaker1";
const T0 = 1_798_301_669_856;

check("sync twin and local copy are one utterance (exact alias)", () => {
  const r = new U.UtteranceRegistry();
  const a = r.resolve({ speakerId: SP, turnId: "v4-e1-5", heard: "నేను సిద్ధం", heardFinal: undefined, isFinal: true, source: "local", nowMs: T0 });
  const b = r.resolve({ speakerId: SP, turnId: `sync-${SP}-v4-e1-5`, heard: "నేను సిద్ధం", isFinal: true, source: "sync", nowMs: T0 + 500 });
  assert.equal(a.canonicalId, b.canonicalId);
  assert.equal(b.duplicateFinal, true);
});

check("translated-only late final 9.4s later is a duplicate copy, not a new row", () => {
  const r = new U.UtteranceRegistry();
  r.resolve({ speakerId: SP, turnId: "v4-e1-1", heard: "నేను సిద్ధంగా ఉన్నాను", isFinal: true, source: "local", nowMs: T0 });
  r.resolve({ speakerId: SP, turnId: "v4-e1-1", translated: "I am ready", isFinal: true, source: "local", nowMs: T0 + 800 });
  const dup = r.resolve({ speakerId: SP, turnId: "v4-e2-23", translated: "I am ready.", isFinal: true, source: "local", nowMs: T0 + 9415 });
  assert.equal(dup.duplicateFinal, true);
  assert.equal(r.snapshot().duplicatesSuppressed, 1);
});

check("case-variant heard copy via sync path aliases; genuine repeat kept", () => {
  const r = new U.UtteranceRegistry();
  r.resolve({ speakerId: SP, turnId: "v4-e1-24", heard: "That one week", isFinal: true, source: "local", nowMs: T0 });
  r.resolve({ speakerId: SP, turnId: "v4-e1-24", translated: "ఆ ఒక్క వారం", isFinal: true, source: "local", nowMs: T0 + 400 });
  const syncCopy = r.resolve({ speakerId: SP, turnId: "v4-e9-24", heard: "that one week", translated: "ఆ ఒక్క వారం", isFinal: true, source: "sync", nowMs: T0 + 855 });
  assert.equal(syncCopy.duplicateFinal, true, "sync copy of same utterance");
  // Genuine repeat: same path, both sides, after the window.
  const later = T0 + U.UTTERANCE_ALIAS_WINDOW_MS + 5000;
  r.resolve({ speakerId: SP, turnId: "v4-e1-40", heard: "That one week", isFinal: true, source: "local", nowMs: later });
  const repeat = r.resolve({ speakerId: SP, turnId: "v4-e1-40", translated: "ఆ ఒక్క వారం", isFinal: true, source: "local", nowMs: later + 400 });
  assert.equal(repeat.duplicateFinal, false, "genuine repeat after window is new");
});

check("genuine same-path repeat inside window and different speaker kept", () => {
  const r = new U.UtteranceRegistry();
  for (const [id, at] of [["v4-e1-1", T0], ["v4-e1-2", T0 + 3000]]) {
    r.resolve({ speakerId: SP, turnId: id, heard: "Yes", isFinal: true, source: "local", nowMs: at });
    const f = r.resolve({ speakerId: SP, turnId: id, translated: "Yes.", isFinal: true, source: "local", nowMs: at + 300 });
    assert.equal(f.duplicateFinal, false, `repeat ${id} kept`);
  }
  const other = r.resolve({ speakerId: "bc-other", turnId: "v4-e1-1", translated: "Yes.", isFinal: true, source: "local", nowMs: T0 + 1000 });
  assert.equal(other.duplicateFinal, false, "different speaker, same words");
});

check("one voice claim: fanout copy stands down after local voicing; same-path repeat voices", () => {
  const r = new U.UtteranceRegistry();
  r.claimVoice({ speakerId: SP, text: "I am ready", source: "local", registerOnly: true, nowMs: T0 });
  assert.equal(r.claimVoice({ speakerId: SP, canonicalId: `${SP}|v4-e1-1`, text: "I am ready", source: "fanout", nowMs: T0 + 1000 }), false);
  assert.equal(r.claimVoice({ speakerId: SP, text: "I am ready", source: "local", nowMs: T0 + 2000 }), true, "genuine repeat same path");
  assert.equal(r.claimVoice({ speakerId: "bc-other", text: "I am ready", source: "fanout", nowMs: T0 + 1000 }), true, "different speaker");
  assert.equal(r.snapshot().voiceClaimsSuppressed, 1);
});

check("feed: canonical copies merge into first row position, sides fill", () => {
  const turns = [
    { id: "v4-e1-1", peerId: SP, fromLang: "te", heard: "నేను సిద్ధం", translated: "", final: false, at: T0, canonicalId: `${SP}|v4-e1-1` },
    { id: "v4-e1-2", peerId: SP, fromLang: "te", heard: "next", translated: "next", final: true, at: T0 + 1000, canonicalId: `${SP}|v4-e1-2` },
    { id: `sync-${SP}-v4-e1-1`, peerId: SP, fromLang: "te", heard: "", translated: "I am ready", final: true, at: T0 + 2000, canonicalId: `${SP}|v4-e1-1` },
  ];
  const feed = T.dedupeFeedTurns(turns);
  assert.equal(feed.length, 2);
  assert.equal(feed[0].id, "v4-e1-1", "first position stable");
  assert.equal(feed[0].translated, "I am ready");
  assert.equal(feed[0].final, true);
  assert.equal(feed[1].id, "v4-e1-2");
});

check("voice queue: stale items cancelled, fresh kept", () => {
  const q = new C.ConferenceVoiceQueue();
  q.enqueue({ turnId: "old", speakerId: SP, text: "stale", lang: "en", at: T0 });
  q.enqueue({ turnId: "fresh", speakerId: SP, text: "fresh", lang: "en", at: T0 + 60_000 });
  assert.equal(q.pruneStale(T0 + 61_000, U.VOICE_QUEUE_MAX_AGE_MS), 1);
  assert.equal(q.next().turnId, "fresh");
});

check("page wiring: registry boundary, drop honoured, one-box UI, locked language", () => {
  assert.match(page, /utteranceRegistryRef\.current\.resolve\(/);
  assert.match(page, /duplicate-suppressed/);
  assert.match(page, /!fanoutDropped/);
  assert.match(page, /claimVoice\(\{\s*speakerId: item\.speakerId/);
  assert.match(page, /pruneStale\(Date\.now\(\), VOICE_QUEUE_MAX_AGE_MS\)/);
  assert.match(page, /const throttleMs = 350/);
  assert.match(page, /Language is picked once at join and locked/);
  assert.match(css, /height: 60dvh/);
  assert.match(css, /participants-list/);
});

console.log(`utterance-registry: ${passed} checks passed`);
