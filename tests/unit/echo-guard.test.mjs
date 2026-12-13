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

check("overlap: genuine speech during playback passes; mic never held", () => {
  const r = registryWith("మనం రేపు ఉదయం ఆఫీసులో కలుద్దాం", "peer-tts");
  // Host talks over the Telugu voice-over with NEW Telugu.
  assert.equal(
    r.check("ఆగు నేను ఇంకా చెప్పాలి ముఖ్యమైన విషయం ఉంది", { isFinal: true, nowMs: T0 + 1000 }).suppress,
    false,
  );
  // Last round's forbidden regression, re-pinned:
  assert.equal(policy.micTrackEnabled({ userMuted: false, mode: "translated", floor: "open", voiceOverPlaying: true }), true);
  assert.equal(policy.micTrackEnabled({ userMuted: false, mode: "moderated", floor: "mine", voiceOverPlaying: true }), true);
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
  assert.equal(E.localSpeechRmsThreshold(false), 0.02);
  assert.equal(E.localSpeechRmsThreshold(true), 0.05);
  assert.match(page, /localSpeechRmsThreshold\(voiceOverSourcesRef\.current\.size > 0\)/);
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
  // Forbidden regression guard: no voice-over mic hold anywhere.
  assert.ok(!/track\.enabled = .*voiceOver/.test(page), "mic never held by voice-over");
});

console.log(`echo-guard: ${n} checks pass`);
