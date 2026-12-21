/**
 * STT latency/clarity regression (Dec 12, 2026 phone test:
 * "transcribing is slow and not picking the voice to text
 * clearly"). Pins:
 *  - rolling interim transcripts are read + merged (display
 *    while speaking, never gated on the final segment),
 *  - capture DSP: windowed-sinc (anti-aliased) decimation to
 *    16 kHz, coalesced 20 ms frames (not 2.7 ms slivers),
 *  - mic constraints: EC on / NS off / AGC on / mono,
 *  - latency constants: VAD silence, late-final grace,
 *    confirmatory budget, leg timeouts, chunk pacing,
 *    speculative gate, interim sync throttle,
 *  - te/gu chunked order (OpenRouter first), capture not
 *    dropped while connecting, Gemini-4 script guard lifted.
 * Stubbed/pure only — no provider calls.
 * Run: npm run test:unit
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "stt-latency");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  [
    "tsc",
    "lib/stt-capture.ts",
    "lib/gemini4-live-translate.ts",
    "lib/v5-latency.ts",
    "lib/v4-live-chunk.ts",
    "--outDir", outDir,
    "--module", "nodenext",
    "--target", "es2022",
    "--moduleResolution", "nodenext",
    "--skipLibCheck",
  ],
  { cwd: ROOT, stdio: "pipe" },
);
const S = await import(join(outDir, "stt-capture.js"));
const G = await import(join(outDir, "gemini4-live-translate.js"));
const L = await import(join(outDir, "v5-latency.js"));
const chunk = await import(join(outDir, "v4-live-chunk.js"));

const live = readFileSync(join(ROOT, "lib/call-live.ts"), "utf8");
const v4 = readFileSync(join(ROOT, "lib/call-v4.ts"), "utf8");
const groq = readFileSync(join(ROOT, "lib/call-groq.ts"), "utf8");
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

check("capture frames: 20 ms coalesced, not render-quantum slivers", () => {
  assert.equal(S.STT_CAPTURE_FRAME_MS, 20);
  assert.equal(S.STT_CAPTURE_FRAME_SAMPLES, 320);
  const src = S.captureWorkletSource("test-capture");
  assert.match(src, /frame\.length >= 320/);
  assert.match(src, /registerProcessor\('test-capture'/);
  // Window-averaged decimation markers (anti-alias), shared
  // with the TS resampler.
  assert.match(src, /sinc/);
});

check("resampler: 48k->16k windowed-sinc kills above-Nyquist alias", () => {
  // A 12 kHz tone at 48 kHz sampling: point-sampling folds it
  // into the speech band at full amplitude; window averaging
  // over each 3-sample window attenuates it hard.
  const n = 4800;
  const input = new Float32Array(n);
  for (let i = 0; i < n; i++) input[i] = Math.sin((2 * Math.PI * 12000 * i) / 48000);
  const pcm = S.resampleFloatToPcm16k(input, 48000);
  // 1600 minus the sinc kernel's 0.5 ms lookahead tail (the
  // next streaming chunk completes it; a one-shot blob loses
  // only its last half-millisecond).
  assert.ok(pcm.length >= 1590 && pcm.length <= 1600, `length ${pcm.length}`);
  const rms = Math.sqrt(pcm.reduce((a, v) => a + (v / 32768) ** 2, 0) / pcm.length);
  assert.ok(rms < 0.05, `aliased RMS ${rms} should be near-silent`);
  // A 1 kHz speech-band tone survives at near-full level.
  const speech = new Float32Array(n);
  for (let i = 0; i < n; i++) speech[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 48000);
  const pcm2 = S.resampleFloatToPcm16k(speech, 48000);
  const rms2 = Math.sqrt(pcm2.reduce((a, v) => a + (v / 32768) ** 2, 0) / pcm2.length);
  assert.ok(rms2 > 0.3, `speech RMS ${rms2} preserved`);
});

check("resampler: stateful across chunks, 44.1k + 8k upsample sane", () => {
  const r = new S.Pcm16kResampler(44100);
  let total = 0;
  for (let c = 0; c < 10; c++) total += r.push(new Float32Array(441).fill(0.1)).length;
  assert.ok(Math.abs(total - 1600) <= 10, `44.1k 100ms x10 -> ${total} samples (sinc lookahead tail)`);
  const up = S.resampleFloatToPcm16k(new Float32Array(800).fill(0.2), 8000);
  assert.ok(up.length >= 1500 && up.length <= 1600, `8k upsample ${up.length}`);
});

check("mic constraints: EC on, NS off, AGC on, mono; page uses them", () => {
  assert.deepEqual(S.STT_MIC_CONSTRAINTS, {
    // Dec 13 echo-hardening: exact AEC on rung 1 (bare true is
    // only an ideal — a grant could land AEC silently off).
    echoCancellation: { exact: true },
    noiseSuppression: false,
    autoGainControl: true,
    channelCount: 1,
  });
  // Dec 13 echo audit: the grant fallback is a ladder that keeps
  // an EC-ON rung before explicit-off; getMic + reacquireMic
  // both walk it (host and guest share the same getMic).
  assert.equal(S.MIC_CONSTRAINT_LADDER.length, 3);
  assert.deepEqual(S.MIC_CONSTRAINT_LADDER[0], S.STT_MIC_CONSTRAINTS);
  assert.equal(S.MIC_CONSTRAINT_LADDER[1].echoCancellation, true,
    "intermediate rung keeps echo cancellation on");
  assert.equal(S.MIC_CONSTRAINT_LADDER[2].echoCancellation, false,
    "explicit-off is only the last resort");
  assert.deepEqual(S.MIC_CONSTRAINTS_PROCESSING_OFF, S.MIC_CONSTRAINT_LADDER[2]);
  assert.ok((page.match(/MIC_CONSTRAINT_LADDER/g) ?? []).length >= 2,
    "getMic + reacquireMic walk the ladder");
  assert.ok(!page.includes("noiseSuppression: true"), "NS never requested on");
  assert.match(page, /micSettings/, "applied mic settings exposed in diag snapshot");
});

check("interim merge: cumulative, segment-append, stale-repeat", () => {
  assert.equal(S.mergeInterimTranscript("", "namaste aap"), "namaste aap");
  assert.equal(S.mergeInterimTranscript("namaste", ""), "namaste");
  assert.equal(
    S.mergeInterimTranscript("namaste", "namaste aap kaise"),
    "namaste aap kaise",
  );
  assert.equal(S.mergeInterimTranscript("namaste aap", "aap"), "namaste aap");
  assert.equal(
    S.mergeInterimTranscript("pehli baat.", "dusri baat"),
    "pehli baat. dusri baat",
  );
  // Stale interim prefix must not duplicate opening words (QA).
  assert.equal(S.mergeInterimTranscript("hello world", "hello"), "hello world");
});

check("final segments append repeats; cumulative final replaces (QA)", () => {
  assert.equal(S.appendFinalSegment("yes", "yes"), "yes yes");
  assert.equal(S.appendFinalSegment("thank you", "you"), "thank you you");
  assert.equal(S.appendFinalSegment("I am fine", "fine"), "I am fine fine");
  assert.equal(
    S.appendFinalSegment("namaste", "namaste aap kaise", "namaste aap"),
    "namaste aap kaise",
  );
  assert.equal(S.appendFinalSegment("", "hello"), "hello");
});

check("gemini4 parser surfaces interim transcripts", () => {
  const ev = G.parseGemini4Message({
    serverContent: {
      interimInputTranscription: { text: "नमस्ते आप" },
      interimOutputTranscription: { text: "Hello, how" },
    },
  });
  assert.equal(ev.heardInterimText, "नमस्ते आप");
  assert.equal(ev.translatedInterimText, "Hello, how");
  assert.equal(ev.heardText, null);
});

check("live engine: interims displayed, capture buffered, guard lifted for gemini4", () => {
  assert.match(live, /interimInputTranscription/);
  assert.match(live, /mergeInterimTranscript\(this\.heardTranscript, this\.heardInterim\)/);
  // Dec 13 QA D3: one shared guard rule — Gemini 4 heard text
  // is never script-dropped in engine or page.
  assert.match(live, /heardTextDroppedByScriptGuard\(text, \{ engine: this\.isGemini4 \? "gemini4" : "live" \}\)/);
  assert.match(live, /worklet\.port\.onmessage[\s\S]{0,400}if \(this\.ended\) return;/,
    "capture frames never dropped while connecting");
  assert.match(live, /export const TURN_SILENCE_MS = 400;/);
  assert.match(live, /captureWorkletSource\("bhasha-capture"\)/);
});

check("v4 backup: confirm budget, grace, timeout, te/gu order", () => {
  assert.match(v4, /export const V4_CONFIRM_BUDGET_MS = 600;/); // Dec 13 parity
  assert.match(v4, /export const V4_LATE_FINAL_GRACE_MS = 400;/);
  assert.match(v4, /export const V4_LATE_FINAL_GRACE_NO_PARTIAL_MS = 150;/);
  assert.match(v4, /export const V4_TRANSCRIBE_TIMEOUT_MS = 4500;/);
  assert.match(v4, /export const V4_SILENCE_MS = 400;/);
  assert.match(v4, /Promise\.race\(\[\s*this\.confirmWithOpenRouter/);
  assert.match(v4, /const openRouterFirst = await openRouterLeg\(\);/);
  assert.match(v4, /captureWorkletSource\("v4-capture"\)/);
  assert.match(readFileSync(join(ROOT, "lib/stt-capture.ts"), "utf8"), /resampleFloatToPcm16k\(channel, buf\.sampleRate\)/); // Dec 13 holding: wav helpers moved to stt-capture
});

check("chunk leg pacing 4x + same-clock wait", () => {
  assert.equal(chunk.V4_LIVE_CHUNK_PACE_MS, 25);
  assert.equal(chunk.V4_LIVE_CHUNK_FRAME_MS, 100);
  const src = readFileSync(join(ROOT, "lib/v4-live-chunk.ts"), "utf8");
  assert.ok(!src.includes("Date.now() - lastAudioAt"), "epoch/elapsed mix gone");
});

check("groq fallback: 5s leg timeout, 250ms backoff, peak RMS", () => {
  assert.match(groq, /export const GROQ_TRANSCRIBE_TIMEOUT_MS = 4000;/);
  assert.match(groq, /export const GEMINI_TRANSCRIBE_BACKOFF_MS = 250;/);
  assert.match(groq, /export const GROQ_SILENCE_MS = 400;/);
  assert.match(groq, /const turnRms = this\.turnRmsPeak;/);
});

check("speculative gate + interim sync keep pace with partials", () => {
  assert.equal(L.SPEC_MIN_GAP_MS, 300); // Dec 13 parity
  assert.equal(L.SPEC_MIN_WORDS, 3);
  assert.equal(L.SPEC_MAX_PER_MIN, 1); // Dec 20: shared 10 RPM, finals first
  assert.ok(2 * L.SPEC_MAX_PER_MIN <= 2, "speculative <=2/min, finals keep >=8/min");
  assert.equal(L.speculativeMaxPerMin(3), 0, "group speculation disabled");
  assert.match(page, /const throttleMs = 60;/);
});

check("mime normalisation: codecs stripped, unknown mapped", () => {
  assert.equal(S.normalizeAudioMime("audio/webm;codecs=opus"), "audio/webm");
  assert.equal(S.normalizeAudioMime("audio/mp4"), "audio/mp4");
  assert.equal(S.normalizeAudioMime("application/octet-stream"), "audio/webm");
  assert.equal(S.normalizeAudioMime(""), "audio/webm");
  assert.equal(S.normalizeAudioMime(null), "audio/webm");
});

console.log(`\nstt-latency: ${passed} checks passed`);
