import { NextResponse } from "next/server";
import { LANG_NAME } from "@/lib/peer";
import { translateViaGemini } from "@/lib/translate-chain";

/**
 * POST /api/gemini-translate — JusTalk text translation, V1
 * Gemini-only (Dec 6, 2026). Replaces /api/groq-translate.
 *
 * ONE leg: Gemini 3.5 Flash-Lite (lib/translate-chain.ts) on
 * the Live session's GEMINI_API_KEY (the same key the
 * /api/live-token route already reads — no new key). NO Groq
 * gpt-oss-120b, NO OpenRouter ERNIE, NO Web Speech after it.
 * If Gemini fails, the caller sees it plainly: rate-limited
 * (any 429) -> 429 { error: "rate_limited" }; any other
 * upstream failure -> 502. The turn is never silently served
 * by another engine.
 *
 * Body (JSON): { text, from, to, context? } — from/to are one of
 * hi/te/gu/en, or from is "auto" (detect the spoken language —
 * the peer may speak a different language than declared, and may
 * mix languages mid-sentence). context is an optional array of
 * recent turn summaries ("heard => translated") so a fragment
 * translates with the sentence and conversation behind it, not in
 * isolation. Returns { translated, via } — via is always
 * "gemini", so the caller (and the live suite) can see which
 * engine served the turn.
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
 * -> 502. Free tier is thin (reported ~5 RPM / ~20 RPD), so
 * after Gemini answers 429 its leg is skipped for 60 s — a
 * throttled leg re-429s on every turn and burns the quota for
 * nothing. Best-effort per-instance guard (module state
 * survives across requests on one warm serverless instance).
 */
export const dynamic = "force-dynamic";

const GEMINI_COOLDOWN_MS = 60_000;
let geminiCoolUntilMs = 0;

export async function POST(req: Request): Promise<NextResponse> {
  const geminiKey =
    Date.now() < geminiCoolUntilMs ? null : (process.env.GEMINI_API_KEY ?? null);
  if (!geminiKey) {
    return NextResponse.json(
      { error: "not_configured", reason: "gemini_key_missing" },
      { status: 503 },
    );
  }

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
    (from !== "auto" && !(from in LANG_NAME)) ||
    typeof to !== "string" ||
    !(to in LANG_NAME)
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

  const fromName = from === "auto" ? "whatever language was spoken (it may mix languages)" : LANG_NAME[from as keyof typeof LANG_NAME];
  const toName = LANG_NAME[to as keyof typeof LANG_NAME];
  const systemPrompt = `You translate spoken ${fromName} into ${toName} for a live phone call. Preserve the meaning and essence of what the speaker is saying — not word-for-word. Keep the speaker's tone and intent. Translate the whole sentence with its meaning — if the input is a fragment, use the conversation context to resolve what it refers to instead of guessing from the fragment alone. Output ONLY the translation: no explanation, no quotes, no preamble. If the input is not speech (noise, a filler sound), output an empty string.${contextBlock}`;

  let result;
  try {
    result = await translateViaGemini({
      systemPrompt,
      userText: text,
      geminiKey,
      fetchFn: fetch,
    });
  } catch {
    return NextResponse.json(
      { error: "gemini_unavailable", reason: "upstream_unreachable" },
      { status: 502 },
    );
  }
  if (!result.ok) {
    if (result.error === "rate_limited") {
      geminiCoolUntilMs = Date.now() + GEMINI_COOLDOWN_MS;
      return NextResponse.json(
        { error: "rate_limited", reason: "gemini_free_tier_unavailable" },
        { status: 429 },
      );
    }
    return NextResponse.json(
      { error: "gemini_unavailable", reason: "upstream_error" },
      { status: 502 },
    );
  }
  return NextResponse.json({ translated: result.translated, via: result.via });
}
