/**
 * openrouter-client.ts — V3 (Dec 6, 2026). The ONLY provider for
 * JusTalk V3's transcribe + translate legs: one model,
 * google/gemini-3.5-flash, through OpenRouter chat
 * completions, on the user's paid OpenRouter credit. No Groq,
 * no direct-Gemini REST, no Web Speech leg in either chain.
 * Live calling is untouched — it stays on direct Gemini Live
 * (gemini-3.8-live, lib/call-live.ts); OpenRouter cannot do the
 * Live WebSocket.
 *
 * Model facts (verified Dec 6 against OpenRouter's live model
 * list): google/gemini-3.5-flash is the stronger Gemini on
 * OpenRouter at $1.50/M prompt tokens ($0.0000015/token) and
 * $9.00/M completion tokens (vs flash-lite $0.30/M / $2.50/M);
 * audio input is priced the same as text prompt tokens
 * ($1.50/M audio tokens). Its catalogue entry lists input
 * modalities text+image+video+file+audio, so audio input is
 * supported — via the chat-completions `input_audio`
 * content part (base64, format declared). OpenRouter's audio
 * docs list wav, mp3, flac, m4a, ogg, webm, aac as accepted
 * formats for input_audio (more permissive than OpenAI's
 * wav/mp3-only) — the turn audio the browser records is
 * webm/opus (Chrome) or mp4 (iOS Safari), so the format is
 * declared from the blob's MIME (webm / m4a). The dedicated
 * /audio/transcriptions endpoint is NOT used: OpenRouter's own
 * docs note it only works on OpenAI-compatible providers
 * (OpenAI, Groq, Together) and other providers 400 — Gemini
 * is not one of those, so chat completions is the route.
 *
 * Live verification of the audio path with real turn audio is
 * still owed: the key lives only in Vercel env (write-only),
 * so no live OpenRouter call could be made from this VM. The
 * shape is covered by tests/unit/openrouter-client.test.mjs
 * (stubbed fetch) and the deployed route's smoke test once the
 * key is set on the project.
 *
 * Pricing note: a translate turn is ~100-200 prompt tokens +
 * ~30 completion tokens — roughly $0.0005/turn. A 10 s turn's
 * audio is a few hundred audio tokens. Smoke tests cost cents.
 *
 * Reasoning headroom: the catalogue entry marks reasoning
 * mandatory (default effort minimal). Reasoning tokens count
 * against max_tokens, so the budgets are 1024 (translate) /
 * 2048 (transcribe), well above a one-sentence answer plus
 * its reasoning — the same lesson as the ERNIE leg (a 300-token
 * budget starved the answer empty).
 *
 * Pure: no Next.js, no env reads, no DOM — callers pass the
 * key + a fetch, so this is unit-testable with stubbed fetch
 * (tests/unit/openrouter-client.test.mjs).
 */

export const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
/** Stronger Gemini on OpenRouter (~$1.50/M prompt tokens) — Dec 6
 * fix 4: flash-lite was the cheapest, flash is the better model
 * for the same paid credit (still ~$0.0005/turn). */
export const OPENROUTER_MODEL = "google/gemini-3.5-flash";
/** Translate budget (reasoning + answer share it). */
export const OPENROUTER_TRANSLATE_MAX_TOKENS = 1024;
/** Transcribe budget (reasoning + answer share it). */
export const OPENROUTER_TRANSCRIBE_MAX_TOKENS = 2048;
/** A translate call to /api/openrouter-translate that hasn't
 * answered in this long is abandoned (Dec 6 stall, room
 * 5MSEFM): the browser-side translate fetch had NO timeout —
 * the route bounds only the UPSTREAM OpenRouter call (4 s in
 * lib/translate-chain.ts), so a hung route / hung Vercel
 * function / stalled phone↔Vercel connection left the fetch
 * pending forever, the turn chain behind it blocked, and the
 * pill stuck on "Translating — please wait…" with no error,
 * no failure and no retry. 10 s is the Vercel function cap
 * (see the rescue's 8 s abort): a healthy route answers well
 * within it (upstream bound 4 s + cold start), a hung one is
 * abandoned at 10 s and counts toward the 3-failure budget
 * exactly like a network error. */
export const OPENROUTER_TRANSLATE_TIMEOUT_MS = 10_000;

/**
 * One fetch with a hard timeout: the request is aborted at the
 * deadline AND the race resolves even when the fetch ignores the
 * signal (a stubbed fetch in tests never settles) — so a hung
 * leg can never stall the caller past the timeout. Returns null
 * on timeout. Shared by the OpenRouter session (transcribe +
 * translate) and the speaker-side Web Speech fan-out, which
 * hit the same route.
 */
export async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([fetchFn(url, { ...init, signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

export type OpenRouterResult =
  | {
      ok: true;
      text: string;
      usage?: { promptTokens?: number; completionTokens?: number };
      /** Shape of choices[0].message.content ("string" |
       * "array:N:types" | "null" | "missing" | "other:<typeof>") —
       * diagnostic, so a null/empty result is provable as
       * genuinely-empty vs parser-dropped. */
      contentShape?: string;
      /** Truncated raw choices[0].message when content parsed
       * null — key-free (model output only), for diagnosis. */
      rawMessage?: string;
    }
  | {
      ok: false;
      rateLimited: boolean;
      /** V4 trial (Dec 8): the upstream HTTP status + provider
       * message, so the F5 verdict can name the exact failure
       * instead of a collapsed "unavailable". Never a key. */
      status?: number;
      errorDetail?: string;
      contentShape?: string;
      rawMessage?: string;
    };

/** Short, key-free error detail from an upstream JSON body. */
function openRouterErrorDetail(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const err = (data as { error?: unknown }).error;
  if (typeof err === "string") return err.slice(0, 300);
  if (err && typeof err === "object") {
    const m = (err as { message?: unknown }).message;
    const c = (err as { code?: unknown }).code;
    const parts = [
      typeof c === "number" || typeof c === "string" ? String(c) : "",
      typeof m === "string" ? m : "",
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(": ").slice(0, 300) : undefined;
  }
  return undefined;
}

/**
 * Map a recorded blob's MIME type to the input_audio format
 * OpenRouter documents (wav, mp3, flac, m4a, ogg, webm, aac).
 * The browser records webm/opus (Chrome) or mp4 (iOS Safari);
 * mp4 audio is declared m4a. Unknown/empty falls back to webm
 * (the recorder's default).
 */
export function openRouterAudioFormat(mimeType: string): string {
  const m = (mimeType || "").toLowerCase();
  if (m.includes("wav") || m.includes("x-wav")) return "wav";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("flac")) return "flac";
  if (m.includes("mp4") || m.includes("m4a")) return "m4a";
  // webm BEFORE opus: "audio/webm;codecs=opus" contains "opus"
  // but is a webm container.
  if (m.includes("webm")) return "webm";
  if (m.includes("ogg") || m.includes("opus")) return "ogg";
  if (m.includes("aac")) return "aac";
  return "webm";
}

/**
 * Extract the text of choices[0].message.content. OpenRouter
 * providers may return content as a plain string (usual) OR as
 * an array of parts (e.g. [{type:"text",text:"…"}] — Gemini
 * through OpenRouter does this for some inputs). The old
 * string-only parse silently dropped array-form content: the
 * transcribe path turned it into an empty success (17/20 te/gu
 * rows empty with tokens spent, V4 full bench §13.2) and the
 * translate path into a 502 (the D codeswitch failure, §13.6).
 * Array parts with a string `text` field are joined (they are
 * contiguous fragments of one answer). A null result also
 * carries the raw message (truncated, key-free — model output
 * only) and a shape descriptor, so the next empty is provable
 * as genuinely-empty vs parser-dropped.
 */
function parseContent(data: unknown): {
  text: string | null;
  contentShape: string;
  rawMessage?: string;
  finishReason?: string;
} {
  const finishReason =
    data && typeof data === "object" && "choices" in data
      ? (data as { choices?: Array<{ finish_reason?: unknown }> }).choices?.[0]?.finish_reason
      : undefined;
  const message =
    data && typeof data === "object" && "choices" in data
      ? (data as { choices?: Array<{ message?: unknown }> }).choices?.[0]?.message
      : undefined;
  const content =
    message && typeof message === "object" && "content" in message
      ? (message as { content?: unknown }).content
      : undefined;
  if (typeof content === "string") {
    const text = content.trim();
    return { text: text || null, contentShape: "string", ...(typeof finishReason === "string" ? { finishReason } : {}) };
  }
  if (Array.isArray(content)) {
    const kinds = content
      .map((p) =>
        p && typeof p === "object" && typeof (p as { type?: unknown }).type === "string"
          ? (p as { type: string }).type
          : "?",
      )
      .join(",");
    const joined = content
      .filter(
        (p): p is { text: string } =>
          !!p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string",
      )
      .map((p) => p.text)
      .join("")
      .trim();
    if (joined) return { text: joined, contentShape: `array:${content.length}:${kinds}`, ...(typeof finishReason === "string" ? { finishReason } : {}) };
    const raw = JSON.stringify(message).slice(0, 500);
    console.warn("[openrouter] array content with no text parts; raw message:", raw);
    return { text: null, contentShape: `array:${content.length}:${kinds}`, rawMessage: raw, ...(typeof finishReason === "string" ? { finishReason } : {}) };
  }
  // Null / missing / non-string, non-array content: log the raw
  // message so the next empty is diagnosable from the server log
  // as well as the route response.
  const raw = message === undefined ? undefined : JSON.stringify(message).slice(0, 500);
  if (raw !== undefined) console.warn("[openrouter] null content; raw message:", raw);
  return {
    text: null,
    contentShape:
      content === null ? "null" : content === undefined ? "missing" : `other:${typeof content}`,
    ...(raw ? { rawMessage: raw } : {}),
    ...(typeof finishReason === "string" ? { finishReason } : {}),
  };
}

function parseUsage(data: unknown): { promptTokens?: number; completionTokens?: number } | undefined {
  if (!data || typeof data !== "object" || !("usage" in data)) return undefined;
  const u = (data as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }).usage;
  if (!u || typeof u !== "object") return undefined;
  const out: { promptTokens?: number; completionTokens?: number } = {};
  if (typeof u.prompt_tokens === "number") out.promptTokens = u.prompt_tokens;
  if (typeof u.completion_tokens === "number") out.completionTokens = u.completion_tokens;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Dec 16: HTTP 200 with null/missing content (reasoning ate the
 * budget / provider shape) is a FAILED leg, never an empty
 * success — an empty success stopped the fallback chain and
 * Gemini Flash-Lite never ran. One bounded retry with reasoning
 * excluded + doubled budget; still null = failure, chain falls
 * through. A genuine empty STRING (shape "string") is the
 * no-speech contract and is NOT retried. */
function isNullContent(parsed: { text: string | null; contentShape: string }): boolean {
  return parsed.text === null && parsed.contentShape !== "string";
}

async function callChatCompletions(
  apiKey: string,
  body: Record<string, unknown>,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<{ status: number; data: unknown } | { thrown: true }> {
  let res: Response;
  try {
    res = await fetchFn(OPENROUTER_CHAT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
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
 * Text → text through OpenRouter (the translate chain's ONLY
 * leg). Same meaning-first, output-only prompt contract as the
 * old Groq/ERNIE/Gemini legs. An empty answer on real input is
 * a failure (reasoning starved), never a silent empty turn —
 * non-speech is answered empty by the transcribe step and never
 * reaches translate.
 */
export async function openRouterTranslateText(opts: {
  apiKey: string;
  systemPrompt: string;
  userText: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<OpenRouterResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const body = (retry: boolean) => ({
    model: OPENROUTER_MODEL,
    temperature: 0.2,
    max_tokens: retry ? OPENROUTER_TRANSLATE_MAX_TOKENS * 2 : OPENROUTER_TRANSLATE_MAX_TOKENS,
    ...(retry ? { reasoning: { exclude: true } } : {}),
    messages: [
      { role: "system", content: opts.systemPrompt },
      { role: "user", content: opts.userText },
    ],
  });
  let r = await callChatCompletions(opts.apiKey, body(false), fetchFn, opts.signal);
  if (!("thrown" in r) && r.status === 200 && isNullContent(parseContent(r.data))) {
    r = await callChatCompletions(opts.apiKey, body(true), fetchFn, opts.signal);
  }
  if ("thrown" in r) return { ok: false, rateLimited: false };
  if (r.status !== 200)
    return {
      ok: false,
      rateLimited: r.status === 429,
      status: r.status,
      errorDetail: openRouterErrorDetail(r.data),
    };
  const parsed = parseContent(r.data);
  if (!parsed.text)
    return {
      ok: false,
      rateLimited: false,
      status: r.status,
      errorDetail: `null content (${parsed.contentShape}${parsed.finishReason ? `, finish=${parsed.finishReason}` : ""})`,
      contentShape: parsed.contentShape,
      ...(parsed.rawMessage ? { rawMessage: parsed.rawMessage } : {}),
    };
  return { ok: true, text: parsed.text, usage: parseUsage(r.data), contentShape: parsed.contentShape };
}

/**
 * Audio → text through OpenRouter (the transcribe leg). The
 * prompt mirrors the old Whisper/Gemini contract: non-speech
 * answers empty — returned as an empty success, exactly like
 * Whisper's "". audioBase64 is the raw turn audio (webm from
 * Chrome, mp4 from iOS Safari); mimeType rides along so the
 * format is declared correctly. context (Dec 6 fix 4) is the
 * last turns' "heard => translated" summaries — the model uses
 * them only to disambiguate what it hears, and still
 * transcribes ONLY the current clip's speech.
 */
export async function openRouterTranscribeAudio(opts: {
  apiKey: string;
  audioBase64: string;
  mimeType: string;
  context?: string[];
  speakerLang?: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<OpenRouterResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  // Dec 6 fix 4: mixed-language instruction — the speaker may
  // code-mix (Telugu / Gujarati / Hindi with English words);
  // every word is transcribed exactly as spoken, in the language
  // it was spoken — never translated across languages.
  // Context (last turns) disambiguates; it never adds words.
  const speakerName =
    opts.speakerLang && ["hi", "te", "gu", "en"].includes(opts.speakerLang)
      ? { hi: "Hindi", te: "Telugu", gu: "Gujarati", en: "English" }[opts.speakerLang as "hi" | "te" | "gu" | "en"]
      : null;
  let prompt =
    "Transcribe the speech in this audio clip. Output ONLY the transcription: no explanation, no quotes, no preamble. If there is no speech (silence, noise, a filler sound), output an empty string. The speaker may mix languages (for example Telugu, Gujarati or Hindi with English words). Transcribe every word exactly as spoken, in the language it was spoken — do not translate English words into another language or vice versa; preserve code-mixed words as heard." +
    // Dec 13 accent round: selected-language hint + natural
    // speed/accent expectation (never a pin — code-mix stands).
    (speakerName
      ? ` The speaker selected ${speakerName} and speaks it naturally at conversational speed with an Indian accent; expect fast, accented ${speakerName} with mixed words.`
      : " Expect natural conversational speed and an Indian accent.");
  const contextLines = (opts.context ?? [])
    .filter((c) => typeof c === "string" && c.trim())
    .slice(0, 2);
  if (contextLines.length > 0) {
    prompt += ` Conversation context from the previous turns (use it only to disambiguate what you hear — transcribe ONLY the speech in this clip, nothing from the context): ${contextLines.map((c) => `"${c}"`).join(" | ")}`;
  }
  const body = (retry: boolean) => ({
      model: OPENROUTER_MODEL,
      temperature: 0,
      max_tokens: retry ? OPENROUTER_TRANSCRIBE_MAX_TOKENS * 2 : OPENROUTER_TRANSCRIBE_MAX_TOKENS,
      ...(retry ? { reasoning: { exclude: true } } : {}),
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: prompt,
            },
            {
              type: "input_audio",
              input_audio: {
                data: opts.audioBase64,
                format: openRouterAudioFormat(opts.mimeType),
              },
            },
          ],
        },
      ],
  });
  let r = await callChatCompletions(opts.apiKey, body(false), fetchFn, opts.signal);
  if (!("thrown" in r) && r.status === 200 && isNullContent(parseContent(r.data))) {
    r = await callChatCompletions(opts.apiKey, body(true), fetchFn, opts.signal);
  }
  if ("thrown" in r) return { ok: false, rateLimited: false };
  if (r.status !== 200)
    return {
      ok: false,
      rateLimited: r.status === 429,
      status: r.status,
      errorDetail: openRouterErrorDetail(r.data),
    };
  const parsed = parseContent(r.data);
  // Dec 16: null/missing content is a FAILED leg (fall through
  // to Gemini Flash-Lite), never an empty no-speech success.
  if (isNullContent(parsed)) {
    return {
      ok: false,
      rateLimited: false,
      status: r.status,
      errorDetail: `null content (${parsed.contentShape}${parsed.finishReason ? `, finish=${parsed.finishReason}` : ""})`,
      contentShape: parsed.contentShape,
      ...(parsed.rawMessage ? { rawMessage: parsed.rawMessage } : {}),
    };
  }
  // Empty string = no speech in the clip (the prompt's contract) —
  // returned as an empty success, exactly like Whisper's "".
  // contentShape/rawMessage ride along so an empty on real
  // speech is diagnosable (genuinely-empty vs parser-dropped).
  return {
    ok: true,
    text: parsed.text ?? "",
    usage: parseUsage(r.data),
    contentShape: parsed.contentShape,
    ...(parsed.rawMessage ? { rawMessage: parsed.rawMessage } : {}),
  };
}
