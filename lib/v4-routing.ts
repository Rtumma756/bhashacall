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
