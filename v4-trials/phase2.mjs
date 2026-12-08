#!/usr/bin/env node
/**
 * JusTalk V4 trials — Phase 2 context dialogue (Dec 8, 2026).
 * Runs the scripted 5-turn Hindi dialogue (p2-01..05, cross-turn
 * references: "usko" = the file/Rahul, "woh wala" = the budget
 * work, "kal wali baat" = yesterday's discussion) end to end
 * through the only pipeline reachable from this VM: Groq Whisper
 * STT + production translate chain on MAIN, with the rolling
 * "heard => translated" context the production client sends.
 * Scores (a) raw transcript vs reference, (b) translated output
 * vs reference translation, separately — so a translation miss
 * is never misread as an STT miss.
 * Writes v4-trials/results-phase2.json.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const AUDIO = join(DIR, "audio");
const MAIN = "https://bhashacall-one.vercel.app";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const manifest = JSON.parse(readFileSync(join(AUDIO, "manifest.json"), "utf-8"));
const turns = manifest.phase2;

async function stt(item) {
  const file = readFileSync(join(AUDIO, `${item.id}.webm`));
  const form = new FormData();
  form.append("file", new Blob([file], { type: "audio/webm;codecs=opus" }), "turn.webm");
  form.append("language", "auto");
  const t0 = Date.now();
  const res = await fetch(`${MAIN}/api/groq-transcribe`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(60000),
  });
  const body = await res.json().catch(() => null);
  return { http: res.status, ms: Date.now() - t0, text: body?.text ?? "", body };
}

async function translate(text, context) {
  const t0 = Date.now();
  const res = await fetch(`${MAIN}/api/groq-translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, from: "hi", to: "en", context }),
    signal: AbortSignal.timeout(60000),
  });
  const body = await res.json().catch(() => null);
  return { http: res.status, ms: Date.now() - t0, translated: body?.translated ?? "", via: body?.via, body };
}

async function main() {
  const out = { started: new Date().toISOString(), turns: [] };
  const context = [];
  for (const item of turns) {
    const s = await stt(item);
    await sleep(3000);
    const heard = (s.text ?? "").trim();
    const t = heard ? await translate(heard, context) : { http: 0, ms: 0, translated: "" };
    const line = {
      id: item.id,
      // manifest phase2: text = Hindi source, reference = English
      // reference translation.
      sourceText: item.text,
      referenceTranslation: item.reference,
      stt: s,
      translate: t,
    };
    out.turns.push(line);
    console.log(`${item.id} heard=${JSON.stringify(heard)} -> ${JSON.stringify(t.translated)} (${t.ms}ms via ${t.via})`);
    if (heard && t.translated) {
      context.push(`${heard.slice(0, 120)} => ${t.translated.slice(0, 120)}`);
      while (context.length > 2) context.shift();
    }
    await sleep(1200);
  }
  out.finished = new Date().toISOString();
  writeFileSync(join(DIR, "results-phase2.json"), JSON.stringify(out, null, 2));
  console.log("done");

  // Re-probe the one lost chain turn (tr-en-hi-05 code-switch
  // returned empty once) to check reproducibility.
  const probe = await translate("Kal meeting hai, please slides bhej do.", []);
  console.log(`re-probe tr-en-hi-05 input -> HTTP ${probe.http} ${JSON.stringify(probe.translated)} via ${probe.via}`);
  out.reprobeEnHi05 = probe;
  writeFileSync(join(DIR, "results-phase2.json"), JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
