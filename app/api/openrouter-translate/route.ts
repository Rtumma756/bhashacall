import { NextResponse } from "next/server";
import {
  LANGS,
  LANG_NAME,
  openRouterNotConfigured,
  openRouterUnreachable,
  openRouterUpstreamError,
} from "@/lib/langs";
import { translateWithFallback } from "@/lib/translate-chain";

/**
 * POST /api/openrouter-translate — V3 (Dec 6, 2026). JusTalk
 * text translation, single leg: OpenRouter
 * google/gemini-3.5-flash-lite (cheapest Gemini on OpenRouter,
 * ~$0.30/M prompt tokens, on the user's paid credit). One
 * fallback here covers both callers, the OpenRouter session
 * AND the lag rescue, since both hit this route. No Groq, no
 * ERNIE, no direct-Gemini REST, no Web Speech leg — when the
 * leg fails, the route answers 429/502 and the page names the
 * failed step.
 *
 * Body (JSON): { text, from, to, context? } — from/to are one of
 * hi/te/gu/en, or from is "auto" (detect the spoken language —
 * the peer may speak a different language than declared, and may
 * mix languages mid-sentence). context is an optional array of
 * recent turn summaries ("heard => translated") so a fragment
 * translates with the sentence and conversation behind it, not in
 * isolation. Returns { translated, via } — via is "openrouter".
 *
 * The prompt is meaning-first (the same bar as the Live
 * instruction): preserve the meaning and essence, not
 * word-for-word; keep the speaker's tone and intent; output
 * ONLY the translation. A fragment is translated as a fragment
 * unless the context resolves it; non-speech input returns an
 * empty string.
 *
 * No key -> 503 { error: "not_configured" }. Rate-limited ->
 * 429 { error: "rate_limited" }. Any other upstream failure
 * -> 502.
 */
export const dynamic = "force-dynamic";

/** After OpenRouter answers 429, the leg is skipped for this
 * long — a throttled leg re-429s on every turn and burns paid
 * credit for nothing. Best-effort per-instance guard (module
 * state survives across requests on one warm serverless
 * instance); the leg rejoins when the window ends. */
const OPENROUTER_COOLDOWN_MS = 60_000;
let openRouterCoolUntilMs = 0;

export async function POST(req: Request): Promise<NextResponse> {
  const openRouterKey =
    Date.now() < openRouterCoolUntilMs ? null : (process.env.OPENROUTER_API_KEY ?? null);
  // No key at all — nothing can serve the turn.
  if (!openRouterKey) return openRouterNotConfigured();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "json_required" }, { status: 400 });
  }
  const text =
    body && typeof body === "object" && "text" in body
      ? (body as { text?: unknown }).text
      : undefined;
  const from =
    body && typeof body === "object" && "from" in body
      ? (body as { from?: unknown }).from
      : undefined;
  const to =
    body && typeof body === "object" && "to" in body ? (body as { to?: unknown }).to : undefined;
  if (typeof text !== "string" || !text.trim() || text.length > 2000) {
    return NextResponse.json({ error: "bad_request", reason: "text_required" }, { status: 400 });
  }
  if (
    typeof from !== "string" ||
    (from !== "auto" && !LANGS.has(from)) ||
    typeof to !== "string" ||
    !LANGS.has(to)
  ) {
    return NextResponse.json({ error: "bad_request", reason: "lang_required" }, { status: 400 });
  }
  // Optional conversation context: recent turns ("heard =>
  // translated") so a fragment translates with the sentence and
  // conversation behind it. Bounded — a caller sending the whole
  // call history would blow the token budget.
  const context =
    body && typeof body === "object" && "context" in body
      ? (body as { context?: unknown }).context
      : undefined;
  const contextLines = Array.isArray(context)
    ? context
        .filter((c): c is string => typeof c === "string" && !!c.trim())
        .slice(-4)
        .map((c) => c.trim().slice(0, 200))
    : [];
  const contextBlock =
    contextLines.length > 0
      ? `\nConversation so far (for context only — translate ONLY the new input below, never repeat these lines):\n${contextLines.join("\n")}`
      : "";
  // Same-language echo: no engine runs, so no `via` — the
  // caller gets its own text back, exactly as before.
  if (from === to) return NextResponse.json({ translated: text });

  const fromName = from === "auto" ? "whatever language was spoken (it may mix languages)" : LANG_NAME[from];
  const toName = LANG_NAME[to];
  const systemPrompt = `You translate spoken ${fromName} into ${toName} for a live phone call. Preserve the meaning and essence of what the speaker is saying — not word-for-word. Keep the speaker's tone and intent. Translate the whole sentence with its meaning — if the input is a fragment, use the conversation context to resolve what it refers to instead of guessing from the fragment alone. Output ONLY the translation: no explanation, no quotes, no preamble. If the input is not speech (noise, a filler sound), output an empty string.${contextBlock}`;

  let result;
  try {
    result = await translateWithFallback({
      systemPrompt,
      userText: text,
      openRouterKey,
      fetchFn: fetch,
    });
  } catch {
    return openRouterUnreachable();
  }
  if (!result.ok) {
    if (result.error === "rate_limited") {
      openRouterCoolUntilMs = Date.now() + OPENROUTER_COOLDOWN_MS;
      return openRouterUpstreamError(429);
    }
    return openRouterUpstreamError(502);
  }
  return NextResponse.json({ translated: result.translated, via: result.via });
}
