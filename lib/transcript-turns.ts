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
 * Dec 6 stall fix (room 5MSEFM): FIFO alone is NOT enough — a turn
 * whose translation FAILED stays open, so FIFO hands the NEXT
 * turn's translation to the failed turn and every pairing after
 * a failure shifts by one. And the same speech heard twice opens
 * a duplicate turn that FIFO then treats as the next translation's
 * home. So: a translated patch that names its source (forHeard)
 * pairs to the open turn whose heard text matches; a failed turn
 * is marked translateFailed (pill ignores it, FIFO skips it, the
 * rescue can still close it); and a heard patch equalling the
 * peer's latest heard-final within 10 s is a re-hearing, dropped.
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
  /** Dec 6 stall fix: this turn's translation FAILED (HTTP
   * error, network error or timeout) — it is NOT in flight, so
   * the pill must not count it as pending and FIFO must not
   * hand it the next turn's translation. It stays OPEN (not
   * final) so the lag rescue can still close it. Cleared when
   * a translation finally lands on it. */
  translateFailed?: boolean;
  at: number;
}

export interface TranscriptTurnPatch {
  heard?: string;
  heardFinal?: boolean;
  translated?: string;
  translatedFinal?: boolean;
  /** Dec 6 stall fix: the heard text the translated text was
   * made FROM — the translated patch pairs to the open turn
   * whose heard text matches, not to the oldest open turn.
   * When absent (Live / peer ws-text carry no source), the
   * FIFO rule below still applies. */
  forHeard?: string;
  /** Dec 6 stall fix: mark the matched turn's translation as
   * failed (see TranscriptTurn.translateFailed). */
  translateFailed?: boolean;
}

/** Normalise text for duplicate comparison: case, spacing and
 * surrounding whitespace must not hide the same translation
 * arriving twice. Exported for the page's duplicate voice-over
 * guard (Dec 6 dedup fix). */
export function normText(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Delivered finals, shared by every engine (the page passes its
 * map in): normalised translated text -> the heard text it was
 * delivered for, which peer, and when. A final arriving for
 * DIFFERENT heard text with the same translation is a late
 * re-delivery of an already-closed turn, not a new translation. */
export type DeliveredFinals = Map<string, { heard: string; peerId: string; at: number }>;
/** A delivered final stops counting as a duplicate after this
 * long — the same sentence said again much later is a genuine
 * repeat, not a re-delivery. */
export const DELIVERED_FINAL_TTL_MS = 120_000;
/** A final whose text matches the previous final from the SAME
 * peer within this long is a re-delivery, not a new turn (Dec 6
 * dedup fix): the mode-flip restart re-hears the tail of a
 * sentence the old session already translated, so the same
 * translation finalises twice — shown twice and spoken twice.
 * A genuine repeat after the window still goes through. */
export const DUPLICATE_FINAL_WINDOW_MS = 10_000;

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
  // the models return for silence — is NO SPEECH, not a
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
  const openIndices = (): number[] => {
    const idx: number[] = [];
    for (let i = 0; i < next.length; i++) {
      if (next[i].peerId === peerId && !next[i].final) idx.push(i);
    }
    return idx;
  };
  const newTurn = (): TranscriptTurn => {
    const t: TranscriptTurn = {
      id: makeId(),
      peerId,
      fromLang,
      heard: "",
      translated: "",
      final: false,
      at: Date.now(),
    };
    next.push(t);
    return t;
  };
  const now = nowMs ?? Date.now();
  let patched: TranscriptTurn | null = null;
  if (patch.heard !== undefined) {
    // Dec 6 stall fix (room 5MSEFM): the SAME speech heard
    // twice — the mode-flip restart re-hears the tail, the
    // peer's speaker-side Web Speech re-delivers the original
    // when its MT fails, a Live session can re-emit a final —
    // opens a DUPLICATE turn with identical heard text, and
    // the next translation then FIFO-lands on the duplicate
    // instead of its own turn (the guest feed showed the same
    // Telugu line twice, the second carrying the NEXT line's
    // Hindi). The Dec 6 dedup fix only dropped duplicate
    // TRANSLATED finals; the heard side had no equivalent. A
    // heard patch whose text equals the peer's latest
    // heard-final within the same 10 s window is a re-hearing,
    // not a new turn — drop it. A genuine repeat after the
    // window still goes through, exactly like the translated
    // dedup. Interim chunks are covered too: an interim that
    // exactly equals the recent final is a re-hear, not a new
    // sentence starting (a new sentence's later chunks differ
    // and still form their turn).
    if (patch.heard.trim() !== "") {
      const normHeard = normText(patch.heard);
      for (let i = next.length - 1; i >= 0; i--) {
        const t = next[i];
        if (t.peerId !== peerId || !t.heardFinal) continue;
        if (
          normText(t.heard) === normHeard &&
          now - (t.heardFinalAt ?? t.at) < DUPLICATE_FINAL_WINDOW_MS
        ) {
          return { turns: next, patched: t, dropped: true };
        }
        break; // only the latest heard-final turn counts
      }
    }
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
    const target = idx < 0 ? newTurn() : next[idx];
    target.heard = patch.heard;
    if (patch.heardFinal === true) {
      target.heardFinal = true;
      target.heardFinalAt = now;
    }
    patched = target;
  }
  if (patch.translated !== undefined) {
    // Dec 6 stall fix: pair by SOURCE, not by queue position.
    // FIFO (oldest open turn with heard text) is only correct
    // when every heard turn gets exactly one translation in
    // order. A turn whose translation FAILED stays open (for
    // the rescue), so FIFO handed the NEXT turn's translation
    // to the failed turn — every pairing after a failure
    // shifted by one (room 5MSEFM: the second Hindi line
    // matched the NEXT Telugu line, and the latest turn showed
    // no Hindi at all). When the patch names its source
    // (forHeard), the oldest open turn whose heard text matches
    // is the target; only when no turn matches (or no source
    // is given — Live / peer ws-text carry none) does FIFO
    // apply, and it skips turns already marked failed.
    const open = openIndices();
    let idx = -1;
    const want = patch.forHeard !== undefined ? normText(patch.forHeard) : "";
    if (want) {
      for (const i of open) {
        if (next[i].heard.trim() && normText(next[i].heard) === want) {
          idx = i;
          break;
        }
      }
    }
    if (idx < 0) {
      for (const i of open) {
        if (next[i].heard.trim() && !next[i].translateFailed) {
          idx = i;
          break;
        }
      }
    }
    if (idx < 0) {
      for (const i of open) {
        if (next[i].heard.trim()) {
          idx = i;
          break;
        }
      }
    }
    if (idx < 0 && open.length > 0) idx = open[open.length - 1];
    // Dec 6 stall fix: a fresh target created below for a patch
    // that is then dropped as a duplicate must not stay behind
    // as a phantom empty turn — with the heard-dedup the
    // re-heard turn never opens, so a duplicate translated
    // final can arrive with NO open turn at all.
    const createdNew = idx < 0;
    const target = createdNew ? newTurn() : next[idx];
    const dropDuplicate = (): { turns: TranscriptTurn[]; patched: TranscriptTurn; dropped: boolean } => {
      if (createdNew) next.pop();
      return { turns: next, patched: target, dropped: true };
    };
    // No repeats (Dec 4): a translated-FINAL whose text was
    // already delivered for DIFFERENT heard text is a late
    // re-delivery of an already-closed turn — the rescue
    // (OpenRouter) closed it and Live's slow final is arriving
    // after. It must
    // NOT attach to the next open turn (that is the Dec 4 log's
    // "Say something." x2 / mispaired turns). Drop it; the turn
    // it belongs to already shows the translation. A genuine
    // repeat of the same sentence has the SAME heard text, so it
    // is kept. A final for a turn whose interim is already on
    // screen refines that turn, as before.
    if (patch.translatedFinal === true && delivered) {
      const norm = normText(patch.translated);
      const prior = norm ? delivered.get(norm) : undefined;
      // Dec 6 dedup fix: the same translation finalised for the
      // SAME peer within the window is a re-delivery — drop it
      // outright (shown twice + spoken twice). The rule below
      // only drops when the heard text DIFFERS, so a re-heard
      // sentence with identical text slipped through.
      if (prior && prior.peerId === peerId && now - prior.at < DUPLICATE_FINAL_WINDOW_MS) {
        // Close the target when it IS the duplicate turn — its
        // heard text is the re-heard sentence (equal to, or a
        // tail of, the previous final's heard text). A dangling
        // open turn would steal the NEXT translation via FIFO and
        // mis-pair it onto the tail fragment. Otherwise the
        // target is some other pending turn — leave it open for
        // its own translation. A freshly created target has no
        // heard text, so it is simply removed (dropDuplicate).
        const targetHeard = normText(target.heard);
        if (
          targetHeard &&
          (targetHeard === prior.heard ||
            prior.heard.includes(targetHeard) ||
            targetHeard.includes(prior.heard))
        ) {
          target.final = true;
        }
        return dropDuplicate();
      }
      if (prior && prior.heard !== normText(target.heard) && now - prior.at < DELIVERED_FINAL_TTL_MS) {
        return dropDuplicate();
      }
    }
    target.translated = patch.translated;
    // A translation finally landed on this turn — it is no
    // longer a failed turn (the rescue retry, or the engine's
    // own late final, closed the gap).
    if (target.translateFailed) target.translateFailed = false;
    if (patch.translatedFinal === true) {
      target.final = true;
      if (delivered && patch.translated.trim()) {
        // Prune stale entries so the map never grows, then
        // record this final for the duplicate check above.
        for (const [k, v] of delivered) {
          if (now - v.at >= DELIVERED_FINAL_TTL_MS) delivered.delete(k);
        }
        delivered.set(normText(patch.translated), { heard: normText(target.heard), peerId, at: now });
      }
    }
    patched = target;
  }
  if (patch.translateFailed === true && patch.translated === undefined) {
    // Dec 6 stall fix: one turn's translation failed — mark
    // it so the pill stops counting it as in flight and FIFO
    // stops handing it the next turn's translation. The turn
    // stays OPEN (final untouched) so the lag rescue can still
    // translate it; the rescue's write clears the flag.
    const open = openIndices();
    let idx = -1;
    const want = patch.forHeard !== undefined ? normText(patch.forHeard) : "";
    if (want) {
      for (const i of open) {
        if (next[i].heard.trim() && normText(next[i].heard) === want) {
          idx = i;
          break;
        }
      }
    }
    if (idx < 0) {
      for (const i of open) {
        if (next[i].heard.trim()) {
          idx = i;
          break;
        }
      }
    }
    if (idx < 0) {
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
    const target = next[idx];
    target.translateFailed = true;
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
