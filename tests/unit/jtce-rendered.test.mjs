/** JTCE-R1 rendered-range evidence. Synthetic fixtures only — no live claim. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-rendered");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce/index.ts", "--outDir", outDir,
  "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node10", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" });
const J = createRequire(import.meta.url)(join(outDir, "index.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const live = readFileSync(join(ROOT, "lib/call-live.ts"), "utf8");
const groq = readFileSync(join(ROOT, "lib/call-groq.ts"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

const meta = (over = {}) => ({
  segmentId: "seg-1", revisionId: "rev-1", generation: 2,
  listenerId: "me", source: "live", totalSamples: 4800,
  sampleRate: 48000, scheduledStartFrame: 100000, tapInserted: true,
  ...over,
});
const ack = (start, end, over = {}) => ({
  segmentId: "seg-1", revisionId: "rev-1", generation: 2,
  graphStart: 100000 + start, graphEnd: 100000 + end,
  sourcePresent: true, sourceNonZeroFrames: Math.max(1, end - start),
  ...over,
});

check("full contiguous quanta => completed, graph-rendered (not acoustic/understood)", () => {
  const s = new J.RenderedSegment(meta());
  for (let i = 0; i < 4800; i += 1024) s.noteGraphQuantum(ack(i, Math.min(4800, i + 1024)));
  assert.equal(s.contiguousAckSamples, 4800);
  assert.equal(s.finish(), "completed");
  assert.equal(s.claim, "graph-rendered");
  assert.equal(s.understoodConfirmed, false);
  assert.equal(s.acousticMethod, null);
});

check("gap => partial, gaps visible, never completed", () => {
  const s = new J.RenderedSegment(meta());
  s.noteGraphQuantum(ack(0, 2000));
  s.noteGraphQuantum(ack(3000, 4800));
  assert.deepEqual(s.gaps(), [{ start: 2000, end: 3000 }]);
  assert.equal(s.contiguousAckSamples, 2000);
  assert.equal(s.finish(), "partial");
});

check("out-of-order + duplicate quanta merge to full", () => {
  const s = new J.RenderedSegment(meta());
  s.noteGraphQuantum(ack(2400, 4800));
  s.noteGraphQuantum(ack(0, 2400));
  s.noteGraphQuantum(ack(0, 2400));
  assert.equal(s.finish(), "completed");
});

check("no quanta + ended => unknown; estimate never completes", () => {
  const s = new J.RenderedSegment(meta());
  s.noteEstimate({ method: "getOutputTimestamp", contextTime: 9,
    outputTimestamp: 9000, estimatedRenderedSamples: 4800 });
  assert.equal(s.claim, "estimated");
  assert.equal(s.finish(), "unknown");
  assert.equal(s.claim, "estimated");
});

check("tap missing => acks unmapped, unknown stays unknown", () => {
  const s = new J.RenderedSegment(meta({ tapInserted: false }));
  assert.equal(s.noteGraphQuantum(ack(0, 4800)), null);
  assert.equal(s.unmappedAcks, 1);
  assert.equal(s.finish(), "unknown");
  assert.equal(s.claim, "unknown");
});

check("stale generation / wrong revision acks rejected, applied = 0", () => {
  const s = new J.RenderedSegment(meta());
  assert.equal(s.noteGraphQuantum(ack(0, 4800, { generation: 1 })), null);
  assert.equal(s.noteGraphQuantum(ack(0, 4800, { revisionId: "rev-old" })), null);
  assert.equal(s.staleGenerationAcks, 1);
  assert.equal(s.rejectedAcks, 2);
  assert.equal(s.renderedSamples, 0);
  assert.equal(s.finish(), "unknown");
});

check("cancellation freezes partial; cancel before render = cancelled/unknown claim", () => {
  const a = new J.RenderedSegment(meta());
  a.noteGraphQuantum(ack(0, 1200));
  assert.equal(a.cancel("interrupt"), "partial");
  assert.equal(a.noteGraphQuantum(ack(1200, 4800)), null); // terminal
  assert.equal(a.coverage, 0.25);
  const b = new J.RenderedSegment(meta({ segmentId: "seg-2" }));
  assert.equal(b.cancel("interrupt"), "cancelled");
  assert.equal(b.claim, "unknown");
});

check("acoustic/understood only explicit", () => {
  const s = new J.RenderedSegment(meta());
  s.noteGraphQuantum(ack(0, 4800));
  s.finish();
  assert.equal(s.claim, "graph-rendered");
  s.noteAcoustic("mic-capture-correlation");
  assert.equal(s.claim, "acoustic");
  s.noteUnderstood();
  assert.equal(s.claim, "understood");
});

check("summary: falseCompleted 0, unknownShare honest/null", () => {
  const done = new J.RenderedSegment(meta());
  done.noteGraphQuantum(ack(0, 4800)); done.finish();
  const unk = new J.RenderedSegment(meta({ segmentId: "seg-u" }));
  unk.finish();
  const open = new J.RenderedSegment(meta({ segmentId: "seg-o" }));
  const sum = J.summarizeSegments([done, unk, open]);
  assert.equal(sum.falseCompleted, 0);
  assert.equal(sum.unknownShare, 0.5);
  assert.equal(J.summarizeSegments([open]).unknownShare, null);
});

check("facade: segment lifecycle, stale-gen scheduled rejected, replay clean", () => {
  const j = new J.JtceObservable(true, { roomId: "r", generation: 2 });
  j.start("me");
  j.noteRenderedSegment({ type: "scheduled", source: "live",
    segmentId: "seg-old", revisionId: "rev-old", generation: 1,
    totalSamples: 4800, sampleRate: 48000,
    scheduledStartFrame: 0, tapInserted: true });
  j.noteRenderedSegment({ type: "scheduled", source: "live",
    segmentId: "seg-1", revisionId: "rev-1", generation: 2,
    totalSamples: 4800, sampleRate: 48000,
    scheduledStartFrame: 100000, tapInserted: true });
  j.noteRenderedSegment({ type: "quantum", ack: ack(0, 4800, { generation: 1 }) });
  j.noteRenderedSegment({ type: "quantum", ack: ack(0, 4800) });
  j.noteRenderedSegment({ type: "finished", segmentId: "seg-1",
    estimate: { method: "getOutputTimestamp", contextTime: 1,
      outputTimestamp: 2, estimatedRenderedSamples: 4800 } });
  const snap = j.snapshot();
  assert.equal(snap.renderedSegments.total, 1);
  assert.equal(snap.renderedSegments.byOutcome.completed, 1);
  assert.equal(snap.renderedSegments.falseCompleted, 0);
  assert.equal(snap.renderedSegments.staleGenerationAcks, 1);
  assert.ok(snap.staleSegmentEvents >= 2);
  assert.equal(snap.replay.accountingClean, true,
    JSON.stringify(snap.replay.violations));
  // flag-off facade: no-op
  const off = new J.JtceObservable(false, { roomId: "r", generation: 2 });
  off.noteRenderedSegment({ type: "scheduled", source: "live",
    segmentId: "x", revisionId: "y", generation: 2, totalSamples: 10,
    sampleRate: 48000, scheduledStartFrame: 0, tapInserted: true });
  assert.equal(off.snapshot(), null);
});

check("facade: tap-missing segment closes unknown in snapshot+replay", () => {
  const j = new J.JtceObservable(true, { roomId: "r", generation: 1 });
  j.start("me");
  j.noteRenderedSegment({ type: "scheduled", source: "groq-orpheus",
    segmentId: "g1", revisionId: "t1-chunk-1", generation: 1,
    totalSamples: 24000, sampleRate: 48000,
    scheduledStartFrame: 5000, tapInserted: false });
  j.noteRenderedSegment({ type: "finished", segmentId: "g1" });
  const snap = j.snapshot();
  assert.equal(snap.renderedSegments.byOutcome.unknown, 1);
  assert.equal(snap.renderedSegments.unknownShare, 1);
  assert.equal(snap.replay.accountingClean, true,
    JSON.stringify(snap.replay.violations));
});

check("worklet processor: passthrough + frame batches, no audio retained", () => {
  assert.match(J.RENDERED_TAP_WORKLET, /registerProcessor/);
  assert.match(J.RENDERED_TAP_WORKLET, /output\[ch\]\.set\(src\)/);
  assert.match(J.RENDERED_TAP_WORKLET, /graphStart/);
  assert.doesNotMatch(J.RENDERED_TAP_WORKLET, /postMessage\([^)]*input/);
});

check("wiring pins: actual playback paths, flag-gated, direct fallback", () => {
  assert.match(live, /createRenderedTap\(ctx/);
  assert.match(live, /src\.connect\(handle\.node\); handle\.node\.connect\(ctx\.destination\)/);
  assert.match(live, /else src\.connect\(ctx\.destination\)/);
  assert.match(groq, /createRenderedTap\(ctx/);
  assert.match(groq, /src\.connect\(tapHandle\.node\)/);
  assert.equal((page.match(/onRenderedSegment: readJtceFlag\(\)/g) || []).length, 2);
  assert.match(page, /Rendered segments:/);
});

check("QA B1: stopped-before-start silence quanta clamp to zero evidence", () => {
  const s = new J.RenderedSegment(meta());
  // Silence batches racing in during flush window (full window):
  s.noteGraphQuantum(ack(0, 4800));
  assert.equal(s.cancel("interrupt", 100000), "cancelled"); // stop at start frame
  assert.equal(s.renderedSamples, 0);
  assert.equal(s.claim, "unknown");
  assert.equal(s.fullyRendered, false);
});

check("QA B1: stopped mid-chunk clamps coverage to stop frame", () => {
  const s = new J.RenderedSegment(meta());
  s.noteGraphQuantum(ack(0, 4800)); // post-stop silence included
  assert.equal(s.cancel("interrupt", 100000 + 1200), "partial");
  assert.equal(s.coverage, 0.25);
  assert.equal(s.claim, "graph-rendered");
});

check("QA B1: worklet armed window gates quanta", () => {
  assert.match(J.RENDERED_TAP_WORKLET, /startFrame/);
  assert.match(J.RENDERED_TAP_WORKLET, /outside armed window/);
  assert.match(live, /endFrame: startFrame \+ totalSamples/);
  assert.match(groq, /endFrame: startFrame \+ totalSamples/);
  assert.match(live, /const stopFrame/);
  assert.match(live, /jtceSessionTag/);
  assert.match(groq, /jtceSessionTag/);
});

check("QA B1r: facade cancelled zero-render + partial replay clean, no started overclaim", () => {
  const j = new J.JtceObservable(true, { roomId: "r", generation: 1 });
  j.start("me");
  j.noteRenderedSegment({ type: "scheduled", source: "live",
    segmentId: "future", revisionId: "f1", generation: 1,
    totalSamples: 4800, sampleRate: 48000,
    scheduledStartFrame: 100000, tapInserted: true });
  j.noteRenderedSegment({ type: "cancelled", segmentId: "future",
    reason: "interrupt", stopFrame: 98800 });
  j.noteRenderedSegment({ type: "scheduled", source: "live",
    segmentId: "mid", revisionId: "m1", generation: 1,
    totalSamples: 4800, sampleRate: 48000,
    scheduledStartFrame: 100000, tapInserted: true });
  j.noteRenderedSegment({ type: "quantum", ack: {
    segmentId: "mid", revisionId: "m1", generation: 1,
    graphStart: 100000, graphEnd: 104800,
    sourcePresent: true, sourceNonZeroFrames: 4800 } });
  j.noteRenderedSegment({ type: "cancelled", segmentId: "mid",
    reason: "interrupt", stopFrame: 101200 });
  const snap = j.snapshot();
  const byId = Object.fromEntries(snap.renderedSegmentList.map((x) => [x.segmentId, x]));
  assert.equal(byId.future.outcome, "cancelled");
  assert.equal(byId.future.renderedSamples, 0);
  assert.equal(byId.mid.outcome, "partial");
  assert.equal(byId.mid.coverage, 0.25);
  assert.equal(snap.replay.accountingClean, true,
    JSON.stringify(snap.replay.violations));
  const started = snap.events.filter((e) => e.kind === "playback.started")
    .map((e) => e.deliveryId);
  assert.deepEqual(started, ["mid"]);
});

check("QA B1r: flush disarms; stopFrame captured synchronously (pins)", () => {
  assert.match(J.RENDERED_TAP_WORKLET, /Disarm FIRST/);
  const stop = live.slice(live.indexOf("private stopPlayback"));
  assert.ok(stop.indexOf("const stopFrame") < stop.indexOf("setTimeout"),
    "stopFrame must be captured before the timeout");
  assert.match(groq, /const stopFrame = Math\.round\(ctx\.currentTime/);
});

check("R5.5 facade playback attempts: canonical trace id, replay clean x2 attempts", () => {
  const j = new J.JtceObservable(true, { roomId: "r", generation: 1 });
  j.start("me");
  for (const attempt of ["attempt-1", "attempt-2"]) {
    j.noteRenderedSegment({ type: "scheduled", source: "live",
      segmentId: "seg-1", logicalSegmentId: "seg-1",
      playbackAttemptId: attempt,
      attemptSampleRange: { start: 0, end: 4800 },
      attemptReason: attempt === "attempt-1" ? "initial" : "recovery-replay",
      revisionId: "r1", generation: 1, totalSamples: 4800,
      sampleRate: 48000, scheduledStartFrame: 100000, tapInserted: true });
    j.noteRenderedSegment({ type: "quantum", ack: {
      segmentId: "seg-1", revisionId: "r1", generation: 1,
      graphStart: 100000, graphEnd: 104800,
      sourcePresent: true, sourceNonZeroFrames: 4800 } });
    j.noteRenderedSegment({ type: "finished", segmentId: "seg-1" });
  }
  const snap = j.snapshot();
  assert.equal(snap.replay.accountingClean, true,
    JSON.stringify(snap.replay.violations));
  assert.equal(snap.renderedSegmentList.length, 2);
  assert.ok(snap.renderedSegmentList.every(
    (x) => x.outcome === "completed" && x.playbackAttemptId));
});

console.log(`jtce-rendered: ${passed}/${passed} passed`);
// QA B1 fixtures appended checks run via summary below
