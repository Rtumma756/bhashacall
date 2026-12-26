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
  assert.equal(C.displayNameFor(room[0], "Host"), "Rakesh Tumma", "no redundant (Host) suffix — chip carries it (D9)");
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
  const lat2 = new C.ConferenceLatency();
  lat2.record("g-ben", "hi", "partial", 700); lat2.record("g-ben", "hi", "partial", 900);
  assert.equal(lat2.summary()["g-ben->hi:partial"].p50, 800, "interpolated p50 (D6)");
  lat2.record("g-ben", "hi", "fanout", -50);
  assert.equal(lat2.summary()["g-ben->hi:fanout"].dropped, 1, "implausible sample counted dropped (D6)");
  assert.match(C.LATENCY_STAGE_LABELS.voice, /queue wait/, "voice stage labelled honestly (D6)");
  assert.match(C.LATENCY_STAGE_LABELS.fanout, /fan-out hop/);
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


check("D1 host-control sender verification: guest spoofing host from is refused", () => {
  const base = { claimedFrom: "bc-room1", hostId: "bc-room1", myId: "g-ana" };
  assert.equal(C.verifyHostControlSender({ ...base, connectionSenderId: "bc-room1" }), true, "real host connection");
  assert.equal(C.verifyHostControlSender({ ...base, connectionSenderId: "g-ben" }), false, "guest connection claiming from=host refused");
  assert.equal(C.verifyHostControlSender({ ...base, connectionSenderId: "g-ana" }), false, "self refused");
  assert.equal(C.verifyHostControlSender({ connectionSenderId: "bc-room1", claimedFrom: "g-ben", hostId: "bc-room1", myId: "g-ana" }), false, "from mismatch refused");
  assert.equal(C.verifyHostControlSender({ ...base, connectionSenderId: null }), false);
});

check("D4 fan-out sender verification: only designated (or silent-designated takeover)", () => {
  // Ben speaks; Hindi designated is bc-room1 (lowest hi id).
  const args = { participants: room, speakerId: "g-ben", targetLang: "hi", sourceLang: "en" };
  assert.equal(C.verifyFanoutSender({ ...args, connectionSenderId: "bc-room1", claimedFrom: "bc-room1" }).ok, true);
  assert.equal(C.verifyFanoutSender({ ...args, connectionSenderId: "g-ana", claimedFrom: "bc-room1" }).ok, false, "from mismatch");
  assert.equal(C.verifyFanoutSender({ ...args, connectionSenderId: "g-ana", claimedFrom: "g-ana" }).ok, false, "non-designated same-target refused");
  assert.equal(C.verifyFanoutSender({ ...args, connectionSenderId: "g-cid", claimedFrom: "g-cid" }).ok, false, "wrong-language sender refused");
  assert.equal(C.verifyFanoutSender({ ...args, connectionSenderId: "g-ben", claimedFrom: "g-ben" }).ok, false, "speaker cannot fan out own turn");
  assert.equal(C.verifyFanoutSender({ ...args, connectionSenderId: "bc-room1", claimedFrom: "bc-room1", sourceLang: "te" }).ok, false, "source mismatch vs roster");
  assert.equal(C.verifyFanoutSender({ ...args, speakerId: "g-eve", connectionSenderId: "bc-room1", claimedFrom: "bc-room1" }).ok, false, "speaker not in roster");
  // D3 takeover copy: accepted only while designated silent.
  const now = 100000;
  assert.equal(C.verifyFanoutSender({ ...args, connectionSenderId: "g-ana", claimedFrom: "g-ana", takeover: true, lastDesignatedFanoutAt: now - 1000, now }).ok, false, "designated recently delivered — takeover refused");
  const tk = C.verifyFanoutSender({ ...args, connectionSenderId: "g-ana", claimedFrom: "g-ana", takeover: true, lastDesignatedFanoutAt: now - 7000, now });
  assert.equal(tk.ok, true); assert.equal(tk.via, "takeover");
  assert.equal(C.verifyFanoutSender({ ...args, connectionSenderId: "g-ana", claimedFrom: "g-ana", takeover: true, lastDesignatedFanoutAt: 0, now }).ok, true, "designated never delivered");
});

check("D3 takeover decision: silent designated after speech, not when delivering", () => {
  const t0 = 100000;
  // Spoke 2s, ended 7s ago, no fan-out since speech start.
  assert.equal(C.shouldTakeoverDesignated({ now: t0 + 9000, speechStartedAt: t0, lastSpeechAt: t0 + 2000, lastFanoutAt: t0 - 60000 }), true);
  // Fan-out arrived during speech: designated alive.
  assert.equal(C.shouldTakeoverDesignated({ now: t0 + 9000, speechStartedAt: t0, lastSpeechAt: t0 + 2000, lastFanoutAt: t0 + 500 }), false);
  // Just ended: too soon.
  assert.equal(C.shouldTakeoverDesignated({ now: t0 + 4000, speechStartedAt: t0, lastSpeechAt: t0 + 2000, lastFanoutAt: 0 }), false);
  // Continuous speech past cap, no fan-out.
  assert.equal(C.shouldTakeoverDesignated({ now: t0 + 16000, speechStartedAt: t0, lastSpeechAt: t0 + 16000, lastFanoutAt: 0 }), true);
  // Noise blip too short.
  assert.equal(C.shouldTakeoverDesignated({ now: t0 + 9000, speechStartedAt: t0, lastSpeechAt: t0 + 200, lastFanoutAt: 0 }), false);
});

check("D2 leave detection: presence prune + peer-unavailable parse", () => {
  const now = 1000000;
  assert.equal(C.shouldPruneSilentPeer({ now, rosterSize: 4, lastSeenAt: now - 21000 }), true, "silent conference peer pruned");
  assert.equal(C.shouldPruneSilentPeer({ now, rosterSize: 4, lastSeenAt: now - 10000 }), false, "recently seen kept");
  assert.equal(C.shouldPruneSilentPeer({ now, rosterSize: 2, lastSeenAt: now - 60000 }), false, "1:1 graces untouched");
  assert.equal(C.shouldPruneSilentPeer({ now, rosterSize: 4, lastSeenAt: now - 60000, backgroundedAt: now - 60000 }), false, "backgrounded grace kept");
  assert.equal(C.shouldPruneSilentPeer({ now, rosterSize: 4, lastSeenAt: now - 200000, backgroundedAt: now - 200000 }), true, "backgrounded past grace pruned");
  assert.equal(C.shouldPruneSilentPeer({ now, rosterSize: 4, lastSeenAt: 0 }), false, "never-seen not pruned by this rule");
  assert.equal(C.parsePeerUnavailableId("Could not connect to peer g-cid123"), "g-cid123");
  assert.equal(C.parsePeerUnavailableId("Could not connect to peer bc-abc."), "bc-abc");
  assert.equal(C.parsePeerUnavailableId("network error"), null);
  assert.equal(C.parsePeerUnavailableId(undefined), null);
});

check("D5 diag counts: own patches are not duplicates; received counts turns", () => {
  const reg = new C.FanoutRegistry();
  // Designated translator streams 6 patches of one turn.
  for (let i = 0; i < 6; i++) reg.claim("g-ben", "t1", "hi", "bc-room1");
  let snap = reg.snapshot();
  assert.equal(snap.translated, 1);
  assert.equal(snap.duplicatesRefused, 0, "own interim patches not refused");
  // A second claimant for the same turn IS a duplicate.
  reg.claim("g-ben", "t1", "hi", "g-ana");
  assert.equal(reg.snapshot().duplicatesRefused, 1);
  // Received: 6 patches of one turn count once.
  for (let i = 0; i < 6; i++) reg.noteReceived("g-ben", "t1", "hi");
  reg.noteReceived("g-ben", "t2", "hi");
  assert.equal(reg.snapshot().received, 2);
});

check("D7 voice queue: same turn id from two speakers both voice; peek holds", () => {
  const q = new C.ConferenceVoiceQueue();
  assert.equal(q.enqueue({ turnId: "sync-v4-1", speakerId: "g-ben", text: "one", lang: "hi", at: 1 }), true);
  assert.equal(q.enqueue({ turnId: "sync-v4-1", speakerId: "g-cid", text: "two", lang: "hi", at: 2 }), true, "speaker+turn dedup");
  assert.equal(q.enqueue({ turnId: "sync-v4-1", speakerId: "g-ben", text: "dup", lang: "hi", at: 3 }), false);
  assert.equal(q.peek().text, "one");
  assert.equal(q.size, 2, "peek does not dequeue (no-drop drain)");
  assert.equal(q.next().text, "one");
  assert.equal(q.next().text, "two");
});

check("D9 identity: role-suffix/bidi/zero-width names, stable colour, one host", () => {
  assert.equal(C.sanitizeDisplayName("Ana (Host)"), "Ana");
  assert.equal(C.sanitizeDisplayName("Ana (You) (Host)"), "Ana");
  assert.equal(C.sanitizeDisplayName("Ana\u202Etxt"), "Ana txt");
  assert.ok(!/[\u200b-\u200f\u202a-\u202e]/.test(C.sanitizeDisplayName("A\u200Bn\u202Ea")));
  assert.equal(C.assignColorIndex([0, 1, 3]), 2);
  assert.equal(C.assignColorIndex([0, 2]), 1, "freed slot reused, survivors keep theirs");
  // Colour stability across leave via roster reducer slots.
  let r = { participants: [] };
  for (const p of room) r = C.applyRosterEvent(r.participants, { kind: "join", participant: { ...p, deviceId: `dev-${p.id}` } });
  const cidColor = r.participants.find((p) => p.id === "g-cid").colorIndex;
  r = C.applyRosterEvent(r.participants, { kind: "leave", id: "g-ana" });
  assert.equal(r.participants.find((p) => p.id === "g-cid").colorIndex, cidColor, "Cid colour unchanged after Ana leaves");
  // Second host claim stripped; host same-device rejoin keeps flag.
  const second = C.applyRosterEvent(r.participants, { kind: "join", participant: { id: "g-eve", lang: "en", isHost: true } });
  assert.equal(second.participants.filter((p) => p.isHost).length, 1);
  const hostRejoin = C.applyRosterEvent(r.participants, { kind: "join", participant: { id: "bc-room1-b", lang: "hi", deviceId: "dev-bc-room1" } });
  assert.equal(hostRejoin.participants.filter((p) => p.isHost).length, 1, "host flag survives rejoin");
  assert.equal(hostRejoin.participants.find((p) => p.id === "bc-room1-b").isHost, true);
  // Unknown speaker language: no election.
  const unknown = room.map((p) => (p.id === "g-ben" ? { ...p, lang: null } : p));
  assert.deepEqual(C.routingPlan(unknown, "g-ben").targetLangs, []);
  assert.equal(C.conferenceEnginePlan(unknown).filter((e) => e.speakerId === "g-ben").length, 0);
});

check("page wiring: routing gate, fan-out, same-lang duck, avatars, QR, host controls", () => {
  assert.match(page, /myRoutingAction\(confParticipants\(\)/, "routing gate wired");
  assert.match(page, /fanout: true/, "fan-out broadcast tagged");
  assert.match(page, /const throttleMs = 350;/, "interim throttle 150ms every topology (Dec 12 STT fix)");
  assert.match(page, /msg\.fanout === true && msg\.targetLang/, "fan-out receive routing");
  assert.match(page, /sameLanguage[\s\S]{0,200}return ttsSpeaking \? DUCKED_VOLUME : 1/, "same-language original audible");
  assert.match(page, /jt-person-boxes/, "Dec26 person boxes replace tiny avatar tiles");
  assert.match(page, /turns: feedTurns\.filter\(\(t\) => t\.peerId === p\.id\)/, "each box holds only its person's turns");
  assert.ok(!page.includes("<HoloStage"), "holograms no longer rendered");
  assert.match(page, /data-testid="name-input"/);
  assert.match(page, /data-testid="joiner-name-input"/);
  assert.match(page, /<InviteQr link=\{shareLink\(\)\} \/>/, "QR invite");
  assert.match(page, /data-testid="host-end-all-btn"/);
  assert.match(page, /host-mute-\$\{i\}/);
  assert.match(page, /type: "profile"/, "profile broadcast");
  assert.match(page, /reevaluateConferenceRoutingRef\.current\(\)/, "takeover re-evaluation");
  // Fix round D1-D9 wiring.
  assert.match(page, /verifyHostControlSender\(\{/, "D1 connection-sender host-control check");
  assert.match(page, /applyHostControlRef\.current\(data, id\)/, "D1 wire passes connection sender");
  assert.match(page, /verifyFanoutSender\(\{/, "D4 fan-out sender verification");
  assert.match(page, /applyTurnSync\(data, id\)/, "D4 wire passes connection sender");
  assert.match(page, /shouldPruneSilentPeer\(\{/, "D2 presence prune");
  assert.match(page, /notePeerUnavailableRef\.current\(err\)/, "D2 peer-unavailable evidence");
  assert.match(page, /type: "presence"/, "D2 presence heartbeat");
  assert.match(page, /shouldTakeoverDesignated\(\{/, "D3 takeover tick");
  assert.match(page, /takeover: true/, "D3 takeover fan-out tag");
  assert.match(page, /claim\(speakerPeerId, turnId, myLangRef\.current, myPeerIdRef\.current\)/, "D5 claimant-scoped claim");
  assert.match(page, /noteReceived\(msg\.speaker, msg\.turnId, msg\.targetLang\)/, "D5 received per turn");
  assert.match(page, /LATENCY_STAGE_LABELS/, "D6 honest diag labels");
  assert.match(page, /"fanout", Date\.now\(\) - msg\.at/, "D6 fan-out hop recorded");
  assert.match(page, /voiceOverSourcesRef\.current\.size > 0/, "D8 all TTS sources duck");
  assert.match(page, /assignColorIndex\(rosterRef\.current/, "D9 stable colour slot");
  assert.match(peer, /isPresenceMessage/);
  assert.match(peer, /takeover\?: boolean/);
  assert.match(peer, /isProfileMessage/);
  assert.match(peer, /isHostControlMessage/);
  assert.match(stage, /conference-avatar/);
  assert.match(stage, /renderSVG/, "QR generated locally, no third-party service");
});

console.log(`v5-conference: ${passed} checks pass`);
