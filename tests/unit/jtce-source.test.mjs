/** JTCE-R2 source-anchor / audio evidence ledger.
 * Synthetic fixtures only — no live claim, no audio retained.
 * Captured-source evidence is NOT semantic ground truth. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-source");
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

const RATE = 16000, Q = 256; // 16 ms quanta
function ledger(opts) { return new J.SourceLedger(opts); }
function begin(L, id = "s1", over = {}) {
  assert.equal(L.beginSession({
    sessionId: id, roomId: "room1", participantId: "other", generation: 1,
    kind: "engine-input", provider: "gemini4-live", sampleRate: RATE,
    monoMs: 0, tapInserted: true, ...over,
  }), true);
  return { id, frame: 0, mono: 0 };
}
/** Feed ms of audio at rms; returns updated cursor. */
function feed(L, cur, ms, rms, peak = rms * 2, allowReject = false) {
  const samples = Math.round((ms / 1000) * RATE);
  let left = samples;
  while (left > 0) {
    const n = Math.min(Q, left);
    cur.mono += (n / RATE) * 1000;
    const ok = L.noteQuantum(cur.id, {
      graphStart: cur.frame, graphEnd: cur.frame + n,
      rms, peak, monoMs: cur.mono,
    });
    if (!allowReject) assert.equal(ok, true);
    cur.frame += n; left -= n;
  }
  return cur;
}
const spans = (L) => L.allSpans();
const sub = (L, sp) => L.submissionFor(sp);

// --- core capture / spans -------------------------------------
check("continuous speech: one contiguous speech span, exact range", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0.05);
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  assert.equal(spans(L).length, 1);
  assert.deepEqual(spans(L)[0].range, { start: 0, end: 16000 });
  assert.equal(spans(L)[0].spanClass, "speech");
  assert.equal(spans(L)[0].audioRetained, false);
});
check("pure silence: silence span, no invented speech", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 2000, 0);
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  assert.equal(spans(L).filter((s) => s.spanClass === "speech").length, 0);
  assert.equal(L.summary().byClass.silence, 1);
  assert.equal(L.summary().speechSamples, 0);
});
check("quiet VAD-rejected speech preserved as quiet span + suppression recorded", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.001); // below app VAD 0.004, above quiet floor
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "suppressed",
    reason: "silence-window-roll-vad", monoMs: c.mono });
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  const sp = spans(L)[0];
  assert.equal(sp.spanClass, "quiet");
  assert.equal(sub(L, sp).disposition, "intentional-suppression");
  assert.equal(sub(L, sp).reason, "silence-window-roll-vad");
  assert.equal(sub(L, sp).state, "captured"); // never submitted
});
check("150ms interruption traceable between speech spans", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0.05); feed(L, c, 150, 0.09); feed(L, c, 1000, 0.0);
  // interruption = loud burst is same class; use quiet gap variant:
  const L2 = ledger(); const c2 = begin(L2);
  feed(L2, c2, 1000, 0.05); feed(L2, c2, 150, 0.0); feed(L2, c2, 1000, 0.05);
  L2.noteLifecycle("s1", "end", { monoMs: c2.mono });
  const ss = spans(L2);
  assert.equal(ss.length, 3);
  assert.equal(ss[1].spanClass, "silence");
  assert.equal(ss[1].range.end - ss[1].range.start, 2400); // 150ms @16k
  assert.equal(ss[0].range.end, ss[1].range.start);
  assert.equal(ss[1].range.end, ss[2].range.start);
});
check("simultaneous speakers: independent sessions/spans", () => {
  const L = ledger();
  const a = begin(L, "a", { participantId: "other" });
  const b = begin(L, "b", { participantId: "me", kind: "local-mic", provider: null });
  feed(L, a, 800, 0.05); feed(L, b, 800, 0.04);
  feed(L, a, 200, 0); feed(L, b, 200, 0.04);
  L.endAll(1000, "end");
  const sa = spans(L).filter((s) => s.sessionId === "a");
  const sb = spans(L).filter((s) => s.sessionId === "b");
  assert.equal(sa.length, 2); assert.equal(sb.length, 1);
  assert.equal(sb[0].range.end, 16000);
  assert.equal(sub(L, sb[0]).state, "unknown"); // local-mic submission elsewhere
  assert.equal(sub(L, sb[0]).disposition, "unavailable");
});
check("provider omits sentence: submitted range observable, unanswered", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0.05);
  L.markRange("s1", { range: { start: 0, end: 16000 }, outcome: "selected", reason: "gate-open", monoMs: 1000 });
  L.markRange("s1", { range: { start: 0, end: 16000 }, outcome: "submitted", reason: "send-realtime-input", monoMs: 1000 });
  L.noteLifecycle("s1", "end", { monoMs: 1000 });
  const sp = spans(L)[0];
  assert.equal(sub(L, sp).state, "submitted");
  assert.equal(L.summary().submittedUnansweredSpeechSpans, 1);
});
check("provider invents: unsupported output identifiable in annotated fixture", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0); // silence only
  L.noteResponse({ responseId: "r1", provider: "gemini4-live", monoMs: 900,
    kind: "heard", textLength: 42, annotation: "unsupported-output" });
  L.noteLifecycle("s1", "end", { monoMs: 1000 });
  assert.equal(L.summary().unsupportedResponses, 1);
  assert.equal(L.summary().unlinkedResponses, 1);
  const tracks = L.fourTracks([]);
  assert.deepEqual(tracks.unlinked.responses, ["r1"]);
  assert.equal(tracks.response[0].association, "unlinked");
});
check("recognized only via explicit link; proximity never links", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0.05);
  L.markRange("s1", { range: { start: 0, end: 16000 }, outcome: "submitted", reason: "x", monoMs: 1000 });
  L.noteResponse({ responseId: "r1", provider: "p", monoMs: 1001, kind: "heard", textLength: 5, sessionId: "s1" });
  assert.equal(sub(L, spans(L)[0]).state, "submitted"); // not recognized
  L.annotateResponse("r1", { linkedSpanIds: [spans(L)[0].spanId] });
  assert.equal(sub(L, spans(L)[0]).state, "recognized");
});
check("unrecognized: explicit empty response linked to submitted span", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 600, 0.05);
  L.markRange("s1", { range: { start: 0, end: 9600 }, outcome: "submitted", reason: "transcribe-post", provider: "groq-whisper", monoMs: 600 });
  L.noteResponse({ responseId: "groq-t1-heard", provider: "groq-transcribe",
    monoMs: 900, kind: "empty", textLength: 0, sessionId: "s1", linkedSpanIds: [spans(L)[0].spanId] });
  assert.equal(sub(L, spans(L)[0]).state, "unrecognized");
});
check("mute interval: muted spans distinct from silence", () => {
  const L = ledger(); const c = begin(L, "mic", { participantId: "me", kind: "local-mic", provider: null });
  feed(L, c, 500, 0.05);
  L.noteLifecycle("mic", "mute", { monoMs: c.mono, detail: "user-muted" });
  feed(L, c, 500, 0);
  L.noteLifecycle("mic", "unmute", { monoMs: c.mono });
  feed(L, c, 500, 0.05);
  L.noteLifecycle("mic", "end", { monoMs: c.mono });
  assert.deepEqual(spans(L).map((s) => s.spanClass), ["speech", "muted", "speech"]);
});
check("AudioContext suspend: discontinuity, suspended quanta rejected", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  L.noteLifecycle("s1", "suspend", { monoMs: c.mono });
  assert.equal(L.noteQuantum("s1", { graphStart: c.frame, graphEnd: c.frame + Q, rms: 0.05, peak: 0.1, monoMs: c.mono + 16 }), false);
  L.noteLifecycle("s1", "resume", { monoMs: c.mono + 5000 });
  c.frame += RATE * 5; c.mono += 5000; // graph clock jumped
  feed(L, c, 500, 0.05);
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  assert.equal(spans(L).length, 2);
  assert.ok(L.snapshot().markers.some((m) => m.kind === "discontinuity"));
  assert.equal(L.summary().gaps, 0); // no fabricated gap size
});
check("sample-rate change: new epoch, ranges never mixed", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  L.noteLifecycle("s1", "rate-change", { monoMs: c.mono, sampleRate: 48000 });
  // new epoch frames restart at 0 in the new rate domain
  assert.equal(L.noteQuantum("s1", { graphStart: 0, graphEnd: 4800, rms: 0.05, peak: 0.1, monoMs: c.mono + 100 }), true);
  L.noteLifecycle("s1", "end", { monoMs: c.mono + 100 });
  const ss = spans(L);
  assert.equal(ss[0].epoch, 1); assert.equal(ss[1].epoch, 2);
  assert.equal(ss[1].sampleRate, 48000);
  assert.deepEqual(ss[1].range, { start: 0, end: 4800 });
});
check("drop/rejoin: separate sessions and generations", () => {
  const L = ledger();
  const a = begin(L, "s-g1", { generation: 1 });
  feed(L, a, 500, 0.05);
  const b = begin(L, "s-g2", { generation: 2 }); // supersedes open g1
  feed(L, b, 500, 0.05);
  L.endAll(2000, "end");
  const gens = new Set(spans(L).map((s) => s.generation));
  assert.deepEqual([...gens].sort(), [1, 2]);
  assert.ok(L.snapshot().markers.some((m) => m.kind === "session-superseded"));
});
check("End during capture: no later events appended, rejected counted", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  const before = spans(L).length;
  assert.equal(L.noteQuantum("s1", { graphStart: c.frame, graphEnd: c.frame + Q, rms: 0.05, peak: 0.1, monoMs: c.mono + 16 }), false);
  assert.equal(L.noteLifecycle("s1", "mute", { monoMs: c.mono + 20 }), false);
  assert.equal(spans(L).length, before);
  assert.equal(L.rejectedAfterEnd, 2);
});
check("telemetry loss: explicit gap marker with missing range", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  c.frame += 4800; // 300ms never arrived
  feed(L, c, 500, 0.05);
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  assert.equal(L.summary().gaps, 1);
  assert.equal(L.summary().gapSamples, 4800);
  const gap = L.snapshot().markers.find((m) => m.kind === "gap");
  assert.deepEqual(gap.range, { start: 8000, end: 12800 });
  assert.equal(spans(L).length, 2);
});
check("explicit telemetry-gap lifecycle closes span + marker", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 400, 0.05);
  L.noteLifecycle("s1", "telemetry-gap", { monoMs: c.mono, detail: "worklet-port-closed" });
  c.frame += 1600; feed(L, c, 400, 0.05);
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  assert.equal(spans(L).length, 2);
  assert.ok(L.snapshot().markers.some((m) => m.kind === "lifecycle-telemetry-gap"));
});
check("flag-off unchanged: facade no-op, snapshot null", () => {
  const off = new J.JtceObservable(false, { roomId: "r", generation: 1 });
  off.noteSourceEvent({ type: "session-started", meta: {
    sessionId: "x", roomId: "r", participantId: "me", generation: 1,
    kind: "local-mic", provider: null, sampleRate: 48000, monoMs: 0, tapInserted: true } });
  assert.equal(off.snapshot(), null);
  assert.deepEqual(off.sourceSpanIdsInWindow("x", 0, 1), []);
});
check("facade flag-on: generation-checked, stale rejected+counted", () => {
  const on = new J.JtceObservable(true, { roomId: "r", generation: 3 });
  on.start("me");
  on.noteSourceEvent({ type: "session-started", meta: {
    sessionId: "stale", roomId: "r", participantId: "other", generation: 2,
    kind: "engine-input", provider: "gemini4-live", sampleRate: RATE, monoMs: 0, tapInserted: true } });
  assert.equal(on.staleSourceEvents, 1);
  on.noteSourceEvent({ type: "session-started", meta: {
    sessionId: "ok", roomId: "r", participantId: "other", generation: 3,
    kind: "engine-input", provider: "gemini4-live", sampleRate: RATE, monoMs: 0, tapInserted: true } });
  on.noteSourceEvent({ type: "quantum", sessionId: "ok",
    quantum: { graphStart: 0, graphEnd: 16000, rms: 0.05, peak: 0.1, monoMs: 1000 } });
  const snap = on.snapshot();
  assert.equal(snap.sourceLedger.summary.spans, 1);
  assert.equal(snap.fourTracks.capture.length, 1);
  assert.equal(snap.fourTracks.response.length, 0);
});
check("tap not inserted: evidence unknown, never upgraded", () => {
  const L = ledger(); const c = begin(L, "s1", { tapInserted: false });
  feed(L, c, 500, 0.05); // even if quanta somehow arrive
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  assert.equal(sub(L, spans(L)[0]).state, "unknown");
  assert.equal(sub(L, spans(L)[0]).reason, "tap-not-inserted");
});
check("selected then buffered: selected state, not submitted", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "selected", reason: "buffered-gate-closed", monoMs: 500 });
  assert.equal(sub(L, spans(L)[0]).state, "selected");
});
check("technical loss distinct from suppression", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "lost", reason: "input-buffer-overflow", monoMs: 500 });
  assert.equal(sub(L, spans(L)[0]).disposition, "technical-loss");
});
check("partial submission: submitted + partial flag + exact samples", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0.05);
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "submitted", reason: "x", monoMs: 1000 });
  const s = sub(L, spans(L)[0]);
  assert.equal(s.state, "submitted"); assert.equal(s.partial, true);
  assert.equal(s.submittedSamples, 8000);
});
check("unresolved mark: counted, paints nothing", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  const m = L.markRange("s1", { outcome: "submitted", reason: "buffered-flush-send", monoMs: 900 });
  assert.equal(m.association, "unresolved");
  assert.equal(L.unresolvedMarks, 1);
  assert.notEqual(sub(L, spans(L)[0]).state, "submitted");
});
check("mono-window mark: time-window-estimated association labelled", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0.05);
  const m = L.markRange("s1", { monoStartMs: 0, monoEndMs: 1000,
    outcome: "submitted", reason: "send-realtime-input", monoMs: 1000 });
  assert.equal(m.association, "time-window-estimated");
  assert.equal(sub(L, spans(L)[0]).state, "submitted");
});
check("overflow: span cap evicts oldest with explicit marker + counter", () => {
  const L = ledger({ maxSpans: 5 }); const c = begin(L);
  for (let i = 0; i < 10; i++) feed(L, c, 100, i % 2 ? 0.05 : 0);
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  assert.ok(L.overflowSpans > 0);
  assert.ok(spans(L).length <= 5);
  assert.ok(L.snapshot().markers.some((m) => m.kind === "overflow"));
});
check("overflow: mark/response caps counted", () => {
  const L = ledger({ maxMarks: 3, maxResponses: 2 }); const c = begin(L);
  feed(L, c, 100, 0.05);
  for (let i = 0; i < 6; i++)
    L.markRange("s1", { range: { start: i * 10000, end: i * 10000 + 100 },
      outcome: "lost", reason: `r${i}`, monoMs: i });
  for (let i = 0; i < 4; i++)
    L.noteResponse({ responseId: `r${i}`, provider: "p", monoMs: i, kind: "heard", textLength: 1 });
  assert.ok(L.overflowMarks > 0); assert.ok(L.overflowResponses > 0);
});
check("adjacent identical marks coalesce (streaming backpressure)", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0.05);
  for (let i = 0; i < 50; i++)
    L.markRange("s1", { range: { start: i * 320, end: i * 320 + 320 },
      outcome: "submitted", reason: "send-realtime-input", monoMs: i * 20 });
  assert.equal(L.snapshot().marks.length, 1);
  assert.deepEqual(L.snapshot().marks[0].range, { start: 0, end: 16000 });
});
check("overlap quantum clamped, never double-counted", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  assert.equal(L.noteQuantum("s1", { graphStart: 4000, graphEnd: 4000 + Q, rms: 0.05, peak: 0.1, monoMs: c.mono }), false);
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  assert.equal(spans(L)[0].range.end, 8000);
});
check("invalid quanta/sessions rejected+counted", () => {
  const L = ledger(); begin(L);
  assert.equal(L.noteQuantum("s1", { graphStart: 10, graphEnd: 10, rms: 0, peak: 0, monoMs: 0 }), false);
  assert.equal(L.noteQuantum("nope", { graphStart: 0, graphEnd: 10, rms: 0, peak: 0, monoMs: 0 }), false);
  assert.equal(L.beginSession({ sessionId: "s1", roomId: null, participantId: "x",
    generation: 1, kind: "engine-input", provider: null, sampleRate: RATE, monoMs: 0, tapInserted: true }), false);
  assert.ok(L.rejectedInvalid >= 3);
});
check("four tracks: capture/submission/response/rendered + unlinked explicit", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "submitted", reason: "x", monoMs: 500 });
  L.noteResponse({ responseId: "r1", provider: "p", monoMs: 600, kind: "heard", textLength: 3 });
  const t = L.fourTracks([{ segmentId: "seg-1", outcome: "completed" }]);
  assert.equal(t.capture.length, 1);
  assert.equal(t.submission.length, 1);
  assert.equal(t.response.length, 1);
  assert.equal(t.rendered.length, 1);
  assert.deepEqual(t.unlinked.responses, ["r1"]);
  assert.match(t.unlinked.note, /R3/);
});
check("no raw audio / no response text anywhere in snapshot", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  L.noteResponse({ responseId: "r1", provider: "p", monoMs: 1, kind: "heard", textLength: 11 });
  const json = JSON.stringify(L.snapshot());
  assert.ok(!json.includes("Float32Array"));
  assert.equal(L.summary().audioRetained, false);
  assert.equal(L.summary().claim, "captured-source-evidence-not-semantic-ground-truth");
});
check("worklet source: energy only, flush disarms, passthrough", () => {
  assert.match(J.SOURCE_TAP_WORKLET, /registerProcessor\("jtce-source-tap"/);
  assert.match(J.SOURCE_TAP_WORKLET, /rms: Math\.sqrt/);
  assert.match(J.SOURCE_TAP_WORKLET, /this\.armed = false/);
  assert.ok(!J.SOURCE_TAP_WORKLET.includes("postMessage({ type: \"audio\""));
});
check("wiring pins: flag-gated callbacks, submitted only at hand-off", () => {
  assert.match(page, /onSourceLedger: readJtceFlag\(\)/);
  assert.match(live, /submitted ONLY here, at the actual hand-off/);
  assert.match(groq, /submitted at the actual provider hand-off \(POST\)/);
  assert.match(page, /Source ledger \(R2\)/);
  assert.match(page, /Four tracks:/);
});

// --- fix round 1 regression fixtures (QA NO SHIP) -------------
check("HIGH1 perf: 5min Live-rate alternating selected/submitted coalesces, bounded marks", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 300000, 0.05); // 5 min continuous speech
  const frameSamples = 320; // 20ms @16k, Live frame rate
  for (let f = 0; f < 15000; f++) {
    const range = { start: f * frameSamples, end: (f + 1) * frameSamples };
    L.markRange("s1", { range, outcome: "selected", reason: "gate-open", monoMs: f * 20 });
    L.markRange("s1", { range, outcome: "submitted", reason: "send-realtime-input", monoMs: f * 20 });
  }
  const snap = L.snapshot();
  assert.ok(snap.summary.marks <= 4, `marks ${snap.summary.marks} not bounded`);
  assert.equal(snap.summary.overflow.marks, 0);
  assert.equal(snap.marks.find((m) => m.outcome === "submitted").count, 15000);
  assert.deepEqual(snap.marks.find((m) => m.outcome === "submitted").range,
    { start: 0, end: 4800000 });
  const sub0 = sub(L, spans(L)[0]);
  assert.equal(sub0.submittedSamples, spans(L)[0].range.end - spans(L)[0].range.start);
  assert.equal(sub0.partial, false);
});
check("HIGH1 perf: mono-window Live marks interleaved with quanta also coalesce", () => {
  const L = ledger(); const c = begin(L);
  for (let f = 0; f < 3000; f++) { // 60 s at 20ms frames
    feed(L, c, 20, 0.05);
    L.markRange("s1", { monoStartMs: c.mono - 20, monoEndMs: c.mono,
      outcome: "selected", reason: "gate-open", monoMs: c.mono });
    L.markRange("s1", { monoStartMs: c.mono - 20, monoEndMs: c.mono,
      outcome: "submitted", reason: "send-realtime-input", monoMs: c.mono });
  }
  assert.ok(L.snapshot().summary.marks <= 4,
    `marks ${L.snapshot().summary.marks} not bounded`);
  assert.equal(L.overflowMarks, 0);
});
check("HIGH1: unresolved buffered-flush marks coalesce by key with count", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  for (let i = 0; i < 100; i++)
    L.markRange("s1", { outcome: "submitted", reason: "buffered-flush-send", monoMs: i });
  assert.equal(L.snapshot().marks.length, 1);
  assert.equal(L.snapshot().marks[0].count, 100);
  assert.equal(L.unresolvedMarks, 100);
});
check("HIGH2 union: duplicate submitted marks never double-count (QA probe)", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0.05); // span 0-16000
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "submitted", reason: "a", monoMs: 1 });
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "submitted", reason: "b", monoMs: 2 });
  const s = sub(L, spans(L)[0]);
  assert.equal(s.submittedSamples, 8000);
  assert.equal(s.partial, true);
});
check("HIGH2 union: overlapping selected/suppressed/lost/unavailable unions", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0.05);
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "selected", reason: "a", monoMs: 1 });
  L.markRange("s1", { range: { start: 4000, end: 12000 }, outcome: "selected", reason: "b", monoMs: 2 });
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "suppressed", reason: "a", monoMs: 3 });
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "suppressed", reason: "b", monoMs: 4 });
  L.markRange("s1", { range: { start: 8000, end: 16000 }, outcome: "lost", reason: "a", monoMs: 5 });
  L.markRange("s1", { range: { start: 12000, end: 16000 }, outcome: "lost", reason: "b", monoMs: 6 });
  L.markRange("s1", { range: { start: 0, end: 16000 }, outcome: "unavailable", reason: "a", monoMs: 7 });
  L.markRange("s1", { range: { start: 0, end: 16000 }, outcome: "unavailable", reason: "b", monoMs: 8 });
  const s = sub(L, spans(L)[0]);
  assert.equal(s.selectedSamples, 12000);
  assert.equal(s.suppressedSamples, 8000);
  assert.equal(s.lostSamples, 8000);
  assert.equal(s.unavailableSamples, 16000);
});
check("HIGH3 multi-peer: two peers same provider simultaneous, neither superseded", () => {
  const L = ledger();
  const a = begin(L, "live-a", { participantId: "peer-A" });
  const b = begin(L, "live-b", { participantId: "peer-B" }); // same kind+provider
  feed(L, a, 800, 0.05); feed(L, b, 800, 0.04);
  feed(L, a, 200, 0.05); feed(L, b, 200, 0.04); // quanta still accepted for both
  const sessions = L.snapshot().sessions;
  assert.deepEqual(sessions.map((s) => s.state), ["capturing", "capturing"]);
  assert.equal(spans(L).filter((s) => s.sessionId === "live-a")[0].range.end, 16000);
  assert.equal(spans(L).filter((s) => s.sessionId === "live-b")[0].range.end, 16000);
  assert.ok(!L.snapshot().markers.some((m) => m.kind === "session-superseded"));
});
check("HIGH3 wiring: engines never hardcode shared participant, page passes peerId", () => {
  assert.ok(!live.includes('participantId: "other"'));
  assert.ok(!groq.includes('participantId: "other"'));
  assert.match(live, /jtceParticipantId \|\| `peer-\$\{this\.jtceSessionTag\}`/);
  assert.match(groq, /jtceParticipantId \|\| `peer-\$\{this\.jtceSessionTag\}`/);
  assert.equal((page.match(/jtceParticipantId: peerId/g) || []).length, 2);
});
check("MEDIUM4 flush-at-end: epoch-tagged final quantum accounted, not rejected", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05); // 0-8000
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  // Tap flush (~21ms) delivered async after End, epoch-tagged.
  assert.equal(L.noteQuantum("s1", { graphStart: 8000, graphEnd: 8336,
    rms: 0.05, peak: 0.1, monoMs: c.mono + 21, epoch: 1 }), true);
  assert.equal(spans(L)[0].range.end, 8336);
  assert.equal(L.rejectedAfterEnd, 0);
  assert.equal(L.lateFlushQuanta, 1);
  // Untagged quantum after End still rejected + counted.
  assert.equal(L.noteQuantum("s1", { graphStart: 8336, graphEnd: 8592,
    rms: 0.05, peak: 0.1, monoMs: c.mono + 37 }), false);
  assert.equal(L.rejectedAfterEnd, 1);
});
check("MEDIUM4 retarget flush: old-epoch flush attributed to old epoch", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05); // epoch 1: 0-8000
  L.noteLifecycle("s1", "reconnect", { monoMs: c.mono });
  feed(L, c, 500, 0.05); // epoch 2 quanta (graph clock continues)
  // Old tap's flush arrives late, tagged epoch 1.
  assert.equal(L.noteQuantum("s1", { graphStart: 8000, graphEnd: 8336,
    rms: 0.05, peak: 0.1, monoMs: c.mono + 21, epoch: 1 }), true);
  const e1 = spans(L).find((s) => s.epoch === 1);
  const e2 = spans(L).find((s) => s.epoch === 2);
  assert.equal(e1.range.end, 8336);
  assert.equal(e2.range.start, 8000);
  assert.equal(L.rejectedAfterEnd, 0);
  assert.equal(L.lateFlushQuanta, 1);
});
check("MEDIUM4 wiring: flush-before-end ordering + epoch-tagged taps", () => {
  assert.match(live, /Flush BEFORE lifecycle End/);
  assert.match(groq, /Flush BEFORE lifecycle End/);
  assert.match(live, /quantum: \{ \.\.\.q, epoch \}/);
  assert.match(groq, /quantum: \{ \.\.\.q, epoch \}/);
  assert.match(page, /quantum: \{ \.\.\.q, epoch: 1 \}/);
});
check("LOW5 link validation: other-session/nonexistent links stripped, never paint", () => {
  const L = ledger();
  const a = begin(L, "sa", { participantId: "peer-A" });
  const b = begin(L, "sb", { participantId: "peer-B" });
  feed(L, a, 500, 0.05); feed(L, b, 500, 0.05);
  const spanA = spans(L).find((s) => s.sessionId === "sa");
  const spanB = spans(L).find((s) => s.sessionId === "sb");
  const r = L.noteResponse({ responseId: "r1", provider: "p", monoMs: 600,
    kind: "heard", textLength: 5, sessionId: "sa",
    linkedSpanIds: [spanB.spanId, "nope-span", spanA.spanId] });
  assert.deepEqual(r.linkedSpanIds, [spanA.spanId]);
  assert.equal(L.invalidResponseLinks, 2);
  assert.equal(sub(L, spanA).state, "recognized");
  assert.notEqual(sub(L, spanB).state, "recognized");
  const r2 = L.noteResponse({ responseId: "r2", provider: "p", monoMs: 700,
    kind: "heard", textLength: 5, sessionId: "sa",
    linkedSpanIds: [spanB.spanId] });
  assert.deepEqual(r2.linkedSpanIds, []);
  assert.equal(r2.association, "unlinked");
  assert.equal(L.invalidResponseLinks, 3);
  // annotateResponse validates the same way.
  L.annotateResponse("r2", { linkedSpanIds: ["ghost", spanB.spanId] });
  assert.equal(L.invalidResponseLinks, 5);
  assert.notEqual(sub(L, spanB).state, "recognized");
  assert.ok(L.snapshot().markers.some((m) => m.kind === "invalid-response-link"));
});
check("LOW6 by design: marks/responses after End accepted, quanta rejected", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  const m = L.markRange("s1", { range: { start: 0, end: 8000 },
    outcome: "submitted", reason: "in-flight-turn", monoMs: c.mono + 100 });
  assert.ok(m);
  assert.ok(L.snapshot().markers.some((x) => x.kind === "mark-after-session-end"));
  const r = L.noteResponse({ responseId: "r1", provider: "p",
    monoMs: c.mono + 200, kind: "heard", textLength: 4,
    sessionId: "s1", linkedSpanIds: [spans(L)[0].spanId] });
  assert.equal(r.association, "explicit");
  assert.equal(sub(L, spans(L)[0]).state, "recognized");
  assert.equal(L.noteQuantum("s1", { graphStart: 8000, graphEnd: 8256,
    rms: 0.05, peak: 0.1, monoMs: c.mono + 216 }), false);
  assert.equal(L.rejectedAfterEnd, 1);
});

// --- fix round 2 fixtures (QA re-check: HIGH1 jitter) --------
// Mono-window Live path under bounded iid tap-receipt delay:
// quanta 1024f@48k, receipt mono = true end + U[0,delayMs)
// (seeded), frames 20 ms marked [now-20, now]. The anchor
// jitter shifts each converted range, so consecutive ranges
// gap on ~half the frames. Oracle ranges are recomputed from
// the fixture's own delivery schedule (the mono->graph formula
// is the spec), independently of ledger internals.
function jitterStream({ minutes, delayMs, outcomes, seed }) {
  const L = ledger();
  begin(L, "s1", { sampleRate: 48000 });
  let state = seed >>> 0;
  const rnd = () => { // mulberry32, local copy (seeded)
    state |= 0; state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const frames = minutes * 60 * 50; // 20 ms frames
  const quanta = Math.ceil((frames * 960) / 1024);
  const receipts = [];
  for (let k = 0; k < quanta; k++)
    receipts.push(((k + 1) * 1024) / 48 + rnd() * delayMs);
  let q = 0, anchor = null;
  const expected = []; // exact ranges the ledger should receive
  const deliver = (uptoMs) => {
    while (q < quanta && receipts[q] <= uptoMs) {
      L.noteQuantum("s1", { graphStart: q * 1024, graphEnd: (q + 1) * 1024,
        rms: 0.05, peak: 0.1, monoMs: receipts[q] });
      anchor = { graphEnd: (q + 1) * 1024, monoMs: receipts[q] };
      q++;
    }
  };
  for (let f = 0; f < frames; f++) {
    const now = (f + 1) * 20;
    deliver(now);
    if (anchor) {
      const toGraph = (mono) => Math.round(
        anchor.graphEnd + ((mono - anchor.monoMs) / 1000) * 48000);
      const start = toGraph(now - 20);
      expected.push({ start, end: Math.max(start, toGraph(now)) });
    }
    for (const [outcome, reason] of outcomes)
      L.markRange("s1", { monoStartMs: now - 20, monoEndMs: now,
        outcome, reason, monoMs: now });
  }
  deliver(Infinity);
  L.noteLifecycle("s1", "end", { monoMs: frames * 20 });
  const totalSamples = quanta * 1024;
  // Oracle union, clipped to span coverage [0, totalSamples].
  const clipped = expected
    .map((r) => ({ start: Math.max(0, r.start), end: Math.min(totalSamples, r.end) }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  let union = 0, cs = null, ce = null;
  for (const r of clipped) {
    if (cs === null || r.start > ce) {
      if (cs !== null) union += ce - cs;
      cs = r.start; ce = r.end;
    } else if (r.end > ce) ce = r.end;
  }
  if (cs !== null) union += ce - cs;
  return { L, frames, expectedUnion: union };
}
check("HIGH1 jitter: 10min alternating selected/submitted, iid receipt delay, bounded marks + exact union", () => {
  const { L, frames, expectedUnion } = jitterStream({
    minutes: 10, delayMs: 2, seed: 0x51AB,
    outcomes: [["selected", "gate-open"], ["submitted", "send-realtime-input"]],
  });
  const snap = L.snapshot();
  assert.ok(snap.summary.marks <= 200,
    `marks ${snap.summary.marks} not bounded (cap 8000)`);
  assert.equal(snap.summary.overflow.marks, 0);
  // Exactness: per-span submitted/selected unions sum to the
  // oracle union of the ranges actually marked — bridged
  // receipt-jitter gaps are NOT counted as submitted.
  let submitted = 0, selected = 0;
  for (const sp of spans(L)) {
    const s = sub(L, sp);
    submitted += s.submittedSamples;
    selected += s.selectedSamples;
  }
  assert.equal(submitted, expectedUnion);
  assert.equal(selected, expectedUnion);
  assert.ok(submitted < frames * 960, "jitter gaps must not be overclaimed");
  const subMarks = snap.marks.filter((m) => m.outcome === "submitted" && m.range);
  assert.ok(subMarks.length >= 1);
  assert.equal(subMarks.reduce((a, m) => a + m.count, 0) +
    snap.marks.filter((m) => m.outcome === "submitted" && !m.range)
      .reduce((a, m) => a + m.count, 0), frames);
  // Envelope honesty: union + bridged gaps == envelope, per mark.
  let bridged = 0;
  for (const m of subMarks) {
    assert.equal(m.unionSamples + m.bridgedGapSamples,
      m.range.end - m.range.start);
    assert.ok(m.intervalCount >= 1);
    bridged += m.bridgedGapSamples;
  }
  assert.ok(bridged > 0, "fixture must actually bridge jitter gaps");
  assert.equal(subMarks.reduce((a, m) => a + m.unionSamples, 0), expectedUnion);
});
check("HIGH1 jitter: suppressed-only stream, stronger delay, bounded + exact", () => {
  const { L, expectedUnion } = jitterStream({
    minutes: 5, delayMs: 10, seed: 0xBEEF,
    outcomes: [["suppressed", "gate-closed"]],
  });
  const snap = L.snapshot();
  assert.ok(snap.summary.marks <= 200,
    `marks ${snap.summary.marks} not bounded (cap 8000)`);
  assert.equal(snap.summary.overflow.marks, 0);
  let suppressed = 0, submitted = 0;
  for (const sp of spans(L)) {
    const s = sub(L, sp);
    suppressed += s.suppressedSamples;
    submitted += s.submittedSamples;
  }
  assert.equal(suppressed, expectedUnion);
  assert.equal(submitted, 0);
});
check("HIGH1 gap-bridge exact: small gap merges, gap samples excluded from union", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0.05); // span 0-16000 @16k, tolerance 800
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "submitted", reason: "x", monoMs: 1 });
  L.markRange("s1", { range: { start: 8100, end: 16000 }, outcome: "submitted", reason: "x", monoMs: 2 });
  const marks = L.snapshot().marks;
  assert.equal(marks.length, 1);
  assert.deepEqual(marks[0].range, { start: 0, end: 16000 }); // envelope
  assert.equal(marks[0].bridgedGapCount, 1);
  assert.equal(marks[0].bridgedGapSamples, 100);
  assert.equal(marks[0].unionSamples, 15900);
  const s = sub(L, spans(L)[0]);
  assert.equal(s.submittedSamples, 15900); // never 16000
  assert.equal(s.partial, true);
  // A later mark filling the bridged gap restores exact full union.
  L.markRange("s1", { range: { start: 8000, end: 8100 }, outcome: "submitted", reason: "x", monoMs: 3 });
  assert.equal(L.snapshot().marks.length, 1);
  assert.equal(L.snapshot().marks[0].bridgedGapSamples, 0);
  assert.equal(sub(L, spans(L)[0]).submittedSamples, 16000);
  assert.equal(sub(L, spans(L)[0]).partial, false);
});
check("HIGH1 gap beyond tolerance does not merge (real gap stays separate)", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 1000, 0.05);
  L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "submitted", reason: "x", monoMs: 1 });
  L.markRange("s1", { range: { start: 12000, end: 16000 }, outcome: "submitted", reason: "x", monoMs: 2 });
  assert.equal(L.snapshot().marks.length, 2);
  assert.equal(sub(L, spans(L)[0]).submittedSamples, 12000);
});
check("HIGH1 sealing: interval cap bounds mark size, mark count stays tiny, union exact", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 125000, 0.05); // 2,000,000 samples @16k
  for (let i = 0; i < 2000; i++) // 900 marked + 100 gap, repeating
    L.markRange("s1", { range: { start: i * 1000, end: i * 1000 + 900 },
      outcome: "submitted", reason: "x", monoMs: i });
  const snap = L.snapshot();
  assert.ok(snap.summary.marks <= 8, `marks ${snap.summary.marks}`);
  assert.equal(snap.summary.overflow.marks, 0);
  for (const m of snap.marks)
    assert.ok(m.intervalCount <= J.MAX_INTERVALS_PER_MARK);
  let submitted = 0;
  for (const sp of spans(L)) submitted += sub(L, sp).submittedSamples;
  assert.equal(submitted, 2000 * 900);
});
check("LOW late-flush bound: epoch-tagged flush after End capped, excess rejected+counted", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05); // 0-8000
  L.noteLifecycle("s1", "end", { monoMs: c.mono });
  let frame = 8000;
  for (let i = 0; i < J.MAX_LATE_FLUSH_QUANTA; i++) {
    assert.equal(L.noteQuantum("s1", { graphStart: frame, graphEnd: frame + 256,
      rms: 0.05, peak: 0.1, monoMs: c.mono + i, epoch: 1 }), true);
    frame += 256;
  }
  assert.equal(L.noteQuantum("s1", { graphStart: frame, graphEnd: frame + 256,
    rms: 0.05, peak: 0.1, monoMs: c.mono + 99, epoch: 1 }), false);
  assert.equal(spans(L)[0].range.end, frame); // excess not appended
  assert.ok(L.snapshot().markers.some((m) => m.kind === "late-flush-bound-exceeded"));
});
check("LOW null-session response links rejected (session match required for any link)", () => {
  const L = ledger(); const c = begin(L);
  feed(L, c, 500, 0.05);
  const spanId = spans(L)[0].spanId;
  const r = L.noteResponse({ responseId: "r1", provider: "p", monoMs: 600,
    kind: "heard", textLength: 5, linkedSpanIds: [spanId] }); // no sessionId
  assert.deepEqual(r.linkedSpanIds, []);
  assert.equal(r.association, "unlinked");
  assert.equal(L.invalidResponseLinks, 1);
  assert.notEqual(sub(L, spans(L)[0]).state, "recognized");
  L.annotateResponse("r1", { linkedSpanIds: [spanId] }); // still null session
  assert.equal(L.invalidResponseLinks, 2);
  assert.notEqual(sub(L, spans(L)[0]).state, "recognized");
});

// --- parameterized fixture families (each counts as a case) ---
for (const rms of [0, 0.0001, 0.0004]) {
  check(`silence family rms=${rms} => silence span`, () => {
    const L = ledger(); const c = begin(L); feed(L, c, 300, rms);
    L.noteLifecycle("s1", "end", { monoMs: c.mono });
    assert.equal(spans(L)[0].spanClass, "silence");
  });
}
for (const rms of [0.0005, 0.001, 0.002, 0.0039]) {
  check(`quiet family rms=${rms} => quiet span preserved`, () => {
    const L = ledger(); const c = begin(L); feed(L, c, 300, rms);
    L.noteLifecycle("s1", "end", { monoMs: c.mono });
    assert.equal(spans(L)[0].spanClass, "quiet");
  });
}
for (const rms of [0.004, 0.006, 0.02, 0.1, 0.5]) {
  check(`speech family rms=${rms} => speech span`, () => {
    const L = ledger(); const c = begin(L); feed(L, c, 300, rms);
    L.noteLifecycle("s1", "end", { monoMs: c.mono });
    assert.equal(spans(L)[0].spanClass, "speech");
  });
}
for (const ms of [16, 32, 80, 150, 300, 1000, 5000]) {
  check(`short/long speech ${ms}ms preserved with exact samples`, () => {
    const L = ledger(); const c = begin(L); feed(L, c, ms, 0.05);
    L.noteLifecycle("s1", "end", { monoMs: c.mono });
    assert.equal(spans(L)[0].range.end, Math.round((ms / 1000) * RATE));
  });
}
for (const [outcome, disp] of [
  ["suppressed", "intentional-suppression"],
  ["lost", "technical-loss"],
]) {
  for (const reason of ["moderated-floor-gate", "flush-silence-floor",
    "silence-window-roll-vad", "input-buffer-overflow", "send-realtime-input-threw"]) {
    check(`disposition ${outcome}/${reason}`, () => {
      const L = ledger(); const c = begin(L); feed(L, c, 500, 0.05);
      L.markRange("s1", { range: { start: 0, end: 8000 }, outcome, reason, monoMs: 500 });
      assert.equal(sub(L, spans(L)[0]).disposition, disp);
      assert.equal(sub(L, spans(L)[0]).reason, reason);
    });
  }
}
for (const gapMs of [16, 100, 300, 1000, 3000]) {
  check(`gap ${gapMs}ms explicit`, () => {
    const L = ledger(); const c = begin(L); feed(L, c, 200, 0.05);
    c.frame += Math.round((gapMs / 1000) * RATE);
    feed(L, c, 200, 0.05);
    L.noteLifecycle("s1", "end", { monoMs: c.mono });
    assert.equal(L.summary().gapSamples, Math.round((gapMs / 1000) * RATE));
  });
}
for (const rate of [8000, 16000, 24000, 44100, 48000]) {
  check(`rate-change to ${rate} new epoch`, () => {
    const L = ledger(); const c = begin(L); feed(L, c, 200, 0.05);
    L.noteLifecycle("s1", "rate-change", { monoMs: c.mono, sampleRate: rate });
    L.noteQuantum("s1", { graphStart: 0, graphEnd: rate / 10, rms: 0.05, peak: 0.1, monoMs: c.mono + 100 });
    L.noteLifecycle("s1", "end", { monoMs: c.mono + 100 });
    assert.equal(spans(L)[1].sampleRate, rate);
    assert.equal(spans(L)[1].epoch, 2);
  });
}
for (let n = 2; n <= 6; n++) {
  check(`${n} simultaneous speakers independent`, () => {
    const L = ledger(); const curs = [];
    for (let i = 0; i < n; i++)
      curs.push(begin(L, `sp${i}`, { participantId: `p${i}` }));
    for (const c of curs) feed(L, c, 400, 0.05);
    L.endAll(400, "end");
    assert.equal(spans(L).length, n);
    assert.equal(new Set(spans(L).map((s) => s.participantId)).size, n);
  });
}
for (const frac of [0.1, 0.25, 0.5, 0.75, 0.99]) {
  check(`partial submitted fraction ${frac}`, () => {
    const L = ledger(); const c = begin(L); feed(L, c, 1000, 0.05);
    L.markRange("s1", { range: { start: 0, end: Math.round(16000 * frac) },
      outcome: "submitted", reason: "x", monoMs: 1000 });
    const s = sub(L, spans(L)[0]);
    assert.equal(s.state, "submitted"); assert.equal(s.partial, true);
  });
}
for (const kind of ["mute", "suspend", "reconnect", "telemetry-gap"]) {
  check(`lifecycle ${kind} closes span + marker`, () => {
    const L = ledger(); const c = begin(L); feed(L, c, 300, 0.05);
    L.noteLifecycle("s1", kind, { monoMs: c.mono });
    assert.equal(spans(L)[0].closed, true);
    assert.ok(L.snapshot().markers.some((m) => m.kind === `lifecycle-${kind}`));
  });
}
for (let i = 0; i < 20; i++) {
  check(`alternating speech/silence pattern ${i}`, () => {
    const L = ledger(); const c = begin(L);
    const bursts = 2 + (i % 5);
    for (let b = 0; b < bursts; b++) {
      feed(L, c, 100 + i * 10, 0.05);
      feed(L, c, 50 + i * 5, 0);
    }
    L.noteLifecycle("s1", "end", { monoMs: c.mono });
    assert.equal(spans(L).filter((s) => s.spanClass === "speech").length, bursts);
    // partition: contiguous, non-overlapping, covers all samples
    const ss = spans(L);
    for (let k = 1; k < ss.length; k++)
      assert.equal(ss[k].range.start, ss[k - 1].range.end);
    assert.equal(ss[ss.length - 1].range.end, c.frame);
  });
}
for (let i = 0; i < 12; i++) {
  check(`submission chain variant ${i}: captured->selected->submitted->response`, () => {
    const L = ledger(); const c = begin(L); feed(L, c, 500, 0.05);
    assert.equal(sub(L, spans(L)[0]).state, "captured");
    L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "selected", reason: "gate-open", monoMs: 500 });
    assert.equal(sub(L, spans(L)[0]).state, "selected");
    L.markRange("s1", { range: { start: 0, end: 8000 }, outcome: "submitted", reason: "send", monoMs: 501 });
    assert.equal(sub(L, spans(L)[0]).state, "submitted");
    const kind = i % 3 === 0 ? "empty" : "heard";
    L.noteResponse({ responseId: `r${i}`, provider: "p", monoMs: 600, kind,
      textLength: kind === "heard" ? 4 : 0, sessionId: "s1", linkedSpanIds: [spans(L)[0].spanId] });
    assert.equal(sub(L, spans(L)[0]).state, kind === "heard" ? "recognized" : "unrecognized");
  });
}

console.log(`fixture cases: ${passed}`);

// --- randomized lifecycle harness (>=10,000 seeded iterations) ---
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ITER = 10000;
let invariantChecks = 0;
for (let iter = 0; iter < ITER; iter++) {
  const rnd = mulberry32(0xC0FFEE + iter);
  const L = ledger({ maxSpans: 40, maxMarks: 60, maxResponses: 20, maxMarkers: 80 });
  const curs = [begin(L, "a", { participantId: "other" }),
    begin(L, "b", { participantId: "me", kind: "local-mic", provider: null })];
  let ended = false;
  const ops = 8 + Math.floor(rnd() * 24);
  for (let op = 0; op < ops; op++) {
    const c = curs[Math.floor(rnd() * curs.length)];
    const r = rnd();
    if (r < 0.55) {
      const rms = [0, 0.001, 0.01, 0.08][Math.floor(rnd() * 4)];
      if (rnd() < 0.08) c.frame += Q * Math.floor(rnd() * 8); // gap
      feed(L, c, 16 * (1 + Math.floor(rnd() * 20)), rms, rms * 2, true);
    } else if (r < 0.7) {
      const outcome = ["selected", "submitted", "suppressed", "lost"][Math.floor(rnd() * 4)];
      L.markRange(c.id, { range: { start: 0, end: Math.max(1, c.frame) },
        outcome, reason: "rnd", monoMs: c.mono });
    } else if (r < 0.8) {
      L.noteLifecycle(c.id, ["mute", "unmute", "suspend", "resume", "telemetry-gap"][Math.floor(rnd() * 5)],
        { monoMs: c.mono });
      if (rnd() < 0.5) L.noteLifecycle(c.id, "resume", { monoMs: c.mono });
      if (rnd() < 0.5) L.noteLifecycle(c.id, "unmute", { monoMs: c.mono });
    } else if (r < 0.9) {
      L.noteResponse({ responseId: `r-${iter}-${op}`, provider: "p",
        monoMs: c.mono, kind: rnd() < 0.5 ? "heard" : "empty",
        textLength: Math.floor(rnd() * 20), sessionId: c.id,
        linkedSpanIds: rnd() < 0.3 && spans(L).length ? [spans(L)[0].spanId] : [] });
    } else if (!ended) {
      L.endAll(c.mono, "rnd-end"); ended = true;
      const before = spans(L).length;
      L.noteQuantum(c.id, { graphStart: c.frame, graphEnd: c.frame + Q, rms: 0.05, peak: 0.1, monoMs: c.mono + 16 });
      assert.equal(spans(L).length, before, `iter ${iter}: span after End`);
      invariantChecks++;
    }
  }
  // Invariants every iteration.
  const ss = spans(L);
  const bySession = new Map();
  for (const sp of ss) {
    assert.ok(sp.range.end > sp.range.start, `iter ${iter}: empty span`);
    assert.equal(sp.audioRetained, false);
    const key = `${sp.sessionId}:${sp.epoch}`;
    const prev = bySession.get(key);
    if (prev) assert.ok(sp.range.start >= prev.range.end,
      `iter ${iter}: overlapping spans ${key}`);
    bySession.set(key, sp);
    const st = sub(L, sp).state;
    assert.ok(["captured", "selected", "submitted", "recognized",
      "unrecognized", "unknown"].includes(st), `iter ${iter}: bad state`);
    invariantChecks++;
  }
  const sum = L.summary();
  assert.equal(sum.spans, ss.length);
  assert.equal(sum.audioRetained, false);
  assert.ok(ss.length <= 42, `iter ${iter}: span cap respected (+open)`);
  invariantChecks += 3;
}
console.log(`randomized lifecycle: ${ITER} iterations, ${invariantChecks} invariant checks, seed base 0xC0FFEE`);
console.log(`jtce-source: ${passed}/${passed} fixture cases passed`);
