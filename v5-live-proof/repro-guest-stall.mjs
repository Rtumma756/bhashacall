// Repro for the Dec 10 ~9:08-9:09pm phone-test guest-leg stall,
// RE-RUN AGAINST THE FIX (Dec 10 guest-stall fix round).
// Runs against the LOCAL dev server (same code as the fix branch).
// Upstream failures are stubbed AT THE NETWORK LAYER to the EXACT
// failure modes proven by live probes against the Preview
// (v5-live-proof/probe-diag-guest-stall.json):
//   - /api/v4/translate -> HTTP 502 {"error":"unavailable"} (both legs failed;
//     also the live result for the "हम्म हम्म हम्म" filler turn)
//   - /api/groq-translate -> HTTP 200 {"translated":"","via":"groq"} (Groq returned
//     EMPTY content for the exact guest sentence "One sentence I translated was there.")
// Everything else — V4 engine, page rescue loop, retry loop, rendering — is REAL.
// The injected turns flow through the REAL V4 pipeline via injectTestTurn.
//
// FIXED expectations (the old checks asserted the BUG reproduced;
// these assert the fix):
//   S1: a 502'd translate reaches a TERMINAL "failed" state
//       ("Translation unavailable — tap to retry", per-turn retry
//       button), "Translating…" is gone, and the v4/translate
//       POSTs in the 20 s window are BOUNDED (tail 1 + rescue ≤3)
//       instead of ~1/s/turn indefinitely (16 before).
//   S2: three failing turns still exhaust the budget and the
//       "Translation paused — retrying" banner appears (unchanged).
//   S3: with the stub flipped to 200 success, "Retry translation"
//       RE-TRANSLATES the stuck turns (all 3 complete) — before,
//       it only restarted the session and the turns stayed stuck.
//   S4: a turn with NO engine owner (synced in, so no
//       onTurnOutcome ever fires) is rescued by the page loop at
//       most 3 times, then marked failed — the rescue bound.
//   S5: a filler turn ("हम्म हम्म हम्म") never reaches translate
//       (0 POSTs carrying it), never appears in the feed, and is
//       recorded as dropped-no-speech-detected at 1/3 weight.
//   S6: a 429 parks the rescue — exactly 1 POST in 25 s for the
//       parked turn, which stays open (not failed, not spinning).
import { chromium } from "playwright";
import { writeFileSync } from "node:fs";

const BASE = process.env.BASE ?? "http://localhost:3000";
const results = { checks: {}, consoleErrors: [], apiPosts: [], v4TranslatePosts: [], groqTranslatePosts: [] };
const fail = (name, detail) => { results.checks[name] = { pass: false, detail }; console.log(`FAIL ${name}: ${detail}`); };
const pass = (name, detail) => { results.checks[name] = { pass: true, detail }; console.log(`PASS ${name}: ${detail}`); };

// Mutable stub mode, read by the /api/v4/translate route handler.
let translateMode = "fail502"; // "fail502" | "succeed" | "fail429"

async function hook(page) { return page.evaluate(() => window.__BHASHACALL__); }

async function waitForHook(page, pred, timeoutMs = 30_000, label = "") {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try { last = await hook(page); if (last && pred(last)) return last; } catch {}
    await page.waitForTimeout(250);
  }
  throw new Error(`hook condition not met (${label}) in ${timeoutMs}ms; last=${JSON.stringify(last)}`);
}

async function installStubs(page) {
  await page.addInitScript(() => {
    try { window.localStorage.setItem("bhashacall-earphone-nudge-seen", "1"); } catch {}
    window.__BHASHACALL_TEST__ = { v4WatchdogMs: 60000, v4ConfirmDelayMs: 120000, liveRetryDelayMs: 60000 };
    window.__CALL_V4_TEST__ = {
      connect: async (opts) => { opts.callbacks.onopen(); return { sendRealtimeInput: () => {}, close: () => {} }; },
    };
  });
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    if (req.method() === "POST") results.apiPosts.push({ url: req.url(), at: Date.now() });
    await route.continue();
  });
  await page.route("**/api/v4-live-token", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ token: "stub-token" }) });
  });
  // LIVE-PROVEN FAILURE 1: /api/v4/translate 502s (both legs failed).
  // The mode flips mid-run: fail502 -> succeed (S3) -> fail502 (S4)
  // -> succeed (S5) -> fail429 (S6).
  await page.route("**/api/v4/translate", async (route) => {
    results.v4TranslatePosts.push({ at: Date.now(), body: route.request().postData() ?? "" });
    if (translateMode === "succeed") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ translated: "हिन्दी अनुवाद", via: "groq-b", ms: 50 }) });
    } else if (translateMode === "fail429") {
      await route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ error: "rate_limited" }) });
    } else {
      await route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "unavailable", ms: 2195 }) });
    }
  });
  // LIVE-PROVEN FAILURE 2: /api/groq-translate 200s with EMPTY translation for the guest sentence.
  await page.route("**/api/groq-translate", async (route) => {
    results.groqTranslatePosts.push({ at: Date.now(), body: route.request().postData() ?? "" });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ translated: "", via: "groq" }) });
  });
  await page.route("**/api/v4/stt-openrouter", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ configured: true }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "stub" }) });
  });
  await page.route("**/api/groq-transcribe", async (route) => {
    await route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
  });
  await page.route("**/api/gemini-transcribe", async (route) => {
    await route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
  });
  page.on("pageerror", (e) => results.consoleErrors.push(String(e).slice(0, 200)));
}

async function injectV4Turn(page, liveFinal) {
  await page.evaluate(async (finalText) => {
    const deadline = Date.now() + 15000;
    for (;;) {
      const session = window.__CALL_V4_SESSION__;
      if (session && session.debug?.().state === "listening") {
        const sr = 16000, n = sr * 2, pcm = new Float32Array(n);
        for (let i = 0; i < n; i++) pcm[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / sr);
        session.injectTestTurn(pcm, finalText);
        return;
      }
      if (Date.now() > deadline) throw new Error("__CALL_V4_SESSION__ never reached listening");
      await new Promise((r) => setTimeout(r, 100));
    }
  }, liveFinal);
}

async function injectSyncTurn(page, turnId, heard) {
  await page.evaluate(async ({ turnId, heard }) => {
    const h = window.__BHASHACALL__;
    const guestId = h.peers[0]?.id;
    if (!guestId) throw new Error("no guest peer for sync turn");
    h.injectTurnSync({
      type: "turn-sync",
      from: guestId,
      speaker: guestId,
      turnId,
      heard,
      heardFinal: true,
      at: Date.now(),
    });
  }, { turnId, heard });
}

async function dismissEarphone(page) {
  const modal = page.getByTestId("earphone-nudge-modal");
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    try {
      if ((await modal.count()) > 0 && (await modal.isVisible())) {
        await page.evaluate(() => {
          const btn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "Got it");
          btn?.click();
        });
        await modal.waitFor({ state: "hidden", timeout: 2000 }).catch(() => {});
        return;
      }
    } catch {}
    await page.waitForTimeout(300);
  }
}

async function openSettings(page) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="settings-btn"]');
      if (!btn) return false;
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return true;
    });
    if (!found) throw new Error("settings-btn not in the DOM");
    try { await page.getByTestId("settings-sheet").waitFor({ state: "visible", timeout: 2000 }); return; } catch {}
    await page.waitForTimeout(300);
  }
  throw new Error("settings sheet never opened after 3 dispatched toggles");
}

async function switchMode(page, mode) {
  await dismissEarphone(page);
  if (mode === "translated") {
    await openSettings(page);
    await page.getByTestId("voice-mode-translated").click();
    await page.getByTestId("settings-sheet").waitFor({ state: "hidden", timeout: 5000 });
  } else {
    await page.getByTestId(`voice-mode-${mode}`).click();
  }
  await waitForHook(page, (h) => h.voiceMode === mode, 10_000, `switch to ${mode}`);
  await dismissEarphone(page);
}

async function feedTurn(page, heard) {
  const h = await hook(page);
  return (h?.feedTurns ?? []).find((t) => t.heard === heard) ?? null;
}

const GUEST_SENTENCE = "One sentence I translated was there.";
const postsForText = (text) => results.v4TranslatePosts.filter((p) => (p.body ?? "").includes(text));

const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
try {
  const ctxA = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await installStubs(host);
  await installStubs(joiner);

  await host.goto(BASE + "/");
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 30_000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "").trim().toLowerCase();
  if (!code) throw new Error("no room code");
  console.log("room", code);

  await joiner.goto(`${BASE}/?room=${code}&hostLang=hi`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 30_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  await waitForHook(joiner, (h) => h.screen === "calling" && h.callState === "connected" && h.micTrackId !== null, 30_000, "joiner connected");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000, "host connected");
  console.log("CALL CONNECTED, room", code);

  // Host switches own language to Hindi (user's setup: host Hindi, guest English).
  // The lang card renders only on the call screen, so this runs after connect.
  await host.getByTestId("my-lang-btn").click();
  await host.getByRole("menuitem", { name: /Hindi/ }).click();
  await waitForHook(host, (h) => h.myLang === "hi", 5000, "host lang hindi");
  console.log("host lang now:", (await hook(host))?.myLang);

  await host.getByTestId("mute-btn").click();
  await joiner.getByTestId("mute-btn").click();
  await host.waitForTimeout(1500);

  // Hear translation mode (the user's mode in both screenshots).
  await switchMode(host, "translated");
  await waitForHook(host, (h) => h.engineAttempts[0] === "v4", 15_000, "host v4 first attempt");
  await waitForHook(host, (h) => h.peers[0]?.v4SttLeg === "live", 15_000, "host v4 leg live");
  console.log("host V4 session listening; guest peer lang:", (await hook(host))?.peers?.[0]?.lang);

  // --- S1: the exact guest sentence, translate 502s ---
  const v4Before = results.v4TranslatePosts.length;
  const t0 = Date.now();
  await injectV4Turn(host, GUEST_SENTENCE);
  const heardTurn = await waitForHook(
    host,
    (h) => h.feedTurns.some((t) => t.heard === GUEST_SENTENCE),
    15_000,
    "guest sentence heard on host",
  ).then(() => feedTurn(host, GUEST_SENTENCE));
  const heardAtMs = Date.now() - t0;
  if (heardTurn) pass("S1-heard", `guest sentence delivered as heard text in ${heardAtMs}ms (final=${heardTurn.final}, translated=${JSON.stringify(heardTurn.translated)})`);
  else fail("S1-heard", "guest sentence never appeared in the feed");

  // Watch 20 s: the turn must reach a TERMINAL failed state, not
  // sit on "Translating…" — and the rescue must be bounded.
  await host.waitForTimeout(20000);
  const turn20 = await feedTurn(host, GUEST_SENTENCE);
  const v4In20 = results.v4TranslatePosts.length - v4Before;
  const failedVisible = await host.locator('[data-testid="feed-turn-failed"]').count() > 0;
  const failedText = failedVisible ? ((await host.locator('[data-testid="feed-turn-failed"]').first().textContent()) ?? "") : "";
  const translatingVisible = await host.locator('text=Translating…').count() > 0;
  const retryBtnVisible = await host.locator('[data-testid="retry-turn-btn"]').count() > 0;
  if (turn20 && turn20.final === true && turn20.failed === true && !turn20.translated?.trim() && failedVisible && failedText.includes("Translation unavailable") && !translatingVisible && retryBtnVisible && v4In20 <= 4) {
    pass("S1-terminal-failed", `after 20s turn is final=true, failed=true, no translation; "Translation unavailable — tap to retry" shown with a per-turn retry button; "Translating…" gone; ${v4In20} /api/v4/translate POSTs in the window (was 16 before the fix)`);
  } else {
    fail("S1-terminal-failed", `turn20=${JSON.stringify(turn20)} failedVisible=${failedVisible} failedText=${JSON.stringify(failedText)} translatingVisible=${translatingVisible} retryBtnVisible=${retryBtnVisible} v4Posts=${v4In20}`);
  }
  await host.screenshot({ path: "v5-live-proof/repro-guest-stall.png" });
  console.log("screenshot: v5-live-proof/repro-guest-stall.png");

  // --- S2: two more failing turns -> budget exhausted -> session fails -> retry banner ---
  let bannerSeen = null;
  const bannerPoll = (async () => {
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      try {
        const note = host.getByTestId("live-retrying-note");
        if ((await note.count()) > 0 && (await note.isVisible())) {
          return { text: (await note.textContent())?.trim(), atMs: Date.now() - t0 };
        }
      } catch {}
      await host.waitForTimeout(500);
    }
    return null;
  })();
  await injectV4Turn(host, "Second test sentence, still in English.");
  await host.waitForTimeout(3000);
  await injectV4Turn(host, "Third test sentence, also English.");
  bannerSeen = await bannerPoll;
  if (bannerSeen) pass("S2-retry-banner", `"Translation paused — retrying" banner appeared: ${JSON.stringify(bannerSeen.text)} at +${bannerSeen.atMs}ms`);
  else fail("S2-retry-banner", "no live-retrying-note banner within 40s of the 3rd failing turn");

  // --- S3: "Retry translation" now RE-TRANSLATES the stuck turns ---
  // Flip the stub to healthy first: the retry's catch-up must land
  // real translations on all 3 stuck turns. The click is
  // dispatched (not Playwright's actionability-checked click):
  // the banner is transient — the auto-retry (held at 60 s by the
  // liveRetryDelayMs test seam above) would otherwise detach the
  // button mid-click on the saturated VM, as the first run proved.
  translateMode = "succeed";
  const retryBtn = host.getByTestId("retry-translation");
  await retryBtn.waitFor({ state: "visible", timeout: 10000 });
  const clicked = await host.evaluate(() => {
    const btn = document.querySelector('[data-testid="retry-translation"]');
    if (!btn) return false;
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    return true;
  });
  if (clicked) {
    console.log("clicked Retry translation (stub now succeeding)");
    await host.waitForTimeout(10000);
    const after1 = await feedTurn(host, GUEST_SENTENCE);
    const after2 = await feedTurn(host, "Second test sentence, still in English.");
    const after3 = await feedTurn(host, "Third test sentence, also English.");
    const allRescued = [after1, after2, after3].every((t) => t && t.final === true && !t.failed && (t.translated ?? "").trim());
    if (allRescued) pass("S3-retry-rescues", `10s after Retry translation, all 3 stuck turns complete with translations: ${JSON.stringify([after1, after2, after3].map((t) => t.translated))}`);
    else fail("S3-retry-rescues", `after retry: ${JSON.stringify([after1, after2, after3].map((t) => t && { final: t.final, failed: t.failed, translated: t.translated }))}`);
  } else {
    fail("S3-retry-rescues", "no Retry translation button in the DOM to click");
  }

  // --- S4: rescue bound — a turn with NO engine owner (synced in,
  //     so no onTurnOutcome ever fires) gets at most 3 rescue
  //     attempts, then a terminal failed state. ---
  translateMode = "fail502";
  const S4_TEXT = "Rescue bound probe sentence, still in English.";
  const s4Before = postsForText(S4_TEXT).length;
  await injectSyncTurn(host, "v4-sync1", S4_TEXT);
  await waitForHook(host, (h) => h.feedTurns.some((t) => t.heard === S4_TEXT), 10_000, "sync turn in feed");
  console.log("S4 sync turn injected; watching 30s for the bounded rescue");
  await host.waitForTimeout(30000);
  const s4Turn = await feedTurn(host, S4_TEXT);
  const s4Posts = postsForText(S4_TEXT).length - s4Before;
  results.rescueBoundPosts = s4Posts;
  if (s4Turn && s4Turn.final === true && s4Turn.failed === true && s4Posts <= 3 && s4Posts >= 1) {
    pass("S4-rescue-bounded", `sync turn (no engine owner) got ${s4Posts} rescue POSTs in 30s (max 3, was ~1/s forever) and ended failed=true, final=true`);
  } else {
    fail("S4-rescue-bounded", `s4Turn=${JSON.stringify(s4Turn)} rescuePosts=${s4Posts}`);
  }

  // --- S5: a filler turn never reaches translate. ---
  translateMode = "succeed";
  await waitForHook(host, (h) => h.peers[0]?.v4SttLeg === "live", 30_000, "v4 session listening again");
  const FILLER = "हम्म हम्म हम्म";
  const fillerPostsBefore = postsForText("हम्म").length;
  await injectV4Turn(host, FILLER);
  await host.waitForTimeout(5000);
  const fillerPosts = postsForText("हम्म").length - fillerPostsBefore;
  const fillerFeed = await feedTurn(host, FILLER);
  const hookAfterFiller = await hook(host);
  // The terminal detail lives on the turn record (copied from
  // onTurnOutcome) AND on the ledger entry (the weight source).
  const fillerRecord = (hookAfterFiller?.v5?.turnRecords ?? []).find((r) => (r.outcomeDetail ?? "").startsWith("filler-only"));
  const fillerLedger = (() => {
    const ledgers = hookAfterFiller?.v5?.ledger ?? {};
    for (const pid of Object.keys(ledgers)) {
      const e = (ledgers[pid].entries ?? []).find((x) => (x.detail ?? "").startsWith("filler-only"));
      if (e) return e;
    }
    return null;
  })();
  results.fillerPosts = fillerPosts;
  if (fillerPosts === 0 && !fillerFeed && fillerRecord?.outcome === "dropped-no-speech-detected" && Math.abs((fillerLedger?.weight ?? -1) - 1 / 3) < 0.001) {
    pass("S5-filler-dropped", `filler turn made 0 translate POSTs, never appeared in the feed, recorded as dropped-no-speech-detected at 1/3 weight (turn ${fillerRecord.turnId})`);
  } else {
    fail("S5-filler-dropped", `fillerPosts=${fillerPosts} fillerFeed=${JSON.stringify(fillerFeed)} fillerRecord=${JSON.stringify(fillerRecord)} fillerLedger=${JSON.stringify(fillerLedger)}`);
  }

  // --- S6: a 429 parks the rescue — 1 POST in 25 s, turn stays open. ---
  translateMode = "fail429";
  const S6_TEXT = "Rescue park probe sentence, still in English.";
  const s6Before = postsForText(S6_TEXT).length;
  await injectSyncTurn(host, "v4-sync2", S6_TEXT);
  await waitForHook(host, (h) => h.feedTurns.some((t) => t.heard === S6_TEXT), 10_000, "park sync turn in feed");
  console.log("S6 sync turn injected (translate 429); watching 25s for the park");
  await host.waitForTimeout(25000);
  const s6Turn = await feedTurn(host, S6_TEXT);
  const s6Posts = postsForText(S6_TEXT).length - s6Before;
  results.parkPosts = s6Posts;
  if (s6Turn && s6Turn.final === false && !s6Turn.failed && s6Posts === 1) {
    pass("S6-429-parks", `429'd rescue made exactly 1 POST in 25s (parked 60s, not 1/s) and the turn stays open, not failed`);
  } else {
    fail("S6-429-parks", `s6Turn=${JSON.stringify(s6Turn)} parkPosts=${s6Posts}`);
  }

  // Final state dump.
  const finalHook = await hook(host);
  results.finalFeedTurns = (finalHook?.feedTurns ?? []).map((t) => ({ heard: t.heard, final: t.final, failed: t.failed ?? false, translated: t.translated, detectedLang: t.detectedLang }));
  results.v4TranslatePostCount = results.v4TranslatePosts.length;
  results.groqTranslatePostCount = results.groqTranslatePosts.length;
  console.log("final feed turns:", JSON.stringify(results.finalFeedTurns, null, 2));
  console.log(`v4/translate POSTs total: ${results.v4TranslatePostCount}, groq-translate POSTs total: ${results.groqTranslatePostCount}`);
} catch (e) {
  fail("harness", String(e).slice(0, 500));
  console.log("HARNESS ERROR", e);
} finally {
  await browser.close();
}
writeFileSync("v5-live-proof/repro-guest-stall.json", JSON.stringify(results, null, 2));
console.log("wrote v5-live-proof/repro-guest-stall.json");
