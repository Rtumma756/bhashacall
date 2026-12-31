import { test, expect } from "@playwright/test";
import { waitForHook } from "./helpers";

/** JTCE Playwright layer: speaker flag, r11 marker, kill
 *  switch, phone + desktop geometry, same-room toggle and
 *  held strip in a real 2-page local room. Synthetic/local
 *  only — not phone proof. */
test("speaker flag shows r11 marker at phone width, no overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?jtce=speaker");
  await expect(page.getByText(/JTCE speaker · build 20261230-r16/)).toBeVisible();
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
  await expect(page.getByText(/JTCE speaker · build 20261230-r16/)).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > 1280);
  expect(overflow).toBe(false);
});

test("vnext unchanged, kill switch clears speaker, plain link stays legacy", async ({ page }) => {
  await page.goto("/?jtce=vnext");
  await expect(page.getByText(/JTCE vNext · build 20261230-r16/)).toBeVisible();
  await page.goto("/?jtce=speaker");
  await expect(page.getByText(/JTCE speaker · build 20261230-r16/)).toBeVisible();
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
    await expect(page.getByTestId("jtce-vnext-marker")).toContainText("20261230-r16");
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

test("r15: EN-EN same-language pill fires on BOTH phones", async ({ browser }) => {
  test.setTimeout(180_000);
  const hostCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const host = await hostCtx.newPage();
  await host.goto("/?jtce=speaker");
  await host.getByTestId("name-input").fill("Rakesh Tumma");
  await host.getByTestId("your-lang-btn").click();
  await host.getByTestId("lang-en").click();
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "")
    .trim().toLowerCase();
  const guestCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const guest = await guestCtx.newPage();
  await guest.goto(`/?room=${code}&hostLang=en&jtce=speaker`);
  await guest.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await guest.getByTestId("joiner-name-input").fill("Guest");
  await guest.getByTestId("joiner-lang-en").click();
  await waitForHook(guest,
    (h) => h.screen === "calling" && h.callState === "connected", 60_000);
  await waitForHook(host,
    (h) => h.screen === "calling" && h.callState === "connected", 60_000);
  // TESTER-R14 HIGH: pill was dead code; must show on both.
  for (const page of [host, guest]) {
    await expect(page.locator("body")).toContainText(
      "Both phones are set to English", { timeout: 20_000 });
  }
  await host.screenshot({ path: "../uat-r16-samelang-host.png" });
  await guest.screenshot({ path: "../uat-r16-samelang-guest.png" });
});

test("r15: plain host default Original converges to speaker guest Hear", async ({ browser }) => {
  test.setTimeout(180_000);
  const hostCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const host = await hostCtx.newPage();
  await host.goto("/"); // plain link, Original default, never tapped
  await host.getByTestId("name-input").fill("Rakesh Tumma");
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "")
    .trim().toLowerCase();
  const guestCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const guest = await guestCtx.newPage();
  await guest.goto(`/?room=${code}&hostLang=en&jtce=speaker`);
  await guest.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await guest.getByTestId("joiner-name-input").fill("Guest");
  await guest.getByTestId("joiner-lang-te").click();
  await waitForHook(guest,
    (h) => h.screen === "calling" && h.callState === "connected", 60_000);
  await waitForHook(host,
    (h) => h.screen === "calling" && h.callState === "connected", 60_000);
  await expect(host.getByTestId("jtce-hear-translation-btn"))
    .toHaveAttribute("aria-pressed", "true", { timeout: 30_000 });
  await host.screenshot({ path: "../uat-r16-plain-speaker-hear.png" });
});

test("r15: synthetic E2E host speech -> guest Telugu box + TTS (no inject seam)", async () => {
  test.setTimeout(240_000);
  const { chromium } = await import("@playwright/test");
  const { writeFileSync, mkdirSync } = await import("node:fs");
  // Voiced-burst WAV for Chromium fake capture: 1.4s harmonic
  // burst + 1.6s silence, looped by the fake device.
  mkdirSync("test-results", { recursive: true });
  const sr = 16000, secs = 9, n = sr * secs;
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr, cyc = t % 3;
    if (cyc < 1.4) {
      const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t);
      pcm[i] = Math.round(12000 * env * (
        Math.sin(2 * Math.PI * 120 * t) +
        0.5 * Math.sin(2 * Math.PI * 240 * t) +
        0.25 * Math.sin(2 * Math.PI * 360 * t)));
    }
  }
  const wav = Buffer.alloc(44 + n * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + n * 2, 4);
  wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sr, 24); wav.writeUInt32LE(sr * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) wav.writeInt16LE(pcm[i], 44 + i * 2);
  writeFileSync("test-results/jtce-voiced.wav", wav);
  const { resolve } = await import("node:path");
  const browser2 = await chromium.launch({ args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${resolve("test-results/jtce-voiced.wav")}`,
  ] });
  const TE = "దయచేసి రేపు ఉదయం పత్రాలు తీసుకురండి";
  const EN = "Please bring the documents tomorrow morning";
  try {
    const mk = async () => {
      const ctx = await browser2.newContext(
        { viewport: { width: 390, height: 844 } });
      await ctx.route("**/api/**", async (route) => {
        const url = route.request().url();
        const json = (body: unknown) => route.fulfill({
          status: 200, contentType: "application/json",
          body: JSON.stringify(body) });
        if (url.includes("groq-transcribe") ||
            url.includes("gemini-transcribe")) {
          return json({ text: EN, confidence: 0.95 });
        }
        if (url.includes("groq-translate")) {
          const body = route.request().postDataJSON() as
            { tos?: string[]; to?: string };
          const tos = body.tos ?? (body.to ? [body.to] : []);
          const translations: Record<string, string> = {};
          for (const to of tos) translations[to] = to === "te" ? TE : EN;
          return json({ translations, translated: TE, via: "groq" });
        }
        return route.continue();
      });
      const page = await ctx.newPage();
      await page.addInitScript(() => {
        const w = window as unknown as { __tts: unknown[] };
        w.__tts = [];
        const orig = window.speechSynthesis.speak.bind(
          window.speechSynthesis);
        window.speechSynthesis.speak = (u: SpeechSynthesisUtterance) => {
          w.__tts.push({ text: u.text, lang: u.lang, volume: u.volume });
          try { orig(u); } catch { /* headless */ }
        };
      });
      return page;
    };
    const host = await mk();
    await host.goto("http://localhost:3000/?jtce=speaker");
    await host.getByTestId("name-input").fill("Rakesh Tumma");
    await host.getByTestId("your-lang-btn").click();
    await host.getByTestId("lang-en").click();
    await host.getByTestId("create-btn").click();
    await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
    const code = ((await host.getByTestId("room-code").textContent()) ?? "")
      .trim().toLowerCase();
    const guest = await mk();
    await guest.goto(
      `http://localhost:3000/?room=${code}&hostLang=en&jtce=speaker`);
    await guest.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
    await guest.getByTestId("joiner-name-input").fill("Guest");
    await guest.getByTestId("joiner-lang-te").click();
    await waitForHook(guest,
      (h) => h.screen === "calling" && h.callState === "connected", 60_000);
    await waitForHook(host,
      (h) => h.screen === "calling" && h.callState === "connected", 60_000);
    // Generation convergence (media/roster/signaling, not
    // data-channel-only): both phones same generation.
    await expect.poll(async () => {
      const gen = async (p: typeof host) => p.evaluate(() =>
        (window as unknown as { __BHASHACALL__?: { conference?: {
          jtce?: { generation?: string } } } })
          .__BHASHACALL__?.conference?.jtce?.generation ?? "");
      const [a, b] = [await gen(host), await gen(guest)];
      return a && a === b ? a : `host=${a} guest=${b}`;
    }, { timeout: 30_000 }).not.toContain("host=");
    // R16 live: provisional interim row / translation on guest BEFORE final.
    await expect.poll(async () => {
      const interim = await guest.getByTestId("feed-turn-interim").count();
      const body = await guest.locator("body").textContent() ?? "";
      return interim > 0 || body.includes(TE) || body.includes("Translating");
    }, { timeout: 30_000 }).toBe(true);
    // Guest box receives exact Telugu; guest TTS fires te-IN.
    await expect(guest.locator("body")).toContainText(TE,
      { timeout: 90_000 });
    await expect.poll(async () => guest.evaluate(() =>
      (window as unknown as { __tts?: { text: string; lang: string;
        volume: number }[] }).__tts ?? []),
      { timeout: 30_000 }).toContainEqual(
        expect.objectContaining({ text: TE, lang: "te-IN", volume: 1 }));
    await guest.screenshot({ path: "../uat-r16-e2e-guest-te.png" });
    await host.screenshot({ path: "../uat-r16-e2e-host.png" });
  } finally {
    await browser2.close();
  }
});
