import { NextResponse } from "next/server";
import { parseWavPcm16 } from "@/lib/v4-trial";
import { V4_TRANSCRIBE_MODEL, runTranscribeLiveChunk } from "@/lib/v4-live-chunk";
import { guardExpensiveRoute } from "@/lib/rate-limit";
import { isNoSpeechWav } from "@/lib/no-speech-audio";

/**
 * POST /api/v4/stt-live — JusTalk V4 chunked STT fallback
 * (Dec 8, 2026): one turn's audio through Gemini 3.5 Transcribe
 * Live, server-side — the automatic fallback when the
 * client-side Live session fails to produce finals within its
 * watchdog window (V4-ENGINE-DECISION.md §16.7).
 *
 * Same proven session as the trial route
 * (/api/v4-trial/stt-gemini-live) — same code (lib/v4-live-chunk),
 * same response shape — so the bench proof carries over to the
 * engine fallback. The engine converts the turn blob to 16 kHz
 * mono PCM WAV in the browser before posting (the serverless
 * route has no audio decoder).
 *
 * Body (multipart/form-data): file — a WAV file, 16-bit PCM mono,
 * 16 kHz. language — one of hi/te/gu/en, or "auto". speakerLang —
 * optional hi/te/gu/en, the speaker's selected language: an
 * accent hint (selected-first ASR codes, never a pin). Returns the
 * full event log + finalText (see lib/v4-live-chunk.ts).
 *
 * No key -> 503 { error: "not_configured" }. Live setup/connect
 * failure -> 502 { error, detail }.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const LANGS = new Set(["hi", "te", "gu", "en", "auto"]);

function geminiApiKey(): string | null {
  return process.env.GEMINI_API_KEY ?? null;
}

export async function POST(req: Request): Promise<NextResponse> {
  // V5 Phase 3 (F-6, §7.10.1 layers 0–1): origin check + per-IP
  // bucket (60/hr, burst 10/min) before any provider call. An
  // optional `engine` form field (`v4` | `v5`) is accepted and
  // ignored (shared-route discipline §1.3).
  const guard = guardExpensiveRoute(req, "v4-stt-live");
  if (!guard.ok) {
    return NextResponse.json({ error: guard.error }, { status: guard.status });
  }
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
  // Dec 13 accent round (QA D3): the client sends speakerLang
  // (speaker's selected language) on this leg; it was never
  // read, so the leg ran bare auto-detect. Optional hint —
  // an absent/invalid value just falls back to `language`.
  const speakerLangRaw = form.get("speakerLang");
  const speakerLang =
    typeof speakerLangRaw === "string" && LANGS.has(speakerLangRaw) && speakerLangRaw !== "auto"
      ? speakerLangRaw
      : null;
  if (!(file instanceof Blob) || file.size === 0) {
    return NextResponse.json({ error: "bad_request", reason: "file_required" }, { status: 400 });
  }
  if (typeof language !== "string" || !LANGS.has(language)) {
    return NextResponse.json({ error: "bad_request", reason: "language_required" }, { status: 400 });
  }
  const wavBuf = Buffer.from(await file.arrayBuffer());
  // Dec 16: server no-speech filter — a silent clip returns
  // empty without opening a Live session (silence hallucinates).
  if (isNoSpeechWav(wavBuf)) {
    return NextResponse.json({ finalText: "", noSpeech: true, events: [] });
  }
  const wav = parseWavPcm16(wavBuf);
  if (!wav) {
    return NextResponse.json(
      { error: "bad_request", reason: "wav_16k_mono_pcm_required" },
      { status: 400 },
    );
  }
  const result = await runTranscribeLiveChunk({
    apiKey,
    samples: wav.samples,
    sampleRate: wav.sampleRate,
    language,
    speakerLang,
  });
  if ("error" in result) {
    return NextResponse.json(
      { error: result.error, reason: result.reason, ms: result.ms, detail: result.detail },
      { status: 502 },
    );
  }
  return NextResponse.json(result);
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ configured: Boolean(geminiApiKey()), model: V4_TRANSCRIBE_MODEL });
}
