/**
 * Echo-hardening regression (Dec 13, 2026 — user: "Have [a fix]
 * for echo").
 *
 * The host-Telugu round removed the voice-over mic hold: the
 * mic stays OPEN while the translated voice-over plays, so
 * genuine overlapping speech completes (QUALITY-BAR #58).
 * Residual risk: same-room speakerphone echo — the played
 * translation re-enters a mic, becomes a duplicate row
 * attributed to the mic owner, and re-translates.
 *
 * Pins:
 *  1. Echo finals are suppressed: whole played text, partial
 *     (tail-only) echo, ASR-misheard echo, Telugu played text,
 *     short-phrase echo in the strong window.
 *  2. Genuine speech is NEVER suppressed for sharing words:
 *     a reply quoting words, code-mix (te+en / hi+en), a reply
 *     in the played language with new content, common-word
 *     overlap, speech after the window, interim quoting.
 *  3. Overlap: genuine speech during playback (different
 *     words) passes; the mic gate still never holds for
 *     voice-over (last round's rule, re-pinned here).
 *  4. Layered defence wiring: AEC exact-first ladder +
 *     post-grant enforcement + applied-settings diag,
 *     echoTargetLanguage:false, bleed band unchanged,
 *     playback-aware local-speech bar (signal only),
 *     barge-in echo words never cut, echo counts in diag.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const outDir = join(process.cwd(), ".unit-tmp", "echo-guard");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  [
    "tsc",
    "lib/echo-guard.ts",
    "lib/stt-capture.ts",
    "lib/v5-mode-policy.ts",
    "lib/gemini4-live-translate.ts",
    "lib/transcript-turns.ts",
    "--outDir", outDir,
    "--module", "nodenext",
    "--target", "es2022",
    "--moduleResolution", "nodenext",
    "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);
const E = await import(join(outDir, "echo-guard.js"));
const S = await import(join(outDir, "stt-capture.js"));
const policy = await import(join(outDir, "v5-mode-policy.js"));
const g4 = await import(join(outDir, "gemini4-live-translate.js"));
const turns_ = await import(join(outDir, "transcript-turns.js"));
const page = readFileSync("app/page.tsx", "utf8");
const live = readFileSync("lib/call-live.ts", "utf8");
const v4 = readFileSync("lib/call-v4.ts", "utf8");
const groq = readFileSync("lib/call-groq.ts", "utf8");

let n = 0;
const check = (name, fn) => { fn(); n++; console.log(`ok ${n} - ${name}`); };

const T0 = 1_700_000_000_000;
function registryWith(text, source = "local-tts", at = T0) {
  const r = new E.EchoGuardRegistry();
  r.recordPlayed(text, source, at);
  return r;
}

check("whole played text echoed back is suppressed (EN + TE)", () => {
  const en = registryWith("We will meet at the office tomorrow morning");
  const v = en.check("we will meet at the office tomorrow morning", { isFinal: true, nowMs: T0 + 4000 });
  assert.equal(v.suppress, true);
  assert.equal(v.containment, 1);
  const te = registryWith("మనం రేపు ఉదయం ఆఫీసులో కలుద్దాం");
  assert.equal(
    te.check("మనం రేపు ఉదయం ఆఫీసులో కలుద్దాం", { isFinal: true, nowMs: T0 + 3000 }).suppress,
    true,
    "Telugu played text echo suppressed (combining marks kept)",
  );
});

check("partial echo (only the tail picked up) is suppressed", () => {
  const r = registryWith("Please bring the documents to the office tomorrow morning please");
  // Tail fragment: 5/5 tokens are played text, coverage < 60%.
  const v = r.check("office tomorrow morning please", { isFinal: true, nowMs: T0 + 5000 });
  assert.equal(v.suppress, true, JSON.stringify(v));
  assert.ok(v.coverage < 0.6);
});

check("ASR-misheard echo (near-miss words) is suppressed", () => {
  const r = registryWith("Your appointment is confirmed for tomorrow morning");
  const v = r.check("your appointment is confirmd for tomorrow morning", { isFinal: true, nowMs: T0 + 4000 });
  assert.equal(v.suppress, true, JSON.stringify(v));
});

check("short played phrase echoed whole in strong window is suppressed; later it is not", () => {
  const r = registryWith("Thank you");
  assert.equal(r.check("thank you", { isFinal: true, nowMs: T0 + 1500 }).suppress, true);
  assert.equal(
    r.check("thank you", { isFinal: true, nowMs: T0 + 9000 }).suppress,
    false,
    "a genuine 'thank you' seconds later is retained",
  );
});

check("genuine reply quoting words is retained", () => {
  const r = registryWith("We will meet at the office tomorrow morning");
  for (const reply of [
    "Yes office tomorrow morning works for me, I will bring the files",
    "Tomorrow morning is difficult, can we meet in the evening instead",
    "Office? I thought we were meeting at your home tomorrow",
  ]) {
    assert.equal(r.check(reply, { isFinal: true, nowMs: T0 + 4000 }).suppress, false, reply);
  }
});

check("code-mix genuine speech is retained (te+en, hi+en)", () => {
  const r = registryWith("మనం రేపు ఉదయం ఆఫీసులో కలుద్దాం");
  assert.equal(
    r.check("సరే office లో కలుద్దాం కానీ నేను late అవుతాను traffic ఉంది", { isFinal: true, nowMs: T0 + 4000 }).suppress,
    false,
  );
  const r2 = registryWith("हम कल सुबह ऑफिस में मिलेंगे");
  assert.equal(
    r2.check("ठीक है office में मिलेंगे लेकिन मैं documents भूल गया", { isFinal: true, nowMs: T0 + 4000 }).suppress,
    false,
  );
});

check("common-word overlap alone never suppresses", () => {
  const r = registryWith("I will call you when I reach the station");
  assert.equal(
    r.check("I will send you the address when I get home", { isFinal: true, nowMs: T0 + 3000 }).suppress,
    false,
  );
  assert.equal(r.check("yes", { isFinal: true, nowMs: T0 + 1000 }).suppress, false);
  assert.equal(r.check("okay sure", { isFinal: true, nowMs: T0 + 1000 }).suppress, false);
});

check("echo after the window is retained (window is bounded)", () => {
  const r = registryWith("We will meet at the office tomorrow morning");
  const late = T0 + E.estimatePlayedDurationMs("We will meet at the office tomorrow morning") + E.ECHO_WINDOW_TAIL_MS + 1000;
  assert.equal(
    r.check("we will meet at the office tomorrow morning", { isFinal: true, nowMs: late }).suppress,
    false,
    "a verbatim repeat long after playback is genuine speech",
  );
});

check("interim echo withheld only at the strict bar; interim quoting retained", () => {
  const r = registryWith("We will meet at the office tomorrow morning");
  assert.equal(
    r.check("we will meet at the office", { isFinal: false, nowMs: T0 + 1500 }).suppress,
    true,
    "rolling echo partial withheld",
  );
  assert.equal(
    r.check("office tomorrow morning works", { isFinal: false, nowMs: T0 + 1500 }).suppress,
    false,
    "genuine interim starting with quoted words keeps its caption",
  );
  // Interim suppression never drops the turn: final rejudged.
  assert.equal(
    r.check("office tomorrow morning works for me", { isFinal: true, nowMs: T0 + 3000 }).suppress,
    false,
  );
});

check("overlap: genuine speech passes guard; mic never held by TTS (QA NO SHIP d6faf61)", () => {
  const r = registryWith("మనం రేపు ఉదయం ఆఫీసులో కలుద్దాం", "peer-tts");
  // Host talks over the Telugu voice-over with NEW Telugu.
  assert.equal(
    r.check("ఆగు నేను ఇంకా చెప్పాలి ముఖ్యమైన విషయం ఉంది", { isFinal: true, nowMs: T0 + 1000 }).suppress,
    false,
  );
  // Last round's forbidden regression, re-pinned:
  assert.equal(policy.micTrackEnabled({ userMuted: false, mode: "translated", floor: "open", voiceOverPlaying: true }), true);
  assert.equal(policy.micTrackEnabled({ userMuted: false, mode: "moderated", floor: "mine", voiceOverPlaying: true }), true);
  assert.equal(policy.micTrackEnabled({ userMuted: false, mode: "moderated", floor: "theirs", voiceOverPlaying: true }), false);
});

check("registry: peer-tts + local-tts both recognised; clear() empties", () => {
  const r = new E.EchoGuardRegistry();
  r.recordPlayed("Your train leaves at five in the evening", "peer-tts", T0);
  r.recordPlayed("మీ రైలు సాయంత్రం ఐదు గంటలకు బయలుదేరుతుంది", "local-tts", T0);
  assert.equal(r.check("your train leaves at five in the evening", { isFinal: true, nowMs: T0 + 3000 }).source, "peer-tts");
  assert.equal(r.registeredTotal, 2);
  r.clear();
  assert.equal(r.check("your train leaves at five in the evening", { isFinal: true, nowMs: T0 + 3000 }).suppress, false);
});

check("playback-aware local-speech bar: raised only during playback, instant resume", () => {
  assert.equal(E.localSpeechRmsThreshold(false), 0.006);
  assert.equal(E.localSpeechRmsThreshold(true), 0.02);
  assert.match(page, /localSpeechRmsThreshold\(audibleVoiceOverSourcesRef\.current\.size > 0\)/, "bar keys off AUDIBLE playback, not generation/queue (QA D4)");
});

check("AEC ladder: exact first, ideal second, explicit-off last; enforcement + diag", () => {
  assert.deepEqual(S.STT_MIC_CONSTRAINTS.echoCancellation, { exact: true });
  assert.equal(S.MIC_CONSTRAINT_LADDER[1].echoCancellation, true);
  assert.equal(S.MIC_CONSTRAINT_LADDER[2].echoCancellation, false);
  assert.match(page, /enforceEchoCancellation\(stream\.getAudioTracks\(\)\[0\]\)/);
  assert.match(page, /micConstraintRungRef/);
  assert.match(page, /constraintRung: micConstraintRungRef\.current/);
  // Applied-settings snapshot reads the track itself.
  const snap = S.micSettingsSnapshot({
    getSettings: () => ({ echoCancellation: true, noiseSuppression: false, autoGainControl: true, sampleRate: 48000, channelCount: 1 }),
  });
  assert.equal(snap.echoCancellation, true);
  assert.equal(snap.sampleRate, 48000);
});

check("echoTargetLanguage:false verified in config + barge-in echo words never cut", () => {
  const cfg = g4.buildGemini4Config({ targetLang: "te" });
  assert.equal(cfg.translationConfig.echoTargetLanguage, false);
  const barge = {
    uninterruptible: false, playing: true, loudSustainedMs: 300,
    asrWordsAgeMs: 200, asrWordsAfterPlaybackStart: true,
  };
  assert.equal(g4.bargeInShouldCut(barge), true, "genuine cut-in still cuts");
  assert.equal(g4.bargeInShouldCut({ ...barge, asrWordsAreEcho: true }), false,
    "echo words never cut playback");
  assert.match(live, /asrWordsAreEcho/, "engine computes echo words for barge-in");
});

check("store: removeForce deletes even a final echo row; plain remove holds", () => {
  const mk = () => [{ id: "g4-1", peerId: "guest", fromLang: "en", heard: "echo words here now", translated: "x", final: true, heardFinal: true, at: T0 }];
  const forced = turns_.applyTranscriptTurnPatch(mk(), "guest", "en",
    { remove: true, removeForce: true, guardDropped: true, turnId: "g4-1" }, () => "new");
  assert.equal(forced.turns.length, 0, "final echo row force-removed");
  const plain = turns_.applyTranscriptTurnPatch(mk(), "guest", "en",
    { remove: true, turnId: "g4-1" }, () => "new");
  assert.equal(plain.turns.length, 1, "plain remove never deletes a read row");
});

check("page wiring: register all playback, check all engines + sync, diag counts, teardown", () => {
  assert.ok((page.match(/registerPlayedEchoText\(text, "local-tts"\)/g) ?? []).length >= 3,
    "all three engines register played text");
  assert.match(page, /registerPlayedEchoText\(msg\.translated\.trim\(\), "peer-tts"\)/);
  assert.match(page, /registerPlayedEchoText\(item\.text, "conference-tts"\)/);
  assert.match(page, /registerPlayedEchoText\(text, "repeat"\)/);
  assert.ok((page.match(/heardIsEcho\(peerId, text, isFinal === true, meta\)/g) ?? []).length >= 3,
    "all three engines check heard text");
  assert.ok((page.match(/translatedIsEchoTurn\(peerId, meta\)/g) ?? []).length >= 3,
    "echo turn's translated side dropped in all engines");
  assert.match(page, /echo: \{/, "echo counts in diag snapshot");
  assert.match(page, /echoGuardRef\.current\.clear\(\)/, "teardown clears registry");
  // QA NO SHIP d6faf61: no audible-TTS mic hold anywhere.
  assert.ok(!/micHeldForAudibleTts|ttsMicTail/.test(page), "mic never held by voice-over");
});


// ---- QA Dec 13 fix round (SHIP WITH NOTES defects D1-D5) ----

check("QA D2: 3-word subset of 5-word played is genuine quoting, retained", () => {
  const r = registryWith("we will meet tomorrow morning");
  // Strong window too — coverage 3/5 is not enough evidence.
  assert.equal(r.check("meet tomorrow morning", { isFinal: true, nowMs: T0 + 1000 }).suppress, false);
  assert.equal(r.check("will meet tomorrow", { isFinal: true, nowMs: T0 + 1000 }).suppress, false);
});

check("QA D2: 4-of-5 quoting reply retained; verbatim 4-5 fragment suppressed", () => {
  const r = registryWith("we meet office tomorrow morning");
  assert.equal(
    r.check("meet office tomorrow morning yes", { isFinal: true, nowMs: T0 + 1500 }).suppress,
    false, "4 matched + 1 new word is a quoting reply");
  assert.equal(
    r.check("meet office tomorrow morning", { isFinal: true, nowMs: T0 + 1500 }).suppress,
    true, "4-token verbatim fragment is echo");
  const r5 = registryWith("please bring documents office tomorrow morning");
  assert.equal(
    r5.check("bring documents office tomorrow morning yes", { isFinal: true, nowMs: T0 + 1500 }).suppress,
    false, "5 matched + 1 new word (5/6) retained");
});

check("QA D2: prefix fuzz no longer inflates (meet/meeting, office/officer)", () => {
  assert.equal(E.echoTokenMatch("meet", "meeting"), false);
  assert.equal(E.echoTokenMatch("office", "officer"), false);
  assert.equal(E.echoTokenMatch("office", "offices"), true, "inflectional still matches");
  assert.equal(E.echoTokenMatch("confirm", "confirmed"), true);
  const r = registryWith("the office opens tomorrow morning");
  assert.equal(
    r.check("officer opens tomorrow morning", { isFinal: true, nowMs: T0 + 1500 }).suppress,
    false, "officer is a different word, not echo evidence");
  const r2 = registryWith("we will meet tomorrow morning early");
  assert.equal(
    r2.check("meeting tomorrow morning early", { isFinal: true, nowMs: T0 + 1500 }).suppress,
    false);
});

check("QA D2: word order is evidence — scrambled sharing retained, verbatim suppressed", () => {
  const r = registryWith("we will meet at the office tomorrow morning");
  assert.equal(
    r.check("morning tomorrow office the at meet will we", { isFinal: true, nowMs: T0 + 2000 }).suppress,
    false, "same words, scrambled order: not echo");
  assert.equal(
    r.check("we will meet at the office tomorrow morning", { isFinal: true, nowMs: T0 + 2000 }).suppress,
    true);
  const sim = E.echoSimilarity("morning tomorrow office", "we will meet at the office tomorrow morning");
  assert.equal(sim.longestRun, 1);
});

check("QA D3: long partial tail + near-verbatim + inserted-word echo suppressed", () => {
  const r = registryWith("please bring all the documents to the office tomorrow morning");
  assert.equal(
    r.check("documents to the office tomorrow morning", { isFinal: true, nowMs: T0 + 4000 }).suppress,
    true, "6-token tail fragment");
  // 7 matched / 9 candidate with ASR insertions, run intact.
  assert.equal(
    r.check("bring all the documents to the office tomorrow uh morning", { isFinal: true, nowMs: T0 + 4000 }).suppress,
    true, "long echo with inserted words");
  // Genuine: 6 quoted + 3 new words survives.
  assert.equal(
    r.check("documents to the office tomorrow morning works for me", { isFinal: true, nowMs: T0 + 4000 }).suppress,
    false, "quoting + reply retained");
});

check("QA D3: short phrase echo needs strong window (documented trade)", () => {
  const r = registryWith("see you tomorrow morning"); // 4 tokens
  assert.equal(r.check("you tomorrow morning", { isFinal: true, nowMs: T0 + 1000 }).suppress, true,
    "3-of-4 contiguous in strong window");
  const weak = T0 + E.estimatePlayedDurationMs("see you tomorrow morning") + E.ECHO_STRONG_TAIL_MS + 2000;
  assert.equal(r.check("you tomorrow morning", { isFinal: true, nowMs: weak }).suppress, false,
    "same fragment after strong window: retained (trade, D3)");
});

check("QA D1: registration idempotent — dedupe, prefix growth, recount after expiry", () => {
  const r = new E.EchoGuardRegistry();
  r.recordPlayed("we will meet tomorrow", "local-tts", T0);
  r.recordPlayed("we will meet tomorrow", "local-tts", T0 + 500); // play-start refresh
  r.recordPlayed("we will meet tomorrow morning", "local-tts", T0 + 900); // streamed growth
  r.recordPlayed("we will meet tomorrow", "local-tts", T0 + 1200); // clause part
  assert.equal(r.registeredTotal, 1, "one turn, one registration");
  assert.equal(
    r.check("we will meet tomorrow morning", { isFinal: true, nowMs: T0 + 2000 }).suppress, true,
    "grown text is what matches");
  // After the window expires, the same text playing again counts anew.
  const later = T0 + 60_000;
  r.recordPlayed("we will meet tomorrow morning", "local-tts", later);
  assert.equal(r.registeredTotal, 2);
});

check("QA D5: activeCount prunes expired entries", () => {
  const r = new E.EchoGuardRegistry();
  r.recordPlayed("we will meet tomorrow morning", "local-tts", Date.now());
  assert.equal(r.activeCount, 1);
  const stale = new E.EchoGuardRegistry();
  stale.recordPlayed("we will meet tomorrow morning", "local-tts", Date.now() - 120_000);
  assert.equal(stale.activeCount, 0, "expired entry not counted");
});

check("QA D1/D4/D5 wiring: early registration, audible bar, stale-evidence clears", () => {
  // Live streamed: register at gate release + text growth.
  assert.match(live, /noteStreamedVoiceText\(true\)/, "streamed release registers");
  assert.ok((live.match(/noteStreamedVoiceText\(\)/g) ?? []).length >= 2, "growth registers");
  assert.match(live, /onAudiblePlayback\?\.\(true\)/);
  assert.match(live, /asrFresh/, "stale barge-in ASR ignored");
  // V4: translated-final + clause onStart; Groq: voice-over start + chunk start.
  assert.ok((v4.match(/onVoiceOverText\?\.\(/g) ?? []).length >= 2, "v4 early registration");
  assert.ok((groq.match(/onVoiceOverText\?\.\(/g) ?? []).length >= 2, "groq early registration");
  assert.match(v4, /onAudiblePlayback\?\.\(true\)/);
  assert.match(groq, /onAudiblePlayback\?\.\(true\)/);
  // Page: all three engines wired; peer-tts on interim sync too.
  // Live variant carries (text, turnId) since fix round 2
  // (claim registration at first audio); registration unchanged.
  assert.ok((page.match(/onVoiceOverText: \(text(, turnId)?\) => \{?\s*registerPlayedEchoText\(text, "local-tts"\)/g) ?? []).length >= 3);
  assert.ok((page.match(/onAudiblePlayback: \(playing\) => setAudibleVoiceOverSource/g) ?? []).length >= 3);
  assert.ok(!/msg\.translatedFinal === true &&\s*msg\.translated\?\.trim\(\) &&\s*\(voiceModeRef/.test(page),
    "peer-tts no longer final-only");
  assert.match(page, /audibleVoiceOverSourcesRef\.current\.clear\(\)/);
  // Stale rung restore on failed acquisition.
  assert.match(page, /micConstraintRungRef\.current = prevRung/);
  assert.ok(!/TTS_MIC_TAIL_MS/.test(page), "no TTS mic tail");
});

console.log(`echo-guard: ${n} checks pass`);
