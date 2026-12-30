import { test, expect } from "@playwright/test";

/** JTCE round 2 Playwright layer (Track C): speaker flag,
 *  marker, kill switch, phone geometry. Synthetic/local only —
 *  not phone proof. */
test("speaker flag shows r3 marker at phone width, no overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?jtce=speaker");
  await expect(page.getByText(/JTCE speaker · build 20261230-r3/)).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > 390);
  expect(overflow).toBe(false);
  const mode = await page.evaluate(() =>
    (window as unknown as {
      __BHASHACALL__?: { conference?: { jtce?: { mode?: string } } };
    }).__BHASHACALL__?.conference?.jtce?.mode);
  expect(mode).toBe("speaker");
});

test("vnext unchanged, kill switch clears speaker", async ({ page }) => {
  await page.goto("/?jtce=vnext");
  await expect(page.getByText(/JTCE vNext · build 20261230-r3/)).toBeVisible();
  await page.goto("/?jtce=0");
  await expect(page.getByText(/JTCE (speaker|vNext) · build/)).toHaveCount(0);
});
