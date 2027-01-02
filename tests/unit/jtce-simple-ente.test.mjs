import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-simple");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/simple-ente.ts", "lib/stt-capture.ts", "lib/jtce-vnext/speaker.ts",
  "lib/jtce-runtime/types.ts", "lib/jtce-runtime/registry.ts",
  "lib/jtce-runtime/notebook.ts", "lib/jtce-runtime/utterance.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"], { cwd: ROOT, stdio: "pipe" });
const S = await import(join(outDir, "simple-ente.js"));
const STT = await import(join(outDir, "stt-capture.js"));
const SPK = await import(join(outDir, "jtce-vnext/speaker.js"));
const RT = await import(join(outDir, "jtce-runtime/registry.js"));
const NB = await import(join(outDir, "jtce-runtime/notebook.js"));
const UT = await import(join(outDir, "jtce-runtime/utterance.js"));
const TY = await import(join(outDir, "jtce-runtime/types.js"));
const page = readFileSync(join(ROOT, "app/simple/page.tsx"), "utf8");
const providers = readFileSync(join(ROOT, "lib/jtce-runtime/providers.ts"), "utf8");
const peerLib = readFileSync(join(ROOT, "lib/peer.ts"), "utf8");
const translateRoute = readFileSync(join(ROOT, "app/api/groq-translate/route.ts"), "utf8");
let n = 0;
const check = (name, fn) => { fn(); n++; console.log("ok", name); };
const acheck = async (name, fn) => { await fn(); n++; console.log("ok", name); };

check("marker simple-4lang-r4, page under 1350 lines", () => {
  assert.equal(S.SIMPLE_MARKER, "simple-4lang-r4");
  assert.ok(page.split("\n").length < 1350);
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
  // Legs now live behind runtime providers, not page fetches.
  assert.match(providers, /groq-transcribe/);
  assert.match(providers, /groq-translate/);
  assert.match(providers, /groq-tts/);
  assert.match(providers, /speakWithSpeechSynthesis\(text, lang,/);
  assert.match(page, /runWithFallback/);
  assert.doesNotMatch(page, /fetch\("\/api\/groq-/);
  assert.match(page, /my-lang/);
  assert.match(page, /peer-lang/);
  assert.match(page, /incall-lang/);
  assert.match(page, /buildGuestLink/);
  assert.match(page, /parseSimpleParams/);
  assert.doesNotMatch(page, /gemini|live-token|ledger/i);
});
check("r4 recoveryCode never returns the busy code", () => {
  for (const old of ["ABC123", "ZZZZZZ", "AAAAAA"])
    for (let i = 0; i < 50; i++) assert.notEqual(S.recoveryCode(old), old);
  assert.match(S.recoveryCode("ABC123", () => 0), /^[A-Z2-9]{6}$/);
  // Degenerate rand always minting the old code still recovers.
  const stuck = S.makeCode(() => 0);
  assert.notEqual(S.recoveryCode(stuck, () => 0), stuck);
});
check("r4 generation guard: stale conn cannot reconnect, current can", () => {
  assert.equal(S.shouldReconnectForConn(2, 2, false), true);
  assert.equal(S.shouldReconnectForConn(1, 2, false), false); // stale close ignored
  assert.equal(S.shouldReconnectForConn(2, 2, true), false); // ended
  assert.equal(S.isCurrentConn(0, 0), false);
});
check("r4 ICE: minted TURN preferred, static-auth fallback kept, dedupe", () => {
  const stun = [{ urls: "stun:a" }];
  const stat = [{ urls: "turn:static:80", username: "u" }, { urls: "turn:static:443", username: "u" }];
  const minted = [{ urls: "turn:cf:3478", username: "m" }, { urls: "turn:cf:3478", username: "m" }];
  // Minted configured -> unverified static variants dropped.
  assert.deepEqual(S.selectIceServers(stun, stat, minted, true).map((x) => x.urls),
    ["stun:a", "turn:cf:3478"]);
  // No minted -> free static fallback retained (never relay-blind).
  assert.deepEqual(S.selectIceServers(stun, stat, [], true).map((x) => x.urls),
    ["stun:a", "turn:static:80", "turn:static:443"]);
  // Main-app default: full list.
  assert.equal(S.selectIceServers(stun, stat, minted, false).length, 4);
  assert.match(peerLib, /preferMintedTurn/);
  assert.match(page, /preferMintedTurn: true/);
});
check("r4 capture: gesture unlock before getUserMedia, shared ctx, zero-gain sink", () => {
  const startBody = page.slice(page.indexOf("const start = useCallback"));
  assert.ok(startBody.indexOf("unlockAudio()") < startBody.indexOf("getUserMedia"),
    "unlockAudio must run synchronously in the tap, before any await");
  assert.match(page, /sharedAudioCtxRef/);
  assert.doesNotMatch(page, /const ctx = new AudioContext\(\)/); // r3 bug shape gone
  assert.match(page, /sink\.gain\.value = 0/);
  assert.doesNotMatch(page, /proc\.connect\(ctx\.destination\)/); // r3 echo shape gone
  assert.match(page, /Pcm16kResampler/);
  assert.match(page, /worklet timeout/);
  assert.match(page, /mic-meter/);
  assert.match(page, /NO frames/);
});
check("r4 join/voice: unavailable-id recovery, start guard, tap-to-hear, heartbeat connected-only", () => {
  assert.match(page, /unavailable-id/);
  assert.match(page, /recoveryCode\(codeRef\.current\)/);
  assert.match(page, /share panel updated/);
  assert.match(page, /startingRef\.current/);
  assert.match(page, /already starting/);
  assert.match(page, /tap-to-hear/);
  assert.match(page, /kickRemoteAudio/);
  assert.match(page, /statusRef\.current !== "connected"/);
  assert.match(page, /shouldReconnectForConn/);
  assert.match(page, /staleIgnored/);
});
check("r4 groq-translate logs status/ms/pair only, never text", () => {
  assert.match(translateRoute, /\[groq-translate\] status=/);
  assert.match(translateRoute, /pair=\$\{pair\}/);
  assert.doesNotMatch(translateRoute, /console\.log\([^)]*text/);
});
console.log(`simple-ente ${n} checks passed`);

await acheck("runtime registry + fallback chain reports serving provider, 429 not fallback", async () => {
  const reg = new RT.ProviderRegistry()
    .register({ id: "a" }).register({ id: "b" }).register({ id: "a" });
  assert.deepEqual(reg.ids(), ["b", "a"]); // re-register replaces + moves last
  const ok = await RT.runWithFallback([{ id: "bad" }, { id: "good" }],
    async (p) => { if (p.id === "bad") throw new TY.ProviderError(502, "down"); return "x"; });
  assert.equal(ok.providerId, "good");
  assert.deepEqual(ok.attempts, ["bad", "good"]);
  await assert.rejects(
    RT.runWithFallback([{ id: "q" }, { id: "next" }],
      async () => { throw new TY.ProviderError(429, "quota"); }),
    /quota/); // quota bubbles to caller queue, next provider untouched
  assert.deepEqual(RT.DEFAULT_RUNTIME_CONFIG.tts, ["groq-tts-en", "browser-tts"]);
});
check("notebook: add/dedupe/remove/parse/hint bounded", () => {
  let e = NB.addNotebookEntry([], "name", " Rakesh ", 1, "id1");
  e = NB.addNotebookEntry(e, "name", "rakesh", 2, "id2");
  assert.equal(e.length, 1);
  e = NB.addNotebookEntry(e, "term", "Toronto", 3, "id3");
  assert.deepEqual(NB.parseNotebook(NB.serializeNotebook(e)), e);
  assert.deepEqual(NB.parseNotebook("junk"), []);
  assert.deepEqual(NB.parseNotebook(null), []);
  const hint = NB.notebookContextHint(e);
  assert.match(hint[0], /Names \(keep exactly\): Rakesh/);
  assert.match(hint[0], /Terms \(keep exactly\): Toronto/);
  assert.ok(hint[0].length <= 500);
  assert.deepEqual(NB.notebookContextHint([]), []);
  assert.equal(NB.removeNotebookEntry(e, "id1").length, 1);
});
check("utterance states + correction replaces by id, dedupe by id not text", () => {
  const u = { id: "h-1-a", seq: 1, state: "provisional", heard: "hi",
    translated: "नमस्ते", from: "en", to: "hi", at: 1 };
  assert.equal(UT.transitionUtterance(u, "committed").state, "committed");
  assert.equal(UT.transitionUtterance(u, "played").state, "provisional"); // no skipping
  assert.equal(UT.canTransition("delivered", "played"), true);
  let rows = UT.applyUtterance([], { ...u, state: "delivered" });
  rows = UT.applyUtterance(rows, { ...u, state: "delivered" }); // same id = no-op
  assert.equal(rows.length, 1);
  // Genuine repeat (same text, new id) still rows.
  rows = UT.applyUtterance(rows, { ...u, id: "h-2-b", seq: 2, state: "delivered" });
  assert.equal(rows.length, 2);
  // Correction replaces h-2-b by id.
  rows = UT.applyUtterance(rows, { ...u, id: "h-3-c", seq: 3, heard: "hello",
    state: "delivered", replacesId: "h-2-b" });
  assert.deepEqual(rows.map((r) => r.id), ["h-1-a", "h-3-c"]);
  // SimpleRow applyClause mirrors id dedupe/replace.
  let sr = S.applyClause([], { seq: 1, id: "a", heard: "x", translated: "X", at: 1 });
  sr = S.applyClause(sr, { seq: 2, id: "b", heard: "y", translated: "Y", at: 2, replacesId: "a" });
  assert.deepEqual(sr.map((r) => r.id), ["b"]);
});
await acheck("eval seed: 24 core + 12 directed pairs, runner scores + rejects bad output", async () => {
  const doc = JSON.parse(readFileSync(join(ROOT, "eval/jtce-scenarios.json"), "utf8"));
  assert.equal(doc.core.length, 24);
  assert.equal(doc.pairs.length, 12);
  const pairKeys = doc.pairs.map((p) => `${p.from}>${p.to}`).sort();
  const langs = ["en", "hi", "gu", "te"];
  const want = langs.flatMap((a) => langs.filter((b) => b !== a).map((b) => `${a}>${b}`)).sort();
  assert.deepEqual(pairKeys, want);
  for (const pair of doc.pairs)
    assert.deepEqual(pair.samples.map((x) => x.category), ["negation", "numbers", "names"]);
  const ev = await import(join(ROOT, "scripts/jtce-eval.mjs"));
  const refs = Object.fromEntries(ev.flattenScenarios(doc).map((r) => [r.id, r.reference]));
  assert.equal(ev.scoreAll(doc, refs).passed, 60);
  const bad = { ...refs, "en>hi:negation": "I am going", "core-07-silence": "hello" };
  const scored = ev.scoreAll(doc, bad);
  assert.equal(scored.passed, 58);
});
console.log(`simple-ente+runtime ${n} checks passed (incl. above)`);
