/**
 * v4-trial.ts — JusTalk V4 trial helpers (Dec 8, 2026, branch
 * justalk-v4-trial ONLY — never merge to main without a trial
 * verdict). Pure helpers for the /api/v4-trial/* probe routes:
 * direct-Gemini translate with an explicit model (Arm A uses
 * gemini-3.5-flash — re-pointed Dec 8; gemini-2.5-flash was
 * retired by Google for this key), Groq openai/gpt-oss-120b
 * translate (Arm B — re-pointed Dec 8; llama-3.3-70b-versatile
 * was decommissioned by Groq), and a minimal WAV parser for
 * the Gemini Transcribe Live route (the Live API takes 16-bit
 * PCM; the bench harness converts bench audio to 16 kHz mono
 * WAV with ffmpeg on the VM, so the serverless route never
 * needs an audio decoder).
 *
 * No key material is ever logged or returned. Callers pass keys
 * read from process.env inside the routes only.
 */

import { createSseDeltaParser, isReasoningEffortRejection } from "./v5-latency";

export const GEMINI_API_BASE =
  "https://generativelanguage.googleapis.com/v1beta/models";
export const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
/** Arm B model — re-pointed Dec 8, 2026 (llama-3.3-70b-versatile
 * decommissioned; Groq 404). gpt-oss-120b is already proven in
 * the production chain via Groq (lib/translate-chain.ts). */
export const GROQ_LLAMA_MODEL = "openai/gpt-oss-120b";
/** Arm A model (V4-ENGINE-DECISION.md) — re-pointed Dec 8, 2026
 * (gemini-2.5-flash retired for this key; Google 404). Verified
 * Dec 8 against Google's docs: `gemini-3.5-flash` is GA, Model
 * ID `gemini-3.5-flash`, GenerateContent API supported at
 * v1beta/models/gemini-3.5-flash:generateContent. */
export const GEMINI_FLASH_MODEL = "gemini-3.5-flash";

export type TrialLlmResult =
  | { ok: true; text: string; usage?: { promptTokens?: number; completionTokens?: number } }
  | { ok: false; rateLimited: boolean; status?: number; errorDetail?: string };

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

function parseChatContent(data: unknown): string | null {
  const content =
    data && typeof data === "object" && "choices" in data
      ? (data as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message
          ?.content
      : undefined;
  if (typeof content === "string") {
    const text = content.trim();
    return text || null;
  }
  // Same class as lib/openrouter-client.ts parseContent (Dec 8):
  // a reasoning model may return content as an array of parts;
  // join the text parts instead of dropping the answer.
  if (Array.isArray(content)) {
    const joined = content
      .filter(
        (p): p is { text: string } =>
          !!p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string",
      )
      .map((p) => p.text)
      .join("")
      .trim();
    return joined || null;
  }
  return null;
}

function parseUsage(data: unknown): { promptTokens?: number; completionTokens?: number } | undefined {
  if (!data || typeof data !== "object" || !("usage" in data)) return undefined;
  const u = (data as { usage?: Record<string, unknown> }).usage;
  if (!u || typeof u !== "object") return undefined;
  const out: { promptTokens?: number; completionTokens?: number } = {};
  if (typeof u.prompt_tokens === "number") out.promptTokens = u.prompt_tokens;
  if (typeof u.completion_tokens === "number") out.completionTokens = u.completion_tokens;
  // Gemini REST uses promptTokenCount / candidatesTokenCount.
  if (typeof u.promptTokenCount === "number") out.promptTokens = u.promptTokenCount;
  if (typeof u.candidatesTokenCount === "number") out.completionTokens = u.candidatesTokenCount;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Short, key-free error detail from an upstream JSON body. */
function errorDetail(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const err = (data as { error?: unknown }).error;
  if (typeof err === "string") return err.slice(0, 300);
  if (err && typeof err === "object") {
    const m = (err as { message?: unknown }).message;
    const s = (err as { status?: unknown }).status;
    const parts = [
      typeof s === "string" ? s : "",
      typeof m === "string" ? m : "",
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(": ").slice(0, 300) : undefined;
  }
  return undefined;
}

/**
 * Direct Gemini text -> text with an explicit model (Arm A:
 * gemini-3.5-flash, re-pointed Dec 8 — 2.5-flash retired).
 * Same meaning-first, output-only prompt contract as the
 * production chain.
 */
export async function geminiTranslateWithModel(opts: {
  apiKey: string;
  model: string;
  systemPrompt: string;
  userText: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<TrialLlmResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(`${GEMINI_API_BASE}/${opts.model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": opts.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: opts.systemPrompt }] },
        contents: [{ parts: [{ text: opts.userText }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 1024 },
      }),
      signal: opts.signal,
    });
  } catch {
    return { ok: false, rateLimited: false };
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON upstream body is a failure */
  }
  if (res.status !== 200) {
    return {
      ok: false,
      rateLimited: res.status === 429,
      status: res.status,
      errorDetail: errorDetail(data),
    };
  }
  const text = parseGeminiText(data);
  if (!text) return { ok: false, rateLimited: false, status: res.status };
  return { ok: true, text, usage: parseUsage(data) };
}

/**
 * Groq text -> text via openai/gpt-oss-120b (Arm B, re-pointed
 * Dec 8 — llama-3.3-70b-versatile decommissioned). Same prompt
 * contract as Arm A so the arms are comparable. Budget 512
 * max_completion_tokens matches the production chain's proven
 * Groq leg (lib/translate-chain.ts); gpt-oss reasoning tokens
 * share the budget, as they do there.
 */
export async function groqTranslateLlama(opts: {
  apiKey: string;
  systemPrompt: string;
  userText: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<TrialLlmResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  // Dec 11 latency-first: gpt-oss is a reasoning model and the
  // default reasoning_effort (medium) spends tokens — and wall
  // time — thinking before it translates a phone-call sentence.
  // reasoning_effort "low" (Groq's documented values for gpt-oss:
  // low | medium | high) is the latency setting. Guard: if the
  // upstream ever 400s on the parameter, retry once WITHOUT it
  // (still Groq, still fastest) before the chain falls through
  // to OpenRouter — a parameter rejection must never cost the
  // turn its primary leg.
  for (const withEffort of [true, false]) {
    let res: Response;
    try {
      res = await fetchFn(GROQ_CHAT_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: GROQ_LLAMA_MODEL,
          temperature: 0.2,
          max_completion_tokens: 512,
          ...(withEffort ? { reasoning_effort: "low" } : {}),
          messages: [
            { role: "system", content: opts.systemPrompt },
            { role: "user", content: opts.userText },
          ],
        }),
        signal: opts.signal,
      });
    } catch {
      return { ok: false, rateLimited: false };
    }
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      /* non-JSON upstream body is a failure */
    }
    // D7: retry sans param ONLY when the 400 names it — any
    // other 400 would fail identically and double the leg cost.
    if (withEffort && isReasoningEffortRejection(res.status, data)) continue;
    if (res.status !== 200) {
      return {
        ok: false,
        rateLimited: res.status === 429,
        status: res.status,
        errorDetail: errorDetail(data),
      };
    }
    const text = parseChatContent(data);
    if (!text) return { ok: false, rateLimited: false, status: res.status };
    return { ok: true, text, usage: parseUsage(data) };
  }
  return { ok: false, rateLimited: false };
}

/**
 * Streaming variant (Dec 11 latency-first): same model/prompt,
 * `stream: true` + reasoning_effort "low", deltas delivered via
 * onDelta as they arrive so the client can show (and start
 * speaking) the translation while it generates. Returns the
 * assembled text. A 400 before any delta retries once without
 * reasoning_effort; any other failure returns ok:false and the
 * caller falls through the chain (emitting a reset first if
 * deltas already went out).
 */
export async function groqTranslateLlamaStream(opts: {
  apiKey: string;
  systemPrompt: string;
  userText: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  onDelta: (text: string) => void;
}): Promise<TrialLlmResult & { deltas: number }> {
  const fetchFn = opts.fetchFn ?? fetch;
  for (const withEffort of [true, false]) {
    let res: Response;
    try {
      res = await fetchFn(GROQ_CHAT_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: GROQ_LLAMA_MODEL,
          temperature: 0.2,
          max_completion_tokens: 512,
          stream: true,
          ...(withEffort ? { reasoning_effort: "low" } : {}),
          messages: [
            { role: "system", content: opts.systemPrompt },
            { role: "user", content: opts.userText },
          ],
        }),
        signal: opts.signal,
      });
    } catch {
      return { ok: false, rateLimited: false, deltas: 0 };
    }
    if (res.status === 400 && withEffort) {
      // D7: distinguishable param rejection only (see above).
      let errBody = "";
      try {
        errBody = await res.text();
      } catch {
        /* unreadable body = not distinguishable = no retry */
      }
      if (isReasoningEffortRejection(res.status, errBody)) continue;
      return { ok: false, rateLimited: false, status: res.status, deltas: 0 };
    }
    if (res.status !== 200 || !res.body) {
      return { ok: false, rateLimited: res.status === 429, status: res.status, deltas: 0 };
    }
    const parser = createSseDeltaParser();
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    let assembled = "";
    let deltas = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const delta of parser.push(decoder.decode(value, { stream: true }))) {
          assembled += delta;
          deltas += 1;
          opts.onDelta(delta);
        }
      }
      // D7: final SSE line without trailing newline.
      for (const delta of parser.push(decoder.decode())) {
        assembled += delta;
        deltas += 1;
        opts.onDelta(delta);
      }
      for (const delta of parser.flush()) {
        assembled += delta;
        deltas += 1;
        opts.onDelta(delta);
      }
    } catch {
      // Mid-stream abort/failure: report what went out so the
      // caller can reset + fall through.
      return { ok: false, rateLimited: false, deltas };
    }
    const text = assembled.trim();
    if (!text) return { ok: false, rateLimited: false, status: res.status, deltas };
    return { ok: true, text, deltas };
  }
  return { ok: false, rateLimited: false, deltas: 0 };
}

/**
 * Minimal WAV parser: 16-bit PCM mono (the bench harness
 * produces exactly this with ffmpeg: -ar 16000 -ac 1 -sample_fmt
 * s16). Returns null on anything else — the route 400s instead
 * of guessing. No decoder, no native deps.
 */
export function parseWavPcm16(buf: Buffer): { samples: Int16Array; sampleRate: number } | null {
  if (buf.length < 44) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }
  let offset = 12;
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataLen = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      if (size < 16 || offset + 8 + size > buf.length) return null;
      audioFormat = buf.readUInt16LE(offset + 8);
      numChannels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (id === "data") {
      dataStart = offset + 8;
      dataLen = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (audioFormat !== 1 || numChannels !== 1 || bitsPerSample !== 16) return null;
  if (dataStart < 0 || dataStart + dataLen > buf.length) return null;
  const count = Math.floor(dataLen / 2);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) samples[i] = buf.readInt16LE(dataStart + i * 2);
  return { samples, sampleRate };
}
