#!/usr/bin/env node
/**
 * JusTalk V5 Phase 3 (Worker B) — bench harness dry-run in STUBBED mode.
 *
 * Serves public/ locally, loads /v4-bench.html with a runbook scope,
 * and stubs every /api/v4-trial/* route in the browser: NO provider
 * calls, no network beyond localhost, no spend. Verifies the harness
 * plumbing end to end — plan counts per tier, scope params, pending
 * -audio skipped rows, raw WER alongside, nearest-rank/standard-median
 * conventions, bySource split, and LID evaluation (page LID vs the
 * same module in Node must agree exactly on reference-text rows).
 *
 * Usage:
 *   node v4-trials/bench-dryrun.mjs [scope-query] [port]
 *   e.g. node v4-trials/bench-dryrun.mjs "arms=B,D&skipMp4=1&skipPinned=1&skipArmDHi=1&skipLiveConv=1&skipArmDTe=1"
 *   (default is the T5 scope above.)
 *
 * Expected counts come from the runbook tier table
 * (v4-trials/RERUN-RUNBOOK-V5-PHASE3.md §2, verified by counting
 * buildPlan() against the files served from public/v4-audio).
 * Writes v4-trials/bench-dryrun-<tier>.json (evidence).
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import * as v5lid from "../public/v5-lid.js";

const DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(DIR, "..");
const QUERY = process.argv[2] ??
  "arms=B,D&skipMp4=1&skipPinned=1&skipArmDHi=1&skipLiveConv=1&skipArmDTe=1";
const PORT = Number(process.argv[3] ?? 8137);

// Expected recorded rows per tier (provider calls + 1 deepgram config
// row + 3 audio-pending skipped rows). Provider calls: FULL 224,
// T1 189, T2 185, T3 159, T4 155, T5 129.
const EXPECTED = {
  "arms=B,D": { tier: "FULL", calls: 224, rows: 228 },
  "arms=B,D&skipMp4=1": { tier: "T1 (C1)", calls: 189, rows: 193 },
  "arms=B,D&skipMp4=1&skipPinned=1": { tier: "T2 (C1+C2)", calls: 185, rows: 189 },
  "arms=B,D&skipMp4=1&skipPinned=1&skipArmDHi=1": { tier: "T3 (C1+C2+C3)", calls: 159, rows: 163 },
  "arms=B,D&skipMp4=1&skipPinned=1&skipArmDHi=1&skipLiveConv=1": { tier: "T4 (C1+C2+C3+C4)", calls: 155, rows: 159 },
  "arms=B,D&skipMp4=1&skipPinned=1&skipArmDHi=1&skipLiveConv=1&skipArmDTe=1": { tier: "T5 (C1+C2+C3+C4+C5)", calls: 129, rows: 133 },
};
const expected = EXPECTED[QUERY];
if (!expected) {
  console.error(`No expected counts for query "${QUERY}". Known scopes:`);
  for (const k of Object.keys(EXPECTED)) console.error(`  ${k}`);
  process.exit(2);
}

const failures = [];
function check(name, cond, detail = "") {
  console.log(`${cond ? "ok: " : "FAIL: "}${name}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures.push(name);
}

async function main() {
  const server = spawn("python3", ["-m", "http.server", String(PORT), "--bind", "127.0.0.1"],
    { cwd: join(ROOT, "public"), stdio: "ignore" });
  const stop = () => { try { server.kill(); } catch { /* already dead */ } };
  process.on("exit", stop);
  await new Promise((r) => setTimeout(r, 1200));

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.log("pageerror:", String(e).slice(0, 300)));
    // Stub every provider route: 0 provider calls, 0 spend.
    await page.route("**/api/v4-trial/config", (route) =>
      route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ groq: null, gemini: null, openrouter: "stub", deepgram: false }) }));
    await page.route("**/api/v4-trial/stt-openrouter", (route) =>
      route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ text: "hello world" }) }));
    await page.route("**/api/v4-trial/stt-gemini-live", (route) =>
      route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ finalText: "hello world", timeToFirstPartialMs: 120, audioEndToFinalMs: 210 }) }));
    await page.route("**/api/v4-trial/translate-arm", (route) =>
      route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ translated: "stub translation" }) }));

    const url = `http://127.0.0.1:${PORT}/v4-bench.html?${QUERY}`;
    console.log(`dry-run: ${url} (expecting tier ${expected.tier}, ${expected.calls} provider calls, ${expected.rows} rows)`);
    await page.goto(url, { waitUntil: "domcontentloaded" });
    // The page auto-runs on load. Wait for DONE (sleeps dominate:
    // ~1s per openrouter row, ~1.2s per translate row).
    await page.waitForFunction(
      () => document.getElementById("status")?.textContent?.startsWith("DONE"),
      undefined,
      { timeout: 600_000, polling: 2000 },
    );
    const status = await page.locator("#status").textContent();
    console.log("status:", status);

    const results = await page.evaluate(() => JSON.parse(document.getElementById("results-json").textContent));
    writeFileSync(join(DIR, `bench-dryrun-${expected.tier.split(" ")[0]}.json`), JSON.stringify(results, null, 2));

    const sttRows = results.stt ?? [];
    const trRows = results.translate ?? [];
    const providerCalls = sttRows.filter((r) => r.http === 200).length + trRows.filter((r) => r.http === 200).length;
    const recordedRows = sttRows.length + trRows.length;
    check("scope.tier matches runbook tier", results.scope?.tier === expected.tier, `got ${results.scope?.tier}`);
    check("scope.arms is B,D (Arm A skipped)", JSON.stringify(results.scope?.arms) === JSON.stringify(["B", "D"]));
    check("provider calls match tier count", providerCalls === expected.calls, `got ${providerCalls}, want ${expected.calls}`);
    check("recorded rows match tier count", recordedRows === expected.rows, `got ${recordedRows}, want ${expected.rows}`);
    check("status done", results.status === "done");
    check("3 audio-pending skipped rows, 0 calls",
      sttRows.filter((r) => r.skipped && r.reason === "audio_pending").length === 3);
    check("deepgram config row present",
      sttRows.some((r) => r.leg === "deepgram" && r.skipped));
    check("no Arm A rows", trRows.every((r) => r.arm !== "A"));
    check("new te↔en rows present",
      trRows.some((r) => r.item === "tr-te-en-01-plain") && trRows.some((r) => r.item === "tr-en-te-01-plain"));
    check("conversational + codeswitch STT rows present",
      sttRows.some((r) => r.item === "conv-hi-01") && sttRows.some((r) => r.item === "cs-hi-en-01"));
    check("summary conventions state nearest-rank + standard median",
      results.summary?.conventions?.p95?.includes("nearest-rank") &&
      results.summary?.conventions?.median?.includes("standard median"));
    check("summary has meanRawWer alongside meanWer",
      Object.values(results.summary?.stt ?? {}).some((v) => v.meanRawWer !== undefined));
    check("summary has bySource split",
      Object.keys(results.summary?.bySource ?? {}).some((k) => k.includes("synthetic-conversational")));
    check("LID block present with n=8", results.lid?.summary?.n === 8,
      `got n=${results.lid?.summary?.n} error=${results.lid?.error ?? "none"}`);

    // LID parity: page LID vs the same module in Node on the
    // reference-text rows (rows whose input is a stub transcript
    // cannot match Node — they are checked separately for shape only).
    if (results.lid?.rows?.length) {
      const manifest = await page.evaluate(() => fetch("v4-audio/manifest.json").then((r) => r.json()));
      for (const row of results.lid.rows) {
        const label = manifest.lid.find((l) => l.id === row.id);
        if (row.inputSource === "reference-text") {
          const nodePred = v5lid.tagStableSegment(label.text, { priorSegments: [] });
          const nodeScore = v5lid.scoreLid(nodePred, label.expectedSpans, label.switchWordIndices);
          check(`LID parity ${row.id} (reference-text input)`,
            Math.abs(row.perWordAccuracy - nodeScore.perWordAccuracy) < 0.001 &&
            row.switchesWithin1Word === nodeScore.switchesWithin1Word &&
            row.falseSwitches === nodeScore.falseSwitches,
            `page acc=${row.perWordAccuracy} node acc=${nodeScore.perWordAccuracy}`);
        } else {
          check(`LID shape ${row.id} (input: ${row.inputSource})`,
            Array.isArray(row.predictedSpans) && typeof row.elapsedMs === "number");
        }
      }
      const refRows = results.lid.rows.filter((r) => r.inputSource === "reference-text");
      console.log(`LID: ${refRows.length} reference-text rows, ` +
        `${results.lid.rows.length - refRows.length} transcript-input rows (stub transcripts — scores not meaningful here)`);
      console.log("LID summary:", JSON.stringify(results.lid.summary));
    }
  } finally {
    await browser.close();
    stop();
  }
  console.log(failures.length ? `\nDRY-RUN FAILED: ${failures.join("; ")}` : "\nDRY-RUN PASSED (stubbed legs — 0 provider calls, $0 spent)");
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
