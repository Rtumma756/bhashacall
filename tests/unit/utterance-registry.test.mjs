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
  assert.doesNotMatch(css, /height: 60dvh/);
  assert.match(css, /participants-list/);
});


check("P0 per-side finals: heardFinal -> translated interim equal -> translatedFinal equal closes", () => {
  const r = new U.UtteranceRegistry();
  const h = r.resolve({ speakerId: SP, turnId: "v4-e1-1", heard: "నేను సిద్ధం", heardFinal: true, source: "local", nowMs: T0 });
  const i = r.resolve({ speakerId: SP, turnId: "v4-e1-1", translated: "I am ready", source: "local", nowMs: T0 + 400 });
  const f = r.resolve({ speakerId: SP, turnId: "v4-e1-1", translated: "I am ready", translatedFinal: true, source: "local", nowMs: T0 + 800 });
  assert.equal(h.duplicateFinal, false);
  assert.equal(i.duplicateFinal, false);
  assert.equal(f.duplicateFinal, false, "first translated-final is never a duplicate");
  assert.equal(r.alreadyFinal(SP, "v4-e1-1"), true, "row closed");
  const dup = r.resolve({ speakerId: SP, turnId: "v4-e1-1", translated: "I am ready", translatedFinal: true, source: "local", nowMs: T0 + 900 });
  assert.equal(dup.duplicateFinal, true, "same side final again IS a duplicate");
});

check("P0 per-side finals reverse order: translatedFinal -> heard interim equal -> heardFinal equal", () => {
  const r = new U.UtteranceRegistry();
  r.resolve({ speakerId: SP, turnId: "v4-e1-2", translated: "I am ready", translatedFinal: true, source: "local", nowMs: T0 });
  r.resolve({ speakerId: SP, turnId: "v4-e1-2", heard: "నేను సిద్ధం", source: "local", nowMs: T0 + 400 });
  const f = r.resolve({ speakerId: SP, turnId: "v4-e1-2", heard: "నేను సిద్ధం", heardFinal: true, source: "local", nowMs: T0 + 800 });
  assert.equal(f.duplicateFinal, false, "first heard-final after translated-final lands");
  const dup = r.resolve({ speakerId: SP, turnId: "v4-e1-2", heard: "నేను సిద్ధం", heardFinal: true, source: "local", nowMs: T0 + 900 });
  assert.equal(dup.duplicateFinal, true);
});

check("corrected final on same id is not a duplicate", () => {
  const r = new U.UtteranceRegistry();
  r.resolve({ speakerId: SP, turnId: "v4-e1-3", heard: "train at five", heardFinal: true, source: "local", nowMs: T0 });
  r.resolve({ speakerId: SP, turnId: "v4-e1-3", translated: "train at five", translatedFinal: true, source: "local", nowMs: T0 + 300 });
  const fix = r.resolve({ speakerId: SP, turnId: "v4-e1-3", translated: "train at six", translatedFinal: true, source: "local", nowMs: T0 + 600 });
  assert.equal(fix.duplicateFinal, false, "correction lands");
});

check("genuine repeat 3s after local+sync pair: new row + cross-path voice", () => {
  const r = new U.UtteranceRegistry();
  r.resolve({ speakerId: SP, turnId: "v4-e1-1", heard: "Yes", heardFinal: true, source: "local", nowMs: T0 });
  r.resolve({ speakerId: SP, turnId: "v4-e1-1", translated: "Yes.", translatedFinal: true, source: "local", nowMs: T0 + 300 });
  const syncCopy = r.resolve({ speakerId: SP, turnId: `sync-${SP}-v4-e1-1`, heard: "Yes", heardFinal: true, translated: "Yes.", translatedFinal: true, source: "sync", nowMs: T0 + 600 });
  assert.equal(syncCopy.duplicateFinal, true, "duplicate copy of same utterance suppressed");
  assert.equal(r.claimVoice({ speakerId: SP, turnId: "v4-e1-1", text: "Yes.", source: "local", nowMs: T0 + 400 }), true);
  // Genuine repeat 3s later, heard progression then translated.
  const h = r.resolve({ speakerId: SP, turnId: "v4-e1-2", heard: "Yes", heardFinal: true, source: "local", nowMs: T0 + 3300 });
  const f = r.resolve({ speakerId: SP, turnId: "v4-e1-2", translated: "Yes.", translatedFinal: true, source: "local", nowMs: T0 + 3600 });
  assert.equal(h.duplicateFinal, false, "repeat heard-final rows");
  assert.equal(f.duplicateFinal, false, "repeat translated-final rows");
  assert.notEqual(f.canonicalId, syncCopy.canonicalId);
  // Cross-path voice for the repeat (fanout) must voice.
  assert.equal(r.claimVoice({ speakerId: SP, canonicalId: f.canonicalId, turnId: `sync-${SP}-v4-e1-2`, text: "Yes.", source: "fanout", nowMs: T0 + 3700 }), true, "genuine repeat voices cross-path");
});

check("genuine repeat after translated-only first copy rows + voices", () => {
  const r = new U.UtteranceRegistry();
  r.resolve({ speakerId: SP, turnId: "v4-e2-1", translated: "I am ready", translatedFinal: true, source: "local", nowMs: T0 });
  assert.equal(r.claimVoice({ speakerId: SP, turnId: "v4-e2-1", text: "I am ready", source: "fanout", nowMs: T0 + 200 }), true);
  const h = r.resolve({ speakerId: SP, turnId: "v4-e1-9", heard: "నేను సిద్ధం", heardFinal: true, source: "local", nowMs: T0 + 3200 });
  const f = r.resolve({ speakerId: SP, turnId: "v4-e1-9", translated: "I am ready", translatedFinal: true, source: "local", nowMs: T0 + 3500 });
  assert.equal(h.duplicateFinal, false);
  assert.equal(f.duplicateFinal, false, "repeat after translated-only twin kept");
  assert.equal(r.claimVoice({ speakerId: SP, turnId: "v4-e1-9", text: "I am ready", source: "local", nowMs: T0 + 3600 }), true, "repeat voices cross-path");
});

check("concurrent second translator (progression overlaps speech) aliases", () => {
  const r = new U.UtteranceRegistry();
  r.resolve({ speakerId: SP, turnId: "v4-e1-1", heard: "నేను సిద్ధం", source: "local", nowMs: T0 });
  r.resolve({ speakerId: SP, turnId: "v4-e9-1", heard: "నేను సిద్ధం", source: "local", nowMs: T0 + 100 });
  r.resolve({ speakerId: SP, turnId: "v4-e1-1", heard: "నేను సిద్ధం", heardFinal: true, source: "local", nowMs: T0 + 600 });
  r.resolve({ speakerId: SP, turnId: "v4-e1-1", translated: "I am ready", translatedFinal: true, source: "local", nowMs: T0 + 1000 });
  r.resolve({ speakerId: SP, turnId: "v4-e9-1", heard: "నేను సిద్ధం", heardFinal: true, source: "local", nowMs: T0 + 700 });
  const dup = r.resolve({ speakerId: SP, turnId: "v4-e9-1", translated: "I am ready", translatedFinal: true, source: "local", nowMs: T0 + 1400 });
  assert.equal(dup.duplicateFinal, true, "same speech, second translator");
});

check("fanout-first vs local voice: first to speak wins, clause parts continue, failure releases", () => {
  const r = new U.UtteranceRegistry();
  r.resolve({ speakerId: SP, turnId: "v4-e1-1", heard: "నేను సిద్ధం", heardFinal: true, translated: "I am ready", translatedFinal: true, source: "sync", nowMs: T0 });
  // Fanout claims first at drain.
  assert.equal(r.claimVoice({ speakerId: SP, canonicalId: `${SP}|v4-e1-1`, turnId: `sync-${SP}-v4-e1-1`, text: "I am ready", source: "fanout", nowMs: T0 + 300 }), true);
  // Local engine gate for the same utterance stands down.
  assert.equal(r.claimVoice({ speakerId: SP, turnId: "v4-e1-1", text: "I am ready", source: "local", nowMs: T0 + 500 }), false, "no double voice");
  // Local-first order on a fresh registry.
  const r2 = new U.UtteranceRegistry();
  r2.resolve({ speakerId: SP, turnId: "v4-e1-1", heard: "నేను సిద్ధం", heardFinal: true, source: "local", nowMs: T0 });
  assert.equal(r2.claimVoice({ speakerId: SP, turnId: "v4-e1-1", text: "I am", source: "local", nowMs: T0 + 300 }), true, "clause 1 claims");
  assert.equal(r2.claimVoice({ speakerId: SP, turnId: "v4-e1-1", text: "ready", source: "local", nowMs: T0 + 900 }), true, "clause 2 same owner continues");
  assert.equal(r2.claimVoice({ speakerId: SP, canonicalId: `${SP}|v4-e1-1`, turnId: `sync-${SP}-v4-e1-1`, text: "I am ready", source: "fanout", nowMs: T0 + 1000 }), false, "fanout stands down");
  // TTS failure releases: the other path can then speak.
  const r3 = new U.UtteranceRegistry();
  assert.equal(r3.claimVoice({ speakerId: SP, turnId: "v4-e1-1", text: "I am ready", source: "local", nowMs: T0 }), true);
  assert.equal(r3.releaseVoiceClaim({ speakerId: SP, turnId: "v4-e1-1", text: "I am ready", source: "local" }), true);
  assert.equal(r3.claimVoice({ speakerId: SP, canonicalId: `${SP}|v4-e1-1`, turnId: `sync-${SP}-v4-e1-1`, text: "I am ready", source: "fanout", nowMs: T0 + 500 }), true, "released claim lets fanout speak");
  assert.equal(r3.voiceClaimedByOther({ speakerId: SP, turnId: "v4-e1-1", text: "I am ready", source: "local", nowMs: T0 + 600 }), true);
});

check("rescue twin-final skip: non-final copy skipped, genuine repeat rescued, heard-final alone open", () => {
  const r = new U.UtteranceRegistry();
  // Local copy heard-final only (rescuable shape).
  r.resolve({ speakerId: SP, turnId: "v4-e1-1", heard: "నేను సిద్ధం", source: "local", nowMs: T0 });
  r.resolve({ speakerId: SP, turnId: "v4-e1-1", heard: "నేను సిద్ధం", heardFinal: true, source: "local", nowMs: T0 + 600 });
  assert.equal(r.alreadyFinal(SP, "v4-e1-1"), false, "heard-final alone is not closed");
  assert.equal(r.alreadyFinalForTurn(SP, "v4-e1-1", "నేను సిద్ధం"), false, "no twin yet: rescue may spend");
  // Sync twin finalises the translation under its own id.
  r.resolve({ speakerId: SP, turnId: "v4-e9-1", heard: "నేను సిద్ధం", source: "sync", nowMs: T0 + 100 });
  r.resolve({ speakerId: SP, turnId: "v4-e9-1", heard: "నేను సిద్ధం", heardFinal: true, translated: "I am ready", translatedFinal: true, source: "sync", nowMs: T0 + 1100 });
  assert.equal(r.alreadyFinalForTurn(SP, "v4-e1-1", "నేను సిద్ధం"), true, "twin-finalised copy skips rescue");
  // Genuine repeat heard-final 3s later is NOT skipped.
  r.resolve({ speakerId: SP, turnId: "v4-e1-2", heard: "నేను సిద్ధం", heardFinal: true, source: "local", nowMs: T0 + 4200 });
  assert.equal(r.alreadyFinalForTurn(SP, "v4-e1-2", "నేను సిద్ధం"), false, "genuine repeat stays rescuable");
});

check("heard-only late copy aliases (sync and local, inside copy lag)", () => {
  const r = new U.UtteranceRegistry();
  r.resolve({ speakerId: SP, turnId: "v4-e1-1", heard: "Yes", heardFinal: true, translated: "Yes.", translatedFinal: true, source: "local", nowMs: T0 });
  const late = r.resolve({ speakerId: SP, turnId: "v4-e9-7", heard: "yes", heardFinal: true, source: "sync", nowMs: T0 + 900 });
  assert.equal(late.duplicateFinal, true, "heard-only sync late copy");
  assert.equal(late.canonicalId, `${SP}|v4-e1-1`);
  // Heard-only local copy inside the copy lag also aliases.
  const r2 = new U.UtteranceRegistry();
  r2.resolve({ speakerId: SP, turnId: "v4-e1-1", heard: "Yes", heardFinal: true, translated: "Yes.", translatedFinal: true, source: "local", nowMs: T0 });
  const lateLocal = r2.resolve({ speakerId: SP, turnId: "v4-e9-2", heard: "Yes", heardFinal: true, source: "local", nowMs: T0 + 800 });
  assert.equal(lateLocal.duplicateFinal, true, "heard-only local late copy");
  assert.equal(lateLocal.canonicalId, `${SP}|v4-e1-1`);
});

check("feed merge: fuller/corrected final wins, interim copy never rewrites final", () => {
  const turns = [
    { id: "v4-e1-1", peerId: SP, fromLang: "te", heard: "train at five", heardFinal: true, translated: "train at five", final: true, at: T0, canonicalId: `${SP}|v4-e1-1` },
    { id: "v4-e9-1", peerId: SP, fromLang: "te", heard: "train at five from platform four", heardFinal: true, translated: "train at six from platform four", final: true, at: T0 + 900, canonicalId: `${SP}|v4-e1-1` },
    { id: "v4-e9-2", peerId: SP, fromLang: "te", heard: "something else entirely here", translated: "something else entirely here", final: false, at: T0 + 1200, canonicalId: `${SP}|v4-e1-1` },
  ];
  const feed = T.dedupeFeedTurns(turns);
  assert.equal(feed.length, 1);
  assert.equal(feed[0].translated, "train at six from platform four", "corrected fuller final wins");
  assert.equal(feed[0].heard, "train at five from platform four");
});

check("voice queue prune after wait: item stale during voice-over wait never speaks", () => {
  const q = new C.ConferenceVoiceQueue();
  q.enqueue({ turnId: "waiting", speakerId: SP, text: "old", lang: "en", at: T0 });
  // Drain starts: prune (fresh), then waits for local voice-over.
  assert.equal(q.pruneStale(T0 + 1000, U.VOICE_QUEUE_MAX_AGE_MS), 0);
  // Wait elapses past the stale budget: prune again before dequeue.
  assert.equal(q.pruneStale(T0 + U.VOICE_QUEUE_MAX_AGE_MS + 5000, U.VOICE_QUEUE_MAX_AGE_MS), 1);
  assert.equal(q.next(), null, "stale-after-wait item cancelled, not spoken");
});

check("page wiring round 2: per-side finals, speak gate, rescue skip, locks, flex layout", () => {
  assert.match(page, /heardFinal: patch\.heardFinal === true/);
  assert.match(page, /translatedFinal: patch\.translatedFinal === true/);
  assert.match(page, /onVoiceClaim: \(text, turnId\) =>/);
  assert.match(page, /onVoiceClaimRelease/);
  assert.match(page, /alreadyFinalForTurn\(peerId, t\.id, t\.heard\)/);
  assert.doesNotMatch(page, /alreadyFinal\(peerId, t\.id\) && t\.final/);
  assert.match(page, /prunedAfterWait/);
  assert.match(page, /releaseVoiceClaim/);
  // Language menu closes on connect; menus never render connected.
  assert.match(page, /if \(callState === "connected"\) setLangMenuOpen\(null\)/);
  assert.match(page, /langMenuOpen === "peer" && callState !== "connected"/);
  assert.match(page, /langMenuOpen === "mine" && callState !== "connected"/);
  // Voice-mode pills + settings mode locked once connected.
  assert.match(page, /data-testid="voice-mode-text"[\s\S]{0,400}disabled=\{callState === "connected"\}/);
  assert.match(page, /data-testid="voice-mode-call"[\s\S]{0,400}disabled=\{callState === "connected"\}/);
  assert.match(page, /data-testid="voice-mode-moderated"[\s\S]{0,400}disabled=\{callState === "connected"\}/);
  assert.match(page, /data-testid="voice-mode-translated"[\s\S]{0,400}disabled=\{callState === "connected"\}/);
  assert.match(page, /mode-locked-note/);
  // Mute/speaker/end stay usable (no disabled lock on controls).
  assert.doesNotMatch(page, /data-testid="mute-btn"[\s\S]{0,200}disabled=\{callState === "connected"\}/);
  assert.doesNotMatch(page, /data-testid="end-btn"[\s\S]{0,200}disabled=\{callState === "connected"\}/);
  // Flex feed + sticky controls, no fixed 60dvh.
  assert.match(css, /\.jt-call-column > \.ref-feed \{[\s\S]{0,200}flex: 1 1 auto/);
  assert.match(css, /\.ref-call-controls \{[\s\S]{0,120}position: sticky/);
  assert.match(css, /\.jt-call-shell-live \{[\s\S]{0,160}height: 100dvh/);
  assert.match(css, /min-height: 140px/);
});

console.log(`utterance-registry: ${passed} checks passed`);
