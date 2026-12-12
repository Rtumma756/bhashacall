import { test, expect } from "@playwright/test";
import { hook, waitForHook } from "./helpers";

/**
 * Just Talk hero (Dec 12, 2026): cinematic home, searchable
 * 73-language Your/Their dropdowns (defaults English/Telugu),
 * non-core languages labelled Gemini Live Translate with a plain
 * note before Talk, Talk creates the call, and the joiner keeps
 * an independent language choice.
 */

test("hero home: nav, heading, panel defaults, no horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.getByTestId("justtalk-hero")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Just Talk" })).toBeVisible();
  await expect(page.getByText("Talk to anyone, in any language.")).toBeVisible();
  await expect(page.getByTestId("your-lang-btn")).toContainText("English");
  await expect(page.getByTestId("their-lang-btn")).toContainText("Telugu");
  await expect(page.getByTestId("create-btn")).toBeVisible();
  await expect(page.getByTestId("name-input")).toBeVisible();
  await expect(page.getByTestId("join-input")).toBeVisible();
  await expect(page.getByTestId("join-btn")).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await expect(page.getByTestId("your-lang-btn")).toContainText("English");
  await expect(page.getByTestId("their-lang-btn")).toContainText("Telugu");
  const overflowMobile = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflowMobile).toBeLessThanOrEqual(0);
});

test("search + select non-core on both sides, honest note, Talk creates", async ({ page }) => {
  await page.goto("/");
  // Your: French (non-core)
  await page.getByTestId("your-lang-btn").click();
  await page.getByTestId("your-lang-search").fill("fren");
  await expect(page.getByTestId("lang-fr")).toContainText("Gemini Live Translate");
  await page.getByTestId("lang-fr").click();
  await expect(page.getByTestId("your-lang-btn")).toContainText("French");
  // Their: Japanese (non-core)
  await page.getByTestId("their-lang-btn").click();
  await page.getByTestId("their-lang-search").fill("jap");
  await page.getByTestId("their-lang-ja").click();
  await expect(page.getByTestId("their-lang-btn")).toContainText("Japanese");
  // Plain note before Talk — never fake backup support.
  await expect(page.getByTestId("lang-engine-note")).toContainText(
    "run on Gemini Live Translate",
  );
  const h = await hook(page);
  expect(h.myLangCode).toBe("fr");
  expect(h.theirLangCode).toBe("ja");

  await page.getByTestId("create-btn").click();
  await page.getByTestId("room-code").waitFor({ timeout: 15_000 });
  await expect(page.getByTestId("call-link")).toContainText("hostLangCode=fr");
  await expect(page.getByTestId("call-link")).toContainText("guestLang=ja");
  await expect(page.getByTestId("justtalk-hero")).toHaveAttribute(
    "data-hero-state",
    "connecting",
  );
});

test("core pick keeps lang-* testids and shows no engine note", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("your-lang-btn").click();
  await page.getByTestId("your-lang-search").fill("hindi");
  await expect(page.getByTestId("lang-hi")).toContainText("All engines");
  await page.getByTestId("lang-hi").click();
  await expect(page.getByTestId("lang-engine-note")).toHaveCount(0);
  const h = await hook(page);
  expect(h.myLang).toBe("hi");
  expect(h.myLangCode).toBe("hi");
});

test("joiner: host language named, guest picks independently (non-core)", async ({ page }) => {
  await page.goto("/?room=abc123&hostLang=en&hostLangCode=fr&guestLang=ja");
  await page.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await expect(page.getByText("They speak French.")).toBeVisible();
  // Suggested guest language pre-selected, but the guest decides:
  await expect(page.getByTestId("joiner-more-lang-btn")).toContainText("Japanese");
  await page.getByTestId("joiner-more-lang-btn").click();
  await page.getByTestId("joiner-more-lang-search").fill("span");
  await page.getByTestId("joiner-more-lang-es").click();
  const h = await waitForHook(page, (x) => x.myLangCode === "es", 10_000);
  expect(h.myLangCode).toBe("es");
});

/**
 * QA fix round (Dec 12, NO-SHIP): non-core pair French host +
 * Spanish guest. Peer labels must name the real languages on
 * BOTH sides (cards + tiles + roster codes), the disclosure must
 * not claim backup cover for the 69, Read mode must run Gemini 4
 * with the real target (never the English-fallback speculative
 * pipeline), and a Gemini 4 failure must read paused/retrying —
 * never "Backup engine" when no backup started.
 */
test("non-core two-page: peer labels, disclosure, Read target, paused on failure", async ({ browser }) => {
  test.setTimeout(240_000);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  for (const page of [host, joiner]) {
    await page.addInitScript(() => {
      const w = window as unknown as {
        __CALL_LIVE_TEST__?: unknown;
        __G4_MOCK__?: { connects: Array<{ model: string; config: Record<string, unknown> }> };
      };
      w.__G4_MOCK__ = { connects: [] };
      w.__CALL_LIVE_TEST__ = {
        connect: async (opts: {
          model: string;
          config: Record<string, unknown>;
          callbacks: {
            onopen: () => void;
            onmessage: (m: unknown) => void;
            onerror: (e: unknown) => void;
            onclose: (e?: unknown) => void;
          };
        }) => {
          w.__G4_MOCK__!.connects.push({ model: opts.model, config: opts.config });
          opts.callbacks.onopen();
          opts.callbacks.onmessage({ setupComplete: {} });
          return { sendRealtimeInput: () => {}, close: () => {} };
        },
      };
    });
  }
  // Host token route: first mint succeeds (Read session), the
  // next fails 429 so the failure label can be proven paused.
  let hostMints = 0;
  await host.route("**/api/gemini4-live-token", async (route) => {
    hostMints++;
    if (hostMints === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ token: "stub-token", model: "gemini-4-live-translate" }),
      });
      return;
    }
    await route.fulfill({
      status: 429,
      contentType: "application/json",
      body: JSON.stringify({ error: "rate_limited", reason: "free_tier_unavailable" }),
    });
  });
  await joiner.route("**/api/gemini4-live-token", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token: "stub-token", model: "gemini-4-live-translate" }),
    });
  });

  // Host picks French (Your) + Spanish (Their), reads the honest
  // note + disclosure, taps Talk.
  await host.setViewportSize({ width: 390, height: 844 });
  await host.goto("/");
  await host.getByTestId("your-lang-btn").click();
  await host.getByTestId("your-lang-search").fill("fren");
  await host.getByTestId("lang-fr").click();
  await host.getByTestId("their-lang-btn").click();
  await host.getByTestId("their-lang-search").fill("span");
  await host.getByTestId("their-lang-es").click();
  await expect(host.getByTestId("lang-engine-note")).toContainText("pauses and retries");
  await expect(host.getByTestId("lang-engine-note")).toContainText(
    "Read translation captions run on Gemini too",
  );
  await expect(host.getByTestId("gemini4-disclosure-home")).toContainText(
    "other languages pause and retry",
  );
  await expect(host.getByTestId("gemini4-disclosure-home")).not.toContainText(
    "JusTalk switches to the backup engine automatically",
  );
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "")
    .trim()
    .toLowerCase();
  const link = (await host.getByTestId("call-link").textContent()) ?? "";
  expect(link).toContain("hostLangCode=fr");

  // Guest independently picks Spanish from the real link shape.
  await joiner.setViewportSize({ width: 390, height: 844 });
  await joiner.goto(`/?room=${code}&hostLang=en&hostLangCode=fr&guestLang=es`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await expect(joiner.getByText("They speak French.")).toBeVisible();
  await expect(joiner.getByTestId("joiner-lang-note")).toContainText("pauses and retries");
  await joiner.getByTestId("joiner-more-lang-btn").click();
  await joiner.getByTestId("joiner-more-lang-search").fill("span");
  await joiner.getByTestId("joiner-more-lang-es").click();

  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  await waitForHook(joiner, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);

  // HIGH: peer labels name the REAL language on both sides —
  // cards, tiles, and the roster codes behind them.
  await expect(host.getByTestId("lang-card-peer")).toContainText("Spanish");
  await expect(host.getByTestId("lang-card-peer")).not.toContainText("English");
  await expect(host.getByTestId("lang-card-mine")).toContainText("French");
  await expect(joiner.getByTestId("lang-card-peer")).toContainText("French");
  await expect(joiner.getByTestId("lang-card-peer")).not.toContainText("English");
  await expect(joiner.getByTestId("lang-card-mine")).toContainText("Spanish");
  await expect(host.getByTestId("conference-stage")).toContainText("Spanish");
  await expect(host.getByTestId("conference-stage")).not.toContainText("English");
  await expect(joiner.getByTestId("conference-stage")).toContainText("French");
  await expect(joiner.getByTestId("conference-stage")).not.toContainText("English");
  for (const page of [host, joiner]) {
    const h = await waitForHook(
      page,
      (x) =>
        x.conference.participants.some((p) => p.langCode === "fr") &&
        x.conference.participants.some((p) => p.langCode === "es"),
      20_000,
    );
    expect(h.conference.participants.map((p) => p.langCode).sort()).toEqual(["es", "fr"]);
  }

  // MEDIUM (Read): switching to Read runs Gemini 4 with the real
  // French target on the host — no speculative/English fallback,
  // no voice-over in Read mode.
  const { dismissEarphone } = await import("./helpers");
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  const readState = await waitForHook(
    host,
    (h) => h.voiceMode === "text" && h.gemini4.sessionsStarted >= 1,
    30_000,
  );
  expect(readState.engineAttempts).toContain("gemini4");
  expect(readState.engineAttempts).not.toContain("v4");
  await expect(host.getByTestId("engine-label")).toContainText("Gemini 4 Live Translate");
  await expect(host.getByTestId("engine-label")).not.toContainText("Backup engine");
  await expect(host.getByTestId("mode-description")).toContainText(
    "no backup engine for these languages",
  );
  const connects = await host.evaluate(
    () =>
      (window as unknown as { __G4_MOCK__?: { connects: Array<{ config: Record<string, unknown> }> } })
        .__G4_MOCK__?.connects ?? [],
  );
  expect(connects.length).toBeGreaterThanOrEqual(1);
  expect(connects[connects.length - 1].config.translationConfig).toEqual({
    targetLanguageCode: "fr",
    echoTargetLanguage: false,
  });
  const speak = await host.evaluate(
    () =>
      (window as unknown as { __CALL_LIVE_DEBUG__?: { speakTranslation: boolean } })
        .__CALL_LIVE_DEBUG__?.speakTranslation,
  );
  expect(speak).toBe(false);

  // MEDIUM (failure honesty): leave Read for a voice mode; the
  // next Gemini 4 mint 429s. No backup starts for this pair, so
  // the label must say paused/retrying, never Backup engine.
  await host.getByTestId("settings-btn").click();
  await host.getByTestId("voice-mode-translated").click();
  await dismissEarphone(host);
  const failed = await waitForHook(
    host,
    (h) => h.gemini4.sessionsFailed >= 1 && h.engineUi === "paused",
    30_000,
  );
  expect(failed.engineAttempts).not.toContain("v4");
  await expect(host.getByTestId("engine-label")).toContainText("Translation paused");
  await expect(host.getByTestId("engine-label")).toContainText("retrying Gemini Live Translate");
  await expect(host.getByTestId("engine-label")).not.toContainText("Backup engine:");
  // Re-QA residual (Dec 12): the live-status pill directly above
  // the engine label must agree with it — paused/retrying, never
  // "Translation via fallback" when no backup was started. The
  // per-peer state behind the pill is `paused`, not `failed-over`.
  await expect(host.getByTestId("live-pill")).toHaveText("Translation paused — retrying");
  await expect(host.getByTestId("live-pill")).not.toContainText("fallback");
  expect(
    Object.values(failed.v5.translationStates).some((s) => s.state === "paused"),
  ).toBe(true);
  expect(
    Object.values(failed.v5.translationStates).some((s) => s.state === "failed-over"),
  ).toBe(false);
  await ctxA.close();
  await ctxB.close();
});
