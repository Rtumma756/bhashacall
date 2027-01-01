/**
 * Utterance lifecycle: provisional (speaking, no final text yet) ->
 * committed (final text + translation on the speaker) -> delivered
 * (rendered on the listener) -> played (translation voice actually
 * started). A correction supersedes the previous utterance by ID —
 * dedupe is by utterance identity, never by matching text, so a
 * genuine repeat still rows and plays.
 */
import type { RuntimeLang } from "./types";

export type UtteranceState =
  | "provisional" | "committed" | "delivered" | "played" | "superseded";

export interface Utterance {
  id: string;
  seq: number;
  state: UtteranceState;
  heard: string;
  translated: string;
  from: RuntimeLang;
  to: RuntimeLang;
  at: number;
  /** Utterance id this correction replaces, if any. */
  replacesId?: string;
}

const NEXT: Record<UtteranceState, UtteranceState[]> = {
  provisional: ["committed", "superseded"],
  committed: ["delivered", "superseded"],
  delivered: ["played", "superseded"],
  played: ["superseded"],
  superseded: [],
};
export const canTransition = (from: UtteranceState, to: UtteranceState) =>
  NEXT[from].includes(to);
export function transitionUtterance(u: Utterance, to: UtteranceState): Utterance {
  return canTransition(u.state, to) ? { ...u, state: to } : u;
}

/** Apply an incoming utterance to a held list: dedupe by id (same
 *  id again = no-op), a correction removes the utterance it
 *  replaces, order by seq, capped. */
export function applyUtterance(
  rows: Utterance[], next: Utterance, cap = 12,
): Utterance[] {
  if (rows.some((r) => r.id === next.id)) return rows;
  const kept = next.replacesId
    ? rows.filter((r) => r.id !== next.replacesId)
    : rows;
  return [...kept, next].sort((a, b) => a.seq - b.seq).slice(-cap);
}

export const makeUtteranceId = (role: string, seq: number, rand = Math.random) =>
  `${role}-${seq}-${Math.floor(rand() * 1e6).toString(36)}`;
