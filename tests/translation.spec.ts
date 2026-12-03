/**
 * QUALITY-BAR.md — Translation (never drop).
 * One test per item. Runs against production (the live project),
 * where the Groq + Gemini keys live. Burns ~10 Groq translate
 * calls + 1 TTS call + a couple of Live token mints per run —
 * inside the free quotas, but do not run it in a tight loop.
 */
import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRoom, joinRoom, hook, waitForHook, readRepoFile, digitGroups } from "./helpers";

const BASE = "https://bhashacall-one.vercel.app";

type ProbeTurn = { from: string; to: string; text: string };
type BaselineTurn = ProbeTurn & { translated: string | null; error?: string };

async function loadProbes(): Promise<{ turns: ProbeTurn[]; baseline: BaselineTurn[] }> {
  const turns = JSON.parse(
    await readFile(join(process.cwd(), "tests/fixtures/probe-turns.json"), "utf-8"),
  ) as ProbeTurn[];
  const baseline = JSON.parse(
    await readFile(join(process.cwd(), "tests/fixtures/groq-baseline.json"), "utf-8"),
  ) as BaselineTurn[];
  return { turns, baseline };
}

// Node fetch, not Playwright's request fixture: the VM's proxy
// breaks Playwright's TLS stack to production (EPROTO "wrong
// version number"), while node fetch / curl go through fine.
// One retry on a non-ok response: the Groq free tier 429s
// occasionally when the suite runs back-to-back, and a single
// hiccup is not a translation regression — but if the retry
// also fails, the test fails (a genuinely-down Groq still
// goes red).
async function groqTranslate(turn: ProbeTurn): Promise<{ translated: string; ms: number }> {
  const start = Date.now();
  let res = await fetch(`${BASE}/api/groq-translate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(turn),
  });
  if (!res.ok) {
    await new Promise((r) => setTimeout(r, 2000));
    res = await fetch(`${BASE}/api/groq-translate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(turn),
    });
  }
  const ms = Date.now() - start;
  expect(res.ok).toBe(true);
  const translated = ((await res.json()) as { translated: string }).translated;
  return { translated, ms };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

test("1. near-instant text translation — probe p50 < 3s, p95 < 6s", async () => {
  const { turns } = await loadProbes();
  const latencies: number[] = [];
  for (const turn of turns) {
    const { ms } = await groqTranslate(turn);
    latencies.push(ms);
  }
  latencies.sort((a, b) => a - b);
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  expect(p50).toBeLessThan(3000);
  expect(p95).toBeLessThan(6000);
  // The voice-over cannot wait forever in 1:1 spoken modes (the
  // Dec 3 call's voice-overs waited 21–63 s): the 5 s cap is set
  // for Translated + Moderated, and the missed-turn catch-up
  // exists for restarts/failures.
  const src = await readRepoFile("app/page.tsx");
  expect(src).toMatch(/mode === "translated" \|\| mode === "moderated" \? GROUP_MAX_QUEUE_WAIT_MS/);
  expect(src).toContain("catchUpPendingTurns");
  expect(src).toContain("setMaxQueueWaitNeedsLocalQuiet(!group)");
});

test("2. meaning-based translation, always — every path carries the instruction", async ({
  request,
}) => {
  // Live path: the session instruction is meaning-first.
  const pageSrc = await readRepoFile("app/page.tsx");
  expect(pageSrc).toContain("Translate the meaning, not just the words");
  // Groq path: the route prompt is meaning-first — it explicitly
  // forbids word-for-word ("not word-for-word" IS the instruction).
  const groqSrc = await readRepoFile("app/api/groq-translate/route.ts");
  expect(groqSrc).toMatch(/meaning/i);
  expect(groqSrc).toMatch(/not word-for-word/i);
  // Web Speech path: Groq (meaning-first) is tried FIRST;
  // MyMemory (no instruction, tiny quota) is only the fallback.
  // Compare the CALL sites, not the identifier: MYMEMORY_URL is
  // a const defined near the top of the file, so a bare indexOf
  // finds its definition, not its (later) fallback use.
  const wsSrc = await readRepoFile("lib/call-webspeech.ts");
  const groqCall = wsSrc.indexOf('"/api/groq-translate"');
  const myMemoryCall = wsSrc.indexOf("MYMEMORY_URL}?${params");
  expect(groqCall).toBeGreaterThan(-1);
  expect(myMemoryCall).toBeGreaterThan(-1);
  expect(groqCall).toBeLessThan(myMemoryCall);
  // And on real turns: the greeting renders as the natural
  // greeting, not a literal word gloss.
  const { translated } = await groqTranslate({
    from: "en",
    to: "te",
    text: "Good morning, how are you?",
  });
  expect(translated).toContain("శుభోదయం");
});

test("3. Text-only translation quality is the floor — same probes, no regression", async ({
  request,
}) => {
  const { turns, baseline } = await loadProbes();
  expect(baseline.length).toBe(turns.length);
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const { translated } = await groqTranslate(turn);
    // Non-empty, and actually translated (not the source echoed).
    expect(translated.trim().length).toBeGreaterThan(0);
    expect(translated.trim()).not.toBe(turn.text.trim());
    // Numbers intact (the Dec 3 review's floor).
    for (const digits of digitGroups(turn.text)) {
      expect(translated).toContain(digits);
    }
    // No hallucination: the output is the same order of size as
    // the input, not a paragraph from nothing.
    expect(translated.length).toBeGreaterThan(turn.text.length * 0.3);
    expect(translated.length).toBeLessThan(turn.text.length * 3);
    // No regression vs the committed baseline: the same numbers
    // the baseline carried must still be there.
    const base = baseline[i]?.translated ?? "";
    for (const digits of digitGroups(base)) {
      expect(translated).toContain(digits);
    }
  }
  // Code-mixed Hinglish translates (it is not returned unchanged).
  const mixed = await groqTranslate({
    from: "en",
    to: "te",
    text: "I was thinking we should book the tickets today itself, yaar, otherwise price will go up",
  });
  expect(mixed.translated).not.toContain("yaar, otherwise price will go up");
  expect(/[\u0c00-\u0c7f]/.test(mixed.translated)).toBe(true);
});

// SKIPPED in the VM, by design: a production two-page call needs
// WebSocket signaling to the PeerJS public cloud, and the VM's
// egress proxy blocks those tunnels (503 "tunnel via proxy server
// failed") — so the call can never connect here. It runs on a real
// network (his two-phone test), where signaling works; the body
// below is kept as that manual procedure. The Live token mint
// itself is verified separately (production /api/live-token
// answers 200 in ~0.7–0.9 s, measured by curl in the round).
test.skip("4. translation works end to end — Live session starts on a real call (phone proof is manual)", async ({
  browser,
}) => {
  // Automated core: a two-phone-shaped call on production, switched
  // to Hear translation, starts a Live session that stays up.
  // The real proof — a translated turn heard on his phone — is
  // still his two-phone test (the VM's fake mic makes a tone, not
  // speech, so no turn ever completes here).
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);
  await host.getByTestId("voice-mode-translated").click();
  // The session starts and does not fail outright (no-key /
  // rate-limited would surface as liveFailed).
  const live = await waitForHook(
    host,
    (h) => h.liveState === "listening" || h.liveState === "speaking" || h.liveState === "connecting",
    30_000,
  );
  expect(live.liveFailed ?? null).toBeNull();
  const kinds = Object.values(live.translatorKinds ?? {});
  expect(kinds.some((k) => k === "live" || k === "groq")).toBe(true);
  await ctxA.close();
  await ctxB.close();
});

test("5. meaning and essence — complete natural sentences, streaming captions wired", async ({
  request,
}) => {
  const { turns } = await loadProbes();
  for (const turn of turns) {
    const { translated } = await groqTranslate(turn);
    // A complete sentence, not a choppy fragment: multi-word
    // input gets a multi-word translation.
    if (turn.text.trim().split(/\s+/).length >= 4) {
      expect(translated.trim().split(/\s+/).length).toBeGreaterThanOrEqual(2);
    }
  }
  // Streaming captions stream per partial turn (not only on
  // final): the interim path updates the turn and the caption
  // carries a streaming indicator while it is open.
  const src = await readRepoFile("app/page.tsx");
  expect(src).toContain("caption-streaming-indicator");
  expect(src).toMatch(/translatedFinal: isFinal === true/);
});

test("6. voice pick is quick — warm-up wired, pick instant (see unit test)", async ({ page }) => {
  // Source: the voice list is warmed at app start AND on the
  // Create/Join gestures (what unlocks loading on iOS), and every
  // speak path picks from the warmed cache instead of racing
  // getVoices() at speak time.
  const pageSrc = await readRepoFile("app/page.tsx");
  expect(pageSrc).toContain("warmUpVoices()");
  expect(pageSrc.match(/warmUpVoices\(\)/g)?.length).toBeGreaterThanOrEqual(3);
  const wsSrc = await readRepoFile("lib/call-webspeech.ts");
  expect(wsSrc).toContain("pickVoiceForLang");
  expect(wsSrc).not.toContain("synth.getVoices()");
  // Live: speechSynthesis exists and the list is readable without
  // throwing (headless Chromium may ship no voices — the pick
  // itself is proven by the node unit test). The browser check
  // runs against the LOCAL dev server, not production: the VM's
  // proxy blocks the browser's TLS to production (tunnel
  // failure), and the app code under test is identical.
  await page.goto("http://localhost:3000/");
  const voices = await page.evaluate(() => {
    try {
      return window.speechSynthesis ? window.speechSynthesis.getVoices().length : -1;
    } catch {
      return -2;
    }
  });
  expect(voices).toBeGreaterThanOrEqual(0);
});

test("7. TTS is clean — Orpheus WAV, no clipping, not silent", async () => {
  const res = await fetch(`${BASE}/api/groq-tts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Hello, how are you?", lang: "en" }),
  });
  expect(res.ok).toBe(true);
  expect(res.headers.get("content-type") ?? "").toContain("audio/wav");
  const buf = Buffer.from(await res.arrayBuffer());
  expect(buf.length).toBeGreaterThan(1000);
  // Parse the WAV (16-bit PCM) and measure peak / RMS in dBFS.
  // Dec 3 review: peak −1.3 dBFS, RMS −16 dB. The gate: no
  // clipping (peak <= −0.5 dBFS) and clearly audible (RMS > −35).
  const dataIdx = buf.indexOf(Buffer.from("data"));
  expect(dataIdx).toBeGreaterThan(0);
  const pcm = buf.subarray(dataIdx + 8);
  const n = Math.floor(pcm.length / 2);
  expect(n).toBeGreaterThan(1000);
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2) / 32768;
    peak = Math.max(peak, Math.abs(v));
    sumSq += v * v;
  }
  const peakDb = 20 * Math.log10(Math.max(peak, 1e-9));
  const rmsDb = 20 * Math.log10(Math.max(Math.sqrt(sumSq / n), 1e-9));
  expect(peakDb).toBeLessThanOrEqual(-0.5);
  expect(rmsDb).toBeGreaterThan(-35);
});
