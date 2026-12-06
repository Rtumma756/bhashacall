import { NextResponse } from "next/server";
import { geminiTranscribeAudio } from "@/lib/gemini-client";

/**
 * POST /api/gemini-transcribe — Gemini Flash STT (Dec 6, 2026).
 * V1: the ONLY transcriber. Gemini 3.5 Flash-Lite transcribes
 * the turn audio; when it fails the turn fails plainly (the
 * page shows the dead-chain banner naming the step) — there
 * is no fallback transcriber.
 *
 * Body (multipart/form-data): file (audio blob: webm/opus from
 * Chrome, mp4 from iOS Safari — Gemini accepts both), language
 * (one of hi/te/gu/en, or "auto"). Returns { text } — "" when
 * the turn held no speech.
 *
 * Model: gemini-3.5-flash-lite, on the Live session's GEMINI_API_KEY
 * (same key, no new key). Free of charge on the Gemini API free
 * tier; reported limits ~5 RPM / 20 RPD — thin, so a 429 cools
 * the leg down for 60 s in the engine instead of re-hitting it.
 *
 * No key -> 503 { error: "not_configured" } (the client chain
 * counts the turn failed and advances). Gemini 429 -> 429
 * { error: "rate_limited" }. Any other upstream failure -> 502.
 * No key material, ever.
 *
 * GET /api/gemini-transcribe — lightweight configured check, no
 * upstream call: { configured: boolean }. The engine calls this
 * at start, so a session fails "no-key" fast when the key is
 * missing.
 */
export const dynamic = "force-dynamic";

function geminiApiKey(): string | null {
  return process.env.GEMINI_API_KEY ?? null;
}

export async function POST(req: Request): Promise<NextResponse> {
  const apiKey = geminiApiKey();
  if (!apiKey) {
    return NextResponse.json(
      { error: "not_configured", reason: "gemini_key_missing" },
      { status: 503 },
    );
  }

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
  if (typeof language !== "string" || (language !== "auto" && !["hi", "te", "gu", "en"].includes(language))) {
    return NextResponse.json({ error: "bad_request", reason: "language_required" }, { status: 400 });
  }

  let audioBase64: string;
  try {
    audioBase64 = Buffer.from(await file.arrayBuffer()).toString("base64");
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "file_unreadable" }, { status: 400 });
  }
  // The language pin is informational for Gemini (it detects
  // the spoken language itself); "auto" is the normal path.
  const result = await geminiTranscribeAudio({
    apiKey,
    audioBase64,
    mimeType: file.type || "audio/webm",
  });
  if (!result.ok) {
    if (result.rateLimited) {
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
  return NextResponse.json({ text: result.text });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ configured: Boolean(geminiApiKey()) });
}
