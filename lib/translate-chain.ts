/**
 * translate-chain.ts — Groq -> OpenRouter ERNIE text-translation
 * fallback (Dec 5, 2026). Pure: no Next.js, no env reads, no DOM —
 * the route passes keys + a fetch, so this is unit-testable with
 * stubbed fetch (tests/unit/translate-chain.test.mjs).
 *
 * Chain (JusTalk text translation — the same route serves the
 * Groq-session translate path AND the lag-rescue path, so one
 * fallback here covers both):
 *   1. Groq gpt-oss-120b (the proven path; ~0.5-1 s/turn).
 *   2. OpenRouter ERNIE 5.5 Flash (free, 1,000/day) — the phase-2
 *      verified base: 6/6 clean meaning-based Telugu/Hindi turns
 *      live at max_tokens 1000, 1.2-3.3 s/turn.
 *   3. (Client) Web Speech — the route reports rate_limited /
 *      unavailable and the page advances the chain.
 *
 * ERNIE is a reasoning model: it needs max_tokens 1000 and the
 * same strict output-only prompt, or the reasoning budget eats the
 * answer (at 300 tokens it returned empty on 2 of 6 turns).
 * An empty ERNIE answer counts as a failure — reasoning starved —
 * never as a translation: ERNIE only runs when Groq already
 * failed, so an empty answer on a real sentence is far more
 * likely starvation than non-speech (non-speech is answered
 * empty by Groq at layer 1 and never reaches ERNIE).
 *
 * Rate-limit rule: if EITHER layer was rate-limited, the result
 * is rate_limited — the client advances to Web Speech instead of
 * spinning on a throttled chain. A throttled model is reported
 * inconclusive by the live suite, never red.
 */

export const GROQ_TRANSLATE_URL = "https://api.groq.com/openai/v1/chat/completions";
export const GROQ_TRANSLATE_MODEL = "openai/gpt-oss-120b";
export const OPENROUTER_TRANSLATE_URL = "https://openrouter.ai/api/v1/chat/completions";
export const OPENROUTER_ERNIE_MODEL = "baidu/ernie-5.5-flash-preview:free";
/** ERNIE's total token budget (reasoning + answer share it). */
export const OPENROUTER_ERNIE_MAX_TOKENS = 1000;

export type TranslateVia = "groq" | "ernie";

export type TranslateResult =
  | { ok: true; translated: string; via: TranslateVia }
  | { ok: false; error: "rate_limited" | "unavailable"; status: number };

export interface TranslateChainOpts {
  /** The meaning-first, output-only system prompt (built by the route). */
  systemPrompt: string;
  userText: string;
  groqKey: string | null;
  openRouterKey: string | null;
  /** Tests only — defaults to the global fetch. */
  fetchFn?: typeof fetch;
}

type LayerOutcome =
  | { ok: true; translated: string }
  | { ok: false; rateLimited: boolean };

function parseContent(data: unknown): string | null {
  const content =
    data && typeof data === "object" && "choices" in data
      ? (data as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message
          ?.content
      : undefined;
  return typeof content === "string" ? content.trim() : null;
}

async function callChatCompletions(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  fetchFn: typeof fetch,
): Promise<{ status: number; data: unknown } | { thrown: true }> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch {
    return { thrown: true };
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* a non-JSON upstream body is a failure, not a translation */
  }
  return { status: res.status, data };
}

async function tryGroq(
  systemPrompt: string,
  userText: string,
  groqKey: string,
  fetchFn: typeof fetch,
): Promise<LayerOutcome> {
  const r = await callChatCompletions(
    GROQ_TRANSLATE_URL,
    groqKey,
    {
      model: GROQ_TRANSLATE_MODEL,
      temperature: 0.2,
      max_completion_tokens: 512,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userText },
      ],
    },
    fetchFn,
  );
  if ("thrown" in r) return { ok: false, rateLimited: false };
  if (r.status !== 200) return { ok: false, rateLimited: r.status === 429 };
  // A 200 with empty content is the route's existing contract
  // (non-speech input answers empty) — returned as-is, no ERNIE
  // attempt: the caller drops the turn, the session stays alive.
  const translated = parseContent(r.data);
  return { ok: true, translated: translated ?? "" };
}

async function tryErnie(
  systemPrompt: string,
  userText: string,
  openRouterKey: string,
  fetchFn: typeof fetch,
): Promise<LayerOutcome> {
  const r = await callChatCompletions(
    OPENROUTER_TRANSLATE_URL,
    openRouterKey,
    {
      model: OPENROUTER_ERNIE_MODEL,
      temperature: 0.2,
      max_tokens: OPENROUTER_ERNIE_MAX_TOKENS,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userText },
      ],
    },
    fetchFn,
  );
  if ("thrown" in r) return { ok: false, rateLimited: false };
  if (r.status !== 200) return { ok: false, rateLimited: r.status === 429 };
  const translated = parseContent(r.data);
  // Empty answer from ERNIE on a real sentence is reasoning
  // starved (phase-2 signature: reasoning tokens consumed the
  // whole budget, nothing left to answer with) — a failure,
  // never a silent empty turn.
  if (!translated) return { ok: false, rateLimited: false };
  return { ok: true, translated };
}

/**
 * translateWithFallback — Groq first, ERNIE second. The Groq key
 * is required (the route 503s without it before calling here);
 * the OpenRouter key is optional — without it the Groq failure
 * passes straight through, exactly as before this change.
 */
export async function translateWithFallback(opts: TranslateChainOpts): Promise<TranslateResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const groq = await tryGroq(opts.systemPrompt, opts.userText, opts.groqKey ?? "", fetchFn);
  if (groq.ok) return { ok: true, translated: groq.translated, via: "groq" };
  let sawRateLimit = groq.rateLimited;
  if (opts.openRouterKey) {
    const ernie = await tryErnie(opts.systemPrompt, opts.userText, opts.openRouterKey, fetchFn);
    if (ernie.ok) return { ok: true, translated: ernie.translated, via: "ernie" };
    sawRateLimit = sawRateLimit || ernie.rateLimited;
  }
  return {
    ok: false,
    error: sawRateLimit ? "rate_limited" : "unavailable",
    status: sawRateLimit ? 429 : 502,
  };
}
