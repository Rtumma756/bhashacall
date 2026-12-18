/**
 * Multi-call drop resilience (user, Dec 17 2026): "If one drops
 * in multi call, it should still keep the session active for the
 * other 2." Guest drop, host leave, and rejoin with the same
 * room code — 3 real pages against the local PeerJS server.
 * Real-phone audio/translation after a drop is his 3-phone test,
 * never claimed here.
 */
import { test, expect, type Browser, type Page } from "@playwright/test";
import { createRoom, joinRoom, hook, waitForHook } from "./helpers";

async function threePageCall(browser: Browser) {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const ctxC = await browser.newContext();
  const host = await ctxA.newPage();
  const j1 = await ctxB.newPage();
  const j2 = await ctxC.newPage();
  const code = await createRoom(host);
  await joinRoom(j1, code, "en");
  await joinRoom(j2, code, "hi");
  await waitForHook(host, (h) => h.peerCount >= 3, 30_000);
  await waitForHook(j1, (h) => h.peerCount >= 3, 30_000);
  await waitForHook(j2, (h) => h.peerCount >= 3, 30_000);
  return { ctxA, ctxB, ctxC, host, j1, j2, code };
}

async function expectStillCalling(page: Page) {
  const h = await waitForHook(
    page,
    (hh) => hh.screen === "calling" && hh.peerCount === 2,
    45_000,
  );
  expect(h.screen).toBe("calling");
  expect(h.error ?? "").not.toContain("left the call");
}

test("guest drops — session stays active for the other 2, plain notice", async ({ browser }) => {
  test.setTimeout(240_000);
  const { ctxA, ctxB, ctxC, host, j1, j2 } = await threePageCall(browser);
  // Guest leaves explicitly (End Call = leave, not end-for-all).
  await j2.getByTestId("end-btn").click();
  await expectStillCalling(host);
  await expectStillCalling(j1);
  // The survivors are told plainly who left / that it continues.
  const notices = [
    (await hook(host)).peerNotice ?? "",
    (await hook(j1)).peerNotice ?? "",
  ];
  expect(notices.some((n) => /left — the call continues with 2 people/.test(n))).toBe(true);
  await ctxA.close(); await ctxB.close(); await ctxC.close();
});

test("host leaves — survivors elect a new host, session stays active", async ({ browser }) => {
  test.setTimeout(240_000);
  const { ctxA, ctxB, ctxC, host, j1, j2 } = await threePageCall(browser);
  // Host taps normal End Call (leave) — NOT "End call for everyone".
  await host.getByTestId("end-btn").click();
  await expectStillCalling(j1);
  await expectStillCalling(j2);
  // Exactly one survivor is host and the other points at them.
  let winner: Page | null = null;
  for (let i = 0; i < 60 && !winner; i++) {
    if ((await hook(j1)).role === "host") winner = j1;
    else if ((await hook(j2)).role === "host") winner = j2;
    else await j1.waitForTimeout(500);
  }
  expect(winner).not.toBeNull();
  const loser = winner === j1 ? j2 : j1;
  const winnerId = (await hook(winner!)).myPeerId;
  await waitForHook(loser, (h) => h.hostId === winnerId && h.screen === "calling", 30_000);
  await ctxA.close(); await ctxB.close(); await ctxC.close();
});

test("dropped guest rejoins the same session with the same code after host drop", async ({ browser }) => {
  test.setTimeout(300_000);
  const { ctxA, ctxB, ctxC, host, j1, j2, code } = await threePageCall(browser);
  // Host tab closes outright (drop, no bye).
  await ctxA.close();
  await expectStillCalling(j1);
  await expectStillCalling(j2);
  // A fresh page rejoins with the SAME room code — the elected
  // host has taken over the room address.
  const ctxD = await browser.newContext();
  const rejoined = await ctxD.newPage();
  await joinRoom(rejoined, code, "en");
  await waitForHook(rejoined, (h) => h.peerCount >= 3, 45_000);
  await waitForHook(j1, (h) => h.peerCount >= 3 && h.screen === "calling", 45_000);
  await waitForHook(j2, (h) => h.peerCount >= 3 && h.screen === "calling", 45_000);
  await ctxB.close(); await ctxC.close(); await ctxD.close();
});

test("duplicate bye copy does not end the survivors' session (QA C1)", async ({ browser }) => {
  test.setTimeout(240_000);
  const { ctxA, ctxB, ctxC, host, j1, j2 } = await threePageCall(browser);
  const guestId = (await hook(j2)).myPeerId as string;
  await j2.getByTestId("end-btn").click();
  await expectStillCalling(host);
  await expectStillCalling(j1);
  // The second bye copy (data+media duplicate) arrives late.
  await host.evaluate((id) => {
    (window as unknown as { __BHASHACALL__?: { injectBye: (f: string) => void } }).__BHASHACALL__?.injectBye(id);
  }, guestId);
  await j1.evaluate((id) => {
    (window as unknown as { __BHASHACALL__?: { injectBye: (f: string) => void } }).__BHASHACALL__?.injectBye(id);
  }, guestId);
  await host.waitForTimeout(3_000);
  expect((await hook(host)).screen).toBe("calling");
  expect((await hook(j1)).screen).toBe("calling");
  await ctxA.close(); await ctxB.close(); await ctxC.close();
});

test("host End call for everyone still ends it for all (QA H1)", async ({ browser }) => {
  test.setTimeout(240_000);
  const { ctxA, ctxB, ctxC, host, j1, j2 } = await threePageCall(browser);
  await host.getByTestId("host-end-all-btn").click();
  await waitForHook(j1, (h) => h.screen !== "calling", 45_000);
  await waitForHook(j2, (h) => h.screen !== "calling", 45_000);
  await ctxA.close(); await ctxB.close(); await ctxC.close();
});
