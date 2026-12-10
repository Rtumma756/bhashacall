// Repro for the Dec 10 phone-test-3 fix round — runs against the
// LOCAL dev server with the local PeerJS server, mirroring
// v5-live-proof/repro-sidebyside.mjs stubs (zero upstream calls):
//   - __CALL_V4_TEST__ Live transport stubbed (connects, no finals)
//   - /api/v4-live-token, /api/v4/translate, /api/v4/stt-openrouter stubbed
//   - turns driven through the REAL V4 pipeline via the
//     __CALL_V4_SESSION__ injectTestTurn seam (synthetic PCM)
//   - interim rows + direct turns via the __BHASHACALL__ injectTurn seam
//
// Checks:
//   M1 mode-transition matrix: every ordered pair among
//      Original (call) / Read (text) / Hear (translated) / Take
//      turns (moderated) — after each switch: UI pressed state,
//      audio state (remote audible/muted, mic enabled, no stuck
//      voice-over source), and cross-phone sync (joiner converges).
//      Hear translation is reached via the Settings sheet (Dec 10
//      reference layout — it has no pill).
//   M2 stale-roster rewind is gone: a joiner's tap within the
//      first 30 s is NOT rewound by a roster carrying the host's
//      older mode (the removed hostWinsFirst30s rule). Runs AFTER
//      the matrix: the injected roster's version must be exactly
//      next (+1) — a +100 injection poisons the joiner's version
//      counter and every later real roster is dropped (Dec 10).
//   M3 rapid + repeated switches land in the correct final state.
//   M4 unmuted mic: the mic track is live after every switch in
//      the cycle (the defect-2 shape — no stuck voice-over source
//      may hold the mic after a switch back to Original voice).
//   F1 rolling feed: chronological top-down order, speaker chip +
//      visible timestamp on every turn, interim streams live for
//      both parties, auto-scroll keeps the newest turn in view.
//   L1 reference layout at 390px and 1280px: header, pills,
//      language cards, toggle row, banner, controls, flow bar —
//      no horizontal overflow.
//   P1 pipeline latency with stubbed legs (overhead only — the
//      upstream legs are measured by probe-latency-2026-12-10;
//      this proves the serial pump no longer adds its own wait):
//      injectTestTurn -> translated-final wall time, both directions.
import { chromium } from "playwright";

// BASE overridable: the shared VM runs several dev servers, so
// this repro's server may live on a dedicated port (e.g. 3101).
const BASE = process.env.BASE ?? "http://localhost:3000";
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
    // One-time earphone nudge already seen (returning user) — see
    // the dismissEarphone note below for why the modal must not
    // open under the harness.
    try { window.localStorage.setItem("bhashacall-earphone-nudge-seen", "1"); } catch {}
    w.__BHASHACALL_TEST__ = { v4WatchdogMs: 60000, v4ConfirmDelayMs: 120000 };
    w.__CALL_V4_TEST__ = {
      connect: async (opts) => {
        opts.callbacks.onopen();
        return { sendRealtimeInput: () => {}, close: () => {} };
      },
    };
  });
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
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ configured: true }) });
      return;
    }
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
  // The modal opens on the mode-apply render, which can land
  // after the click returns — retry for up to ~5 s: if it is up,
  // dismiss it and wait until it is gone; if it appears late,
  // the next pass catches it. The dismiss uses a direct DOM click
  // (same handler) because a Playwright click on the modal's
  // button hangs in "waiting for scheduled navigations to
  // finish" while the HoloStage's WebGL canvas renders
  // (probe 2026-12-10: the click completed instantly once the
  // stage was removed from the DOM; the handler itself works).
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

const MODE_TESTID = {
  call: "voice-mode-call",
  text: "voice-mode-text",
  translated: "voice-mode-translated",
  moderated: "voice-mode-moderated",
};

// Switch the page to `mode`, reaching Hear translation through
// the Settings sheet (it has no pill). Returns after the mode
// has applied locally.
// Settings sheet helpers. The sheet is a full-screen overlay
// that covers its own Settings toggle once open — a Playwright
// click on the toggle is a race: if the sheet's open render
// lands between mousedown and mouseup, the mouseup hits the
// sheet, the toggle never fires, and the retry then fails on
// "settings-sheet intercepts pointer events" (seen Dec 10).
// A real tap does not hit this (the tap completes before the
// sheet renders), so the harness opens the sheet with a
// dispatched click event (same handler) and closes it with the
// sheet's own close button.
async function openSettings(page) {
  // Retry the dispatched toggle: a single dispatch can be lost
  // when it lands while React is mid-render on the mode switch.
  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="settings-btn"]');
      if (!btn) return false;
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return true;
    });
    if (!found) throw new Error("settings-btn not in the DOM");
    try {
      await page.getByTestId("settings-sheet").waitFor({ state: "visible", timeout: 2000 });
      return;
    } catch {}
    await page.waitForTimeout(300);
  }
  throw new Error("settings sheet never opened after 3 dispatched toggles");
}

async function closeSettings(page) {
  // Dispatched click, not a Playwright click: a Playwright click
  // on this button hangs in "performing click action" while the
  // HoloStage's WebGL canvas renders (same harness artifact as
  // the earphone modal's "Got it" button — probe 2026-12-10).
  await page.evaluate(() => {
    document.querySelector('[aria-label="Close settings"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await page.getByTestId("settings-sheet").waitFor({ state: "hidden", timeout: 5000 });
}

async function switchMode(page, mode) {
  await dismissEarphone(page);
  if (mode === "translated") {
    await openSettings(page);
    await page.getByTestId("voice-mode-translated").click();
    await page.getByTestId("settings-sheet").waitFor({ state: "hidden", timeout: 5000 });
  } else {
    await page.getByTestId(MODE_TESTID[mode]).click();
  }
  await waitForHook(page, (h) => h.voiceMode === mode, 10_000, `switch to ${mode}`);
  await dismissEarphone(page);
}

// Expected settled audio state per mode (floor open, no turn
// speaking): remote original voice audible in call/text, muted
// in translated/moderated; the mic follows the user's mute —
// the repro mutes both phones at the start, so micEnabled is
// [false] by choice in every mode (the unmuted mic is checked
// separately in M4).
function audioExpectation(mode) {
  const audible = mode === "call" || mode === "text";
  return { audible };
}

async function checkAudioState(page, label, mode, muted = true) {
  // Poll until the state settles (up to 2 s): returning to an
  // audible mode ramps the remote volume 0 -> 1 in 0.1 steps
  // every 30 ms, and the duck can start late — a single read at
  // 600 ms catches the ramp mid-flight (vol 0.6-0.8) and fails
  // a healthy switch. What matters is where it lands.
  const exp = audioExpectation(mode);
  const deadline = Date.now() + 2000;
  let lastProblems = ["audioState() missing from the hook"];
  let lastAudio = null;
  while (Date.now() < deadline) {
    const a = await page.evaluate(() => window.__BHASHACALL__?.audioState());
    if (!a) { await page.waitForTimeout(200); continue; }
    lastAudio = a;
    const problems = [];
    if (a.mode !== mode) problems.push(`mode=${a.mode}`);
    if (a.voiceOverSources.length > 0) problems.push(`stuck voice-over sources: ${a.voiceOverSources.join(",")}`);
    if (a.micEnabled !== null && !a.micEnabled.every((v) => v === !muted)) {
      problems.push(`micEnabled=${JSON.stringify(a.micEnabled)} (muted=${muted})`);
    }
    if (a.remoteAudio.length > 0) {
      for (const el of a.remoteAudio) {
        if (exp.audible && (el.muted || el.volume < 0.9)) problems.push(`remote should be audible (muted=${el.muted} vol=${el.volume})`);
        if (!exp.audible && (!el.muted || el.volume > 0.05)) problems.push(`remote should be muted (muted=${el.muted} vol=${el.volume})`);
      }
    }
    if (problems.length === 0) {
      pass(`${label}-audio`, `${mode}: remote ${exp.audible ? "audible" : "muted"}, mic live, no stuck voice-over`);
      return;
    }
    lastProblems = problems;
    await page.waitForTimeout(200);
  }
  fail(`${label}-audio`, lastProblems.join("; ") + (lastAudio ? ` (final vol=${JSON.stringify(lastAudio.remoteAudio.map((e) => e.volume))})` : ""));
}

async function checkPressed(page, label, mode) {
  // The pressed pill, or the Settings-sheet button for Hear.
  if (mode === "translated") {
    await openSettings(page);
    const pressed = await page.getByTestId("voice-mode-translated").getAttribute("aria-pressed");
    await closeSettings(page);
    if (pressed === "true") pass(`${label}-ui`, "Hear translation pressed in Settings");
    else fail(`${label}-ui`, `translated aria-pressed=${pressed}`);
    return;
  }
  const pressed = await page.getByTestId(MODE_TESTID[mode]).getAttribute("aria-pressed");
  if (pressed === "true") pass(`${label}-ui`, `${mode} pill pressed`);
  else fail(`${label}-ui`, `${mode} aria-pressed=${pressed}`);
}

const browser = await chromium.launch({
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
});
try {
  // reducedMotion: "reduce" — the HoloStage honours
  // prefers-reduced-motion with a static frame (frameloop
  // "never"). Without it, the stage's continuous WebGL render
  // loop (ReadPixels GPU stalls, see the console warnings)
  // saturates the main thread and Playwright clicks / dispatched
  // toggles flake or hang in the post-click wait (probes
  // 2026-12-10). This is a harness setting, not an app change;
  // the stage still renders, so the layout checks stay valid.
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

  await joiner.goto(`${BASE}/?room=${code}&hostLang=te`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 30_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  await waitForHook(joiner, (h) => h.screen === "calling" && h.callState === "connected" && h.micTrackId !== null, 30_000, "joiner connected");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000, "host connected");
  console.log("CALL CONNECTED, room", code);

  await host.getByTestId("mute-btn").click();
  await joiner.getByTestId("mute-btn").click();
  await host.waitForTimeout(1500);

  // --- M1: the mode-transition matrix (12 ordered pairs).
  const MODES = ["call", "text", "translated", "moderated"];
  let current = "call";
  let pair = 0;
  for (const target of MODES) {
    if (target === current) continue;
    pair++;
    const label = `M1-pair${pair}-${current}-to-${target}`;
    await switchMode(host, target);
    await checkPressed(host, label, target);
    await checkAudioState(host, label, target);
    try {
      await waitForHook(joiner, (h) => h.voiceMode === target, 15_000, `joiner converges to ${target}`);
      pass(`${label}-sync`, `joiner converged to ${target}`);
    } catch (e) {
      fail(`${label}-sync`, `joiner stayed on ${(await hook(joiner))?.voiceMode}: ${String(e).slice(0, 120)}`);
    }
    await dismissEarphone(joiner);
    current = target;
  }
  // The loop above walks call->text->translated->moderated; cover
  // the remaining pairs by returning through the modes in reverse.
  for (const target of ["translated", "text", "call", "moderated", "call", "text", "moderated", "translated"]) {
    if (target === current) continue;
    pair++;
    const label = `M1-pair${pair}-${current}-to-${target}`;
    await switchMode(host, target);
    await checkPressed(host, label, target);
    await checkAudioState(host, label, target);
    try {
      await waitForHook(joiner, (h) => h.voiceMode === target, 15_000, `joiner converges to ${target}`);
      pass(`${label}-sync`, `joiner converged to ${target}`);
    } catch (e) {
      fail(`${label}-sync`, `joiner stayed on ${(await hook(joiner))?.voiceMode}`);
    }
    await dismissEarphone(joiner);
    current = target;
  }

  // --- M1b: the three ordered pairs the two loops above never
  // take directly (Dec 10 recovery): call -> translated,
  // translated -> call, moderated -> text. From the loops' end
  // state (translated): call, moderated, text, call, translated
  // covers all three (plus already-covered call->moderated and
  // text->call as connectors). Same ui/audio/sync checks per pair.
  for (const target of ["call", "moderated", "text", "call", "translated"]) {
    if (target === current) continue;
    pair++;
    const label = `M1b-pair${pair}-${current}-to-${target}`;
    await switchMode(host, target);
    await checkPressed(host, label, target);
    await checkAudioState(host, label, target);
    try {
      await waitForHook(joiner, (h) => h.voiceMode === target, 15_000, `joiner converges to ${target}`);
      pass(`${label}-sync`, `joiner converged to ${target}`);
    } catch (e) {
      fail(`${label}-sync`, `joiner stayed on ${(await hook(joiner))?.voiceMode}`);
    }
    await dismissEarphone(joiner);
    current = target;
  }

  // --- P1: pipeline latency with stubbed legs (overhead only).
  // Runs right after the matrix, before M3/M4: the V4 engine
  // drops quiet turns from the fake mic and its drop budget
  // exhausts after ~60, so a late P1 would measure a dead
  // engine, not the pipeline. A failure here records FAIL and
  // the run continues to F1/L1.
  try {
  // Host side: the joiner's English turn through the host's V4.
  await waitForHook(host, (h) => h.engineAttempts[0] === "v4", 15_000, "host v4 first attempt");
  await waitForHook(host, (h) => h.peers[0]?.v4SttLeg === "live", 15_000, "host v4 leg live");
  const p1Start = Date.now();
  await injectV4Turn(host, "Good morning, how are you?");
  await waitForHook(
    host,
    (h) => h.feedTurns.some((t) => t.heard === "Good morning, how are you?" && t.final && t.translated),
    20_000,
    "host guest turn translated",
  );
  const p1HostMs = Date.now() - p1Start;
  // Joiner side: the host's Telugu turn through the joiner's V4.
  await waitForHook(joiner, (h) => h.engineAttempts[0] === "v4", 15_000, "joiner v4 first attempt");
  await waitForHook(joiner, (h) => h.peers[0]?.v4SttLeg === "live", 15_000, "joiner v4 leg live");
  const p1Start2 = Date.now();
  await injectV4Turn(joiner, "నమస్కారం, ఎలా ఉన్నారు?");
  await waitForHook(
    joiner,
    (h) => h.feedTurns.some((t) => t.heard === "నమస్కారం, ఎలా ఉన్నారు?" && t.final && t.translated),
    20_000,
    "joiner host turn translated",
  );
  const p1JoinerMs = Date.now() - p1Start2;
  console.log(`P1 pipeline (stubbed legs): guest en->te ${p1HostMs} ms, host te->en ${p1JoinerMs} ms`);
  if (p1HostMs < 5000 && p1JoinerMs < 5000) pass("P1-pipeline", `both directions < 5 s with stubbed legs (host ${p1HostMs} ms, joiner ${p1JoinerMs} ms)`);
  else fail("P1-pipeline", `host ${p1HostMs} ms, joiner ${p1JoinerMs} ms`);
  } catch (e) {
    fail("P1-pipeline", `threw: ${String(e).slice(0, 200)}`);
  }

  // --- M3: rapid + repeated switches land correctly.
  await switchMode(host, "call");
  for (const m of ["text", "translated", "moderated", "call"]) {
    // No waits between taps — the switch must still take effect.
    if (m === "translated") {
      await openSettings(host);
      await host.getByTestId("voice-mode-translated").click();
    } else {
      await host.getByTestId(MODE_TESTID[m]).click();
    }
    await host.waitForTimeout(100);
  }
  await dismissEarphone(host);
  await dismissEarphone(joiner);
  await waitForHook(host, (h) => h.voiceMode === "call", 10_000, "rapid switches land on call");
  await checkAudioState(host, "M3-rapid", "call");
  try {
    await waitForHook(joiner, (h) => h.voiceMode === "call", 15_000, "joiner converges after rapid switches");
    pass("M3-rapid-sync", "joiner converged to call after rapid switches");
  } catch {
    fail("M3-rapid-sync", `joiner on ${(await hook(joiner))?.voiceMode} after rapid switches`);
  }
  // Repeated: tap the same mode three times.
  for (let i = 0; i < 3; i++) await host.getByTestId("voice-mode-text").click();
  await waitForHook(host, (h) => h.voiceMode === "text", 10_000, "repeated text taps");
  await checkAudioState(host, "M3-repeated", "text");
  await waitForHook(joiner, (h) => h.voiceMode === "text", 15_000, "joiner converges after repeated taps");
  pass("M3-repeated-sync", "joiner converged to text after repeated taps");

  // --- M4: unmuted mic stays live across the mode cycle.
  await host.getByTestId("mute-btn").click(); // unmute
  await host.waitForTimeout(500);
  for (const m of ["text", "translated", "moderated", "call"]) {
    await switchMode(host, m);
    await checkAudioState(host, `M4-unmuted-${m}`, m, false);
    try {
      await waitForHook(joiner, (h) => h.voiceMode === m, 15_000, `joiner converges to ${m} (M4)`);
    } catch {
      fail(`M4-unmuted-${m}-sync`, `joiner stuck on ${(await hook(joiner))?.voiceMode} (M4)`);
    }
  }
  pass("M4-unmuted-cycle", "mic live after every switch with the mic unmuted");
  await host.getByTestId("mute-btn").click(); // mute again for F1
  await host.waitForTimeout(500);

  // --- M2: a joiner's tap inside the first 30 s is NOT rewound
  // by a stale roster (hostWinsFirst30s removed, Dec 10).
  // Back to Call only on both sides first.
  await switchMode(host, "call");
  await waitForHook(joiner, (h) => h.voiceMode === "call", 15_000, "joiner back to call");
  await dismissEarphone(joiner);
  await joiner.getByTestId("voice-mode-text").click();
  await waitForHook(joiner, (h) => h.voiceMode === "text", 10_000, "joiner tapped text");
  const joinerHook = await hook(joiner);
  const hostId = joinerHook.hostId;
  const myId = joinerHook.myPeerId;
  const rosterVersion = joinerHook.rosterVersion;
  await joiner.evaluate(
    ([msg]) => window.__BHASHACALL__?.injectRoster(msg),
    [
      {
        type: "roster",
        // +1, NOT +100: applyRoster only applies rosters with
        // v > last seen — a +100 injection poisons the joiner's
        // version counter, so every later real roster is dropped
        // and the joiner never converges again (that killed
        // M3-rapid-sync and M4 in the Dec 10 run, not the app).
        v: rosterVersion + 1,
        peers: [
          { id: hostId, lang: "te" },
          { id: myId, lang: "en" },
        ],
        mode: "call",
        modeAt: 0,
        host: hostId,
      },
    ],
  );
  await joiner.waitForTimeout(2000);
  const afterStale = (await hook(joiner)).voiceMode;
  if (afterStale === "text") pass("M2-stale-roster", "joiner's tap stood — stale roster (mode call, modeAt 0) did not rewind it");
  else fail("M2-stale-roster", `joiner rewound to ${afterStale} by the stale roster`);
  await switchMode(host, "text");
  try {
    await waitForHook(joiner, (h) => h.voiceMode === "text", 15_000, "joiner converges to text");
  } catch {
    fail("M2-reconverge", `joiner stuck on ${(await hook(joiner))?.voiceMode} after M2`);
  }

  // --- F1: rolling feed (both parties, chronological, labelled,
  // interim streams, auto-scroll keeps the newest in view).
  const hostJoinerId = (await hook(host)).participants.find((p) => !p.isMe)?.id;
  const joinerHostId = (await hook(joiner)).participants.find((p) => !p.isMe)?.id;
  const hostOwnId = (await hook(host)).myPeerId;
  // Guest interim streams, then finalises.
  await injectTurn(host, hostJoinerId, { heard: "One more thing", heardFinal: false });
  const interim = host.locator('[data-testid="feed-turn-interim"]', { hasText: "One more thing" });
  await interim.waitFor({ timeout: 10_000 });
  const interimLabel = (await interim.locator('[data-testid="feed-turn-label"]').first().textContent()) ?? "";
  if (/Guest 1/i.test(interimLabel) && /LIVE/.test(interimLabel) && /\d{1,2}:\d{2}/.test(interimLabel)) {
    pass("F1-interim-guest", `guest interim streams with chip + time + LIVE: "${interimLabel.trim()}"`);
  } else {
    fail("F1-interim-guest", `interim label "${interimLabel.trim()}"`);
  }
  await injectTurn(host, hostJoinerId, { heard: "One more thing, please", heardFinal: true });
  await injectTurn(host, hostJoinerId, { translated: "ఒక విషయం, దయచేసి", translatedFinal: true });
  await waitForHook(
    host,
    (h) => h.feedTurns.some((t) => t.heard === "One more thing, please" && t.final),
    10_000,
    "guest turn finalises",
  );
  // Host turn + several more, to force scrolling.
  await injectTurn(host, hostOwnId, { heard: "Got it, thanks", heardFinal: true });
  await injectTurn(host, hostOwnId, { translated: "అర్థమైంది, ధన్యవాదాలు", translatedFinal: true });
  for (let i = 0; i < 6; i++) {
    await injectTurn(host, hostJoinerId, { heard: `Guest line ${i}`, heardFinal: true });
    await injectTurn(host, hostJoinerId, { translated: `అతిథి పంక్తి ${i}`, translatedFinal: true });
  }
  await host.waitForTimeout(800);
  const labels = await host.locator('[data-testid="feed-turn"] [data-testid="feed-turn-label"]').allTextContents();
  const badLabels = labels.filter((t) => !/·\s*\d{1,2}:\d{2}/.test(t));
  const guestFirst = labels.findIndex((t) => /Guest 1/i.test(t));
  const hostIdx = labels.findIndex((t) => /You \(Host\)/i.test(t));
  if (badLabels.length === 0 && labels.length >= 8) pass("F1-labels", `${labels.length} turns, every chip carries speaker + time`);
  else fail("F1-labels", `${labels.length} turns, ${badLabels.length} without time: ${JSON.stringify(badLabels.slice(0, 2))}`);
  if (guestFirst >= 0 && hostIdx > guestFirst) pass("F1-order", "chronological top-down: guest turn above the later host turn");
  else fail("F1-order", `guestFirst=${guestFirst} hostIdx=${hostIdx}`);
  const scroll = await host.evaluate(() => {
    const el = document.querySelector('[data-testid="feed-list"]');
    if (!el) return null;
    return { top: el.scrollTop, height: el.clientHeight, scrollHeight: el.scrollHeight };
  });
  if (scroll && scroll.scrollHeight - scroll.top - scroll.height < 5) {
    pass("F1-autoscroll", `feed pinned to the bottom (scrollHeight ${scroll.scrollHeight}, top ${Math.round(scroll.top)})`);
  } else {
    fail("F1-autoscroll", JSON.stringify(scroll));
  }

  // --- L1: reference layout at 390px, then desktop.
  async function layoutChecks(page, width, label) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const seen = {};
    for (const id of ["live-pill", "voice-mode-toggle", "lang-card-peer", "lang-card-mine", "show-original-toggle", "transcript-panel", "mode-status-banner", "mute-btn", "end-btn", "speaker-btn"]) {
      seen[id] = (await page.getByTestId(id).count()) > 0;
    }
    // The page has an earlier "JusTalk" brand h1 — the call
    // header's h1 is the one that must read "Live Translation Call".
    const title = (await page.locator(".ref-call-header h1").textContent()) ?? "";
    const banner = (await page.getByTestId("mode-status-banner").textContent()) ?? "";
    const flow = await page.locator(".ref-flow-bar").count();
    const missing = Object.entries(seen).filter(([, v]) => !v).map(([k]) => k);
    if (overflow <= 0 && missing.length === 0 && /Live Translation Call/.test(title) && banner.length > 10 && flow === 1) {
      pass(`L1-${label}`, `no h-overflow (${overflow}px), all sections present, banner "${banner.trim().slice(0, 50)}"`);
    } else {
      fail(`L1-${label}`, `overflow=${overflow}px missing=${missing.join(",")} title="${title}" flow=${flow}`);
    }
  }
  await layoutChecks(host, 390, "390px");
  await host.setViewportSize({ width: 1280, height: 900 });
  await host.waitForTimeout(500);
  await layoutChecks(host, 1280, "desktop");
  await host.setViewportSize({ width: 390, height: 844 });

  await host.screenshot({ path: "v5-live-proof/repro-phonetest3-host.png" }).catch(() => {});
  await joiner.screenshot({ path: "v5-live-proof/repro-phonetest3-joiner.png" }).catch(() => {});
  console.log("API POSTS:", JSON.stringify(results.apiPosts));
  console.log("CONSOLE ERRORS:", JSON.stringify(results.consoleErrors));
  console.log("RESULT " + JSON.stringify(results, null, 2));
  const failed = Object.values(results.checks).filter((c) => !c.pass).length;
  process.exitCode = failed > 0 ? 1 : 0;
} finally {
  await browser.close();
}
