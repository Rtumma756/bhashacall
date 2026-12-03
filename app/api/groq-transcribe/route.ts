import { NextResponse } from "next/server";
import {
  GROQ_BASE_URL,
  GROQ_LANGS,
  GROQ_WHISPER_MODEL,
  groqApiKey,
  groqNotConfigured,
  groqUnreachable,
  groqUpstreamError,
} from "@/lib/groq-server";

/**
 * POST /api/groq-transcribe — Groq fallback STT (Dec 3, 2026).
 * Whisper-large-v3-turbo over the remote peer's recorded audio.
 *
 * Body (multipart/form-data): file (audio blob: webm/opus from
 * Chrome, mp4 from iOS Safari — Whisper accepts both), language
 * (one of hi/te/gu/en — the peer's language, a hint, not a lock).
 * Returns { text } — "" when the turn held no speech.
 *
 * No key -> 503 { error: "not_configured" } (the client chain
 * advances to the Web Speech fallback). Groq 429 -> 429
 * { error: "rate_limited" }. Any other upstream failure -> 502.
 * No key material, ever.
 *
 * GET /api/groq-transcribe — lightweight configured check, no
 * upstream call: { configured: boolean }. The engine calls this
 * at start so a missing key fails fast instead of after the
 * first turn's silence.
 */
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<NextResponse> {
  const apiKey = groqApiKey();
  if (!apiKey) return groqNotConfigured();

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
  if (typeof language !== "string" || !GROQ_LANGS.has(language)) {
    return NextResponse.json({ error: "bad_request", reason: "language_required" }, { status: 400 });
  }

  const upstreamForm = new FormData();
  upstreamForm.append("file", file, "turn.webm");
  upstreamForm.append("model", GROQ_WHISPER_MODEL);
  upstreamForm.append("language", language);
  upstreamForm.append("response_format", "json");
  upstreamForm.append("temperature", "0");

  let upstream: Response;
  try {
    upstream = await fetch(`${GROQ_BASE_URL}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: upstreamForm,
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
  const text =
    data && typeof data === "object" && "text" in data
      ? (data as { text?: unknown }).text
      : undefined;
  return NextResponse.json({ text: typeof text === "string" ? text : "" });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ configured: Boolean(groqApiKey()) });
}
