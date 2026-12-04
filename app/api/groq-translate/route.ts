import { NextResponse } from "next/server";
import {
  GROQ_BASE_URL,
  GROQ_LANGS,
  GROQ_LANG_NAME,
  GROQ_TRANSLATE_MODEL,
  groqApiKey,
  groqNotConfigured,
  groqUnreachable,
  groqUpstreamError,
} from "@/lib/groq-server";

/**
 * POST /api/groq-translate — Groq fallback translation (Dec 3, 2026).
 * gpt-oss-120b over the Whisper transcript.
 *
 * Body (JSON): { text, from, to, context? } — from/to are one of
 * hi/te/gu/en, or from is "auto" (detect the spoken language —
 * the peer may speak a different language than declared, and may
 * mix languages mid-sentence). context is an optional array of
 * recent turn summaries ("heard => translated") so a fragment
 * translates with the sentence and conversation behind it, not in
 * isolation. Returns { translated }.
 *
 * The prompt is meaning-first (the same bar as the Live
 * instruction): preserve the meaning and essence, not
 * word-for-word; keep the speaker's tone and intent; output
 * ONLY the translation. A fragment is translated as a fragment
 * unless the context resolves it; non-speech input returns an
 * empty string.
 *
 * No key -> 503 { error: "not_configured" }. Groq 429 -> 429
 * { error: "rate_limited" }. Any other upstream failure -> 502.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<NextResponse> {
  const apiKey = groqApiKey();
  if (!apiKey) return groqNotConfigured();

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
    (from !== "auto" && !GROQ_LANGS.has(from)) ||
    typeof to !== "string" ||
    !GROQ_LANGS.has(to)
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
  if (from === to) return NextResponse.json({ translated: text });

  const fromName = from === "auto" ? "whatever language was spoken (it may mix languages)" : GROQ_LANG_NAME[from];
  const toName = GROQ_LANG_NAME[to];
  let upstream: Response;
  try {
    upstream = await fetch(`${GROQ_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: GROQ_TRANSLATE_MODEL,
        temperature: 0.2,
        max_completion_tokens: 512,
        messages: [
          {
            role: "system",
            content: `You translate spoken ${fromName} into ${toName} for a live phone call. Preserve the meaning and essence of what the speaker is saying — not word-for-word. Keep the speaker's tone and intent. Translate the whole sentence with its meaning — if the input is a fragment, use the conversation context to resolve what it refers to instead of guessing from the fragment alone. Output ONLY the translation: no explanation, no quotes, no preamble. If the input is not speech (noise, a filler sound), output an empty string.${contextBlock}`,
          },
          { role: "user", content: text },
        ],
      }),
    });
  } catch {
    return groqUnreachable();
  }
  if (!upstream.ok) return groqUpstreamError(upstream.status);
  let data: unknown;
  try {
    data = await upstream.json();
  } catch {
    return NextResponse.json(
      { error: "groq_unavailable", reason: "bad_upstream_response" },
      { status: 502 },
    );
  }
  const content =
    data && typeof data === "object" && "choices" in data
      ? (data as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message
          ?.content
      : undefined;
  return NextResponse.json({ translated: typeof content === "string" ? content.trim() : "" });
}
