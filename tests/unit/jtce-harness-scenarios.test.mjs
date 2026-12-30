/** Track C harness wiring: same scenario JSON as
 * ~/workspace/jtce-harness-20261230/scenarios/core.json
 * (copied to tests/fixtures/jtce-harness-core.json), driven
 * through the REAL round-2 modules (SpeakerCapture,
 * ReceiverLedger, ContextEngine, SpeakerIntentRegistry).
 * Simulator/scenario evidence, NOT phone proof.
 * Budgets chosen (stricter compatible): caption ≤600 ms,
 * held p50 ≤1200 / p95 ≤1500 ms, voice ≤2000 ms,
 * hold min(15s, max(4s, 2.5+0.35/word, 0.4/word)) s. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-harness");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/jtce-vnext/speaker.ts", "lib/jtce-vnext/context-engine.ts",
  "lib/jtce-vnext/leg-pool.ts", "lib/jtce-vnext/envelope.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"],
  { cwd: ROOT, stdio: "pipe" });
const S = await import(join(outDir, "speaker.js"));
const C = await import(join(outDir, "context-engine.js"));
const P = await import(join(outDir, "leg-pool.js"));

const scenario = JSON.parse(readFileSync(
  join(ROOT, "tests/fixtures/jtce-harness-core.json"), "utf8"));
const GEN = "genharness1";
const participants = scenario.participants;
const langOf = Object.fromEntries(participants.map((p) => [p.id, p.lang]));

let passed = 0;
const results = [];
const lat = { caption: [], held: [], voice: [] };
const pct = (arr, q) => {
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};

for (const testCase of scenario.cases) {
  // Fresh room per case: one ledger+context per listener,
  // one capture per speaker, intent registry shared (room).
  const context = new C.ContextEngine(GEN);
  const intents = new S.SpeakerIntentRegistry();
  const ledgers = {};
  for (const p of participants) {
    ledgers[p.id] = new S.ReceiverLedger({
      generation: GEN, participantId: p.id, myLang: p.lang,
    });
  }
  let delivered = 0;
  const seqByUtterance = new Map();
  let seqCounter = 0;
  for (const ev of testCase.events) {
    lat.caption.push(ev.captionMs); lat.held.push(ev.heldMs); lat.voice.push(ev.voiceMs);
    if (!seqByUtterance.has(ev.utteranceId)) {
      seqByUtterance.set(ev.utteranceId, ++seqCounter);
    }
    const seq = seqByUtterance.get(ev.utteranceId);
    const speakerLang = langOf[ev.speaker];
    const targets = [...new Set(participants.map((p) => p.lang))]
      .filter((l) => l !== speakerLang);
    const capture = new S.SpeakerCapture({
      generation: GEN, participantId: ev.speaker, speakerLang,
      targetLangs: targets,
      transport: {
        broadcast: (env) => {
          for (const p of participants) {
            if (p.id === ev.speaker) continue;
            const v = ledgers[p.id].apply(env, ev.speaker, ev.speechEndMs + ev.heldMs);
            if (env.kind === "clause" && v.action === "commit") {
              ledgers[p.id].recordReceipt({
                v: 1, kind: "receipt", generation: GEN, from: p.id,
                utteranceId: env.id, clauseSeq: env.clauseSeq,
                rendered: true, voiced: true,
              });
            }
          }
        },
      },
      onLocalEnvelope: (env, sender) => {
        const v = ledgers[ev.speaker].apply(env, sender, ev.speechEndMs + ev.heldMs);
        if (env.kind === "clause" && (v.action === "commit")) delivered++;
      },
      asr: async () => ({
        text: ev.text, lang: speakerLang, confidence: 0.93, servedBy: "fixture-asr",
      }),
      translate: async ({ to, context: ctx }) => {
        let text = ev.translated;
        if (text.includes("{entity}")) {
          const joined = (ctx ?? []).join(" ");
          const name = joined.includes("కార్తీక్") ? "కార్తీక్" : "";
          text = text.replace("{entity}", name);
        }
        // Script-bearing fixture per target when needed.
        if (to === "hi" && !/[ऀ-ॿ]/.test(text)) text = "फिक्चर हिंदी";
        if (to === "te" && !/[ఀ-౿]/.test(text)) text = ev.translated;
        if (to === "en" && !/[A-Za-z]/.test(text)) text = "fixture english";
        return { text, servedBy: "fixture-mt" };
      },
      contextLines: () => context.lines(ev.speaker),
      echoCheck: (heard) => ev.genuineRepeat
        ? { suppress: false, reason: "genuine-repeat" }
        : intents.check({ text: heard, nowMs: ev.speechEndMs }),
      now: () => ev.speechEndMs + ev.heldMs,
    });
    const clause = {
      type: "clause", id: `${GEN}:${ev.speaker}:${seq}`, seq, clauseSeq: 0,
      onsetMs: ev.speechEndMs - ev.speechMs,
      clauseStartMs: ev.speechEndMs - ev.speechMs,
      clauseEndMs: ev.speechEndMs,
      audioStartMs: ev.speechEndMs - ev.speechMs - 300,
      reason: "pause",
      evidence: { voicedMs: ev.speechMs, meanRms: ev.rms, peakRms: ev.rms * 2 },
    };
    const result = await capture.handleClause(
      clause, null, { kind: "own-mic", participantId: ev.speaker });
    if (process.env.JTCE_DEBUG) console.log(testCase.name, ev.utteranceId, result.action, result.reason ?? "");
    if (result.action === "commit" && result.envelope) {
      context.append({
        utteranceId: result.envelope.id, speakerId: ev.speaker,
        speakerLang, heard: result.envelope.heard,
        translated: Object.values(result.envelope.translations)[0] ?? "",
        generation: GEN, status: "committed", atMs: ev.speechEndMs,
      });
      // Register played TTS intent for echo suppression.
      intents.register({
        v: 1, kind: "playback-intent", generation: GEN, from: "B",
        utteranceId: result.envelope.id, text: ev.text,
        lang: speakerLang, startsInMs: 0,
        estimatedDurationMs: 60000,
      }, ev.speechEndMs);
    }
  }
  const expect = testCase.expect;
  const notes = [];
  let ok = delivered === expect.delivered;
  if (!ok) notes.push(`delivered ${delivered} != ${expect.delivered}`);
  if (expect.contains) {
    const allText = participants.flatMap((p) =>
      participants.flatMap((q) => ledgers[p.id].boxLines(q.id)
        .map((l) => `${l.heard} ${l.text}`))).join(" ");
    for (const needle of expect.contains) {
      if (!allText.includes(needle)) { ok = false; notes.push(`missing ${needle}`); }
    }
  }
  if (expect.heldLte) {
    for (const ev of testCase.events) {
      if (ev.heldMs > expect.heldLte) { ok = false; notes.push("held budget"); }
    }
  }
  if (expect.ttsNoOverlap) {
    for (const p of participants) {
      const iv = ledgers[p.id].scheduler.intervals;
      for (let i = 1; i < iv.length; i++) {
        if (iv[i].startMs < iv[i - 1].endMs) { ok = false; notes.push("tts overlap"); }
      }
    }
  }
  if (expect.holdGteWords) {
    const text = testCase.events[0].translated;
    const words = text.trim().split(/\s+/).length;
    const hold = S.speakerReadingHoldMs(text);
    if (hold < Math.max(4000, words * 400)) { ok = false; notes.push(`hold ${hold}`); }
    if (hold > 15000) { ok = false; notes.push("hold cap"); }
  }
  if (expect.matrixPairs) {
    let pairs = 0;
    for (const p of participants) {
      for (const q of participants) {
        if (p.id === q.id) continue;
        if (ledgers[p.id].boxLines(q.id).length > 0) pairs++;
      }
    }
    if (pairs !== expect.matrixPairs) { ok = false; notes.push(`matrix ${pairs}`); }
  }
  results.push({ case: testCase.name, ok, delivered, notes });
  assert.ok(ok, `${testCase.name}: ${notes.join("; ")}`);
  passed++;
  console.log(`ok: harness ${testCase.name} delivered=${delivered}`);
}

// Budgets over scenario latencies (stricter compatible).
assert.ok(pct(lat.caption, 0.95) <= P.JTCE_BUDGETS.captionMs, "caption p95");
assert.ok(pct(lat.held, 0.5) <= P.JTCE_BUDGETS.heldP50Ms, "held p50");
assert.ok(pct(lat.held, 0.95) <= P.JTCE_BUDGETS.heldP95Ms, "held p95");
assert.ok(pct(lat.voice, 0.95) <= P.JTCE_BUDGETS.voiceMs, "voice p95");
passed++;
console.log(`ok: harness budgets captionP95=${pct(lat.caption, 0.95)} ` +
  `heldP50=${pct(lat.held, 0.5)} heldP95=${pct(lat.held, 0.95)} ` +
  `voiceP95=${pct(lat.voice, 0.95)}`);
console.log(`\n${passed} passed, 0 failed (${results.length} scenario cases)`);
