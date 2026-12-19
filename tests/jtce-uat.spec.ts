/** JTCE Preview UAT fix: jtce=1 persists + guest link + visible
 * panel; Leave (self only) vs End for everyone (host); honest
 * hearing when mic blocked / no audio. Local PeerJS harness. */
import { test, expect } from "@playwright/test";
import { hook, waitForHook } from "./helpers";


async function expectPanelReallyVisible(page: any) {
  const panel = page.getByTestId("jtce-trace-panel");
  await expect(panel).toBeVisible();
  const box = await panel.boundingBox();
  const vp = page.viewportSize();
  expect(box).not.toBeNull();
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeLessThan(vp.height);
  expect(box.x).toBeGreaterThanOrEqual(0);
  // Topmost at its centre — not covered by hero/overlay.
  const top = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="jtce-trace-panel"]')!;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(20, r.height / 2));
    return !!hit && (hit === el || el.contains(hit));
  });
  expect(top).toBe(true);
}

test("jtce=1 persists through create, guest link carries it, panel visible, Leave vs End", async ({ browser }) => {
  test.setTimeout(240_000);
  const host = await (await browser.newContext()).newPage();
  const guest = await (await browser.newContext()).newPage();
  await host.goto("/?jtce=1");
  await expectPanelReallyVisible(host);
  await host.getByTestId("your-lang-btn").click();
  await host.getByTestId("lang-te").click();
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "").trim().toLowerCase();
  expect(host.url()).toContain("jtce=1");
  await expect(host.getByTestId("jtce-trace-panel")).toContainText("E0:");
  await expect(host.getByTestId("jtce-trace-panel")).toContainText("Reconciliation:");
  const link = (await host.getByTestId("call-link").textContent()) ?? "";
  expect(link).toContain("jtce=1");

  await guest.goto(link);
  await expectPanelReallyVisible(guest);
  await guest.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await guest.getByTestId("joiner-lang-en").click();
  await waitForHook(host, (h) => h.screen === "calling" && h.peerCount >= 2, 45_000);
  await waitForHook(guest, (h) => h.screen === "calling" && h.peerCount >= 2, 45_000);
  await expectPanelReallyVisible(host);
  await expectPanelReallyVisible(guest);
  // Labels clear: Leave for both, End for everyone host-only.
  await expect(guest.getByTestId("end-btn")).toContainText("Leave");
  await expect(guest.getByTestId("host-end-all-btn")).toHaveCount(0);
  await expect(host.getByTestId("end-btn")).toContainText("Leave");
  await expect(host.getByTestId("host-end-all-btn")).toContainText("End for everyone");

  // Guest Leave: guest ends locally, host stays in the room.
  await guest.getByTestId("end-btn").click();
  await waitForHook(guest, (h) => h.screen === "ended", 15_000);
  await waitForHook(host, (h) => h.screen === "waiting", 30_000);
  await expectPanelReallyVisible(host);

  // Guest rejoins same link, host Ends for everyone: both ended.
  await guest.goto(link);
  await guest.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await guest.getByTestId("joiner-lang-en").click();
  await waitForHook(host, (h) => h.screen === "calling" && h.peerCount >= 2, 45_000);
  await waitForHook(guest, (h) => h.screen === "calling" && h.peerCount >= 2, 45_000);
  await expect(host.getByTestId("jtce-trace-panel")).toContainText("other:present", { timeout: 15_000 });
  await expect(host.getByTestId("jtce-trace-panel")).not.toContainText("other:left");
  await expectPanelReallyVisible(host);
  await host.getByTestId("host-end-all-btn").click();
  await waitForHook(host, (h) => h.screen === "ended", 15_000);
  await waitForHook(guest, (h) => h.screen === "ended", 30_000);
  await expectPanelReallyVisible(host);
  await expectPanelReallyVisible(guest);
  await host.context().close();
  await guest.context().close();
});

test("mic blocked + no audio: banner never claims hearing", async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () =>
      Promise.reject(new DOMException("blocked", "NotAllowedError"));
  });
  const page = await ctx.newPage();
  await page.goto("/?room=zzzz99&hostLang=te&jtce=1");
  await page.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await page.getByTestId("joiner-lang-en").click();
  await waitForHook(page, (h) => h.screen === "calling", 30_000);
  await page.waitForTimeout(3_000);
  const banner = page.getByTestId("mode-status-banner");
  if ((await banner.count()) > 0) {
    await expect(banner).not.toContainText("You're hearing");
  }
  await expect(page.getByTestId("jtce-trace-panel")).toBeVisible();
  await ctx.close();
});
