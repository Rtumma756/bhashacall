/**
 * Gemini 4 Live Translate (Dec 12, 2026) — pure core for the new
 * PRIMARY speech-to-speech engine (`gemini-4-live-translate` via
 * the Gemini Live API WebSocket).
 *
 * This module is deliberately pure (no DOM, no env, no SDK): the
 * session mechanics (capture, playback queue, barge-in, resumption,
 * GoAway) live in lib/call-live.ts, which this engine reuses; the
 * page wiring (fallback to the speculative V4 pipeline, conference
 * fan-out, labels) lives in app/page.tsx. Everything here is
 * unit-testable with a mocked transport
 * (tests/unit/gemini4-live-translate.test.mjs) — no provider calls,
 * no quota burn.
 *
 * Model facts (Google Live API docs / gemini-skills, read Dec 12):
 *  - `gemini-4-live-translate`: audio in (16 kHz PCM), translated
 *    audio out (24 kHz PCM) + input/output transcriptions
 *    (subtitles of both sides), 70+ languages.
 *  - Config: `translationConfig { targetLanguageCode,
 *    echoTargetLanguage }` (SDK LiveConnectConfig field; raw WS
 *    puts it inside generationConfig). `echoTargetLanguage:false`
 *    = same-language speech produces no parrot audio.
 *  - No tools / thinking / text input. Optional setup-time
 *    system_instruction (glossary/register) and preset voice via
 *    speech_config; omitting speech_config mirrors the speaker.
 *  - Connection lifetime ~10 min: GoAway + session resumption
 *    handle; audio session cap 15 min without compression.
 *  - v1beta required (Live API + ephemeral tokens).
 *  - Free tier: ~20k tokens/min (task brief). Free-tier content
 *    may be used by Google to improve its products — disclosed
 *    in-app (GEMINI4_DISCLOSURE below), never hidden.
 *
 * Honesty rules: no latency claim is made here. The tracker below
 * only reports measured samples; vendor "under 2 s" figures are
 * never presented as ours.
 */
import type { Lang } from "./peer";

export const GEMINI4_MODEL = "gemini-4-live-translate";
export const GEMINI4_TOKEN_ROUTE = "/api/gemini4-live-token";
/** Free-tier budget from the brief — a planning figure, not a
 * measured limit for this key. */
export const GEMINI4_FREE_TIER_TPM = 20_000;

/** In-app disclosure (home + call screen). Plain words, always
 * visible while this engine can run — free-tier data use is the
 * price of free, and the user must see it before speaking. */
export const GEMINI4_DISCLOSURE =
  "Beta: translation runs on Gemini 4 Live Translate (Google free tier). " +
  "On the free tier Google may use call content to improve its products — " +
  "don't share anything sensitive. If it's busy, JusTalk switches to the backup engine automatically.";

export const GEMINI4_ENGINE_LABEL = "Gemini 4 Live Translate (beta)";
export const FALLBACK_ENGINE_LABEL =
  "Backup engine: speculative pipeline (transcribe + translate + voice)";

/** Target language codes for translationConfig. Docs examples use
 * plain BCP-47 primary codes ("es", "fr"); the four app languages
 * map 1:1. (Transcription hints keep the regional hi-IN etc.) */
export const GEMINI4_TARGET_CODE: Record<Lang, string> = {
  hi: "hi",
  te: "te",
  gu: "gu",
  en: "en",
};

export type PrimaryEngine = "gemini4" | "speculative";

/**
 * Engine selection. Gemini 4 is primary by default (Dec 12
 * approval). An explicit `?engine=v4|v5|speculative` (the old
 * V4/V5 flag values, or the plain word) keeps the speculative
 * pipeline primary — that is also how the V5-phase3 spec and any
 * A/B phone test pin the old engine. `?engine=gemini4` forces the
 * new primary. A stored preference under the NEW key
 * `justalk-primary-engine` is honoured second; the legacy
 * `justalk-engine=v4|v5` preference is NOT read here (its default
 * was v4, so reading it would silently disable the new primary
 * for everyone who ever stored it).
 */
export function resolvePrimaryEngine(
  searchParams?: string | null,
  stored?: string | null,
): PrimaryEngine {
  if (searchParams) {
    try {
      const v = new URLSearchParams(searchParams).get("engine");
      if (v === "gemini4") return "gemini4";
      if (v === "v4" || v === "v5" || v === "speculative") return "speculative";
    } catch {
      /* malformed query — fall through */
    }
  }
  if (stored === "gemini4" || stored === "speculative") return stored;
  return "gemini4";
}

export function readPrimaryEngine(): PrimaryEngine {
  if (typeof window === "undefined") return "gemini4";
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem("justalk-primary-engine");
  } catch {
    stored = null;
  }
  return resolvePrimaryEngine(window.location.search, stored);
}

/**
 * Same-language pairs never start a Live Translate session:
 * echoTargetLanguage:false would produce no audio and no
 * translation — the speculative pipeline's heard-only path (and,
 * in conference, hearing the original) is the correct behaviour.
 */
export function shouldUseGemini4(opts: {
  primary: PrimaryEngine;
  sourceLang: Lang | null;
  targetLang: Lang;
}): boolean {
  if (opts.primary !== "gemini4") return false;
  if (!opts.sourceLang) return false;
  return opts.sourceLang !== opts.targetLang;
}

/** LiveConnectConfig for one (speaker → target language) session.
 * One session per target language per speaker is the conference
 * dedup unit — the page's routing election already guarantees a
 * single designated listener per (speaker, target), so this
 * config is built once per such pair, never per listener. */
export function buildGemini4Config(opts: {
  targetLang: Lang;
  /** BCP-47 transcription hints (speaker candidates / target). */
  sourceLanguageCodes?: string[];
  targetLanguageCode?: string;
  resumptionHandle?: string | null;
  /** Setup-only glossary/register guidance. Kept short: the
   * translate model is not a dialogue model — no persona, no
   * "only speak X" instruction (translationConfig owns that). */
  systemInstruction?: string;
}): Record<string, unknown> {
  return {
    responseModalities: ["AUDIO"],
    translationConfig: {
      targetLanguageCode: GEMINI4_TARGET_CODE[opts.targetLang],
      echoTargetLanguage: false,
    },
    ...(opts.systemInstruction
      ? { systemInstruction: opts.systemInstruction }
      : {}),
    sessionResumption: opts.resumptionHandle
      ? { handle: opts.resumptionHandle }
      : {},
    inputAudioTranscription:
      opts.sourceLanguageCodes && opts.sourceLanguageCodes.length > 0
        ? { languageCodes: [...opts.sourceLanguageCodes] }
        : {},
    outputAudioTranscription: opts.targetLanguageCode
      ? { languageCodes: [opts.targetLanguageCode] }
      : {},
    realtimeInputConfig: {
      automaticActivityDetection: {
        startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
        prefixPaddingMs: 100,
        silenceDurationMs: 350,
      },
    },
  };
}

export const GEMINI4_SYSTEM_INSTRUCTION =
  "Translate meaning, tone and intent faithfully and naturally, " +
  "including mixed-language speech. Keep names, numbers and dates exact. " +
  "If speech is unclear, translate only what is clear — never invent words.";

/* ------------------------------------------------------------------ */
/* Failure classification + fallback decision                          */
/* ------------------------------------------------------------------ */

export type Gemini4FailureKind =
  | "no-key"
  | "rate-limited"
  | "unavailable"
  | "unsupported"
  | "session-unavailable"
  | "model-unavailable";

export interface FallbackDecision {
  /** Always true today: every Gemini 4 failure falls back to the
   * speculative pipeline immediately — a dropped call is never
   * the price of a failed primary. */
  fallbackNow: true;
  /** Retry Gemini 4 later (pre-empting the fallback) or stay on
   * the fallback for the rest of the call. No-key / unsupported /
   * model-unavailable cannot be fixed by retrying inside a call. */
  retryGemini4: boolean;
  /** Backoff before that retry (rate limits need real time). */
  retryDelayMs: number;
}

export const GEMINI4_RETRY_MAX = 3;
export const GEMINI4_RETRY_DELAYS_MS = [15_000, 30_000, 60_000];

export function fallbackDecision(
  kind: Gemini4FailureKind,
  attempt: number,
): FallbackDecision {
  const retryable =
    (kind === "rate-limited" ||
      kind === "unavailable" ||
      kind === "session-unavailable") &&
    attempt < GEMINI4_RETRY_MAX;
  const idx = Math.min(Math.max(attempt, 0), GEMINI4_RETRY_DELAYS_MS.length - 1);
  return {
    fallbackNow: true,
    retryGemini4: retryable,
    retryDelayMs: retryable ? GEMINI4_RETRY_DELAYS_MS[idx] : 0,
  };
}

/** Classify an upstream error message (setup refusal, socket
 * close reason) without ever echoing it into the UI verbatim.
 * Model-not-found / permission shapes are `model-unavailable`:
 * the honest "not on this key/tier" bucket — fallback stays
 * primary and the label says so. */
export function classifyGemini4Error(e: unknown): Gemini4FailureKind {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  if (/429|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(msg)) return "rate-limited";
  // Session-expiry first: "session not found" contains "not
  // found" but is a dead resumption handle, not a tier refusal.
  if (/1008|session not found|session expired/i.test(msg))
    return "session-unavailable";
  if (
    /model.*(not found|unavailable|not supported)|NOT_FOUND|404|permission|PERMISSION_DENIED|403|unsupported model/i.test(
      msg,
    )
  )
    return "model-unavailable";
  return "unavailable";
}

/* ------------------------------------------------------------------ */
/* Server-message parsing (mocked-transport tests drive this)          */
/* ------------------------------------------------------------------ */

export interface Gemini4ServerEvent {
  setupComplete: boolean;
  heardText: string | null;
  heardFinished: boolean;
  translatedText: string | null;
  translatedFinished: boolean;
  audioChunks: string[];
  turnComplete: boolean;
  interrupted: boolean;
  goAway: boolean;
  resumptionHandle: string | null;
  usage: { totalTokens: number | null; promptTokens: number | null; responseTokens: number | null } | null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Parse one LiveServerMessage-shaped object. Defensive: unknown
 * shapes yield an empty event, never a throw — a malformed server
 * frame must not kill a call. All parts are processed (audio +
 * transcription can ride the same event). */
export function parseGemini4Message(msg: unknown): Gemini4ServerEvent {
  const ev: Gemini4ServerEvent = {
    setupComplete: false,
    heardText: null,
    heardFinished: false,
    translatedText: null,
    translatedFinished: false,
    audioChunks: [],
    turnComplete: false,
    interrupted: false,
    goAway: false,
    resumptionHandle: null,
    usage: null,
  };
  if (!msg || typeof msg !== "object") return ev;
  const m = msg as Record<string, unknown>;
  ev.setupComplete = Boolean(m.setupComplete);
  ev.goAway = Boolean(m.goAway);
  const res = m.sessionResumptionUpdate as { newHandle?: unknown } | undefined;
  if (res && typeof res.newHandle === "string" && res.newHandle)
    ev.resumptionHandle = res.newHandle;
  const usage = m.usageMetadata as Record<string, unknown> | undefined;
  if (usage && typeof usage === "object") {
    ev.usage = {
      totalTokens: num(usage.totalTokenCount),
      promptTokens: num(usage.promptTokenCount),
      responseTokens: num(usage.responseTokenCount),
    };
  }
  const sc = m.serverContent as Record<string, unknown> | undefined;
  if (sc && typeof sc === "object") {
    const input = sc.inputTranscription as { text?: unknown; finished?: unknown } | undefined;
    if (input && typeof input.text === "string" && input.text) {
      ev.heardText = input.text;
      ev.heardFinished = input.finished === true;
    }
    const output = sc.outputTranscription as { text?: unknown; finished?: unknown } | undefined;
    if (output && typeof output.text === "string" && output.text) {
      ev.translatedText = output.text;
      ev.translatedFinished = output.finished === true;
    }
    const parts = (sc.modelTurn as { parts?: unknown } | undefined)?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const inline = (part as { inlineData?: { data?: unknown; mimeType?: unknown } })
          ?.inlineData;
        if (
          inline &&
          typeof inline.data === "string" &&
          inline.data &&
          String(inline.mimeType ?? "").startsWith("audio/")
        ) {
          ev.audioChunks.push(inline.data);
        }
      }
    }
    ev.turnComplete = sc.turnComplete === true;
    ev.interrupted = sc.interrupted === true;
  }
  return ev;
}

/* ------------------------------------------------------------------ */
/* Latency + quota instrumentation (measured only, honest labels)      */
/* ------------------------------------------------------------------ */

export type Gemini4Stage = "first-audio" | "heard-final" | "translated-final";

export const GEMINI4_STAGE_LABELS: Record<Gemini4Stage, string> = {
  "first-audio": "speech→first translated audio (this phone)",
  "heard-final": "speech→heard final (this phone)",
  "translated-final": "speech→translated final (this phone)",
};

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

/**
 * Per (source→target) pair latency samples + quota accounting for
 * one call. Samples are wall-clock on this phone from first heard
 * interim of a turn to each stage — labelled as such, never as
 * end-to-end mouth-to-ear. Implausible samples (>60 s, negative)
 * are counted as dropped, not silently averaged in.
 */
export class Gemini4Instrumentation {
  private samples = new Map<string, number[]>();
  private dropped = new Map<string, number>();
  sessionsStarted = 0;
  sessionsFailed = 0;
  rateLimited = 0;
  goAways = 0;
  resumptions = 0;
  /** Cumulative usageMetadata totals as reported by the server
   * (null until the server reports any — never estimated). */
  totalTokensReported: number | null = null;
  private usageEvents: Array<{ at: number; total: number }> = [];

  record(pair: string, stage: Gemini4Stage, ms: number): void {
    const key = `${pair}:${stage}`;
    if (!Number.isFinite(ms) || ms < 0 || ms > 60_000) {
      this.dropped.set(key, (this.dropped.get(key) ?? 0) + 1);
      return;
    }
    const list = this.samples.get(key) ?? [];
    list.push(Math.round(ms));
    if (list.length > 200) list.shift();
    this.samples.set(key, list);
  }

  recordUsage(totalTokens: number | null, atMs: number = Date.now()): void {
    if (totalTokens === null) return;
    this.totalTokensReported = totalTokens;
    this.usageEvents.push({ at: atMs, total: totalTokens });
    if (this.usageEvents.length > 500) this.usageEvents.shift();
  }

  /** Observed tokens/min over the trailing 60 s, from server
   * usageMetadata deltas only. Null when the server has not
   * reported enough to compute it — never fabricated. */
  observedTokensPerMinute(nowMs: number = Date.now()): number | null {
    const evs = this.usageEvents.filter((e) => nowMs - e.at <= 60_000);
    if (evs.length < 2) return null;
    const delta = evs[evs.length - 1].total - evs[0].total;
    const spanMs = evs[evs.length - 1].at - evs[0].at;
    if (spanMs <= 0 || delta < 0) return null;
    return Math.round((delta / spanMs) * 60_000);
  }

  summary(): Record<
    string,
    { p50: number; p95: number; count: number; dropped: number }
  > {
    const out: Record<string, { p50: number; p95: number; count: number; dropped: number }> = {};
    for (const [key, list] of this.samples) {
      const sorted = [...list].sort((a, b) => a - b);
      out[key] = {
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        count: sorted.length,
        dropped: this.dropped.get(key) ?? 0,
      };
    }
    return out;
  }

  snapshot(nowMs: number = Date.now()): Record<string, unknown> {
    return {
      sessionsStarted: this.sessionsStarted,
      sessionsFailed: this.sessionsFailed,
      rateLimited: this.rateLimited,
      goAways: this.goAways,
      resumptions: this.resumptions,
      totalTokensReported: this.totalTokensReported,
      observedTokensPerMinute: this.observedTokensPerMinute(nowMs),
      latency: this.summary(),
    };
  }
}
