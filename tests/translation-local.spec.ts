import { test, expect } from "@playwright/test";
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

test("1b. Text only starts Groq first; the spoken modes start Live first", async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);

  // Call only: no engine starts.
  expect((await hook(host)).engineAttempts).toHaveLength(0);

  // Switch to Text only — the FIRST attempt must be Groq, not
  // Live (Live-as-text was the Dec 3 lag: p50 13 s per turn).
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.engineAttempts.length >= 1, 15_000);
  expect((await hook(host)).engineAttempts[0]).toBe("groq");
  expect((await hook(host)).voiceMode).toBe("text");

  // Switch to Translated only — a Live attempt must start (the
  // voice-over IS the product in the spoken modes).
  const before = (await hook(host)).engineAttempts.length;
  await host.getByTestId("voice-mode-translated").click();
  await dismissEarphone(host);
  const after = await waitForHook(
    host,
    (h) => h.engineAttempts.length > before && h.engineAttempts.slice(before).includes("live"),
    15_000,
  );
  expect(after.engineAttempts.slice(before)).toContain("live");
  expect(after.voiceMode).toBe("translated");

  // Switch back to Text only — a Groq attempt must start again
  // (the mode-switch restart loop must not skip a Groq-primary
  // peer — the Dec 3 guard only restarted Live peers).
  const before2 = (await hook(host)).engineAttempts.length;
  await host.getByTestId("voice-mode-text").click();
  await dismissEarphone(host);
  const after2 = await waitForHook(
    host,
    (h) => h.engineAttempts.length > before2 && h.engineAttempts.slice(before2).includes("groq"),
    15_000,
  );
  expect(after2.engineAttempts.slice(before2)).toContain("groq");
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
  // context, and the instruction says to use the context to
  // resolve fragments instead of guessing from the fragment.
  const translate = await readRepoFile("app/api/groq-translate/route.ts");
  expect(translate).toContain('"auto"');
  expect(translate).toContain("context");
  expect(translate).toContain("use the conversation context to resolve what it refers to");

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

  // The engine dispatch exists: Text only starts Groq, the
  // spoken modes start Live.
  expect(page).toContain("if (voiceModeRef.current === \"text\")");
  expect(page).toContain("startGroqFor(peerId);");
  expect(page).toContain("startLiveFor(peerId);");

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
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  await waitForHook(host, (h) => h.peerCount >= 2, 30_000);
  const pid = (await hook(host)).peers[0].id;
  expect(pid).toBeTruthy();

  // Translated only: the spoken mode where the Dec 4 call lost
  // turns and repeated translations.
  await host.getByTestId("voice-mode-translated").click();
  await dismissEarphone(host);
  await waitForHook(host, (h) => h.voiceMode === "translated", 15_000);

  // Two heard-final turns, no translations yet: the pill must
  // tell the speaker to WAIT for the in-flight translation
  // instead of inviting the next sentence.
  await injectTurn(host, pid, { heard: "Sentence one in Telugu", heardFinal: true });
  await injectTurn(host, pid, { heard: "Sentence two in Telugu", heardFinal: true });
  await host.getByTestId("live-pill").waitFor({ timeout: 15_000 });
  await expect(host.getByTestId("live-pill")).toHaveText("Translating — please wait…", {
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
  await expect(host.getByTestId("live-pill")).toHaveText("Translating — please wait…");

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
  await expect(host.getByTestId("live-pill")).not.toHaveText("Translating — please wait…");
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

  // The Groq route has no key in dev — intercept it with a canned
  // translation so the rescue path itself is what is proven.
  let translateCalls = 0;
  const lastBodyHolder: { body: { from?: string; to?: string; context?: string[] } | null } = {
    body: null,
  };
  await host.route("**/api/groq-translate", async (route) => {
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

test("1f. Dec 4 mechanisms are wired in source (lag watchdog, voice-over cap, mic mute)", async () => {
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

  // Mic mute during voice-over: Live speaking, Groq TTS and the
  // speechSynthesis voice-overs all feed one source set, and the
  // mic gate holds the track while any source plays.
  expect(page).toContain('setVoiceOverSource("live", liveState === "speaking")');
  expect(page).toContain('onVoiceOverPlaying: (playing) => setVoiceOverSource("groq", playing)');
  expect(page).toContain("voiceOverSourcesRef.current.size > 0");
  const groq = await readRepoFile("lib/call-groq.ts");
  expect(groq).toContain("onVoiceOverPlaying");

  // No repeats: the turn store drops a late duplicate final
  // (same translation, different heard text).
  const turns = await readRepoFile("lib/transcript-turns.ts");
  expect(turns).toContain("dropped: true");
  expect(turns).toContain("DELIVERED_FINAL_TTL_MS");

  // Wait pill: the speaker is told to wait while a translation
  // is in flight.
  expect(page).toContain("Translating — please wait…");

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

  // The Groq route has no key in dev — intercept it with a canned
  // translation so the rescue path itself is what is proven.
  let translateCalls = 0;
  await host.route("**/api/groq-translate", async (route) => {
    translateCalls += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ translated: "Light", via: "groq" }),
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
  // "unsupported" — the card's no-recognition wording.)
  const card = host.getByTestId("chain-dead-note");
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText("Translation stopped");
  await expect(card).toContainText("no speech recognition");
  const dead = await waitForHook(host, (h) => h.chainDead !== null, 30_000);
  expect(dead.chainDead).toBe("unsupported");
  await expect(host.getByTestId("live-pill")).toHaveText("Translation off — tap Retry", {
    timeout: 15_000,
  });

  // Retry clears the dead state (the chain restarts from a clean
  // slate — it will fail again against the stubbed 502s, but the
  // Retry button itself must not be a no-op).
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
  expect(page).toContain('conn.send({ type: "hello", lang: myLangRef.current, deviceId: deviceIdRef.current })');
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
  expect(page).toContain("Translation off — tap Retry");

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
  expect(textInputs).toBe(1);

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
  expect(page).toContain("Listening via ${activeEngine}");
  expect(page).toContain("Translation live via ${activeEngine}");
  expect(page).toContain("some((r) => r.live)");
  expect(page).toContain("some((r) => r.groq)");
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
  expect(page).toContain("updateWebSpeechSession, broadcastRoster],");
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
  // Honest state: no stream anywhere, so the call is
  // "connecting" (not fake-connected) and the mic banner shows.
  expect(settled.callState).toBe("connecting");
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
  // lone-host watchdog is armed.
  const settled = await waitForHook(
    host,
    (h) => h.screen === "calling" && h.peerCount >= 2,
    30_000,
  );
  expect(settled.callState).toBe("connecting");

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
  expect(settled.callState).toBe("connecting");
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
  // Exactly one mode looks selected: Take turns green, the
  // others outline — no window with two greens.
  await expect(joiner.getByTestId("voice-mode-moderated")).toHaveClass(/btn-success/);
  await expect(joiner.getByTestId("voice-mode-call")).toHaveClass(/btn-outline-secondary/);
  await expect(joiner.getByTestId("voice-mode-text")).toHaveClass(/btn-outline-secondary/);
  await expect(joiner.getByTestId("voice-mode-translated")).toHaveClass(
    /btn-outline-secondary/,
  );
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
