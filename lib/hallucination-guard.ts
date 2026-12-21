/**
 * hallucination-guard.ts — Dec 17, 2026 (room gzse79, 23:04 EST):
 * the Dec 16 guard only confirmed QUIET single-leg finals
 * (turnRms below the adaptive gate, min 0.0012). That night the
 * delivered inventions — "Thank you.", "Okay.", "That's okay.",
 * "Good evening, Ms.", "Bello.", "Teremo de Deem" x3 — all
 * landed ABOVE that gate: ambient / other-phone / room energy
 * in a same-room test clears 0.0012 easily, so no confirmation
 * ever ran and the stock phrases Whisper/Gemini invent on
 * non-speech were delivered as turns. The guard that DID fire
 * (rms 0.000 "There you go.") proves the shape: these are the
 * classic non-speech stock phrases, not mis-heard sentences.
 *
 * Materially different from Dec 16, defence in depth:
 *  1. Stock-phrase + repetition classification at ANY energy
 *     below clear speech level — a short stock phrase in the
 *     ambient band (< 0.004, the old fixed silence gate) must
 *     be corroborated by a second leg or it is retracted,
 *     even when it clears the adaptive gate. Clear speech
 *     energy, or a longer sentence, never pays this tax:
 *     genuine quiet Telugu sentences (rms 0.0015-0.002, Dec 13)
 *     are long; a genuine quiet "thank you" is confirmed by
 *     the second leg hearing the same words in real audio.
 *  2. Sustained-speech evidence: words must be plausible for
 *     the measured speech duration in the window (a 4-word
 *     final over <250 ms of above-gate energy is a cough /
 *     chair / door inventing a sentence).
 *  3. Repetition loops and subtitle-credit phrases are
 *     rejected outright — no leg corroborates its way out.
 *  4. Whisper segment confidence (no_speech_prob /
 *     avg_logprob / compression_ratio from verbose_json,
 *     previously discarded) filters non-speech segments
 *     server-side before text ever reaches the client.
 *
 * Pure: no DOM, no env — unit-tested in node
 * (tests/unit/hallucination-session.test.mjs).
 */

/** Ambient band ceiling: below the old fixed silence gate
 * (0.004) a SHORT stock phrase needs corroboration. Genuine
 * speech at/above it stands on its own energy. */
export const AMBIENT_BAND_MAX_RMS = 0.004;

/** A stock phrase is at most this many words. Longer turns are
 * sentences, never stock, whatever they contain. */
export const STOCK_MAX_WORDS = 4;

export interface TurnAudioEvidence {
  /** Speech-undiluted turn RMS (loudest-30% shape). */
  turnRms: number;
  /** This device's adaptive speech gate. */
  gate: number;
  /** ms of above-gate energy inside the turn window. */
  speechMs: number;
  /** Loudest 100 ms sample in the window. */
  peakRms: number;
}

export type HeardRisk =
  | { risk: "none" }
  | { risk: "confirm"; reason: string }
  | { risk: "reject"; reason: string };

/** Normalise for stock matching: lowercase, strip punctuation
 * (Latin + Indic danda), collapse spaces. Indic combining
 * marks are kept (they are part of the word). */
export function normalizeStockText(text: string): string {
  return (text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function wordCount(text: string): number {
  const t = normalizeStockText(text);
  return t ? t.split(" ").length : 0;
}

/**
 * The phrases STT engines invent on silence / ambient / fan /
 * TV murmur. Exact-match only (after normalisation), short
 * only — "thank you so much for calling me today" is a
 * sentence and never matches. EN + romanised HI/TE/GU + native
 * script HI/TE/GU. These are also REAL things people say,
 * which is why a match means "corroborate", not "delete" —
 * except the subtitle-credit set below, which nobody says on
 * a phone call.
 */
const STOCK_PHRASES = new Set<string>([
  // English non-speech stock (Whisper/Gemini silence canon)
  "thank you", "thanks", "thank you very much", "thanks a lot",
  "okay", "ok", "that s okay", "thats okay", "it s okay", "its okay",
  "there you go", "good evening", "good morning", "good night",
  "hello", "hi", "bye", "goodbye", "yes", "no", "yeah", "hmm",
  "please", "sorry", "excuse me", "welcome", "you re welcome",
  "see you", "see you later", "take care", "all right", "alright",
  "very good", "nice", "great", "perfect", "wow", "oh", "ah",
  "bello", "good evening ms", "good morning sir", "good evening sir",
  // Dec 20 hardening: classic Whisper/Gemini silence inventions
  // that were missing (confirm-only in ambient, never deleted
  // at clear energy, so a genuine short reply still passes).
  "you", "thank you so much", "okay thank you", "thank you okay",
  "hello hello", "bye bye", "good evening everyone",
  "good morning everyone", "please wait", "oh my god", "amen",
  "music", "applause", "laughter", "silence",
  "ladies and gentlemen", "dear friends",
  // Romanised Hindi / Telugu / Gujarati stock
  "shukriya", "dhanyavaad", "dhanyavaadalu", "theek hai", "thik hai",
  "accha", "acha", "haan", "nahi", "sari", "avunu", "kaadu",
  "bagundi", "chaala bagundi", "namaste", "namaskaram",
  "aabhar", "saras", "barabar", "ha", "na",
  // Gujarati greeting stock (Dec 20 tester: "kem cho" at
  // ambient energy passed as none — the canonical Gujarati
  // silence invention, same confirm-only treatment).
  "kem cho", "kem chho", "kemcho", "kem cho majama",
  "majama", "maja ma", "majama chhu", "maja ma chhu",
  "saras che", "badhu barabar", "aavjo", "avjo",
  "jai shree krishna", "jay shree krishna",
  // Native script HI / TE / GU
  "धन्यवाद", "शुक्रिया", "ठीक है", "अच्छा", "हाँ", "नहीं", "नमस्ते",
  "ధన్యవాదాలు", "సరే", "అవును", "కాదు", "బాగుంది", "నమస్కారం",
  "આભાર", "બરાબર", "સારું", "હા", "ના", "નમસ્તે",
  "કેમ છો", "મજામાં", "મજામાં છું", "સરસ છે", "આવજો",
  "જય શ્રી કૃષ્ણ",
]);

/** Subtitle / video-credit inventions — reject at any energy.
 * Nobody says these into a phone call; they are training-data
 * artefacts of non-speech audio. */
const CREDIT_PATTERNS: RegExp[] = [
  /subtitles?\s+(by|provided)/i,
  /amara\.org/i,
  /thanks?\s+for\s+watching/i,
  /please\s+subscribe/i,
  /like\s+and\s+subscribe/i,
  /transcribed\s+by/i,
  /copyright/i,
  /all\s+rights\s+reserved/i,
];

export function isStockPhrase(text: string): boolean {
  const norm = normalizeStockText(text);
  if (!norm) return false;
  if (norm.split(" ").length > STOCK_MAX_WORDS) return false;
  return STOCK_PHRASES.has(norm);
}

export function isCreditPhrase(text: string): boolean {
  return CREDIT_PATTERNS.some((re) => re.test(text ?? ""));
}

/**
 * Repetition loop: the same 2-4 word phrase repeated >= 3
 * times covering >= 70% of the turn ("Teremo de Deem, Teremo
 * de Deem, Teremo de Deem."). A genuine emphatic repeat is
 * short ("no no no" — 1-word units, excluded) or a minority
 * of a real sentence (coverage test).
 */
export function isRepetitionLoop(text: string): boolean {
  const words = normalizeStockText(text).split(" ").filter(Boolean);
  if (words.length < 6) return false;
  // Dec 20 hardening: the loop need not start at word 0 — an
  // invented prefix ("hello teremo de deem teremo de deem ...")
  // previously escaped. Any offset whose repeated run covers
  // >=70% of the turn is the same non-speech signature.
  for (let n = 2; n <= 4; n++) {
    if (words.length < n * 3) continue;
    for (let start = 0; start + n * 3 <= words.length; start++) {
      const unit = words.slice(start, start + n).join(" ");
      let repeats = 0;
      let i = start;
      while (i + n <= words.length && words.slice(i, i + n).join(" ") === unit) {
        repeats++;
        i += n;
      }
      if (repeats >= 3 && (i - start) / words.length >= 0.7) return true;
    }
  }
  return false;
}

/**
 * Dec 20 21:19: exact repetition x2 — a unit of >=3 words
 * repeated exactly twice covering 100% of the turn ("the train
 * leaves at five the train leaves at five"). The >=3 loop rule
 * above never caught x2, and the host hallucination arrived
 * doubled. A genuine emphatic repeat has this shape too, so a
 * final classifies `confirm` (second leg must agree on the same
 * doubled words, else retract) rather than reject outright;
 * page paths with no confirm leg reject it like a loop, and
 * interims display deduped to one unit (dedupeRepetitionX2).
 * Unit <3 ("thank you thank you") and coverage <100% (a repeat
 * inside a real sentence) are genuine speech shapes — untouched.
 */
export function isExactRepetitionX2(text: string): boolean {
  const words = normalizeStockText(text).split(" ").filter(Boolean);
  if (words.length < 6 || words.length % 2 !== 0) return false;
  const half = words.length / 2;
  if (half < 3) return false;
  return words.slice(0, half).join(" ") === words.slice(half).join(" ");
}

/** Interim display dedupe: exact x2 shows one unit. Preserves the
 * first unit's original words/casing; non-x2 text is unchanged. */
export function dedupeRepetitionX2(text: string): string {
  if (!isExactRepetitionX2(text)) return text;
  const words = text.trim().split(/\s+/).filter(Boolean);
  // Word counts can differ from normalised (punctuation-only
  // tokens); only collapse when the halves line up exactly.
  if (words.length % 2 !== 0) return text;
  return words.slice(0, words.length / 2).join(" ");
}

/**
 * Classify one heard final against the turn's measured audio
 * evidence. `confirm` = a second leg must agree with the same
 * words or the turn retracts; `reject` = never shown.
 */
export function classifyHeardRisk(text: string, ev: TurnAudioEvidence): HeardRisk {
  const words = wordCount(text);
  if (words === 0) return { risk: "reject", reason: "no-words" };
  if (isCreditPhrase(text)) return { risk: "reject", reason: "subtitle-credit" };
  if (isRepetitionLoop(text)) return { risk: "reject", reason: "repetition-loop" };
  // Dec 20: exact x2 (unit>=3, 100% coverage) must corroborate
  // at ANY energy — ambient/other-phone energy delivered the
  // doubled hallucination, and clear energy alone cannot tell a
  // doubled invention from an emphatic repeat. A second leg
  // agreeing on the same doubled words delivers it whole.
  if (isExactRepetitionX2(text)) {
    return { risk: "confirm", reason: "repetition-x2" };
  }

  // Dec 20 hardening: missing/NaN evidence must fail CLOSED.
  // Comparisons against NaN are all false, so a turn whose
  // evidence never landed previously read as risk "none" —
  // silence inventing words with no measurement stood. Short
  // turns corroborate; long sentences still pass (a real
  // sentence is not a stock invention shape).
  const evidenceValid =
    Number.isFinite(ev.turnRms) && Number.isFinite(ev.gate) &&
    Number.isFinite(ev.speechMs) && Number.isFinite(ev.peakRms) &&
    ev.turnRms >= 0 && ev.speechMs >= 0 && ev.peakRms >= 0;
  if (!evidenceValid) {
    return words <= STOCK_MAX_WORDS
      ? { risk: "confirm", reason: "evidence-missing" }
      : { risk: "none" };
  }
  // Zero above-gate speech energy with several words is
  // implausible at ANY turnRms (a loud constant ambient can
  // raise turnRms while no sample ever crosses the speech
  // gate): corroborate, never stand on energy alone.
  if (words >= 3 && ev.speechMs === 0) {
    return { risk: "confirm", reason: `no-speech-energy words=${words} rms=${ev.turnRms.toFixed(4)}` };
  }

  const ambient = ev.turnRms < AMBIENT_BAND_MAX_RMS;
  const stock = isStockPhrase(text);

  // Short stock phrase in the ambient band: corroborate.
  // Sustained clear speech evidence exempts it — a person
  // actually saying "thank you" sustains above-gate energy
  // with speech-like peaks; a fan/TV murmur that clears the
  // adaptive gate does not peak like a voice at the mic.
  if (stock && ambient) {
    const voiceLike = ev.speechMs >= 800 && ev.peakRms >= AMBIENT_BAND_MAX_RMS * 2;
    if (!voiceLike) {
      return { risk: "confirm", reason: `stock-phrase-ambient rms=${ev.turnRms.toFixed(4)} speechMs=${ev.speechMs}` };
    }
    return { risk: "none" };
  }

  // Implausible duration: several words over almost no
  // above-gate energy (cough / knock / door inventing words).
  // Only in the ambient band — clear-energy turns are speech
  // however the samples landed, and quiet long sentences
  // sustain speechMs well past this floor.
  if (ambient && words >= 3 && ev.speechMs < 250 && ev.turnRms < ev.gate * 2) {
    return { risk: "confirm", reason: `implausible-duration words=${words} speechMs=${ev.speechMs} rms=${ev.turnRms.toFixed(4)}` };
  }

  return { risk: "none" };
}

/** Evidence from the 100 ms RMS samples of a turn window. */
export function turnAudioEvidence(
  samples: ArrayLike<number>,
  gate: number,
): { speechMs: number; peakRms: number; aboveGateSamples: number } {
  let above = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (v > peak) peak = v;
    if (v >= gate) above++;
  }
  return { speechMs: above * 100, peakRms: peak, aboveGateSamples: above };
}

/**
 * Whisper verbose_json segment filter (OpenAI's own silence
 * rule): a segment is non-speech when no_speech_prob > 0.6
 * AND avg_logprob < -1.0; compression_ratio > 2.4 is the
 * repetition-loop signature. Returns kept text + buckets for
 * privacy-safe diagnostics (no raw text in the diag fields).
 */
export interface WhisperSegment {
  text?: unknown;
  no_speech_prob?: unknown;
  avg_logprob?: unknown;
  compression_ratio?: unknown;
}

export interface WhisperFilterResult {
  text: string;
  keptSegments: number;
  droppedSegments: number;
  /** Worst (highest) no_speech_prob among segments, bucketed. */
  noSpeechBucket: "low" | "mid" | "high" | "unknown";
  /** Worst (lowest) avg_logprob among segments, bucketed. */
  logprobBucket: "good" | "weak" | "bad" | "unknown";
}

export function filterWhisperSegments(segments: WhisperSegment[]): WhisperFilterResult {
  let kept = 0;
  let dropped = 0;
  let worstNoSpeech = -1;
  let worstLogprob = Number.POSITIVE_INFINITY;
  const parts: string[] = [];
  for (const seg of segments ?? []) {
    const text = typeof seg?.text === "string" ? seg.text : "";
    const nsp = typeof seg?.no_speech_prob === "number" ? seg.no_speech_prob : null;
    const alp = typeof seg?.avg_logprob === "number" ? seg.avg_logprob : null;
    const cr = typeof seg?.compression_ratio === "number" ? seg.compression_ratio : null;
    if (nsp !== null) worstNoSpeech = Math.max(worstNoSpeech, nsp);
    if (alp !== null) worstLogprob = Math.min(worstLogprob, alp);
    const nonSpeech = nsp !== null && alp !== null && nsp > 0.6 && alp < -1.0;
    const loop = cr !== null && cr > 2.4;
    if ((nonSpeech || loop) && text.trim()) {
      dropped++;
      continue;
    }
    if (text.trim()) {
      kept++;
      parts.push(text.trim());
    }
  }
  return {
    text: parts.join(" ").trim(),
    keptSegments: kept,
    droppedSegments: dropped,
    noSpeechBucket:
      worstNoSpeech < 0 ? "unknown" : worstNoSpeech > 0.6 ? "high" : worstNoSpeech > 0.3 ? "mid" : "low",
    logprobBucket:
      !Number.isFinite(worstLogprob) ? "unknown" : worstLogprob < -1.0 ? "bad" : worstLogprob < -0.5 ? "weak" : "good",
  };
}

/** RMS bucket for privacy-safe diag lines. */
export function rmsBucket(rms: number): string {
  if (!(rms > 0)) return "0";
  if (rms < 0.001) return "<0.001";
  if (rms < 0.002) return "0.001-0.002";
  if (rms < 0.004) return "0.002-0.004";
  if (rms < 0.01) return "0.004-0.01";
  return ">=0.01";
}
