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
export type V4SttLeg = "live" | "live-chunk" | "openrouter" | "groq-whisper" | "gemini-transcribe";

/** Human label for the pill ("Listening via …"). */
export const V4_STT_LEG_LABEL: Record<V4SttLeg, string> = {
  live: "Transcribe Live",
  "live-chunk": "Transcribe Live (chunked)",
  openrouter: "OpenRouter",
  "groq-whisper": "Groq Whisper",
  "gemini-transcribe": "Gemini",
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

/** RMS below this is silence. Dec 13 holding round: 0.02 was
 * 3-10x above the actual iOS capture scale — the host phone's
 * genuine Telugu measured turn RMS 0.002-0.006 (AGC-off ladder
 * rung / byte-analyser quantisation), so quiet speech never
 * reset the silence timer (turns sliced every ~600 ms), never
 * reached OpenRouter, and its Live finals died in the
 * hallucination guard (~90 dropped-quiet-speech in 50 s).
 * 0.004 sits below measured quiet speech (0.005) and above
 * digital silence / room floor; turnSpeechRms below removes
 * the silence-dilution that dragged turn averages down. */
export const V4_SILENCE_RMS = 0.004;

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
export const V4_BLEED_RMS_MIN = 0.0005;
/** Dec 13: bleed band narrowed below measured quiet speech
 * (0.005) — the old 0.001-0.019 band classified genuine quiet
 * overlapping speech in the other language as bleed. Played-
 * translation echo is caught by text matching (lib/echo-guard)
 * at any level; this band now only catches faint raw bleed. */
export const V4_BLEED_RMS_MAX = 0.0035;

/**
 * Bleed test: detected language is the other peer's language
 * (the translation target — my language, heard on the peer's
 * mic) and the turn's energy is in the bleed band. Genuine
 * code-switching by the speaker at speech level (rms >= 0.004)
 * is NOT bleed and passes through.
 */
export function isBleedSegment(opts: {
  detectedLang: Lang | null;
  otherLang: Lang;
  turnRms: number;
  /** Dec 13 parity: this device's adaptive speech gate. Speech
   * AT/ABOVE the device's own speech level is genuine however
   * quiet in absolute terms (host Telugu 0.001-0.002 on a phone
   * whose noise floor is ~0.0002) — the fixed bleed band
   * classified it as the other speaker bleeding through. */
  speechGate?: number;
}): boolean {
  if (!opts.detectedLang) return false;
  if (opts.detectedLang !== opts.otherLang) return false;
  if (opts.speechGate !== undefined && opts.turnRms >= opts.speechGate) return false;
  return opts.turnRms >= V4_BLEED_RMS_MIN && opts.turnRms <= V4_BLEED_RMS_MAX;
}

/**
 * Dec 13 parity: per-device adaptive speech gate. The fixed
 * 0.004 gate still sat above the host phone's genuine speech
 * (turn RMS 0.000-0.002 in the 16:53 log; te/gu silence gate
 * blocked the OpenRouter confirm 13x host, 0x guest — the
 * host/guest asymmetry in one number). Absolute RMS is a
 * property of the phone + mic path, not of speech: what
 * separates speech from silence on THIS device is energy
 * relative to its own noise floor. The gate tracks the floor
 * (EMA of sub-gate samples) and sits at max(0.0012, 3x floor),
 * capped at the old fixed 0.004 so a loud room never raises it
 * above the proven value. Host speech at 0.0015 over a 0.0002
 * floor passes; digital silence (0) and room floor never do.
 */
export const ADAPTIVE_GATE_MIN_RMS = 0.0012;
export const ADAPTIVE_GATE_MAX_RMS = V4_SILENCE_RMS;
/** Dec 13 parity QA D2: sub-gate samples may pull the floor up
 * only to here (threshold stays at the 0.0012 minimum). The old
 * uncapped EMA let sustained quiet speech itself (rms 0.0011,
 * just under the gate) poison the floor to 0.0011 and the
 * threshold to 0.0033 — gating out the exact host profile
 * (0.0015-0.002) after ~10 s, back toward the old 0.004 wall. */
export const ADAPTIVE_GATE_FLOOR_CAP = ADAPTIVE_GATE_MIN_RMS / 3;
/** Steady-noise adaptation: a level at/above the gate that is
 * PERFECTLY steady for this many 100 ms samples (5 s) is room
 * noise (fan/HVAC), not speech — speech RMS varies syllable to
 * syllable. Only then may the floor rise above the cap, so a
 * steady 0.0013 hum stops reading as speech forever. */
export const ADAPTIVE_GATE_STEADY_SAMPLES = 50;
export class AdaptiveSpeechGate {
  private floor = 0.0003;
  private steadyLevel = 0;
  private steadyRun = 0;
  /** Current speech threshold for this device. */
  get threshold(): number {
    return Math.min(
      ADAPTIVE_GATE_MAX_RMS,
      Math.max(ADAPTIVE_GATE_MIN_RMS, this.floor * 3),
    );
  }
  get noiseFloor(): number {
    return this.floor;
  }
  isSpeech(rms: number): boolean {
    return rms >= this.threshold;
  }
  /**
   * Feed one 100 ms RMS sample.
   * - Sub-gate samples pull the floor toward the room level but
   *   NEVER above ADAPTIVE_GATE_FLOOR_CAP on the way up (quiet
   *   speech just under the gate cannot poison it, D2). When the
   *   floor sits above the cap (steady-noise adaptation) and
   *   samples drop, it decays back down toward them — a quiet
   *   speaker un-poisons the gate instead of being gated out.
   * - At/above-gate samples never raise the floor unless the
   *   level is perfectly steady for 5 s (steady room noise).
   * - `speechLikely` (Live is producing text for this audio):
   *   the samples ARE speech — steady adaptation is disabled
   *   and only the decay path runs.
   */
  observe(rms: number, opts?: { speechLikely?: boolean }): void {
    if (!(rms >= 0)) return;
    // Steady-noise hold: once a level is classified steady
    // noise, the raised threshold makes it sub-gate — without
    // this hold the decay path would pull the floor straight
    // back down and the gate would oscillate speech/silence.
    if (
      !opts?.speechLikely &&
      this.steadyRun >= ADAPTIVE_GATE_STEADY_SAMPLES &&
      Math.abs(rms - this.steadyLevel) <= Math.max(0.0001, this.steadyLevel * 0.08)
    ) {
      this.steadyRun++;
      this.steadyLevel = this.steadyLevel * 0.9 + rms * 0.1;
      const cap = ADAPTIVE_GATE_MAX_RMS / 3;
      this.floor = Math.min(cap, this.floor * 0.9 + this.steadyLevel * 0.1);
      return;
    }
    if (rms < this.threshold) {
      this.steadyRun = 0;
      const target = Math.min(rms, ADAPTIVE_GATE_FLOOR_CAP);
      // Decay faster than rise: recovering from a raised floor
      // matters more than tracking a slowly rising room.
      const rate = target < this.floor ? 0.1 : 0.05;
      this.floor = this.floor * (1 - rate) + target * rate;
      return;
    }
    if (opts?.speechLikely) {
      this.steadyRun = 0;
      return;
    }
    const tolerance = Math.max(0.0001, this.steadyLevel * 0.08);
    if (this.steadyRun > 0 && Math.abs(rms - this.steadyLevel) <= tolerance) {
      this.steadyRun++;
      this.steadyLevel = this.steadyLevel * 0.9 + rms * 0.1;
    } else {
      this.steadyLevel = rms;
      this.steadyRun = 1;
    }
    if (this.steadyRun >= ADAPTIVE_GATE_STEADY_SAMPLES) {
      const cap = ADAPTIVE_GATE_MAX_RMS / 3;
      this.floor = Math.min(cap, this.floor * 0.9 + this.steadyLevel * 0.1);
    }
  }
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
 * Dec 13 holding round: a turn's SPEECH energy from its 100 ms
 * RMS samples. The plain mean (audioRms over samples) dilutes
 * speech with the silence before/after it inside the window —
 * a 2 s quiet sentence at 0.008 inside a 6 s window averaged
 * 0.003 and read as silence. Speech energy is the RMS of the
 * loudest 30% of samples (at least 3): sustained speech reads
 * at its own level however much silence surrounds it, while a
 * single click (1 loud sample in 30) still reads low.
 */
export function turnSpeechRms(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  const sorted = Array.from(samples as ArrayLike<number>).sort((a, b) => b - a);
  const take = Math.max(3, Math.ceil(sorted.length * 0.3));
  return audioRms(sorted.slice(0, Math.min(take, sorted.length)));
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
export function shouldSendToOpenRouter(
  rms: number,
  gateThreshold: number = V4_SILENCE_RMS,
  hasLiveText = false,
): boolean {
  // Dec 13 parity: a Live partial/final for this turn is proof
  // of speech from the PCM path (different gain than the
  // analyser) — the confirm leg must not be stripped by an
  // analyser-scale gate when the model already heard words.
  // OpenRouter on a genuinely silent clip answers empty and
  // the Live text stands, so the hallucination risk the gate
  // exists for does not apply when Live heard speech.
  if (hasLiveText) return rms > 0; // exact digital silence still never sent (V4-3)
  return rms >= gateThreshold;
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
