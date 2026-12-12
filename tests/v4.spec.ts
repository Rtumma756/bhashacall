import { test, expect, type Browser, type Page } from "@playwright/test";
import { createRoom, dismissEarphone, hook, joinRoom, waitForHook } from "./helpers";

/** JusTalk V4 engine — local-project tests (dev server).
 * These prove the V4 WIRING end-to-end through the UI with
 * STUBBED upstream legs — never a real model call:
 *
 * - the client-side Transcribe Live session is stubbed via
 *   __CALL_V4_TEST__.connect (installed with addInitScript);
 *   it connects and reports the "live" leg, but emits no
 *   finals — finals arrive with the injected turn instead.
 * - /api/v4-live-token and /api/v4/translate are stubbed with
 *   page.route; the STT confirmatory/fallback legs
 *   (/api/v4/stt-openrouter, /api/v4/stt-live) are stubbed
 *   per-test.
 * - the turn's AUDIO is synthetic, injected through the
 *   session's test-only injectTestTurn seam
 *   (__CALL_V4_SESSION__, lib/call-v4.ts): a 16 kHz sine at
 *   speech-level RMS, or all zeros for silence.
 *
 * Why synthetic audio: the VM's WebRTC media path delivers
 * zero RTP bytes (remote track muted, no srflx/relay pair,
 * TURN 701 — the two Chromium instances never exchange media
 * here), so a real turn can never flush: every real turn is
 * silent (RMS ~0) and the silence gate correctly drops it
 * before any leg runs. The first version of this spec drove
 * turns off the fake mic and failed 3 of 4 that way (V4-2's
 * turn resolved to the Live text because its RMS was 0 and
 * the gate blocked the confirmation — the gate working, not
 * the engine failing). The injected turn flows through the
 * REAL pipeline — processTurn → resolveHeard (Live finals +
 * silence gate + confirmatory legs) → translate → the page
 * callbacks → the feed — only the audio bytes are synthetic.
 *
 * What this proves: the page dispatches Gemini-4-first in Hear
 * mode and speculative/V4-first in Read mode (Dec 12 H3; the
 * Gemini 4 token route is stubbed unavailable here, so V4
 * serves), a full turn flows heard → translated through the UI,
 * the pill names the live STT leg, te disagreements resolve to
 * OpenRouter, the silence gate never sends silent turns to
 * OpenRouter, and the chunked fallback posts a valid 16 kHz
 * mono WAV. V4-5 proves the 6 s lag watchdog itself rescues a
 * stalled V4 turn in-call (no manual rescueTurns call — Dec 8
 * QA BUG-1 fix); V4-6 proves the 10 s dedup drops digit/
 * spelling variants of the same turn (Dec 8 QA BUG-2 fix);
 * V4-7 proves the watchdog rescues a stalled V4 turn in
 * Text-only mode too (Dec 8 QA BUG-1 mode-gate fix).
 *
 * What this does NOT prove: any upstream leg (real Transcribe
 * Live, real Groq, real OpenRouter) — those are proven by the
 * bench (V4-TRIAL-REPORT §13–§16) and, for the client-side
 * Live session, only by a real browser UAT. A green spec here
 * with stubbed legs is wiring proof, never upstream proof.
 */

/** Inject one synthetic turn into the host's V4 session:
 * `speech` = a 2 s 220 Hz sine at speech-level RMS (~0.21);
 * silent = 2 s of zeros (RMS 0). `liveFinal` is the Live
 * leg's final for the turn, passed straight to the pipeline
 * (never through the shared finals array, so a real silent
 * flush can never steal it). */
async function injectV4Turn(
  page: Page,
  opts: { speech: boolean; liveFinal?: string },
): Promise<void> {
  await page.evaluate(async (o) => {
    // Wait for a LIVE session object: the leg can report "live"
    // a beat before the session object is exposed (a restart
    // replaces the session between the leg poll and this call),
    // and injecting into an ended session silently drops the
    // turn. Poll for a session whose state is listening.
    const deadline = Date.now() + 10000;
    for (;;) {
      const session = (
        window as unknown as {
          __CALL_V4_SESSION__?: {
            injectTestTurn: (pcm: Float32Array, liveFinal?: string) => void;
            debug?: () => { state?: string };
          };
        }
      ).__CALL_V4_SESSION__;
      if (session && session.debug?.().state === "listening") {
        const sr = 16000;
        const n = sr * 2;
        const pcm = new Float32Array(n);
        if (o.speech) {
          for (let i = 0; i < n; i++) pcm[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / sr);
        }
        session.injectTestTurn(pcm, o.liveFinal);
        return;
      }
      if (Date.now() > deadline) throw new Error("__CALL_V4_SESSION__ never reached listening");
      await new Promise((r) => setTimeout(r, 100));
    }
  }, opts);
}

/** Install the V4 stubs on a page BEFORE it loads (addInitScript):
 * the __CALL_V4_TEST__ Live transport (connects, reports the
 * live leg, emits nothing) + the __BHASHACALL_TEST__ overrides
 * (a 60 s Live watchdog so the stub is never closed mid-test,
 * and the delayed Whisper confirm pushed out of the test window). */
async function installV4(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __BHASHACALL_TEST__?: Record<string, number>;
      __CALL_V4_TEST__?: unknown;
    };
    w.__BHASHACALL_TEST__ = {
      v4WatchdogMs: 60000,
      v4ConfirmDelayMs: 120000,
    };
    w.__CALL_V4_TEST__ = {
      connect: async (opts: {
        callbacks: {
          onopen: () => void;
          onmessage: (msg: unknown) => void;
          onerror: (e: unknown) => void;
          onclose: (e?: unknown) => void;
        };
      }) => {
        opts.callbacks.onopen();
        return { sendRealtimeInput: () => {}, close: () => {} };
      },
    };
  });
}

/** Stub the token + translate routes on a page (both sides get
 * them, so the joiner's session — if a mode sync ever starts
 * one — also runs stubbed and never hits the real routes). */
async function stubTokenAndTranslate(
  page: Page,
  translated: string,
  via: "groq-b" | "openrouter-d" = "groq-b",
): Promise<{ bodies: Array<Record<string, unknown>> }> {
  const bodies: Array<Record<string, unknown>> = [];
  // Dec 12: Gemini 4 is primary — stub its token route as
  // unavailable so the speculative V4 fallback serves (the
  // behaviour this spec proves), deterministically, no quota.
  await page.route("**/api/gemini4-live-token", async (route) => {
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "not_configured" }),
    });
  });
  await page.route("**/api/v4-live-token", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token: "stub-token" }),
    });
  });
  await page.route("**/api/v4/translate", async (route) => {
    try {
      bodies.push(JSON.parse(route.request().postData() ?? "{}"));
    } catch {
      /* non-JSON body — not the V4 translate call */
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ translated, via }),
    });
  });
  return { bodies };
}

/** Host (te) + joiner (lang), both stubbed, on the calling
 * screen with media connected. */
async function twoPageV4Call(
  browser: Browser,
  joinerLang: "en" | "te",
  translated: string,
): Promise<[Page, Page]> {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await installV4(host);
  await installV4(joiner);
  await stubTokenAndTranslate(host, translated);
  await stubTokenAndTranslate(joiner, translated);
  const code = await createRoom(host);
  await joinRoom(joiner, code, joinerLang);
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  await waitForHook(joiner, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  return [host, joiner];
}

/** Switch the host to Text only and wait for the V4 engine to
 * be the first attempt and its Live leg to be up. */
async function startV4TextMode(host: Page): Promise<void> {
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.engineAttempts[0] === "v4" && !h.engineAttempts.includes("gemini4"), 15_000); // H3: Read = speculative-first
  await waitForHook(host, (h) => h.peers[0]?.v4SttLeg === "live", 15_000);
}

test("V4-1. full turn end-to-end: Live final → V4 translate → feed, pill names the leg", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const [host] = await twoPageV4Call(browser, "en", "శుభోదయం, ఎలా ఉన్నారు?");
  await startV4TextMode(host);

  // The pill names the live STT leg while the session listens
  // (QUALITY-BAR item 28) — a UAT can see which path is active.
  await expect(host.getByTestId("live-pill")).toHaveText("Listening via V4 · Transcribe Live", {
    timeout: 15_000,
  });

  // A speech-level turn with the Live leg's final: heard →
  // B→D translate → feed, through the real pipeline.
  await injectV4Turn(host, { speech: true, liveFinal: "Good morning, how are you?" });
  const state = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "Good morning, how are you?" &&
          t.translated === "శుభోదయం, ఎలా ఉన్నారు?" &&
          t.final === true,
      ),
    30_000,
  );
  const turn = state.transcriptTurns.find((t) => t.heard === "Good morning, how are you?");
  expect(turn?.translated).toBe("శుభోదయం, ఎలా ఉన్నారు?");
  expect(turn?.final).toBe(true);
  // The finalised turn shows in the feed (Text only mode).
  expect(state.feedTurns.some((t) => t.heard === "Good morning, how are you?")).toBe(true);
  // Dec 12 H3: Read/text mode is speculative-first — V4 serves
  // directly, Gemini 4 is never attempted (no token burn).
  expect(state.engineAttempts[0]).toBe("v4");
  expect(state.engineAttempts).not.toContain("gemini4");
});

test("V4-2. te disagreement: OpenRouter wins over the Live final", async ({ browser }) => {
  test.setTimeout(180_000);
  const [host] = await twoPageV4Call(browser, "te", "నమస్కారం, ఎలా ఉన్నారు?");
  let openRouterCalls = 0;
  await host.route("**/api/v4/stt-openrouter", async (route) => {
    // The session's startup configured-check is a GET, not a
    // transcription — answer it without counting (see V4-3).
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
      return;
    }
    openRouterCalls += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      // Dec 9 same-language rule: the OpenRouter confirmation
      // must NOT be in the host's target language (Telugu) —
      // a Telugu confirmation would make the turn heard-only
      // and the translate leg would never run. The speaker
      // said Hindi; OpenRouter confirms with the fuller Hindi
      // text, which then translates to Telugu.
      body: JSON.stringify({ text: "नमस्ते, कैसे हो?" }),
    });
  });
  await startV4TextMode(host);

  // Live's first-pass final is the short/wrong one; OpenRouter
  // confirms with the fuller text — on te it wins. The turn's
  // audio is speech-level, so the silence gate lets the
  // confirmation through (a silent turn would block it — V4-3).
  await injectV4Turn(host, { speech: true, liveFinal: "नमस्ते" });
  const state = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "नमस्ते, कैसे हो?" &&
          t.translated === "నమస్కారం, ఎలా ఉన్నారు?" &&
          t.final === true,
      ),
    30_000,
  );
  expect(openRouterCalls).toBeGreaterThanOrEqual(1);
  const turn = state.transcriptTurns.find((t) => t.heard === "नमस्ते, कैसे हो?");
  expect(turn?.translated).toBe("నమస్కారం, ఎలా ఉన్నారు?");
  // The Live text ("नमस्ते") must NOT surface as the turn.
  expect(state.transcriptTurns.some((t) => t.heard === "नमस्ते")).toBe(false);
  // The pill leg flipped to the leg that served the turn.
  expect(state.peers[0]?.v4SttLeg).toBe("openrouter");
});

test("V4-3. silence gate: a silent turn with a Live final never reaches OpenRouter", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const [host] = await twoPageV4Call(browser, "te", "Hello, how are you?");
  // Real speech-level turns (the fake tone, if any RTP arrives
  // at all — intermittent in the VM) must resolve WITHOUT
  // OpenRouter too: the chunked leg serves them, so any
  // OpenRouter call below is a gate failure, not the fallback.
  await host.route("**/api/v4/stt-live", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ finalText: "live-chunk turn" }),
    });
  });
  // The trap: if the gate were broken, OpenRouter would be sent
  // the silent turn and hallucinate Telugu text onto it (the
  // §16.1 bench case — Telugu/Hindi on 2 s digital silence).
  let openRouterCalls = 0;
  await host.route("**/api/v4/stt-openrouter", async (route) => {
    // The session's startup configured-check is a GET — it is
    // not a transcription and must not count (the first version
    // of this test counted it and failed 1–0 on a GET).
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
      return;
    }
    openRouterCalls += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text: "నమస్కారం" }),
    });
  });
  await startV4TextMode(host);

  // A SILENT turn (RMS 0) that still carries a Live final (a
  // stale final / VAD echo): the te confirmatory leg must stay
  // gated — the Live text stands, OpenRouter is never called.
  // The final is Devanagari Hindi ("नमस्ते") by design: Dec 9
  // same-language rule — a Telugu-script final would be
  // detected te == target te and go heard-only with no
  // translate leg, so the turn could never assert a
  // translation. Hindi translates; the gate is what is under
  // test, not the final's language.
  await injectV4Turn(host, { speech: false, liveFinal: "नमस्ते" });
  const state = await waitForHook(
    host,
    (h) => h.transcriptTurns.some((t) => t.heard === "नमस्ते" && t.final === true),
    30_000,
  );
  expect(state.transcriptTurns.find((t) => t.heard === "नमस्ते")?.translated).toBe(
    "Hello, how are you?",
  );
  // No hallucinated turn ever surfaced, and OpenRouter was
  // never sent the silent audio.
  await host.waitForTimeout(3000);
  expect(openRouterCalls).toBe(0);
  const after = await hook(host);
  expect(after.transcriptTurns.some((t) => t.heard === "నమస్కారం")).toBe(false);
});

test("V4-4. chunked fallback: no Live final → /api/v4/stt-live serves a valid 16 kHz mono WAV", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const [host] = await twoPageV4Call(browser, "en", "శుభోదయం, ఎలా ఉన్నారు?");
  // The Live leg emits NO final for this turn — it must fall
  // through to the chunked legs, in order. (Speech-level audio:
  // a silent turn would be dropped as no-speech before any leg
  // runs, which is the gate, not the fallback.)
  let sttLiveCalls = 0;
  let wavOk = false;
  await host.route("**/api/v4/stt-live", async (route) => {
    // The session's startup configured-check is a GET, not a
    // transcription — answer it without counting (see V4-3).
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
      return;
    }
    sttLiveCalls += 1;
    // Validate the posted file is a real 16 kHz mono PCM WAV
    // (the server route rejects anything else): parse the RIFF
    // header out of the multipart body.
    const buf = route.request().postDataBuffer();
    if (buf) {
      const riff = buf.indexOf(Buffer.from("RIFF"));
      if (riff >= 0) {
        const format = buf.readUInt16LE(riff + 20);
        const channels = buf.readUInt16LE(riff + 22);
        const sampleRate = buf.readUInt32LE(riff + 24);
        const bits = buf.readUInt16LE(riff + 34);
        wavOk = format === 1 && channels === 1 && sampleRate === 16000 && bits === 16;
      }
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ finalText: "Good morning, how are you?" }),
    });
  });
  await startV4TextMode(host);

  await injectV4Turn(host, { speech: true });
  const state = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "Good morning, how are you?" &&
          t.translated === "శుభోదయం, ఎలా ఉన్నారు?" &&
          t.final === true,
      ) && h.peers[0]?.v4SttLeg === "live-chunk",
    30_000,
  );
  expect(sttLiveCalls).toBeGreaterThanOrEqual(1);
  expect(wavOk).toBe(true);
  expect(state.peers[0]?.v4SttLeg).toBe("live-chunk");
  expect(state.transcriptTurns.find((t) => t.heard === "Good morning, how are you?")?.final).toBe(
    true,
  );
});

/** Switch the host to Translated (Hear) mode and wait for the
 * Gemini 4 attempt and the V4 fallback's Live leg to be up.
 * Dec 12 H3: Hear is Gemini-4-first (Read/text is the
 * speculative-first mode — see startV4TextMode); this spec stubs
 * the Gemini 4 token route unavailable, so the speculative V4
 * fallback is what actually serves. */
async function startV4TranslatedMode(host: Page): Promise<void> {
  // Dec 10 (reference layout): Hear translation lives in Settings — open the sheet first.
  await host.getByTestId("settings-btn").click();
  await host.getByTestId("voice-mode-translated").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.engineAttempts[0] === "gemini4" && h.engineAttempts.includes("v4"), 15_000); // H3: Hear = Gemini-4-first, V4 fallback serves
  await waitForHook(host, (h) => h.peers[0]?.v4SttLeg === "live", 15_000);
}

test("V4-5. lag watchdog rescues a stalled V4 turn in-call — driven by the watchdog itself, no rescueTurns call (Dec 8, QA BUG-1)", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await installV4(host);
  await installV4(joiner);
  // The joiner never stalls: plain stubbed legs.
  await stubTokenAndTranslate(joiner, "Rescued translation");
  // The host's token route is stubbed; its translate route hangs
  // the FIRST POST forever (the V4 engine's translate call
  // stalls) and answers every later POST at once (the rescue).
  // GETs are the startup configured-check, not translations.
  // Dec 12 H3: Hear mode attempts Gemini 4 first — stub its
  // token route unavailable (as stubTokenAndTranslate does) so
  // the V4 fallback serves deterministically, no real mint/quota.
  await host.route("**/api/gemini4-live-token", async (route) => {
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "not_configured" }),
    });
  });
  await host.route("**/api/v4-live-token", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token: "stub-token" }),
    });
  });
  let translatePosts = 0;
  await host.route("**/api/v4/translate", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
      return;
    }
    translatePosts += 1;
    if (translatePosts === 1) {
      // Hang: never fulfill. The engine's fetch sits until its
      // own 10 s translate timeout; the request is abandoned
      // client-side then. (A route handler that never returns is
      // how Playwright simulates a hung upstream.)
      await new Promise(() => {});
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ translated: "Rescued translation", via: "groq-b" }),
    });
  });
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  await waitForHook(joiner, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  // The watchdog only runs in translated/moderated modes — and
  // only for peers with a live session (rec.live) or a V4
  // session (rec.v4, the BUG-1 fix). Translated mode gives the
  // host a V4 session for the joiner.
  await startV4TranslatedMode(host);

  // One heard-final turn whose translation never comes back —
  // the Dec 4 stall shape, on a V4 peer.
  await injectV4Turn(host, { speech: true, liveFinal: "Stalled sentence in English" });
  await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) => t.heard === "Stalled sentence in English" && t.heardFinal === true && !t.translated,
      ),
    30_000,
  );
  const heardObservedAt = Date.now();

  // NOBODY calls __BHASHACALL__.rescueTurns in this test — the
  // 1 s lag watchdog must fire the rescue itself, at 6 s stale.
  // The bound is 20 s, not 6 s: the watchdog fires on the first
  // 1 s call-timer tick past 6 s stale, and that interval drifts
  // badly under VM CPU pressure (two Chromium instances + the dev
  // server on 1.5 CPUs, load average 17–26 from unrelated renders
  // during the fix round — measured rescues at 9.5 s and 12.7 s),
  // plus up to ~0.5 s of hook-poll slop on each side. The bound's
  // job is promptness relative to the session-failure horizon
  // (3 consecutive 10 s turn failures), not the tick: a rescue
  // here can only come from the watchdog (the engine's hung fetch
  // can never produce a translation), it lands while the session
  // is still up, and exactly one rescue fetch fires (one hung
  // engine call + one rescue call, no more). If the watchdog were
  // broken, the turn would never be translated at all and the
  // wait below would time out.
  const rescued = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "Stalled sentence in English" &&
          t.translated === "Rescued translation" &&
          t.final === true,
      ),
    30_000,
  );
  const rescuedMs = Date.now() - heardObservedAt;
  expect(rescuedMs).toBeLessThan(20000);
  expect(translatePosts).toBe(2);
  expect(rescued.transcriptTurns).toHaveLength(1);
  expect(
    rescued.transcriptTurns.find((t) => t.heard === "Stalled sentence in English")?.translated,
  ).toBe("Rescued translation");
});

test("V4-6. 10 s dedup drops digit/spelling variants of the same turn (Dec 8, QA BUG-2)", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await installV4(host);
  await installV4(joiner);
  await stubTokenAndTranslate(joiner, "విన్నాను");
  await host.route("**/api/v4-live-token", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token: "stub-token" }),
    });
  });
  // Count translate POSTs (GETs are the startup check, not
  // translations) — the variant repeat must never reach here.
  let translatePosts = 0;
  await host.route("**/api/v4/translate", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
      return;
    }
    translatePosts += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ translated: "విన్నాను", via: "groq-b" }),
    });
  });
  const code = await createRoom(host);
  await joinRoom(joiner, code, "hi");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  await waitForHook(joiner, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  await startV4TextMode(host);

  // First delivery, digits as digits. The display normalises
  // digits to words, so the feed shows "तीन बजे मिलते हैं".
  // The variant repeat is injected BACK-TO-BACK, without waiting
  // for the first turn to finish: the engine serialises turns
  // (processChain), so the repeat's dedup check runs milliseconds
  // after the first turn's delivery — inside the 10 s window by
  // construction. Waiting for the first turn to complete first
  // lets VM slowness push the gap past the window: the first run
  // of this test measured 14.3 s between the two turn creations
  // and the repeat legitimately passed (correct behaviour, wrong
  // test). The dedup itself is what is under test, not the clock.
  await injectV4Turn(host, { speech: true, liveFinal: "3 बजे मिलते हैं" });
  await injectV4Turn(host, { speech: true, liveFinal: "तीन बजे मिलते हैं" });
  await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "तीन बजे मिलते हैं" && t.translated === "విన్నాను" && t.final === true,
      ),
    30_000,
  );

  // The same sentence, digits as words — the QA repro. Raw-text
  // dedup delivered it twice; sameTurnText() (spelling + digit
  // normalisation) must drop it: no second turn, no second
  // translate call.
  await host.waitForTimeout(3000);
  const state = await hook(host);
  expect(state.transcriptTurns).toHaveLength(1);
  expect(translatePosts).toBe(1);
});

test("V4-7. lag watchdog rescues a stalled V4 turn in Text-only mode too (Dec 8, QA BUG-1 mode gate)", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await installV4(host);
  await installV4(joiner);
  await stubTokenAndTranslate(joiner, "Rescued translation");
  await host.route("**/api/v4-live-token", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token: "stub-token" }),
    });
  });
  // Same hang-first stub as V4-5: the engine's first translate
  // POST hangs forever; every later POST is the rescue.
  let translatePosts = 0;
  await host.route("**/api/v4/translate", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
      return;
    }
    translatePosts += 1;
    if (translatePosts === 1) {
      await new Promise(() => {});
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ translated: "Rescued translation", via: "groq-b" }),
    });
  });
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  await waitForHook(joiner, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  // Text-only runs a real V4 session under V4 (translation on,
  // voice-over off) — the old translated/moderated-only gate left
  // its stalled turns with no rescue at all. The watchdog must
  // fire here too.
  await startV4TextMode(host);

  await injectV4Turn(host, { speech: true, liveFinal: "Stalled sentence in English" });
  await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) => t.heard === "Stalled sentence in English" && t.heardFinal === true && !t.translated,
      ),
    30_000,
  );
  const heardObservedAt = Date.now();

  // Again, nobody calls __BHASHACALL__.rescueTurns — the
  // watchdog itself must rescue the turn, promptly (see V4-5
  // for why the bound is loose, not 6 s).
  const rescued = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "Stalled sentence in English" &&
          t.translated === "Rescued translation" &&
          t.final === true,
      ),
    30_000,
  );
  const rescuedMs = Date.now() - heardObservedAt;
  expect(rescuedMs).toBeLessThan(20000);
  expect(translatePosts).toBe(2);
  expect(rescued.transcriptTurns).toHaveLength(1);
  expect(
    rescued.transcriptTurns.find((t) => t.heard === "Stalled sentence in English")?.translated,
  ).toBe("Rescued translation");
});
