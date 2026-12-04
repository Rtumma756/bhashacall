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
