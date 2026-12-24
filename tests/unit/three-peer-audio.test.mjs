/**
 * Dec 23 2026 3-person live test (Preview ntgg7zrlu, room
 * kpa65c): "only guest and host is able to hear, the other
 * person can't hear" + "translation is not coming up".
 * Log evidence: host en + guest1 en + guest2 te, Read/text
 * mode; guest<->guest extra-peer audio silent while primary
 * host<->guest worked; designated fan-out never reached the
 * host (duplicate takeover engine); V4 turn RMS 0.000 while
 * chunked legs heard >=0.01, Live finals retracted, Groq
 * Whisper 429 (10 RPM exhausted).
 *
 * This suite pins the three fixes, synthetic only:
 *  1. both-dial mesh stays (a deterministic one-dialer mesh
 *     broke 4-person formation synthetically and was reverted
 *     same night); glare replacement streams are healed where
 *     they land (element re-attach + kick/heal all elements);
 *  2. routing sees media-connected peers even when the roster
 *     copy lags (fan-out can no longer be dropped as
 *     "not a conference"), capped so a 5th record is never
 *     elected;
 *  3. every direction in a 3-person room has a hearing path:
 *     routing action per listener (translate / fan-out /
 *     original) and one audio element per remote peer in the
 *     page wiring, with heal/kick covering ALL elements;
 *  4. V4/Groq capture graphs reach the destination through a
 *     zero-gain sink (Safari flat-zero analyser/worklet).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "three-peer-audio");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  ["tsc", "lib/conference.ts", "--outDir", outDir, "--module", "nodenext",
   "--target", "es2022", "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" },
);
const C = await import(join(outDir, "conference.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
const groq = readFileSync(join(ROOT, "lib/call-groq.ts"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

// The Dec 23 room shape: host en, guest1 en, guest2 te.
const host = { id: "bc-kpa65c", lang: "en", isHost: true };
const g1 = { id: "bc-j-f8mog2uw", lang: "en" };
const g2 = { id: "bc-j-k6cxxxxx", lang: "te" };
const room = [host, g1, g2];

check("mesh dial: both-dial mesh kept, glare replacement healed", () => {
  // applyRoster dials every roster peer without a media conn —
  // the proven formation path. A one-dialer variant pruned
  // guests silent in the 4-person synthetic and was reverted.
  assert.match(page, /dialPeerRef\.current\(p\.id, p\.lang \?\? null\)/,
    "applyRoster dials roster peers without a media conn");
  assert.doesNotMatch(page, /shouldDialMeshPeer/,
    "deterministic one-dialer mesh stays reverted");
  // Glare: smaller id keeps outbound, larger yields + answers,
  // and the replacement stream rebinds audio + engines.
  assert.match(page, /rec\.dialing && rec\.mediaConn/,
    "glare branch present");
  assert.match(page, /elForPeer\.srcObject !== rec\.stream/,
    "diagnostics tick re-attaches superseded-stream elements");
});

check("routing union: media-connected peer counts even if roster lags", () => {
  // Guest1's roster copy still says host+self; guest2 is
  // media-connected. Routing must read 3 people, or guest1's
  // fan-out is dropped as not-a-conference (Dec 23 root cause).
  const merged = C.mergeConferenceParticipants([host, g1], [host, g2]);
  assert.deepEqual(merged.map((p) => p.id), [host.id, g1.id, g2.id]);
  // Roster entry wins over the connected copy.
  const rosterWins = C.mergeConferenceParticipants(
    [{ ...g2, lang: "te", name: "Roster" }],
    [{ ...g2, lang: "hi", name: "Record" }],
  );
  assert.equal(rosterWins[0].lang, "te");
  assert.equal(rosterWins[0].name, "Roster");
  // Cap: a 5th connected record is never merged/elected.
  const full = C.mergeConferenceParticipants(
    [host, g1, g2, { id: "bc-j-fourth", lang: "hi" }],
    [{ id: "bc-j-fifth", lang: "en" }],
  );
  assert.equal(full.length, 4);
  assert.ok(!full.some((p) => p.id === "bc-j-fifth"));
  // Page wiring: confParticipants unions media-connected records.
  assert.match(page, /mergeConferenceParticipants\(list, connected\)/);
  assert.match(page, /if \(!rec\.mediaConn && !rec\.stream\) continue;/,
    "data-only records are not merged");
});

check("3 peers hear all directions: one hearing path per listener", () => {
  // Every ordered speaker->listener pair resolves to exactly
  // one of translate (own engine) / receive-fanout (designated
  // listener's broadcast) / original (same language, raw audio).
  for (const speaker of room) {
    for (const listener of room) {
      if (listener.id === speaker.id) continue;
      const { action, designatedId } = C.myRoutingAction(room, listener.id, speaker.id);
      assert.ok(
        ["translate", "receive-fanout", "original"].includes(action),
        `${speaker.id} -> ${listener.id}: ${action}`,
      );
      if (action === "receive-fanout") {
        assert.ok(designatedId && designatedId !== listener.id,
          "fan-out listener has a designated translator");
        // The designated translator really is translating.
        assert.equal(
          C.myRoutingAction(room, designatedId, speaker.id).action,
          "translate",
        );
      }
      if (listener.lang === speaker.lang) assert.equal(action, "original");
    }
  }
  // Dec 23 shape specifically: guest2 (te) speaking needs ONE
  // English translation — guest1 designated, host fan-out (the
  // host must NOT need a duplicate takeover engine).
  assert.equal(C.myRoutingAction(room, g1.id, g2.id).action, "translate");
  assert.equal(C.myRoutingAction(room, host.id, g2.id).action, "receive-fanout");
  assert.equal(C.myRoutingAction(room, host.id, g2.id).designatedId, g1.id);
  // Host/guest1 (en) speaking: guest2 translates, the other
  // English listener hears the original.
  assert.equal(C.myRoutingAction(room, g2.id, host.id).action, "translate");
  assert.equal(C.myRoutingAction(room, g2.id, g1.id).action, "translate");
  assert.equal(C.myRoutingAction(room, g1.id, host.id).action, "original");
  assert.equal(C.myRoutingAction(room, host.id, g1.id).action, "original");
  // Engine count for the room: en->te once per en speaker is
  // guest2's two engines; te->en once. No duplicate en engine.
  const plan = C.conferenceEnginePlan(room);
  assert.equal(plan.filter((e) => e.targetLang === "en").length, 1);
  assert.equal(plan.filter((e) => e.targetLang === "te").length, 2);
});

check("audio elements: one per remote peer, heal/kick cover all", () => {
  // Primary element + one extra element per non-primary peer.
  assert.match(page, /data-testid="remote-audio"/);
  assert.match(page, /data-testid=\{`remote-audio-\$\{id\}`\}/);
  assert.match(page, /\.filter\(\(p\) => !p\.isMe && !p\.isPrimary\)/);
  // Dec 23 root cause: elements came from roster participants
  // only, so a roster-lagged 3rd person had NO element at all.
  // Media-connected peers must get one regardless of roster.
  assert.match(page, /extraAudioPeerIds/);
  assert.match(page, /refreshExtraAudioPeers\(\);/);
  assert.match(page, /peersRef\.current\.size >= 2/,
    "ducking conference check counts media peers, not roster only");
  // Kick covers every element, not only the primary.
  const kick = page.slice(page.indexOf("const kickRemoteAudio"));
  assert.match(kick.slice(0, 900), /allRemoteAudioEls\(\)\.filter/);
  // Diagnostics heal re-attaches a mismatched extra-peer stream.
  assert.match(page, /elForPeer\.srcObject !== rec\.stream/);
  // Blocked flag: allSettled, one success cannot mask a rejection.
  assert.match(page, /Promise\.allSettled\(plays\)/);
});

check("capture graph: V4 + Groq analyser/worklet reach destination at zero gain", () => {
  for (const [name, src] of [["call-v4", v4], ["call-groq", groq]]) {
    assert.match(src, /analyserSink\.gain\.value = 0/, `${name} analyser sink`);
    assert.match(src, /analyser\.connect\(analyserSink\)/, `${name} analyser -> sink`);
    assert.match(src, /analyserSink\.connect\(this\.audioCtx\.destination\)/,
      `${name} sink -> destination`);
    assert.ok(
      (src.match(/gain\.value = 0/g) ?? []).length >= 3,
      `${name}: analyser + worklet + script-processor sinks`,
    );
    assert.doesNotMatch(src, /node\.connect\(this\.audioCtx\.destination\)/,
      `${name}: no full-gain destination connection (echo)`);
  }
});

console.log(`three-peer-audio: ${passed} checks passed`);
