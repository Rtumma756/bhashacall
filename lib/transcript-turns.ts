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
import { hasSpeechText } from "./peer";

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
}

/** Dec 9: the engine turn id carried through a callback, plus
 * the per-turn routing metadata the page stamps onto the turn.
 * Engines pass this as the 3rd callback argument; the page
 * forwards it into the patch. */
export interface EngineTurnMeta {
  turnId: string;
  detectedLang?: Lang | null;
  turnRms?: number;
  sameLanguage?: boolean;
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
export type TurnFeedState = "complete" | "translating" | "heard-only" | "hidden" | "failed";

export function turnFeedState(t: TranscriptTurn): TurnFeedState {
  if (t.failed) return "failed";
  if (t.sameLanguage) return "heard-only";
  if (t.final && t.translated.trim()) return "complete";
  // Dec 11 hold round: a final turn with heard text but no
  // translation is FAILED (visible + retry), never hidden — the
  // old "hidden" state silently swallowed real spoken turns
  // (phone test: old turn stuck on screen, newer ones missing).
  if (t.final && t.heard.trim()) return "failed";
  if (t.final) return "hidden";
  if (t.translated.trim()) return "complete";
  if (t.heard.trim()) return "translating";
  return "hidden";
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
export type HoldAction = "remove" | "promote-final" | "hold-failed";
export function holdActionForDroppedTurn(
  turn: Pick<TranscriptTurn, "heard" | "translated" | "final">,
  outcome: string,
): HoldAction {
  if (outcome === "dropped-no-speech-detected" || outcome === "dropped-bleed") {
    return "remove";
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
  if (!opts.behind) return true;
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
  if (state === "heard-only") return [line1];
  if (state === "translating") return [line1];
  // Dec 10: a failed turn shows its heard line only — the
  // render adds the "Translation unavailable" block itself.
  if (state === "failed") return [line1];
  return [line1, stripLangLabelPrefix(t.translated)];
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
  let patch = origPatch;
  if (patch.heard !== undefined && patch.heard.trim() !== "" && !hasSpeechText(patch.heard)) {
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
  if (patch.remove === true) {
    const ridx = patch.turnId
      ? next.findIndex((t) => t.peerId === peerId && t.id === patch.turnId)
      : -1;
    if (ridx < 0 || next[ridx].final) {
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
    if (patch.failed === true) {
      if (ftarget.final) return { turns: next, patched: ftarget, dropped: true };
      ftarget.failed = true;
      ftarget.final = true;
    } else {
      if (!ftarget.failed) return { turns: next, patched: ftarget, dropped: true };
      ftarget.failed = false;
      ftarget.final = false;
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
    // Dec 11 hold round: insert in engine-sequence order. A
    // late-arriving earlier turn (sync throttle, rescue, late
    // final creating its row) must land BEFORE later turns of
    // the same peer, not append after them — append-only made
    // the feed show turns out of order and the "latest" card
    // was not the latest spoken. Ids are v4-N / groq-N /
    // sync-v4-N; id-less rows keep append order.
    const seqOf = (id: string): number | null => {
      const m = /(?:^|-)(?:v4|groq)-(\d+)$/.exec(id);
      return m ? Number(m[1]) : null;
    };
    const seq = seqOf(t.id);
    let insertAt = next.length;
    if (seq !== null) {
      for (let i = 0; i < next.length; i++) {
        if (next[i].peerId !== peerId) continue;
        const other = seqOf(next[i].id);
        if (other !== null && other > seq) { insertAt = i; break; }
      }
    }
    next.splice(insertAt, 0, t);
    return t;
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
  };
  if (patch.heard !== undefined) {
    let target: TranscriptTurn;
    if (idIndex >= 0) {
      target = next[idIndex];
      if (target.final) {
        return { turns: next, patched: target, dropped: true };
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
    // Dec 11 hold round: an interim heard revision never shrinks
    // text already on screen (partial revisions flickered the
    // bubble); the heard-final is authoritative and replaces.
    if (
      patch.heardFinal === true ||
      !target.heard.trim() ||
      patch.heard.trim().length >= target.heard.trim().length ||
      // Legacy caption-clear: an id-less empty heard still clears.
      (patch.heard === "" && !patch.turnId)
    ) {
      target.heard = patch.heard;
    }
    if (patch.heardFinal === true) {
      target.heardFinal = true;
      target.heardFinalAt = now;
    }
    stampMeta(target);
    patched = target;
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
        return { turns: next, patched: target, dropped: true };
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
    // holding (Dec 11 phone test). The final is authoritative
    // and always replaces, even when shorter.
    if (
      (patch.translatedFinal === true && patch.translated.trim()) ||
      !target.translated.trim() ||
      patch.translated.trim().length >= target.translated.trim().length
    ) {
      target.translated = patch.translated;
    }
    // An empty final (same-language / starved leg) never erases a
    // speculative translation already on screen — it holds.
    if (patch.translatedFinal === true) {
      target.final = true;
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
