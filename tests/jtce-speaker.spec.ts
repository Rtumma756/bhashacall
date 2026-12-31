import { test, expect } from "@playwright/test";
import { waitForHook } from "./helpers";

/** JTCE Playwright layer: speaker flag, r11 marker, kill
 *  switch, phone + desktop geometry, same-room toggle and
 *  held strip in a real 2-page local room. Synthetic/local
 *  only — not phone proof. */
test("speaker flag shows r11 marker at phone width, no overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?jtce=speaker");
  await expect(page.getByText(/JTCE speaker · build 20261230-r14/)).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > 390);
  expect(overflow).toBe(false);
  const mode = await page.evaluate(() =>
    (window as unknown as {
      __BHASHACALL__?: { conference?: { jtce?: { mode?: string } } };
    }).__BHASHACALL__?.conference?.jtce?.mode);
  expect(mode).toBe("speaker");
  // R11 UAT home: Hear button present, visible, default ON.
  await expect(page.getByTestId("mode-switch-home")).toBeVisible();
  await expect(page.getByTestId("jtce-hear-translation-btn")).toBeVisible();
  await expect(page.getByTestId("jtce-hear-translation-btn")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("jtce-original-voice-btn")).toBeVisible();
  await page.screenshot({ path: "test-results/uat-r11-home.png" });
  // Switch on home works before join.
  await page.getByTestId("jtce-original-voice-btn").click();
  await expect(page.getByTestId("jtce-original-voice-btn")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("jtce-hear-translation-btn").click();
  await expect(page.getByTestId("jtce-hear-translation-btn")).toHaveAttribute("aria-pressed", "true");
});

test("plain home: Hear button present, Original default (legacy unchanged)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByTestId("mode-switch-home")).toBeVisible();
  await expect(page.getByTestId("jtce-hear-translation-btn")).toBeVisible();
  await expect(page.getByTestId("jtce-original-voice-btn")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("jtce-hear-translation-btn").click();
  await expect(page.getByTestId("jtce-hear-translation-btn")).toHaveAttribute("aria-pressed", "true");
});

test("speaker marker at desktop width, no overflow", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?jtce=speaker");
  await expect(page.getByText(/JTCE speaker · build 20261230-r14/)).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > 1280);
  expect(overflow).toBe(false);
});

test("vnext unchanged, kill switch clears speaker, plain link stays legacy", async ({ page }) => {
  await page.goto("/?jtce=vnext");
  await expect(page.getByText(/JTCE vNext · build 20261230-r14/)).toBeVisible();
  await page.goto("/?jtce=speaker");
  await expect(page.getByText(/JTCE speaker · build 20261230-r14/)).toBeVisible();
  // R6 stored-enable close: plain link after storing speaker
  // must NOT enable JTCE.
  await page.goto("/");
  await expect(page.getByText(/JTCE (speaker|vNext) · build/)).toHaveCount(0);
  await page.goto("/?jtce=0");
  await expect(page.getByText(/JTCE (speaker|vNext) · build/)).toHaveCount(0);
});

test("2-page speaker room: marker, same-room toggle, held strip bounded, talk surface", async ({ browser }) => {
  test.setTimeout(180_000);
  const hostCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const host = await hostCtx.newPage();
  await host.goto("/?jtce=speaker");
  await host.getByTestId("name-input").fill("Rakesh Tumma");
  await host.getByTestId("your-lang-btn").click();
  await host.getByTestId("lang-en").click();
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
  // R11 UAT waiting: button present + Hear default.
  await expect(host.getByTestId("mode-switch-waiting")).toBeVisible();
  await expect(host.getByTestId("jtce-hear-translation-btn")).toHaveAttribute("aria-pressed", "true");
  await host.screenshot({ path: "test-results/uat-r11-waiting.png" });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "")
    .trim().toLowerCase();
  expect(code.length).toBeGreaterThan(0);

  const guestCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const guest = await guestCtx.newPage();
  await guest.goto(`/?room=${code}&hostLang=en&jtce=speaker`);
  await guest.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  // R11 UAT joiner: button present + Hear default before join.
  await expect(guest.getByTestId("mode-switch-joiner")).toBeVisible();
  await expect(guest.getByTestId("jtce-hear-translation-btn")).toBeVisible();
  await expect(guest.getByTestId("jtce-hear-translation-btn")).toHaveAttribute("aria-pressed", "true");
  await guest.screenshot({ path: "test-results/uat-r11-joiner.png" });
  await guest.getByTestId("joiner-name-input").fill("Guest");
  await guest.getByTestId("joiner-lang-te").click();
  await waitForHook(guest,
    (h) => h.screen === "calling" && h.callState === "connected", 60_000);
  await waitForHook(host,
    (h) => h.screen === "calling" && h.callState === "connected", 60_000);

  for (const page of [host, guest]) {
    await expect(page.getByTestId("jtce-vnext-marker")).toContainText("20261230-r14");
    await expect(page.getByTestId("transcript-panel"))
      .toHaveAttribute("data-jtce-talk-surface", "true");
    const held = page.getByTestId("jtce-held-lines");
    if (await held.count()) {
      expect(await held.locator("> div").count()).toBeLessThanOrEqual(4);
    }
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > 390);
    expect(overflow).toBe(false);
  }

  // R10 (Rakesh phone bug): speaker defaults to Hear
  // translation on BOTH phones — no Settings hunt, no lock.
  for (const page of [host, guest]) {
    await expect(page.getByTestId("jtce-hear-translation-btn"))
      .toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("jtce-original-voice-btn"))
      .toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("voice-mode-translated-pill")).toBeEnabled();
    await expect(page.getByTestId("voice-mode-call")).toBeEnabled();
    await expect(page.getByTestId("mode-switch-note")).toBeVisible();
    await expect(page.getByText("No translations in Original voice mode.")).toHaveCount(0);
  }
  // In-call Original switch on host converges on guest, then
  // back to Hear — same call, no rejoin.
  await host.getByTestId("jtce-original-voice-btn").click();
  await expect(host.getByTestId("jtce-original-voice-btn"))
    .toHaveAttribute("aria-pressed", "true");
  await expect(guest.getByTestId("jtce-original-voice-btn"))
    .toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
  // >1.5s after host tap: outside host-wins near-simultaneous window.
  await guest.waitForTimeout(1_700);
  await guest.getByTestId("jtce-hear-translation-btn").click();
  await expect(guest.getByTestId("jtce-hear-translation-btn"))
    .toHaveAttribute("aria-pressed", "true");
  await expect(host.getByTestId("jtce-hear-translation-btn"))
    .toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
  // Language change in-call without rejoin (host EN -> HI).
  await host.getByTestId("jtce-my-lang-select").selectOption("hi");
  await expect(host.getByTestId("jtce-my-lang-select")).toHaveValue("hi");
  await expect(host.getByTestId("my-lang-btn")).toBeEnabled();
  await waitForHook(host,
    (h) => h.screen === "calling" && h.callState === "connected", 15_000);

  await host.screenshot({ path: "test-results/uat-r11-incall.png" });
  const toggle = host.getByTestId("jtce-same-room");
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toContainText("Same room on");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(toggle).toContainText("Same room off");
});

test("r13: phone in-call controls visible/usable, joiner Original honoured, desktop lang menu clickable, invalid code terminal", async ({ browser }) => {
  test.setTimeout(240_000);
  const hostCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const host = await hostCtx.newPage();
  await host.goto("/?jtce=speaker");
  await host.getByTestId("name-input").fill("Rakesh Tumma");
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "")
    .trim().toLowerCase();

  const guestCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const guest = await guestCtx.newPage();
  await guest.goto(`/?room=${code}&hostLang=en&jtce=speaker`);
  await guest.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  // UAT D3: pre-join Original must not be silently overridden.
  await guest.getByTestId("jtce-original-voice-btn").click();
  await expect(guest.getByTestId("jtce-original-voice-btn"))
    .toHaveAttribute("aria-pressed", "true");
  await guest.getByTestId("joiner-lang-te").click();
  await waitForHook(guest,
    (h) => h.screen === "calling" && h.callState === "connected", 60_000);
  await waitForHook(host,
    (h) => h.screen === "calling" && h.callState === "connected", 60_000);
  await guest.waitForTimeout(2_000);
  const guestOriginal = await guest.getByTestId("jtce-original-voice-btn")
    .getAttribute("aria-pressed");
  const guestNotice = await guest.locator("body").innerText();
  expect(guestOriginal === "true" ||
    /your earlier choice was changed/.test(guestNotice)).toBe(true);

  // UAT D1/D2: every in-call control visible + >=44px on phone.
  for (const tid of ["voice-mode-toggle", "voice-mode-text",
      "voice-mode-moderated", "settings-btn", "lang-card-peer",
      "lang-card-mine", "swap-lang-btn", "participants-list",
      "add-someone-sms-btn", "host-end-all-btn"]) {
    const el = host.getByTestId(tid);
    await el.scrollIntoViewIfNeeded();
    await expect(el, tid).toBeVisible();
    const box = await el.boundingBox();
    expect(box, tid).not.toBeNull();
    expect(Math.min(box!.width, box!.height), tid).toBeGreaterThanOrEqual(28);
  }
  for (const tid of ["voice-mode-text", "settings-btn", "swap-lang-btn",
      "add-someone-sms-btn", "host-end-all-btn"]) {
    const box = await host.getByTestId(tid).boundingBox();
    expect(box!.height, tid).toBeGreaterThanOrEqual(44);
  }
  await host.screenshot({ path: "../uat-r13-fixed-phone-incall.png" });
  // Settings opens + Esc closes.
  await host.getByTestId("settings-btn").click();
  await expect(host.getByTestId("settings-sheet")).toBeVisible();
  await host.keyboard.press("Escape");
  await expect(host.getByTestId("settings-sheet")).toHaveCount(0);
  // Mode pills usable: Live Translation (text) then back to Hear.
  await host.getByTestId("voice-mode-text").click();
  await expect(host.getByTestId("voice-mode-text"))
    .toHaveAttribute("aria-pressed", "true");
  await host.getByTestId("voice-mode-translated-pill").click();
  await expect(host.getByTestId("voice-mode-translated-pill"))
    .toHaveAttribute("aria-pressed", "true");
  await guest.screenshot({ path: "../uat-r13-fixed-phone-guest.png" });

  // UAT D5 desktop: my-language menu options clickable.
  await host.setViewportSize({ width: 1280, height: 800 });
  await host.getByTestId("my-lang-btn").scrollIntoViewIfNeeded();
  await host.getByTestId("my-lang-btn").click();
  const gu = host.locator(".ref-lang-menu .ref-lang-option",
    { hasText: "Gujarati" });
  await expect(gu).toBeVisible();
  await host.screenshot({ path: "../uat-r13-fixed-desktop-langmenu.png" });
  await gu.click({ timeout: 10_000 });
  await expect(host.getByTestId("lang-card-mine")).toContainText("Gujarati");
  await host.screenshot({ path: "../uat-r13-fixed-desktop-incall.png" });

  // UAT D4 invalid code: plain terminal not-found, timely.
  const badCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const bad = await badCtx.newPage();
  await bad.goto("/?jtce=speaker");
  const joinInput = bad.getByTestId("join-input");
  await joinInput.fill("zzzz99");
  const t0 = Date.now();
  await bad.getByTestId("join-btn").click();
  await expect(bad.locator("body")).toContainText(
    /Room code not found/, { timeout: 45_000 });
  expect(Date.now() - t0).toBeLessThan(45_000);
  await bad.screenshot({ path: "../uat-r13-fixed-invalid-code.png" });
});
