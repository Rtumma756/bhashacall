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
  // H1: the pill names the serving engine too — never "V4"
  // while Gemini 4 serves.
  await expect(host.getByTestId("live-pill")).toHaveText("Listening via Gemini 4 Live Translate");
  // H2 determinism: I am speaking (local gate closed), remote
  // paused (fake tone would otherwise read as speech forever).
  await host.evaluate(() => {
    const w = window as unknown as {
      __BHASHACALL_TEST__?: { localSpeech?: boolean };
      __CALL_LIVE_SESSION__?: { testSetRemoteSpeechActive: (v: boolean | null) => void };
    };
    w.__BHASHACALL_TEST__ = { ...(w.__BHASHACALL_TEST__ ?? {}), localSpeech: true };
    w.__CALL_LIVE_SESSION__?.testSetRemoteSpeechActive(false);
  });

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

  const debugState = () =>
    host.evaluate(() => {
      const d = (window as unknown as { __CALL_LIVE_DEBUG__?: { streamGateHeld: boolean; playedTurns: number } })
        .__CALL_LIVE_DEBUG__;
      return { streamGateHeld: d?.streamGateHeld ?? null, playedTurns: d?.playedTurns ?? -1 };
    });
  // H2: audio arriving BEFORE any translated text is held —
  // display first, never voiced blind.
  await driveServer(host, {
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: "AAAA", mimeType: "audio/pcm;rate=24000" } }] },
    },
  });
  await expect.poll(async () => (await debugState()).streamGateHeld, { timeout: 10_000 }).toBe(true);
  expect((await debugState()).playedTurns).toBe(0);
  // Translated text displayed, but I am speaking: still held
  // (voice-over never over my voice).
  await driveServer(host, {
    usageMetadata: { totalTokenCount: 500 },
    serverContent: {
      inputTranscription: { text: "Good morning", finished: true },
      outputTranscription: { text: "శుభోదయం", finished: false },
    },
  });
  await host.waitForTimeout(700);
  expect((await debugState()).streamGateHeld).toBe(true);
  expect((await debugState()).playedTurns).toBe(0);
  // I stop speaking: gate opens, buffered voice releases.
  await host.evaluate(() => {
    (window as unknown as { __BHASHACALL_TEST__?: { localSpeech?: boolean } })
      .__BHASHACALL_TEST__!.localSpeech = false;
  });
  await expect.poll(async () => (await debugState()).playedTurns, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
  // Close the turn.
  await driveServer(host, {
    serverContent: {
      outputTranscription: { text: "", finished: true },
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

  // M1: GoAway co-bundled with content — the content is
  // processed (turn closes as its own row) BEFORE resumption,
  // never dropped with the frame.
  const connectsBefore = (await host.evaluate(() =>
    (window as unknown as { __G4_MOCK__?: { connects: unknown[] } }).__G4_MOCK__?.connects.length ?? 0,
  )) as number;
  await driveServer(host, {
    goAway: { timeLeft: "5s" },
    serverContent: {
      inputTranscription: { text: "Thank you", finished: true },
      outputTranscription: { text: "ధన్యవాదాలు", finished: true },
      turnComplete: true,
    },
  });
  const afterGoAway = await waitForHook(
    host,
    (h) =>
      h.gemini4.goAways >= 1 &&
      h.transcriptTurns.some((t) => t.heard === "Thank you" && t.translated === "ధన్యవాదాలు" && t.final === true),
    15_000,
  );
  // The two turns are separate rows (turnSeq advanced).
  expect(afterGoAway.transcriptTurns.filter((t) => t.final).length).toBeGreaterThanOrEqual(2);
  // Resumption reconnected (mock connect ran again).
  await expect
    .poll(
      async () =>
        host.evaluate(
          () =>
            (window as unknown as { __G4_MOCK__?: { connects: unknown[] } }).__G4_MOCK__
              ?.connects.length ?? 0,
        ),
      { timeout: 15_000 },
    )
    .toBeGreaterThan(connectsBefore);
});

test("G4-2. quota failure (429) falls back to speculative pipeline, honestly labelled", async ({ browser }) => {
  test.setTimeout(180_000);
  const [host] = await twoPage(browser);
  let mintCalls = 0;
  await host.route("**/api/gemini4-live-token", async (route) => {
    mintCalls++;
    if (mintCalls === 1) {
      await route.fulfill({
        status: 429,
        contentType: "application/json",
        body: JSON.stringify({ error: "rate_limited", reason: "free_tier_unavailable" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token: "stub-token", model: "gemini-4-live-translate" }),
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
  // M2: the bounded retry (15s) rechecks and redispatches
  // through routing — Gemini 4 recovers, exactly ONE session
  // connects (no duplicate), label flips back honestly.
  const recovered = await waitForHook(
    host,
    (h) =>
      h.engineAttempts.filter((e) => e === "gemini4").length >= 2 &&
      h.gemini4.sessionsStarted >= 1,
    45_000,
  );
  expect(recovered.gemini4.sessionsAttempted).toBeGreaterThanOrEqual(2);
  await expect(host.getByTestId("engine-label")).toContainText("Gemini 4 Live Translate (beta)");
  await expect(host.getByTestId("live-pill")).toHaveText("Listening via Gemini 4 Live Translate");
  const g4Connects = await host.evaluate(
    () =>
      (window as unknown as { __G4_MOCK__?: { connects: Array<{ model: string }> } })
        .__G4_MOCK__?.connects.filter((c) => c.model === "gemini-4-live-translate").length ?? 0,
  );
  expect(g4Connects).toBe(1);
});

test("G4-3. home disclosure: free-tier data use stated before any call", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByTestId("gemini4-disclosure-home")).toContainText(
    "may use call content to improve",
  );
  expect((await hook(page)).primaryEngine).toBe("gemini4");
});

test("G4-4. Read mode is speculative-first (no Gemini 4 session/token); Hear switches to Gemini 4", async ({ browser }) => {
  test.setTimeout(180_000);
  const [host] = await twoPage(browser);
  let gemini4Mints = 0;
  await host.route("**/api/gemini4-live-token", async (route) => {
    gemini4Mints++;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token: "stub-token", model: "gemini-4-live-translate" }),
    });
  });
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
  // Read translation: speculative pipeline first, Gemini 4 never
  // attempted, no token minted, label does not claim Gemini 4.
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  const readState = await waitForHook(
    host,
    (h) => h.voiceMode === "text" && h.engineAttempts.includes("v4"),
    30_000,
  );
  expect(readState.engineAttempts).not.toContain("gemini4");
  expect(gemini4Mints).toBe(0);
  await expect(host.getByTestId("engine-label")).toContainText("Backup engine");
  await expect(host.getByTestId("engine-label")).not.toContainText("Gemini 4 Live Translate (beta)");
  // Switch to Hear translation: engine changes to Gemini 4.
  await host.getByTestId("settings-btn").click();
  await host.getByTestId("voice-mode-translated").click();
  await dismissEarphone(host);
  await waitForHook(
    host,
    (h) => h.engineAttempts.includes("gemini4") && h.gemini4.sessionsStarted >= 1,
    30_000,
  );
  expect(gemini4Mints).toBeGreaterThanOrEqual(1);
  await expect(host.getByTestId("engine-label")).toContainText("Gemini 4 Live Translate (beta)");
  await expect(host.getByTestId("live-pill")).toHaveText("Listening via Gemini 4 Live Translate");
});
