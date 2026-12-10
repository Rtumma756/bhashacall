/**
 * QUALITY-BAR.md — Translation (never drop).
 * One test per item. Runs against production (the live project),
 * where the Groq + Gemini keys live. Burns ~11 Groq translate
 * calls + 1 TTS call + a couple of Live token mints per run —
 * inside the free quotas, but do not run it in a tight loop.
 * Dec 5: a 429 after the single retry reports the run
 * inconclusive ("model throttled"), never red — a rate limit is
 * not a translation regression.
 */
import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hasSpeechText } from "../lib/peer";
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
// Dec 5: a 429 after the retry is NOT a failure — it means an
// upstream model is throttled, and the run is inconclusive.
// test.skip() here reports "model throttled, inconclusive"
// instead of red, so a rate limit can never fail the suite.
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
  if (!res.ok && res.status === 429) {
    test.skip(true, "Upstream translation model throttled (429) — inconclusive, not a failure");
  }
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
  // Dec 10 (reference layout): Hear translation lives in Settings — open the sheet first.
  await host.getByTestId("settings-btn").click();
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
test("8. code-mixed speech auto-detects — any language in, the listener's language out", async () => {
  // Dec 3 live call (room e6e826-mx87355n-ol7y): translation
  // lagged on exactly this speech — Telugu, Hindi, and
  // code-mixed turns, including Hindi spoken in Telugu script.
  // The route must detect what was ACTUALLY spoken (from:"auto")
  // and translate it into the listener's chosen language —
  // never echo the original, never return an empty string.
  const probes: Array<{ text: string; to: string; keywords: string[] }> = [
    {
      // Telugu + English mix.
      text: "నాకు కావాలి అది, please send it by tomorrow evening",
      to: "en",
      keywords: ["tomorrow", "evening", "send"],
    },
    {
      // Hindi spoken in Telugu script, with English words — the
      // exact Dec 3 log line. ("What caption option is there,
      // in which the 'show what they said' option is there?")
      text: "క్యా ప్షన్ ఆప్షన్ హే, జిస్మే షో వాట్ దే సెడ్ ఆప్షన్ హే",
      to: "en",
      keywords: ["option", "caption", "show"],
    },
    {
      // The Dec 3 mixed turn: "If I speak in Telugu, will you
      // get it in English? If I speak in Hindi, will it come
      // directly in Hindi?"
      text: "ఉ నేను తెలుగులో మాట్లాడితే నీకు ఇంగ్లీష్ లో వస్తుందా? హిందీలో మాట్లాడితే హిందీ డైరెక్ట్ గా వస్తుందా?",
      to: "en",
      keywords: ["telugu", "english", "hindi"],
    },
    {
      // Hindi + numbers: digits must survive intact.
      text: "मुझे 2500 रुपये कल सुबह 10 बजे तक चाहिए",
      to: "en",
      keywords: ["2500", "rupees", "10"],
    },
    {
      // Telugu + numbers + an English word.
      text: "రేపు ఉదయం 9 గంటలకు meeting ఉంది, 15 నిమిషాలు late అవుతాను",
      to: "en",
      keywords: ["9", "15", "meeting", "late"],
    },
  ];
  for (const probe of probes) {
    const { translated, ms } = await groqTranslate({ from: "auto", to: probe.to, text: probe.text });
    // It must actually translate — never echo the original (the
    // Dec 3 "Hindi to Hindi"), never come back empty.
    expect(translated.trim().length).toBeGreaterThan(0);
    expect(translated.trim()).not.toBe(probe.text.trim());
    // Numbers survive intact (the Text-only floor).
    expect(digitGroups(translated)).toEqual(digitGroups(probe.text));
    // The meaning lands: at least one expected keyword, and the
    // output is in the target script (no source-script residue).
    const lower = translated.toLowerCase();
    expect(probe.keywords.some((k) => lower.includes(k.toLowerCase()))).toBe(true);
    expect(translated).not.toMatch(/[\u0900-\u097F\u0C00-\u0C7F\u0A80-\u0AFF]/);
    // Near-instant per turn (the bar is < 3 s p50 on the probe
    // set; a single auto-detect turn must not take > 10 s).
    expect(ms).toBeLessThan(10_000);
  }
});

// Test 9's direct calls get the same single retry as groqTranslate:
// the Groq free tier 429s occasionally when the suite runs
// back-to-back, and a single hiccup is not a translation
// regression — but if the retry also fails, the test fails.
// Dec 5: a 429 after the retry is inconclusive (throttled),
// never red — same rule as groqTranslate above.
async function groqTranslateRaw(body: Record<string, unknown>): Promise<Response> {
  let res = await fetch(`${BASE}/api/groq-translate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    await new Promise((r) => setTimeout(r, 2000));
    res = await fetch(`${BASE}/api/groq-translate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  if (!res.ok && res.status === 429) {
    test.skip(true, "Upstream translation model throttled (429) — inconclusive, not a failure");
  }
  return res;
}

test("9. a fragment translates with the conversation behind it, not in isolation", async () => {
  // Dec 3: "take the context and sentence along with the
  // meaning". A fragment like "give that to me" only resolves
  // against the turn before it — the route takes the last two
  // turns as context and must use them instead of guessing, and
  // must never repeat the context lines as the translation.
  const res = await groqTranslateRaw({
    text: "అది నాకు ఇవ్వండి",
    from: "auto",
    to: "en",
    context: ["నాకు 2500 రూపాయలు కావాలి => I need 2500 rupees"],
  });
  expect(res.ok).toBe(true);
  const translated = ((await res.json()) as { translated: string }).translated;
  const lower = translated.toLowerCase();
  // "Give that/it to me" — the referent comes from the context.
  expect(lower).toContain("give");
  expect(lower.includes("that") || lower.includes("it")).toBe(true);
  // The context itself is never the translation.
  expect(lower).not.toContain("2500");
  expect(lower).not.toContain("rupees");

  // Second fragment: "it got cancelled" against a meeting.
  const res2 = await groqTranslateRaw({
    text: "అది cancel అయింది",
    from: "auto",
    to: "en",
    context: ["నేను రేపు ఉదయం 9 గంటలకు meeting కి వెళ్తున్నాను => I am going to the meeting tomorrow morning at 9"],
  });
  expect(res2.ok).toBe(true);
  const translated2 = ((await res2.json()) as { translated: string }).translated;
  expect(translated2.toLowerCase()).toContain("cancel");
});

test("10. the deployed route reports which engine served the translation", async () => {
  // Dec 5: the route answers { translated, via } — via is
  // "groq", "ernie" or (Dec 6) "gemini", so a run can see which
  // layer of the fallback chain served the turn. This test proves
  // the deployed build carries the new chain code: an old build
  // answers without `via` and fails here. It does not force a
  // Groq failure (that would burn the fallback on purpose), so
  // a "groq" answer is the normal outcome and an "ernie" or
  // "gemini" answer is equally valid — either way the translation
  // must be real. Throttled is inconclusive, never red.
  const res = await groqTranslateRaw({
    text: "Good morning, how are you?",
    from: "en",
    to: "te",
  });
  expect(res.ok).toBe(true);
  const data = (await res.json()) as { translated?: string; via?: string };
  expect(typeof data.translated).toBe("string");
  expect(data.translated!.trim().length).toBeGreaterThan(0);
  expect(["groq", "ernie", "gemini"]).toContain(data.via);
});

test("11. Gemini transcribe leg answers live — the Dec 6 fallback (real key + real gemini-3.5-flash-lite)", async () => {
  // Dec 6: the outage was Groq Whisper 502ing, and transcribe is
  // a single point of failure — when Whisper dies, the translate
  // chain never runs. This test proves the Gemini transcribe
  // route (/api/gemini-transcribe) works on the live deployment
  // with the real key and the real model: a 1 s tone has no
  // speech, so the text comes back empty — the assertion is a
  // 200 with a text field, i.e. the route + key + model all
  // answer. A 503 here means the Gemini key is missing on the
  // deployment (the leg is dead) and fails. Throttled is
  // inconclusive, never red.
  const { readFile } = await import("node:fs/promises");
  const audio = await readFile(join(process.cwd(), "tests/fixtures/probe-tone.wav"));
  const form = new FormData();
  form.append("file", new Blob([audio], { type: "audio/wav" }), "probe-tone.wav");
  form.append("language", "auto");
  let res = await fetch(`${BASE}/api/gemini-transcribe`, { method: "POST", body: form });
  if (!res.ok && res.status !== 503) {
    await new Promise((r) => setTimeout(r, 2000));
    const form2 = new FormData();
    form2.append("file", new Blob([audio], { type: "audio/wav" }), "probe-tone.wav");
    form2.append("language", "auto");
    res = await fetch(`${BASE}/api/gemini-transcribe`, { method: "POST", body: form2 });
  }
  if (!res.ok && res.status === 429) {
    test.skip(true, "Gemini free tier throttled (429) — inconclusive, not a failure");
  }
  expect(res.ok).toBe(true);
  const data = (await res.json()) as { text?: unknown };
  expect(typeof data.text).toBe("string");
});

test("12. a no-speech turn answers with no letters — the app must never record it as a turn (Dec 6 UAT)", async () => {
  // Dec 6 UAT, room 6yec32: this 1 s tone is silence to the
  // transcribers — Groq answers " ." and Gemini "00" — and the
  // app recorded each as a turn ("English: ."). The routes are
  // unchanged (they report what the model said); the fix is the
  // app's hasSpeechText guard. This test pins the upstream
  // behaviour the guard depends on: the tone's text holds no
  // letters, so the guard drops it. If a provider ever returns
  // real words for this tone, the guard's premise is wrong and
  // this test goes red on purpose. A 429 is inconclusive, never
  // red (the free tier throttles); a 503 means the key is missing
  // and fails.
  const { readFile } = await import("node:fs/promises");
  const audio = await readFile(join(process.cwd(), "tests/fixtures/probe-tone.wav"));
  for (const route of ["groq-transcribe", "gemini-transcribe"]) {
    const form = new FormData();
    form.append("file", new Blob([audio], { type: "audio/wav" }), "probe-tone.wav");
    form.append("language", "auto");
    const res = await fetch(`${BASE}/api/${route}`, { method: "POST", body: form });
    if (!res.ok && res.status === 429) {
      test.skip(true, `${route} throttled (429) — inconclusive, not a failure`);
    }
    expect(res.ok).toBe(true);
    const data = (await res.json()) as { text?: unknown };
    expect(typeof data.text).toBe("string");
    expect(
      hasSpeechText(data.text as string),
      `${route} answered ${JSON.stringify(data.text)} — expected no letters`,
    ).toBe(false);
  }
});

