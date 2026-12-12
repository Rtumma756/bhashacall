import { test, expect, type Page } from "@playwright/test";
import { createRoom, dismissEarphone, hook, joinRoom, waitForHook } from "./helpers";

/**
 * Gemini 4 Live Translate (Dec 12, 2026) — local project, mocked
 * WebSocket transport (__CALL_LIVE_TEST__.connect) + stubbed token
 * routes. NO provider calls, no quota: this proves wiring
 * (primary selection, model/config, transcript semantics,
 * fan-out sync, quota-failure fallback + honest label). Real
 * speech-to-speech proof is the Preview phone test.
 */

async function installMockLive(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __CALL_LIVE_TEST__?: unknown;
      __G4_MOCK__?: { connects: Array<{ model: string; config: Record<string, unknown> }>; callbacks: unknown };
    };
    w.__G4_MOCK__ = { connects: [], callbacks: null };
    w.__CALL_LIVE_TEST__ = {
      connect: async (opts: {
        model: string;
        config: Record<string, unknown>;
        callbacks: {
          onopen: () => void;
          onmessage: (msg: unknown) => void;
          onerror: (e: unknown) => void;
          onclose: (e?: unknown) => void;
        };
      }) => {
        w.__G4_MOCK__!.connects.push({ model: opts.model, config: opts.config });
        w.__G4_MOCK__!.callbacks = opts.callbacks;
        opts.callbacks.onopen();
        opts.callbacks.onmessage({ setupComplete: {} });
        return { sendRealtimeInput: () => {}, close: () => {} };
      },
    };
  });
}

async function driveServer(page: Page, msg: unknown): Promise<void> {
  await page.evaluate((m) => {
    const w = window as unknown as {
      __G4_MOCK__?: { callbacks: { onmessage: (x: unknown) => void } | null };
    };
    w.__G4_MOCK__?.callbacks?.onmessage(m);
  }, msg);
}

async function twoPage(browser: import("@playwright/test").Browser): Promise<[Page, Page]> {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await installMockLive(host);
  await installMockLive(joiner);
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  await waitForHook(joiner, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  return [host, joiner];
}

test("G4-1. Gemini 4 primary: model/config, disclosure, label, turn + fan-out sync, usage/GoAway", async ({ browser }) => {
  test.setTimeout(180_000);
  const [host] = await twoPage(browser);
  // Token route stubbed on both pages via route (installed after
  // load is fine — minting happens at mode switch).
  for (const page of [host]) {
    await page.route("**/api/gemini4-live-token", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ token: "stub-token", model: "gemini-4-live-translate" }),
      });
    });
  }
  await host.setViewportSize({ width: 390, height: 844 });
  await host.getByTestId("settings-btn").click();
  await host.getByTestId("voice-mode-translated").click();
  await dismissEarphone(host);
  const started = await waitForHook(
    host,
    (h) => h.engineAttempts[0] === "gemini4" && h.gemini4.sessionsStarted >= 1,
    20_000,
  );
  expect(started.primaryEngine).toBe("gemini4");
  await expect(host.getByTestId("engine-label")).toContainText("Gemini 4 Live Translate (beta)");

  const connects = await host.evaluate(() =>
    (window as unknown as { __G4_MOCK__?: { connects: Array<{ model: string; config: Record<string, unknown> }> } })
      .__G4_MOCK__?.connects ?? [],
  );
  expect(connects.length).toBeGreaterThanOrEqual(1);
  expect(connects[0].model).toBe("gemini-4-live-translate");
  expect(connects[0].config.translationConfig).toEqual({
    targetLanguageCode: "te",
    echoTargetLanguage: false,
  });

  // One full turn: heard final + translated final + audio chunk +
  // usage + turnComplete, all in server-message shapes.
  await driveServer(host, {
    usageMetadata: { totalTokenCount: 500 },
    serverContent: {
      inputTranscription: { text: "Good morning", finished: true },
      outputTranscription: { text: "శుభోదయం", finished: true },
      modelTurn: { parts: [{ inlineData: { data: "AAAA", mimeType: "audio/pcm;rate=24000" } }] },
      turnComplete: true,
    },
  });
  const state = await waitForHook(
    host,
    (h) => h.transcriptTurns.some((t) => t.heard === "Good morning" && t.translated === "శుభోదయం" && t.final === true),
    20_000,
  );
  expect(state.gemini4.totalTokensReported).toBe(500);
  // Fan-out/turn-sync was built for the speaker (dedup by turn id).
  expect(state.turnSyncSends.count).toBeGreaterThanOrEqual(1);
  expect(state.turnSyncSends.last?.turnId).toMatch(/^g4-/);

  // GoAway is counted (resumption path), not a failure.
  await driveServer(host, { goAway: { timeLeft: "5s" } });
  await waitForHook(host, (h) => h.gemini4.goAways >= 1, 10_000);
});

test("G4-2. quota failure (429) falls back to speculative pipeline, honestly labelled", async ({ browser }) => {
  test.setTimeout(180_000);
  const [host] = await twoPage(browser);
  await host.route("**/api/gemini4-live-token", async (route) => {
    await route.fulfill({
      status: 429,
      contentType: "application/json",
      body: JSON.stringify({ error: "rate_limited", reason: "free_tier_unavailable" }),
    });
  });
  // V4 fallback stubs (same shape as v4.spec).
  await host.addInitScript(() => {
    const w = window as unknown as { __CALL_V4_TEST__?: unknown };
    w.__CALL_V4_TEST__ = {
      connect: async (opts: { callbacks: { onopen: () => void } }) => {
        opts.callbacks.onopen();
        return { sendRealtimeInput: () => {}, close: () => {} };
      },
    };
  });
  await host.route("**/api/v4-live-token", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ token: "stub" }) });
  });
  for (const pattern of ["**/api/v4/stt-live", "**/api/v4/stt-openrouter", "**/api/v4/translate"]) {
    await host.route(pattern, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ configured: true }) });
        return;
      }
      await route.continue();
    });
  }
  await host.setViewportSize({ width: 390, height: 844 });
  await host.getByTestId("settings-btn").click();
  await host.getByTestId("voice-mode-translated").click();
  await dismissEarphone(host);
  const state = await waitForHook(
    host,
    (h) => h.engineAttempts[0] === "gemini4" && h.engineAttempts.includes("v4") && h.gemini4.sessionsFailed >= 1,
    30_000,
  );
  expect(state.gemini4.rateLimited).toBeGreaterThanOrEqual(1);
  await expect(host.getByTestId("engine-label")).toContainText("Backup engine");
  await expect(host.getByTestId("engine-label")).toContainText("Gemini 4 unavailable");
});

test("G4-3. home disclosure: free-tier data use stated before any call", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByTestId("gemini4-disclosure-home")).toContainText(
    "may use call content to improve",
  );
  expect((await hook(page)).primaryEngine).toBe("gemini4");
});
