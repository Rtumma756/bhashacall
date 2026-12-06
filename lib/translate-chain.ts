/**
 * translate-chain.ts — V3 (Dec 6, 2026): SINGLE leg, OpenRouter
 * google/gemini-3.5-flash-lite. No Groq, no ERNIE, no direct-
 * Gemini REST, no Web Speech leg — when this leg fails, the
 * turn fails (the route reports rate_limited / unavailable and
 * the client names the failed step; there is no silent second
 * engine inside the chain).
 *
 * Pure: no Next.js, no env reads, no DOM — the route passes
 * the key + a fetch, so this is unit-testable with stubbed
 * fetch (tests/unit/translate-chain.test.mjs).
 *
 * Per-leg timeout (kept from Dec 6): the leg gets LEG_TIMEOUT_MS
 * (4 s) — a leg that hasn't answered is abandoned instead of
 * stalling the turn (the 6 s in-call lag watchdog fires the
 * rescue, which calls the same route — without a timeout the
 * rescue stalls on the same slow leg).
 *
 * Rate-limit rule (kept): a 429 is reported rate_limited so
 * the client advances instead of spinning on a throttled
 * model, and the route cools the leg down for 60 s.
 */

import { openRouterTranslateText, OPENROUTER_CHAT_URL, OPENROUTER_MODEL } from "./openrouter-client";

export { OPENROUTER_CHAT_URL, OPENROUTER_MODEL };
/** A leg that hasn't answered in this long is abandoned and
 * the chain reports unavailable (see header). */
export const LEG_TIMEOUT_MS = 4000;

/**
 * Run one leg with the hard timeout: the fetch is aborted at
 * the deadline AND the race resolves even when the fetch
 * ignores the signal (a stubbed fetch in tests never
 * settles) — so a leg can never stall the turn past the
 * timeout. Returns null on timeout.
 */
async function runWithTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

export type TranslateVia = "openrouter";

export type TranslateResult =
  | { ok: true; translated: string; via: TranslateVia }
  | {
      ok: false;
      error: "rate_limited" | "unavailable";
      status: number;
    };

export interface TranslateChainOpts {
  /** The meaning-first, output-only system prompt (built by the route). */
  systemPrompt: string;
  userText: string;
  openRouterKey: string | null;
  /** Tests only — per-leg timeout override (default LEG_TIMEOUT_MS). */
  legTimeoutMs?: number;
  /** Tests only — defaults to the global fetch. */
  fetchFn?: typeof fetch;
}

/**
 * translateWithFallback — V3: one leg, OpenRouter. The name
 * is kept so the route + tests keep their shape; there is no
 * second leg to fall back to (a null key means the chain is
 * unconfigured and the route 503s before calling here).
 */
export async function translateWithFallback(opts: TranslateChainOpts): Promise<TranslateResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.legTimeoutMs ?? LEG_TIMEOUT_MS;
  if (!opts.openRouterKey) {
    return { ok: false, error: "unavailable", status: 502 };
  }
  const r = await runWithTimeout(
    (signal) =>
      openRouterTranslateText({
        apiKey: opts.openRouterKey as string,
        systemPrompt: opts.systemPrompt,
        userText: opts.userText,
        fetchFn,
        signal,
      }),
    timeoutMs,
  );
  if (r === null) return { ok: false, error: "unavailable", status: 502 };
  if (!r.ok) {
    return {
      ok: false,
      error: r.rateLimited ? "rate_limited" : "unavailable",
      status: r.rateLimited ? 429 : 502,
    };
  }
  // An empty answer on real input is a failure (reasoning
  // starved) — never a silent empty turn: non-speech is
  // answered empty by the transcribe step and never reaches
  // translate.
  if (!r.text.trim()) return { ok: false, error: "unavailable", status: 502 };
  return { ok: true, translated: r.text, via: "openrouter" };
}
