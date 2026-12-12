/**
 * JusTalk V5 dual holograms (Dec 10, 2026) — lane mapping +
 * fallback selection unit test.
 *
 * Proves the hologram stage mirrors the right lane's latest
 * turn (Host right, Guest left; the last turn in each lane wins
 * — an open interim turn counts, so the hologram streams while
 * the peer speaks) and that the static fallback is chosen for
 * exactly the right reasons (WebGL unavailable beats a render
 * error; no fallback when 3D is fine).
 *
 * Runs in plain node (no browser): compiles lib/holo-lane.ts
 * with tsc and asserts the pure helpers. Run:
 * node tests/unit/holo-lane.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

const outDir = join(process.cwd(), ".unit-tmp", "holo-lane");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  [
    "tsc",
    "lib/holo-lane.ts",
    "--outDir",
    outDir,
    "--module",
    "nodenext",
    "--target",
    "es2022",
    "--moduleResolution",
    "nodenext",
    "--skipLibCheck",
  ],
  { cwd: process.cwd(), stdio: "pipe" },
);
const { latestTurnsByLane, holoFallbackReason } = await import(join(outDir, "holo-lane.js"));

// Turn fixtures: minimal shape — the helpers only read the lane.
const laneOf = (t) => (t.peerId === "host-peer" ? "host" : "guest");
const turn = (id, peerId) => ({ id, peerId });

// 1. Empty feed: both lanes null — the stage shows Listening…
{
  const { host, guest } = latestTurnsByLane([], laneOf);
  assert.equal(host, null);
  assert.equal(guest, null);
}

// 2. One turn per lane: each hologram gets its own lane's turn.
{
  const turns = [turn("g1", "guest-peer"), turn("h1", "host-peer")];
  const { host, guest } = latestTurnsByLane(turns, laneOf);
  assert.equal(host.id, "h1");
  assert.equal(guest.id, "g1");
}

// 3. Latest wins per lane: a newer host turn replaces the older
// one; the guest lane keeps its own latest — lanes never cross.
{
  const turns = [
    turn("h1", "host-peer"),
    turn("g1", "guest-peer"),
    turn("h2", "host-peer"),
    turn("g2", "guest-peer"),
  ];
  const { host, guest } = latestTurnsByLane(turns, laneOf);
  assert.equal(host.id, "h2");
  assert.equal(guest.id, "g2");
}

// 4. Group call: Guest 2 / Guest 3 share the left (guest) lane;
// the latest guest turn wins, whoever spoke it.
{
  const turns = [turn("g1", "guest-1"), turn("g2", "guest-2"), turn("g3", "guest-3")];
  const { host, guest } = latestTurnsByLane(turns, laneOf);
  assert.equal(host, null);
  assert.equal(guest.id, "g3");
}

// 5. A host-only feed leaves the guest lane empty (and vice
// versa) — the other hologram keeps its Listening… placeholder.
{
  const { host, guest } = latestTurnsByLane([turn("h1", "host-peer")], laneOf);
  assert.equal(host.id, "h1");
  assert.equal(guest, null);
}

// 6. Fallback: no fallback when WebGL works and nothing threw.
assert.equal(holoFallbackReason({ webglSupported: true, renderError: false }), null);

// 7. Fallback: WebGL unavailable → webgl-unavailable, even if a
// render error is also recorded (no context, nothing to render).
assert.equal(
  holoFallbackReason({ webglSupported: false, renderError: true }),
  "webgl-unavailable",
);
assert.equal(
  holoFallbackReason({ webglSupported: false, renderError: false }),
  "webgl-unavailable",
);

// 8. Fallback: WebGL fine but the canvas threw → render-error.
assert.equal(
  holoFallbackReason({ webglSupported: true, renderError: true }),
  "render-error",
);

console.log("holo-lane: 8 checks passed");
