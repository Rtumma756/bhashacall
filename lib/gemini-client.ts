/**
 * gemini-client.ts — Gemini Flash calls for the JusTalk
 * translation chain (Dec 6, 2026). Pure: no Next.js, no env
 * reads, no DOM — callers pass the key + a fetch, so this is
 * unit-testable with stubbed fetch
 * (tests/unit/gemini-client.test.mjs).
 *
 * Why Gemini exists here: the Dec 6, ~12:23 a.m. outage was the
 * Groq Whisper leg 502ing (three clusters of three 502s in the
 * on-device diag, each ending "groq transcribe failed 3x", with
 * Web Speech refusing on iOS) — and transcribe is a single point
 * of failure: when Whisper dies, no text is ever produced, so
 * the Groq → ERNIE translate chain never runs. Gemini is a
 * genuinely separate provider (Google) with its own rate limits,
 * so one provider going down no longer kills translation. It
 * covers BOTH steps: audio → text (transcribe, when Whisper
 * fails) and text → text (translate, when Groq + ERNIE fail).
 *
 * Model: gemini-3.5-flash-lite — NOT gemini-3.8-flash. The
 * 3.8 Flash leg was built first (Dec 6, ~12:45 a.m.) and
 * measured live: POST /api/gemini-transcribe took 50.7 s
 * and 55.0 s for a 1 s tone — the leg could never rescue a
 * turn (the 6 s watchdog, the 4 s per-leg timeout). That
 * is a known property of 3.8 Flash on the free tier, not a
 * bug in this code: an independent Nov 16, 2026 test
 * measured 1/6 success, 46.9 s to first token, 49.4 s
 * total, 2x 503 "high demand", 3x timeout; the Flash
 * series reasons before answering (200+ reasoning tokens)
 * and the free tier queues it behind paid traffic. The
 * same sources agree the Flash-Lite models answer in
 * ~1 s on the free tier — so the leg runs on
 * gemini-3.5-flash-lite (the current Lite model; 2.5-flash
 * auto-routes to it since Dec 1, 2026). Free of charge on
 * the Gemini API free tier (no billing account, no card).
 * Reported limits ~5 RPM / 250K TPM / 20 RPD — the live
 * limits for this project's key are shown in Google AI
 * Studio. 20 requests/day is thin, so Gemini sits LAST
 * in the chain (Groq → ERNIE → Gemini) and only fires
 * when both earlier legs fail; a 429 is reported as
 * rate-limited so the chain advances to Web Speech instead
 * of spinning on a throttled model. An empty answer on
 * real input is a failure (never a silent empty turn).
 *
 * Reasoning headroom: the Flash series reasons first and
 * reasoning tokens count against maxOutputTokens (a Nov 16
 * test saw reasoning eat 904–969 of a 1024 budget, leaving
 * only a few dozen characters for the answer) — so the
 * translate budget is 1024 and transcribe 2048, well
 * above a one-sentence answer plus its reasoning.
 */

export const GEMINI_TRANSLATE_MODEL = "gemini-3.5-flash-lite";
export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

export function geminiModelUrl(model: string): string {
  return `${GEMINI_API_BASE}/${model}:generateContent`;
}

export type GeminiResult =
  | { ok: true; text: string }
  // Dec 9 (P0): a failed result carries the upstream HTTP
  // status when known, so the route can log it and return it
  // in the 502 reason instead of collapsing every upstream
  // failure into one opaque "upstream_error". Never any key
  // material, never a body — status only.
  | { ok: false; rateLimited: boolean; status?: number; errorDetail?: string };

function geminiErrorDetail(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const err = (data as { error?: unknown }).error;
  if (err && typeof err === "object") {
    const m = (err as { message?: unknown }).message;
    const st = (err as { status?: unknown }).status;
    const parts = [typeof st === "string" ? st : "", typeof m === "string" ? m : ""].filter(Boolean);
    return parts.length ? parts.join(": ").slice(0, 300) : undefined;
  }
  return undefined;
}

function parseGeminiText(data: unknown): string | null {
  if (!data || typeof data !== "object" || !("candidates" in data)) return null;
  const candidates = (data as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const parts = (candidates[0] as { content?: { parts?: Array<{ text?: unknown }> } }).content
    ?.parts;
  if (!Array.isArray(parts)) return null;
  const text = parts
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("")
    .trim();
  return text || null;
}

async function callGemini(
  apiKey: string,
  body: Record<string, unknown>,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<{ status: number; data: unknown } | { thrown: true }> {
  let res: Response;
  try {
    res = await fetchFn(geminiModelUrl(GEMINI_TRANSLATE_MODEL), {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch {
    return { thrown: true };
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* a non-JSON upstream body is a failure, not a translation */
  }
  return { status: res.status, data };
}

/**
 * Text → text through Gemini (the translate chain's third leg).
 * Same meaning-first, output-only prompt contract as Groq/ERNIE.
 */
export async function geminiTranslateText(opts: {
  apiKey: string;
  systemPrompt: string;
  userText: string;
  fetchFn?: typeof fetch;
  /** The chain's per-leg timeout aborts a stalled Gemini call. */
  signal?: AbortSignal;
  speakerLang?: string;
}): Promise<GeminiResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const speakerName =
    opts.speakerLang && ["hi", "te", "gu", "en"].includes(opts.speakerLang)
      ? { hi: "Hindi", te: "Telugu", gu: "Gujarati", en: "English" }[opts.speakerLang as "hi" | "te" | "gu" | "en"]
      : null;
  const r = await callGemini(
    opts.apiKey,
    {
      systemInstruction: {
        parts: [
          {
            // QA D5 (Dec 13): speakerName was computed and never
            // used, and the chain never passed speakerLang — it
            // read as wired when it was not. Now wired end to
            // end and appended as the speaker-selection anchor.
            text:
              opts.systemPrompt +
              (speakerName
                ? ` The speaker selected ${speakerName} and may code-mix; preserve their gender and person.`
                : ""),
          },
        ],
      },
      contents: [{ parts: [{ text: opts.userText }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 1024 },
    },
    fetchFn,
    opts.signal,
  );
  if ("thrown" in r) return { ok: false, rateLimited: false };
  if (r.status !== 200) return { ok: false, rateLimited: r.status === 429, status: r.status, errorDetail: geminiErrorDetail(r.data) };
  const text = parseGeminiText(r.data);
  if (!text) return { ok: false, rateLimited: false };
  return { ok: true, text };
}

/**
 * Audio → text through Gemini (the transcribe fallback when
 * Whisper fails). The prompt mirrors the Whisper contract:
 * non-speech answers empty — but an empty answer on a real
 * turn is a failure, so the caller treats "" as a failure
 * here (Whisper's own empty is the non-speech answer; Gemini
 * only runs when Whisper already failed, so empty on a real
 * sentence is far more likely a model failure than silence).
 * audioBase64 is the raw turn audio (webm from Chrome, mp4
 * from iOS Safari — Gemini accepts both), mimeType rides
 * along so the model decodes it correctly.
 */
export async function geminiTranscribeAudio(opts: {
  apiKey: string;
  audioBase64: string;
  mimeType: string;
  fetchFn?: typeof fetch;
  /** Dec 9 (phone-test #2, P0): the caller's timeout aborts a
   * stalled Gemini call — the same 4 s per-leg bound the
   * translate leg has (lib/translate-chain.ts LEG_TIMEOUT_MS).
   * The route passes it; without it a hung Gemini call hung
   * the function until Vercel's cap. */
  signal?: AbortSignal;
  speakerLang?: string;
}): Promise<GeminiResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const speakerName =
    opts.speakerLang && ["hi", "te", "gu", "en"].includes(opts.speakerLang)
      ? { hi: "Hindi", te: "Telugu", gu: "Gujarati", en: "English" }[opts.speakerLang as "hi" | "te" | "gu" | "en"]
      : null;
  const r = await callGemini(
    opts.apiKey,
    {
      systemInstruction: {
        parts: [
          {
            text:
              "Transcribe the speech in this audio clip. Output ONLY the transcription: no explanation, no quotes, no preamble. If there is no speech (silence, noise, a filler sound), output an empty string. The speaker may mix Hindi, Gujarati, Telugu and English in one sentence; transcribe every word exactly as spoken, in its own language and script." +
              (speakerName
                ? ` The speaker selected ${speakerName} and speaks it naturally at conversational speed with an Indian accent; expect fast, accented ${speakerName} with mixed words.`
                : " Expect natural conversational speed and an Indian accent."),
          },
        ],
      },
      contents: [
        {
          parts: [
            {
              inlineData: {
                mimeType: opts.mimeType || "audio/webm",
                data: opts.audioBase64,
              },
            },
          ],
        },
      ],
      generationConfig: { temperature: 0, maxOutputTokens: 2048 },
    },
    fetchFn,
    opts.signal,
  );
  if ("thrown" in r) return { ok: false, rateLimited: false };
  // Dec 9 (P0): the upstream status is diagnosable, not
  // swallowed — the route logs it and returns it in the 502
  // reason (a 400/403/500/503/overloaded/model-not-found all
  // used to become the same opaque 502).
  if (r.status !== 200) return { ok: false, rateLimited: r.status === 429, status: r.status, errorDetail: geminiErrorDetail(r.data) };
  const text = parseGeminiText(r.data);
  // Empty = no speech in the clip (the prompt's contract) —
  // returned as an empty success, exactly like Whisper's "".
  return { ok: true, text: text ?? "" };
}
