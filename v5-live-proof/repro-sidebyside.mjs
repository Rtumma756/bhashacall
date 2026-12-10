// Repro for the Dec 9 phone-test fix round (P2 side-by-side +
// rolling interim, P3 lock race) — runs against the LOCAL dev
// server with the local PeerJS server, mirroring tests/v4.spec.ts
// stubs (zero upstream provider calls):
//   - __CALL_V4_TEST__ Live transport stubbed (connects, no finals)
//   - /api/v4-live-token, /api/v4/translate, /api/v4/stt-openrouter stubbed
//   - turns driven through the REAL V4 pipeline via the
//     __CALL_V4_SESSION__ injectTestTurn seam (synthetic PCM)
//   - interim rows driven through the __BHASHACALL__ injectTurn seam
//
// Checks:
//   S1 language cards name both parties (with languages) on both tabs
//      (Dec 10, reference layout: the pinned lane header is retired;
//      each turn carries its own speaker chip + language badge)
//   S2 a turn injected on the host (joiner's English) renders in the
//      Guest lane on the host AND the host builds the right
//      turn-sync messages; replaying those messages into the
//      joiner via injectTurnSync renders the turn on the joiner's
//      own side (the VM's data channel never opens, so the PeerJS
//      wire itself is phone-test territory — same limitation as
//      the suite's injectRoster/injectSpeaking seams)
//   S3 a turn injected on the joiner (host's Telugu) renders in the
//      Host lane on the joiner AND the joiner builds the right
//      turn-sync messages; replaying them into the host renders
//      the turn on the host's own side
//   S4 interim row: ● LIVE, dashed, same data-turn-id as the final turn
//   S5 translated-caption lives on exactly one node (interim live line,
//      else the zero-turn placeholder)
//   S6 lock race: ending the remote track with NO bye must NOT end
//      the call — the survivor stays on "calling"
//   S7 show-original toggle still flips on one click
import { chromium } from "playwright";

const BASE = "http://localhost:3000";
const results = { checks: {}, consoleErrors: [], apiPosts: [] };
const fail = (name, detail) => {
  results.checks[name] = { pass: false, detail };
  console.log(`FAIL ${name}: ${detail}`);
};
const pass = (name, detail) => {
  results.checks[name] = { pass: true, detail };
  console.log(`PASS ${name}: ${detail}`);
};

async function hook(page) {
  return page.evaluate(() => window.__BHASHACALL__);
}

async function waitForHook(page, pred, timeoutMs = 30_000, label = "") {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await hook(page);
      if (last && pred(last)) return last;
    } catch {}
    await page.waitForTimeout(250);
  }
  throw new Error(`hook condition not met (${label}) in ${timeoutMs}ms; last=${JSON.stringify(last)}`);
}

async function installStubs(page) {
  await page.addInitScript(() => {
    const w = window;
    w.__BHASHACALL_TEST__ = { v4WatchdogMs: 60000, v4ConfirmDelayMs: 120000 };
    w.__CALL_V4_TEST__ = {
      connect: async (opts) => {
        opts.callbacks.onopen();
        return { sendRealtimeInput: () => {}, close: () => {} };
      },
    };
  });
  // Log (but do not block) any other API POST — registered FIRST
  // so the specific fulfill handlers below take precedence
  // (Playwright matches routes in reverse registration order).
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    if (req.method() === "POST") results.apiPosts.push(req.url());
    await route.continue();
  });
  await page.route("**/api/v4-live-token", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ token: "stub-token" }) });
  });
  await page.route("**/api/v4/translate", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}");
    const text = typeof body.text === "string" ? body.text : "";
    const translated = text.includes("Good morning")
      ? "శుభోదయం, ఎలా ఉన్నారు?"
      : text.includes("నమస్కారం")
        ? "Hello, how are you?"
        : "stub translation";
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ translated, via: "groq-b" }) });
  });
  await page.route("**/api/v4/stt-openrouter", async (route) => {
    // The session's startup configured-check is a GET, not a
    // transcription — answer it as configured (see v4.spec V4-2).
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ configured: true }) });
      return;
    }
    // te confirmatory: echo the injected Telugu final.
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "నమస్కారం, ఎలా ఉన్నారు?" }) });
  });
  page.on("pageerror", (e) => results.consoleErrors.push(String(e).slice(0, 200)));
}

async function injectV4Turn(page, liveFinal) {
  await page.evaluate(async (finalText) => {
    const deadline = Date.now() + 10000;
    for (;;) {
      const session = window.__CALL_V4_SESSION__;
      if (session && session.debug?.().state === "listening") {
        const sr = 16000;
        const n = sr * 2;
        const pcm = new Float32Array(n);
        for (let i = 0; i < n; i++) pcm[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / sr);
        session.injectTestTurn(pcm, finalText);
        return;
      }
      if (Date.now() > deadline) throw new Error("__CALL_V4_SESSION__ never reached listening");
      await new Promise((r) => setTimeout(r, 100));
    }
  }, liveFinal);
}

async function injectTurn(page, peerId, patch) {
  await page.evaluate(
    ([pid, p]) => window.__BHASHACALL__?.injectTurn(pid, p),
    [peerId, patch],
  );
}

async function dismissEarphone(page) {
  const modal = page.getByTestId("earphone-nudge-modal");
  try {
    await modal.waitFor({ state: "visible", timeout: 3000 });
    await page.getByRole("button", { name: "Got it" }).click({ timeout: 3000 });
  } catch {}
}

const browser = await chromium.launch({
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
});
try {
  const ctxA = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await installStubs(host);
  await installStubs(joiner);

  await host.goto(BASE + "/");
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 30_000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "").trim().toLowerCase();
  if (!code) throw new Error("no room code");

  await joiner.goto(`${BASE}/?room=${code}&hostLang=te`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 30_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  await waitForHook(joiner, (h) => h.screen === "calling" && h.callState === "connected" && h.micTrackId !== null, 30_000, "joiner connected");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000, "host connected");
  console.log("CALL CONNECTED, room", code);

  await host.getByTestId("mute-btn").click();
  await joiner.getByTestId("mute-btn").click();
  await host.waitForTimeout(1500);

  // Read translation (text mode — no voice-over).
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  await dismissEarphone(joiner);
  await waitForHook(joiner, (h) => h.voiceMode === "text", 15_000, "guest converges to text");
  await waitForHook(host, (h) => h.voiceMode === "text", 15_000, "host text");
  // The V4 session must be listening before a turn is injected
  // (mirrors tests/v4.spec.ts startV4TextMode).
  await waitForHook(host, (h) => h.engineAttempts[0] === "v4", 15_000, "host v4 first attempt");
  await waitForHook(host, (h) => h.peers[0]?.v4SttLeg === "live", 15_000, "host v4 leg live");
  await waitForHook(joiner, (h) => h.engineAttempts[0] === "v4", 15_000, "joiner v4 first attempt");
  await waitForHook(joiner, (h) => h.peers[0]?.v4SttLeg === "live", 15_000, "joiner v4 leg live");

  // --- S5 (zero turns): translated-caption is the placeholder.
  const capCount = await host.locator('[data-testid="translated-caption"]').count();
  const capText = (await host.getByTestId("translated-caption").textContent().catch(() => "")) ?? "";
  if (capCount === 1 && /Listening|Waiting/.test(capText)) {
    pass("S5-zero-turn-caption", `exactly one translated-caption, placeholder "${capText.trim().slice(0, 60)}"`);
  } else {
    fail("S5-zero-turn-caption", `count=${capCount} text="${capText.trim().slice(0, 80)}"`);
  }

  // --- S1: language cards name both parties on both tabs
  // (Dec 10, reference layout). Host: peer = Guest 1 / English,
  // me = You (Host) / Telugu. Joiner: peer = Host / Telugu,
  // me = You (Guest) / English.
  for (const [name, page, peerWho, peerLang, myWho, myLang] of [
    ["host", host, "Guest 1", "English", "You (Host)", "Telugu"],
    ["joiner", joiner, "Host", "Telugu", "You (Guest)", "English"],
  ]) {
    const peerCard = page.getByTestId("lang-card-peer");
    const myCard = page.getByTestId("lang-card-mine");
    await peerCard.waitFor({ timeout: 10_000 });
    await myCard.waitFor({ timeout: 10_000 });
    const peerText = ((await peerCard.textContent()) ?? "").replace(/\s+/g, " ");
    const myText = ((await myCard.textContent()) ?? "").replace(/\s+/g, " ");
    const peerBox = await peerCard.boundingBox();
    const myBox = await myCard.boundingBox();
    const clipped =
      !peerBox || !myBox || peerBox.x < 0 || peerBox.x + peerBox.width > 390 || myBox.x < 0 || myBox.x + myBox.width > 390;
    if (peerText.includes(peerWho) && peerText.includes(peerLang) && myText.includes(myWho) && myText.includes(myLang) && !clipped) {
      pass(`S1-lang-cards-${name}`, `peer "${peerText.trim().slice(0, 40)}" / mine "${myText.trim().slice(0, 40)}"`);
    } else {
      fail(`S1-lang-cards-${name}`, `peer="${peerText.trim().slice(0, 60)}" mine="${myText.trim().slice(0, 60)}" clipped=${clipped}`);
    }
  }

  // --- S2: host injects the joiner's English turn.
  // The VM's data channel never opens, so the sync half is
  // verified in two halves: (a) the host built the right
  // turn-sync messages (read off turnSyncSends), (b) replaying
  // those exact messages into the joiner via injectTurnSync
  // renders them on the joiner's own side. The PeerJS wire
  // itself is phone-test territory.
  await injectV4Turn(host, "Good morning, how are you?");
  await waitForHook(
    host,
    (h) => h.feedTurns.some((t) => t.heard === "Good morning, how are you?" && t.final),
    20_000,
    "host sees guest turn final",
  );
  const hostSends = (await hook(host)).turnSyncSends;
  const hostJoinerId = (await hook(host)).participants.find((p) => !p.isMe)?.id;
  const s2Heard = hostSends.sent.filter((m) => m.heard === "Good morning, how are you?" && m.heardFinal);
  const s2Trans = hostSends.sent.filter((m) => m.translated === "శుభోదయం, ఎలా ఉన్నారు?" && m.translatedFinal);
  if (
    s2Heard.length >= 1 &&
    s2Trans.length >= 1 &&
    s2Heard[0].turnId === s2Trans[0].turnId &&
    s2Heard[0].speaker === hostJoinerId
  ) {
    pass(
      "S2-send",
      `host built turn-sync for turn ${s2Heard[0].turnId} (heard-final + translated-final, speaker = joiner; wire open: ${hostSends.lastSent})`,
    );
  } else {
    fail("S2-send", `heard=${s2Heard.length} translated=${s2Trans.length} speaker=${s2Heard[0]?.speaker} joiner=${hostJoinerId} sent=${hostSends.count}`);
  }
  for (const m of [...s2Heard, ...s2Trans]) {
    await joiner.evaluate((msg) => window.__BHASHACALL__?.injectTurnSync(msg), m);
  }
  await waitForHook(
    joiner,
    (h) => h.feedTurns.some((t) => t.heard === "Good morning, how are you?" && t.final),
    10_000,
    "joiner sees synced own turn final",
  );
  const hostGuestRow = host.locator('[data-testid="feed-turn"][data-speaker="guest"]', { hasText: "Good morning" });
  const joinerGuestRow = joiner.locator('[data-testid="feed-turn"][data-speaker="guest"]', { hasText: "Good morning" });
  const hostGuestCount = await hostGuestRow.count();
  const joinerGuestCount = await joinerGuestRow.count();
  const joinerTurn = (await hook(joiner)).feedTurns.find((t) => t.heard === "Good morning, how are you?");
  const joinerOwnId = (await hook(joiner)).myPeerId;
  if (hostGuestCount === 1 && joinerGuestCount === 1 && joinerTurn?.peerId === joinerOwnId) {
    pass("S2-guest-turn-both-sides", "Guest-lane turn on host + synced own-side turn on joiner (peerId = self)");
  } else {
    fail("S2-guest-turn-both-sides", `hostGuest=${hostGuestCount} joinerGuest=${joinerGuestCount} joinerPeerId=${joinerTurn?.peerId} self=${joinerOwnId}`);
  }
  // Chip on the turn itself, not just the header.
  const chip = (await hostGuestRow.locator('[data-testid="feed-turn-label"]').first().textContent()) ?? "";
  if (/GUEST 1/i.test(chip)) pass("S2-chip", `chip "${chip.trim()}"`);
  else fail("S2-chip", `chip "${chip.trim()}"`);

  // --- S3: joiner injects the host's Telugu turn (same
  // two-half verification as S2: send construction + replay).
  await injectV4Turn(joiner, "నమస్కారం, ఎలా ఉన్నారు?");
  await waitForHook(
    joiner,
    (h) => h.feedTurns.some((t) => t.heard === "నమస్కారం, ఎలా ఉన్నారు?" && t.final),
    20_000,
    "joiner sees host turn final",
  );
  const joinerSends = (await hook(joiner)).turnSyncSends;
  const joinerHostId = (await hook(joiner)).participants.find((p) => !p.isMe)?.id;
  const s3Heard = joinerSends.sent.filter((m) => m.heard === "నమస్కారం, ఎలా ఉన్నారు?" && m.heardFinal);
  const s3Trans = joinerSends.sent.filter((m) => m.translated === "Hello, how are you?" && m.translatedFinal);
  if (
    s3Heard.length >= 1 &&
    s3Trans.length >= 1 &&
    s3Heard[0].turnId === s3Trans[0].turnId &&
    s3Heard[0].speaker === joinerHostId
  ) {
    pass(
      "S3-send",
      `joiner built turn-sync for turn ${s3Heard[0].turnId} (heard-final + translated-final, speaker = host; wire open: ${joinerSends.lastSent})`,
    );
  } else {
    fail("S3-send", `heard=${s3Heard.length} translated=${s3Trans.length} speaker=${s3Heard[0]?.speaker} host=${joinerHostId} sent=${joinerSends.count}`);
  }
  for (const m of [...s3Heard, ...s3Trans]) {
    await host.evaluate((msg) => window.__BHASHACALL__?.injectTurnSync(msg), m);
  }
  await waitForHook(
    host,
    (h) => h.feedTurns.some((t) => t.heard === "నమస్కారం, ఎలా ఉన్నారు?" && t.final),
    10_000,
    "host sees synced own turn final",
  );
  const joinerHostRow = joiner.locator('[data-testid="feed-turn"][data-speaker="host"]', { hasText: "నమస్కారం" });
  const hostHostRow = host.locator('[data-testid="feed-turn"][data-speaker="host"]', { hasText: "నమస్కారం" });
  const joinerHostCount = await joinerHostRow.count();
  const hostHostCount = await hostHostRow.count();
  const hostTurn = (await hook(host)).feedTurns.find((t) => t.heard === "నమస్కారం, ఎలా ఉన్నారు?");
  const hostOwnId = (await hook(host)).myPeerId;
  if (joinerHostCount === 1 && hostHostCount === 1 && hostTurn?.peerId === hostOwnId) {
    pass("S3-host-turn-both-sides", "Host-lane turn on joiner + synced own-side turn on host (peerId = self)");
  } else {
    fail("S3-host-turn-both-sides", `joinerHost=${joinerHostCount} hostHost=${hostHostCount} hostPeerId=${hostTurn?.peerId} self=${hostOwnId}`);
  }
  const hostChip = (await hostHostRow.locator('[data-testid="feed-turn-label"]').first().textContent()) ?? "";
  if (/HOST/i.test(hostChip)) pass("S3-chip", `chip "${hostChip.trim()}"`);
  else fail("S3-chip", `chip "${hostChip.trim()}"`);

  // --- S4: interim row, same node as the final turn.
  await injectTurn(host, hostJoinerId, { heard: "Good mor", heardFinal: false });
  const interim = host.locator('[data-testid="feed-turn-interim"]', { hasText: "Good mor" });
  await interim.waitFor({ timeout: 10_000 });
  const interimId = await interim.getAttribute("data-turn-id");
  const interimChip = (await interim.locator('[data-testid="feed-turn-label"]').first().textContent()) ?? "";
  const interimLive = /LIVE/.test(interimChip);
  await injectTurn(host, hostJoinerId, { heard: "Good morning again", heardFinal: true });
  await injectTurn(host, hostJoinerId, { translated: "శుభోదయం మళ్ళీ", translatedFinal: true });
  await waitForHook(
    host,
    (h) => h.feedTurns.some((t) => t.heard === "Good morning again" && t.final),
    10_000,
    "interim finalises",
  );
  const finalRow = host.locator(`[data-testid="feed-turn"][data-turn-id="${interimId}"]`, { hasText: "Good morning again" });
  const finalCount = await finalRow.count();
  const interimGone = (await host.locator(`[data-testid="feed-turn-interim"][data-turn-id="${interimId}"]`).count()) === 0;
  if (interimLive && interimId && finalCount === 1 && interimGone) {
    pass("S4-interim-same-node", `interim ● LIVE → final, same data-turn-id ${interimId}, one row`);
  } else {
    fail("S4-interim-same-node", `live=${interimLive} id=${interimId} finalCount=${finalCount} interimGone=${interimGone}`);
  }

  // --- S5 (with interim): translated-caption on the live line only.
  await injectTurn(host, hostJoinerId, { heard: "One more", heardFinal: false });
  await host.locator('[data-testid="feed-turn-interim"]', { hasText: "One more" }).waitFor({ timeout: 10_000 });
  const capCount2 = await host.locator('[data-testid="translated-caption"]').count();
  const capOnInterim = await host.locator('[data-testid="feed-turn-interim"] [data-testid="translated-caption"]').count();
  if (capCount2 === 1 && capOnInterim === 1) {
    pass("S5-live-line-caption", "exactly one translated-caption, on the interim row's live line");
  } else {
    fail("S5-live-line-caption", `count=${capCount2} onInterim=${capOnInterim}`);
  }

  // --- S7: show-original toggle flips on one click.
  const toggle = host.getByTestId("show-original-toggle");
  const before = await toggle.isChecked();
  await toggle.click();
  const afterOne = await toggle.isChecked();
  await toggle.click();
  const afterTwo = await toggle.isChecked();
  if (before === true && afterOne === false && afterTwo === true) {
    pass("S7-toggle", "one click flips off, second flips on");
  } else {
    fail("S7-toggle", `before=${before} afterOne=${afterOne} afterTwo=${afterTwo}`);
  }

  // --- S6: lock race — end the remote track with NO bye.
  await host.evaluate(() => {
    for (const el of document.querySelectorAll("audio")) {
      const stream = el.srcObject;
      if (stream) for (const t of stream.getAudioTracks()) t.stop();
    }
  });
  await host.waitForTimeout(5000);
  const afterLock = await hook(host);
  if (afterLock.screen === "calling") {
    pass("S6-lock-race", `screen still "calling" 5s after the remote track ended with no bye (ICE was ${afterLock.mediaIce})`);
  } else {
    fail("S6-lock-race", `screen=${afterLock.screen} — the call ended on a non-bye track end`);
  }

  // Call controls (Dec 10): no sticky bar any more — the
  // controls sit below the feed. They must exist and be
  // reachable (scroll into view + visible + enabled).
  const endBtn = host.getByTestId("end-btn");
  await endBtn.scrollIntoViewIfNeeded();
  const controlsVisible =
    (await host.getByTestId("mute-btn").isVisible()) &&
    (await endBtn.isVisible()) &&
    (await host.getByTestId("speaker-btn").isVisible());
  if (controlsVisible) {
    pass("call-controls", "Mute / End / Speaker present and reachable");
  } else {
    fail("call-controls", "a call control is missing or not visible");
  }

  await host.screenshot({ path: "v5-live-proof/repro-sidebyside-host.png" }).catch(() => {});
  await joiner.screenshot({ path: "v5-live-proof/repro-sidebyside-joiner.png" }).catch(() => {});
  console.log("API POSTS:", JSON.stringify(results.apiPosts));
  console.log("CONSOLE ERRORS:", JSON.stringify(results.consoleErrors));
  console.log("RESULT " + JSON.stringify(results, null, 2));
  const failed = Object.values(results.checks).filter((c) => !c.pass).length;
  process.exitCode = failed > 0 ? 1 : 0;
} finally {
  await browser.close();
}
