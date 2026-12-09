/**
 * v4-routing.ts — JusTalk V4 (Dec 8, 2026, branch
 * justalk-v4-trial ONLY). Per-language STT routing, the silence
 * gate, and te/gu disagreement resolution — the pure decisions
 * of the V4 engine (V4-ENGINE-DECISION.md §16.7).
 *
 * Measured basis (V4-TRIAL-REPORT §16, first real te/gu numbers):
 * - Live (gemini-3.5-transcribe-live): hi 0.166 / en 0.063 / gu
 *   0.184 ex-artefact — PASS; te 0.445 — FAIL (one genuine garble
 *   with a Kannada script-switch, te-03, plus the te-02 reference
 *   artefact). Pinning does not rescue it (0.433).
 * - OpenRouter (gemini-3.5-flash via OpenRouter): te 0.287 raw /
 *   0.193 ex-te-02, gu 0.127 — the only leg under the te bar, and
 *   it never switched scripts on any te/gu row. Cost: 4.2 s median
 *   roundtrip for te turns (file leg, not streaming).
 * - OpenRouter HALLUCINATES on pure silence (Telugu/Hindi text on
 *   2 s digital silence); Live returns "" honestly. A silence gate
 *   must sit in front of OpenRouter: silent/low-energy turns are
 *   never sent to it, and a hallucinated "Hello" or stray-language
 *   text is never surfaced as a real turn.
 * - Groq Whisper cannot do te/gu at all and must never be the
 *   te/gu fallback (hi/en confirmatory only).
 *
 * Pure: no Next.js, no env reads, no DOM — unit-tested in node
 * (tests/unit/v4-engine.test.mjs).
 */
import type { Lang } from "./peer";
import { sameTurnText } from "./v4-normalize";

/** Which STT leg served a turn — the pill names it (QUALITY-BAR
 * item 28), so a later UAT can see which path is active. */
export type V4SttLeg = "live" | "live-chunk" | "openrouter" | "groq-whisper";

/** Human label for the pill ("Listening via …"). */
export const V4_STT_LEG_LABEL: Record<V4SttLeg, string> = {
  live: "Transcribe Live",
  "live-chunk": "Transcribe Live (chunked)",
  openrouter: "OpenRouter",
  "groq-whisper": "Groq Whisper",
};

/**
 * Per-language routing (§16.7). Live streams first-pass partials
 * for every language (fast, visible); the authoritative final is:
 * - hi/en/gu: the Live final. OpenRouter confirms te/gu turns
 *   (corrects where they disagree); for hi/en it is the fallback
 *   only, when Live produced no final.
 * - te: OpenRouter is the PRIMARY — the Live first-pass is shown
 *   as interim, but the turn's final is OpenRouter's; where they
 *   disagree, OpenRouter wins. Live is NEVER the sole te leg.
 * - Groq Whisper: delayed confirmatory for hi/en only. It cannot
 *   do te/gu at all — the routing never selects it there, not even
 *   as a last resort (a te/gu turn with no Live/OpenRouter text
 *   fails honestly instead of transcribing garbage).
 */
export interface V4SttRoute {
  /** Streaming first-pass leg (always Live — partials fast). */
  streaming: "live";
  /** Authoritative final leg for this language. */
  primary: V4SttLeg;
  /** Confirmatory leg: runs after the primary final and may
   * correct it (te/gu), or only when the primary produced no
   * final (hi/en). */
  confirmatory: V4SttLeg | null;
  /** Delayed confirmatory (diag only, never re-translates). */
  delayedConfirmatory: V4SttLeg | null;
}

export function routeSttLegs(sourceLang: Lang): V4SttRoute {
  if (sourceLang === "te") {
    return {
      streaming: "live",
      primary: "openrouter",
      confirmatory: "openrouter",
      delayedConfirmatory: null,
    };
  }
  if (sourceLang === "gu") {
    return {
      streaming: "live",
      primary: "live",
      confirmatory: "openrouter",
      delayedConfirmatory: null,
    };
  }
  return {
    streaming: "live",
    primary: "live",
    confirmatory: null,
    delayedConfirmatory: "groq-whisper",
  };
}

/** RMS below this is silence — the same threshold as the page's
 * remote meter and the Groq session (GROQ_SILENCE_RMS). */
export const V4_SILENCE_RMS = 0.02;

/**
 * Dec 9 (V5 seamless fix) — speaker-bleed band. Both phones in
 * one room put the other speaker's voice on each mic at far
 * below normal speech level: the Dec 9 phone test's bleed turns
 * measured rms 0.001–0.019, below the 0.02 silence gate, while
 * normal speech clears it. A segment whose detected language is
 * the OTHER peer's language AND whose rms sits in this band is
 * bleed, not the speaker's words. The lower bound excludes
 * digital silence (rms ~0), which is no-speech, not bleed.
 */
export const V4_BLEED_RMS_MIN = 0.001;
export const V4_BLEED_RMS_MAX = 0.019;

/**
 * Bleed test: detected language is the other peer's language
 * (the translation target — my language, heard on the peer's
 * mic) and the turn's energy is in the bleed band. Genuine
 * code-switching by the speaker at normal level (rms >= 0.02)
 * is NOT bleed and passes through.
 */
export function isBleedSegment(opts: {
  detectedLang: Lang | null;
  otherLang: Lang;
  turnRms: number;
}): boolean {
  if (!opts.detectedLang) return false;
  if (opts.detectedLang !== opts.otherLang) return false;
  return opts.turnRms >= V4_BLEED_RMS_MIN && opts.turnRms <= V4_BLEED_RMS_MAX;
}

/**
 * Dec 9 (V5 seamless fix) — all-STT-legs-502 backoff. When every
 * chunked STT leg answers HTTP 502 on the same turn, re-probing
 * them on the next turn only burns quota: the Dec 9 failure loop
 * burned ≥11 token mints vs 2 planned while Gemini + Groq both
 * 502'd. The engine cools the chunked legs down for this long
 * after an all-502 turn; turns in the window still terminate
 * (counted `dropped-stt-all-legs-failed`) but make no provider
 * calls. The cooldown is a probe backoff only — it never fixes
 * the upstream 502s; the noon health-watch upstream probe is
 * the arbiter for Gemini.
 */
export const V4_ALL_LEGS_502_COOLDOWN_MS = 60_000;

/** True when every attempted chunked leg answered HTTP 502 (at
 * least one leg attempted; timeouts / network errors are
 * attempted legs that did NOT 502 and do not arm the cooldown;
 * null means the leg was never attempted — e.g. gated out). */
export function allLegs502(statuses: Array<number | "timeout" | "network" | null>): boolean {
  const attempted = statuses.filter((s) => s !== null);
  return attempted.length > 0 && attempted.every((s) => s === 502);
}

/** True when the chunked legs may be probed again (cooldown
 * expired or never armed). */
export function chunkedProbeAllowed(coolUntilMs: number | null, nowMs = Date.now()): boolean {
  return coolUntilMs === null || nowMs >= coolUntilMs;
}

/** RMS energy of PCM samples (Float32 -1..1, Int16, or plain
 * numbers). Empty input is silence. */
export function audioRms(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * The silence gate: a turn whose audio energy is below the
 * threshold is NEVER sent to OpenRouter — OpenRouter
 * hallucinates Telugu/Hindi text on pure silence (§16.1), and a
 * hallucinated turn must never reach the transcript. Live is
 * honest on silence, so the gate applies to the OpenRouter leg
 * only, never to Live. A turn that is silent AND produced no
 * Live final is no speech at all (dropped by the caller).
 */
export function shouldSendToOpenRouter(rms: number): boolean {
  return rms >= V4_SILENCE_RMS;
}

/**
 * Resolve a turn's heard text from the legs that answered.
 * - te/gu: OpenRouter wins on a MATERIAL disagreement (same
 *   normalised text = agreement, keep the Live text; different
 *   = OpenRouter's — it is the more accurate leg on both, and
 *   the only one that never switched scripts). An empty
 *   OpenRouter answer is genuinely-empty (no speech), never a
 *   correction — the Live text stands.
 * - hi/en: the Live final stands; OpenRouter only fills in when
 *   Live produced nothing (fallback, not confirmation).
 * Returns the winning text + which leg served it, or null when
 * neither leg produced speech.
 */
export function resolveTurnText(opts: {
  liveText: string;
  openRouterText: string | null;
  sourceLang: Lang;
}): { text: string; leg: V4SttLeg } | null {
  const live = (opts.liveText ?? "").trim();
  const orText = (opts.openRouterText ?? "").trim();
  if (opts.sourceLang === "te" || opts.sourceLang === "gu") {
    if (orText) {
      if (!live || !sameTurnText(live, orText, opts.sourceLang)) {
        return { text: orText, leg: "openrouter" };
      }
      return { text: live, leg: "live" };
    }
    return live ? { text: live, leg: "live" } : null;
  }
  if (live) return { text: live, leg: "live" };
  if (orText) return { text: orText, leg: "openrouter" };
  return null;
}
