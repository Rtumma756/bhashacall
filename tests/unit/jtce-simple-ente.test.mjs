import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-simple");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/simple-ente.ts", "lib/stt-capture.ts", "lib/jtce-vnext/speaker.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"], { cwd: ROOT, stdio: "pipe" });
const S = await import(join(outDir, "simple-ente.js"));
const STT = await import(join(outDir, "stt-capture.js"));
const SPK = await import(join(outDir, "jtce-vnext/speaker.js"));
const page = readFileSync(join(ROOT, "app/simple/page.tsx"), "utf8");
let n = 0;
const check = (name, fn) => { fn(); n++; console.log("ok", name); };
const acheck = async (name, fn) => { await fn(); n++; console.log("ok", name); };

check("marker simple-4lang-r3, page under 1200 lines", () => {
  assert.equal(S.SIMPLE_MARKER, "simple-4lang-r3");
  assert.ok(page.split("\n").length < 1200);
  assert.match(page, /SIMPLE_MARKER/);
});
check("4 languages: metadata, labels, bcp47, isSimpleLang", () => {
  assert.deepEqual(S.SIMPLE_LANGS.map((m) => m.code), ["en", "hi", "gu", "te"]);
  assert.deepEqual(S.SIMPLE_LANGS.map((m) => m.bcp47), ["en-IN", "hi-IN", "gu-IN", "te-IN"]);
  assert.equal(S.langLabel("en"), "English");
  assert.equal(S.langLabel("hi"), "हिन्दी Hindi");
  assert.equal(S.langLabel("gu"), "ગુજરાતી Gujarati");
  assert.equal(S.langLabel("te"), "తెలుగు Telugu");
  for (const l of ["en", "hi", "gu", "te"]) assert.equal(S.isSimpleLang(l), true);
  for (const l of ["fr", "", null, undefined, 3]) assert.equal(S.isSimpleLang(l), false);
});
check("any pair, same-language guard, legacy otherLang defaults", () => {
  for (const a of ["en", "hi", "gu", "te"])
    for (const b of ["en", "hi", "gu", "te"])
      assert.equal(S.isValidPair(a, b), a !== b, `${a}/${b}`);
  assert.equal(S.otherLang("en"), "te");
  assert.equal(S.otherLang("te"), "en");
  assert.equal(S.otherLang("hi"), "en");
  assert.equal(S.otherLang("gu"), "en");
  assert.match(page, /same-lang-warning/);
  assert.match(page, /disabled=\{!pairOk\}/);
  assert.match(page, /third phone refused/);
  assert.doesNotMatch(page, /EN↔TE pair only/);
});
check("guest link encodes pair; parse round-trip + r2 backward compat", () => {
  const link = S.buildGuestLink("https://x.example", "abc123", "hi", "gu");
  assert.equal(link, "https://x.example/simple?code=ABC123&role=guest&lang=hi&peer=gu");
  assert.deepEqual(S.parseSimpleParams("?code=ABC123&role=guest&lang=hi&peer=gu"),
    { code: "ABC123", role: "guest", lang: "hi", peer: "gu" });
  assert.deepEqual(S.parseSimpleParams("?code=ABC123&role=guest&lang=te&peer=en"),
    { code: "ABC123", role: "guest", lang: "te", peer: "en" });
  // r2 link: lang only, peer defaults en<->te habit.
  assert.deepEqual(S.parseSimpleParams("?code=ABC123&role=guest&lang=te"),
    { code: "ABC123", role: "guest", lang: "te", peer: "en" });
  assert.deepEqual(S.parseSimpleParams("?code=ABC123&role=guest&lang=en"),
    { code: "ABC123", role: "guest", lang: "en", peer: "te" });
  // Bare home defaults EN host / TE guest; junk langs fall back.
  assert.deepEqual(S.parseSimpleParams(""),
    { code: "", role: "host", lang: "en", peer: "te" });
  assert.deepEqual(S.parseSimpleParams("?role=guest&lang=fr&peer=xx"),
    { code: "", role: "guest", lang: "te", peer: "en" });
  // Same-language link parses as-is so the home warning can show.
  assert.deepEqual(S.parseSimpleParams("?code=ABC123&role=guest&lang=hi&peer=hi"),
    { code: "ABC123", role: "guest", lang: "hi", peer: "hi" });
});
check("room code + bc- ids", () => {
  assert.match(S.makeCode(() => 0), /^[A-Z2-9]{6}$/);
  assert.equal(S.hostPeerId("abc123"), "bc-ABC123");
  assert.match(S.guestPeerId("abc123", () => 0.5), /^bc-ABC123-g/);
});
check("quota backoff bounded, redial 1/2/5 cap", () => {
  assert.equal(S.isQuotaStatus(429), true);
  assert.equal(S.backoffMs(0), 2000);
  assert.ok(S.backoffMs(99) <= 16000);
  assert.deepEqual([0, 1, 2, 9].map(S.redialDelayMs), [1000, 2000, 5000, 5000]);
});
await acheck("serial queue preserves order under delay", async () => {
  const q = new S.SerialQueue(); const order = [];
  await Promise.all([30, 10, 0].map((d, i) => q.run(async () => {
    await new Promise((r) => setTimeout(r, d)); order.push(i);
  })));
  assert.deepEqual(order, [0, 1, 2]);
});
check("clause rows: dedupe by seq, held, sorted", () => {
  let rows = S.applyClause([], { seq: 2, heard: "b", translated: "B", at: 2 });
  rows = S.applyClause(rows, { seq: 1, heard: "a", translated: "A", at: 1 });
  const dup = S.applyClause(rows, { seq: 2, heard: "b2", translated: "B2", at: 3 });
  assert.equal(dup, rows);
  assert.deepEqual(rows.map((r) => r.seq), [1, 2]);
});
check("PCM ring slices clause window end-anchored", () => {
  const ring = new S.PcmRing();
  for (let t = 0; t < 1000; t += 20) ring.push(t, new Float32Array(320).fill(t / 1000));
  const slice = ring.slice(200, 400);
  assert.ok(slice.length >= 320 * 10 && slice.length <= 320 * 12);
  assert.ok(Math.abs(slice[0] - 0.18) < 0.03);
});
check("heartbeat stale window", () => {
  assert.equal(S.heartbeatStale(1000, 1000 + 16000), true);
  assert.equal(S.heartbeatStale(1000, 1000 + 5000), false);
  assert.equal(S.heartbeatStale(0, 999999), false);
});
check("WAV encode is 16k mono RIFF (transcribe-accepted container)", async () => {
  const blob = STT.encodeWav16kMono(new Float32Array(16000).fill(0.1));
  const buf = Buffer.from(await blob.arrayBuffer());
  assert.equal(buf.toString("ascii", 0, 4), "RIFF");
  assert.equal(buf.readUInt32LE(24), 16000);
  assert.equal(buf.length, 44 + 32000);
});
check("VAD extract: speech onset + 350ms clause cut, silence mints nothing", () => {
  const vad = new SPK.VadSegmenter({ generation: "simple", participantId: "host" });
  const speech = new Float32Array(320);
  for (let i = 0; i < 320; i++) speech[i] = 0.08 * Math.sin((2 * Math.PI * 140 * i) / 16000);
  const silence = new Float32Array(320);
  let events = [];
  for (let t = 0; t < 1000; t += 20) events.push(...vad.pushFrame({ ...SPK.speakerFrameFeatures(speech), tMs: t }));
  for (let t = 1000; t < 2000; t += 20) events.push(...vad.pushFrame({ ...SPK.speakerFrameFeatures(silence), tMs: t }));
  assert.ok(events.some((e) => e.type === "onset"), "onset");
  assert.ok(events.some((e) => e.type === "clause"), "clause after pause");
  const vad2 = new SPK.VadSegmenter({ generation: "simple", participantId: "host" });
  let ev2 = [];
  for (let t = 0; t < 3000; t += 20) ev2.push(...vad2.pushFrame({ ...SPK.speakerFrameFeatures(silence), tMs: t }));
  assert.equal(ev2.length, 0, "silence = nothing");
});
check("page wiring: Hear ON default, original volume 1 first, duck 0.15, prime on tap, background wake", () => {
  assert.match(page, /useState\(true\)/);
  assert.match(page, /Hear translation:/);
  assert.match(page, /audio\.volume = 1/);
  assert.match(page, /0\.15/);
  assert.match(page, /primeSpeechSynthesis\(\)/);
  assert.match(page, /visibilitychange/);
  assert.match(page, /voice played:/);
  assert.match(page, /groq-transcribe/);
  assert.match(page, /groq-translate/);
  assert.match(page, /groq-tts/);
  assert.match(page, /speakWithSpeechSynthesis\(text, lang,/);
  assert.match(page, /my-lang/);
  assert.match(page, /peer-lang/);
  assert.match(page, /incall-lang/);
  assert.match(page, /buildGuestLink/);
  assert.match(page, /parseSimpleParams/);
  assert.doesNotMatch(page, /gemini|live-token|ledger/i);
});
console.log(`simple-ente ${n} checks passed`);
