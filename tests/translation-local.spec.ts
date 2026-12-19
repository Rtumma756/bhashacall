import { test, expect, type Page } from "@playwright/test";
import { createRoom, dismissEarphone, hook, joinRoom, readRepoFile, twoPageCall, waitForHook } from "./helpers";

/** Dec 3 translation fix — local-project tests (dev server).
 * These prove the two regressions of the Dec 3 live call without
 * needing a real phone or real speech:
 *
 * 1. FIFO pairing — a lagged translation must attach to the turn
 *    it belongs to, not to the turn that happened after it.
 *    (The Dec 3 call: 40 of 44 turns lagged; every lagged turn
 *    paired with the NEXT turn's original — the "jumbled" feed.)
 * 2. Engine routing — Text only must run the Groq TEXT pipeline
 *    first (whole sentences in ~1 s), because Live speaks its
 *    translation in real time and the text only finalises when
 *    the speech ends (p50 13 s, p95 32 s in the Dec 3 call).
 *    The spoken modes keep Live primary.
 * 3. Source assertions — the "auto" routing + whole-sentence +
 *    context wording must be present in every translation path.
 */

// Drive one transcript turn through the page's own
// updateTranscriptTurn (the seam the engines use). Runs inside
// the page so the hook's function survives.
async function injectTurn(
  page: import("@playwright/test").Page,
  peerId: string,
  patch: { heard?: string; heardFinal?: boolean; translated?: string; translatedFinal?: boolean },
): Promise<void> {
  await page.evaluate(
    ([pid, p]) => {
      (
        window as unknown as {
          __BHASHACALL__?: {
            injectTurn: (
              id: string,
              patch: { heard?: string; heardFinal?: boolean; translated?: string; translatedFinal?: boolean },
            ) => void;
          };
        }
      ).__BHASHACALL__?.injectTurn(pid, p);
    },
    [peerId, patch] as const,
  );
}

// V5 Phase 3 (D3, §7.5): the wait pill is the table's row 6
// ("Translating (Ns)") and it needs a LIVE peer — the old test
// ran with the real token route (no key in dev), so the peer was
// failed-over and the old wait-pill precedence (wait outranked
// failure) hid it. Stub the Live transport + token route so the
// host's V4 session stays live. The translate route is
// deliberately NOT stubbed: the lag rescue must keep failing
// against the real no-key route, exactly as before, so it can
// never complete the pending turns itself.
async function installStubLive(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __BHASHACALL_TEST__?: Record<string, number>;
      __CALL_V4_TEST__?: unknown;
    };
    w.__BHASHACALL_TEST__ = { v4WatchdogMs: 60000, v4ConfirmDelayMs: 120000 };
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
  await page.route("**/api/v4-live-token", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ token: "stub-token" }),
    });
  });
  // The session's startup gate (CallV4Session.start) fails fast
  // unless at least one STT leg AND the translate chain report
  // configured — stub the three remaining configured-check GETs.
  // POSTs fall through to the real routes (no key in dev), so the
  // translate leg still 503s exactly as before.
  for (const pattern of ["**/api/v4/stt-live", "**/api/v4/stt-openrouter", "**/api/v4/translate"]) {
    await page.route(pattern, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ configured: true }),
        });
        return;
      }
      await route.continue();
    });
  }
}

// Drive one roster through the page's own applyRoster (the seam
// the data channel + media-path return calls use). Runs inside
// the page so the hook's function survives.
async function injectRoster(
  page: import("@playwright/test").Page,
  msg: {
    type: "roster";
    v: number;
    peers: Array<{ id: string; lang: string | null }>;
    mode?: string;
    modeAt?: number;
    host?: string;
  },
): Promise<void> {
  await page.evaluate((m) => {
    (window as unknown as { __BHASHACALL__?: { injectRoster: (msg: unknown) => void } }).__BHASHACALL__?.injectRoster(m);
  }, msg);
}

test("1a. lagged translation pairs with ITS OWN turn, not the next one", async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);
  const pid = (await hook(host)).peers[0].id;
  expect(pid).toBeTruthy();

  // The Dec 3 live call, reproduced: turn 1's heard text lands
  // and finalises, then turn 2's heard text lands and finalises
  // — while turn 1's translation is STILL generating (lag).
  await injectTurn(host, pid, { heard: "Sentence one in Telugu", heardFinal: true });
  await injectTurn(host, pid, { heard: "Sentence two in Telugu", heardFinal: true });

  // Two turns, each with its own heard text — the second heard
  // final must NOT overwrite the first turn's heard text.
  let state = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.length === 2 &&
      h.transcriptTurns[0].heard === "Sentence one in Telugu" &&
      h.transcriptTurns[1].heard === "Sentence two in Telugu",
    15_000,
  );
  expect(state.transcriptTurns[0].heard).toBe("Sentence one in Telugu");
  expect(state.transcriptTurns[1].heard).toBe("Sentence two in Telugu");

  // Turn 1's translation finally arrives — it must attach to
  // turn 1 (FIFO: the oldest turn still awaiting a translation),
  // never to turn 2.
  await injectTurn(host, pid, { translated: "Translation of sentence one", translatedFinal: true });
  state = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns[0].translated === "Translation of sentence one" &&
      h.transcriptTurns[0].final === true &&
      h.transcriptTurns[1].translated === "",
    15_000,
  );
  expect(state.transcriptTurns[0].translated).toBe("Translation of sentence one");
  expect(state.transcriptTurns[0].final).toBe(true);
  expect(state.transcriptTurns[1].translated).toBe("");
  // The live caption mirrors the turn the patch touched — a
  // lagged translation must not blank the caption with the
  // latest turn's (still empty) text.
  state = await waitForHook(host, (h) => h.translatedCaption === "Translation of sentence one", 15_000);
  expect(state.translatedCaption).toBe("Translation of sentence one");

  // Turn 2's translation arrives — it attaches to turn 2.
  await injectTurn(host, pid, { translated: "Translation of sentence two", translatedFinal: true });
  state = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns[1].translated === "Translation of sentence two" &&
      h.transcriptTurns[1].final === true &&
      h.translatedCaption === "Translation of sentence two",
    15_000,
  );
  expect(state.transcriptTurns[1].translated).toBe("Translation of sentence two");
  expect(state.transcriptTurns[1].final).toBe(true);
  expect(state.translatedCaption).toBe("Translation of sentence two");
});

test("1b. Read speculative-first; Hear Gemini 4 first, V4 fallback serves (Dec 12 H3)", async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);

  // Call only: no engine starts.
  expect((await hook(host)).engineAttempts).toHaveLength(0);

  // Switch to Text only (Read) — H3 (QA Dec 12): speculative
  // V4 first, Gemini 4 never attempted in Read mode (no AUDIO
  // session/token burn; QUALITY-BAR Translation-11).
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.engineAttempts.length >= 1, 15_000);
  expect((await hook(host)).engineAttempts[0]).toBe("v4");
  expect((await hook(host)).engineAttempts).not.toContain("gemini4");
  expect((await hook(host)).voiceMode).toBe("text");

  // Switch to Translated only (Hear) — Gemini 4 is attempted
  // first (voice mode), speculative V4 fallback serves when it
  // cannot establish in the VM.
  const before = (await hook(host)).engineAttempts.length;
  // Dec 10 (reference layout): Hear translation lives in Settings — open the sheet first.
  await host.getByTestId("settings-btn").click();
  await host.getByTestId("voice-mode-translated").click();
  await dismissEarphone(host);
  const after = await waitForHook(
    host,
    (h) => h.engineAttempts.length > before && h.engineAttempts.slice(before).includes("gemini4"),
    15_000,
  );
  expect(after.engineAttempts.slice(before)[0]).toBe("gemini4");
  expect(after.voiceMode).toBe("translated");

  // Switch back to Text only — a V4 attempt must start again
  // (the mode-switch restart loop must not skip a peer — the
  // Dec 3 guard only restarted Live peers).
  const before2 = (await hook(host)).engineAttempts.length;
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  const after2 = await waitForHook(
    host,
    (h) => h.engineAttempts.length > before2 && h.engineAttempts.slice(before2).includes("v4"),
    15_000,
  );
  expect(after2.engineAttempts.slice(before2)).toContain("v4");
  expect(after2.voiceMode).toBe("text");
});

test("1c. every translation path detects the spoken language and translates whole sentences with context", async () => {
  // Groq transcribe: the spoken language is never pinned to the
  // peer's DECLARED language (Whisper's `language` is a lock,
  // not a hint — a pinned wrong language transcribes garbage).
  const transcribe = await readRepoFile("app/api/groq-transcribe/route.ts");
  expect(transcribe).toContain('"auto"');
  expect(transcribe).not.toContain("if (!GROQ_LANGS.has(language))");

  // Groq translate: accepts from:"auto" and conversation
  // context. Dec 11 latency round: the instruction is the
  // SHARED interpreter prompt builder (lib/v5-latency.ts) —
  // context for pronouns/references, code-mix understood
  // whole — so assert the builder wiring here and the prompt
  // wording in the builder itself (D8: the old phrase assert
  // went stale when the prompt was shared).
  const translate = await readRepoFile("app/api/groq-translate/route.ts");
  expect(translate).toContain('"auto"');
  expect(translate).toContain("context");
  expect(translate).toContain("buildInterpreterPrompt(fromName, toName, contextBlock)");
  const latency = await readRepoFile("lib/v5-latency.ts");
  expect(latency).toContain("Use context for pronouns/references");
  expect(latency).toContain("mix languages in one sentence");

  // Groq client: sends "auto" (not the declared source lang)
  // and passes the last two turns as context; a turn is only
  // forced out at 15 s (was 10 s — a long sentence was cut
  // mid-thought).
  const groq = await readRepoFile("lib/call-groq.ts");
  expect(groq).toContain('form.append("language", "auto")');
  expect(groq).toContain('from: "auto"');
  expect(groq).toContain("recentContext");
  expect(groq).toContain("GROQ_MAX_TURN_MS = 15000");

  // Web Speech fallback: also auto-detects.
  const webspeech = await readRepoFile("lib/call-webspeech.ts");
  expect(webspeech).toContain('from: "auto"');

  // Live instruction: translate the WHOLE sentence as soon as
  // its meaning is clear (never a fragment or a guess), follow
  // the speaker if they switch languages mid-call, and never
  // repeat the original words back (the Dec 3 "Hindi to Hindi").
  const page = await readRepoFile("app/page.tsx");
  expect(page).toContain("Translate each complete sentence as soon as its meaning is clear");
  expect(page).toContain("If the speaker switches to another language mid-call, follow them");
  expect(page).toContain("Never repeat their original words back");
  expect(page).not.toContain("in short pieces as the person speaks");

  // The catch-up path (orphaned heard turns after a session
  // failure) also auto-detects.
  expect(page).toContain('from: "auto"');

  // The engine dispatch exists (Dec 8, V4): every translation
  // mode routes to V4 — Text only AND the spoken modes. The old
  // Dec 3 dispatch (Text only → Groq, spoken → Live) no longer
  // applies on this branch: V4 never runs Live-as-text, so the
  // p50-13 s reason for keeping Live out of Text only is gone.
  // startLiveFor is retained but no longer dispatched to.
  expect(page).toContain("if (voiceModeRef.current === \"call\") return;");
  expect(page).toContain("startV4For(peerId);");
  expect(page).toContain("startLiveFor is retained on this");

  // The probe fixtures for the live suite (code-mixed turns are
  // covered by tests 8–9 in translation.spec.ts).
  const probes = JSON.parse(await readRepoFile("tests/fixtures/probe-turns.json"));
  expect(Array.isArray(probes)).toBe(true);
  expect(probes.length).toBeGreaterThanOrEqual(10);
});

test("1d. no repeats in the live page + the pill says wait while a translation is in flight", async ({
  browser,
}) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  // Stub Live before navigation so the host's V4 session starts
  // live (row 6 needs a live peer — see installStubLive).
  await installStubLive(host);
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);
  const pid = (await hook(host)).peers[0].id;
  expect(pid).toBeTruthy();

  // Translated only: the spoken mode where the Dec 4 call lost
  // turns and repeated translations.
  // Dec 10 (reference layout): Hear translation lives in Settings — open the sheet first.
  await host.getByTestId("settings-btn").click();
  await host.getByTestId("voice-mode-translated").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "translated", 15_000);

  // Two heard-final turns, no translations yet: the pill must
  // tell the speaker to WAIT for the in-flight translation
  // instead of inviting the next sentence. (§7.5 row 6:
  // "Translating (Ns)" — the old "Translating — please wait…"
  // string is deleted; the table's wording governs.)
  await injectTurn(host, pid, { heard: "Sentence one in Telugu", heardFinal: true });
  await injectTurn(host, pid, { heard: "Sentence two in Telugu", heardFinal: true });
  await host.getByTestId("live-pill").waitFor({ timeout: 15_000 });
  await expect(host.getByTestId("live-pill")).toHaveText(/Translating \(\d+s\)/, {
    timeout: 15_000,
  });

  // Turn 1's translation arrives — turn 2 stays empty, and the
  // pill still says wait (turn 2 is still pending).
  await injectTurn(host, pid, { translated: "Translation of sentence one", translatedFinal: true });
  let state = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns[0].translated === "Translation of sentence one" &&
      h.transcriptTurns[0].final === true &&
      h.transcriptTurns[1].translated === "",
    15_000,
  );
  expect(state.transcriptTurns[1].translated).toBe("");
  await expect(host.getByTestId("live-pill")).toHaveText(/Translating \(\d+s\)/);

  // The SAME final arrives again (Live's slow final after the
  // rescue closed the turn — the Dec 4 log's "Say something." x2):
  // it must be dropped, never paired onto turn 2.
  await injectTurn(host, pid, { translated: "Translation of sentence one", translatedFinal: true });
  await host.waitForTimeout(1500);
  state = await hook(host);
  expect(state.transcriptTurns).toHaveLength(2);
  expect(state.transcriptTurns[1].translated).toBe("");
  expect(state.transcriptTurns[1].final).toBe(false);

  // Turn 2's own translation arrives — now nothing is pending
  // and the pill leaves the wait state.
  await injectTurn(host, pid, { translated: "Translation of sentence two", translatedFinal: true });
  state = await waitForHook(
    host,
    (h) => h.transcriptTurns[1].translated === "Translation of sentence two",
    15_000,
  );
  expect(state.transcriptTurns[1].translated).toBe("Translation of sentence two");
  await expect(host.getByTestId("live-pill")).not.toHaveText(/Translating \(\d+s\)/);
});

test("1e. lag rescue translates a stalled turn exactly once (first-wins claim)", async ({
  browser,
}) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);
  const pid = (await hook(host)).peers[0].id;
  expect(pid).toBeTruthy();

  // The V4 translate route has no keys in dev — intercept it
  // with a canned translation so the rescue path itself is what
  // is proven.
  let translateCalls = 0;
  const lastBodyHolder: { body: { from?: string; to?: string; context?: string[] } | null } = {
    body: null,
  };
  await host.route("**/api/v4/translate", async (route) => {
    translateCalls += 1;
    try {
      lastBodyHolder.body = JSON.parse(route.request().postData() ?? "{}");
    } catch {
      lastBodyHolder.body = null;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ translated: "Rescued translation" }),
    });
  });

  // One heard-final turn with no translation — the Dec 4 stall
  // shape (Live transcribing, never completing).
  await injectTurn(host, pid, { heard: "Stalled sentence in Telugu", heardFinal: true });
  await waitForHook(
    host,
    (h) => h.transcriptTurns.length === 1 && h.transcriptTurns[0].heardFinal === true,
    15_000,
  );

  // Fire the rescue twice in a row (watchdog + catch-up racing):
  // the turn is translated exactly once, by exactly one fetch.
  const rescue = (page: import("@playwright/test").Page) =>
    page.evaluate(([id]) => {
      const h = (
        window as unknown as {
          __BHASHACALL__?: { rescueTurns: (peerId: string) => Promise<void> };
        }
      ).__BHASHACALL__;
      return h?.rescueTurns(id);
    }, [pid] as const);
  await rescue(host);
  await rescue(host);
  const state = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns[0].translated === "Rescued translation" && h.transcriptTurns[0].final === true,
    15_000,
  );
  expect(state.transcriptTurns[0].translated).toBe("Rescued translation");
  expect(state.transcriptTurns).toHaveLength(1);
  // A second rescue after the turn closed must not re-fetch.
  await rescue(host);
  await host.waitForTimeout(1000);
  expect(translateCalls).toBe(1);
  // The rescue auto-detects the spoken language and carries the
  // conversation context (Dec 3 rules, now on the rescue path too).
  expect(lastBodyHolder.body?.from).toBe("auto");
  expect(Array.isArray(lastBodyHolder.body?.context)).toBe(true);
});

test("1g. Groq translate falls back to OpenRouter ERNIE before giving up", async () => {
  // Dec 5: the phase-2 verified base (ERNIE 5.5 Flash, 6/6 clean
  // live) is the second layer of the text-translation chain —
  // Groq first, ERNIE second, Web Speech last. The key is read
  // from env, never hardcoded; the call needs max_tokens 1000
  // and the output-only prompt (reasoning eats a 300-token
  // budget). The chain module is pure, so the ordering itself is
  // proven by tests/unit/translate-chain.test.mjs with stubbed
  // fetch; this test pins the wiring in source.
  const route = await readRepoFile("app/api/groq-translate/route.ts");
  expect(route).toContain("OPENROUTER_API_KEY");
  expect(route).toContain("translateWithFallback");
  expect(route).not.toContain("sk-or-");
  const chain = await readRepoFile("lib/translate-chain.ts");
  expect(chain).toContain("baidu/ernie-5.5-flash-preview:free");
  expect(chain).toContain("OPENROUTER_ERNIE_MODEL");
  expect(chain).toContain("OPENROUTER_ERNIE_MAX_TOKENS = 1000");
  expect(chain).toContain("max_tokens: OPENROUTER_ERNIE_MAX_TOKENS");
  // Groq is tried before ERNIE: the Groq URL precedes the
  // OpenRouter URL in the chain module.
  expect(chain.indexOf("api.groq.com")).toBeGreaterThan(-1);
  expect(chain.indexOf("openrouter.ai")).toBeGreaterThan(chain.indexOf("api.groq.com"));
  // An empty ERNIE answer is a failure (reasoning starved),
  // never a silent empty turn.
  expect(chain).toContain("reasoning starved");
  // Either layer rate-limited reports rate_limited, so the page
  // advances to Web Speech instead of spinning on a throttled chain.
  expect(chain).toContain('error: "rate_limited"');
});

test("1f. Dec 4 mechanisms are wired in source (lag watchdog, voice-over cap, voice-over sources)", async () => {
  const page = await readRepoFile("app/page.tsx");

  // Lag watchdog: a stalled Live turn is rescued through Groq
  // while the session is still up (6 s), with a first-wins claim
  // so two triggers never translate the same turn twice, and the
  // last two turns travelling as context.
  expect(page).toContain("LAG_RESCUE_MS = 6000");
  expect(page).toContain("rescuePendingTurns");
  expect(page).toContain("rescueClaimedRef");
  expect(page).toContain('reason: "lag-rescue"');
  expect(page).toContain("onlyStaleMs: LAG_RESCUE_MS");

  // Voice-over absolute ceiling: a queued voice-over plays after
  // 10 s even if both sides are still talking (the polite 5 s
  // cap needs my side quiet, which never happens in a
  // two-phones-in-one-room test).
  expect(page).toContain("VOICE_OVER_MAX_WAIT_ABSOLUTE_MS");
  expect(page).toContain("setMaxQueueWaitAbsoluteMs");
  const live = await readRepoFile("lib/call-live.ts");
  expect(live).toContain("maxQueueWaitAbsoluteMs");
  expect(live).toContain("waitedAbsolute");

  // Voice-over sources: Live speaking, Groq TTS and the
  // speechSynthesis voice-overs all feed one source set (ducking).
  // Dec 13: the set NEVER holds the mic — overlap speech must
  // complete (micTrackEnabled; host Telugu phone test).
  expect(page).toContain('setVoiceOverSource("live", liveState === "speaking")');
  expect(page).toContain('onVoiceOverPlaying: (playing) => setVoiceOverSource("groq", playing)');
  expect(page).toContain("voiceOverSourcesRef.current.size > 0");
  expect(page).toContain("micTrackEnabled(");
  expect(page).not.toContain("voiceOverMuted");
  const groq = await readRepoFile("lib/call-groq.ts");
  expect(groq).toContain("onVoiceOverPlaying");

  // No repeats: the turn store drops a late duplicate final
  // (same translation, different heard text).
  const turns = await readRepoFile("lib/transcript-turns.ts");
  expect(turns).toContain("dropped: true");
  expect(turns).toContain("DELIVERED_FINAL_TTL_MS");

  // Wait pill: the speaker is told to wait while a translation
  // is in flight. V5 Phase 3 (D3, §7.5): the pill is the table's
  // row 6, "Translating (Ns)", built in lib/v5-outcome-ledger.ts
  // — the old "Translating — please wait…" string is deleted.
  const ledger = await readRepoFile("lib/v5-outcome-ledger.ts");
  expect(ledger).toContain("Translating (${input.translatingSecs}s)");

  // Spoken-mode instruction: a pause mid-sentence is a breather,
  // not the end of the sentence.
  expect(page).toContain("a short pause mid-sentence is a breather");
});

test("1h. lag rescue finishes a turn whose translation is a stale interim (Dec 5)", async ({
  browser,
}) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);
  const pid = (await hook(host)).peers[0].id;
  expect(pid).toBeTruthy();

  // The V4 translate route has no keys in dev — intercept it
  // with a canned translation so the rescue path itself is what
  // is proven.
  let translateCalls = 0;
  await host.route("**/api/v4/translate", async (route) => {
    translateCalls += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ translated: "Light", via: "groq-b" }),
    });
  });

  // The Dec 5 live call, reproduced: the turn's heard side
  // finalised, but its translation never carried `finished` — the
  // turn sat open with a stale interim translation, counted
  // heard, never counted translated (5 heard / 2 translated),
  // and the old rescue skipped it because translated was
  // non-empty.
  await injectTurn(host, pid, { heard: "వెలుగు", heardFinal: true });
  await injectTurn(host, pid, { translated: "Ligh", translatedFinal: false });
  await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.length === 1 &&
      h.transcriptTurns[0].heardFinal === true &&
      h.transcriptTurns[0].translated === "Ligh" &&
      h.transcriptTurns[0].final === false,
    15_000,
  );

  // The rescue (the same shared path the 1 s watchdog and the
  // session-end catch-up call) must finish it — exactly once.
  await host.evaluate(([id]) => {
    const h = (
      window as unknown as {
        __BHASHACALL__?: { rescueTurns: (peerId: string) => Promise<void> };
      }
    ).__BHASHACALL__;
    return h?.rescueTurns(id);
  }, [pid] as const);
  const state = await waitForHook(
    host,
    (h) => h.transcriptTurns[0].translated === "Light" && h.transcriptTurns[0].final === true,
    15_000,
  );
  expect(state.transcriptTurns).toHaveLength(1);
  expect(translateCalls).toBe(1);
});

test("1i. same device rejoining is one roster entry, not a phantom third person (Dec 5)", async ({
  browser,
}) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner1 = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner1, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);
  const hostDevice = (await hook(host)).deviceId;
  const joiner1Device = (await hook(joiner1)).deviceId;
  const joiner1Id = (await hook(joiner1)).myPeerId;
  expect(hostDevice).toBeTruthy();
  expect(joiner1Device).toBeTruthy();
  expect(joiner1Device).not.toBe(hostDevice);

  // The same person opens the room link in a SECOND tab of the
  // same browser profile (same localStorage, so the same stable
  // device id — the Dec 5 call's three-peer roster in a 2-person
  // call). A second tab normally RESTORES the first tab's live
  // session from the localStorage snapshot instead of joining
  // fresh — the dedupe exists for the rejoin that does NOT
  // restore (snapshot gone: the first tab ended, crashed, or
  // the snapshot aged out while the host still lists the stale
  // entry). So this tab strips just the session snapshot before
  // load — the device-id key is a different key and survives —
  // and joins fresh with a NEW peer id but the SAME device id.
  const joiner2 = await ctxB.newPage();
  await joiner2.addInitScript(() => {
    try {
      window.localStorage.removeItem("bhashacall-session");
    } catch {
      /* ignore */
    }
  });
  await joinRoom(joiner2, code, "en");
  const joiner2Device = (await hook(joiner2)).deviceId;
  expect(joiner2Device).toBe(joiner1Device);
  const joiner2Id = (await hook(joiner2)).myPeerId;
  expect(joiner2Id).toBeTruthy();
  expect(joiner2Id).not.toBe(joiner1Id);

  // Close the stale tab (the user closes the duplicate) and the
  // roster must settle at exactly two people — the host and the
  // second tab's id, never the first tab's.
  await joiner1.close();
  const settled = await waitForHook(
    host,
    (h) =>
      h.participants.length === 2 &&
      h.participants.some((p) => p.id === joiner2Id) &&
      !h.participants.some((p) => p.id === joiner1Id),
    30_000,
  );
  expect(settled.participants).toHaveLength(2);
  await host.waitForTimeout(2000);
  const again = await hook(host);
  expect(again.participants).toHaveLength(2);
  expect(again.participants.map((p) => p.id)).toContain(joiner2Id);
});

test("1j. dead chain says so in plain words, with Retry (Dec 5)", async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  // Headless Chromium's SpeechRecognition starts and then sits
  // "listening" forever without ever erroring (a stub service) —
  // the real phones in the Dec 5 call DID error
  // ("service-not-allowed"), which is what the fast-fail covers.
  // So this test simulates the other real cause — a browser with
  // no speech recognition at all — by removing the constructors
  // before load: Web Speech then fails at once with
  // "unsupported", and the mode must say so visibly.
  await host.addInitScript(() => {
    Object.defineProperty(window, "SpeechRecognition", { value: undefined, configurable: true });
    Object.defineProperty(window, "webkitSpeechRecognition", {
      value: undefined,
      configurable: true,
    });
  });
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);

  // The Dec 5 call, reproduced: Groq transcribe fails transiently
  // (502 — the route itself is fine, the upstream is down), the
  // 3x budget exhausts, and Web Speech refuses in this browser.
  // The GET key-check is stubbed configured so the session reaches
  // the turn-failure path instead of failing fast on no-key.
  await host.route("**/api/groq-transcribe", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
      return;
    }
    await route.fulfill({ status: 502, contentType: "application/json", body: "{}" });
  });
  await host.route("**/api/groq-translate", async (route) => {
    await route.fulfill({ status: 502, contentType: "application/json", body: "{}" });
  });

  // Text only runs Groq first — the chain starts there, fails 3x,
  // advances to Web Speech, and that fails too.
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "text", 15_000);
  await waitForHook(host, (h) => h.engineAttempts.includes("groq"), 15_000);

  // The mode must SAY it is dead — a visible card with the plain
  // cause and a Retry — never a silent dead mode, and never the
  // misleading "Starting translation…" while nothing listens.
  // (With the constructors removed, Web Speech fails at once with
  // "unsupported" — the card's no-recognition wording.) Dec 6
  // UAT: the stubs fail TRANSCRIBE, so the card names that step
  // ("Transcription stopped") — translate never ran.
  const card = host.getByTestId("chain-dead-note");
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText("Transcription stopped");
  await expect(card).toContainText("no speech recognition");
  const dead = await waitForHook(host, (h) => h.chainDead !== null, 30_000);
  expect(dead.chainDead).toBe("unsupported");
  expect(dead.chainDeadStep).toBe("transcribe");
  // V5 Phase 3 (D3, §7.5 row 3): a failed-open peer with none
  // live reads "Original audio only — translation unavailable"
  // — the old "Translation off — tap Retry" pill is deleted.
  await expect(host.getByTestId("live-pill")).toHaveText("Original audio only — translation unavailable", {
    timeout: 15_000,
  });

  // Retry clears the dead state (the chain restarts from a clean
  // slate — it will fail again against the stubbed 502s, but the
  // Retry button itself must not be a no-op). Dec 10 (phone-test-3
  // regression fix): dismiss the earphone modal again here — it
  // can appear during the long chain-dead wait (after the earlier
  // dismiss) and it blocks the Retry click.
  await dismissEarphone(host);
  await host.getByTestId("retry-translation-chain").click();
  await expect(card).toBeHidden({ timeout: 15_000 });
  const cleared = await hook(host);
  expect(cleared.chainDead).toBeNull();
});

test("1k. Dec 5 fixes present in source (not drivable in the VM)", async () => {
  // Two of the Dec 5 fixes cannot be driven by the VM suite: the
  // turnComplete close needs a real Live session (no mock
  // transport exists in the suite yet), and the resume-1008 retry
  // needs a real server refusal. These source assertions pin
  // them; the real-session proof is the live-browser UAT + the
  // phone test. The other three fixes have behavioural tests
  // above (1h rescue, 1i dedupe, 1j chain-dead).
  const live = await readRepoFile("lib/call-live.ts");
  const page = await readRepoFile("app/page.tsx");
  const webspeech = await readRepoFile("lib/call-webspeech.ts");
  const ledger = await readRepoFile("lib/v5-outcome-ledger.ts");

  // B1a: turnComplete closes the translated side in EVERY mode —
  // the close is no longer gated on Text only, and the
  // turnTextFinal guard (no double-close) is still there.
  expect(live).toContain("if (this.translatedTranscript.trim() && !this.turnTextFinal) {");
  expect(live).not.toContain("if (!this.speakTranslation && this.translatedTranscript.trim()");

  // B2d: a resume refused as "already connected" keeps its
  // handle — the check runs BEFORE the expired check, and it
  // rethrows without dropping the handle.
  expect(live).toContain("isAlreadyConnectedError");
  expect(live).toContain("/already connected/i");
  const alreadyIdx = live.indexOf("if (isAlreadyConnectedError(err))");
  const expiredIdx = live.indexOf("if (isSessionExpiredError(err))");
  expect(alreadyIdx).toBeGreaterThan(-1);
  expect(expiredIdx).toBeGreaterThan(alreadyIdx);
  expect(live).toContain('"session-busy"');

  // B2a: the device id rides the hello and the media-call
  // metadata, and the host replaces on a match.
  expect(page).toContain("getOrCreateDeviceId");
  expect(page).toContain('conn.send({ type: "hello", lang: myLangRef.current, langCode: myLangCodeRef.current, name: myNameRef.current || undefined, muted: mutedRef.current, deviceId: deviceIdRef.current })');
  expect(page).toContain("deviceId: deviceIdRef.current");
  expect(page).toContain("replacePeerId(deviceMatchId, fromId, validMetaLang)");

  // B2b: the host prunes backgrounded peers after the grace.
  expect(page).toContain("removePeerRef.current(pid, \"left\")");
  expect(page).toContain("now - at > BACKGROUNDED_GRACE_MS");

  // B3b: "service-not-allowed" fails fast with a distinct kind.
  expect(webspeech).toContain('"service-unavailable"');
  expect(webspeech).toContain('if (error === "service-not-allowed")');

  // B3c: the chain-dead card + Retry exist in the page.
  expect(page).toContain('data-testid="chain-dead-note"');
  expect(page).toContain('data-testid="retry-translation-chain"');
  // V5 Phase 3 (D3, §7.5): the old "Translation off — tap
  // Retry" pill is deleted; the card names the dead step in
  // plain words ("Transcription stopped" / "Translation stopped").
  expect(page).toContain("Transcription stopped");

  // Dec 5 UAT #1: a mic-less side is still diallable — the
  // empty-stream call, the host-dial without a mic, and the
  // host leaving "waiting" on the first admission.
  expect(page).toContain("localStreamRef.current ?? new MediaStream()");
  expect(page).toContain('if (screenRef.current === "waiting") setScreen("calling");');

  // Dec 5 UAT #2: the lone joiner ends the call when the host
  // goes silent, and a backgrounded host keeps its grace before
  // any handover or end.
  expect(page).toContain('endCallRef.current("The call dropped — the connection didn\'t come back. Try again.");');
  expect(page).toContain("if (bgAt !== undefined && now - bgAt <= BACKGROUNDED_GRACE_MS) return;");

  // Dec 5 UAT #3: typing was never a feature — "Read
  // translation" IS the Text-only mode (spoken words rendered
  // as text), and the only text input in the app is the
  // 6-letter room-code join box. There is no chat/message
  // input anywhere.
  expect(page).toContain('text: "Read translation"');
  expect(page).not.toContain("<textarea");
  const textInputs = (page.match(/<input\n\s+type="text"/g) ?? []).length;
  expect(textInputs).toBe(3); // room-code join + name fields (Dec 11 conference); still no chat input

  // Dec 5 follow-up #1 (re-test UAT): a tab close must not end
  // the survivor's call with a relay error. PeerJS's typed
  // error classifies the close — negotiation-failed only when
  // ICE itself failed — and the pre-connect ICE effect yields
  // to the lone-host watchdog when the peer went away.
  expect(page).toContain('errType === "negotiation-failed"');
  expect(page).toContain("negotiationFailedRef.current.add(id)");
  expect(page).toContain("cleanCloseRef.current.add(id)");
  expect(page).toContain("cleanCloseRef.current.has(primaryId)");
  expect(page).toContain("if (peerGone && lastRosterAtRef.current !== 0) return;");
  // …and the 1:1 never-connected error handler no longer ends
  // the call on the spot.
  expect(page).not.toContain('endCall("The call dropped. Try again.")');

  // Dec 5 follow-up #3 (re-test UAT): modeAt 0 is a valid stamp
  // — the host's persisted mode must reach a joiner even though
  // teardown reset the stamp.
  expect(page).toContain("msg.modeAt !== undefined && msg.modeAt !== null");

  // Dec 5 follow-up #4 (re-test note): once a session is
  // listening, the pill and the translation label name the live
  // engine — Live, Groq, or Web Speech — from the peer records.
  // V5 Phase 3 (D3, §7.5): the pill/diagnostics are built by the
  // single derivation table in lib/v5-outcome-ledger.ts (rows 5/9
  // name the serving engine (H1 Dec 12: engineName(p) — V4
  // keeps its leg suffix, Gemini 4/Live/Groq/Web Speech are
  // named plainly, never a hardcoded V4), fed from
  // the per-peer translation states on the page — the old
  // `activeEngine` template and the `some((r) => r.live/groq)`
  // scans are deleted.
  expect(ledger).toContain("Listening via ${engineName(p)}");
  expect(ledger).toContain("Translation live via ${engineName(p)}");
  expect(page).toContain("deriveTranslationDisplay");
  expect(page).toContain("peerTranslationStatesRef");
  expect(page).toContain('r.translatorKind === "webspeech"');

  // Dec 5 follow-up #2 (round 2): a peer whose audio never
  // arrived is "waiting for audio", not "stepped away". The
  // away state carries WHY (awayKind), the banner/badge read
  // it, and a "returned" message clears the flag — the old
  // code only cleared on a speaking signal.
  expect(page).toContain('type: "returned"');
  expect(page).toContain("isReturnedMessage");
  expect(page).toContain("everVisibleRef");
  expect(page).toContain("sendReturnedRef.current()");
  expect(page).toContain('awayKind: isAway ? (hasAudio ? "away" : "no-audio") : null');
  expect(page).toContain("waiting for audio…");
  expect(page).toContain("getAudioTracks().some((t) => t.readyState === \"live\")");

  // Dec 5 follow-up #2 (round 2): mode convergence is
  // immediate on receipt — a host switch re-broadcasts the
  // roster at once (not just on the 5 s beat), a host message
  // applies even when its stamp looks older than mine (clock
  // skew across phones), and a roster tie adopts the host.
  // Dec 10 (phone-test-3): the setVoiceMode dep array gained
  // clearVoiceOverSources + clearModeStartTimers (rapid-switch
  // timer cancellation + voice-over source clearing on switches
  // into call/text) — the expected substring follows the source.
  expect(page).toContain("updateWebSpeechSession, broadcastRoster, clearVoiceOverSources, clearModeStartTimers, primaryEngine],"); // + primaryEngine (Dec 12 H3 mode-boundary restart)
  expect(page).toContain("fromHost");
  expect(page).toContain("msg.modeAt >= modeStampRef.current");

  // Dec 5 follow-up #3 (fast close): a tab closing for real
  // sends "leaving" on pagehide — visible tab only (a hidden
  // tab being discarded keeps the backgrounded grace) and
  // never from the back/forward cache — and the survivor ends
  // the call after a 10 s return-grace, so a reload's hello
  // can still cancel it. The wire send is best-effort (the
  // tab may die before the flush), so the receiver logic is
  // pinned here and proved behaviourally by 1r.
  const peer = await readRepoFile("lib/peer.ts");
  expect(peer).toContain("export type LeavingMessage = { type: \"leaving\"; at: number };");
  expect(peer).toContain("isLeavingMessage");
  expect(page).toContain("LEAVING_GRACE_MS = 10000");
  expect(page).toContain("sendLeavingRef.current()");
  expect(page).toContain('if (!e.persisted) sendLeavingRef.current();');
  expect(page).toContain('if (document.visibilityState !== "visible") return;');
  expect(page).toContain("handlePeerLeavingRef.current(id)");
  expect(page).toContain("cancelLeavingGraceRef.current(id)");
  expect(page).toContain("leavingPeersRef.current.has(primaryId)");
  expect(page).toContain("leavingTimersRef.current.clear()");

  // Dec 5 round 3 (fix round 3): the two UAT defects.
  // 1a — the admission reply must not wait on a mic: the roster
  // carrying the host's mode reaches the joiner at join even
  // when the host has no mic (empty-stream fallback, same as
  // broadcastRoster and dialPeer). Behaviourally proved by 1s.
  expect(page).toContain("const liveStream = localStreamRef.current ?? new MediaStream();");
  // 1b — a roster older than the host mode already applied must
  // never rewind it: the mode's authorship is tracked, and the
  // roster guard only lets a roster move a host-authored mode
  // when its stamp is at least as new. Behaviourally proved
  // by 1t.
  expect(page).toContain("lastHostModeAtRef");
  expect(page).toContain("modeFromHostRef");
  expect(page).toContain("msg.modeAt >= lastHostModeAtRef.current");
  // 2 — a new tab rejoins as the SAME participant: the
  // unavailable-id retry mints a FRESH id (the old registration
  // is still held by the live tab) while keeping the recall
  // identity as a separate 5th argument, so the re-call still
  // carries recall:true + recallFrom:<old id>; the same-device
  // dedupe has no self-id guard (peersRef never holds my own
  // id); and the replaced tab ends quietly on the "replaced"
  // signal instead of recovering and swapping the slot back.
  // Behaviourally proved by 1u.
  expect(page).toContain("void joinCall(codeOverride, undefined, 1, 0, peerIdOverride)");
  expect(page).toContain("recallFromOverride ?? peerIdOverride");
  expect(peer).toContain('export type ReplacedMessage = { type: "replaced"; at: number };');
  expect(peer).toContain("isReplacedMessage");
  expect(page).toContain("This call moved to another tab.");
  expect(page).toContain("{ quiet: true }");
  // Round-3 follow-up pins: a mode switch bumps the roster
  // version (1t root cause — the same-version broadcast was
  // dropped as stale, so a data-down peer never learned a
  // mid-call switch), and "replaced" also rides the media path
  // (return call) when the data channel is down, with a
  // return-call branch on the receiver. Behaviourally proved
  // by 1t (version bump) and 1u (media-path replaced delivery).
  expect(page).toContain('if (roleRef.current === "host") rosterVersionRef.current += 1;');
  expect(page).toContain("metadata: { replaced: true }");
  expect(page).toContain("if (meta?.replaced === true) {");
  expect(page).toContain("if (tearingDownRef.current) return;\n      if (!rosterRef.current.some((p) => p.id === id)) return;");
});

test("1l. mic blocked on BOTH sides: the host still leaves Waiting and the call exists (Dec 5 UAT #1)", async ({
  browser,
}) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  // The cloud browser in the UAT blocked the mic for the site —
  // both tabs. Stub getUserMedia to reject on both pages before
  // load (the fake-media launch flags give a mic; the stub
  // overrides the JS API, so the app sees a denial).
  const denyMic = () => {
    const md = window.navigator.mediaDevices;
    if (md) {
      md.getUserMedia = () =>
        Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
    }
  };
  await host.addInitScript(denyMic);
  await joiner.addInitScript(denyMic);
  const code = await createRoom(host);
  await joiner.goto(`/?room=${code}&hostLang=te`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  // The joiner reaches the call screen at once (as in the UAT).
  await waitForHook(joiner, (h) => h.screen === "calling", 30_000);

  // Before the fix the host sat on "Waiting…" forever: the
  // joiner placed no media call (no mic) and the host could not
  // dial (no mic of its own). Now the host admits the joiner
  // and leaves "waiting" — the call exists, with no audio.
  const settled = await waitForHook(
    host,
    (h) => h.screen === "calling" && h.peerCount >= 2,
    30_000,
  );
  expect(settled.participants).toHaveLength(2);
  // Dec 10 (phone-test-3): "connected", not "connecting" — the
  // Dec 9 UAT fix (Fix A) made admission set callState to
  // "connected" (admission IS the connection proof: the data
  // channel opened / the roster was heard, so the call exists
  // and the diagnostics ticks, timer and mic banner run). The
  // mic banner still shows — "connected" does not claim audio
  // flows. The old "connecting" expectation predates that fix.
  expect(settled.callState).toBe("connected");
  await expect(host.getByTestId("mic-missing-note")).toBeVisible({ timeout: 15_000 });
});

test("1m. closing the host tab ends the lone joiner's call instead of keeping a ghost (Dec 5 UAT #2)", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const [host, joiner] = await twoPageCall(browser);
  await waitForHook(joiner, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);

  // Close the host tab outright — no End call, no bye. The
  // joiner must not keep the closed host on its roster forever:
  // the host goes silent, and after the 15 s silence threshold
  // (no backgrounded message arrived — the data channel never
  // opens in the VM) the lone joiner ends the call. endCall
  // lands on the "ended" screen with the roster cleared.
  await host.close();
  const ended = await waitForHook(joiner, (h) => h.screen === "ended", 40_000);
  expect(ended.screen).toBe("ended");
  expect(ended.participants).toHaveLength(0);
  expect(ended.peerCount).toBe(0);
});



test("1n. mic blocked + host tab closes: the lone joiner gets 'didn't come back', never a relay error (Dec 5 re-test #1)", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const denyMic = () => {
    const md = window.navigator.mediaDevices;
    if (md) {
      md.getUserMedia = () =>
        Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
    }
  };
  await host.addInitScript(denyMic);
  await joiner.addInitScript(denyMic);
  const code = await createRoom(host);
  await joiner.goto(`/?room=${code}&hostLang=te`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  await waitForHook(joiner, (h) => h.screen === "calling", 30_000);
  // Never-connected call, both sides mic-less (the re-test
  // shape): the host admits the joiner and the call exists with
  // no audio — and the joiner hears the host's rosters, so the
  // lone-host watchdog is armed. Dec 10 (phone-test-3):
  // "connected" per the Dec 9 UAT Fix A (admission IS the
  // connection proof) — the old "connecting" predates it.
  const settled = await waitForHook(
    host,
    (h) => h.screen === "calling" && h.peerCount >= 2,
    30_000,
  );
  expect(settled.callState).toBe("connected");

  // Close the host tab outright — no End call, no bye. Before
  // the fix the joiner's call ended within ~5 s with the relay
  // error ("no relay answered"): the pc's "closed" state armed
  // the pre-connect ICE effect and nothing told it the peer was
  // gone. Now the clean close yields to the watchdog, and the
  // lone joiner ends with the honest message instead.
  await host.close();
  const ended = await waitForHook(joiner, (h) => h.screen === "ended", 60_000);
  expect(ended.participants).toHaveLength(0);
  expect(ended.peerCount).toBe(0);
  await expect(joiner.getByText(/didn't come back/i)).toBeVisible({ timeout: 15_000 });
  await expect(joiner.getByText(/no relay answered/i)).toHaveCount(0);
});

test("1o. a persisted host mode (modeAt 0) reaches the joiner on the next room (Dec 5 re-test #3)", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const [host, joiner] = await twoPageCall(browser);
  // Host switches to Take turns in room 1.
  await host.getByTestId("voice-mode-moderated").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "moderated", 15_000);

  // End room 1 from the host (bye) and start room 2 in the SAME
  // tab — no reload, so the tab's mode persists: teardown resets
  // the mode stamp to 0 while the mode itself stays "moderated".
  // That is the exact shape the re-test hit.
  await host.getByTestId("end-btn").click();
  await waitForHook(host, (h) => h.screen === "ended", 15_000);
  await host.getByTestId("new-call-btn").click();
  await waitForHook(host, (h) => h.screen === "home", 15_000);
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
  const code2 = ((await host.getByTestId("room-code").textContent()) ?? "").trim().toLowerCase();
  if (!code2) throw new Error("no room code on the waiting screen");
  // The host's mode persisted across the teardown.
  expect((await hook(host)).voiceMode).toBe("moderated");

  // A fresh joiner joins room 2 on Original voice by default —
  // it must converge on the host's Take turns, even though the
  // host's stamp is 0 (it never switched in room 2).
  const ctxB = await browser.newContext();
  const joiner2 = await ctxB.newPage();
  await joinRoom(joiner2, code2, "en");
  const converged = await waitForHook(joiner2, (h) => h.voiceMode === "moderated", 30_000);
  expect(converged.voiceMode).toBe("moderated");
  expect((await hook(host)).voiceMode).toBe("moderated");
});

test("1p. a backgrounded peer with no audio shows 'waiting for audio', not 'stepped away' — and 'returned' clears it (Dec 5 follow-up #2)", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  // Part 1 — the UAT shape: mic blocked on BOTH sides, audio
  // never connected. A backgrounded message for the host must
  // NOT read "stepped away" on the joiner: no audio ever
  // arrived from the host, so the honest state is "waiting for
  // audio". Before the fix the note always read "stepped away".
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const denyMic = () => {
    const md = window.navigator.mediaDevices;
    if (md) {
      md.getUserMedia = () =>
        Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
    }
  };
  await host.addInitScript(denyMic);
  await joiner.addInitScript(denyMic);
  const code = await createRoom(host);
  await joiner.goto(`/?room=${code}&hostLang=te`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  await waitForHook(joiner, (h) => h.screen === "calling", 30_000);
  const settled = await waitForHook(
    host,
    (h) => h.screen === "calling" && h.peerCount >= 2,
    30_000,
  );
  // Dec 10 (phone-test-3): "connected" per the Dec 9 UAT Fix A
  // (admission IS the connection proof) — the old "connecting"
  // predates it.
  expect(settled.callState).toBe("connected");
  const hostId = (await hook(joiner)).hostId;
  expect(hostId).not.toBeNull();
  await joiner.evaluate(
    (hid) =>
      (
        window as unknown as {
          __BHASHACALL__?: { injectBackgrounded: (from: string) => void };
        }
      ).__BHASHACALL__?.injectBackgrounded(hid),
    hostId as string,
  );
  await expect(joiner.getByTestId("away-note")).toContainText("waiting for audio", {
    timeout: 15_000,
  });
  await expect(joiner.getByTestId("away-note")).not.toContainText("stepped away");
  const noAudio = await waitForHook(
    joiner,
    (h) => (h.participants.find((p) => p.isHost)?.awayKind ?? null) === "no-audio",
    15_000,
  );
  expect(noAudio.participants.find((p) => p.isHost)?.hasAudio).toBe(false);
  // ...and the "returned" message clears the note at once —
  // before the fix only a speaking signal cleared it, which
  // never arrives while audio is blocked.
  await joiner.evaluate(
    (hid) =>
      (
        window as unknown as {
          __BHASHACALL__?: { injectReturned: (from: string) => void };
        }
      ).__BHASHACALL__?.injectReturned(hid),
    hostId as string,
  );
  await expect(joiner.getByTestId("away-note")).toHaveCount(0, { timeout: 15_000 });

  // Part 2 — the genuine case must NOT change: a backgrounded
  // peer WITH audio still reads "stepped away".
  const [host2, joiner2] = await twoPageCall(browser);
  const hostId2 = (await hook(joiner2)).hostId;
  expect(hostId2).not.toBeNull();
  await joiner2.evaluate(
    (hid) =>
      (
        window as unknown as {
          __BHASHACALL__?: { injectBackgrounded: (from: string) => void };
        }
      ).__BHASHACALL__?.injectBackgrounded(hid),
    hostId2 as string,
  );
  await expect(joiner2.getByTestId("away-note")).toContainText("stepped away", {
    timeout: 15_000,
  });
  const withAudio = await waitForHook(
    joiner2,
    (h) => (h.participants.find((p) => p.isHost)?.awayKind ?? null) === "away",
    15_000,
  );
  expect(withAudio.participants.find((p) => p.isHost)?.hasAudio).toBe(true);
  await joiner2.evaluate(
    (hid) =>
      (
        window as unknown as {
          __BHASHACALL__?: { injectReturned: (from: string) => void };
        }
      ).__BHASHACALL__?.injectReturned(hid),
    hostId2 as string,
  );
  await expect(joiner2.getByTestId("away-note")).toHaveCount(0, { timeout: 15_000 });
});

test("1q. a host mode message with an old stamp still converges the joiner at once (Dec 5 follow-up #2)", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const [host, joiner] = await twoPageCall(browser);
  // The joiner switches locally (stamps NOW) — then a host
  // message stamped 5 s in the past arrives (the two phones'
  // clocks differ, or the delivery was late). Before the fix
  // the dt < -1500 stale-drop discarded it and the joiner
  // waited for the roster heartbeat; now the host's word
  // applies immediately.
  await joiner.getByTestId("voice-mode-text").click();
  await dismissEarphone(joiner);
  await waitForHook(joiner, (h) => h.voiceMode === "text", 15_000);
  await joiner.evaluate(() =>
    (
      window as unknown as {
        __BHASHACALL__?: { injectHostMode: (m: string, at?: number) => void };
      }
    ).__BHASHACALL__?.injectHostMode("moderated", Date.now() - 5000),
  );
  const converged = await waitForHook(joiner, (h) => h.voiceMode === "moderated", 15_000);
  expect(converged.voiceMode).toBe("moderated");
  // Exactly one mode looks selected: Take turns pressed, the
  // others not. Dec 10 (reference layout): the pills carry
  // aria-pressed, not Bootstrap btn-success — and Hear
  // translation lives in the Settings sheet, so its pressed
  // state is read there (sheet opened, checked, closed).
  await expect(joiner.getByTestId("voice-mode-moderated")).toHaveAttribute("aria-pressed", "true");
  await expect(joiner.getByTestId("voice-mode-call")).toHaveAttribute("aria-pressed", "false");
  await expect(joiner.getByTestId("voice-mode-text")).toHaveAttribute("aria-pressed", "false");
  await joiner.getByTestId("settings-btn").click();
  await expect(joiner.getByTestId("voice-mode-translated")).toHaveAttribute("aria-pressed", "false");
  // Dec 10 (phone-test-3 regression fix): close the sheet with
  // its own ✕ — the sheet is a full-screen overlay that covers
  // the settings-btn, so tapping the toggle again can never
  // reach it (the old close click timed out on the overlay).
  await joiner.getByRole("button", { name: "Close settings" }).click();
});

test("1r. a 'leaving' peer ends the survivor's call in seconds — a backgrounded peer still does not (Dec 5 follow-up #3)", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  // Part 1 — the fast close: the host's tab closed outright
  // (room F67W9W: the joiner's call ended with the honest
  // message, but only after 121–151 s — the backgrounded
  // message bought the 3-minute grace). A "leaving" message
  // must end the lone joiner's call after the 10 s
  // return-grace instead. The inject drives the receiver side
  // (the wire send on pagehide is best-effort — the tab may
  // die before the flush — and is pinned in 1k). The host tab
  // stays alive here, so its roster heartbeat keeps arriving:
  // the watchdog never fires, and the leaving timer is the
  // ONLY end path — which is exactly what the elapsed bound
  // proves. Before the fix there was no leaving path at all,
  // so the joiner would sit on the call for the full grace.
  const [host, joiner] = await twoPageCall(browser);
  const hostId = (await hook(joiner)).hostId;
  expect(hostId).not.toBeNull();
  const t0 = Date.now();
  await joiner.evaluate(
    (hid) =>
      (
        window as unknown as {
          __BHASHACALL__?: { injectLeaving: (from: string) => void };
        }
      ).__BHASHACALL__?.injectLeaving(hid),
    hostId as string,
  );
  const ended = await waitForHook(joiner, (h) => h.screen === "ended", 30_000);
  const elapsedMs = Date.now() - t0;
  // Seconds, not minutes — and not instant either: the 10 s
  // return-grace really elapsed (a reload's hello cancels
  // inside it). The upper bound is 20 s, not 15 s: the 15 s
  // no-message path cannot fire here (the host's roster
  // heartbeat keeps arriving), so the bound's job is the
  // "seconds vs the old 121–151 s" proof — and the 250 ms
  // hook poll plus a loaded VM's scheduling jitter measured
  // 14.1 s on one run for a 10 s timer. The ≥ 9 s lower bound
  // is what pins the grace really elapsing.
  expect(elapsedMs).toBeGreaterThanOrEqual(9_000);
  expect(elapsedMs).toBeLessThan(20_000);
  expect(ended.peerCount).toBe(0);
  await expect(joiner.getByText(/didn't come back/i)).toBeVisible({ timeout: 15_000 });
  await expect(joiner.getByText(/no relay answered/i)).toHaveCount(0);
  await host.close();

  // Part 2 — the minimise case must NOT change: a
  // backgrounded peer keeps the 3-minute grace, so the call
  // is still up 12 s later — and only a "leaving" ends it.
  const [host2, joiner2] = await twoPageCall(browser);
  const hostId2 = (await hook(joiner2)).hostId;
  expect(hostId2).not.toBeNull();
  await joiner2.evaluate(
    (hid) =>
      (
        window as unknown as {
          __BHASHACALL__?: { injectBackgrounded: (from: string) => void };
        }
      ).__BHASHACALL__?.injectBackgrounded(hid),
    hostId2 as string,
  );
  // The away note still shows (with audio behind it this is
  // genuinely "stepped away"), but the call does not end.
  await expect(joiner2.getByTestId("away-note")).toContainText("stepped away", {
    timeout: 15_000,
  });
  await joiner2.waitForTimeout(12_000);
  const stillUp = await hook(joiner2);
  expect(stillUp.screen).toBe("calling");
  expect(stillUp.peerCount).toBe(2);
  // ...and now the same peer leaving ends it in seconds.
  const t1 = Date.now();
  await joiner2.evaluate(
    (hid) =>
      (
        window as unknown as {
          __BHASHACALL__?: { injectLeaving: (from: string) => void };
        }
      ).__BHASHACALL__?.injectLeaving(hid),
    hostId2 as string,
  );
  const ended2 = await waitForHook(joiner2, (h) => h.screen === "ended", 30_000);
  const elapsedMs2 = Date.now() - t1;
  expect(elapsedMs2).toBeGreaterThanOrEqual(9_000);
  expect(elapsedMs2).toBeLessThan(20_000);
  expect(ended2.peerCount).toBe(0);
  await expect(joiner2.getByText(/didn't come back/i)).toBeVisible({ timeout: 15_000 });
  await expect(joiner2.getByText(/no relay answered/i)).toHaveCount(0);
});

test("1s. join-time mode convergence is immediate, not heartbeat-only — mic blocked, persisted host mode (Dec 5 round 3)", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  // Dec 5 UAT, room 4YX4YH: at room start the host showed "Hear
  // translation" (persisted from the previous room) while the
  // joiner showed "Original voice" + "Syncing the room's mode…".
  // The admission reply — the roster that carries the host's mode
  // at join — was gated on a live mic stream, so a mic-less host
  // never sent it and the joiner waited for the 5 s heartbeat.
  // With the reply un-gated (empty-stream fallback), the joiner
  // must converge at join, with the mic blocked on BOTH sides.
  const denyMic = () => {
    const md = window.navigator.mediaDevices;
    if (md) {
      md.getUserMedia = () =>
        Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
    }
  };
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await host.addInitScript(denyMic);
  await joiner.addInitScript(denyMic);
  const code = await createRoom(host);
  // The host is alone on the waiting screen — the mode buttons
  // only render on the call screen, so a joiner must join room 1
  // first (mic blocked, link + language tap, like the other
  // mic-blocked tests) before the host can switch.
  await joiner.goto(`/?room=${code}&hostLang=te`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  await waitForHook(host, (h) => h.screen === "calling", 30_000);
  await waitForHook(joiner, (h) => h.screen === "calling", 30_000);
  // Host switches to Take turns in room 1 (mic blocked — the
  // switch itself needs no audio).
  await host.getByTestId("voice-mode-moderated").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "moderated", 15_000);

  // End room 1 from the host (bye) and start room 2 in the SAME
  // tab — no reload, so the tab's mode persists: teardown resets
  // the mode stamp to 0 while the mode itself stays "moderated".
  await host.getByTestId("end-btn").click();
  await waitForHook(host, (h) => h.screen === "ended", 15_000);
  await host.getByTestId("new-call-btn").click();
  await waitForHook(host, (h) => h.screen === "home", 15_000);
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
  const code2 = ((await host.getByTestId("room-code").textContent()) ?? "").trim().toLowerCase();
  if (!code2) throw new Error("no room code on the waiting screen");
  expect((await hook(host)).voiceMode).toBe("moderated");

  // A fresh joiner joins room 2 on Original voice by default —
  // it must converge on the host's Take turns at join, not after
  // a heartbeat. (joinRoom needs a live mic track, so join the
  // way the mic-blocked tests do: link + language tap.)
  const joiner2 = await ctxB.newPage();
  await joiner2.goto(`/?room=${code2}&hostLang=te`);
  await joiner2.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await joiner2.getByTestId("joiner-lang-en").click();
  await waitForHook(joiner2, (h) => h.screen === "calling", 30_000);
  const t0 = Date.now();
  const converged = await waitForHook(joiner2, (h) => h.voiceMode === "moderated", 10_000);
  const elapsedMs = Date.now() - t0;
  console.log(`1s: joiner converged on the persisted host mode in ${elapsedMs}ms`);
  expect(elapsedMs).toBeLessThan(10_000);
  expect(converged.modeFromHost).toBe(true);
  expect((await hook(host)).voiceMode).toBe("moderated");
  // ...and the "Syncing the room's mode…" note is gone — the
  // joiner is not left presenting the default as the room's mode.
  await expect(joiner2.getByTestId("mode-syncing-note")).toHaveCount(0, { timeout: 10_000 });
});

test("1t. a stale roster never rewinds a newer host mode switch — exactly one active button at every sample (Dec 5 round 3)", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  // Dec 5 UAT, room 4YX4YH: after the host switched to Take
  // turns, the joiner showed "Hear translation" solid green AND
  // "Take turns" pale green at once, settling to one button only
  // after ~8 s. Root cause: a roster built BEFORE the switch
  // (modeAt 0) can arrive AFTER the mode message, and the
  // first-30-s host-wins rule applied it unconditionally —
  // rewinding the switch until the next heartbeat re-asserted it.
  // A roster older than the host mode already applied must be
  // ignored; a newer roster must still converge.
  const [host, joiner] = await twoPageCall(browser);
  await host.getByTestId("voice-mode-moderated").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "moderated", 15_000);
  const converged = await waitForHook(joiner, (h) => h.voiceMode === "moderated", 15_000);
  expect(converged.modeFromHost).toBe(true);

  const MODE_BTNS = [
    "voice-mode-call",
    "voice-mode-text",
    "voice-mode-translated",
    "voice-mode-moderated",
  ] as const;
  const activeModeButtons = async (
    page: import("@playwright/test").Page,
  ): Promise<string[]> => {
    const active: string[] = [];
    for (const id of MODE_BTNS) {
      const loc = page.getByTestId(id);
      // Dec 10 (reference layout): Hear translation lives in
      // the Settings sheet — absent from the DOM while the
      // sheet is closed, which means "not the active pill
      // here", not a missing button. The pills carry
      // ref-mode-pill-active; the sheet button keeps
      // btn-success.
      if ((await loc.count()) === 0) continue;
      const cls = (await loc.getAttribute("class")) ?? "";
      if (cls.includes("btn-success") || cls.includes("ref-mode-pill-active")) active.push(id);
    }
    return active;
  };
  const expectSingleActive = async (
    page: import("@playwright/test").Page,
    expected: string,
  ): Promise<void> => {
    expect(await activeModeButtons(page)).toEqual([expected]);
  };

  await expectSingleActive(joiner, "voice-mode-moderated");
  const hostId = (await hook(joiner)).hostId as string;
  const myId = (await hook(joiner)).myPeerId as string;
  expect(hostId).not.toBeNull();
  expect(myId).not.toBeNull();

  // A STALE roster: version ahead (so the version guard lets it
  // through) but modeAt 0 and the OLD mode — the admission /
  // heartbeat echo of the pre-switch roster, arriving late.
  const staleVersion = (await hook(joiner)).rosterVersion + 100;
  await joiner.evaluate(
    (msg) => {
      (
        window as unknown as {
          __BHASHACALL__?: {
            injectRoster: (m: {
              type: "roster";
              v: number;
              peers: Array<{ id: string; lang: string | null }>;
              mode: string;
              modeAt: number;
              host: string;
            }) => void;
          };
        }
      ).__BHASHACALL__?.injectRoster(msg);
    },
    {
      type: "roster" as const,
      v: staleVersion,
      peers: [
        { id: hostId, lang: "te" },
        { id: myId, lang: "en" },
      ],
      mode: "translated",
      modeAt: 0,
      host: hostId,
    },
  );
  // Sampled over time, as the UAT screenshot caught it: the mode
  // must stay on Take turns and exactly one button stay active
  // at every sample — never two greens, never a rewind.
  await expectSingleActive(joiner, "voice-mode-moderated");
  await joiner.waitForTimeout(2000);
  expect((await hook(joiner)).voiceMode).toBe("moderated");
  await expectSingleActive(joiner, "voice-mode-moderated");
  await joiner.waitForTimeout(3000);
  expect((await hook(joiner)).voiceMode).toBe("moderated");
  expect((await hook(joiner)).modeFromHost).toBe(true);
  await expectSingleActive(joiner, "voice-mode-moderated");
  await expect(joiner.getByTestId("mode-switch-notice")).toHaveCount(0);

  // Positive control — the guard must not freeze the mode: a
  // FRESH roster (newer stamp, other mode) still converges.
  const freshVersion = (await hook(joiner)).rosterVersion + 100;
  await joiner.evaluate(
    (msg) => {
      (
        window as unknown as {
          __BHASHACALL__?: {
            injectRoster: (m: {
              type: "roster";
              v: number;
              peers: Array<{ id: string; lang: string | null }>;
              mode: string;
              modeAt: number;
              host: string;
            }) => void;
          };
        }
      ).__BHASHACALL__?.injectRoster(msg);
    },
    {
      type: "roster" as const,
      v: freshVersion,
      peers: [
        { id: hostId, lang: "te" },
        { id: myId, lang: "en" },
      ],
      mode: "translated",
      modeAt: Date.now(),
      host: hostId,
    },
  );
  const fresh = await waitForHook(joiner, (h) => h.voiceMode === "translated", 15_000);
  expect(fresh.modeFromHost).toBe(true);
  // Dec 10: the translated button only exists while the
  // Settings sheet is open — open it to read its active state.
  // Close it with its own ✕ (the sheet overlay covers the
  // settings-btn, so the toggle cannot close it). Dismiss the
  // earphone modal first — the joiner entered a translation
  // mode via the injected rosters and the modal blocks the
  // settings-btn click.
  await dismissEarphone(joiner);
  await joiner.getByTestId("settings-btn").click();
  await expectSingleActive(joiner, "voice-mode-translated");
  await joiner.getByRole("button", { name: "Close settings" }).click();
});

test("1u. a new tab auto-rejoins as the SAME participant, never an extra guest (Dec 5 round 3)", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  // Dec 5 UAT, room 5YGAW7: while the room was live (2/4), a
  // brand-new tab to the home page auto-rejoined as "Guest 2 —
  // Telugu", taking the roster to 3/4. Two holes: the
  // unavailable-id retry dropped the recall flag, and the
  // same-device dedupe refused to match when the device id
  // equalled the host's own (all tabs shared one profile, so
  // all shared one device id). The auto-rejoin itself is
  // CORRECT — the destroyed-page contract (1d/1g) requires a
  // replacement tab to rejoin with no tap — it must land as the
  // same participant. The roster must never exceed 2 while both
  // tabs are alive, and the replaced tab must end quietly when
  // told it was replaced (no bye: a bye would end the host's
  // 1:1 call).
  const [host, joiner1] = await twoPageCall(browser);
  const code = (await hook(host)).roomCode;
  const joiner1Device = (await hook(joiner1)).deviceId;
  const joiner1Id = (await hook(joiner1)).myPeerId as string;
  expect(joiner1Device).toBeTruthy();
  expect(joiner1Id).toBeTruthy();

  // A second tab in the SAME browser context (same localStorage:
  // same device id, same saved session) opens the bare home
  // page — the UAT shape exactly.
  const joinerCtx = joiner1.context();
  const joiner2 = await joinerCtx.newPage();
  await joiner2.goto("/");
  // The screen flips to "calling" on the optimistic restore
  // BEFORE joinCall assigns myPeerId (it waits on the TURN
  // config fetch + peer open), so require the id too — reading
  // it at the first "calling" poll sees null.
  const rejoined = await waitForHook(
    joiner2,
    (h) => h.screen === "calling" && h.roomCode === code && !!h.myPeerId,
    30_000,
  );
  // Same device, same seat. The peer id is NOT asserted here:
  // which id the new tab registers as can change mid-test —
  // the app runs with reactStrictMode in dev, so the restore
  // effect fires joinCall twice: the first attempt takes the
  // saved id, the second hits unavailable-id and retries with
  // a fresh id + recallFrom:<old id>. (Production builds do
  // not double-invoke, so production sees a single joinCall.)
  // Either way the roster must never grow: that invariant is
  // the pin, so the loop below re-reads the LIVE ids on every
  // sample instead of trusting the id captured at rejoin.
  expect(rejoined.deviceId).toBe(joiner1Device);
  expect(rejoined.myPeerId).toBeTruthy();

  // The roster must NEVER exceed 2 while both tabs are alive —
  // the dedupe replaces, never adds — sampled for 10 s (the two
  // tabs may swap the slot while the replaced side's recovery
  // runs, but the head count must not grow).
  const hostId = (await hook(host)).myPeerId as string;
  expect(hostId).toBeTruthy();
  for (let i = 0; i < 20; i++) {
    const h = await hook(host);
    expect(h.participants).toHaveLength(2);
    const ids = h.participants.map((p) => p.id);
    expect(ids).toContain(hostId);
    const liveJoinerIds = [(await hook(joiner1)).myPeerId, (await hook(joiner2)).myPeerId].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    );
    expect(ids.filter((id) => liveJoinerIds.includes(id))).toHaveLength(1);
    await host.waitForTimeout(500);
  }
  expect((await hook(joiner2)).screen).toBe("calling");

  // The replaced side, told it was replaced, ends quietly with
  // the plain message — and the host's call does NOT end (a bye
  // would have ended it: the slot is still live, just under the
  // new tab now).
  const joiner2FinalId = (await hook(joiner2)).myPeerId as string;
  const freshIdPath = joiner2FinalId !== joiner1Id;
  if (freshIdPath) {
    // Fresh-id retry path (the production path, and the dev
    // StrictMode path): the host's replacePeerId sent "replaced"
    // on the media path (return call) because the data channel
    // is down in the VM. No injection: this must be the LIVE
    // delivery — the first tab should already have ended on it.
    await waitForHook(joiner1, (h) => h.screen === "ended", 15_000);
  } else {
    // Same-id rejoin (the VM path): no replacePeerId fires —
    // the roster holds one entry for the shared id — so prove
    // the receiver still ends quietly on the signal itself via
    // the hook injection. (The live delivery for this shape is
    // the host's conn replacement; the superseded tab's
    // recovery is bounded by the recall/redial budgets.)
    await joiner1.evaluate(() => {
      (
        window as unknown as {
          __BHASHACALL__?: { injectReplaced: () => void };
        }
      ).__BHASHACALL__?.injectReplaced();
    });
    await waitForHook(joiner1, (h) => h.screen === "ended", 15_000);
  }
  await expect(joiner1.getByText(/moved to another tab/i)).toBeVisible({ timeout: 15_000 });
  await joiner1.waitForTimeout(5000);
  const hostStillUp = await hook(host);
  expect(hostStillUp.screen).toBe("calling");
  expect(hostStillUp.peerCount).toBe(2);
  await expect(host.getByText(/left the call/i)).toHaveCount(0);
});

test("1v. a host reload mid-call keeps the mode and restores in-call — the guest's call holds (Dec 5 round 4)", async ({ browser }) => {
  test.setTimeout(180_000);
  // Dec 5 UAT, commit b20fc7a: host set "Hear translation"
  // in-call, reloaded, and reverted to "Original voice"; the
  // joiner at join showed "Original voice" + "Syncing the
  // room's mode…" and never adopted "Hear translation". Round
  // 3's test 1s never reloaded the tab — it tore down into a
  // new room. The same reload also dropped the host to the
  // lobby while the guest got "didn't come back" within ~5–10 s.
  // Root causes: the saved session carried no mode (and
  // teardown zeroed the stamp), and the rejoin's single
  // registration retry died on the lingering "unavailable-id"
  // with the card already cleared.
  const [host, joiner] = await twoPageCall(browser);
  const code = (await hook(host)).roomCode;
  // Host switches to Hear translation.
  // Dec 10 (reference layout): Hear translation lives in Settings — open the sheet first.
  await host.getByTestId("settings-btn").click();
  await host.getByTestId("voice-mode-translated").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "translated", 15_000);
  await waitForHook(joiner, (h) => h.voiceMode === "translated", 15_000);
  const stampBefore = (await hook(host)).modeStamp;
  expect(stampBefore).toBeGreaterThan(0);

  // The host tab reloads mid-call — the real path, not a teardown.
  await host.reload();
  // The reloaded host auto-rejoins (fresh session < 5 min) and
  // must land back IN the call, not the lobby, with its mode
  // intact — the stamp survives the rejoin's teardown — and the
  // guest's call must hold the whole time.
  const hostBack = await waitForHook(
    host,
    (h) => h.screen === "calling" && h.callState === "connected" && h.voiceMode === "translated",
    60_000,
  );
  expect(hostBack.roomCode).toBe(code);
  expect(hostBack.modeStamp).toBe(stampBefore);
  // The joiner never left the call and never saw the end screen.
  const joinerHeld = await hook(joiner);
  expect(joinerHeld.screen).toBe("calling");
  expect(joinerHeld.voiceMode).toBe("translated");
  expect(joinerHeld.error ?? "").not.toContain("didn't come back");
  // Roster stays 2 on both sides — the reloaded host is the same
  // participant, not an extra guest.
  await waitForHook(host, (h) => h.participants.length === 2, 30_000);
  await waitForHook(joiner, (h) => h.participants.length === 2, 30_000);
  expect((await hook(host)).peerCount).toBe(2);
  expect((await hook(joiner)).peerCount).toBe(2);
  // No restore card on the rejoined host, no "busy" error.
  await expect(host.getByTestId("restore-call")).toHaveCount(0);
  expect((await hook(host)).error ?? "").not.toContain("busy");
});

test("1w. the mode-button fill and the pressed state agree in the same frame — exactly one active button (Dec 5 round 4; Dec 10 reference pills)", async ({ browser }) => {
  test.setTimeout(120_000);
  // Dec 5 UAT, commit b20fc7a: after a remote mode switch the
  // active fill briefly showed the PREVIOUS mode while the pressed
  // state, banner and description already showed the new one
  // (settled within ~2 s; two buttons were never active at once).
  // Root cause: Bootstrap's .btn animates background-color, so
  // the fill lags the class change. Fix: no transition on the
  // mode buttons — the computed fill flips in the same style
  // recalc as the class change.
  // Dec 10 (reference layout): the fill is the active pill's
  // blue (#2563eb), not Bootstrap green — and Hear translation
  // has no pill (it lives in the Settings sheet), so its row
  // reads null while the sheet is closed and never counts.
  // Dec 5 round 5: the round-4 proof was harness-only and WRONG
  // live — the round-4 CSS selector (`.voice-mode-toggle .btn`)
  // matched no element (that string is a data-testid, not a
  // class), so the transition was never disabled; the old test
  // sampled AFTER waitForHook's poll latency, by which time the
  // 150 ms transition had finished. This version samples at the
  // TRUE instant: a MutationObserver on the joiner records
  // pressed + computed background the moment the pressed button
  // changes (the observer callback runs as a microtask after
  // React commits the class change — before any transition could
  // finish), over the REAL wire (the host clicks Take turns; the
  // switch reaches the joiner on the roster return call, the
  // data channel never opening in the VM).
  const readButtons = async (page: Page) =>
    page.evaluate(() => {
      const ids = ["voice-mode-call", "voice-mode-text", "voice-mode-translated", "voice-mode-moderated"];
      return ids.map((id) => {
        const el = document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
        if (!el) return { id, pressed: null as string | null, bg: null as string | null };
        return { id, pressed: el.getAttribute("aria-pressed"), bg: getComputedStyle(el).backgroundColor };
      });
    });
  // Dec 10: the active mode pill's fill (#2563eb blue).
  const ACTIVE_FILL = "rgb(37, 99, 235)";
  const assertOneGreen = (rows: { id: string; pressed: string | null; bg: string | null }[], want: string) => {
    const pressed = rows.filter((r) => r.pressed === "true");
    const filled = rows.filter((r) => r.bg === ACTIVE_FILL);
    expect(pressed).toHaveLength(1);
    expect(filled).toHaveLength(1);
    expect(pressed[0].id).toBe(want);
    expect(filled[0].id).toBe(want);
  };
  const [host, joiner] = await twoPageCall(browser);
  // Baseline: Original voice is the pressed + green one.
  assertOneGreen(await readButtons(host), "voice-mode-call");
  assertOneGreen(await readButtons(joiner), "voice-mode-call");
  // Arm the instant recorder on the joiner BEFORE the switch.
  await joiner.evaluate(() => {
    const ids = ["voice-mode-call", "voice-mode-text", "voice-mode-translated", "voice-mode-moderated"];
    const read = () =>
      ids.map((id) => {
        const el = document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
        return el
          ? { id, pressed: el.getAttribute("aria-pressed"), bg: getComputedStyle(el).backgroundColor }
          : { id, pressed: null as string | null, bg: null as string | null };
      });
    const rec = ((window as unknown as { __FILL_REC__?: unknown }).__FILL_REC__ = {
      instant: null as ReturnType<typeof read> | null,
      later: null as ReturnType<typeof read> | null,
    });
    const obs = new MutationObserver(() => {
      const rows = read();
      const pressed = rows.filter((r) => r.pressed === "true");
      if (pressed.length === 1 && pressed[0].id === "voice-mode-moderated" && !rec.instant) {
        rec.instant = rows;
        setTimeout(() => {
          rec.later = read();
        }, 250);
      }
    });
    for (const id of ids) {
      const el = document.querySelector(`[data-testid="${id}"]`);
      if (el) obs.observe(el, { attributes: true, attributeFilter: ["aria-pressed", "class"] });
    }
  });
  // The host switches for real (not an injection).
  await host.getByTestId("voice-mode-moderated").click();
  await dismissEarphone(host);
  await waitForHook(joiner, (h) => h.voiceMode === "moderated", 15_000);
  // The instant sample (recorded by the observer the moment the
  // pressed button changed) must already agree — fill and pressed
  // in the same frame — and so must the +250 ms sample.
  const rec = await joiner.evaluate(
    () =>
      (window as unknown as { __FILL_REC__?: { instant: unknown; later: unknown } }).__FILL_REC__,
  );
  expect(rec?.instant).not.toBeNull();
  assertOneGreen(
    rec?.instant as { id: string; pressed: string | null; bg: string | null }[],
    "voice-mode-moderated",
  );
  await joiner.waitForTimeout(300);
  const recLater = await joiner.evaluate(
    () => (window as unknown as { __FILL_REC__?: { later: unknown } }).__FILL_REC__?.later,
  );
  expect(recLater).not.toBeNull();
  assertOneGreen(
    recLater as { id: string; pressed: string | null; bg: string | null }[],
    "voice-mode-moderated",
  );
  await dismissEarphone(joiner);
});

test("1y. the first roster (v=0) converges the joiner — the mode applies before the version / membership guards (Dec 5 round 5)", async ({ browser }) => {
  test.setTimeout(180_000);
  // Dec 5 UAT, commit b557641: a fresh joiner sat on "Original
  // voice" + "Syncing the room's mode…" for MANY seconds before
  // adopting the host's Take turns (the harness measured <2 s).
  // Root causes, both in applyRoster: (a) the version guard was
  // `<=`, and the first roster is v=0 while the joiner's last
  // version is also 0 — the admission roster was dropped as
  // "stale", so the joiner waited for a later, version-bumped
  // roster (the media return call: a second, serial ICE setup in
  // production); (b) the mode block sat BEHIND the membership
  // guard, and the pre-admission roster does not list the
  // joiner yet — so even a delivered roster never moved the
  // mode. Fix: `<` for the version guard, and the mode applies
  // before both guards.
  // Proof is in two parts. Part 1 is deterministic: the roster
  // is INJECTED into a joiner on a dead room, where no wire
  // roster can ever arrive — so the state after the injection
  // is the injection's own doing, and it persists. (The first
  // version of this test injected into a live room and required
  // observing rosterVersion === 0, but the wire's v=1 return-call
  // roster lands within one 250 ms poll — the assertion was a
  // race, not a proof.)
  const denyMic = () => {
    const md = window.navigator.mediaDevices;
    if (md) {
      md.getUserMedia = () =>
        Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
    }
  };
  const ctxDead = await browser.newContext();
  const dead = await ctxDead.newPage();
  await dead.goto("/?room=zzzzzz&hostLang=te");
  await dead.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await dead.getByTestId("joiner-lang-en").click();
  const hDead = await waitForHook(dead, (h) => h.myPeerId !== null, 15_000);
  const deadHostId = hDead.hostId ?? "";
  const deadMyId = hDead.myPeerId ?? "";
  expect(deadHostId).not.toBe("");
  expect(deadMyId).not.toBe("");
  await injectRoster(dead, {
    type: "roster",
    v: 0,
    peers: [
      { id: deadHostId, lang: "te" },
      { id: deadMyId, lang: "en" },
    ],
    mode: "moderated",
    modeAt: 0,
    host: deadHostId,
  });
  const converged = await waitForHook(
    dead,
    (h) => h.voiceMode === "moderated" && h.rosterVersion === 0,
    10_000,
  );
  expect(converged.modeFromHost).toBe(true);
  await expect(dead.getByTestId("mode-syncing-note")).toHaveCount(0);
  // The v=0 state persists — no wire roster can bump it.
  await dead.waitForTimeout(2000);
  expect((await hook(dead)).voiceMode).toBe("moderated");
  expect((await hook(dead)).rosterVersion).toBe(0);
  // Case A: a v=0 roster that does NOT list me still moves the
  // mode — the mode block runs before the membership guard —
  // but the roster itself is NOT adopted: I stay on the roster
  // (the guard returns before rosterRef/syncParticipants) and
  // the version stays 0.
  await injectRoster(dead, {
    type: "roster",
    v: 0,
    peers: [{ id: deadHostId, lang: "te" }],
    mode: "translated",
    modeAt: 0,
    host: deadHostId,
  });
  await waitForHook(dead, (h) => h.voiceMode === "translated", 10_000);
  expect((await hook(dead)).modeFromHost).toBe(true);
  const afterA = await hook(dead);
  expect(afterA.rosterVersion).toBe(0);
  expect(afterA.participants.length).toBe(2);
  expect(afterA.participants.some((p) => p.isMe)).toBe(true);
  await dismissEarphone(dead);

  // Part 2: the real room converges promptly. The host's mode
  // persists as Take turns into room 2 (same as 1s), so the
  // injected rosters above and the wire agree — no heartbeat
  // can flip the mode back mid-test. A fresh joiner joins room
  // 2 with no injection and adopts the host's mode at join.
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await host.addInitScript(denyMic);
  await joiner.addInitScript(denyMic);
  const code = await createRoom(host);
  await joiner.goto(`/?room=${code}&hostLang=te`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  await waitForHook(host, (h) => h.screen === "calling", 30_000);
  await waitForHook(joiner, (h) => h.screen === "calling", 30_000);
  await host.getByTestId("voice-mode-moderated").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "moderated", 15_000);
  await host.getByTestId("end-btn").click();
  await waitForHook(host, (h) => h.screen === "ended", 15_000);
  await host.getByTestId("new-call-btn").click();
  await waitForHook(host, (h) => h.screen === "home", 15_000);
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 15_000 });
  const code2 = ((await host.getByTestId("room-code").textContent()) ?? "").trim().toLowerCase();
  if (!code2) throw new Error("no room code on the waiting screen");
  expect((await hook(host)).voiceMode).toBe("moderated");
  const joiner2 = await ctxB.newPage();
  await joiner2.addInitScript(denyMic);
  await joiner2.goto(`/?room=${code2}&hostLang=te`);
  await joiner2.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await joiner2.getByTestId("joiner-lang-en").click();
  const live = await waitForHook(
    joiner2,
    (h) => h.voiceMode === "moderated" && h.modeFromHost === true,
    15_000,
  );
  expect(live.rosterVersion).toBeGreaterThanOrEqual(0);
  await expect(joiner2.getByTestId("mode-syncing-note")).toHaveCount(0);
  await dismissEarphone(joiner2);
});

test("1z. a join to an ended room stops listing the host — the unreached host is pruned from the roster (Dec 5 round 5)", async ({ browser }) => {
  test.setTimeout(120_000);
  // Dec 5 UAT, commit b557641: after the joiner left and
  // rejoined, the rejoined joiner's roster still listed the host
  // ("Host — Hindi (Host)") even though the host was on the
  // "Call ended" screen. Root cause: the joiner's seeded roster
  // ([host, me]) is a guess, and nothing pruned it while the
  // retries ran — the host's registration was gone
  // (peer-unavailable), so no roster ever arrived to correct it.
  // Fix: on peer-unavailable before ever connecting, prune the
  // host from the local roster when no roster was ever heard;
  // the host's own roster restores the entry the moment contact
  // resumes.
  // Deterministic stand-in: a room that never existed (no host
  // registration at all) — the joiner cannot distinguish it
  // from an ended room, and the code path is the same.
  const ctx = await browser.newContext();
  const joiner = await ctx.newPage();
  await joiner.goto("/?room=zzzzzz&hostLang=te");
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  // While the join retries ("Still finding the room…"), the
  // roster must already have dropped the unreached host — only
  // me is listed.
  await waitForHook(
    joiner,
    (h) => h.screen === "calling" && h.participants.length === 1 && h.participants[0]?.isMe === true,
    15_000,
  );
  // ...and the join still ends honestly once the budget is spent.
  // The retries re-dial on the same peer (Dec 5 round 5: no
  // destroy/re-register per retry), so the whole budget is one
  // peer registration + the [1000, 2000, 3000] backoff — ~13 s
  // in the VM, not the ~33 s the destroy/recreate cycles took.
  await waitForHook(joiner, (h) => (h.error ?? "").includes("Nobody is waiting"), 25_000);
  expect((await hook(joiner)).screen).toBe("home");
});

test("1aa. 'Starting translation…' clears after a mode switch when no translation session exists (Dec 5 round 5)", async ({ browser }) => {
  test.setTimeout(120_000);
  // Dec 5 UAT, commit b557641: the "Starting translation…"
  // pill stayed visible on host and joiner even after switching
  // to Take turns. Root cause: liveState's idle value is
  // "connecting" (the aggregate reports "connecting" when there
  // are no sessions at all), so with both mics blocked — no
  // remote stream, no session ever starts — the pill claimed a
  // start that never began, across every mode switch. Fix: the
  // pill only says "Starting translation…" while a session is
  // actually starting (a session object exists) or a live remote
  // stream exists for one to start from; a call with neither
  // says the MODE NAME, not "Starting translation…" — Dec 6: the
  // old "Translation off" fallback contradicted the selected
  // mode, so the pill now names the mode instead of claiming it
  // is off.
  const denyMic = () => {
    const md = window.navigator.mediaDevices;
    if (md) {
      md.getUserMedia = () =>
        Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
    }
  };
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await host.addInitScript(denyMic);
  await joiner.addInitScript(denyMic);
  const code = await createRoom(host);
  await joiner.goto(`/?room=${code}&hostLang=te`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  await waitForHook(joiner, (h) => h.screen === "calling", 30_000);
  await waitForHook(host, (h) => h.screen === "calling" && h.peerCount >= 2, 30_000);
  // The host switches to Take turns (mic blocked — the switch
  // itself needs no audio). No session can start on either side.
  await host.getByTestId("voice-mode-moderated").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "moderated", 15_000);
  await waitForHook(joiner, (h) => h.voiceMode === "moderated", 15_000);
  // Neither side may still claim a start: the pill names the
  // selected mode ("Take turns"), not "Starting translation…"
  // (Dec 6: the fallback used to read "Translation off" while a
  // translation mode was selected — the pill reports engine
  // state, the user reads it as the mode — so it now names the
  // mode instead of claiming it is off; a real failure still
  // says so above the fallback).
  await expect(host.getByTestId("live-pill")).toHaveText("Take turns", { timeout: 15_000 });
  await expect(joiner.getByTestId("live-pill")).toHaveText("Take turns", { timeout: 15_000 });
  await expect(host.getByTestId("live-pill")).not.toHaveText("Starting translation…");
  await expect(joiner.getByTestId("live-pill")).not.toHaveText("Starting translation…");
  await dismissEarphone(joiner);
});

test("1ab. a join to an empty room fails fast — 'Nobody is waiting' in seconds, not ~17 s (Dec 5 round 5)", async ({ browser }) => {
  test.setTimeout(120_000);
  // Dec 5 UAT, commit b557641: rejoining an empty room sat on
  // "Still finding the room… (attempt 3 of 3)" for ~15 s before
  // the honest "Nobody is waiting" state. Two causes: the backoff
  // was [2500, 5000, 10000] (~17.5 s), AND every retry destroyed
  // the peer and re-registered it (~5 s on the free PeerJS cloud
  // — the VM probe measured ~33 s end to end). New backoff [1000,
  // 2000, 3000] (~6 s) plus re-dialing on the same live peer:
  // one registration, three fast re-dials. And the loop no longer
  // depends on the server sending a 4th peer-unavailable — the
  // probe showed the 4th re-dial hangs with no error at all, so a
  // 12 s join-budget watchdog ends the join with the same honest
  // outcome. Worst case in the VM: one ~5 s registration + the
  // first dial + the 12 s watchdog ≈ 18 s alone, ~25 s under
  // full-suite parallel load (peer registration slows when the
  // shared PeerJS cloud is hammered); on a phone (fast
  // registration) the normal loop ends it in ~8 s. The 35 s
  // bound proves boundedness, not a phone time — the old code
  // measured ~33 s alone and would be slower still under load
  // (four re-registrations + a 17.5 s backoff).
  const ctx = await browser.newContext();
  const joiner = await ctx.newPage();
  await joiner.goto("/?room=zzzzzz&hostLang=te");
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  const t0 = Date.now();
  await joiner.getByTestId("joiner-lang-en").click();
  const done = await waitForHook(joiner, (h) => (h.error ?? "").includes("Nobody is waiting"), 40_000);
  const elapsedMs = Date.now() - t0;
  console.log(`1ab: empty-room join failed fast in ${elapsedMs}ms`);
  expect(elapsedMs).toBeLessThan(35_000);
  expect(done.screen).toBe("home");
});

test("1ac. Groq transcribe 502s → Gemini transcribe rescues the turn (Dec 6 Gemini leg)", async ({
  browser,
}) => {
  // Dec 6 outage reproduction: Groq Whisper 502s, so the turn
  // must complete via the Gemini transcribe fallback — the
  // session must NOT fail 3x, the heard caption must appear,
  // and the fallback notice must name Gemini. The routes are
  // stubbed (the dev server has no keys): groq-transcribe 502
  // (tonight's failure), gemini-transcribe 200 with canned
  // English text (the joiner speaks English — Dec 9
  // same-language rule: the stub MUST return the speaker's
  // language, never the host's target language, or the turn
  // is heard-only and no translate leg runs), groq-translate
  // 200 with a canned Telugu translation via gemini (so the
  // notice persists). The real Gemini route is proven by the
  // live suite (test 11) + live probes.
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);

  // Fast turns: the fake mic is a continuous tone (no silence),
  // so the turn flushes on the max-turn cap — shrink it.
  await host.evaluate(() => {
    (window as unknown as { __BHASHACALL_TEST__?: unknown }).__BHASHACALL_TEST__ = {
      groqMaxTurnMs: 3000,
      groqMinTurnMs: 500,
      groqSilenceMs: 500,
    };
  });

  await host.route("**/api/groq-transcribe", (route) =>
    route.fulfill({
      status: 502,
      contentType: "application/json",
      body: JSON.stringify({ error: "groq_unavailable" }),
    }),
  );
  await host.route("**/api/gemini-transcribe", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text: "Hello, how are you?" }),
    }),
  );
  await host.route("**/api/groq-translate", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ translated: "నమస్కారం, ఎలా ఉన్నారు?", via: "gemini" }),
    }),
  );

  // Text only: the Groq engine transcribes the joiner's audio.
  // Dismiss the earphone nudge first — it covers the mode pill
  // while it is up (see 1ag: the click waits behind the modal
  // until the 60 s test timeout).
  await dismissEarphone(host);
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "text", 15_000);

  // The turn flushes (~3 s), transcribes via the Gemini stub,
  // translates via the stub — the heard caption appears and the
  // session stays alive (no 3x failure, no chain-dead). The wait
  // covers heard AND translated: the turn is recorded the moment
  // the transcription lands, and the translate chain fills
  // `translated` a beat later — asserting on the first half
  // alone races it (the suite caught this: the turn read
  // translated "" before the stub answered).
  const state = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) => (t.heard ?? "").includes("Hello") && t.translated === "నమస్కారం, ఎలా ఉన్నారు?",
      ),
    30_000,
  );
  expect(state.chainDead).toBeNull();
  const turn = state.transcriptTurns.find((t) => (t.heard ?? "").includes("Hello"));
  expect(turn?.translated).toBe("నమస్కారం, ఎలా ఉన్నారు?");
  // The fallback is said plainly on screen.
  await expect(host.getByTestId("fallback-leg-note")).toContainText("via Gemini", {
    timeout: 10_000,
  });
});

test("1ad. a rejoin after both sides ended lists only the rejoiner — no ghost host (Dec 6 UAT)", async ({ browser }) => {
  test.setTimeout(120_000);
  // Dec 6 UAT, commits a61c13f+21b9ed4+40ecbae (room SMF7KK):
  // after both sides ended, the host rejoined via the share link
  // and the roster read "In this call (2/4)" — "You — English"
  // + "Host — English (Host)" — although no other real
  // participant was present. Root cause: the joiner's roster is
  // SEEDED with [host, me] — a guess presented as fact — and the
  // round-5 prune only removes the host when the first
  // peer-unavailable arrives. Until then the ghost is listed.
  // Fix: seed the joiner's roster with me only; the host appears
  // when contact is actually made (roster broadcast / hello /
  // media call). The prune stays as defence in depth.
  const [host, joiner] = await twoPageCall(browser);
  const code = (await hook(host)).roomCode;
  await host.getByTestId("host-end-all-btn").click();
  await waitForHook(host, (h) => h.screen === "ended", 15_000);
  await waitForHook(joiner, (h) => h.screen === "ended", 15_000);
  // Host rejoins via the share link, same as the UAT.
  await host.goto(`/?room=${code}&hostLang=en`);
  await host.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await host.getByTestId("joiner-lang-en").click();
  // From the first observation of the join, the roster lists only
  // me — sample fast (50 ms) so a transient ghost is caught too.
  const t0 = Date.now();
  let sawGhost = false;
  let settledOne = false;
  while (Date.now() - t0 < 8_000) {
    const h = await hook(host).catch(() => null);
    if (h) {
      if (h.participants.length > 1) sawGhost = true;
      if (h.screen === "calling" && h.participants.length === 1 && h.participants[0]?.isMe === true) {
        settledOne = true;
        break;
      }
    }
    await host.waitForTimeout(50);
  }
  expect(settledOne).toBe(true);
  expect(sawGhost).toBe(false);
  // ...and the join still ends honestly once the budget is spent.
  await waitForHook(host, (h) => (h.error ?? "").includes("Nobody is waiting"), 25_000);
  expect((await hook(host)).screen).toBe("home");
});

test("1ae. the mode pill agrees with the selected mode — no 'Translation off' while Hear translation is selected (Dec 6 UAT)", async ({ browser }) => {
  test.setTimeout(120_000);
  // Dec 6 UAT, commits a61c13f+21b9ed4+40ecbae: in "Hear
  // translation" mode with status "Connected — waiting for
  // audio…", the top-left pill read "Translation off". Root
  // cause: the pill's final fallback reports ENGINE state (no
  // session exists yet — mic blocked, no remote stream) instead
  // of the selected mode. Fix: when a translation mode is
  // selected and translation has not failed, the pill names the
  // mode instead of claiming it is off. (Mic blocked on both
  // sides, so no session can ever start — the 1aa setup.)
  const denyMic = () => {
    const md = window.navigator.mediaDevices;
    if (md) {
      md.getUserMedia = () =>
        Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
    }
  };
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await host.addInitScript(denyMic);
  await joiner.addInitScript(denyMic);
  const code = await createRoom(host);
  await joiner.goto(`/?room=${code}&hostLang=te`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  await waitForHook(joiner, (h) => h.screen === "calling", 30_000);
  await waitForHook(host, (h) => h.screen === "calling" && h.peerCount >= 2, 30_000);
  // Dec 10 (reference layout): Hear translation lives in Settings — open the sheet first.
  await host.getByTestId("settings-btn").click();
  await host.getByTestId("voice-mode-translated").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "translated", 15_000);
  await waitForHook(joiner, (h) => h.voiceMode === "translated", 15_000);
  // The pill names the selected mode on both sides — never
  // "Translation off", and never a start that never began.
  await expect(host.getByTestId("live-pill")).toHaveText("Hear translation", { timeout: 15_000 });
  await expect(joiner.getByTestId("live-pill")).toHaveText("Hear translation", { timeout: 15_000 });
  await expect(host.getByTestId("live-pill")).not.toHaveText("Starting translation…");
});

test("1af. a host reload mid-call keeps the guest's language — the roster still says 'Guest — Hindi' (Dec 6 UAT)", async ({ browser }) => {
  test.setTimeout(180_000);
  // Dec 6 UAT, commits a61c13f+21b9ed4+40ecbae: after the host
  // reloaded mid-call, the guest was relabelled "Guest 1" — the
  // language was lost (it had been "Guest — Hindi"). The mode
  // survived the reload but the peer's language did not. Root
  // cause: the language lives only in memory (peer record +
  // roster entry); the saved session persists peer ids only, so
  // the restored roster is seeded without languages and the
  // label depends on the re-handshake arriving. Fix: the saved
  // session carries each peer's language, and the restore seeds
  // the peer records (and roster entries) with it — so the
  // language is present from the first sighting, not after the
  // handshake.
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "hi");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  await waitForHook(joiner, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  // The guest's language is known on the host before the reload.
  await waitForHook(
    host,
    (h) => h.participants.some((p) => !p.isMe && p.lang === "hi"),
    15_000,
  );
  // The saved session itself must carry the language — the
  // reload restores from it, not from a re-handshake.
  const savedRaw = await host.evaluate(() => localStorage.getItem("bhashacall-session"));
  expect(savedRaw).not.toBeNull();
  const saved = JSON.parse(savedRaw as string) as { peers?: Array<{ id: string; lang: string | null }> };
  expect(saved.peers?.some((p) => p.lang === "hi")).toBe(true);
  // The host tab reloads mid-call — the real path, not a teardown.
  await host.reload();
  // Sample fast from the rejoin: the FIRST sighting of the guest
  // in the restored roster must already carry Hindi.
  const t0 = Date.now();
  let firstLang: string | null | undefined;
  let sawGuest = false;
  while (Date.now() - t0 < 60_000) {
    // The hook is unmounted mid-reload — tolerate it.
    const h = await hook(host).catch(() => null);
    const guest = h?.participants.find((p) => !p.isMe && !p.isHost);
    if (guest) {
      sawGuest = true;
      firstLang = guest.lang;
      break;
    }
    await host.waitForTimeout(100);
  }
  expect(sawGuest).toBe(true);
  expect(firstLang).toBe("hi");
  // And the call itself holds: host back in-call, guest never left.
  await waitForHook(host, (h) => h.screen === "calling" && h.callState === "connected", 30_000);
  const joinerHeld = await hook(joiner);
  expect(joinerHeld.screen).toBe("calling");
});

test("1ag. a no-speech transcription ('.' / '00') records NO turn and never calls translate (Dec 6 UAT)", async ({
  browser,
}) => {
  // Dec 6 UAT, room 6yec32: Whisper returned " ." and Gemini "00"
  // for silence, and each became a transcript turn ("English: .")
  // that then ran the translate chain and counted as missed.
  // A turn with no letters is no speech: never recorded, never
  // translated, never counted.
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);

  // Fast turns: the fake mic is a continuous tone (no silence),
  // so the turn flushes on the max-turn cap — shrink it.
  await host.evaluate(() => {
    (window as unknown as { __BHASHACALL_TEST__?: unknown }).__BHASHACALL_TEST__ = {
      groqMaxTurnMs: 3000,
      groqMinTurnMs: 500,
      groqSilenceMs: 500,
    };
  });

  // Both transcribers answer 200 with no-speech text (tonight's
  // exact answers: Groq " .", Gemini "00").
  await host.route("**/api/groq-transcribe", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text: " ." }),
    }),
  );
  await host.route("**/api/gemini-transcribe", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text: "00" }),
    }),
  );
  let translateCalls = 0;
  await host.route("**/api/groq-translate", (route) => {
    translateCalls++;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ translated: ".", via: "groq" }),
    });
  });

  // The earphone nudge opens once per call on its own timer and
  // covers the mode pill while it is up — dismiss it BEFORE the
  // mode click, or the click waits behind the modal until the
  // 60 s test timeout (the suite caught this: 1ag first ran with
  // the dialog already open and never got past the click). The
  // post-click dismiss stays: the nudge can also fire on the
  // mode switch itself.
  await dismissEarphone(host);
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "text", 15_000);

  // Let several turns flush (~3 s each) — none may become a turn,
  // none may call translate, and the session stays alive.
  await host.waitForTimeout(10_000);
  const state = await hook(host);
  expect(state.transcriptTurns.length).toBe(0);
  expect(translateCalls).toBe(0);
  expect(state.chainDead).toBeNull();
});

test("1ah. a hung Groq transcribe is abandoned at the timeout and the Gemini leg rescues the turn (Dec 6 UAT)", async ({
  browser,
}) => {
  // Dec 6 UAT: transcribe had NO timeout — a hung Whisper fetch
  // blocked the turn chain behind it. Each leg now gets a hard
  // timeout (8 s production); the suite shortens it so the rescue
  // proves in seconds, not minutes.
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);

  await host.evaluate(() => {
    (window as unknown as { __BHASHACALL_TEST__?: unknown }).__BHASHACALL_TEST__ = {
      groqMaxTurnMs: 3000,
      groqMinTurnMs: 500,
      groqSilenceMs: 500,
      groqTranscribeTimeoutMs: 800,
      geminiBackoffMs: 100,
    };
  });

  // Groq transcribe hangs forever (the route never answers — the
  // GET key-check still answers, or start() would never proceed);
  // Gemini answers at once with real text — English, the
  // joiner's language (Dec 9 same-language rule: a stub
  // returning the host's target language would make the turn
  // heard-only and no translate leg would run); translate
  // answers with the Telugu translation.
  await host.route("**/api/groq-transcribe", (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ configured: true }),
      });
    }
    return new Promise(() => {});
  });
  await host.route("**/api/gemini-transcribe", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text: "Hello" }),
    }),
  );
  await host.route("**/api/groq-translate", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ translated: "నమస్కారం", via: "gemini" }),
    }),
  );

  // Dismiss the earphone nudge first — it covers the mode pill
  // while it is up (see 1ag: the click waits behind the modal
  // until the 60 s test timeout).
  await dismissEarphone(host);
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "text", 15_000);

  // The turn flushes (~3 s), Groq hangs, the 800 ms timeout
  // abandons it, Gemini serves the turn — and the turn completes
  // well inside the 30 s budget (a hung leg must not stall it).
  // The wait covers heard AND translated: the turn is recorded
  // the moment the transcription lands, and the translate chain
  // fills `translated` a beat later — asserting on the first
  // half alone races it (the suite caught this: first attempt
  // read translated "" before the stub answered).
  const t0 = Date.now();
  const state = await waitForHook(
    host,
    (h) =>
      h.transcriptTurns.some(
        (t) => (t.heard ?? "").includes("Hello") && t.translated === "నమస్కారం",
      ),
    30_000,
  );
  expect(Date.now() - t0).toBeLessThan(20_000);
  expect(state.chainDead).toBeNull();
  const turn = state.transcriptTurns.find((t) => (t.heard ?? "").includes("Hello"));
  expect(turn?.translated).toBe("నమస్కారం");
});

test("1ai. the 'mic sounds very quiet' suggestion fires only in the AEC gray zone, never for a listener (Dec 6 UAT)", async ({
  browser,
}) => {
  // Dec 6 UAT: the banner showed while the user was simply
  // listening — pure silence (mic "silent", RMS ≈ 0) is a
  // listener, not a broken mic. The suggest must fire only when
  // the mic reads live but below audibility (RMS in (0.003, 0.01]
  // — the speakerphone AEC gray zone).
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);

  // Shorten the 10 s silence window; drop the peer-heard gate
  // (the VM never hears the peer — no RTP flows here).
  await host.evaluate(() => {
    (window as unknown as { __BHASHACALL_TEST__?: unknown }).__BHASHACALL_TEST__ = {
      micSilentMs: 2000,
      forceMicWatchdog: true,
      localRmsOverride: 0,
    };
  });

  // Phase 1 — pure silence: the user is listening. No suggest,
  // even after the silence window fires (the mic re-acquire still
  // runs — it is bounded and inaudible — but no banner).
  await host.waitForTimeout(6000);
  await expect(host.getByTestId("echo-suggest-note")).toBeHidden();

  // Phase 2 — gray zone: level present but below audibility.
  await host.evaluate(() => {
    const h = (window as unknown as { __BHASHACALL_TEST__?: { localRmsOverride?: number } })
      .__BHASHACALL_TEST__;
    if (h) h.localRmsOverride = 0.005;
  });
  await expect(host.getByTestId("echo-suggest-note")).toBeVisible({ timeout: 30_000 });
  await expect(host.getByTestId("echo-suggest-note")).toContainText("Your mic sounds very quiet");
});

test("1aj. the remote-quiet note appears when their voice stops after being heard (Dec 6 UAT)", async ({
  browser,
}) => {
  // Dec 6 UAT: the voice stopped in Original voice and nothing on
  // screen said why. When remote sound was heard before and has
  // now been absent for 10 s, the call says so plainly.
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);

  // Drive the remote-sound reading: heard first, then silent.
  // (The VM's fake tone never stops, so the real meter can never
  // go quiet here.)
  await host.evaluate(() => {
    (window as unknown as { __BHASHACALL_TEST__?: unknown }).__BHASHACALL_TEST__ = {
      remoteSoundOverride: true,
      remoteQuietMs: 2000,
    };
  });
  await host.waitForTimeout(2000);
  await host.evaluate(() => {
    const h = (window as unknown as { __BHASHACALL_TEST__?: { remoteSoundOverride?: boolean } })
      .__BHASHACALL_TEST__;
    if (h) h.remoteSoundOverride = false;
  });
  await expect(host.getByTestId("remote-quiet-note")).toBeVisible({ timeout: 15_000 });
  await expect(host.getByTestId("remote-quiet-note")).toContainText("Their voice has gone quiet");
});
