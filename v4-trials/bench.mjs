#!/usr/bin/env node
/**
 * JusTalk V4 trials — Phase 1 offline bench harness (Dec 8, 2026).
 * Feeds the SAME recorded audio to each STT leg and the SAME
 * reference text to each translation arm, and logs per-call
 * results (transcript, latency, usage, errors) to
 * v4-trials/results-phase1.json. Scoring (WER/CER, latency
 * medians/p95) is done by score.mjs from that file.
 *
 * NETWORK CONSTRAINT (found Dec 8, ~00:47 EST): this VM's egress
 * proxy allows POST only to the allowlisted production host
 * (bhashacall-one.vercel.app). POST to the Preview deployment
 * (bhashacall-git-justalk-v4-trial-*.vercel.app) or any other
 * host hangs indefinitely (GET works everywhere; direct egress
 * does not exist). So:
 *   - groq + gemini STT legs run against MAIN (identical routes).
 *   - openrouter (F5), live (Transcribe Live), arms A/B/D run
 *     against PREVIEW — from this VM they hang. The harness
 *     probes each blocked leg ONCE (60 s timeout) to document
 *     the block, then skips the rest. Those legs must be probed
 *     from a POST-capable path (parent browser task) — see
 *     V4-TRIAL-REPORT.md § "owed".
 *   - "chain" is the production translate chain on MAIN
 *     (Groq gpt-oss -> ERNIE -> Gemini) — a reference point, not
 *     an arm.
 *
 * Usage: node bench.mjs [--legs groq,gemini,openrouter,live]
 *        [--arms A,B,D,chain] [--only a,b] [--skip-translate]
 *        [--skip-stt]
 *
 * Phase 3 (Dec 8, 2026, Worker B): the manifest now also carries
 * 26 te<->en translation rows, conversational + code-switch STT
 * rows, and a client-side `lid` section. This VM harness CANNOT run
 * the rerun (egress blocks POST to Preview) — the rerun is a
 * live-browser task, see v4-trials/RERUN-RUNBOOK-V5-PHASE3.md for
 * the exact procedure, scope tiers, and the balance-read-first rule.
 * This file's translate loop picks up the new te<->en rows
 * automatically (text-only); its STT loop skips audio-pending items.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const AUDIO = join(DIR, "audio");
const MAIN = "https://bhashacall-one.vercel.app";
const PREVIEW = "https://bhashacall-git-justalk-v4-trial-rtumma756.vercel.app";
const RESULTS = join(DIR, "results-phase1.json");
const FETCH_TIMEOUT_MS = 60000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "1"];
    }),
  );
  return {
    legs: (args.legs ?? "groq,gemini,openrouter,live").split(","),
    arms: (args.arms ?? "A,B,D,chain").split(","),
    only: args.only ? args.only.split(",") : null,
    skipTranslate: args["skip-translate"] === "1",
    skipStt: args["skip-stt"] === "1",
  };
}

const manifest = JSON.parse(readFileSync(join(AUDIO, "manifest.json"), "utf-8"));
const blockedLegs = new Set();

function postForm(base, path, file, filename, mime, extra = {}) {
  const form = new FormData();
  form.append("file", new Blob([file], { type: mime }), filename);
  form.append("language", "auto");
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return fetch(`${base}${path}`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

async function callLeg(leg, item, variant) {
  const t0 = Date.now();
  try {
    let res;
    if (leg === "groq") res = await postForm(MAIN, "/api/groq-transcribe", variant.file, "turn.webm", variant.mime);
    else if (leg === "gemini") res = await postForm(MAIN, "/api/gemini-transcribe", variant.file, "turn.webm", variant.mime);
    else if (leg === "openrouter") res = await postForm(PREVIEW, "/api/v4-trial/stt-openrouter", variant.file, "turn", variant.mime);
    else if (leg === "live") res = await postForm(PREVIEW, "/api/v4-trial/stt-gemini-live", variant.file, "turn.wav", variant.mime);
    const ms = Date.now() - t0;
    const body = await res.json().catch(() => null);
    return { leg, item: item.id, variant: variant.note, http: res.status, ms, body };
  } catch (e) {
    const timedOut = /timed out|aborted/i.test(String(e?.message ?? e));
    return {
      leg,
      item: item.id,
      variant: variant.note,
      http: 0,
      ms: Date.now() - t0,
      error: timedOut ? `timeout-${FETCH_TIMEOUT_MS / 1000}s` : String(e).slice(0, 200),
    };
  }
}

async function callArm(arm, item) {
  const t0 = Date.now();
  try {
    let res;
    if (arm === "chain") {
      res = await fetch(`${MAIN}/api/groq-translate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: item.text, from: item.from, to: item.to }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } else {
      res = await fetch(`${PREVIEW}/api/v4-trial/translate-arm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: item.text, from: item.from, to: item.to, arm }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    }
    const ms = Date.now() - t0;
    const body = await res.json().catch(() => null);
    return { arm, item: item.id, from: item.from, to: item.to, http: res.status, ms, body };
  } catch (e) {
    const timedOut = /timed out|aborted/i.test(String(e?.message ?? e));
    return {
      arm,
      item: item.id,
      from: item.from,
      to: item.to,
      http: 0,
      ms: Date.now() - t0,
      error: timedOut ? `timeout-${FETCH_TIMEOUT_MS / 1000}s` : String(e).slice(0, 200),
    };
  }
}

function variantsFor(item) {
  const base = item.file.replace(/\.wav$/, "");
  const out = [];
  const read = (name) => {
    const p = join(AUDIO, name);
    return existsSync(p) ? readFileSync(p) : null;
  };
  const webm = read(`${base}.webm`);
  const mp4 = read(`${base}.mp4`);
  const wav16 = read(`${base}-16k.wav`);
  const wav = read(`${base}.wav`);
  if (webm) out.push({ key: "webm", file: webm, mime: "audio/webm;codecs=opus", note: "webm/opus" });
  if (mp4) out.push({ key: "mp4", file: mp4, mime: "audio/mp4", note: "mp4/aac" });
  if (wav16) out.push({ key: "wav16", file: wav16, mime: "audio/wav", note: "wav-16k-pcm" });
  else if (wav) out.push({ key: "wav16", file: wav, mime: "audio/wav", note: "wav-source" });
  return out;
}

function show(r) {
  const b = r.body;
  const text = b?.text ?? b?.finalText ?? b?.translated ?? JSON.stringify(b ?? r.error);
  return `HTTP ${r.http} ${r.ms}ms ${String(text).slice(0, 120)}`;
}

async function main() {
  const opts = parseArgs();
  const results = existsSync(RESULTS)
    ? JSON.parse(readFileSync(RESULTS, "utf-8"))
    : { started: new Date().toISOString(), stt: [], translate: [] };
  const sttItems = manifest.stt.filter((i) => !opts.only || opts.only.includes(i.id));
  const silenceItems = manifest.silence.filter((i) => !opts.only || opts.only.includes(i.id));

  if (!opts.skipStt) {
    for (const item of [...sttItems, ...silenceItems]) {
      // Phase 3: audio-pending items (file null — no local te/gu TTS
      // voice) have no audio to send. Skip with an explicit log line,
      // 0 provider calls; the in-browser bench records one skipped
      // row per item instead. Never score them as passes.
      if (!item.file) {
        console.log(`${item.id}: audio pending, skip (0 calls)`);
        continue;
      }
      const variants = variantsFor(item);
      const webm = variants.find((v) => v.key === "webm");
      const mp4 = variants.find((v) => v.key === "mp4");
      const wav16 = variants.find((v) => v.key === "wav16");
      for (const leg of opts.legs) {
        if (blockedLegs.has(leg)) continue;
        if (leg === "gemini") {
          const done = results.stt.filter((r) => r.leg === "gemini" && r.http === 200).length;
          const limited = results.stt.some((r) => r.leg === "gemini" && r.http === 429);
          if (limited || done >= 16) {
            if (limited) console.log("gemini: stopping — 429 seen");
            continue;
          }
        }
        if (leg === "groq" || leg === "gemini") {
          if (!webm) { console.log(`${leg} ${item.id}: no webm, skip`); continue; }
          const r = await callLeg(leg, item, webm);
          results.stt.push(r);
          console.log(`${leg} ${item.id} webm -> ${show(r)}`);
          await sleep(leg === "groq" ? 3000 : 2000);
        } else if (leg === "openrouter") {
          for (const v of [webm, mp4].filter(Boolean)) {
            const r = await callLeg(leg, item, v);
            results.stt.push(r);
            console.log(`openrouter ${item.id} ${v.note} -> ${show(r)}`);
            if (r.http === 0) {
              console.log("openrouter: POST blocked from this VM (see header) — skipping remaining items");
              blockedLegs.add(leg);
              break;
            }
            await sleep(1000);
          }
        } else if (leg === "live") {
          if (!wav16) { console.log(`live ${item.id}: no wav16, skip`); continue; }
          const r = await callLeg(leg, item, wav16);
          results.stt.push(r);
          console.log(`live ${item.id} wav16 -> ${show(r)} ttft=${r.body?.timeToFirstPartialMs} end2final=${r.body?.audioEndToFinalMs}`);
          if (r.http === 0) {
            console.log("live: POST blocked from this VM (see header) — skipping remaining items");
            blockedLegs.add(leg);
          }
        }
      }
      writeFileSync(RESULTS, JSON.stringify(results, null, 2));
    }
  }

  if (!opts.skipTranslate) {
    for (const item of manifest.translation.filter((i) => !opts.only || opts.only.includes(i.id))) {
      for (const arm of opts.arms) {
        if (blockedLegs.has(`arm-${arm}`)) continue;
        const r = await callArm(arm, item);
        results.translate.push(r);
        console.log(`arm ${arm} ${item.id} ${item.from}->${item.to} -> ${show(r)}`);
        if (r.http === 0 && arm !== "chain") {
          console.log(`arm ${arm}: POST blocked from this VM — skipping remaining turns`);
          blockedLegs.add(`arm-${arm}`);
          continue;
        }
        await sleep(1200);
      }
      writeFileSync(RESULTS, JSON.stringify(results, null, 2));
    }
  }

  results.finished = new Date().toISOString();
  writeFileSync(RESULTS, JSON.stringify(results, null, 2));
  console.log(`done. stt calls: ${results.stt.length}, translate calls: ${results.translate.length}`);
  console.log(`blocked from this VM: ${[...blockedLegs].join(", ") || "none"}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
