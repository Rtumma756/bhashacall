/**
 * QUALITY-BAR.md — Session (never drop).
 * One test per item. Items 1 and 4 are the Dec 3 fixes and must
 * turn green in this round: leaving (minimize / WhatsApp share)
 * must not drop the call, and the host must see who is talking.
 */
import { test, expect } from "@playwright/test";
import { createRoom, joinRoom, twoPageCall, hook, waitForHook, readRepoFile, dismissEarphone } from "./helpers";

test("1a. leaving must not kill the call — minimize (discarded tab) auto-rejoins", async ({
  page,
}) => {
  const code = await createRoom(page);
  // Minimizing on iOS discards the background tab; a reload is
  // the faithful simulation of coming back to a discarded tab.
  await page.reload();
  // The room is back with NO tap: a fresh (< 5 min) host session
  // auto-rejoins. The restore card must NOT appear instead.
  await expect(page.getByTestId("room-code")).toHaveText(code.toUpperCase(), { timeout: 20_000 });
  await expect(page.getByTestId("restore-call")).toHaveCount(0);
  const h = await hook(page);
  expect(h.screen).toBe("waiting");
  expect(h.roomCode).toBe(code);
});

test("1b. leaving must not kill the call — WhatsApp share opens no new tab", async ({
  page,
}) => {
  // The exact user flow, and the Dec 3 phone failure: tap Share on
  // WhatsApp, it goes to WhatsApp, come back — and the user saw a
  // BLANK page, not the call. The old window.open(wa.me, "_blank")
  // left a blank wa.me tab on top (wa.me redirects to the WhatsApp
  // app); on return from WhatsApp iOS shows that blank tab, not
  // the JusTalk tab. The share must leave NO stray tab: the native
  // sheet (WhatsApp picked there) keeps the waiting screen
  // underneath, so the room holds with no rejoin at all.
  // Headless Chromium has no Web Share; stub it the way the phone
  // has it, recording the call. Installed before the first
  // navigation so it is present from page load.
  await page.addInitScript(() => {
    (window as unknown as { __shareCalls?: unknown[] }).__shareCalls = [];
    (navigator as unknown as { share?: unknown }).share = async (data: unknown) => {
      (window as unknown as { __shareCalls: unknown[] }).__shareCalls.push(data);
    };
  });
  const code = await createRoom(page);
  const pagesBefore = page.context().pages().length;
  await page.getByTestId("whatsapp-share").click();
  await page.waitForTimeout(1000); // let any window.open land
  // No popup, no new page — the sheet is native UI, not a tab.
  expect(page.context().pages().length).toBe(pagesBefore);
  // The share went out with the code + link.
  const shareCalls = await page.evaluate(
    () => (window as unknown as { __shareCalls?: Array<{ text?: string; url?: string }> }).__shareCalls ?? [],
  );
  expect(shareCalls).toHaveLength(1);
  expect(shareCalls[0]?.text ?? "").toContain(code.toUpperCase());
  expect(shareCalls[0]?.url ?? "").toContain(code);
  // And the room is still there, untouched — no rejoin needed.
  await expect(page.getByTestId("room-code")).toHaveText(code.toUpperCase());
  expect((await hook(page)).screen).toBe("waiting");
});

test("1c. WhatsApp share without Web Share — link copied, no navigation, room untouched", async ({
  page,
}) => {
  // Fallback path (no navigator.share): the share must NOT
  // navigate anywhere — the old same-tab wa.me navigation
  // destroyed the call page (Dec 4 "share closes the call":
  // the user was stranded on a blank wa.me page). The link is
  // copied instead and the room stays put; no popup either.
  const code = await createRoom(page);
  await page.evaluate(() => {
    try {
      (navigator as unknown as { share?: unknown }).share = undefined;
    } catch {
      /* ignore */
    }
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const pagesBefore = page.context().pages().length;
  const urlBefore = page.url();
  await page.getByTestId("whatsapp-share").click();
  // The button confirms the copy…
  await expect(page.getByTestId("whatsapp-share")).toContainText(/Link copied/, {
    timeout: 5_000,
  });
  // …no popup, no navigation — the page never left the room.
  expect(page.context().pages().length).toBe(pagesBefore);
  expect(page.url()).toBe(urlBefore);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toContain(code);
  await expect(page.getByTestId("room-code")).toHaveText(code.toUpperCase());
  expect((await hook(page)).screen).toBe("waiting");
});

test("1d. swipe-down dismiss — destroyed page reopens into the same room", async ({
  page,
}) => {
  // Dec 3 phone report: swiping down (dismissing the in-app
  // browser) cancelled the call instead of backgrounding it.
  // Dismissing destroys the page — the call cannot stay live in
  // a destroyed webview — so the return must be a seamless
  // rejoin to the same live room, not a blank page and not the
  // home screen. page.close() is the VM's faithful stand-in for
  // the destroyed webview: the JS context is gone, the context
  // (and its localStorage) survives, and a fresh page cold-starts
  // at the bare homepage, exactly like re-tapping the Muse link.
  const code = await createRoom(page);
  const ctx = page.context();
  await page.close();
  const page2 = await ctx.newPage();
  await page2.goto("/");
  await expect(page2.getByTestId("room-code")).toHaveText(code.toUpperCase(), { timeout: 20_000 });
  await expect(page2.getByTestId("restore-call")).toHaveCount(0);
  expect((await hook(page2)).screen).toBe("waiting");
  expect((await hook(page2)).roomCode).toBe(code);
  await page2.close();
});

test("1e. explicit End for everyone disconnects — no restore after End", async ({ browser }) => {
  // Disconnect rule (Dec 3, user-set): the call SHOULD disconnect
  // on an explicit end. End sends bye, clears the saved session,
  // and the ended screen shows; a reload after that is a fresh
  // visit — home screen, no restore card, nothing to rejoin.
  // (The other half of the rule — background/dismiss/round-trip
  // must NOT disconnect — is 1a/1b/1c/1d.)
  const [host, joiner] = await twoPageCall(browser);
  const code = (await hook(host)).roomCode;
  expect(code).not.toBe("");
  await host.getByTestId("host-end-all-btn").click();
  await waitForHook(host, (h) => h.screen === "ended", 15_000);
  // The bye reaches the other side (media-bye path).
  await waitForHook(joiner, (h) => h.screen === "ended", 15_000);
  // The session is gone: reload is a fresh visit, not a restore.
  const sessionAfterEnd = await host.evaluate(() => localStorage.getItem("bhashacall-session"));
  expect(sessionAfterEnd).toBeNull();
  await host.reload();
  await waitForHook(host, (h) => h.screen === "home", 15_000);
  await expect(host.getByTestId("restore-call")).toHaveCount(0);
  // A fresh visit starts clean (Dec 4: teardown strips the room
  // from the URL, so the reload lands on home, not the joiner
  // question — the call itself is gone, which is what this test
  // proves).
  await host.goto("/");
  await expect(host.getByTestId("create-btn")).toBeVisible();
  await host.context().close();
  await joiner.context().close();
});

test("1f. backgrounding (pagehide) does not cancel the call", async ({ page }) => {
  // The other half of the disconnect rule: leaving the page —
  // hide / pagehide, the signals a swipe-down or app-switch
  // fires — must NOT tear the call down. pagehide only tells the
  // peers the tab stepped away (3-minute grace) and finalises
  // diagnostics; the saved session stays, the screen stays.
  const code = await createRoom(page);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await page.waitForTimeout(500);
  await expect(page.getByTestId("room-code")).toHaveText(code.toUpperCase());
  expect((await hook(page)).screen).toBe("waiting");
  const saved = await page.evaluate(() => localStorage.getItem("bhashacall-session"));
  expect(saved).not.toBeNull();
  expect(JSON.parse(saved as string).room).toBe(code);
});

test("1g. joiner restore — destroyed joiner page auto-rejoins the same room", async ({
  browser,
}) => {
  // Dec 4 swipe-down fix: the restore card + auto-rejoin were
  // host-only, so a joiner whose page was destroyed landed on
  // the home screen with no way back. A same-room saved joiner
  // session now auto-rejoins exactly like a host session.
  const [host, joiner] = await twoPageCall(browser);
  const code = (await hook(host)).roomCode;
  const joinerCtx = joiner.context();
  await joiner.close();
  const page2 = await joinerCtx.newPage();
  await page2.goto("/");
  // No tap: the fresh (< 5 min) joiner session auto-rejoins,
  // and the call resumes on both sides.
  await waitForHook(
    page2,
    (h) => h.screen === "calling" && h.roomCode === code && h.callState === "connected",
    30_000,
  );
  await expect(page2.getByTestId("restore-call")).toHaveCount(0);
  await expect(page2.getByTestId("in-call-room-code")).toHaveText(code.toUpperCase());
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);
  await host.context().close();
  await joinerCtx.close();
});

test("1h. joiner restore card — stale session shows the card, tap rejoins", async ({
  browser,
}) => {
  // Same-room saved joiner session older than the 5-minute
  // auto-rejoin window: no silent rejoin — the card offers it,
  // and the tap rejoins the same room.
  const [host, joiner] = await twoPageCall(browser);
  const code = (await hook(host)).roomCode;
  // Age the saved session past the auto-rejoin window (inside
  // the 1-hour card window).
  await joiner.evaluate(() => {
    const raw = localStorage.getItem("bhashacall-session");
    if (!raw) throw new Error("no saved session");
    const s = JSON.parse(raw) as { savedAt?: number };
    s.savedAt = Date.now() - 10 * 60 * 1000;
    localStorage.setItem("bhashacall-session", JSON.stringify(s));
  });
  const joinerCtx = joiner.context();
  await joiner.close();
  const page2 = await joinerCtx.newPage();
  await page2.goto("/");
  await expect(page2.getByTestId("restore-call")).toBeVisible({ timeout: 15_000 });
  await expect(page2.getByTestId("restore-call")).toContainText(code.toUpperCase());
  // No auto-rejoin: still on the home screen behind the card.
  expect((await hook(page2)).screen).toBe("home");
  await page2.getByTestId("rejoin-btn").click();
  await waitForHook(
    page2,
    (h) => h.screen === "calling" && h.roomCode === code && h.callState === "connected",
    30_000,
  );
  await host.context().close();
  await joinerCtx.close();
});

test("1j. Move to Safari — host link restores as host in a fresh browser", async ({
  browser,
}) => {
  // Dec 4: the in-app sheet is destroyed on swipe-down, so the
  // call has to live in Safari. The host's move link carries
  // &host=1; a fresh browser (no stored session — Safari has a
  // different localStorage from the sheet) offers the restore
  // CARD, never an auto-rejoin, and the tap re-registers as host.
  const ctxA = await browser.newContext();
  const host = await ctxA.newPage();
  const code = await createRoom(host);
  await host.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await host.getByTestId("safari-move-btn").click();
  await expect(host.getByTestId("safari-move-note")).toBeVisible({ timeout: 5_000 });
  const link = await host.evaluate(() => navigator.clipboard.readText());
  expect(link).toContain(`room=${code}`);
  expect(link).toContain("host=1");
  // The sheet is gone (swiped down) — its registration dies with
  // it, so the Safari tab can re-register the same room.
  await host.close();
  // Fresh browser context: no stored session anywhere.
  const ctxB = await browser.newContext();
  const safari = await ctxB.newPage();
  await safari.goto(link);
  // Card, not auto-rejoin and not the joiner question.
  await expect(safari.getByTestId("restore-call")).toBeVisible({ timeout: 15_000 });
  await expect(safari.getByTestId("joiner-question")).toHaveCount(0);
  expect((await hook(safari)).restoreSource).toBe("url");
  await safari.getByTestId("rejoin-btn").click();
  await expect(safari.getByTestId("room-code")).toHaveText(code.toUpperCase(), {
    timeout: 20_000,
  });
  expect((await hook(safari)).screen).toBe("waiting");
  await ctxA.close();
  await ctxB.close();
});

test("1k. Move to Safari — joiner link re-registers as the same peer", async ({
  browser,
}) => {
  // Dec 4: the joiner's move link carries &peer=<id> so the
  // Safari tab re-registers as the SAME peer (recall) instead
  // of a duplicate the host would count twice.
  const [host, joiner] = await twoPageCall(browser);
  const code = (await hook(host)).roomCode;
  const joinerId = (await hook(joiner)).myPeerId;
  expect(joinerId).not.toBeNull();
  await joiner.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await joiner.getByTestId("safari-move-btn").click();
  await expect(joiner.getByTestId("safari-move-note")).toBeVisible({ timeout: 5_000 });
  const link = await joiner.evaluate(() => navigator.clipboard.readText());
  expect(link).toContain(`room=${code}`);
  expect(link).toContain(`peer=${joinerId}`);
  // The sheet is gone (swiped down).
  const joinerCtx = joiner.context();
  await joiner.close();
  // Fresh browser context: the Safari tab, no stored session.
  const ctxB = await browser.newContext();
  const safari = await ctxB.newPage();
  await safari.goto(link);
  // The normal joiner question (one tap), then the same peer id.
  await safari.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await safari.getByTestId("joiner-lang-en").click();
  await waitForHook(
    safari,
    (h) => h.screen === "calling" && h.roomCode === code && h.callState === "connected",
    30_000,
  );
  expect((await hook(safari)).myPeerId).toBe(joinerId);
  // And the host sees the same peer back, not a duplicate.
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);
  await host.context().close();
  await joinerCtx.close();
  await ctxB.close();
});

// SKIPPED in the VM, by design: a reload-restore re-dial needs
// the joiner to NOTICE the host is gone, and every notice rides
// a real media transport — ICE degrading to "disconnected" /
// the remote track ending / the media conn closing. In the VM
// the media path is a phantom (ICE stuck at "new", zero RTP),
// so none of those signals ever arrives: a focused probe (Dec 3)
// showed the joiner still "connected" with peerCount 2 and
// recoveryRecalls 0 a full 30 s after the host reloaded, while
// the re-registered host sat on "waiting" with peerCount 1 —
// the re-dial never triggers, so there is nothing to reach the
// host. On a real phone the transport is genuinely connected,
// so the reload produces the death signal and the recovery
// re-dial lands (the host answers on the waiting screen — that
// is how the first joiner joins). The body below is kept as the
// manual two-phone procedure: reload the host mid-call and the
// call must resume on both sides within ~15 s.
test.skip("2. reload restore — the call survives a reload", async ({ browser }) => {
  test.setTimeout(180_000);
  const [host, joiner] = await twoPageCall(browser);
  const code = (await hook(host)).roomCode;
  await host.reload();
  // Fresh host session auto-rejoins to the same room…
  await waitForHook(host, (h) => h.screen === "calling" && h.roomCode === code, 45_000);
  // …and the other side is still there (the call resumes, the
  // joiner was never ended). The joiner's recovery re-dial takes
  // a few attempts after the host's peer re-registers.
  await waitForHook(host, (h) => h.peerCount >= 2, 45_000);
  expect((await hook(joiner)).screen).toBe("calling");
  await host.context().close();
  await joiner.context().close();
});

test("3. mode sync — the host mode wins, guests adopt it", async ({ browser }) => {
  const [host, joiner] = await twoPageCall(browser);
  // The data channel never opens in the VM, so the mid-call wire
  // itself is untestable here — the two-phone test confirms it.
  // The sync is proven in two halves through the same handlers
  // the wire uses. Send half: the host switches; the switch is
  // queued (modePending) because the channel is down, and the
  // host is on the new mode at once.
  // Dec 10 (reference layout): Hear translation lives in Settings — open the sheet first.
  await host.getByTestId("settings-btn").click();
  await host.getByTestId("voice-mode-translated").click();
  await waitForHook(host, (h) => h.voiceMode === "translated" && h.modePending, 10_000);
  // The first entry into a translation mode opens the one-time
  // earphone modal — dismiss it, or it blocks the next click.
  await dismissEarphone(host);
  // Receive half: the guest adopts the host's mode from the
  // roster — the host's switch bumps the roster version and
  // pushes it at once (Dec 5 round 3), so the guest converges
  // within seconds even with the data channel down. Roster
  // applies are silent: no switch notice (a notice is the mode
  // message's job — proved next via injectMode).
  await waitForHook(joiner, (h) => h.voiceMode === "translated", 15_000);
  await expect(joiner.getByTestId("mode-switch-notice")).toHaveCount(0);
  // The notice itself is proven through the real receive handler
  // with a mode the guest is NOT on yet: a mode message (the
  // data-channel path, simulated here because the channel never
  // opens in the VM) applies with the "They switched" notice.
  await joiner.evaluate(() => {
    (window as unknown as { __BHASHACALL__?: { injectMode: (m: string) => void } })
      .__BHASHACALL__?.injectMode("moderated");
  });
  await waitForHook(joiner, (h) => h.voiceMode === "moderated", 10_000);
  await expect(joiner.getByTestId("mode-switch-notice")).toBeVisible({ timeout: 5_000 });
  // The joiner's entry into a translation mode opens the modal
  // on their side too — dismiss it before their switch back,
  // or the click below waits 30 s for actionability.
  await dismissEarphone(joiner);
  // And back: the joiner's switch converges too.
  await joiner.getByTestId("voice-mode-call").click();
  await waitForHook(joiner, (h) => h.voiceMode === "call" && h.modePending, 10_000);
  await host.evaluate(() => {
    (window as unknown as { __BHASHACALL__?: { injectMode: (m: string) => void } })
      .__BHASHACALL__?.injectMode("call");
  });
  await waitForHook(host, (h) => h.voiceMode === "call", 10_000);
  await host.context().close();
  await joiner.context().close();
});

test("4. host sees who is talking — ring, badge and caption react at once", async ({
  browser,
}) => {
  const [host, joiner] = await twoPageCall(browser);
  const joinerId = (await hook(joiner)).myPeerId;
  expect(joinerId).not.toBeNull();
  // The translation card (with the big caption) only renders
  // outside Call mode — switch the host to Read translation
  // first, and dismiss the one-time earphone modal it opens.
  await host.getByTestId("voice-mode-text").click();
  await waitForHook(host, (h) => h.voiceMode === "text", 10_000);
  await dismissEarphone(host);
  // Drive the host's render through the same handler the wire
  // uses (injectSpeaking): deterministic in the VM, where real
  // speech never happens. The data channel itself now opens in
  // the VM (local PeerServer), and the real audio -> signal path
  // is proven by his phone test.
  await host.evaluate(
    ([id]) => {
      (window as unknown as { __BHASHACALL__?: { injectSpeaking: (f: string, s: boolean) => void } })
        .__BHASHACALL__?.injectSpeaking(id, true);
    },
    [joinerId as string],
  );
  // The speaking indicator appears on the peer's language
  // card (Dec 10, reference layout: the participants card is
  // group-only, so in 1:1 the card is where "they are speaking"
  // shows)…
  await expect(host.getByTestId("peer-speaking-dot")).toBeVisible({
    timeout: 5_000,
  });
  // …and it is still there at 390px (mobile viewport)…
  await host.setViewportSize({ width: 390, height: 844 });
  await expect(host.getByTestId("peer-speaking-dot")).toBeVisible({
    timeout: 5_000,
  });
  // …and the big caption reacts at once ("Listening to …")
  // instead of sitting on a static "Listening…" until the first
  // translated text lands seconds later. Re-inject first: the
  // speaking signal expires a few seconds after the last
  // refresh, and the ring/badge checks above already spent that
  // budget — the caption must be checked against a live signal.
  await host.evaluate(
    ([id]) => {
      (window as unknown as { __BHASHACALL__?: { injectSpeaking: (f: string, s: boolean) => void } })
        .__BHASHACALL__?.injectSpeaking(id, true);
    },
    [joinerId as string],
  );
  await expect(host.getByTestId("translated-caption")).toContainText(/Listening to/, {
    timeout: 5_000,
  });
  await host.context().close();
  await joiner.context().close();
});

test("5. default mode is Call only", async ({ browser }) => {
  // Source: the default never drifts from Call only again.
  const src = await readRepoFile("app/page.tsx");
  expect(src).toMatch(/useState<VoiceMode>\("call"\)/);
  // Live: a fresh call starts on Call only on both sides.
  const [host, joiner] = await twoPageCall(browser);
  expect((await hook(host)).voiceMode).toBe("call");
  expect((await hook(joiner)).voiceMode).toBe("call");
  await expect(host.getByTestId("voice-mode-call")).toHaveAttribute("aria-pressed", "true");
  await host.context().close();
  await joiner.context().close();
});

test("6. batch 2 UX — mode names, toggle, pill, share, offline", async ({ browser }) => {
  const [host] = await twoPageCall(browser);
  // Mode names (batch 2 P1).
  for (const label of ["Original voice", "Read translation", "Hear translation", "Take turns"]) {
    await expect(host.locator(`text=${label}`).first()).toBeVisible();
  }
  // The translation card (toggle + pill + caption) renders only
  // outside Call mode — switch to Read translation first.
  await host.getByTestId("voice-mode-text").click();
  await waitForHook(host, (h) => h.voiceMode === "text", 30_000);
  // "Show what they said" toggle + live pill + streaming caption.
  await expect(host.getByTestId("show-original-toggle")).toBeVisible();
  await expect(host.getByTestId("live-pill")).toBeVisible();
  await expect(host.getByTestId("translated-caption")).toBeVisible();
  // In-call invite + SMS share.
  await expect(host.getByTestId("in-call-room-code")).toBeVisible();
  await expect(host.getByTestId("add-someone-sms-btn")).toBeVisible();
  // Offline banner (batch 2 PWA offline state).
  await host.context().setOffline(true);
  await expect(host.getByTestId("offline-banner").first()).toBeVisible({ timeout: 5_000 });
  await host.context().setOffline(false);
  await host.context().close();
});

test("1x. a rejoin that cannot register brings the interrupted-call card back — never 'room code is busy' (Dec 5 round 4)", async ({ browser }) => {
  test.setTimeout(180_000);
  // Dec 5 UAT, commit b20fc7a: a reloaded host tab showed "That
  // room code is busy — tap Create again for a new one." and the
  // restore card vanished. Root cause: the rejoin's single
  // registration retry died on the lingering "unavailable-id"
  // and the give-up path tore down to home with the session
  // already cleared. A rejoin of your own live room must retry
  // on the backoff and, only after the budget is spent, bring
  // the card back for one tap to try again.
  // Deterministic stand-in for the lingering registration: a
  // second tab in the SAME context (same localStorage, so the
  // same saved host session) opens the room link while the first
  // tab still holds bc-<code> — every registration attempt
  // fails unavailable-id, so the loop must exhaust and the card
  // must come back.
  const [host, joiner] = await twoPageCall(browser);
  const code = (await hook(host)).roomCode;
  const hostCtx = host.context();
  const second = await hostCtx.newPage();
  await second.goto(`/?room=${code}&host=1`);
  // Dec 17: a duplicate tab / URL arrival confirms first —
  // it must not auto-join a second copy. Tap Rejoin, then
  // the registration retries run as before.
  await expect(second.getByTestId("restore-call")).toBeVisible({ timeout: 15_000 });
  await second.getByTestId("rejoin-btn").click();
  // Multi-drop alias (Dec 17): the confirmed duplicate now
  // either rejoins through the room alias as a guest, or —
  // if registration still cannot land — the card comes back
  // with the plain-words reason. Either way it is never
  // stranded and never told its own room is "busy".
  await waitForHook(
    second,
    (h) => h.screen === "calling" || (h.screen === "home" && h.restoreSession === true),
    60_000,
  );
  const secondHook = await hook(second);
  if (secondHook.screen !== "calling") {
    await expect(second.getByTestId("restore-call")).toContainText(code.toUpperCase());
    await expect(second.getByTestId("error")).toContainText("Couldn't rejoin your room");
  }
  // "That room code is busy" must never appear for your own room.
  const bodyText = await second.evaluate(() => document.body.innerText);
  expect(bodyText).not.toContain("room code is busy");
  // The original call is undisturbed: host + joiner still in-call,
  // roster still 2, no "left the call" notice on the host.
  expect((await hook(host)).screen).toBe("calling");
  expect((await hook(joiner)).screen).toBe("calling");
  expect((await hook(host)).peerCount).toBeGreaterThanOrEqual(2);
  await expect(host.getByText(/left the call/i)).toHaveCount(0);
});

test("1y. explicit End then reopen same link — fresh, ended notice, no auto-rejoin (Dec 17)", async ({
  browser,
}) => {
  const [host, joiner] = await twoPageCall(browser);
  const code = (await hook(host)).roomCode;
  await host.getByTestId("host-end-all-btn").click();
  await waitForHook(host, (h) => h.screen === "ended", 15_000);
  // Reopen the SAME host link in a fresh tab (Safari handoff shape).
  const page2 = await host.context().newPage();
  await page2.goto(`/?room=${code}&hostLang=en&host=1`);
  await expect(page2.getByTestId("ended-notice")).toBeVisible({ timeout: 15_000 });
  await expect(page2.getByTestId("ended-notice")).toContainText("Previous call ended");
  await expect(page2.getByTestId("restore-call")).toHaveCount(0);
  expect((await hook(page2)).screen).toBe("home");
  // Session + diag transcript store cleared on explicit End.
  const stored = await page2.evaluate(() => ({
    session: localStorage.getItem("bhashacall-session"),
    diag: localStorage.getItem("bhashacall-diag-logs"),
  }));
  expect(stored.session).toBeNull();
  expect(stored.diag).toBeNull();
  await host.context().close();
  await joiner.context().close();
});

test("1z. guest Leave keeps host in room; join-link arrival prompts — never auto-joins", async ({
  browser,
}) => {
  const [host, joiner] = await twoPageCall(browser);
  const code = (await hook(host)).roomCode;
  await joiner.getByTestId("end-btn").click();
  await waitForHook(joiner, (h) => h.screen === "ended", 15_000);
  await waitForHook(host, (h) => h.screen === "waiting", 15_000);
  const page2 = await joiner.context().newPage();
  await page2.goto(`/?room=${code}&hostLang=en`);
  // Fresh home / joiner question with the ended notice — the
  // old room does not reopen by itself.
  await page2.waitForTimeout(2500);
  expect((await hook(page2)).screen).toBe("home");
  await expect(page2.getByTestId("restore-call")).toHaveCount(0);
  await host.context().close();
  await joiner.context().close();
});
