// Item-6 measurement for the Dec 10 guest-stall fix round:
// count the /api/v4/translate POSTs a normal two-phone call makes
// per minute (engine tail + rescue), at two paces — fast (a turn
// every 4 s) and normal (a turn every 8 s) — with a HEALTHY
// upstream (translate stubbed 200). The guard recalibration in
// lib/rate-limit.ts is set from these numbers, not guessed.
import { chromium } from "playwright";
import { writeFileSync } from "node:fs";

const BASE = process.env.BASE ?? "http://localhost:3000";
const results = { phases: {}, v4TranslatePosts: [] };

async function hook(page) { return page.evaluate(() => window.__BHASHACALL__); }

async function waitForHook(page, pred, timeoutMs = 30_000, label = "") {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try { last = await hook(page); if (last && pred(last)) return last; } catch {}
    await page.waitForTimeout(250);
  }
  throw new Error(`hook condition not met (${label}) in ${timeoutMs}ms; last=${JSON.stringify(last)}`);
}

async function installStubs(page) {
  await page.addInitScript(() => {
    try { window.localStorage.setItem("bhashacall-earphone-nudge-seen", "1"); } catch {}
    window.__BHASHACALL_TEST__ = { v4WatchdogMs: 60000, v4ConfirmDelayMs: 120000 };
    window.__CALL_V4_TEST__ = {
      connect: async (opts) => { opts.callbacks.onopen(); return { sendRealtimeInput: () => {}, close: () => {} }; },
    };
  });
  await page.route("**/api/v4-live-token", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ token: "stub-token" }) });
  });
  // HEALTHY upstream: translate succeeds fast.
  await page.route("**/api/v4/translate", async (route) => {
    results.v4TranslatePosts.push({ at: Date.now(), body: route.request().postData() ?? "" });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ translated: "हिन्दी अनुवाद", via: "groq-b", ms: 50 }) });
  });
  await page.route("**/api/groq-translate", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ translated: "हिन्दी अनुवाद", via: "groq" }) });
  });
  await page.route("**/api/v4/stt-openrouter", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ configured: true }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "stub" }) });
  });
  await page.route("**/api/groq-transcribe", async (route) => {
    await route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
  });
  await page.route("**/api/gemini-transcribe", async (route) => {
    await route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
  });
}

async function injectV4Turn(page, liveFinal) {
  await page.evaluate(async (finalText) => {
    const deadline = Date.now() + 15000;
    for (;;) {
      const session = window.__CALL_V4_SESSION__;
      if (session && session.debug?.().state === "listening") {
        const sr = 16000, n = sr * 2, pcm = new Float32Array(n);
        for (let i = 0; i < n; i++) pcm[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / sr);
        session.injectTestTurn(pcm, finalText);
        return;
      }
      if (Date.now() > deadline) throw new Error("__CALL_V4_SESSION__ never reached listening");
      await new Promise((r) => setTimeout(r, 100));
    }
  }, liveFinal);
}

async function dismissEarphone(page) {
  const modal = page.getByTestId("earphone-nudge-modal");
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    try {
      if ((await modal.count()) > 0 && (await modal.isVisible())) {
        await page.evaluate(() => {
          const btn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "Got it");
          btn?.click();
        });
        await modal.waitFor({ state: "hidden", timeout: 2000 }).catch(() => {});
        return;
      }
    } catch {}
    await page.waitForTimeout(300);
  }
}

async function openSettings(page) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="settings-btn"]');
      if (!btn) return false;
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return true;
    });
    if (!found) throw new Error("settings-btn not in the DOM");
    try { await page.getByTestId("settings-sheet").waitFor({ state: "visible", timeout: 2000 }); return; } catch {}
    await page.waitForTimeout(300);
  }
  throw new Error("settings sheet never opened after 3 dispatched toggles");
}

async function switchMode(page, mode) {
  await dismissEarphone(page);
  if (mode === "translated") {
    await openSettings(page);
    await page.getByTestId("voice-mode-translated").click();
    await page.getByTestId("settings-sheet").waitFor({ state: "hidden", timeout: 5000 });
  } else {
    await page.getByTestId(`voice-mode-${mode}`).click();
  }
  await waitForHook(page, (h) => h.voiceMode === mode, 10_000, `switch to ${mode}`);
  await dismissEarphone(page);
}

const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
try {
  const ctxA = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await installStubs(host);
  await installStubs(joiner);

  await host.goto(BASE + "/");
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 30_000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "").trim().toLowerCase();
  if (!code) throw new Error("no room code");
  console.log("room", code);

  await joiner.goto(`${BASE}/?room=${code}&hostLang=hi`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 30_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  await waitForHook(joiner, (h) => h.screen === "calling" && h.callState === "connected" && h.micTrackId !== null, 30_000, "joiner connected");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000, "host connected");
  console.log("CALL CONNECTED, room", code);

  await host.getByTestId("my-lang-btn").click();
  await host.getByRole("menuitem", { name: /Hindi/ }).click();
  await waitForHook(host, (h) => h.myLang === "hi", 5000, "host lang hindi");

  await host.getByTestId("mute-btn").click();
  await joiner.getByTestId("mute-btn").click();
  await host.waitForTimeout(1500);

  await switchMode(host, "translated");
  await waitForHook(host, (h) => h.engineAttempts[0] === "v4", 15_000, "host v4 first attempt");
  await waitForHook(host, (h) => h.peers[0]?.v4SttLeg === "live", 15_000, "host v4 leg live");
  console.log("host V4 session listening");

  // Phase A: fast pace — one guest turn every 4 s for 60 s (15 turns).
  // Phase B: normal pace — one guest turn every 8 s for 64 s (8 turns).
  const WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen"];
  for (const [phase, gapMs, turns] of [["fast-4s", 4000, 15], ["normal-8s", 8000, 8]]) {
    const before = results.v4TranslatePosts.length;
    const t0 = Date.now();
    for (let i = 0; i < turns; i++) {
      const sentence = `Rate probe ${phase} sentence number ${WORDS[i]}.`;
      await injectV4Turn(host, sentence);
      // Wait for the turn to complete (translation landed) before the next.
      await waitForHook(host, (h) => h.feedTurns.some((t) => t.heard === sentence && t.final), 15_000, `${phase} turn ${i + 1} complete`);
      const elapsed = Date.now() - t0;
      const waitMs = (i + 1) * gapMs - elapsed;
      if (waitMs > 0 && i < turns - 1) await host.waitForTimeout(waitMs);
    }
    // Let the window close at exactly gapMs * turns, then count.
    const windowMs = gapMs * turns;
    const remain = windowMs - (Date.now() - t0);
    if (remain > 0) await host.waitForTimeout(remain);
    const posts = results.v4TranslatePosts.length - before;
    const perMin = (posts / windowMs) * 60000;
    results.phases[phase] = { turns, windowMs, posts, postsPerMin: Math.round(perMin * 10) / 10 };
    console.log(`${phase}: ${turns} turns in ${windowMs}ms -> ${posts} v4/translate POSTs (${perMin.toFixed(1)}/min)`);
  }
} catch (e) {
  console.log("HARNESS ERROR", e);
} finally {
  await browser.close();
}
writeFileSync("v5-live-proof/probe-translate-rate.json", JSON.stringify(results, null, 2));
console.log("wrote v5-live-proof/probe-translate-rate.json");
