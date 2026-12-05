import { test, expect } from "@playwright/test";
import { createRoom, dismissEarphone, hook, joinRoom, readRepoFile, waitForHook } from "./helpers";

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
