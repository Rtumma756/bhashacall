import { test, expect, type Browser, type Page } from "@playwright/test";
import { createRoom, dismissEarphone, hook, joinRoom, waitForHook } from "./helpers";

/** JusTalk V5 Phase 3 engine gates — local-project tests (dev
 * server), on the V5 engine flag (`?engine=v5` via the stored
 * `justalk-engine` preference, set before load). These prove the
 * Phase 3 WIRING end-to-end through the UI with STUBBED upstream
 * legs — never a real model call:
 *
 * - the client-side Transcribe Live session is stubbed via
 *   __CALL_V4_TEST__.connect (installed with addInitScript);
 *   it connects and reports the "live" leg, but emits no
 *   finals — finals arrive with the injected turn instead.
 * - /api/v4-live-token and /api/v4/translate are stubbed with
 *   page.route; the STT confirmatory/fallback legs
 *   (/api/v4/stt-openrouter, /api/v4/stt-live,
 *   /api/groq-transcribe) are stubbed per-test.
 * - the turn's AUDIO is synthetic, injected through the
 *   session's test-only injectTestTurn seam
 *   (__CALL_V4_SESSION__, lib/call-v4.ts): a 16 kHz sine at
 *   speech-level RMS, or all zeros for silence.
 *
 * What this proves (one gate per test): D1-T — a mode switch
 * flips speakTranslation on a live V4 session in place (no
 * restart, acknowledged with read-back); D2-T — quiet audio
 * consumes the weighted failure budget and surfaces the named
 * failure state, while the silent-room control does NOT exhaust
 * it; D3-T — kill-V4 names the failure for the primary peer
 * (1:1) AND for a non-primary peer (3-page group); S1 — a hung
 * decode falls through to the next STT leg within its bound;
 * S2 — recorder-dead finals are snapshotted as a turn (or a
 * named drop), never attached to a later turn; S3 — a 4-drop
 * Live sequence leaves turns served on chunked legs, shows
 * `live-exhausted` + the re-probe timer, and the watchdog still
 * fires on a chunked stall.
 *
 * What this does NOT prove: any upstream leg (real Transcribe
 * Live, real Groq, real OpenRouter) — those are proven by the
 * bench and, for the client-side Live session, only by a real
 * browser UAT. A green spec here with stubbed legs is wiring
 * proof, never upstream proof. Live proof (real token, real
 * session, phone test) is owed by the parent, not this spec.
 */

/** Inject one synthetic turn into the host's V4 session:
 * `speech` = a 2 s 220 Hz sine at speech-level RMS (~0.21);
 * silent = 2 s of zeros (RMS 0). `liveFinal` is the Live
 * leg's final for the turn, passed straight to the pipeline
 * (never through the shared finals array, so a real silent
 * flush can never steal it). */
async function injectV5Turn(
  page: Page,
  opts: { speech: boolean; liveFinal?: string },
): Promise<void> {
  await page.evaluate(async (o) => {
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

/** Wait until the live V4 session object is exposed (same race
 * as sessionDebug — the leg flag precedes the global). */
async function waitForV4Session(page: Page): Promise<void> {
  await sessionDebug(page);
}

/** The V4 session's debug() snapshot, read in-page. Polls: the
 * page sets `rec.v4SttLeg = "live"` before `session.start()`
 * assigns the `__CALL_V4_SESSION__` global (the configured
 * checks run first), so a single read right after the leg flag
 * appears can still see no session — the V4 spec's injectTurn
 * polls for the same reason. */
async function sessionDebug(page: Page): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 10000;
  for (;;) {
    const dbg = (await page.evaluate(() => {
      const s = (
        window as unknown as { __CALL_V4_SESSION__?: { debug?: () => Record<string, unknown> } }
      ).__CALL_V4_SESSION__;
      return s?.debug?.() ?? null;
    })) as Record<string, unknown> | null;
    if (dbg && typeof dbg.speakTranslation === "boolean") return dbg;
    if (Date.now() > deadline) {
      throw new Error(`__CALL_V4_SESSION__ debug() never became readable; last=${JSON.stringify(dbg)}`);
    }
    await page.waitForTimeout(100);
  }
}

/** The call's diag log (snapshot), read in-page — the hook's
 * `diag` is a function, so it cannot cross page.evaluate; call
 * it in-page instead. */
async function diagEvents(page: Page): Promise<Array<{ kind: string; detail?: string; peer?: string }>> {
  const snap = (await page.evaluate(() => {
    const h = window as unknown as { __BHASHACALL__?: { diag?: () => { events?: unknown } | null } };
    return h.__BHASHACALL__?.diag?.() ?? null;
  })) as { events?: Array<{ kind: string; detail?: string; peer?: string }> } | null;
  return snap?.events ?? [];
}

async function waitForDiagEvent(
  page: Page,
  pred: (e: { kind: string; detail?: string; peer?: string }) => boolean,
  timeoutMs = 30_000,
): Promise<{ kind: string; detail?: string; peer?: string }> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const events = await diagEvents(page);
    const found = events.find(pred);
    if (found) return found;
    await page.waitForTimeout(500);
  }
  throw new Error(`diag event not seen in ${timeoutMs}ms; last events=${JSON.stringify((await diagEvents(page)).slice(-5))}`);
}

/** Install the V5 stubs on a page BEFORE it loads (addInitScript):
 * the stored `justalk-engine=v5` preference (the flag resolves
 * from it — `?engine=` is not in the room URLs), the
 * __CALL_V4_TEST__ Live transport, and the __BHASHACALL_TEST__
 * overrides (a 60 s Live watchdog so the stub is never closed
 * mid-test, and the delayed Whisper confirm pushed out of the
 * test window). `transport: "dropping"` (S3) closes every Live
 * connection 200 ms after it opens and counts connects on
 * `window.__V5_S3_CONNECTS__`; `hangDecode` (S1) makes every
 * decodeAudioData call hang forever. */
async function installV5(
  page: Page,
  opts?: {
    transport?: "normal" | "dropping";
    hangDecode?: boolean;
    decodeTimeoutMs?: number;
    /** Suppress the session's background flush loop (silence +
     * max-age) for the gate's window. The flush loop enqueues a
     * turn every ~1 s on a silent stream; in D2/D2-control those
     * flush turns would interleave with the injected turns and
     * could fill the bounded queue and shed one — the gates
     * assert the ledger counting of the INJECTED turns, and the
     * flush itself is covered by S2 (flushTurnForTest) and the
     * V4 suite. 120 s is past every gate's window. */
    suppressFlushes?: boolean;
  },
): Promise<void> {
  const transport = opts?.transport ?? "normal";
  const hangDecode = opts?.hangDecode ?? false;
  const decodeTimeoutMs = opts?.decodeTimeoutMs;
  const suppressFlushes = opts?.suppressFlushes ?? false;
  await page.addInitScript(
    ({ transport, hangDecode, decodeTimeoutMs, suppressFlushes }) => {
      try {
        window.localStorage.setItem("justalk-engine", "v5");
      } catch {
        /* storage unavailable — the flag falls back to v4 */
      }
      const w = window as unknown as {
        __BHASHACALL_TEST__?: Record<string, number>;
        __CALL_V4_TEST__?: unknown;
        __V5_S3_CONNECTS__?: number;
      };
      w.__BHASHACALL_TEST__ = {
        v4WatchdogMs: 60000,
        v4ConfirmDelayMs: 120000,
        // Freeze the page's V4 retry (5/15/30 s backoff): after
        // a session fails, the retry would restart V4 and
        // replace the session — and its ledger — under the
        // gate's poll. The retry itself is covered by the V4
        // suite; these gates assert the failure state, so it
        // must stay visible. 120 s is past every gate's window.
        liveRetryDelayMs: 120000,
        ...(decodeTimeoutMs !== undefined ? { v4DecodeTimeoutMs: decodeTimeoutMs } : {}),
        ...(suppressFlushes ? { v4SilenceMs: 120000, v4MaxTurnMs: 120000 } : {}),
      };
      if (hangDecode) {
        // S1: every decode hangs — the bounded decode must time
        // out and fall through to the next STT leg.
        AudioContext.prototype.decodeAudioData = () =>
          new Promise(() => {}) as Promise<AudioBuffer>;
      }
      w.__V5_S3_CONNECTS__ = 0;
      w.__CALL_V4_TEST__ = {
        connect: async (cOpts: {
          callbacks: {
            onopen: () => void;
            onmessage: (msg: unknown) => void;
            onerror: (e: unknown) => void;
            onclose: (e?: unknown) => void;
          };
        }) => {
          w.__V5_S3_CONNECTS__ = (w.__V5_S3_CONNECTS__ ?? 0) + 1;
          cOpts.callbacks.onopen();
          if (transport === "dropping") {
            // S3: the socket dies 200 ms after every open — the
            // session's reconnect backoffs (1/2/4 s) space the
            // drops, the 3rd drop exhausts Live, and the slow
            // re-probe (60 s) is the 4th attempt.
            setTimeout(() => cOpts.callbacks.onclose(), 200);
          }
          return { sendRealtimeInput: () => {}, close: () => {} };
        },
      };
    },
    { transport, hangDecode, decodeTimeoutMs, suppressFlushes },
  );
}

/** Stub the token + translate routes on a page (both sides get
 * them, so the joiner's session — if a mode sync ever starts
 * one — also runs stubbed and never hits the real routes).
 * `translated` may be an array: the Nth translate POST returns
 * the Nth entry (last entry repeats). Distinct entries matter:
 * the page's Dec 4 duplicate-final guard drops a translated
 * FINAL whose text was already delivered for DIFFERENT heard
 * text, so a multi-turn test must not reuse one translation
 * for every turn. */
async function stubTokenAndTranslate(
  page: Page,
  translated: string | string[],
  via: "groq-b" | "openrouter-d" = "groq-b",
): Promise<{ bodies: Array<Record<string, unknown>> }> {
  const bodies: Array<Record<string, unknown>> = [];
  const translations = Array.isArray(translated) ? translated : [translated];
  let postCount = 0;
  await page.route("**/api/v4-live-token", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token: "stub-token" }),
    });
  });
  await page.route("**/api/v4/translate", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
      return;
    }
    try {
      bodies.push(JSON.parse(route.request().postData() ?? "{}"));
    } catch {
      /* non-JSON body — not the V4 translate call */
    }
    postCount += 1;
    const text = translations[Math.min(postCount - 1, translations.length - 1)];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ translated: text, via }),
    });
  });
  return { bodies };
}

/** Stub an STT route's GET (the session's startup
 * configured-check) with configured:true, and its POST with the
 * given handler. */
async function stubSttRoute(
  page: Page,
  pattern: string,
  post: (route: import("@playwright/test").Route) => Promise<void>,
): Promise<void> {
  await page.route(pattern, async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
      return;
    }
    await post(route);
  });
}

/** Freeze the Groq fallback chain: the Groq session's start
 * does its configured checks with NO timeout (configuredCheck
 * awaits the GET forever), so hanging those GETs leaves the
 * peer's translation state at exactly what the killed V4
 * session set — `failed-over` / `v4-failed` — instead of the
 * fallback overwriting it seconds later. The V4 session's own
 * checks are on the /api/v4-* routes, never these, so its
 * startup is unaffected. */
async function freezeGroqFallback(page: Page): Promise<void> {
  for (const pattern of ["**/api/groq-transcribe", "**/api/gemini-transcribe"]) {
    await page.route(pattern, async (route) => {
      if (route.request().method() === "GET") {
        await new Promise(() => {});
        return;
      }
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "stubbed" }),
      });
    });
  }
}

/** Host (te) + joiner (lang), both on V5, on the calling screen
 * with media connected. */
async function twoPageV5Call(
  browser: Browser,
  joinerLang: "en" | "te" | "hi",
  translated: string | string[],
  hostOpts?: {
    transport?: "normal" | "dropping";
    hangDecode?: boolean;
    decodeTimeoutMs?: number;
    suppressFlushes?: boolean;
  },
): Promise<[Page, Page]> {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await installV5(host, hostOpts);
  await installV5(joiner);
  await stubTokenAndTranslate(host, translated);
  await stubTokenAndTranslate(joiner, translated);
  const code = await createRoom(host);
  await joinRoom(joiner, code, joinerLang);
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  await waitForHook(joiner, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  return [host, joiner];
}

/** Switch the host to Text only and wait for the V5 engine to
 * be the first attempt and its Live leg to be up. */
async function startV5TextMode(host: Page, waitLeg = true): Promise<void> {
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.engineAttempts[0] === "v4" && h.v5.engineFlag === "v5", 15_000);
  if (waitLeg) {
    await waitForHook(host, (h) => h.peers[0]?.v4SttLeg === "live", 15_000);
  }
}

test("V5-D1. mode switch flips speakTranslation on a live V5 session, in place, with read-back", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const [host] = await twoPageV5Call(browser, "en", "శుభోదయం, ఎలా ఉన్నారు?");
  await startV5TextMode(host);

  // Text only: the session's voice-over is OFF, and the D1
  // applicator read it back from the recipient state.
  let dbg = await sessionDebug(host);
  expect(dbg.speakTranslation).toBe(false);
  let state = await hook(host);
  expect(state.v5.modeApplied?.speakTranslation).toBe(false);
  expect(state.v5.modeApplied?.readBackOk).toBe(true);
  expect(state.v5.modeApplied?.mode).toBe("text");

  // One turn delivers as TEXT (no voice-over) through the real
  // pipeline — the mode the flip starts from is a working mode.
  await injectV5Turn(host, { speech: true, liveFinal: "Good morning, how are you?" });
  state = await waitForHook(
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
  expect(state.transcriptTurns).toHaveLength(1);

  // Flip to Translated: the session flips IN PLACE — no
  // restart (no new engine attempt), no new session.
  const attemptsBefore = (await hook(host)).engineAttempts;
  await dismissEarphone(host);
  // Dec 10 (reference layout): Hear translation lives in Settings — open the sheet first.
  await host.getByTestId("settings-btn").click();
  await host.getByTestId("voice-mode-translated").click();
  await waitForHook(host, (h) => h.v5.modeApplied?.speakTranslation === true, 15_000);
  dbg = await sessionDebug(host);
  expect(dbg.speakTranslation).toBe(true);
  state = await hook(host);
  expect(state.v5.modeApplied?.speakTranslation).toBe(true);
  expect(state.v5.modeApplied?.readBackOk).toBe(true);
  expect(state.v5.modeApplied?.mode).toBe("translated");
  expect(state.engineAttempts).toEqual(attemptsBefore);

  // And back to Text only: the flip reverses, still in place.
  await dismissEarphone(host);
  await host.getByTestId("voice-mode-text").click();
  await waitForHook(host, (h) => h.v5.modeApplied?.speakTranslation === false, 15_000);
  dbg = await sessionDebug(host);
  expect(dbg.speakTranslation).toBe(false);
  state = await hook(host);
  expect(state.engineAttempts).toEqual(attemptsBefore);
});

test("V5-D2. quiet audio consumes the weighted budget and surfaces the named failure", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const [host] = await twoPageV5Call(browser, "te", "Hello, how are you?", {
    suppressFlushes: true,
  });
  // Every STT leg fails: the chunked legs 500, and the Groq
  // fallback is frozen (its configured checks hang) so the
  // failure state stays exactly what V4 set.
  await freezeGroqFallback(host);
  await stubSttRoute(host, "**/api/v4/stt-live", async (route) => {
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "stubbed" }),
    });
  });
  await stubSttRoute(host, "**/api/v4/stt-openrouter", async (route) => {
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "stubbed" }),
    });
  });
  await startV5TextMode(host);
  const peerId = (await hook(host)).peers[0]?.id as string;

  // Three speech-level turns, no Live final, all legs failing —
  // injected back-to-back (the session fails on the 3rd, and a
  // failed session drops later injects).
  await injectV5Turn(host, { speech: true });
  await injectV5Turn(host, { speech: true });
  await injectV5Turn(host, { speech: true });

  // The ledger names each drop, the weighted budget (3 × 1)
  // exhausts, and the per-peer state names the failure.
  const failed = await waitForHook(
    host,
    (h) => {
      const ledger = h.v5.ledger[peerId];
      return (
        !!ledger &&
        (ledger.byReason["dropped-stt-all-legs-failed"] ?? 0) === 3 &&
        ledger.budgetExhausted === true
      );
    },
    60_000,
  );
  const peerState = failed.v5.translationStates[peerId];
  expect(peerState?.state).toBe("failed-over");
  expect(peerState?.cause).toBe("v4-failed");
  // The pill names the failure (§7.5 row 4) — never the
  // listening pill — and no turn was ever delivered.
  await expect(host.getByTestId("live-pill")).toHaveText("Translation via fallback", {
    timeout: 15_000,
  });
  expect(failed.transcriptTurns).toHaveLength(0);
});

test("V5-D2-control. silent room: three silent turns do NOT exhaust the budget", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const [host] = await twoPageV5Call(browser, "te", "Hello, how are you?", {
    suppressFlushes: true,
  });
  await startV5TextMode(host);
  const peerId = (await hook(host)).peers[0]?.id as string;

  // Three silent turns (RMS 0, no final): each is a 1/3-weight
  // `dropped-no-speech-detected` — the silent-room control.
  await injectV5Turn(host, { speech: false });
  await injectV5Turn(host, { speech: false });
  await injectV5Turn(host, { speech: false });

  const state = await waitForHook(
    host,
    (h) => (h.v5.ledger[peerId]?.byReason["dropped-no-speech-detected"] ?? 0) >= 3,
    30_000,
  );
  const ledger = state.v5.ledger[peerId];
  expect(ledger?.budgetExhausted).toBe(false);
  expect(ledger?.consecutiveWeight ?? 99).toBeLessThan(3);
  // The session is still live — the control did not fail it.
  expect(state.v5.translationStates[peerId]?.state).toBe("live");
  expect(state.transcriptTurns).toHaveLength(0);
});

test("V5-D3-primary. kill-V4 names the failure for the primary peer", async ({ browser }) => {
  test.setTimeout(180_000);
  const [host] = await twoPageV5Call(browser, "en", "శుభోదయం, ఎలా ఉన్నారు?");
  await freezeGroqFallback(host);
  await startV5TextMode(host);
  const peerId = (await hook(host)).peers[0]?.id as string;

  // Kill the live V4 session outright.
  await waitForV4Session(host);
  await host.evaluate(() => {
    const s = (
      window as unknown as { __CALL_V4_SESSION__?: { killForTest: () => void } }
    ).__CALL_V4_SESSION__;
    s?.killForTest();
  });

  // The per-peer state names it (§7.5 row 4): failed-over,
  // cause v4-failed — set through the single setter, with no
  // `isPrimary` gate anywhere in the path.
  const failed = await waitForHook(
    host,
    (h) =>
      h.v5.translationStates[peerId]?.state === "failed-over" &&
      h.v5.translationStates[peerId]?.cause === "v4-failed",
    15_000,
  );
  expect(failed.v5.translationStates[peerId]?.state).toBe("failed-over");
  // The pill + diagnostics name the failure in plain words.
  await expect(host.getByTestId("live-pill")).toHaveText("Translation via fallback", {
    timeout: 15_000,
  });
  const liveFailed = await waitForDiagEvent(
    host,
    (e) => e.kind === "live-failed" && (e.detail ?? "").startsWith("v4:"),
    15_000,
  );
  expect(liveFailed.peer).toBe(peerId.slice(0, 8));
});

test("V5-D3-nonprimary. kill-V4 names the failure for a non-primary peer (group)", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const ctxC = await browser.newContext();
  const host = await ctxA.newPage();
  const j1 = await ctxB.newPage();
  const j2 = await ctxC.newPage();
  await installV5(host);
  await installV5(j1);
  await installV5(j2);
  await stubTokenAndTranslate(host, "శుభోదయం");
  await stubTokenAndTranslate(j1, "శుభోదయం");
  await stubTokenAndTranslate(j2, "శుభోదయం");
  await freezeGroqFallback(host);
  const code = await createRoom(host);
  await joinRoom(j1, code, "en");
  await joinRoom(j2, code, "hi");
  await waitForHook(host, (h) => h.peerCount >= 3 && h.callState === "connected", 30_000);
  await startV5TextMode(host);

  // Which peer does the exposed session belong to? Its
  // sourceLang is the peer's language: j1 is "en", j2 is "hi".
  // The last-started session wins the global — j2 joined last,
  // so it must be j2's (the non-primary peer). If the order
  // ever flips, this fails loudly instead of proving the wrong
  // peer.
  const exposedLang = (await sessionDebug(host)).sourceLang as string | undefined;
  expect(exposedLang).toBe("hi");
  const hostHook = await hook(host);
  const j2Id = hostHook.participants.find((p) => p.lang === "hi" && !p.isMe)?.id as string;
  const j1Id = hostHook.participants.find((p) => p.lang === "en" && !p.isMe)?.id as string;
  expect(j2Id).toBeTruthy();
  expect(j1Id).toBeTruthy();
  expect(j2Id).not.toBe(j1Id);

  // Kill the exposed (non-primary) session.
  await waitForV4Session(host);
  await host.evaluate(() => {
    const s = (
      window as unknown as { __CALL_V4_SESSION__?: { killForTest: () => void } }
    ).__CALL_V4_SESSION__;
    s?.killForTest();
  });

  // Exactly the non-primary peer fails over, named; the
  // primary peer is untouched — per-peer state, not a global
  // banner. The old code gated this on `isPrimary` and would
  // have left j2's failure unnamed.
  const failed = await waitForHook(
    host,
    (h) =>
      h.v5.translationStates[j2Id]?.state === "failed-over" &&
      h.v5.translationStates[j2Id]?.cause === "v4-failed" &&
      h.v5.translationStates[j1Id]?.state === "live",
    15_000,
  );
  expect(failed.v5.translationStates[j2Id]?.state).toBe("failed-over");
  expect(failed.v5.translationStates[j1Id]?.state).toBe("live");
  const liveFailed = await waitForDiagEvent(
    host,
    (e) => e.kind === "live-failed" && (e.detail ?? "").startsWith("v4:") && e.peer === j2Id.slice(0, 8),
    15_000,
  );
  expect(liveFailed.peer).toBe(j2Id.slice(0, 8));
  // The pill still shows the SURVIVING peer live (§7.5 row 9:
  // rows 3/4 need NO live peer) — the failure is named
  // per-peer, not by taking the whole pill down.
  await expect(host.getByTestId("live-pill")).toHaveText("Listening via V4 · Transcribe Live", {
    timeout: 15_000,
  });
  await ctxB.close();
  await ctxC.close();
});

test("V5-S1. hung decode falls through to the next STT leg within its bound", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const [host] = await twoPageV5Call(
    browser,
    "en",
    ["శుభోదయం, ఎలా ఉన్నారు?", "ధన్యవాదాలు, బాగున్నాను"],
    { hangDecode: true, decodeTimeoutMs: 1500 },
  );
  // Leg 1 (live-chunk) can never decode — its POST is never
  // reached. Leg 2 (OpenRouter) serves on the original blob.
  await stubSttRoute(host, "**/api/v4/stt-live", async (route) => {
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "stubbed" }),
    });
  });
  let openRouterCalls = 0;
  const openRouterTexts = ["First openrouter sentence", "Second openrouter sentence"];
  await stubSttRoute(host, "**/api/v4/stt-openrouter", async (route) => {
    openRouterCalls += 1;
    const text = openRouterTexts[Math.min(openRouterCalls - 1, openRouterTexts.length - 1)];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text }),
    });
  });
  await startV5TextMode(host);

  // A speech turn with no Live final: the hung decode times out
  // at 1.5 s (not the 5 s design bound, and never forever) and
  // the turn completes via OpenRouter — inside bound + leg time.
  const startedAt = Date.now();
  await injectV5Turn(host, { speech: true });
  const first = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "First openrouter sentence" &&
          t.translated === "శుభోదయం, ఎలా ఉన్నారు?" &&
          t.final === true,
      ),
    30_000,
  );
  const firstMs = Date.now() - startedAt;
  // Grace 1.5 s + decode bound 1.5 s + leg time: well under the
  // 5 s design bound + leg time, and nowhere near a hang.
  expect(firstMs).toBeLessThan(15000);
  expect(openRouterCalls).toBeGreaterThanOrEqual(1);
  expect(first.v5.ledger[Object.keys(first.v5.ledger)[0] ?? ""]?.delivered).toBe(1);
  // The timeout was diagnosed, not swallowed.
  const timeoutNote = await waitForDiagEvent(
    host,
    (e) => e.kind === "quiet-note" && (e.detail ?? "").includes("decode timeout"),
    15_000,
  );
  expect(timeoutNote.detail).toContain("1500 ms");

  // Subsequent turns still process — the hung decode did not
  // wedge the pipeline.
  await injectV5Turn(host, { speech: true });
  const second = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "Second openrouter sentence" &&
          t.translated === "ధన్యవాదాలు, బాగున్నాను" &&
          t.final === true,
      ),
    30_000,
  );
  expect(second.transcriptTurns).toHaveLength(2);
});

test("V5-S2. recorder-dead finals snapshot as a turn, never attach to a later turn", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const [host] = await twoPageV5Call(browser, "en", [
    "శుభోదయం, ఎలా ఉన్నారు?",
    "ధన్యవాదాలు, బాగున్నాను",
  ]);
  await startV5TextMode(host);

  // The recorder dies while Live finals accumulate — the next
  // flush must snapshot those finals as a turn (or a named
  // drop), never leave them to attach to a later turn.
  await waitForV4Session(host);
  await host.evaluate(() => {
    const s = (
      window as unknown as {
        __CALL_V4_SESSION__?: {
          simulateRecorderDeadForTest: () => void;
          injectLiveFinalForTest: (text: string) => void;
          flushTurnForTest: () => void;
        };
      }
    ).__CALL_V4_SESSION__;
    s?.simulateRecorderDeadForTest();
    s?.injectLiveFinalForTest("First sentence");
    s?.flushTurnForTest();
  });

  const first = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "First sentence" &&
          t.translated === "శుభోదయం, ఎలా ఉన్నారు?" &&
          t.final === true,
      ),
    30_000,
  );
  expect(first.transcriptTurns).toHaveLength(1);
  // The dead recorder is a counted signal, not a quiet note.
  await waitForDiagEvent(host, (e) => e.kind === "capture-degraded", 15_000);

  // A later turn carries ONLY its own text — the snapshotted
  // final was consumed by the first turn, never re-attached.
  await injectV5Turn(host, { speech: true, liveFinal: "Second sentence" });
  const second = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "Second sentence" &&
          t.translated === "ధన్యవాదాలు, బాగున్నాను" &&
          t.final === true,
      ),
    30_000,
  );
  expect(second.transcriptTurns).toHaveLength(2);
  expect(second.transcriptTurns[0]?.heard).toBe("First sentence");
  expect(second.transcriptTurns[1]?.heard).toBe("Second sentence");
  const peerId = Object.keys(second.v5.ledger)[0] as string;
  expect(second.v5.ledger[peerId]?.delivered).toBe(2);
});

test("V5-S3. 4-drop Live sequence: chunked legs serve, live-exhausted + re-probe shown, watchdog still fires", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  // `suppressFlushes` on the host: phase B hangs every STT leg
  // for ~24 s, and the background flush loop would shed queued
  // flush turns (full weight each) behind the stalled turn —
  // the budget would exhaust and the session would fail before
  // the 60 s re-probe fires, so phase C could never run. The
  // flush loop itself is covered by S2 and the V4 suite; S3
  // gates the Live-exhaustion / re-probe sequence, not the
  // stall-budget interaction. (Production note: with flushes
  // live, a 24 s all-legs stall CAN exhaust the budget and fail
  // the session — the page-level V4 retry is then the recovery
  // path, not the re-probe.)
  await installV5(host, { transport: "dropping", suppressFlushes: true });
  await installV5(joiner);
  await stubTokenAndTranslate(host, "శుభోదయం, ఎలా ఉన్నారు?");
  await stubTokenAndTranslate(joiner, "శుభోదయం, ఎలా ఉన్నారు?");
  // Phase A: chunked legs serve. Phase B (hangStt) hangs every
  // STT leg so the turn stays open past the watchdog threshold.
  let hangStt = false;
  await stubSttRoute(host, "**/api/v4/stt-live", async (route) => {
    if (hangStt) {
      await new Promise(() => {});
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ finalText: "Chunked served this" }),
    });
  });
  await stubSttRoute(host, "**/api/v4/stt-openrouter", async (route) => {
    if (hangStt) {
      await new Promise(() => {});
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text: "OpenRouter served this" }),
    });
  });
  await host.route("**/api/groq-transcribe", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
      return;
    }
    if (hangStt) {
      await new Promise(() => {});
      return;
    }
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "stubbed" }),
    });
  });
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  await waitForHook(joiner, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  // No leg wait here: the dropping transport kills Live 200 ms
  // after each open, so the "live" leg may already be gone by
  // the time the hook polls. The engine attempt is the start
  // signal; exhaustion is the proof the drops happened.
  await startV5TextMode(host, false);

  // Three drops (1/2/4 s backoffs) → `live-exhausted` with a
  // 60 s re-probe timer. The 4th attempt IS the re-probe.
  const exhausted = await waitForHook(
    host,
    (h) => h.v5.liveExhausted === true && h.v5.reProbeInSec > 0,
    30_000,
  );
  expect(exhausted.v5.liveExhausted).toBe(true);
  expect(exhausted.v5.reProbeInSec).toBeGreaterThan(0);
  expect(exhausted.v5.reProbeInSec).toBeLessThanOrEqual(60);
  const connectsAfterExhaustion = await host.evaluate(
    () => (window as unknown as { __V5_S3_CONNECTS__?: number }).__V5_S3_CONNECTS__ ?? 0,
  );
  expect(connectsAfterExhaustion).toBeGreaterThanOrEqual(3);

  // A turn still serves — on the chunked legs, not Live.
  await injectV5Turn(host, { speech: true });
  const served = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) =>
          t.heard === "Chunked served this" &&
          t.translated === "శుభోదయం, ఎలా ఉన్నారు?" &&
          t.final === true,
      ) && h.peers[0]?.v4SttLeg === "live-chunk",
    30_000,
  );
  expect(served.peers[0]?.v4SttLeg).toBe("live-chunk");

  // Now stall a chunked turn: every STT leg hangs (each has an
  // 8 s fetch timeout, so the turn stays open ~24 s). The
  // watchdog STAYS ON while Live is down — it must fire
  // `stall-detected` on the serving legs while the turn is
  // still open, not after it terminates.
  hangStt = true;
  await injectV5Turn(host, { speech: true });
  const stalled = await waitForDiagEvent(
    host,
    (e) => e.kind === "stall-detected" && (e.detail ?? "").includes("serving legs stalled"),
    30_000,
  );
  expect(stalled.kind).toBe("stall-detected");
  const duringStall = await hook(host);
  const openTurns = duringStall.v5.turnRecords.filter((r) => r.outcome === null);
  expect(openTurns.length).toBeGreaterThanOrEqual(1);

  // The 4th Live attempt — the slow re-probe, ~60 s after
  // exhaustion — drops too (the transport still drops every
  // connection). Exhaustion persists: a failed re-probe does
  // NOT reset the budget, and the next probe is scheduled.
  const connects = await (async () => {
    const start = Date.now();
    while (Date.now() - start < 90_000) {
      const n = await host.evaluate(
        () => (window as unknown as { __V5_S3_CONNECTS__?: number }).__V5_S3_CONNECTS__ ?? 0,
      );
      if (n >= 4) return n;
      await host.waitForTimeout(1000);
    }
    throw new Error("re-probe (4th connect) never fired");
  })();
  expect(connects).toBeGreaterThanOrEqual(4);
  const afterReprobe = await hook(host);
  expect(afterReprobe.v5.liveExhausted).toBe(true);
  expect(afterReprobe.v5.reProbeInSec).toBeGreaterThan(0);
  await ctxB.close();
});
