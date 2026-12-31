/**
 * Transcript turn pairing — FIFO, per peer (Dec 3, 2026 translation fix).
 *
 * The bug (live call e6e826, Dec 3): 40 of 44 turns lagged — a new
 * heard-final landed while the previous turn's translation was still
 * generating. The old rule attached every patch to the peer's latest
 * OPEN turn, so the new heard text OVERWROTE the previous turn's
 * heard text, and the late translation then landed on that same
 * turn. The feed systematically showed each turn's original paired
 * with the previous turn's translation — the "jumbled" the user
 * reported — and the caption blanked whenever a lagged translation
 * landed (the latest turn's translated text was still empty).
 *
 * The rule now (one queue per peer, in arrival order):
 * - A heard patch attaches to the latest open turn WITHOUT a
 *   heard-final yet (interim chunks grow it in place, as before).
 *   A heard-final on a turn whose heard is already final starts a
 *   NEW turn — the old turn stays open, awaiting its translation,
 *   with its heard text intact.
 * - A translated patch attaches FIFO: the OLDEST open turn that has
 *   heard text and no translation yet. That is the turn the model is
 *   actually translating; a later turn's heard text never steals it.
 *   A translation arriving before any heard text attaches to the
 *   latest open turn (or opens one) so nothing is dropped.
 * - Only translated-final closes a turn.
 *
 * Pure function (no React, no DOM) so the discipline is unit-tested
 * in node; app/page.tsx `updateTranscriptTurn` delegates to it.
 */
import type { Lang } from "./peer";
import { dominantScriptLang, hasSpeechText } from "./peer";
import { stripStrayTrailingToken } from "./translation-quality";

export interface TranscriptTurn {
  id: string;
  peerId: string;
  fromLang: Lang | null;
  heard: string;
  translated: string;
  /** Translated-final: the turn is closed. */
  final: boolean;
  /** Heard-final: this turn's original is complete. A later
   * heard-final starts a new turn instead of overwriting this one. */
  heardFinal?: boolean;
  /** When the heard side finalised (ms epoch). The lag watchdog
   * (Dec 4) measures staleness from here, not from turn creation
   * — a long sentence must not be rescued while it is still
   * being spoken. */
  heardFinalAt?: number;
  at: number;
  /** Dec 9 (V5 seamless fix): the language actually spoken on
   * this turn, from Phase 3 LID (lib/v5-lid.ts) — never the
   * peer's declared language. The feed label reads this first
   * and falls back to fromLang only when LID said "unknown". */
  detectedLang?: Lang | null;
  /** Dec 9: the turn's audio energy (RMS), carried for the
   * bleed / hallucination guards' diagnostics. */
  turnRms?: number;
  /** Dec 9: the heard text is already in the target language,
   * so no translate leg ran — the turn is heard-only (one line,
   * never shown as a translation). */
  sameLanguage?: boolean;
  /** Dec 10 (guest-stall fix): the translate leg FAILED for this
   * turn (upstream 502/429, empty starvation, or the page rescue
   * exhausting its bounded attempts). Terminal: the turn is
   * final AND failed — the feed shows "Translation unavailable
   * — tap to retry" instead of "Translating…" forever. A
   * per-turn retry clears it (failed=false reopens the turn);
   * a late translation for an already-failed turn is dropped,
   * never written over the failure. */
  failed?: boolean;
  /** Dec 11 hold fix round 2 (D6): freshness sequence of the
   * last interim heard / translated patch applied. An interim
   * patch whose patchSeq is not newer than the shown text's is
   * stale (a speculative result based on an older partial
   * landing after fresher streaming text) and never replaces
   * it, however long it is. Finals are authoritative. */
  heardSeq?: number;
  translatedSeq?: number;
  /** Dec 11 hold fix round 2 (D5): a terminal guard drop
   * (duplicate / quiet-speech hallucination) — never rescuable,
   * never promoted. Rows are normally removed; the flag is the
   * store-level net if a copy survives. */
  guardDropped?: boolean;
  /** Astra Dec 20: authoritative job state — the final is
   * delayed (429 retry / rescue park / scheduler wait) but
   * still coming. Feed shows "Delayed — retrying…" instead of
   * an indefinite "Translating…". Cleared by final/failed. */
  delayed?: boolean;
  /** Dec 26 utterance registry: canonical utterance id
   * (speaker|baseTurnId, alias-resolved). Local and sync copies
   * of one utterance share it; the feed renders one row per
   * canonical id at the first copy's position. */
  canonicalId?: string;
}

export interface TranscriptTurnPatch {
  heard?: string;
  heardFinal?: boolean;
  translated?: string;
  translatedFinal?: boolean;
  /** Dec 9: the engine's turn id. When present, the patch
   * attaches BY ID — never FIFO — so out-of-order / late
   * translations land on their own turn. FIFO survives only
   * for id-less writers (Web Speech). */
  turnId?: string;
  /** Dec 9: LID dominant language for this turn (see above). */
  detectedLang?: Lang | null;
  /** Dec 9: the turn's audio energy (RMS). */
  turnRms?: number;
  /** Dec 9: heard is already the target language — no
   * translate leg ran; the turn closes heard-only. */
  sameLanguage?: boolean;
  /** Dec 10 (guest-stall fix): mark the turn's translate leg
   * FAILED (terminal) or clear a failure on retry. `failed:
   * true` also closes the turn (final=true); `failed: false`
   * reopens it (final=false) so the rescue can re-translate it.
   * Only applies to an EXISTING turn (by id) — a failed patch
   * for an unknown id is dropped, never a new turn: no-speech /
   * dedup / bleed drops never entered the feed, so there is no
   * turn to mark. */
  failed?: boolean;
  /** Dec 11 fix round (D3): REMOVE this turn row entirely, by
   * id. A turn whose final was dropped by a guard (filler /
   * dedup / bleed / quiet / no-speech) may already have an
   * interim heard + speculative translated row open in the
   * feed; without removal that LIVE row never closes. Only
   * ever applies to an existing, non-final turn — a completed
   * turn is never removed, and an unknown id is dropped. */
  remove?: boolean;
  /** Dec 11 hold round: force removal even if text was shown —
   * ONLY for true no-speech/bleed rows (never the speaker's
   * turn). A plain remove holds/promotes instead of deleting. */
  removeForce?: boolean;
  /** Dec 11 hold fix round 2 (D6): monotonic freshness sequence
   * assigned by the engine when the patch's source snapshot was
   * taken (speculative: at request start, so a slow speculative
   * result is provably older than streaming text emitted while
   * it flew). */
  patchSeq?: number;
  /** Dec 11 hold fix round 2 (D5): mark a terminal guard drop. */
  guardDropped?: boolean;
  /** Fix round 2 (QA NO-SHIP D5): clear a shown interim
   * translation that was abandoned (stream reset + every leg
   * rejected/failed). The heard row stands for rescue/retry;
   * the invented streamed text must not remain or promote.
   * Only ever clears a NON-final turn. */
  clearTranslated?: boolean;
  /** Astra Dec 20: mark/clear the Delayed job state (existing
   * non-final turn by id only; never creates a row). */
  delayed?: boolean;
  /** Canonical utterance id from lib/utterance-registry. */
  canonicalId?: string;
  /** JTCE vNext fix round 1: honest diag evidence — ASR
   *  confidence, serving engine/leg, speech onset. Absent =
   *  unavailable, never fabricated downstream. */
  confidence?: number;
  servedBy?: string;
  onsetAtMs?: number;
  secondLegText?: string | null;
  /** JTCE round 2: patch already judged by ReceiverLedger
   *  (speaker-owned envelope) — funnel must not re-gate it. */
  jtceSpeaker?: boolean;
  /** JTCE anti-entropy replay / corroborated release: already
   *  delivered once — silence gate must not re-hold it. */
  jtceReplay?: boolean;
  provisional?: boolean;
}

/** Dec 9: the engine turn id carried through a callback, plus
 * the per-turn routing metadata the page stamps onto the turn.
 * Engines pass this as the 3rd callback argument; the page
 * forwards it into the patch. */
export interface EngineTurnMeta {
  turnId: string;
  /** Freshness sequence for this patch (see TranscriptTurnPatch). */
  patchSeq?: number;
  detectedLang?: Lang | null;
  turnRms?: number;
  sameLanguage?: boolean;
  /** Fix round 2 (D5): abandon the shown interim translation
   * (stream reset, all legs rejected) — see clearTranslated. */
  clearTranslated?: boolean;
  delayed?: boolean;
  confidence?: number;
  servedBy?: string;
  onsetAtMs?: number;
  secondLegText?: string | null;
}

/** Dec 9: a turn's two feed lines. Line 1 is always
 * `{detectedLangName}: {heard}`; line 2 is the translation, or
 * null for a heard-only (same-language) turn. A turn whose
 * translation is still in flight has state "translating" and
 * line 2 null — the feed shows the heard line with a spinner,
 * never another turn's translation. Dec 10: a turn whose
 * translate leg FAILED has state "failed" and line 2 null — the
 * feed shows the heard line with "Translation unavailable —
 * tap to retry" instead of the spinner, forever. */
/**
 * Dec 11 hold fix round 2 (D1): engine turn ids are namespaced
 * per engine SESSION instance. turnSeq restarts at 0 on every
 * Retry / failover / retarget restart while the transcript
 * persists, so bare `v4-N` ids collided with existing final
 * turns and every new turn was silently dropped as a patch to a
 * closed turn — the feed froze on old translations exactly when
 * the failure banner told the user to tap Retry. The epoch is
 * time-ordered (fixed-width base36 ms + per-process counter) so
 * ordering across restarts is still chronological: a restarted
 * session's turns sort after the previous session's, and a late
 * turn from the old session still inserts before them.
 */
let engineEpochCounter = 0;
export function newEngineSessionEpoch(nowMs: number = Date.now()): string {
  engineEpochCounter = (engineEpochCounter + 1) % 46656; // 36^3
  return (
    nowMs.toString(36).padStart(9, "0") +
    engineEpochCounter.toString(36).padStart(3, "0")
  );
}
export function engineTurnId(kind: "v4" | "groq" | "g4", epoch: string, seq: number): string {
  return `${kind}-${epoch}-${seq}`;
}
/** Ordering key for an engine/sync turn id: [epoch, seq], or
 * null for id-less rows. Legacy bare `v4-N` ids sort as epoch ""
 * (before any epoch-namespaced session). */
export function engineTurnOrderKey(id: string): [string, number] | null {
  const m = /(?:^|-)(?:v4|groq|g4)-([a-z0-9]+)-(\d+)$/.exec(id);
  if (m) return [m[1], Number(m[2])];
  const legacy = /(?:^|-)(?:v4|groq|g4)-(\d+)$/.exec(id);
  if (legacy) return ["", Number(legacy[1])];
  return null;
}

export type TurnFeedState = "complete" | "translating" | "delayed" | "heard-only" | "hidden" | "failed";

export function turnFeedState(t: TranscriptTurn): TurnFeedState {
  // Dec 13: a turn with NO text on either side never renders —
  // the host phone showed an empty "You (Host) EN Speaking" card
  // (an orphaned same-language sync whose heard side never
  // arrived). Empty same-language/failed rows are hidden, not
  // empty bubbles.
  if (!t.heard.trim() && !t.translated.trim()) return "hidden";
  // A terminal guard drop with no shown translation is hidden
  // (clean terminal state, never "Translating…" forever — D8);
  // with a shown translation it holds as complete (D8).
  if (t.guardDropped) return t.translated.trim() ? "complete" : "hidden";
  if (t.failed) return "failed";
  // Dec 13 parity D1: a same-language FINAL must not hide a
  // speculative translation already shown — the user read that
  // line; heard-only applies only when no translation exists.
  if (t.sameLanguage && !t.translated.trim()) return "heard-only";
  if (t.sameLanguage && t.translated.trim()) return "complete";
  if (t.final && t.translated.trim()) return "complete";
  // Dec 11 hold round: a final turn with heard text but no
  // translation is FAILED (visible + retry), never hidden — the
  // old "hidden" state silently swallowed real spoken turns
  // (phone test: old turn stuck on screen, newer ones missing).
  if (t.final && t.heard.trim()) return "failed";
  if (t.final) return "hidden";
  if (t.translated.trim()) return "complete";
  if (t.delayed && t.heard.trim()) return "delayed";
  if (t.heard.trim()) return "translating";
  return "hidden";
}

/**
 * Dec 13 translation-quality round: the language badge is the
 * SPEAKER'S SELECTED language (fromLang), never the detected
 * language of a code-mixed utterance and never the target.
 * The Gujarati guest who opened in Hindi ("तुम क्यों हिंदी में
 * बात कर रहे हो? ના હું તો ગુજરાતીમાં બોલી") badged HI because
 * detection/script won over her selection — the user read that
 * as the app translating the wrong way. Detected/script is
 * only a fallback when the speaker's selection is unknown.
 */
/**
 * Dec 20 realtime dedupe: one utterance split by engine
 * segmentation rendered as a final card PLUS a duplicate LIVE
 * card still "Translating…" — the live heard text repeated the
 * final card's Gujarati tail and extended it ("…વાત કરતા હોઈએ
 * ને તો બહુ" -> "…વાત કરતા હોઈએ ને તો બહુ શું કહેવાય પ્રોપર
 * બોલવું"). Adjacent same-peer turns whose text overlaps
 * substantially (containment or a >=4-word shared sequence
 * covering >=60% of the shorter side, within 60 s) are ONE
 * turn for display: heard = the longer original, translated =
 * the final's translation with the leaked overlapping source
 * segment removed (or the live translation when it lands),
 * final only when both are final — so the merged card shows
 * Translating… until the extension's translation arrives, then
 * completes in place. Genuine repeats minutes later, other
 * peers, and non-overlapping turns never merge. Store is
 * untouched; this is the feed projection only.
 */
function feedWords(text: string): string[] {
  return text.trim().toLowerCase().replace(/[.,!?;:।॥"“”‘’()]/g, " ").split(/\s+/).filter(Boolean); // no cap: truncating hid divergent tails >80 words (QA r2)
}
/** True extension only (QA Dec 20 NO-SHIP D1): the shorter
 * heard text is strictly contained in the longer (split
 * utterance re-heard whole). Divergent tails (negation flip,
 * market vs office), identical genuine repeats, and formulaic
 * shared openings never merge. String containment on capped
 * word lists keeps render cost bounded and position-free. */
function isExtension(a: string, b: string): boolean {
  const wa = feedWords(a); const wb = feedWords(b);
  if (wa.length < 4 || wb.length < 4 || wa.length === wb.length) return false;
  const [shorter, longer] = wa.length < wb.length ? [wa, wb] : [wb, wa];
  return (" " + longer.join(" ") + " ").includes(" " + shorter.join(" ") + " ");
}
function stripLeakedTail(text: string, other: string): string {
  // Only a leaked segment that is the translation's TAIL is
  // stripped; quoted text mid-sentence stands (QA D1/D3).
  const words = text.trim().split(/\s+/).filter(Boolean);
  const norm = words.map((w) => w.toLowerCase().replace(/[.,!?;:।॥"“”‘’()]/g, ""));
  const otherWords = feedWords(other);
  for (let len = Math.min(norm.length, otherWords.length); len >= 4; len--) {
    if (norm.slice(norm.length - len).join(" ") === otherWords.slice(0, len).join(" ") ||
        norm.slice(norm.length - len).join(" ") === otherWords.slice(otherWords.length - len).join(" ")) {
      return words.slice(0, words.length - len).join(" ").trim();
    }
  }
  return text;
}
export function dedupeFeedTurns(turns: TranscriptTurn[]): TranscriptTurn[] {
  const out: TranscriptTurn[] = [];
  for (const t of turns) {
    // Dec 26: one display row per canonical utterance. A later
    // copy (sync twin / rescue / late final alias) merges into
    // the FIRST row's position — visible rows never reposition,
    // swap or double; missing sides fill in, final wins.
    if (t.canonicalId) {
      const idx = out.findIndex(
        (o) => o.peerId === t.peerId && o.canonicalId === t.canonicalId,
      );
      if (idx >= 0) {
        const prev = out[idx];
        // Dec 26 fix round 2: the fuller / corrected FINAL wins
        // per side — a later copy carrying the complete or
        // corrected wording must not lose to an earlier shorter
        // final just because it arrived first, and an interim
        // copy never rewrites a final side. chooseHeldText owns
        // the correction/truncation discipline.
        const heard =
          prev.heardFinal && !t.heardFinal
            ? prev.heard
            : chooseHeldText(prev.heard, t.heard, { final: t.heardFinal === true });
        const translated =
          prev.final && !t.final
            ? prev.translated
            : chooseHeldText(prev.translated, t.translated, { final: t.final });
        out[idx] = {
          ...prev,
          heard,
          translated,
          final: prev.final || t.final,
          heardFinal: prev.heardFinal || t.heardFinal,
          heardFinalAt: prev.heardFinalAt ?? t.heardFinalAt,
          detectedLang: prev.detectedLang ?? t.detectedLang,
          sameLanguage: prev.sameLanguage && t.sameLanguage ? true : prev.sameLanguage ?? t.sameLanguage,
          failed: prev.final || t.final ? undefined : prev.failed && t.failed ? true : undefined,
          delayed: prev.final || t.final ? false : prev.delayed || t.delayed,
        };
        continue;
      }
    }
    const prev = out[out.length - 1];
    const overlaps =
      prev !== undefined &&
      prev.peerId === t.peerId &&
      Math.abs(t.at - prev.at) <= 60_000 &&
      isExtension(prev.heard, t.heard);
    if (!prev || !overlaps) { out.push({ ...t }); continue; }
    const heard = feedWords(t.heard).length > feedWords(prev.heard).length ? t.heard : prev.heard;
    let translated = prev.translated;
    if (t.translated.trim() && (t.final || !translated.trim())) translated = t.translated;
    translated = stripLeakedTail(translated, t.heard);
    out[out.length - 1] = {
      ...prev, heard, translated,
      final: t.final, // latest constituent decides (QA r2 R1: chain A final + B interim + C final completes)
      at: Math.max(prev.at, t.at),
      heardFinal: prev.heardFinal || t.heardFinal,
      failed: prev.failed && t.failed ? true : undefined,
      sameLanguage: prev.sameLanguage && t.sameLanguage ? true : undefined,
    };
  }
  return out;
}

export function turnBadgeLang(
  t: Pick<TranscriptTurn, "heard" | "detectedLang" | "fromLang">,
): Lang | null {
  if (t.fromLang) return t.fromLang;
  const script = dominantScriptLang(t.heard);
  if (script && script !== "en") return script;
  return t.detectedLang ?? script ?? null;
}

/**
 * Dec 13: enrich a final turn-sync patch with BOTH sides from
 * the sender's store. Interim syncs throttle and a heard sync
 * can be lost (data channel down, page script guard); the final
 * sync must re-carry the heard original (and the translation,
 * when known) so the speaker's phone renders the complete turn
 * — original + translation — never an orphaned half.
 */
export function enrichSyncPatch(
  turns: TranscriptTurn[],
  speakerPeerId: string,
  turnId: string,
  patch: TranscriptTurnPatch,
): TranscriptTurnPatch {
  const isFinal =
    patch.heardFinal === true || patch.translatedFinal === true;
  if (!isFinal) return patch;
  const stored = turns.find((t) => t.peerId === speakerPeerId && t.id === turnId);
  if (!stored) return patch;
  const out: TranscriptTurnPatch = { ...patch };
  if (out.heard === undefined && stored.heard.trim()) {
    out.heard = stored.heard;
    out.heardFinal = stored.heardFinal === true || patch.translatedFinal === true;
  }
  if (out.translated === undefined && stored.translated.trim()) {
    out.translated = stored.translated;
    out.translatedFinal = stored.final === true;
  }
  return out;
}

/** Dec 11 hold round: strip a leaked language-label prefix
 * ("English: …" / "Hindi: …") from transcript text. The speaker
 * chip + language badge already name the language; the prefix
 * inside the bubble is STT/LLM label leakage (Dec 11 screenshot). */
const LANG_LABEL_PREFIX_RE = /^(english|hindi|telugu|gujarati)\s*:\s*/i;
export function stripLangLabelPrefix(text: string): string {
  return text.trim().replace(LANG_LABEL_PREFIX_RE, "").trim();
}

/** Dec 11 hold round: what the page must do with an interim row
 * whose engine turn terminally dropped. Only true no-speech /
 * bleed rows may be removed (they were never the speaker's turn);
 * a row whose speculative translation was already shown promotes
 * to final (the user read it — it must hold); a heard-only row
 * becomes failed+retry. Never silent loss. */
export type HoldAction = "remove" | "promote-final" | "hold-failed" | "guard-drop" | "retract";
export function holdActionForDroppedTurn(
  turn: Pick<TranscriptTurn, "heard" | "translated" | "final">,
  outcome: string,
  detail?: string | null,
): HoldAction {
  // Dec 16: an unconfirmed rms~0 invented final retracts its
  // shown row (echo-class force-remove + sync), even though the
  // speculative translation was read. Genuine quiet speech at
  // real energy keeps the Dec 13 hold below.
  if (detail?.startsWith("retract-invented")) return "retract";
  // Fix round 2 (QA NO-SHIP D4): language-lock / bleed rows are
  // never the speaker's turn — a foreign-script hallucination or
  // the other peer's voice re-entering the mic. A shown
  // speculative translation of one must NOT promote to a held
  // final at ANY energy (real-energy rows promoted before);
  // retract the row + sync the removal, echo-class.
  if (outcome === "dropped-bleed" || detail?.includes("language-lock")) {
    return "retract";
  }
  // Dec 16: quiet single-leg final dropped unconfirmed at real
  // energy — shown speculative must NOT promote to a held final
  // (that was the bypass); hold failed/retry for rescue instead.
  if (outcome === "dropped-quiet-speech" && turn.translated.trim()) {
    return "hold-failed";
  }
  // Dec 13 holding round (phone test ~16:10 EST): a speculative
  // translation the user already READ must never vanish because
  // the final leg was guard-dropped (quiet host Telugu at rms
  // 0.002-0.006: speculative rendered in 281-524 ms, then the
  // hallucination guard dropped the final and the row was
  // force-removed). Shown text outranks every guard outcome —
  // promote to a held final. This supersedes the Dec 11 D5
  // terminal guard-drop for rows with a shown translation;
  // echo rows are a different path (removeForce, page echo
  // guard) and still delete.
  if (turn.translated.trim()) return "promote-final";
  // Heard-only quiet/duplicate: the interim original was also
  // user-visible. Hold it heard-final and rescue-translate it
  // (caption-first) instead of erasing it.
  if (
    (outcome === "dropped-duplicate" || outcome === "dropped-quiet-speech") &&
    turn.heard.trim()
  ) {
    return "hold-failed";
  }
  if (outcome === "dropped-duplicate" || outcome === "dropped-quiet-speech") {
    return "guard-drop";
  }
  // Dec 11 hold fix round 2 (D8): bleed / no-speech with a shown
  // translation HOLDS (promote) — a false-positive classification
  // must not delete a turn the user already read. Without a shown
  // translation the row removes, heard-final or not, so it never
  // sticks open "Translating…" (the old heardFinal skip).
  if (outcome === "dropped-no-speech-detected" || outcome === "dropped-bleed") {
    return turn.translated.trim() ? "promote-final" : "remove";
  }
  if (turn.translated.trim()) return "promote-final";
  if (turn.heard.trim()) return "hold-failed";
  return "remove";
}

/** Dec 11 hold round: auto-scroll decision. A new final turn (or
 * a brand-new turn) always pins the feed to live — the latest
 * turn is never left below the fold showing an old translation.
 * Interim growth of the same turn respects a deliberate
 * scroll-up (behind) so reading history is not yanked away. */
export function shouldAutoScrollFeed(opts: {
  behind: boolean;
  prevFinalCount: number;
  finalCount: number;
  prevTurnCount: number;
  turnCount: number;
}): boolean {
  // Dec 26: interim text updates arrive many times/sec;
  // scrolling on each made the feed jump/blink and windows
  // appear to expand while reading. Scroll only when a new
  // turn appears or a turn finalises; interim growth stays put.
  void opts.behind;
  return opts.finalCount > opts.prevFinalCount || opts.turnCount > opts.prevTurnCount;
}

/**
 * Dec 9: the feed lines for one turn, from the turn itself —
 * the single place the 2-line contract is computed, so the
 * caption card, the history strip and the feed list can never
 * drift apart. Returns [] for a turn that must not be shown
 * yet (no heard text, or final with no translation and not
 * same-language). `heardLangName` is the display name of
 * `t.detectedLang ?? t.fromLang` (e.g. "Hindi"); the caller
 * owns the LANG_NAME lookup.
 */
export function twoLineFeedLines(t: TranscriptTurn, heardLangName: string): string[] {
  const state = turnFeedState(t);
  if (state === "hidden") return [];
  // Dec 11 hold round: NO "{Lang}: " prefix inside the bubble —
  // the card chip + EN/HI badge carry the language (reference
  // layout). heardLangName stays in the signature for callers;
  // a leaked label in the text itself is stripped.
  void heardLangName;
  const line1 = stripLangLabelPrefix(t.heard);
  const line2 = stripLangLabelPrefix(t.translated);
  if (state === "heard-only") return line1 ? [line1] : [];
  if (state === "translating" || state === "delayed") return line1 ? [line1] : [];
  // Dec 11 hold fix round 2 (D4): a FAILED turn keeps showing a
  // speculative translation the user already read, under the
  // retry block the render adds — terminal failure must not
  // hide shown text (the original vanishing complaint). With no
  // speculative it is the heard line only, as before.
  if (state === "failed") return line2 ? [line1, line2] : [line1];
  return [line1, line2];
}

/**
 * Dec 13 fine-tune (user: "fine tune so the translation hold
 * on screen on our side, with meaning and context"): the
 * client-side held-text revision policy. A row the user is
 * reading must never flicker, shrink, double its opening, or
 * vanish; a revision lands only when it is meaning-complete
 * and at least as good as what is shown.
 * - Interim: grows, or corrects at the same word count with
 *   high overlap; a shorter interim never replaces.
 * - Final: replaces when comparably complete (>=70% of the
 *   shown word count), when it carries a correction signal
 *   the shown text lacks (negation / number), or when the
 *   shown text was never meaning-complete. A final that is
 *   a truncation of, or dramatically shorter than, a shown
 *   meaning-complete line keeps the shown line (the turn
 *   still closes) — longest meaning-complete version wins.
 * - A final/interim that drops a number the shown line
 *   carried is shorter-worse and does not replace it.
 */
const NEGATION_TOKENS = new Set([
  "no", "not", "never", "dont", "cant", "wont", "isnt", "arent",
  "didnt", "doesnt", "havent", "hasnt", "couldnt", "wouldnt",
  "shouldnt", "wasnt", "werent", "aint", "without",
  "नहीं", "मत", "nahi", "nahin",
  "కాదు", "లేదు", "వద్దు", "kaadu", "ledu",
  // Telugu negative verb forms (QA R1): affirmative వస్తాను
  // also ends -ను, so curated stems, never a suffix rule.
  "రాను", "రాదు", "రాలేను", "వెళ్ళను", "వెళ్లను", "వెళ్ళదు", "వెళ్లదు",
  "చేయను", "చేయదు", "తెలియదు", "కుదరదు", "అవదు", "ఇవ్వను",
  "తీసుకోను", "చూడను", "వినను", "అనను", "పెట్టను", "రాయను",
  // Person/past paradigm for the listed verbs (QA S2).
  "రాడు", "రావు", "రారు", "వెళ్ళడు", "వెళ్లడు", "చేయడు", "చెప్పను",
  "మాట్లాడను", "తినను", "అవ్వదు", "రాలేదు", "వెళ్ళలేదు", "వెళ్లలేదు",
  "చేయలేదు", "చెప్పలేదు", "తినలేదు", "చూడలేదు", "వినలేదు",
  "નહીં", "નથી", "nahi",
]);
const NUMBER_WORDS = new Set([
  "one","two","three","four","five","six","seven","eight","nine","ten",
  "eleven","twelve","thirteen","fourteen","fifteen","sixteen","seventeen","eighteen","nineteen","twenty","thirty","forty","fifty","hundred","thousand",
  "lakh","crore","ఒకటి","రెండు","మూడు","నాలుగు","ఐదు","ఆరు","ఏడు","ఎనిమిది","తొమ్మిది","పది","ఇరవై","ముప్పై","వంద","వెయ్యి","లక్ష",
  "एक","दो","तीन","चार","पाँच","छह","सात","आठ","नौ","दस","बीस","सौ","हज़ार",
  "એક","બે","ત્રણ","ચાર","પાંચ","છ","સાત","આઠ","નવ","દસ","સો","હજાર",
  "ek","do","teen","char","paanch","das","sau","hazaar",
]);
function heldWords(text: string): string[] {
  // QA R1: strip apostrophes INSIDE words first so can't ->
  // cant matches NEGATION_TOKENS (was "can t", never matched).
  return text
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[.,!?;:।"“”‘’()]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}
function isMeaningComplete(text: string): boolean {
  const t = text.trim();
  return /[.!?।]$/.test(t) || heldWords(t).length >= 5;
}
function hasCorrectionSignal(shown: string, incoming: string): boolean {
  const shownWords = new Set(heldWords(shown));
  const incomingWords = heldWords(incoming);
  if (
    incomingWords.some(
      (w) => !shownWords.has(w) && (NEGATION_TOKENS.has(w) || /\d/.test(w)),
    )
  ) {
    return true;
  }
  // QA R2: number-WORD change (five -> six, ఐదు -> ఆరు) is a
  // correction too. Homographs one/do excluded as signals.
  const numTokens = (words: string[]) =>
    words.filter(
      (w) => (/\d/.test(w) || NUMBER_WORDS.has(w)) && w !== "one" && w !== "do",
    );
  const shownNums = numTokens(heldWords(shown));
  const incomingNums = numTokens(incomingWords);
  return (
    shownNums.length > 0 &&
    incomingNums.length > 0 &&
    incomingNums.some((w) => !shownNums.includes(w))
  );
}
function dropsNumber(shown: string, incoming: string): boolean {
  // QA D1: a CHANGED number is a correction, not a drop —
  // speculative "at 5" corrected by final "at 6" must win.
  // Only a final carrying no number at all dropped it.
  const incomingWords = heldWords(incoming);
  const countNums = (words: string[]) =>
    words.filter((w) => /\d/.test(w) || NUMBER_WORDS.has(w)).length;
  const shownCount = countNums(heldWords(shown));
  const incomingCount = countNums(incomingWords);
  // QA R5: one changed number must not license dropping a
  // second number ("Pay 2000 at 5" -> "Pay at 6").
  if (shownCount > incomingCount) return true;
  return false;
}
function negationFlip(shown: string, incoming: string): boolean {
  const has = (t: string) => heldWords(t).some((w) => NEGATION_TOKENS.has(w));
  return has(shown) !== has(incoming);
}
/** Collapse a doubled opening produced by cumulative-delta
 * accumulation ("We will go tomorrow We will go today
 * morning" -> "We will go today morning"): when the opening
 * >=3 words recur and the recurrence carries the rest of the
 * sentence, the later (revised) copy is the sentence. */
export function collapseDoubledOpening(text: string): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length < 7) return text.trim();
  const norm = (w: string) => w.toLowerCase().replace(/[.,!?;:।]/g, "");
  for (let k = Math.min(6, Math.floor(words.length / 2)); k >= 3; k--) {
    const opening = words.slice(0, k).map(norm).join(" ");
    for (let i = k; i + k <= words.length; i++) {
      if (words.slice(i, i + k).map(norm).join(" ") === opening) {
        // Only collapse when the first copy is not already a
        // complete sentence of its own (terminal punctuation
        // before the recurrence = genuine repetition).
        if (/[.!?।]$/.test(words[i - 1])) return text.trim();
        // QA D2: genuine repeat/extension stands — if the
        // second copy starts with the ENTIRE first segment
        // ("I love you I love you very much") it is speech,
        // not accumulation. Collapse only the revision shape:
        // second copy changes a word inside the first segment.
        // QA R4: trailing repeat with nothing after the
        // opening ("...tomorrow morning we will go") must not
        // collapse the row to that fragment.
        if (i + k >= words.length) return text.trim();
        const firstSeg = words.slice(0, i).map(norm).join(" ");
        const secondStart = words.slice(i, i + i).map(norm).join(" ");
        if (secondStart === firstSeg) return text.trim();
        return words.slice(i).join(" ");
      }
    }
  }
  return text.trim();
}
export function chooseHeldText(
  shown: string,
  incomingRaw: string,
  opts: { final: boolean },
): string {
  const incoming = collapseDoubledOpening(incomingRaw);
  if (!incoming.trim()) return shown;
  if (!shown.trim()) return incoming;
  const shownWords = heldWords(shown);
  const incomingWords = heldWords(incoming);
  if (shownWords.join(" ") === incomingWords.join(" ")) return incoming;
  // Truncation: incoming is the shown line cut short.
  if (
    incomingWords.length < shownWords.length &&
    shownWords.slice(0, incomingWords.length).join(" ") === incomingWords.join(" ")
  ) {
    return shown;
  }
  if (!opts.final) {
    // QA D3: interim negation correction lands even when
    // shorter ("I will not come" -> "I will come"), given
    // high overlap — it is a correction, not a shrink.
    if (negationFlip(shown, incoming)) {
      const shared = incomingWords.filter((w) => shownWords.includes(w)).length;
      if (shared >= Math.ceil(incomingWords.length * 0.6)) return incoming;
    }
    if (incomingWords.length > shownWords.length) return incoming;
    if (incomingWords.length === shownWords.length) {
      const shared = incomingWords.filter((w) => shownWords.includes(w)).length;
      // Same-length correction of a word or two lands; a
      // wholesale different line is a stale/other fragment.
      if (shared >= Math.ceil(shownWords.length * 0.6)) return incoming;
    }
    return shown;
  }
  // Final.
  // QA S3: a correction (changed number / negation flip)
  // with high overlap and >=50% length outranks the
  // second-number-drop guard ("train at five from platform
  // four" -> "train at six" wins; "Pay 2000 at 5" -> "Pay
  // at 6" is too short/low-overlap and stays held).
  const sharedFinal = incomingWords.filter((w) => shownWords.includes(w)).length;
  if (
    (hasCorrectionSignal(shown, incoming) || negationFlip(shown, incoming)) &&
    incomingWords.length >= Math.ceil(shownWords.length * 0.5) &&
    sharedFinal >= Math.ceil(incomingWords.length * 0.5)
  ) {
    return incoming;
  }
  if (dropsNumber(shown, incoming) && incomingWords.length <= shownWords.length) {
    return shown;
  }
  if (incomingWords.length >= Math.ceil(shownWords.length * 0.7)) return incoming;
  if (hasCorrectionSignal(shown, incoming)) return incoming;
  // QA D3: negation REMOVAL is also a correction — a final
  // flipping negation with high overlap wins over shown.
  if (negationFlip(shown, incoming)) {
    const shared = incomingWords.filter((w) => shownWords.includes(w)).length;
    if (shared >= Math.ceil(incomingWords.length * 0.5)) return incoming;
  }
  if (!isMeaningComplete(shown)) return incoming;
  return shown;
}

/** Normalise text for duplicate comparison: case, spacing and
 * surrounding whitespace must not hide the same translation
 * arriving twice. */
function normText(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Delivered finals, shared by every engine (the page passes its
 * map in). Dec 9 (V5 seamless fix): keyed on the (heard,
 * translated) PAIR, not on translated text alone — two different
 * utterances legitimately translate to identical text
 * ("Gracias." → "Thank you." then "Thank you." → "Thank you."),
 * and the old translated-only key dropped the second one and
 * shifted every later pairing by one turn (Dec 9 phone test).
 * The value still records the heard text, so an id-less (FIFO)
 * writer keeps the Dec 4 late-re-delivery guard below — and the
 * turn id it was delivered for, so a GENUINE repeat (the same
 * pair spoken again on a different turn) is kept: a pair is a
 * re-delivery only when it arrives for the SAME turn again. */
export type DeliveredFinals = Map<string, { heard: string; at: number; turnId?: string }>;
/** A delivered final stops counting as a duplicate after this
 * long — the same sentence said again much later is a genuine
 * repeat, not a re-delivery. */
export const DELIVERED_FINAL_TTL_MS = 120_000;

/** The delivered-finals key for one (heard, translated) pair. */
export function deliveredFinalKey(heard: string, translated: string): string {
  return `${normText(heard)}\n${normText(translated)}`;
}

export function applyTranscriptTurnPatch(
  turns: TranscriptTurn[],
  peerId: string,
  fromLang: Lang | null,
  origPatch: TranscriptTurnPatch,
  makeId: () => string,
  delivered?: DeliveredFinals,
  nowMs?: number,
): { turns: TranscriptTurn[]; patched: TranscriptTurn; dropped?: boolean } {
  const next = turns.map((t) => ({ ...t }));
  // Dec 6 UAT (room 6yec32): a heard patch of "." / "00" — what
  // Whisper and Gemini return for silence — is NO SPEECH, not a
  // turn. Drop it outright: no turn is created, no caption
  // mirrors it. (Callers guard before noteHeard too, so the diag
  // never counts it as heard or missed.) An empty heard ("")
  // still applies — it clears a caption. A translated patch
  // riding along keeps its half; only the heard half is dropped.
  // Dec 13 translation-quality: a stray hallucinated token
  // tacked after a complete sentence (guest heard "...બોલી.
  // इंदू") never enters the store — heard or translated,
  // interim or final, local or synced — so it can neither
  // render nor be carried into the other side. Same-script
  // trailing words stand (vocatives are real speech).
  let patch: TranscriptTurnPatch = {
    ...origPatch,
    ...(origPatch.heard !== undefined
      ? { heard: stripStrayTrailingToken(origPatch.heard) }
      : {}),
    ...(origPatch.translated !== undefined
      ? { translated: stripStrayTrailingToken(origPatch.translated) }
      : {}),
  };
  if (!patch.provisional && patch.heard !== undefined && patch.heard.trim() !== "" && !hasSpeechText(patch.heard)) {
    if (patch.translated === undefined) {
      const last = next[next.length - 1];
      if (!last) {
        return {
          turns: next,
          patched: { id: "none", peerId, fromLang, heard: "", translated: "", final: false, at: Date.now() },
          dropped: true,
        };
      }
      return { turns: next, patched: last, dropped: true };
    }
    patch = { ...patch, heard: undefined };
  }
  // Dec 11 fix round (D3): a remove patch deletes the interim
  // row of a guard-dropped turn (see TranscriptTurnPatch.remove).
  // Existing non-final turn by id only; anything else is dropped.
  // Dec 11 hold fix round 2 (D5/D8): a guardDropped patch marks
  // an existing turn terminally guard-dropped and closes it —
  // hidden with no shown translation, complete-holding with one,
  // never rescuable. Unknown id: dropped, never a phantom turn.
  // Dec 13 echo-hardening: a patch carrying BOTH remove and
  // guardDropped is a removal (echo row) — the remove branch
  // below owns it, force included.
  if (patch.clearTranslated === true) {
    const cidx = patch.turnId
      ? next.findIndex((t) => t.peerId === peerId && t.id === patch.turnId)
      : -1;
    if (cidx < 0) {
      const last = next[next.length - 1];
      return {
        turns: next,
        patched: last ?? { id: "none", peerId, fromLang, heard: "", translated: "", final: false, at: Date.now() },
        dropped: true,
      };
    }
    const crow = next[cidx];
    if (!crow.final) crow.translated = "";
    // Round 3 QA (D5 seq race): the clear is newer than every
    // interim it abandons — advance translatedSeq so a throttled
    // trailing interim sync (150 ms window) landing after the
    // clear reads stale and cannot re-add the abandoned text on
    // the speaker's phone. A fresher interim (higher patchSeq,
    // the fallback leg) still lands.
    if (patch.patchSeq !== undefined) {
      crow.translatedSeq = Math.max(crow.translatedSeq ?? 0, patch.patchSeq);
    }
    return { turns: next, patched: crow };
  }
  if (patch.guardDropped === true && patch.remove !== true) {
    const gidx = patch.turnId
      ? next.findIndex((t) => t.peerId === peerId && t.id === patch.turnId)
      : -1;
    if (gidx < 0) {
      const last = next[next.length - 1];
      return {
        turns: next,
        patched: last ?? { id: "none", peerId, fromLang, heard: "", translated: "", final: false, at: Date.now() },
        dropped: true,
      };
    }
    const grow = next[gidx];
    if (grow.final && !grow.failed) return { turns: next, patched: grow, dropped: true };
    // Dec 13 holding: a guardDropped mark must never hide a
    // translation already shown — it holds complete instead.
    if (!grow.translated.trim()) grow.guardDropped = true;
    grow.final = true;
    grow.heardFinal = true;
    return { turns: next, patched: grow };
  }
  if (patch.remove === true) {
    const ridx = patch.turnId
      ? next.findIndex((t) => t.peerId === peerId && t.id === patch.turnId)
      : -1;
    // Dec 13 echo-hardening: removeForce deletes even a FINAL
    // row — an echo turn whose heard-final lands after its
    // translated-final (row already closed) is still not the
    // speaker's turn and must not hold. Plain remove keeps the
    // hold semantics below (a read genuine row never deletes).
    if (ridx < 0 || (next[ridx].final && patch.removeForce !== true)) {
      const last = next[next.length - 1];
      return {
        turns: next,
        patched: last ?? { id: "none", peerId, fromLang, heard: "", translated: "", final: false, at: Date.now() },
        dropped: true,
      };
    }
    // Dec 11 hold round: a remove must never delete a row the
    // user already read. Shown speculative translation promotes
    // to final (immutable from here); heard-only speech becomes
    // failed + heardFinal (retry/rescue can still land it);
    // only a row with neither is actually removed. The page
    // still sends remove only for true no-speech/bleed outcomes
    // (holdActionForDroppedTurn) — this is the store-level net
    // for sync/remove races from the other phone.
    const row = next[ridx];
    if (patch.removeForce === true) {
      const [forced] = next.splice(ridx, 1);
      return { turns: next, patched: forced };
    }
    if (row.translated.trim()) {
      row.final = true;
      row.heardFinal = true;
      return { turns: next, patched: row };
    }
    if (row.heard.trim() && hasSpeechText(row.heard)) {
      row.failed = true;
      row.final = true;
      row.heardFinal = true;
      row.heardFinalAt = row.heardFinalAt ?? Date.now();
      return { turns: next, patched: row };
    }
    const [removed] = next.splice(ridx, 1);
    return { turns: next, patched: removed };
  }
  // Astra Dec 20: Delayed job-state patch — existing non-final
  // turn by id only, never creates a row, never un-closes one.
  if (patch.delayed !== undefined && patch.heard === undefined && patch.translated === undefined && patch.failed === undefined) {
    const didx = patch.turnId
      ? next.findIndex((t) => t.peerId === peerId && t.id === patch.turnId)
      : -1;
    if (didx < 0) {
      const last = next[next.length - 1];
      return {
        turns: next,
        patched: last ?? { id: "none", peerId, fromLang, heard: "", translated: "", final: false, at: Date.now() },
        dropped: true,
      };
    }
    const dtarget = next[didx];
    if (dtarget.final || dtarget.guardDropped) {
      return { turns: next, patched: dtarget, dropped: true };
    }
    dtarget.delayed = patch.delayed;
    return { turns: next, patched: dtarget };
  }
  // Dec 10 (guest-stall fix): a failed / un-failed patch only
  // ever touches an EXISTING turn, by id. It never creates one
  // — a failed patch for an unknown id is dropped (no-speech /
  // dedup / bleed drops never entered the feed, so there is no
  // turn to mark; a synced failure whose heard sync never
  // arrived has no turn either). `failed: true` closes the turn
  // (final=true); `failed: false` reopens a FAILED turn only —
  // it never un-finals a completed turn. A failure for a turn
  // already closed with a translation is stale and dropped.
  if (patch.failed !== undefined) {
    const fidx = patch.turnId
      ? next.findIndex((t) => t.peerId === peerId && t.id === patch.turnId)
      : -1;
    if (fidx < 0) {
      const last = next[next.length - 1];
      return {
        turns: next,
        patched: last ?? { id: "none", peerId, fromLang, heard: "", translated: "", final: false, at: Date.now() },
        dropped: true,
      };
    }
    const ftarget = next[fidx];
    if (ftarget.guardDropped) return { turns: next, patched: ftarget, dropped: true };
    if (patch.failed === true) {
      if (ftarget.final) return { turns: next, patched: ftarget, dropped: true };
      ftarget.failed = true;
      ftarget.final = true;
      ftarget.delayed = false;
    } else {
      if (!ftarget.failed) return { turns: next, patched: ftarget, dropped: true };
      ftarget.failed = false;
      ftarget.final = false;
      ftarget.delayed = false;
    }
    // A failed patch carries no heard/translated half — return
    // here. (No caller combines failed with text today; if one
    // ever does, the halves below run on the updated target.)
    if (patch.heard === undefined && patch.translated === undefined) {
      return { turns: next, patched: ftarget };
    }
  }
  const openIndices = (): number[] => {
    const idx: number[] = [];
    for (let i = 0; i < next.length; i++) {
      if (next[i].peerId === peerId && !next[i].final) idx.push(i);
    }
    return idx;
  };
  const newTurn = (idOverride?: string): TranscriptTurn => {
    const t: TranscriptTurn = {
      id: idOverride ?? makeId(),
      peerId,
      fromLang,
      heard: "",
      translated: "",
      final: false,
      at: Date.now(),
    };
    // Dec 11 hold round + fix round 2 (D1): insert in engine
    // order — (session epoch, sequence). A late-arriving earlier
    // turn (sync throttle, rescue, late final creating its row,
    // or a pre-restart session's straggler) must land BEFORE
    // later turns of the same peer, not append after them; a
    // restarted session's epoch sorts after the old session's, so
    // its seq-1 turn appends after the old finals instead of
    // colliding with / inserting before them. Id-less rows keep
    // append order.
    const key = engineTurnOrderKey(t.id);
    let insertAt = next.length;
    if (key !== null) {
      for (let i = 0; i < next.length; i++) {
        if (next[i].peerId !== peerId) continue;
        const other = engineTurnOrderKey(next[i].id);
        if (other !== null && (other[0] > key[0] || (other[0] === key[0] && other[1] > key[1]))) {
          insertAt = i;
          break;
        }
      }
    }
    next.splice(insertAt, 0, t);
    return t;
  };
  // Dec 11 hold fix round 2 (D9 adoption ordering): an id-less
  // open row adopted by an engine id must move to that id's
  // ordered position among the peer's turns, not stay wherever
  // FIFO opened it (adopted v4-…-1 after existing …-2).
  const repositionAdopted = (row: TranscriptTurn): void => {
    const key = engineTurnOrderKey(row.id);
    if (key === null) return;
    const from = next.indexOf(row);
    if (from < 0) return;
    next.splice(from, 1);
    let insertAt = next.length;
    for (let i = 0; i < next.length; i++) {
      if (next[i].peerId !== peerId) continue;
      const other = engineTurnOrderKey(next[i].id);
      if (other !== null && (other[0] > key[0] || (other[0] === key[0] && other[1] > key[1]))) {
        insertAt = i;
        break;
      }
    }
    next.splice(insertAt, 0, row);
  };
  // Dec 9: attach BY ENGINE TURN ID when the patch carries one.
  // The id is unique per engine turn, so an out-of-order or late
  // translation lands on its own turn even when an older turn is
  // still open — FIFO can never shift it. A patch for an id that
  // does not exist yet opens that turn (the heard-final may have
  // been dropped by a guard upstream while the translation
  // survived). A patch for an already-CLOSED turn is ignored
  // (dropped): the turn already shows its translation, and
  // writing onto it would corrupt the next open turn.
  const idIndex = patch.turnId
    ? next.findIndex((t) => t.peerId === peerId && t.id === patch.turnId)
    : -1;
  const now = nowMs ?? Date.now();
  let patched: TranscriptTurn | null = null;
  const stampMeta = (target: TranscriptTurn): void => {
    if (patch.detectedLang !== undefined && patch.detectedLang !== null) {
      target.detectedLang = patch.detectedLang;
    }
    if (patch.turnRms !== undefined) target.turnRms = patch.turnRms;
    if (patch.sameLanguage === true) target.sameLanguage = true;
    if (patch.canonicalId) target.canonicalId = patch.canonicalId;
  };
  if (patch.heard !== undefined) {
    let target: TranscriptTurn;
    let heardHandled = false;
    if (idIndex >= 0) {
      target = next[idIndex];
      if (target.final) {
        // Dec 13: output transcription can finish BEFORE the
        // input transcription final (translated-final closes the
        // turn, heard-final lands after) — dropping the heard
        // patch left translation-only rows with no original
        // (screenshot: Telugu bubble, no original, under Guest).
        // The heard-final for THIS turn id is authoritative for
        // the original line: fill/replace it, keep the closed
        // translation untouched. A non-final heard patch on a
        // closed turn only fills an empty original.
        if (patch.heard.trim() && (patch.heardFinal === true || !target.heard.trim())) {
          target.heard = chooseHeldText(target.heard, patch.heard, {
            final: patch.heardFinal === true,
          });
          if (patch.heardFinal === true) {
            target.heardFinal = true;
            target.heardFinalAt = target.heardFinalAt ?? now;
          }
          stampMeta(target);
          if (patch.translated === undefined) {
            return { turns: next, patched: target };
          }
          patched = target;
        } else if (patch.translated === undefined) {
          return { turns: next, patched: target, dropped: true };
        } else {
          patched = target;
        }
        // Fall through to the translated half (dedup/final
        // guards there still apply); the heard remainder below
        // must not re-apply onto the closed turn.
        heardHandled = true;
      }
    } else if (patch.turnId) {
      // No turn with this id yet: the engine's interim
      // (id-less, FIFO) patches may already have opened one —
      // the latest open turn still waiting for its heard-final
      // IS this turn, so adopt it (stamp the id on) instead of
      // opening a duplicate that would show the partial and the
      // final as two turns.
      const open = openIndices();
      let idx = -1;
      for (let i = open.length - 1; i >= 0; i--) {
        if (!next[open[i]].heardFinal) {
          idx = open[i];
          break;
        }
      }
      if (idx >= 0) {
        target = next[idx];
        target.id = patch.turnId;
        repositionAdopted(target);
      } else {
        target = newTurn(patch.turnId);
      }
    } else {
      // Latest open turn still waiting for its heard-final; a
      // heard-final on an already-final heard side opens a new turn.
      const open = openIndices();
      let idx = -1;
      for (let i = open.length - 1; i >= 0; i--) {
        if (!next[open[i]].heardFinal) {
          idx = open[i];
          break;
        }
      }
      target = idx < 0 ? newTurn() : next[idx];
    }
    if (!heardHandled) {
    // Dec 11 hold round + Dec 13 fine-tune: an interim heard
    // revision never shrinks text already on screen (partial
    // revisions flickered the bubble); the heard-final replaces
    // only when meaning-complete/not shorter-worse.
    // Fix round 2 (D6): a stale interim (patchSeq not newer than
    // the shown text's) never replaces it, however long it is —
    // length alone let a longer stale revision overwrite fresher
    // text ("shows old translations").
    const heardStale =
      patch.heardFinal !== true &&
      patch.patchSeq !== undefined &&
      target.heardSeq !== undefined &&
      patch.patchSeq <= target.heardSeq &&
      patch.heard !== target.heard;
    if (!heardStale) {
      // Dec 13 fine-tune: held-text policy (chooseHeldText) —
      // interim grows/corrects, final replaces only when
      // meaning-complete and not shorter-worse. Legacy
      // caption-clear: an id-less empty heard still clears.
      target.heard =
        patch.heard === "" && !patch.turnId
          ? ""
          : chooseHeldText(target.heard, patch.heard, {
              final: patch.heardFinal === true,
            });
      if (patch.patchSeq !== undefined) {
        target.heardSeq = Math.max(target.heardSeq ?? 0, patch.patchSeq);
      }
    }
    if (patch.heardFinal === true) {
      target.heardFinal = true;
      target.heardFinalAt = now;
    }
    stampMeta(target);
    patched = target;
    }
  }
  if (patch.translated !== undefined) {
    // Re-resolve by id: the heard half of this same patch may
    // just have created the turn (idIndex was computed before
    // it existed), so a stale index would open a duplicate.
    const tidIndex = patch.turnId
      ? next.findIndex((t) => t.peerId === peerId && t.id === patch.turnId)
      : -1;
    let target: TranscriptTurn;
    if (tidIndex >= 0) {
      target = next[tidIndex];
      // Dec 9 pair-key dedup (id path): the SAME (heard,
      // translated) pair already delivered FOR THIS SAME TURN
      // is a late re-delivery — drop it. A DIFFERENT heard text
      // with the same translation is a genuine new turn and is
      // kept: the id proves which turn it belongs to, so the old
      // translated-only guard must not fire here. A genuine
      // repeat of the same pair on a DIFFERENT turn is kept too
      // (the prior entry names its own turn id).
      if (patch.translatedFinal === true && delivered && patch.translated.trim()) {
        const prior = delivered.get(deliveredFinalKey(target.heard, patch.translated));
        const sameTurn =
          prior !== undefined &&
          (prior.turnId !== undefined
            ? prior.turnId === target.id
            : prior.heard === normText(target.heard));
        if (prior && sameTurn && now - prior.at < DELIVERED_FINAL_TTL_MS) {
          return { turns: next, patched: target, dropped: true };
        }
      }
      if (target.final) {
        // Astra Dec 20: a LATE translated-final reconciles a
        // terminal-failed row (watchdog/rescue bound fired, then
        // the retry/alternate leg landed). Idempotent: the
        // delivered-pair check above already dropped an exact
        // re-delivery, and a completed (non-failed) final still
        // drops below — so reconciliation can never duplicate
        // text or re-voice TTS. Guard-dropped rows never revive.
        const reconciles =
          target.failed === true &&
          !target.guardDropped &&
          patch.translatedFinal === true &&
          patch.translated.trim() !== "";
        if (!reconciles) {
          return { turns: next, patched: target, dropped: true };
        }
        target.failed = false;
        target.delayed = false;
        target.final = false; // re-closed by the final below
      }
    } else if (patch.turnId) {
      target = newTurn(patch.turnId);
    } else {
      // FIFO: the oldest open turn with heard text and no
      // translation yet is the one being translated now.
      const open = openIndices();
      let idx = -1;
      for (const i of open) {
        if (next[i].heard.trim()) {
          idx = i;
          break;
        }
      }
      if (idx < 0 && open.length > 0) idx = open[open.length - 1];
      target = idx < 0 ? newTurn() : next[idx];
      // No repeats (Dec 4): a translated-FINAL whose text was
      // already delivered for DIFFERENT heard text is a late
      // re-delivery of an already-closed turn — the rescue (Groq)
      // closed it and Live's slow final is arriving after. It must
      // NOT attach to the next open turn (that is the Dec 4 log's
      // "Say something." x2 / mispaired turns). Drop it; the turn
      // it belongs to already shows the translation. A genuine
      // repeat of the same sentence has the SAME heard text, so it
      // is kept. A final for a turn whose interim is already on
      // screen refines that turn, as before.
      // Dec 9: this translated-only guard runs ONLY on the
      // id-less (FIFO) path — with a turn id the pair-key check
      // above is the guard, and the same translation for a
      // different heard text is legitimate.
      if (patch.translatedFinal === true && delivered) {
        const norm = normText(patch.translated);
        const prior = norm ? delivered.get(deliveredFinalKey(target.heard, patch.translated)) : undefined;
        // Same pair, same turn = re-delivery (drop). Same pair
        // on a different turn = a genuine repeat (keep) — the
        // prior entry names the turn it was delivered for.
        const sameTurn =
          prior !== undefined &&
          (prior.turnId !== undefined
            ? prior.turnId === target.id
            : prior.heard === normText(target.heard));
        if (prior && sameTurn && now - prior.at < DELIVERED_FINAL_TTL_MS) {
          return { turns: next, patched: target, dropped: true };
        }
        // Legacy translated-only check, FIFO path only: the
        // same translated text delivered for different heard
        // text with no turn id to disambiguate is a late
        // re-delivery, not a new turn.
        if (norm && !prior) {
          for (const [k, v] of delivered) {
            const sep = k.indexOf("\n");
            if (sep >= 0 && k.slice(sep + 1) === norm && v.heard !== normText(target.heard) && now - v.at < DELIVERED_FINAL_TTL_MS) {
              return { turns: next, patched: target, dropped: true };
            }
          }
        }
      }
    }
    // Dec 11 hold round: an interim translated patch never
    // blanks or shrinks a translation already shown — stream
    // resets emit ""/shorter replacement text and stale
    // speculative results land after fresher streaming text;
    // both made the translation vanish/flicker instead of
    // holding (Dec 11 phone test). Dec 13 fine-tune: the final
    // replaces only when meaning-complete/not shorter-worse —
    // a truncated final keeps the shown line.
    // Fix round 2 (D6): freshness beats length — an interim
    // whose patchSeq is not newer than the shown translation's
    // (a speculative result based on an older partial) is stale
    // and never replaces fresher streaming text, even when it
    // is longer (QA probe P1: longer stale "…नहीं" overwrote
    // the fresh sentence).
    const translatedStale =
      patch.translatedFinal !== true &&
      patch.patchSeq !== undefined &&
      target.translatedSeq !== undefined &&
      patch.patchSeq <= target.translatedSeq &&
      patch.translated !== target.translated;
    if (!translatedStale && patch.translated.trim()) {
      // Dec 13 fine-tune: held-text policy — a shorter-worse
      // final no longer overwrites a shown meaning-complete
      // translation; the turn still closes below.
      target.translated = chooseHeldText(target.translated, patch.translated, {
        final: patch.translatedFinal === true,
      });
      if (patch.patchSeq !== undefined) {
        target.translatedSeq = Math.max(target.translatedSeq ?? 0, patch.patchSeq);
      }
    }
    // An empty final (same-language / starved leg) never erases a
    // speculative translation already on screen — it holds.
    if (patch.translatedFinal === true) {
      target.final = true;
      target.delayed = false;
      if (target.failed) target.failed = false;
      if (delivered && patch.translated.trim()) {
        // Prune stale entries so the map never grows, then
        // record this final for the duplicate check above.
        for (const [k, v] of delivered) {
          if (now - v.at >= DELIVERED_FINAL_TTL_MS) delivered.delete(k);
        }
        delivered.set(deliveredFinalKey(target.heard, patch.translated), { heard: normText(target.heard), at: now, turnId: target.id });
      }
    }
    stampMeta(target);
    patched = target;
  }
  if (!patched) {
    // Empty patch — nothing to attach to; only reachable from a
    // caller bug. Return the list unchanged, patched = latest turn.
    const last = next[next.length - 1];
    if (last) return { turns: next, patched: last };
    const fresh = newTurn();
    return { turns: next, patched: fresh };
  }
  return { turns: next, patched };
}
