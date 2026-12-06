import { NextResponse } from "next/server";
import { openRouterTranscribeAudio } from "@/lib/openrouter-client";
import {
  LANGS,
  openRouterNotConfigured,
  openRouterUnreachable,
  openRouterUpstreamError,
} from "@/lib/langs";

/**
 * POST /api/openrouter-transcribe — V3 (Dec 6, 2026). The ONLY
 * transcriber: OpenRouter google/gemini-3.5-flash via chat
 * completions `input_audio` (audio input is a listed input
 * modality for this model; the dedicated /audio/transcriptions
 * endpoint only works on OpenAI-compatible providers, so it is
 * not used for Gemini). Paid — ~$1.50/M audio tokens on the
 * user's OpenRouter credit.
 *
 * Body (multipart/form-data): file (audio blob: webm/opus from
 * Chrome, mp4 from iOS Safari — declared to OpenRouter as webm
 * / m4a from the blob's MIME), language (one of hi/te/gu/en, or
 * "auto"), context (optional JSON array of recent turn
 * summaries, "heard => translated", for disambiguation only).
 * Returns { text } — "" when the turn held no speech.
 * Same contract as the old /api/groq-transcribe, so the client
 * swaps URLs.
 *
 * "auto" (Dec 3, kept): the language is NOT pinned — the peer
 * may speak a different language than declared. The model
 * detects the spoken language itself.
 *
 * No key -> 503 { error: "not_configured" } (the client chain
 * counts the turn failed and advances). OpenRouter 429 -> 429
 * { error: "rate_limited" }. Any other upstream failure -> 502.
 * No key material, ever.
 *
 * GET /api/openrouter-transcribe — lightweight configured check,
 * no upstream call: { configured: boolean }.
 */
export const dynamic = "force-dynamic";

function openRouterApiKey(): string | null {
  return process.env.OPENROUTER_API_KEY ?? null;
}

export async function POST(req: Request): Promise<NextResponse> {
  const apiKey = openRouterApiKey();
  if (!apiKey) return openRouterNotConfigured();

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "multipart_required" }, { status: 400 });
  }
  const file = form.get("file");
  const language = form.get("language");
  if (!(file instanceof Blob) || file.size === 0) {
    return NextResponse.json({ error: "bad_request", reason: "file_required" }, { status: 400 });
  }
  if (typeof language !== "string" || (language !== "auto" && !LANGS.has(language))) {
    return NextResponse.json({ error: "bad_request", reason: "language_required" }, { status: 400 });
  }
  // Dec 6 fix 4: conversation context for the transcribe prompt
  // — validated, never trusted blindly: a JSON array of strings,
  // capped at 2 entries, each truncated to ~150 chars. Invalid
  // context is ignored (the turn still transcribes), never a
  // 400 — a bad context field must not kill a turn.
  let context: string[] | undefined;
  const rawContext = form.get("context");
  if (typeof rawContext === "string" && rawContext.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawContext);
      if (Array.isArray(parsed)) {
        const cleaned = parsed
          .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
          .slice(0, 2)
          .map((c) => c.slice(0, 150));
        if (cleaned.length > 0) context = cleaned;
      }
    } catch {
      /* invalid context — transcribe without it */
    }
  }

  let audioBase64: string;
  try {
    audioBase64 = Buffer.from(await file.arrayBuffer()).toString("base64");
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "file_unreadable" }, { status: 400 });
  }
  // The language pin is informational (the model detects the
  // spoken language itself); "auto" is the normal path.
  let result;
  try {
    result = await openRouterTranscribeAudio({
      apiKey,
      audioBase64,
      mimeType: file.type || "audio/webm",
      context,
    });
  } catch {
    return openRouterUnreachable();
  }
  if (!result.ok) {
    if (result.rateLimited) return openRouterUpstreamError(429);
    return NextResponse.json(
      { error: "openrouter_unavailable", reason: "upstream_error" },
      { status: 502 },
    );
  }
  return NextResponse.json({ text: result.text });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ configured: Boolean(openRouterApiKey()) });
}
