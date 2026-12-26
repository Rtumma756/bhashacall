// Dec 26 person boxes: each assigned person's box holds only
// their turns; connected chrome shrinks. Static source contract
// (live behaviour is the tester screenshot + conference spec).
import assert from "node:assert";
import fs from "node:fs";
const page = fs.readFileSync(new URL("../../app/page.tsx", import.meta.url), "utf8");
const css = fs.readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");
assert.match(page, /turns: feedTurns\.filter\(\(t\) => t\.peerId === p\.id\)/, "box turns filtered by speaker id");
assert.match(page, /orphanTurns/, "left-speaker turns get own Peer box");
assert.match(page, /data-testid="person-box-body"/, "per-person rolling body");
assert.match(page, /personScrollRefs/, "per-box scroll refs");
assert.match(page, /jt-connected/, "connected chrome class");
assert.match(css, /\.jt-person-boxes\[data-count="3"\]/, "3-4 person grid");
assert.match(css, /\.jt-connected \[data-testid="invite-qr"\] \{ display: none; \}/, "invite QR hidden connected");
assert.match(css, /\.jt-connected \.ref-flow-bar/, "flow bar hidden connected");
assert.ok(!page.includes("<ConferenceStage"), "tiny tiles retired from call screen");
console.log("person-boxes: ok");
