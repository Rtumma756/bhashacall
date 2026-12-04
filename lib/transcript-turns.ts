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
  at: number;
}

export interface TranscriptTurnPatch {
  heard?: string;
  heardFinal?: boolean;
  translated?: string;
  translatedFinal?: boolean;
}

export function applyTranscriptTurnPatch(
  turns: TranscriptTurn[],
  peerId: string,
  fromLang: Lang | null,
  patch: TranscriptTurnPatch,
  makeId: () => string,
): { turns: TranscriptTurn[]; patched: TranscriptTurn } {
  const next = turns.map((t) => ({ ...t }));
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
  let patched: TranscriptTurn | null = null;
  if (patch.heard !== undefined) {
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
    if (patch.heardFinal === true) target.heardFinal = true;
    patched = target;
  }
  if (patch.translated !== undefined) {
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
    const target = idx < 0 ? newTurn() : next[idx];
    target.translated = patch.translated;
    if (patch.translatedFinal === true) target.final = true;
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
