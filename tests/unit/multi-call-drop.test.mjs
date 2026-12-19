/**
 * Multi-call drop resilience (Dec 17 2026): one person dropping
 * from a 3-person call keeps the session active for the other 2.
 * Pure helpers + page wiring pins. No provider calls, no phone
 * claim.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "multi-call-drop");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  ["tsc", "lib/multi-call-drop.ts", "--outDir", outDir, "--module", "nodenext",
   "--target", "es2022", "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" },
);
const M = await import(join(outDir, "multi-call-drop.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

check("guest drop in 3-person call: remove only, session continues for 2", () => {
  assert.equal(M.departureAction({ participantCount: 3, departingIsHost: false }), "remove");
  assert.equal(M.departureAction({ participantCount: 4, departingIsHost: false }), "remove");
});

check("host drop in 3-person call: elect a survivor, never end", () => {
  assert.equal(M.departureAction({ participantCount: 3, departingIsHost: true }), "elect");
  assert.equal(M.departureAction({ participantCount: 4, departingIsHost: true }), "elect");
});

check("explicit Leave in 1:1 never ends survivor; drop still ends", () => {
  assert.equal(M.departureAction({ participantCount: 2, departingIsHost: false, explicitLeave: true }), "remove");
  assert.equal(M.departureAction({ participantCount: 2, departingIsHost: true, explicitLeave: true }), "elect");
});
check("1:1 drop still ends the call (both roles)", () => {
  assert.equal(M.departureAction({ participantCount: 2, departingIsHost: true }), "end");
  assert.equal(M.departureAction({ participantCount: 2, departingIsHost: false }), "end");
  assert.equal(M.departureAction({ participantCount: 1, departingIsHost: false }), "end");
});

check("election is deterministic: same winner on every survivor", () => {
  assert.equal(M.electHost(["g-b", "g-a"], "host-1"), "g-a");
  assert.equal(M.electHost(["g-a", "g-b"], "host-1"), "g-a");
  assert.equal(M.electHost(["g-a", "host-1"], "host-1"), "host-1", "original host outranks");
  assert.equal(M.electHost([], "host-1"), null);
});

check("plain left/rejoined notices name the person and the count", () => {
  assert.match(M.presenceNotice({ name: "Ana", kind: "left", remainingCount: 2 }), /Ana left — the call continues with 2 people/);
  assert.match(M.presenceNotice({ name: "Ana", kind: "rejoined", remainingCount: 3 }), /Ana rejoined — 3 people/);
  assert.match(M.presenceNotice({ name: null, kind: "left", remainingCount: 2 }), /A participant left/);
});

check("room alias takeover only for the elected winner of the original host address", () => {
  const base = { deadHostId: "host-1", myPeerId: "g-a", winnerId: "g-a", originalHostId: "host-1" };
  assert.equal(M.shouldTakeRoomAlias(base), true);
  assert.equal(M.shouldTakeRoomAlias({ ...base, winnerId: "g-b" }), false, "loser never takes the address");
  assert.equal(M.shouldTakeRoomAlias({ ...base, myPeerId: "host-1", winnerId: "host-1" }), false, "already mine");
  assert.equal(M.shouldTakeRoomAlias({ ...base, deadHostId: "g-x", survivors: ["g-a", "g-b"] }), true, "alias holder dropped in 4-person call: address moves to new winner");
  assert.equal(M.shouldTakeRoomAlias({ ...base, survivors: ["g-a", "host-1"] }), false, "original host back: no alias");
});

check("page wiring: every host-departure path elects in a group, none ends it", () => {
  // Data bye + media bye + leaving-grace all route through the helper.
  const uses = page.match(/departureAction\(/g) ?? [];
  assert.ok(uses.length >= 2, `departureAction used on all paths (found ${uses.length})`);
  assert.ok(!/id === hostIdRef\.current\) \{\s*\n\s*byeReceivedRef\.current = true;\s*\n\s*endCall/.test(page),
    "data bye from host no longer ends a group call unconditionally");
  assert.ok(page.includes("handlePeerByeRef.current(fromId"),
    "media bye from host elects");
  assert.ok(page.includes('data-testid="peer-presence-notice"'), "left/rejoined notice is rendered");
  assert.ok(page.includes("startRoomAlias"), "elected host takes the room address for rejoin");
  assert.ok(page.includes("aliasPeerRef"), "alias peer is torn down with the call");
});

check("translation hold is not cleared by a peer removal", () => {
  const removePeerBody = page.slice(page.indexOf("const removePeer = useCallback"), page.indexOf("const replacePeerId"));
  assert.ok(!/setTurns\(|clearTurns|setFeedTurns\(\[\]\)/.test(removePeerBody),
    "removePeer never clears the held translation feed");
});

check("duplicate bye after removal is ignored (QA C1)", () => {
  // Guest removed: roster [host, me], peers [host]. Second bye copy:
  assert.equal(M.isDuplicateDeparture({ id: "g-gone", rosterIds: ["host-1", "me"], peerIds: ["host-1"], hostId: "host-1" }), true);
  assert.equal(M.isDuplicateDeparture({ id: "host-1", rosterIds: ["me"], peerIds: [], hostId: "host-1" }), false, "current host never duplicate");
  assert.equal(M.isDuplicateDeparture({ id: "g-1", rosterIds: ["host-1", "me", "g-1"], peerIds: ["host-1", "g-1"], hostId: "host-1" }), false);
  assert.ok(page.includes("handlePeerBye"), "one bye handler for data+media");
  assert.ok(page.includes("endForAll"), "end-for-everyone rides bye metadata (QA H1)");
  assert.ok(page.includes("joinCallRef.current(codeOverride)"), "host rejoin falls back to guest join via alias (QA H2)");
});

check("stale peer record cannot inflate 1:1 into a group (QA M1)", () => {
  assert.equal(M.participantCount(2, 2), 2, "roster authoritative");
  assert.equal(M.participantCount(3, 1), 3);
  assert.equal(M.participantCount(1, 1), 2, "pre-roster fallback");
});

console.log(`multi-call-drop: ${passed} checks passed`);

check("page wiring: Leave vs End labels + explicit-leave bye", () => {
  assert.match(page, /data-action="leave"/);
  assert.match(page, />Leave</);
  assert.match(page, /End for everyone/);
  assert.match(page, /leave: opts\?\.leave === true/);
  assert.match(page, /still in the room/);
});
