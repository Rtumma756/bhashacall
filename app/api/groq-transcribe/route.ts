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
 * (one of hi/te/gu/en — the peer's declared language — or "auto").
 * Returns { text, detectedLanguage? } — "" when the turn held no
 * speech.
 *
 * "auto" (Dec 3 translation fix): the language is NOT pinned.
 * The old client pinned the peer's DECLARED language, so when the
 * peer spoke a different language than declared — the user's
 * exact test ("if I speak Hindi, will it translate?") — Whisper
 * transcribed it in the wrong language and the turn came back
 * empty or garbage. With "auto" the `language` field is omitted
 * and Whisper detects the spoken language itself (verbose_json,
 * which also reports it back as detectedLanguage). A pinned
 * language is still accepted for callers that know it.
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
  if (typeof language !== "string" || (language !== "auto" && !GROQ_LANGS.has(language))) {
    return NextResponse.json({ error: "bad_request", reason: "language_required" }, { status: 400 });
  }
  const autoDetect = language === "auto";

  const upstreamForm = new FormData();
  // Dec 13 holding: filename must match container (iOS mp4
  // bytes named .webm = deterministic upstream rejection).
  const mime = (file.type || "").toLowerCase();
  const filename = mime.includes("mp4") || mime.includes("m4a")
    ? "turn.m4a"
    : mime.includes("wav")
      ? "turn.wav"
      : mime.includes("ogg")
        ? "turn.ogg"
        : "turn.webm";
  upstreamForm.append("file", file, filename);
  upstreamForm.append("model", GROQ_WHISPER_MODEL);
  if (!autoDetect) upstreamForm.append("language", language);
  // Auto-detect needs verbose_json: plain "json" never reports the
  // detected language, and the translate step needs to know what
  // was actually spoken (it must not assume the declared language).
  upstreamForm.append("response_format", autoDetect ? "verbose_json" : "json");
  upstreamForm.append("temperature", "0");

  let upstream: Response;
  try {
    // Dec 13 holding: bound the upstream call — a hung Groq
    // leg stalled the serial client chain into the 20 s shape.
    upstream = await fetch(`${GROQ_BASE_URL}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: upstreamForm,
      signal: AbortSignal.timeout(4000),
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
  const detected =
    autoDetect && data && typeof data === "object" && "language" in data
      ? (data as { language?: unknown }).language
      : undefined;
  return NextResponse.json({
    text: typeof text === "string" ? text : "",
    ...(typeof detected === "string" && detected ? { detectedLanguage: detected } : {}),
  });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ configured: Boolean(groqApiKey()) });
}
