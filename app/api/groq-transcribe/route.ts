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
import { sanitizedUpstreamDetail } from "@/lib/stt-capture";
import { isNoSpeechWav, wavSpeechStats } from "@/lib/no-speech-audio";
import { filterWhisperSegments, rmsBucket } from "@/lib/hallucination-guard";
import { TRANSCRIBE_UPSTREAM_TIMEOUT_MS } from "@/lib/translate-chain";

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
  // Dec 13 parity: iOS mp4/m4a turn bytes are headerless
  // mid-stream recorder slices after the first turn — Whisper
  // 400s them deterministically (x5 in the 16:53 log). Refuse
  // the shape here (415, client cools the leg / sends WAV from
  // PCM) instead of burning an upstream call per turn.
  const inMime = (file.type || "").toLowerCase();
  // Dec 13 parity QA D6: webm too — a stale client's headerless
  // webm slice would otherwise burn one upstream 400 before
  // cooling. Turn audio is WAV from PCM, full stop.
  if (inMime.includes("mp4") || inMime.includes("m4a") || inMime.includes("webm")) {
    return NextResponse.json(
      { error: "unsupported_audio_format", reason: "container_not_accepted_send_wav", upstreamStatus: 400 },
      { status: 415 },
    );
  }

  // Dec 16: server no-speech filter — silence never reaches
  // Whisper (it hallucinates fluent sentences on it, and the
  // call burns 10-RPM quota for fiction). Empty = no speech.
  // Dec 17: privacy-safe stats bucket in the response + log
  // (engine/gate/confidence only, never transcript text) so a
  // phone test is diagnosable from runtime logs.
  const audioBuf = Buffer.from(await file.arrayBuffer());
  const stats = wavSpeechStats(audioBuf);
  if (isNoSpeechWav(audioBuf)) {
    console.log(`[groq-transcribe] gate=no-speech speechRmsBucket=${rmsBucket(stats?.speechRms ?? 0)} durationMs=${stats?.durationMs ?? -1}`);
    return NextResponse.json({ text: "", noSpeech: true, stt: { gate: "no-speech", speechRmsBucket: rmsBucket(stats?.speechRms ?? 0) } });
  }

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
  // Dec 17: verbose_json ALWAYS — segments carry
  // no_speech_prob / avg_logprob / compression_ratio, the
  // confidence evidence that was previously discarded while
  // Whisper stock phrases ("Thank you.") were delivered.
  upstreamForm.append("response_format", "verbose_json");
  upstreamForm.append("temperature", "0");
  // Dec 13 accent round: Whisper prompt priming — the speaker's
  // selected language as a hint (language field stays omitted/
  // auto for code-mix), natural fast accented speech expected.
  // The prompt biases decoding toward the right language/script
  // instead of mis-detecting accented Hindi/Gujarati.
  const speakerLang = form.get("speakerLang");
  const speakerName =
    typeof speakerLang === "string" && GROQ_LANGS.has(speakerLang)
      ? { hi: "Hindi", te: "Telugu", gu: "Gujarati", en: "English" }[speakerLang as "hi" | "te" | "gu" | "en"]
      : null;
  if (speakerName) {
    upstreamForm.append(
      "prompt",
      `The speaker selected ${speakerName} and speaks it naturally at conversational speed with an Indian accent, often mixing Hindi, Gujarati, Telugu and English words in one sentence. Transcribe every word exactly as spoken, in its own language and script.`,
    );
  }

  let upstream: Response;
  try {
    // Dec 13 holding: bound the upstream call — a hung Groq
    // leg stalled the serial client chain into the 20 s shape.
    upstream = await fetch(`${GROQ_BASE_URL}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: upstreamForm,
      signal: AbortSignal.timeout(TRANSCRIBE_UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return groqUnreachable();
  }
  if (!upstream.ok) {
    // Dec 13 parity: log the sanitised upstream cause — a bare
    // 502/upstream-400 hid the request-shape fault for rounds.
    let detail: string | undefined;
    try {
      detail = sanitizedUpstreamDetail(await upstream.clone().json());
    } catch {
      try {
        detail = sanitizedUpstreamDetail(await upstream.text());
      } catch { /* no body */ }
    }
    console.log(
      `[groq-transcribe] upstreamStatus=${upstream.status} fileType=${file.type || "?"} filename=${filename} bytes=${file.size} detail=${detail ?? "-"}`,
    );
    return groqUpstreamError(upstream.status, detail);
  }
  let data: unknown;
  try {
    data = await upstream.json();
  } catch {
    return NextResponse.json(
      { error: "groq_unavailable", reason: "bad_upstream_response" },
      { status: 502 },
    );
  }
  const rawText =
    data && typeof data === "object" && "text" in data
      ? (data as { text?: unknown }).text
      : undefined;
  const segments =
    data && typeof data === "object" && Array.isArray((data as { segments?: unknown }).segments)
      ? ((data as { segments: unknown[] }).segments as never[])
      : [];
  const filtered = filterWhisperSegments(segments);
  // Segments present: their filtered text is authoritative
  // (all-dropped = non-speech, empty). No segments (shape
  // change upstream): fall back to raw text, buckets unknown.
  const text = segments.length > 0 ? filtered.text : rawText;
  console.log(
    `[groq-transcribe] gate=pass speechRmsBucket=${rmsBucket(stats?.speechRms ?? 0)} noSpeech=${filtered.noSpeechBucket} logprob=${filtered.logprobBucket} kept=${filtered.keptSegments} dropped=${filtered.droppedSegments}`,
  );
  const detected =
    autoDetect && data && typeof data === "object" && "language" in data
      ? (data as { language?: unknown }).language
      : undefined;
  return NextResponse.json({
    text: typeof text === "string" ? text : "",
    ...(typeof detected === "string" && detected ? { detectedLanguage: detected } : {}),
    stt: {
      gate: "pass",
      speechRmsBucket: rmsBucket(stats?.speechRms ?? 0),
      noSpeechBucket: filtered.noSpeechBucket,
      logprobBucket: filtered.logprobBucket,
      keptSegments: filtered.keptSegments,
      droppedSegments: filtered.droppedSegments,
    },
  });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ configured: Boolean(groqApiKey()) });
}
