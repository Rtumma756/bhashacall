/**
 * JusTalk conference + avatars (Dec 11, 2026) — multi-window
 * Playwright at 390px with fake mics against the local PeerJS
 * server. Four real pages mesh (host Hindi, guest Hindi, guest
 * English, guest Telugu); identity, routing election, fan-out
 * receive, mute/language/host-control and leave/rejoin are driven
 * through the UI where the VM allows and through the page's own
 * inject seams where the data channel cannot open in the VM
 * (same convention as session.spec.ts). No real speech, no
 * provider spend, no phone claim.
 */
import { test, expect, type Browser, type Page } from "@playwright/test";
import { hook, waitForHook, dismissEarphone } from "./helpers";

async function joinAs(
  browser: Browser,
  code: string,
  name: string,
  lang: string,
  hostLang = "hi",
): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto(`/?room=${code}&hostLang=${hostLang}`);
  await page.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await page.getByTestId("joiner-name-input").fill(name);
  await page.getByTestId(`joiner-lang-${lang}`).click();
  await waitForHook(
    page,
    (h) => h.screen === "calling" && h.callState === "connected",
    45_000,
  );
  return page;
}

async function fourPersonRoom(browser: Browser) {
  const hostCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const host = await hostCtx.newPage();
  await host.goto("/");
  await host.getByTestId("name-input").fill("Rakesh Tumma");
  await host.getByTestId("your-lang-btn").click();
  await host.getByTestId("lang-hi").click();
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "")
    .trim()
    .toLowerCase();
  // QR invite is on the waiting screen, generated locally.
  await expect(host.getByTestId("invite-qr")).toBeVisible();
  const ana = await joinAs(browser, code, "Ana", "hi");
  const ben = await joinAs(browser, code, "Ben", "en");
  const cid = await joinAs(browser, code, "Cid", "te");
  for (const page of [host, ana, ben, cid]) {
    await waitForHook(page, (h) => h.peerCount >= 4, 60_000);
  }
  return { host, ana, ben, cid, code };
}

test("conference: 4 people, avatars/names/chips, routing election, speaking ring", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const { host, ana, ben } = await fourPersonRoom(browser);

  // Avatar stage replaces holograms: 4 tiles, names, language chips.
  await expect(host.getByTestId("holo-stage")).toHaveCount(0);
  await expect(host.getByTestId("conference-stage")).toHaveAttribute("data-count", "4");
  await expect(host.getByTestId("conference-tile")).toHaveCount(4);
  const tileNames = await host.getByTestId("conference-tile-name").allTextContents();
  expect(tileNames.join(" ")).toContain("Rakesh Tumma");
  expect(tileNames.join(" ")).toContain("Ana");
  expect(tileNames.join(" ")).toContain("Ben");
  expect(tileNames.join(" ")).toContain("Cid");
  const chips = await host.getByTestId("conference-tile-chip").allTextContents();
  expect(chips.join(" ")).toContain("Hindi");
  expect(chips.join(" ")).toContain("English");
  expect(chips.join(" ")).toContain("Telugu");
  // Distinct avatar colours + initials per person.
  const hostHook = await hook(host);
  expect(new Set(hostHook.participants.map((p) => p.color)).size).toBe(4);
  expect(hostHook.participants.find((p) => p.isMe)?.initials).toBe("RT");
  // No horizontal overflow at 390px.
  const overflow = await host.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);

  // Routing: Ben (en) speaking needs Hindi once — exactly one of
  // the two Hindi listeners is designated, the other receives
  // fan-out. Ana (hi) hears the Hindi host in the original.
  const benId = (await hook(ben)).myPeerId!;
  const hostId = (await hook(host)).myPeerId!;
  const anaRouting = (await hook(ana)).conference.routing;
  const hostRouting = (await hook(host)).conference.routing;
  const actions = [anaRouting[benId]?.action, hostRouting[benId]?.action].sort();
  expect(actions).toEqual(["receive-fanout", "translate"]);
  expect(anaRouting[hostId]?.action).toBe("original");
  const plan = (await hook(host)).conference.plans[benId];
  expect(plan.targetLangs.sort()).toEqual(["hi", "te"]);
  expect(plan.fanoutListeners).toHaveLength(1);

  // Speaking ring: Ben speaking lights his tile on the host.
  await host.evaluate(
    (id) =>
      (window as unknown as { __BHASHACALL__: { injectSpeaking: (f: string, s: boolean) => void } })
        .__BHASHACALL__.injectSpeaking(id, true),
    benId,
  );
  await expect(
    host.locator(`[data-testid="conference-tile"][data-participant-id="${benId}"]`),
  ).toHaveAttribute("data-speaking", "true", { timeout: 10_000 });

  // Participants list + host controls present for the host.
  await expect(host.getByTestId("participants-list")).toBeVisible();
  await host.getByTestId("participants-strip").click();
  await expect(host.getByTestId("host-end-all-btn")).toBeVisible();
});

test("conference: fan-out receive, mute, language change, host mute, leave/rejoin", async ({
  browser,
}) => {
  test.setTimeout(480_000);
  const { host, ana, ben, cid, code } = await fourPersonRoom(browser);
  const benId = (await hook(ben)).myPeerId!;
  const hostId = (await hook(host)).myPeerId!;
  const anaId = (await hook(ana)).myPeerId!;

  // Text mode so the fan-out translation renders in the feed.
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  // H3 in conference: Read mode is speculative-first — no
  // Gemini 4 attempt on the host, label never claims it.
  await waitForHook(host, (h) => h.voiceMode === "text", 15_000);
  expect((await hook(host)).engineAttempts).not.toContain("gemini4");
  await expect(host.getByTestId("engine-label")).not.toContainText("Gemini 4 Live Translate (beta)");
  await waitForHook(ana, (h) => h.voiceMode === "text", 15_000).catch(() => undefined);
  if ((await hook(ana)).voiceMode !== "text") {
    await ana.getByTestId("voice-mode-text").click();
    await dismissEarphone(ana);
  }

  // Fan-out final for the Hindi listener who is NOT designated
  // (the designated one runs the engine; this one receives):
  // heard + translated render once in the feed; Ben's top card
  // shows selection/status only, never duplicate transcript
  // text (Dec 13 translation-quality round).
  const anaAction = (await hook(ana)).conference.routing[benId]?.action;
  const receiver = anaAction === "receive-fanout" ? ana : host;
  const senderId = anaAction === "receive-fanout" ? hostId : anaId;
  await receiver.evaluate(
    ({ benId, hostId }) =>
      (window as unknown as { __BHASHACALL__: { injectTurnSync: (m: unknown) => void } })
        .__BHASHACALL__.injectTurnSync({
          type: "turn-sync",
          from: hostId,
          speaker: benId,
          turnId: "v4-conf-e2e-1",
          heard: "We will meet tomorrow at ten",
          heardFinal: true,
          translated: "हम कल दस बजे मिलेंगे",
          translatedFinal: true,
          fanout: true,
          targetLang: "hi",
          sourceLang: "en",
          at: Date.now(),
        }),
    { benId, hostId: senderId },
  );
  await expect(receiver.locator("body")).toContainText("हम कल दस बजे मिलेंगे", {
    timeout: 10_000,
  });
  await expect(
    receiver.locator(`[data-testid="conference-tile"][data-participant-id="${benId}"]`),
  ).not.toContainText("हम कल दस बजे मिलेंगे", { timeout: 10_000 });
  expect((await hook(receiver)).conference.fanout.received).toBeGreaterThanOrEqual(1);

  // D5: more patches of the SAME turn do not inflate received.
  const receivedBefore = (await hook(receiver)).conference.fanout.received;
  await receiver.evaluate(
    ({ benId, senderId }) =>
      (window as unknown as { __BHASHACALL__: { injectTurnSync: (m: unknown, s?: string) => void } })
        .__BHASHACALL__.injectTurnSync({
          type: "turn-sync", from: senderId, speaker: benId, turnId: "v4-conf-e2e-1",
          heard: "We will meet tomorrow at ten", heardFinal: true,
          translated: "हम कल दस बजे मिलेंगे", translatedFinal: true,
          fanout: true, targetLang: "hi", sourceLang: "en", at: Date.now(),
        }, senderId),
    { benId, senderId },
  );
  expect((await hook(receiver)).conference.fanout.received).toBe(receivedBefore);

  // D4 spoof regression: a guest connection claiming to be the
  // designated translator (from=<designated>) must not render or
  // voice a fake translation.
  const cidId = (await hook(cid)).myPeerId!;
  await receiver.evaluate(
    ({ benId, senderId, cidId }) =>
      (window as unknown as { __BHASHACALL__: { injectTurnSync: (m: unknown, s?: string) => void } })
        .__BHASHACALL__.injectTurnSync({
          type: "turn-sync", from: senderId, speaker: benId, turnId: "v4-conf-spoof-1",
          heard: "Send money now", heardFinal: true,
          translated: "SPOOFED-TRANSLATION-TEXT", translatedFinal: true,
          fanout: true, targetLang: "hi", sourceLang: "en", at: Date.now(),
        }, cidId),
    { benId, senderId, cidId },
  );
  await receiver.waitForTimeout(800);
  await expect(receiver.locator("body")).not.toContainText("SPOOFED-TRANSLATION-TEXT");

  // D1 spoof regression: a guest connection claiming from=<host>
  // cannot end the call for everyone or mute Ana.
  await ana.evaluate(
    ({ hostId, anaId, benId }) =>
      (window as unknown as { __BHASHACALL__: { injectHostControl: (m: unknown, s?: string) => void } })
        .__BHASHACALL__.injectHostControl({
          type: "host-control", action: "end-for-all", from: hostId, at: Date.now(),
        }, benId),
    { hostId, anaId, benId },
  );
  await ana.waitForTimeout(800);
  expect((await hook(ana)).screen).toBe("calling");
  expect((await hook(ana)).peerCount).toBeGreaterThanOrEqual(4);

  // Same-language fan-out copy for Ana (host Hindi speaking) renders
  // heard-only, never a translated bubble for her.
  await ana.evaluate(
    ({ hostId }) =>
      (window as unknown as { __BHASHACALL__: { injectTurnSync: (m: unknown) => void } })
        .__BHASHACALL__.injectTurnSync({
          type: "turn-sync",
          from: hostId,
          speaker: hostId,
          turnId: "v4-conf-e2e-2",
          heard: "ठीक है, कल मिलते हैं",
          heardFinal: true,
          translated: "Okay, see you tomorrow",
          translatedFinal: true,
          fanout: true,
          targetLang: "en",
          sourceLang: "hi",
          at: Date.now(),
        }),
    { hostId },
  );
  // Wait a beat; the English-target copy must not render for Ana
  // (her heard line comes from the first-target copy only, and the
  // English translation never appears on her screen).
  await ana.waitForTimeout(1000);
  await expect(ana.locator("body")).not.toContainText("Okay, see you tomorrow");

  // Mute: Ana mutes herself; her tile chip says Muted, and the
  // profile receive path marks her muted on the host.
  await dismissEarphone(ana);
  await ana.getByTestId("mute-btn").click();
  await waitForHook(ana, (h) => h.muted === true, 10_000);
  await host.evaluate(
    (anaId) =>
      (window as unknown as { __BHASHACALL__: { injectProfile: (m: unknown) => void } })
        .__BHASHACALL__.injectProfile({
          type: "profile", from: anaId, lang: "hi", name: "Ana", muted: true, at: Date.now(),
        }),
    anaId,
  );
  await waitForHook(
    host,
    (h) => h.participants.find((p) => p.id === anaId)?.muted === true,
    10_000,
  );

  // Language change mid-call: Ana hi -> gu; her routing re-elects
  // (Ben's English now needs a Gujarati translation from her).
  await ana.getByTestId("mute-btn").click(); // unmute first
  await ana.getByTestId("my-lang-btn").click();
  await ana.locator(".ref-lang-menu button", { hasText: "Gujarati" }).click();
  await waitForHook(ana, (h) => h.myLang === "gu", 10_000);
  const anaRouting = (await hook(ana)).conference.routing;
  expect(anaRouting[benId]?.action).toBe("translate");
  expect(anaRouting[benId]?.targetLang).toBe("gu");

  // Host mute-request honoured on Ana's phone with a plain notice.
  await ana.evaluate(
    ({ hostId, anaId }) =>
      (window as unknown as { __BHASHACALL__: { injectHostControl: (m: unknown) => void } })
        .__BHASHACALL__.injectHostControl({
          type: "host-control", action: "mute-request", from: hostId, target: anaId, at: Date.now(),
        }),
    { hostId, anaId },
  );
  await expect(ana.getByTestId("host-notice")).toContainText("host muted you", {
    timeout: 10_000,
  });
  expect((await hook(ana)).muted).toBe(true);

  // Leave + rejoin: Cid leaves (room drops to 3), rejoins via the
  // link with name/language (room back to 4, identity intact).
  // D9: Ben's avatar colour must not change when Cid leaves.
  const benColorBefore = (await hook(host)).participants.find((p) => p.id === benId)?.color;
  await dismissEarphone(cid);
  await cid.getByTestId("end-btn").click();
  await waitForHook(host, (h) => h.peerCount <= 3, 60_000);
  expect((await hook(host)).participants.find((p) => p.id === benId)?.color).toBe(benColorBefore);
  const cid2 = await joinAs(browser, code, "Cid", "te");
  await waitForHook(host, (h) => h.peerCount >= 4, 60_000);
  await waitForHook(cid2, (h) => h.peerCount >= 4, 60_000);
  const names = (await hook(host)).participants.map((p) => p.displayName).join(" ");
  expect(names).toContain("Cid");
});

test("conference: 3 people (host en, guest en, guest te) — every direction hears", async ({
  browser,
}) => {
  // Dec 23 2026 live test regression: host+guest heard each
  // other, the 3rd person could not hear, translation did not
  // come up. Synthetic: fake mics, local PeerJS, no provider
  // spend, no real-phone claim. Asserts the mesh/routing/audio
  // structure that carries every direction on every phone.
  test.setTimeout(240_000);
  const hostCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const host = await hostCtx.newPage();
  await host.goto("/");
  await host.getByTestId("name-input").fill("Rakesh Tumma");
  await host.getByTestId("your-lang-btn").click();
  await host.getByTestId("lang-en").click();
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "")
    .trim()
    .toLowerCase();
  const guestEn = await joinAs(browser, code, "Guest En", "en", "en");
  const guestTe = await joinAs(browser, code, "Guest Te", "te", "en");
  const pages = [host, guestEn, guestTe];
  for (const page of pages) {
    await waitForHook(page, (h) => h.peerCount >= 3, 60_000);
  }
  const hostId = (await hook(host)).myPeerId!;
  const enId = (await hook(guestEn)).myPeerId!;
  const teId = (await hook(guestTe)).myPeerId!;
  const ids = [hostId, enId, teId];

  for (const page of pages) {
    const h = await hook(page);
    // Routing sees all 3 people on every phone (roster lag must
    // not drop the designated fan-out as "not a conference").
    expect(h.conference.participants.map((p) => p.id).sort()).toEqual([...ids].sort());
    // One hidden audio element per remote peer: primary + extra.
    const audioEls = await page.locator("audio[data-testid^='remote-audio']").count();
    expect(audioEls).toBe(2);
    // No horizontal overflow at 390px.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  }

  // Every direction has exactly one hearing path.
  const routingOf = async (page: Page) => (await hook(page)).conference.routing;
  // Telugu guest speaking: exactly one English listener is
  // designated translator, the other receives fan-out (no
  // duplicate engine, no silent third person).
  const hostAction = (await routingOf(host))[teId]?.action;
  const enAction = (await routingOf(guestEn))[teId]?.action;
  expect([hostAction, enAction].sort()).toEqual(["receive-fanout", "translate"]);
  // English speakers: Telugu guest translates both; the other
  // English listener hears the original.
  const teRouting = await routingOf(guestTe);
  expect(teRouting[hostId]?.action).toBe("translate");
  expect(teRouting[enId]?.action).toBe("translate");
  expect((await routingOf(guestEn))[hostId]?.action).toBe("original");
  expect((await routingOf(host))[enId]?.action).toBe("original");
});
