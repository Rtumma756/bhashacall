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
 * What this proves: the page dispatches to V4 first in every
 * mode, a full turn flows heard → translated through the UI,
 * the pill names the live STT leg, te disagreements resolve to
 * OpenRouter, the silence gate never sends silent turns to
 * OpenRouter, and the chunked fallback posts a valid 16 kHz
 * mono WAV.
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
  await waitForHook(host, (h) => h.engineAttempts[0] === "v4", 15_000);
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
  // V4 was the first engine attempt in this mode (not Groq,
  // not Live-as-text).
  expect(state.engineAttempts[0]).toBe("v4");
});

test("V4-2. te disagreement: OpenRouter wins over the Live final", async ({ browser }) => {
  test.setTimeout(180_000);
  const [host] = await twoPageV4Call(browser, "te", "Hello, how are you?");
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
      body: JSON.stringify({ text: "నమస్కారం, ఎలా ఉన్నారు?" }),
    });
  });
  await startV4TextMode(host);

  // Live's first-pass final is the short/wrong one; OpenRouter
  // confirms with the fuller text — on te it wins. The turn's
  // audio is speech-level, so the silence gate lets the
  // confirmation through (a silent turn would block it — V4-3).
  await injectV4Turn(host, { speech: true, liveFinal: "నమస్తే" });
  const state = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "నమస్కారం, ఎలా ఉన్నారు?" &&
          t.translated === "Hello, how are you?" &&
          t.final === true,
      ),
    30_000,
  );
  expect(openRouterCalls).toBeGreaterThanOrEqual(1);
  const turn = state.transcriptTurns.find((t) => t.heard === "నమస్కారం, ఎలా ఉన్నారు?");
  expect(turn?.translated).toBe("Hello, how are you?");
  // The Live text ("నమస్తే") must NOT surface as the turn.
  expect(state.transcriptTurns.some((t) => t.heard === "నమస్తే")).toBe(false);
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
  await injectV4Turn(host, { speech: false, liveFinal: "నమస్తే" });
  const state = await waitForHook(
    host,
    (h) => h.transcriptTurns.some((t) => t.heard === "నమస్తే" && t.final === true),
    30_000,
  );
  expect(state.transcriptTurns.find((t) => t.heard === "నమస్తే")?.translated).toBe(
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
