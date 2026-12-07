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
  /** Which engine produced the heard side (see the patch source)
   * — the refinement rule below keys on it. */
  heardSource?: "live" | "groq" | "rescue" | "ws" | "peer-turn";
  /** When the heard side finalised (ms epoch). The lag watchdog
   * (Dec 4) measures staleness from here, not from turn creation
   * — a long sentence must not be rescued while it is still
   * being spoken. */
  heardFinalAt?: number;
  at: number;
}

export interface TranscriptTurnPatch {
  heard?: string;
  heardFinal?: boolean;
  translated?: string;
  translatedFinal?: boolean;
  /** Which engine produced this patch (Dec 6 V2 near-real-time):
   * Live's streaming ASR and Groq's Whisper hear the same audio,
   * so their heard-finals for one sentence must refine one turn
   * instead of opening two. Two finals from the SAME source are
   * two utterances (a genuine repeat) and still open a new turn —
   * the store can only tell them apart by source. */
  source?: "live" | "groq" | "rescue" | "ws" | "peer-turn";
}

/** Normalise text for duplicate comparison: case, spacing and
 * surrounding whitespace must not hide the same translation
 * arriving twice. Exported for the page's duplicate voice-over
 * guard (Dec 6 dedup fix). */
export function normText(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Two heard texts are the same sentence heard twice (Dec 6,
 * V2 near-real-time work): Live's streaming ASR and Groq's
 * Whisper transcribe the same audio, so their finals differ in
 * detail but share most words. A refined final updates the turn
 * in place instead of opening a duplicate turn. Containment, or
 * strictly more than half the words of the shorter text shared.
 * Short repeats ("yes" / "yes") also match — but only an OPEN turn
 * awaiting its translation is ever refined, so a repeat after
 * the first turn closed still opens its own turn. */
export function sameSentenceHeard(a: string, b: string): boolean {
  const na = normText(a);
  const nb = normText(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const wordsA = new Set(na.split(" "));
  const wordsB = nb.split(" ");
  let shared = 0;
  for (const w of wordsB) if (wordsA.has(w)) shared++;
  const shorter = Math.min(wordsA.size, wordsB.length);
  // Strictly more than half the words of the shorter text shared:
  // "Sentence one" vs "Sentence two" share exactly half and are
  // two sentences — they must NOT refine.
  return shorter > 0 && shared / shorter > 0.5;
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
    // Dec 6 V2 near-real-time: two engines hear the same
    // sentence (Live's streaming ASR + Groq's Whisper). A
    // heard-FINAL from a DIFFERENT source than the turn's heard
    // side, for the same sentence, REFINES that turn in place —
    // Whisper's version replaces the streaming version — instead
    // of opening a duplicate turn that would then steal (or
    // duplicate) the translation. Two finals from the SAME source
    // are two utterances (a genuine repeat) and still open a new
    // turn; a genuinely new sentence still opens a new turn (see
    // sameSentenceHeard).
    if (idx < 0 && patch.heardFinal === true && patch.source !== undefined) {
      for (let i = open.length - 1; i >= 0; i--) {
        const t = next[open[i]];
        if (
          t.heardFinal &&
          t.heard.trim() &&
          t.heardSource !== undefined &&
          t.heardSource !== patch.source &&
          sameSentenceHeard(t.heard, patch.heard)
        ) {
          idx = open[i];
          break;
        }
      }
    }
    const target = idx < 0 ? newTurn() : next[idx];
    target.heard = patch.heard;
    if (patch.source !== undefined) target.heardSource = patch.source;
    if (patch.heardFinal === true) {
      target.heardFinal = true;
      target.heardFinalAt = now;
    }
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
        // its own translation.
        const targetHeard = normText(target.heard);
        if (
          targetHeard &&
          (targetHeard === prior.heard ||
            prior.heard.includes(targetHeard) ||
            targetHeard.includes(prior.heard))
        ) {
          target.final = true;
        }
        return { turns: next, patched: target, dropped: true };
      }
      if (prior && prior.heard !== normText(target.heard) && now - prior.at < DELIVERED_FINAL_TTL_MS) {
        return { turns: next, patched: target, dropped: true };
      }
    }
    target.translated = patch.translated;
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
