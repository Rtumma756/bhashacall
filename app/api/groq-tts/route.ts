import { NextResponse } from "next/server";
import {
  GROQ_BASE_URL,
  GROQ_TTS_MODEL,
  GROQ_TTS_VOICE,
  groqApiKey,
  groqNotConfigured,
  groqUnreachable,
  groqUpstreamError,
} from "@/lib/groq-server";

/**
 * POST /api/groq-tts — Groq fallback voice-over (Dec 3, 2026).
 * Orpheus TTS (Canopy Labs) for ENGLISH targets only.
 *
 * Body (JSON): { text, lang } — lang must be "en". Returns the
 * spoken audio as audio/wav bytes.
 *
 * Orpheus on Groq has NO Telugu/Hindi/Gujarati voices (English
 * and Arabic only), so non-English targets never reach this
 * route: the client voices those with the phone's own
 * speechSynthesis instead. Input is capped at 200 characters
 * by Groq — the client chunks to <=180; the route enforces the
 * cap too (400 over it).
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
  const lang =
    body && typeof body === "object" && "lang" in body
      ? (body as { lang?: unknown }).lang
      : undefined;
  if (typeof text !== "string" || !text.trim() || text.length > 200) {
    return NextResponse.json({ error: "bad_request", reason: "text_required" }, { status: 400 });
  }
  if (lang !== "en") {
    return NextResponse.json(
      { error: "unsupported_language", reason: "orpheus_english_only" },
      { status: 400 },
    );
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${GROQ_BASE_URL}/audio/speech`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: GROQ_TTS_MODEL,
        input: text,
        voice: GROQ_TTS_VOICE,
        response_format: "wav",
      }),
    });
  } catch {
    return groqUnreachable();
  }
  if (!upstream.ok) {
    // Log the upstream body server-side (never to the client):
    // a bare 502 hid a 400 for an invalid voice for a full round
    // because nothing recorded WHY Groq refused it.
    try {
      const detail = (await upstream.text()).slice(0, 200);
      console.error(`[groq-tts] upstream ${upstream.status}: ${detail}`);
    } catch {
      console.error(`[groq-tts] upstream ${upstream.status}: (unreadable body)`);
    }
    return groqUpstreamError(upstream.status);
  }
  const wav = await upstream.arrayBuffer();
  return new NextResponse(wav, {
    status: 200,
    headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store" },
  });
}
