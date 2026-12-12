/**
 * JusTalk conference + avatars (Dec 11, 2026): identity, routing
 * election, fan-out dedup (once per target language, not per
 * listener), same-language original, voice queue barge-in/no-drop,
 * roster join/leave/rejoin/profile, host controls, latency
 * instrumentation, simulated 10-minute 4-person soak, and page
 * wiring. Pure + simulated — no provider calls, no spend, no
 * phone claim.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "v5-conference");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  ["tsc", "lib/conference.ts", "lib/transcript-turns.ts",
   "--outDir", outDir, "--module", "nodenext", "--target", "es2022",
   "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" },
);
const C = await import(join(outDir, "conference.js"));
const T = await import(join(outDir, "transcript-turns.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const peer = readFileSync(join(ROOT, "lib/peer.ts"), "utf8");
const stage = readFileSync(join(ROOT, "components/conference/ConferenceStage.tsx"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

// Room: host Hindi, guest Hindi, guest English, guest Telugu.
const room = [
  { id: "bc-room1", lang: "hi", name: "Rakesh Tumma", isHost: true },
  { id: "g-ana", lang: "hi", name: "Ana" },
  { id: "g-ben", lang: "en", name: "Ben" },
  { id: "g-cid", lang: "te", name: "Cid" },
];

check("identity: sanitize, initials, stable distinct slot colours, display name", () => {
  assert.equal(C.sanitizeDisplayName("  Rakesh   Tumma \n"), "Rakesh Tumma");
  assert.equal(C.sanitizeDisplayName("x".repeat(40)).length, 24);
  assert.equal(C.sanitizeDisplayName(42), "");
  assert.equal(C.initialsFor("Rakesh Tumma", "Host"), "RT");
  assert.equal(C.initialsFor("Ana", "Guest 1"), "A");
  assert.equal(C.initialsFor("", "Guest 2"), "G2");
  const colors = room.map((p, i) => C.avatarColorFor(i, p.id));
  assert.equal(new Set(colors).size, 4, "4 people, 4 distinct colours");
  assert.equal(C.avatarColorFor(0, "anyone"), colors[0], "slot colour same on every phone");
  assert.equal(C.displayNameFor(room[0], "Host"), "Rakesh Tumma (Host)");
  assert.equal(C.displayNameFor({ id: "x", lang: "en" }, "Guest 1"), "Guest 1");
});

check("routing: designated once per target, same-language hears original", () => {
  // Ben (en) speaks: two Hindi listeners -> ONE designated Hindi
  // translator, the other receives fan-out; Telugu designated too.
  const plan = C.routingPlan(room, "g-ben");
  assert.deepEqual(plan.targetLangs, ["hi", "te"]);
  assert.equal(plan.designated.hi, "bc-room1"); // lowest id among hi listeners
  assert.deepEqual(plan.fanoutListeners, ["g-ana"]);
  assert.equal(plan.designated.te, "g-cid");
  assert.equal(C.myRoutingAction(room, "g-ana", "g-ben").action, "receive-fanout");
  assert.equal(C.myRoutingAction(room, "bc-room1", "g-ben").action, "translate");
  // Rakesh (hi) speaks: Ana (hi) hears original, no TTS/engine.
  assert.equal(C.myRoutingAction(room, "g-ana", "bc-room1").action, "original");
  assert.deepEqual(C.routingPlan(room, "bc-room1").originalListeners, ["g-ana"]);
  // Engine count for the whole room: pairs present, not listeners.
  // hi speakers x2 -> en,te (4); en -> hi,te (2); te -> hi,en (2) = 8
  // designated engines vs 12 listener-speaker pairs naive.
  assert.equal(C.conferenceEnginePlan(room).length, 8);
});

check("1:1 untouched: below 3 people everyone translates (legacy)", () => {
  const duo = room.slice(0, 2); // both Hindi
  assert.equal(C.myRoutingAction(duo, "g-ana", "bc-room1").action, "translate");
});

check("takeover: designated leaves -> next same-language listener designated", () => {
  const after = room.filter((p) => p.id !== "bc-room1");
  assert.equal(C.routingPlan(after, "g-ben").designated.hi, "g-ana");
  assert.equal(C.myRoutingAction(after, "g-ana", "g-ben").action, "translate");
  // Language change re-elects: Ana switches hi->en; Ben speaking now
  // needs hi (host only) + te; Ana is original-language for Ben.
  const changed = room.map((p) => (p.id === "g-ana" ? { ...p, lang: "en" } : p));
  assert.equal(C.myRoutingAction(changed, "g-ana", "g-ben").action, "original");
  assert.deepEqual(C.routingPlan(changed, "g-ben").targetLangs, ["hi", "te"]);
});

check("fan-out dedup registry: one claim per turn+target, duplicates refused", () => {
  const reg = new C.FanoutRegistry();
  assert.equal(reg.claim("g-ben", "t1", "hi"), true);
  assert.equal(reg.claim("g-ben", "t1", "hi"), false, "second Hindi translation refused");
  assert.equal(reg.claim("g-ben", "t1", "te"), true);
  assert.equal(reg.claim("g-ben", "t2", "hi"), true);
  const snap = reg.snapshot();
  assert.equal(snap.translated, 3);
  assert.equal(snap.duplicatesRefused, 1);
  assert.deepEqual(snap.byTarget, { hi: 2, te: 1 });
});

check("voice queue: serial, barge-in for active speaker, dedup, never drops", () => {
  const q = new C.ConferenceVoiceQueue();
  q.enqueue({ turnId: "a1", speakerId: "g-ana", text: "one", lang: "en", at: 1 });
  q.enqueue({ turnId: "b1", speakerId: "g-ben", text: "two", lang: "en", at: 2 });
  q.enqueue({ turnId: "a2", speakerId: "g-ana", text: "three", lang: "en", at: 3 });
  assert.equal(q.enqueue({ turnId: "a1", speakerId: "g-ana", text: "dup", lang: "en", at: 4 }), false);
  q.setActiveSpeaker("g-ben"); // Ben is speaking now: his turn barges ahead
  assert.deepEqual(q.peekOrder(), ["b1", "a1", "a2"]);
  assert.equal(q.next().turnId, "b1");
  q.setActiveSpeaker(null);
  assert.equal(q.next().turnId, "a1");
  assert.equal(q.next().turnId, "a2");
  assert.equal(q.next(), null);
  // Depth never sheds: 50 queued turns all drain.
  for (let i = 0; i < 50; i++) q.enqueue({ turnId: `x${i}`, speakerId: "g-cid", text: `t${i}`, lang: "hi", at: i });
  let drained = 0;
  while (q.next()) drained++;
  assert.equal(drained, 50);
});

check("roster: join cap, same-device rejoin replaces, leave, profile change", () => {
  let r = { participants: [] };
  for (const p of room) r = C.applyRosterEvent(r.participants, { kind: "join", participant: { ...p, deviceId: `dev-${p.id}` } });
  assert.equal(r.participants.length, 4);
  const fifth = C.applyRosterEvent(r.participants, { kind: "join", participant: { id: "g-eve", lang: "en" } });
  assert.equal(fifth.refused, "full");
  assert.equal(fifth.participants.length, 4);
  // Rejoin same device under a new id replaces, never a 5th person.
  const rejoin = C.applyRosterEvent(r.participants, {
    kind: "join",
    participant: { id: "g-ana-2", lang: "hi", name: "Ana", deviceId: "dev-g-ana" },
  });
  assert.equal(rejoin.replacedId, "g-ana");
  assert.equal(rejoin.participants.length, 4);
  // Leave + language/name/mute profile change mid-call.
  let list = C.applyRosterEvent(rejoin.participants, { kind: "leave", id: "g-cid" }).participants;
  assert.equal(list.length, 3);
  list = C.applyRosterEvent(list, { kind: "profile", id: "g-ben", lang: "gu", name: "Ben Shah", muted: true }).participants;
  const ben = list.find((p) => p.id === "g-ben");
  assert.equal(ben.lang, "gu");
  assert.equal(ben.name, "Ben Shah");
  assert.equal(ben.muted, true);
});

check("host controls: only host mute-request/end; anyone copies link", () => {
  assert.equal(C.canHostControl(room, "bc-room1", "mute-request", "g-ana"), true);
  assert.equal(C.canHostControl(room, "g-ana", "mute-request", "g-ben"), false);
  assert.equal(C.canHostControl(room, "bc-room1", "mute-request", "bc-room1"), false);
  assert.equal(C.canHostControl(room, "bc-room1", "end-for-all"), true);
  assert.equal(C.canHostControl(room, "g-ben", "end-for-all"), false);
  assert.equal(C.canHostControl(room, "g-ben", "copy-link"), true);
  assert.equal(C.canHostControl(room, null, "copy-link"), false);
});

check("latency instrumentation: per pair/stage percentiles + honest floors", () => {
  const lat = new C.ConferenceLatency();
  for (const ms of [700, 800, 900, 1000, 2000]) lat.record("g-ben", "hi", "partial", ms);
  lat.record("g-ben", "hi", "final", 1500);
  lat.record("g-ben", "te", "voice", 1800);
  lat.record("g-ben", "hi", "partial", -5); // invalid ignored
  const s = lat.summary();
  assert.equal(s["g-ben->hi:partial"].count, 5);
  assert.equal(s["g-ben->hi:partial"].p50, 900);
  assert.equal(s["g-ben->hi:partial"].max, 2000);
  assert.ok(C.CONFERENCE_LATENCY_FLOORS.speculativePartialMs >= 600, "floor is honest, not marketing");
});

check("simulated 10-minute soak: 4 people, dedup counts, no missed turns", () => {
  // 240 turns over a simulated 10 minutes (one per 2.5 s), speakers
  // rotating, occasional overlap (two speakers in the same slot).
  const reg = new C.FanoutRegistry();
  const queue = new C.ConferenceVoiceQueue();
  const lat = new C.ConferenceLatency();
  let expectedTranslations = 0;
  let naiveTranslations = 0;
  let voiced = 0;
  const seenTurns = new Set();
  for (let i = 0; i < 240; i++) {
    const speaker = room[i % 4];
    const plan = C.routingPlan(room, speaker.id);
    expectedTranslations += plan.targetLangs.length;
    naiveTranslations += room.filter((p) => p.id !== speaker.id && p.lang !== speaker.lang).length;
    for (const lang of plan.targetLangs) {
      assert.equal(reg.claim(speaker.id, `turn-${i}`, lang), true);
      // A naive second listener trying the same target is refused.
      reg.claim(speaker.id, `turn-${i}`, lang);
      lat.record(speaker.id, lang, "final", 1000 + ((i * 37) % 900));
    }
    // One listener's voice queue receives every final not in their
    // own language; drain one per slot (overlap backlog holds).
    if (speaker.lang !== "hi") {
      queue.enqueue({ turnId: `turn-${i}`, speakerId: speaker.id, text: `line ${i}`, lang: "hi", at: i * 2500 });
      seenTurns.add(`turn-${i}`);
    }
    if (i % 3 === 0) { if (queue.next()) voiced++; }
  }
  while (queue.next()) voiced++;
  const snap = reg.snapshot();
  assert.equal(snap.translated, expectedTranslations, "once per target language");
  assert.ok(snap.translated < naiveTranslations, `dedup saves work (${snap.translated} < ${naiveTranslations})`);
  assert.equal(snap.duplicatesRefused, expectedTranslations);
  assert.equal(voiced, seenTurns.size, "every queued turn voiced, none dropped");
  assert.ok(Object.keys(lat.summary()).length >= 6, "latency tracked per pair");
});

check("fan-out receiver transcript: speculative holds, final lands once", () => {
  // Ana (hi) receives Ben's turn via fan-out: interim speculative,
  // a stale shorter interim must not shrink it (hold), final closes.
  let turns = [];
  const apply = (patch) => {
    const r = T.applyTranscriptTurnPatch(turns, "g-ben", "en", patch, () => "x1");
    turns = r.turns;
    return r;
  };
  apply({ heard: "We will meet tomorrow", heardFinal: false, turnId: "sync-v4-e-1", patchSeq: 1 });
  apply({ translated: "हम कल मिलेंगे", translatedFinal: false, turnId: "sync-v4-e-1", patchSeq: 2 });
  apply({ translated: "हम", translatedFinal: false, turnId: "sync-v4-e-1", patchSeq: 1 }); // stale
  assert.equal(turns[0].translated, "हम कल मिलेंगे", "held, not shrunk by stale interim");
  apply({ heard: "We will meet tomorrow at ten", heardFinal: true, turnId: "sync-v4-e-1", patchSeq: 3 });
  apply({ translated: "हम कल दस बजे मिलेंगे", translatedFinal: true, turnId: "sync-v4-e-1", patchSeq: 4 });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].final, true);
  assert.equal(turns[0].translated, "हम कल दस बजे मिलेंगे");
});

check("page wiring: routing gate, fan-out, same-lang duck, avatars, QR, host controls", () => {
  assert.match(page, /myRoutingAction\(confParticipants\(\)/, "routing gate wired");
  assert.match(page, /fanout: true/, "fan-out broadcast tagged");
  assert.match(page, /isConference \? 150 : 500/, "fan-out interim throttle 150ms");
  assert.match(page, /msg\.fanout === true && msg\.targetLang/, "fan-out receive routing");
  assert.match(page, /sameLanguage[\s\S]{0,200}return ttsSpeaking \? DUCKED_VOLUME : 1/, "same-language original audible");
  assert.match(page, /<ConferenceStage tiles=\{confTiles\} \/>/, "avatar stage replaces holograms");
  assert.ok(!page.includes("<HoloStage"), "holograms no longer rendered");
  assert.match(page, /data-testid="name-input"/);
  assert.match(page, /data-testid="joiner-name-input"/);
  assert.match(page, /<InviteQr link=\{shareLink\(\)\} \/>/, "QR invite");
  assert.match(page, /data-testid="host-end-all-btn"/);
  assert.match(page, /host-mute-\$\{i\}/);
  assert.match(page, /type: "profile"/, "profile broadcast");
  assert.match(page, /reevaluateConferenceRoutingRef\.current\(\)/, "takeover re-evaluation");
  assert.match(peer, /isProfileMessage/);
  assert.match(peer, /isHostControlMessage/);
  assert.match(stage, /conference-avatar/);
  assert.match(stage, /renderSVG/, "QR generated locally, no third-party service");
});

console.log(`v5-conference: ${passed} checks pass`);
