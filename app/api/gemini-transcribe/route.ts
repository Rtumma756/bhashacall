import { NextResponse } from "next/server";
import { geminiTranscribeAudio } from "@/lib/gemini-client";
import { normalizeAudioMime } from "@/lib/stt-capture";
import { isNoSpeechWav } from "@/lib/no-speech-audio";
import { TRANSCRIBE_UPSTREAM_TIMEOUT_MS } from "@/lib/translate-chain";

/**
 * POST /api/gemini-transcribe — Gemini Flash STT (Dec 6, 2026).
 * The transcribe fallback when Groq Whisper fails: the Dec 6,
 * ~12:23 a.m. outage was Whisper 502ing (three clusters of
 * three 502s, each ending "groq transcribe failed 3x") — and
 * transcribe is a single point of failure, so when Whisper
 * dies no text is ever produced and the translate chain never
 * runs. Gemini (a separate provider, Google) transcribes the
 * same turn audio so the call survives a Groq outage.
 *
 * Body (multipart/form-data): file (audio blob: webm/opus from
 * Chrome, mp4 from iOS Safari — Gemini accepts both), language
 * (one of hi/te/gu/en, or "auto"). Returns { text } — "" when
 * the turn held no speech. Same contract as
 * /api/groq-transcribe, so the client swaps URLs.
 *
 * Model: gemini-3.5-flash-lite, on the Live session's GEMINI_API_KEY
 * (same key, no new key). Free of charge on the Gemini API free
 * tier; reported limits ~5 RPM / 20 RPD, so this route only
 * fires when Whisper already failed.
 *
 * No key -> 503 { error: "not_configured" } (the client chain
 * counts the turn failed and advances). Gemini 429 -> 429
 * { error: "rate_limited" }. Any other upstream failure -> 502.
 * No key material, ever.
 *
 * GET /api/gemini-transcribe — lightweight configured check, no
 * upstream call: { configured: boolean }. The engine calls this
 * at start alongside the Groq check, so a session only fails
 * "no-key" when NEITHER transcriber is configured.
 */
export const dynamic = "force-dynamic";

/** Dec 9 (phone-test #2, P0): the per-leg timeout, matching
 * the translate leg's LEG_TIMEOUT_MS (lib/translate-chain.ts,
 * 4 s). A hung Gemini call used to hang the function until
 * Vercel's cap; now it aborts and the chain falls through. */
const GEMINI_TRANSCRIBE_TIMEOUT_MS = TRANSCRIBE_UPSTREAM_TIMEOUT_MS;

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

  // Dec 13 holding: Gemini inlineData deterministically 400s
  // on the iOS mp4 container (phone log: upstream 400 x10).
  // Refuse the shape here with 415 so the client cools the leg
  // and fails fast instead of burning an upstream call per
  // turn; the client now sends WAV.
  const mime = normalizeAudioMime(file.type);
  // Dec 13 parity QA D6: webm refused too (stale-client
  // headerless slices burn an upstream 400 otherwise).
  if (
    mime === "audio/mp4" || mime === "audio/x-m4a" ||
    mime === "audio/m4a" || mime === "audio/webm"
  ) {
    return NextResponse.json(
      { error: "unsupported_audio_format", reason: "container_not_accepted_send_wav", upstreamStatus: 400 },
      { status: 415 },
    );
  }
  let audioBase64: string;
  try {
    const audioBuf = Buffer.from(await file.arrayBuffer());
    // Dec 16: server no-speech filter (see lib/no-speech-audio).
    if (isNoSpeechWav(audioBuf)) {
      return NextResponse.json({ text: "", noSpeech: true });
    }
    audioBase64 = audioBuf.toString("base64");
  } catch {
    return NextResponse.json({ error: "bad_request", reason: "file_unreadable" }, { status: 400 });
  }
  // Dec 9 (P0): the upstream status is logged server-side
  // (status only — never key material, never a body) and
  // returned in the 502 reason, so the next outage is
  // diagnosable: the Dec 9 test-window 502s carried no cause
  // in any log the app writes (a 400/403/500/503/overloaded
  // all became the same opaque 502). The call aborts at the
  // translate leg's 4 s bound instead of hanging the function.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GEMINI_TRANSCRIBE_TIMEOUT_MS);
  let result: Awaited<ReturnType<typeof geminiTranscribeAudio>>;
  try {
    const speakerLangRaw = form.get("speakerLang");
    result = await geminiTranscribeAudio({
      apiKey,
      audioBase64,
      mimeType: mime,
      signal: controller.signal,
      speakerLang: typeof speakerLangRaw === "string" ? speakerLangRaw : undefined,
    });
  } finally {
    clearTimeout(timeout);
  }
  if (!result.ok) {
    if (result.rateLimited) {
      return NextResponse.json(
        { error: "rate_limited", reason: "gemini_free_tier_unavailable", upstreamStatus: 429 },
        { status: 429 },
      );
    }
    // A timeout aborts the fetch (thrown → no status), as does
    // a network error reaching Gemini — the route cannot tell
    // them apart, so the reason says so instead of claiming a
    // timeout it did not observe.
    const upstreamStatus = result.status ?? null;
    console.log(
      `[gemini-transcribe] upstreamStatus=${upstreamStatus ?? "thrown"} fileType=${file.type || "?"} bytes=${file.size} detail=${result.errorDetail ?? "-"}`,
    );
    return NextResponse.json(
      {
        error: "gemini_unavailable",
        reason: upstreamStatus === null ? "upstream_timeout_or_unreachable" : "upstream_error",
        ...(upstreamStatus !== null ? { upstreamStatus } : {}),
        ...(result.errorDetail ? { detail: result.errorDetail } : {}),
      },
      { status: 502 },
    );
  }
  return NextResponse.json({ text: result.text });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ configured: Boolean(geminiApiKey()) });
}
