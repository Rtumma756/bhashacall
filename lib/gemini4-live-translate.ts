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
  "don't share anything sensitive. If it's busy, Hindi, Telugu, Gujarati and English " +
  "switch to the backup engine automatically; other languages pause and retry.";

export const GEMINI4_ENGINE_LABEL = "Gemini 4 Live Translate (beta)";
export const FALLBACK_ENGINE_LABEL =
  "Backup engine: speculative pipeline (transcribe + translate + voice)";
/** Non-core pair, Gemini 4 down: NO backup was started (it cannot
 * serve the 69), so the label says paused/retrying — never backup. */
export const GEMINI4_PAUSED_LABEL =
  "Translation paused — retrying Gemini Live Translate " +
  "(the backup engine covers Hindi, Telugu, Gujarati and English)";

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
 *
 * Read/text mode never starts one either (H3, QA Dec 12;
 * QUALITY-BAR Translation-11): text-only runs the speculative
 * text pipeline first — an AUDIO-modality Live Translate session
 * would burn audio tokens for voice nobody hears, and its
 * subtitle-final latency is unproven against the text pipeline.
 * Gemini 4 is a VOICE-mode engine (Hear / Take turns) only.
 */
export function shouldUseGemini4(opts: {
  primary: PrimaryEngine;
  sourceLang: Lang | null;
  targetLang: Lang;
  /** Call mode: "call" (original) / "text" (Read) never use it. */
  mode?: string | null;
}): boolean {
  if (opts.primary !== "gemini4") return false;
  if (opts.mode === "text" || opts.mode === "call") return false;
  if (!opts.sourceLang) return false;
  return opts.sourceLang !== opts.targetLang;
}

/* ------------------------------------------------------------------ */
/* Streaming-voice gate (H2) + retry recheck (M2) — pure decisions     */
/* ------------------------------------------------------------------ */

/**
 * May streamed translated voice START playing now? Standing rules
 * (QUALITY-BAR display-first + voice-over-never-over-my-voice):
 * the translated text must already be DISPLAYED (at least the
 * earliest translated chunk is on screen — text is the source of
 * truth, voice follows it), and the pause gate must be open
 * (remote quiet + I am not speaking + no other voice-over
 * sounding). The max-wait escapes mirror the legacy queued
 * voice-over caps exactly: the polite cap still needs my side
 * quiet in 1:1; the absolute ceiling plays anyway so a turn is
 * never held forever. Display-first has NO escape while
 * streaming — a turn whose text never arrives is handed to the
 * legacy turnComplete queue path, never voiced blind mid-stream.
 */
export function streamVoiceGateOpen(opts: {
  translatedTextDisplayed: boolean;
  remotePaused: boolean;
  localSpeaking: boolean;
  otherVoiceOverPlaying?: boolean;
  waitedMs: number;
  maxWaitMs: number | null;
  maxWaitAbsoluteMs: number | null;
  maxWaitNeedsLocalQuiet: boolean;
}): boolean {
  if (!opts.translatedTextDisplayed) return false;
  if (opts.remotePaused && !opts.localSpeaking && !opts.otherVoiceOverPlaying)
    return true;
  const waitedLong =
    opts.maxWaitMs !== null &&
    opts.waitedMs >= opts.maxWaitMs &&
    (!opts.maxWaitNeedsLocalQuiet || !opts.localSpeaking);
  const waitedAbsolute =
    opts.maxWaitAbsoluteMs !== null && opts.waitedMs >= opts.maxWaitAbsoluteMs;
  return waitedLong || waitedAbsolute;
}

/**
 * Bounded-retry pre-emption recheck (M2): 15/30/60 s after a
 * failure the world may have changed. "redispatch" means: rescue
 * open heard turns first, then re-enter through the SAME routing
 * dispatcher as every other start (maybeStartTranslatorFor →
 * startPrimaryFor), which re-derives conference designation,
 * same-language and Read-mode routing — so a retry can never
 * create a duplicate session, double fan-out, or an echo-off
 * same-language session. Anything else is "skip": the fallback
 * (or fan-out/original routing) keeps serving untouched.
 */
export function gemini4RetryAction(opts: {
  peerPresent: boolean;
  tearingDown: boolean;
  inCall: boolean;
  mode: string;
  alreadyGemini4: boolean;
}): "redispatch" | "skip" {
  if (!opts.peerPresent || opts.tearingDown || !opts.inCall) return "skip";
  if (opts.mode === "call") return "skip";
  if (opts.alreadyGemini4) return "skip";
  return "redispatch";
}

/** Prebuilt Gemini Live voices (preset only — voice cloning is
 * parked, user-confirmed Dec 13). One preset per speaker,
 * chosen deterministically from the speaker's peer id, so the
 * same speaker keeps the same translated voice all call and
 * different speakers sound different (1:1 directions differ
 * because each direction's session is keyed by its speaker). */
export const GEMINI4_PRESET_VOICES = [
  "Puck",
  "Charon",
  "Kore",
  "Fenrir",
  "Aoede",
  "Leda",
  "Orus",
  "Zephyr",
] as const;

export function presetVoiceForSpeaker(speakerKey: string): string {
  let hash = 0;
  for (let i = 0; i < speakerKey.length; i++) {
    hash = (hash * 31 + speakerKey.charCodeAt(i)) >>> 0;
  }
  return GEMINI4_PRESET_VOICES[hash % GEMINI4_PRESET_VOICES.length];
}

/** LiveConnectConfig for one (speaker → target language) session.
 * One session per target language per speaker is the conference
 * dedup unit — the page's routing election already guarantees a
 * single designated listener per (speaker, target), so this
 * config is built once per such pair, never per listener. */
export function buildGemini4Config(opts: {
  targetLang: Lang;
  /** Dec 12 hero: full Gemini Live Translate catalogue code
   * (lib/justtalk-languages.ts) when the listener picked one of
   * the 69 non-core languages. Overrides the core-four mapping;
   * `targetLang` still carries the core fallback the rest of the
   * app routes on. Absent = core behaviour, byte-identical. */
  targetLanguageCodeOverride?: string;
  /** BCP-47 transcription hints (speaker candidates / target). */
  sourceLanguageCodes?: string[];
  targetLanguageCode?: string;
  resumptionHandle?: string | null;
  /** Setup-only glossary/register guidance. Kept short: the
   * translate model is not a dialogue model — no persona, no
   * "only speak X" instruction (translationConfig owns that). */
  systemInstruction?: string;
  /** Preset voice for this (speaker → target) session (user
   * Dec 13: "Preset voice is ok" — NO voice cloning). Distinct
   * per speaker so listeners can tell speakers apart; see
   * presetVoiceForSpeaker. Invalid names are omitted (the
   * model mirrors the speaker) rather than failing setup. */
  voiceName?: string;
}): Record<string, unknown> {
  return {
    responseModalities: ["AUDIO"],
    translationConfig: {
      targetLanguageCode: opts.targetLanguageCodeOverride ?? GEMINI4_TARGET_CODE[opts.targetLang],
      echoTargetLanguage: false,
    },
    ...(opts.systemInstruction
      ? { systemInstruction: opts.systemInstruction }
      : {}),
    ...(opts.voiceName &&
    (GEMINI4_PRESET_VOICES as readonly string[]).includes(opts.voiceName)
      ? {
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: opts.voiceName },
            },
          },
        }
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
        prefixPaddingMs: 300, // onset padding retained (QA Dec20: not a latency knob)
        silenceDurationMs: 400, // Dec 20 continuous pickup both directions
      },
    },
  };
}

export const GEMINI4_SYSTEM_INSTRUCTION =
  "Translate meaning, tone and intent faithfully and naturally, " +
  "including mixed-language speech, rendering the whole utterance " +
  "in only the target language and script. Keep names, numbers, " +
  "negation and dates exact. Preserve the speaker's gender and " +
  "person exactly as marked, never default masculine. " +
  "If speech is unclear, translate only what is clear — never " +
  "invent words or names, and add nothing at the end.";

/**
 * Compact glossary into the setup instruction (Dec 13): the
 * participants' names (the words most often mangled across
 * scripts) ride the session setup so the model keeps them
 * exact. Sanitised + capped — names are user input and this
 * string is a model instruction, so only short plain terms
 * pass, never free-form text. Rolling conversation context
 * itself lives in the speculative pipeline (both-sides last-4
 * turns into V4/Groq translate); the streaming model carries
 * its own session context, so names are the missing piece.
 */
export function buildGemini4SystemInstruction(
  glossaryTerms?: string[],
): string {
  const terms = [
    ...new Set(
      (glossaryTerms ?? [])
        .map((t) => t.replace(/[^\p{L}\p{M}\p{N} '\-]/gu, "").trim().slice(0, 40))
        .filter((t) => t.length >= 2 && t.split(" ").length <= 3),
    ),
  ].slice(0, 8);
  if (terms.length === 0) return GEMINI4_SYSTEM_INSTRUCTION;
  return (
    GEMINI4_SYSTEM_INSTRUCTION +
    ` Names in this conversation, keep exact: ${terms.join(", ")}.`
  );
}

/**
 * Barge-in gate (Dec 13): cutting a playing voice-over needs
 * REAL ASR words, not raw VAD energy — a cough, a door, or the
 * voice-over's own echo through the peer's mic all read as loud
 * RMS and used to cut the translation (the bursts shape).
 * Cut only when: playback is interruptible (Hear/Take-turns
 * turns complete by design — overlap rule, text already on
 * screen), something is actually playing, loud speech has
 * sustained, AND heard ASR words arrived after playback
 * started (a new turn's words, not the playing turn's own
 * heard side landing late). The cut itself cancels stale TTS:
 * stopPlayback drops playing + buffered + queued audio.
 */
export function bargeInShouldCut(opts: {
  uninterruptible: boolean;
  playing: boolean;
  loudSustainedMs: number;
  /** Ms since the latest heard ASR words; null = none yet. */
  asrWordsAgeMs: number | null;
  /** Those words arrived after the current playback started. */
  asrWordsAfterPlaybackStart: boolean;
  /** Dec 13 echo-hardening: those words match the text being
   * played (lib/echo-guard) — the voice-over hearing itself
   * through the peer's mic. Echo words never cut playback;
   * genuine overlapping speech (words that are NOT the played
   * text) still does, and its transcript is retained either
   * way (overlap rule). */
  asrWordsAreEcho?: boolean;
}): boolean {
  if (opts.asrWordsAreEcho) return false;
  if (opts.uninterruptible || !opts.playing) return false;
  if (opts.loudSustainedMs < 150) return false;
  if (opts.asrWordsAgeMs === null || opts.asrWordsAgeMs > 2500) return false;
  return opts.asrWordsAfterPlaybackStart;
}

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
  // Dec 20 hardening: a transient upstream 5xx (the Dec 20
  // Gemini leg flapped on repeated 502s) is retryable even
  // when its body says "model unavailable" — the old order
  // classified that wording as a permanent tier refusal and
  // never retried the primary for the rest of the call.
  // Explicit 403/404 below still mean tier refusal.
  if (/\b(500|502|503|504)\b|INTERNAL|UNAVAILABLE/i.test(msg) && !/\b(403|404)\b/.test(msg))
    return "unavailable";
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
  /** Rolling partial heard text (interimInputTranscription) —
   * display while speaking; never a final. Dec 12 STT fix. */
  heardInterimText: string | null;
  translatedText: string | null;
  translatedFinished: boolean;
  translatedInterimText: string | null;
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
    heardInterimText: null,
    translatedText: null,
    translatedFinished: false,
    translatedInterimText: null,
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
    const interimIn = sc.interimInputTranscription as { text?: unknown } | undefined;
    if (interimIn && typeof interimIn.text === "string" && interimIn.text) {
      ev.heardInterimText = interimIn.text;
    }
    const interimOut = sc.interimOutputTranscription as { text?: unknown } | undefined;
    if (interimOut && typeof interimOut.text === "string" && interimOut.text) {
      ev.translatedInterimText = interimOut.text;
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

export type Gemini4Stage =
  | "first-caption"
  | "first-audio"
  | "heard-final"
  | "translated-final";

export const GEMINI4_STAGE_LABELS: Record<Gemini4Stage, string> = {
  // Clock starts at speech onset on this phone where the capture
  // RMS signal can see it (else first heard interim — see page
  // wiring); first-audio includes the playback lead and any
  // display-first/pause-gate wait, because the user hears it then.
  // Dec 13: caption latency is measured SEPARATELY from voice —
  // captions are the fast path (first heard interim on screen),
  // voice follows display-first + pause gate, so one number for
  // both hid which leg was slow.
  "first-caption": "speech onset→first caption on screen (this phone)",
  "first-audio": "speech onset→first translated audio heard (this phone, incl. gate + playback lead)",
  "heard-final": "speech onset→heard final (this phone)",
  "translated-final": "speech onset→translated final (this phone)",
};

/** Latency targets (user-approved Dec 13): captions land in
 * 400–700 ms, translated voice in 800 ms–1.5 s, both from
 * speech onset on the receiving phone. Targets, not claims —
 * the instrumentation above reports measured samples against
 * them; nothing here asserts the targets are met. */
export const GEMINI4_LATENCY_TARGETS_MS = {
  firstCaption: { min: 400, max: 700 },
  firstAudio: { min: 800, max: 1500 },
} as const;

/**
 * Continuous streaming decision (Dec 13, user-approved
 * architecture): may this remote-audio frame flow to the model
 * NOW, must it buffer, or is it dropped?
 *
 * Gemini 4 Live Translate is a streaming speech-to-speech
 * session: frames flow continuously, silence included, even
 * while a translated voice-over is playing on this phone.
 * Buffering overlapping speech until playback drained (the
 * legacy gate) delayed the overlapping turn's captions by the
 * whole voice-over and burst-flushed it through an RMS floor
 * that could shave quiet words — the host-Telugu overlap
 * failure shape. Echo defence for the continuous path is mic
 * echoCancellation + `echoTargetLanguage:false` (the voice-over
 * is target-language; its echo produces no parrot audio) +
 * bleed/dedup guards — not deleting the speaker's speech.
 *
 * Legacy Live keeps the playback gate (buffer, flush after):
 * a dialogue model reads its own echoed voice as an
 * interruption and cuts its reply.
 *
 * Both: the Moderated floor gate drops (explicit take-turns —
 * the waiting side's audio must not be translated), an ended
 * session drops, and no live session buffers (reconnect gap —
 * speech is held, never dropped, up to the buffer cap).
 */
export type LiveInputSendDecision = "send" | "buffer" | "drop";
export function liveInputSendDecision(opts: {
  isGemini4: boolean;
  ended: boolean;
  /** Moderated floor: false = I hold the floor. */
  remoteInputAllowed: boolean;
  /** Moderated close grace has expired (tail no longer admitted). */
  moderatedGraceExpired: boolean;
  /** A voice-over is actually playing on this phone. */
  voiceOverPlaying: boolean;
  /** Echo tail after playback drain is still running. */
  gateTailActive: boolean;
  sessionLive: boolean;
}): LiveInputSendDecision {
  if (opts.ended) return "drop";
  if (!opts.remoteInputAllowed && opts.moderatedGraceExpired) return "drop";
  if (!opts.sessionLive) return "buffer";
  if (opts.isGemini4) return "send";
  if (opts.voiceOverPlaying || opts.gateTailActive) return "buffer";
  return "send";
}

/** Minimum observation span before tokens/min is reported: a
 * 1 s delta extrapolated ×60 wildly overstates burn (QA M5 probe:
 * +8,000 tokens over 1 s read as 480,000/min). Below this span the
 * honest answer is "not enough reported yet" (null). */
export const GEMINI4_TPM_MIN_SPAN_MS = 15_000;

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
 * one call. Samples are wall-clock on this phone from speech
 * onset (capture RMS, where visible) to each stage — labelled as
 * such, never as end-to-end mouth-to-ear. Implausible samples
 * (>60 s, negative) are counted as dropped, not silently
 * averaged in.
 *
 * Usage is PER SESSION (M5): each Live session reports its own
 * cumulative total, and a conference phone can run up to 3 — the
 * call total is the SUM of each session's latest cumulative, and
 * tokens/min is summed per-session deltas over a sane span,
 * never a delta across mixed totals.
 */
export class Gemini4Instrumentation {
  private samples = new Map<string, number[]>();
  private dropped = new Map<string, number>();
  /** Sessions that reached listening (setupComplete) — established,
   * including resumptions. Attempts are counted separately so
   * started/failed never overlap (M5d). */
  sessionsStarted = 0;
  sessionsAttempted = 0;
  sessionsFailed = 0;
  rateLimited = 0;
  goAways = 0;
  resumptions = 0;
  /** Held remote input lost at the buffer cap (ms) and rescued
   * into the fallback on failure (ms) — M7: never silent. */
  heldInputLostMs = 0;
  heldInputRescuedMs = 0;
  private usageBySession = new Map<
    string,
    { latest: number; events: Array<{ at: number; total: number }> }
  >();

  /** Sum of every session's latest cumulative total (null until
   * the server reports any — never estimated). */
  get totalTokensReported(): number | null {
    if (this.usageBySession.size === 0) return null;
    let sum = 0;
    for (const s of this.usageBySession.values()) sum += s.latest;
    return sum;
  }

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

  recordUsage(
    totalTokens: number | null,
    atMs: number = Date.now(),
    sessionKey: string = "default",
  ): void {
    if (totalTokens === null || !Number.isFinite(totalTokens)) return;
    let s = this.usageBySession.get(sessionKey);
    if (!s) {
      s = { latest: totalTokens, events: [] };
      this.usageBySession.set(sessionKey, s);
    }
    // A cumulative total going DOWN is a new counting epoch
    // (resumption reset): re-baseline this session instead of
    // producing a negative/mixed delta. The pre-reset latest is
    // folded into a retired bucket so the call total stays
    // cumulative and never drops.
    if (totalTokens < s.latest) {
      const retiredKey = `${sessionKey}#retired-${atMs}`;
      this.usageBySession.set(retiredKey, { latest: s.latest, events: [] });
      s = { latest: totalTokens, events: [] };
      this.usageBySession.set(sessionKey, s);
    }
    s.latest = totalTokens;
    s.events.push({ at: atMs, total: totalTokens });
    if (s.events.length > 500) s.events.shift();
  }

  /** Observed tokens/min: per-session deltas inside the trailing
   * 60 s, summed, over the longest per-session span. Null until
   * some session has reported across at least
   * GEMINI4_TPM_MIN_SPAN_MS — short-span extrapolation is how a
   * 1 s burst read as 480,000/min (QA M5). Never fabricated. */
  observedTokensPerMinute(nowMs: number = Date.now()): number | null {
    let deltaSum = 0;
    let spanMax = 0;
    for (const s of this.usageBySession.values()) {
      const evs = s.events.filter((e) => nowMs - e.at <= 60_000 && e.at <= nowMs);
      if (evs.length < 2) continue;
      const delta = evs[evs.length - 1].total - evs[0].total;
      const span = evs[evs.length - 1].at - evs[0].at;
      if (delta < 0 || span <= 0) continue;
      deltaSum += delta;
      spanMax = Math.max(spanMax, span);
    }
    if (spanMax < GEMINI4_TPM_MIN_SPAN_MS) return null;
    return Math.round((deltaSum / spanMax) * 60_000);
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
      sessionsAttempted: this.sessionsAttempted,
      sessionsFailed: this.sessionsFailed,
      rateLimited: this.rateLimited,
      goAways: this.goAways,
      resumptions: this.resumptions,
      heldInputLostMs: this.heldInputLostMs,
      heldInputRescuedMs: this.heldInputRescuedMs,
      usageSessions: this.usageBySession.size,
      totalTokensReported: this.totalTokensReported,
      observedTokensPerMinute: this.observedTokensPerMinute(nowMs),
      latency: this.summary(),
    };
  }
}

/* ------------------------------------------------------------------ */
/* Flap-aware retry budget (Dec 20 hardening)                          */
/* ------------------------------------------------------------------ */

/** A primary session must stay healthy this long before its
 * retry budget refills. Dec 20: the Gemini leg flapped on
 * repeated upstream 502s while the Groq/V4 fallback held —
 * but the page reset the retry counter on EVERY "listening",
 * so establish→die→retry(15 s)→establish→die looped forever,
 * each retry pre-empting the working fallback and opening a
 * dropped-turn gap. A brief establishment is not recovery. */
export const SUSTAINED_HEALTHY_MS = 60_000;

/**
 * Effective retry count at failure time: refilled (0) only
 * when the session that just died had been continuously
 * listening for SUSTAINED_HEALTHY_MS; otherwise the spent
 * budget carries, so fallbackDecision exhausts after
 * GEMINI4_RETRY_MAX flaps and the fallback stays primary.
 * Unknown listening start (null) never refills.
 */
export function retryCountAfterFailure(
  spentRetries: number,
  listeningSinceMs: number | null,
  nowMs: number,
): number {
  const spent = Number.isFinite(spentRetries) && spentRetries > 0 ? Math.floor(spentRetries) : 0;
  if (listeningSinceMs === null || !Number.isFinite(listeningSinceMs)) return spent;
  const healthyMs = nowMs - listeningSinceMs;
  return healthyMs >= SUSTAINED_HEALTHY_MS ? 0 : spent;
}
