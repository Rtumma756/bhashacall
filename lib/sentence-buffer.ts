/**
 * sentence-buffer.ts — sentence-boundary finalization for the fast
 * REST text path (Dec 6, 2026, V2 near-real-time work).
 *
 * The problem: the Groq session flushes a turn on a 500 ms pause,
 * and a pause mid-sentence is a breather, not the end of the
 * sentence. Translating the flushed fragment immediately is the
 * fragment-by-fragment translation the user ruled out (Dec 6:
 * "wait until the context and the sentence are complete, then
 * grasp the whole meaning and translate that").
 *
 * The rule (pure, unit-tested in tests/unit/sentence-buffer.test.mjs):
 * - A flushed transcript is COMPLETE when it ends in sentence-final
 *   punctuation (. ! ? — plus the danda । used in Hindi, and …),
 *   when it is long enough to be a sentence on its own
 *   (>= SENTENCE_MIN_WORDS words), or when the turn hit the max
 *   cap (forced out — there is no more sentence to wait for).
 * - Otherwise it is a FRAGMENT: hold it up to SENTENCE_HOLD_MS
 *   (1500 ms). If the next flush arrives inside the window, merge
 *   the two transcripts and re-check; if the window expires, the
 *   held text translates as-is (a real sentence Whisper left
 *   unpunctuated must never stall forever).
 * - Complete sentences pay 0 ms: the hold only ever applies to
 *   fragments. The hold is a grace window, not a delay on the
 *   normal path.
 *
 * The buffer itself lives in the Groq session (lib/call-groq.ts);
 * this module holds only the decision + the merge, so the rule is
 * testable without a browser.
 */

/** How long an incomplete fragment waits for its continuation. */
export const SENTENCE_HOLD_MS = 1500;
/** A fragment this long is treated as a sentence even without
 * terminal punctuation — Whisper often leaves Telugu/Hindi
 * sentences unpunctuated, and a 20-word fragment is a complete
 * thought far more often than the tail of a longer one. */
export const SENTENCE_MIN_WORDS = 20;

/** Sentence-final punctuation: Latin + danda (Devanagari) +
 * ellipsis. A closing quote/bracket after the mark still counts. */
const SENTENCE_END_RE = /[.!?।…]["')\]]*\s*$/;

export function isSentenceComplete(text: string): boolean {
  const clean = (text ?? "").trim();
  if (!clean) return false;
  if (SENTENCE_END_RE.test(clean)) return true;
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= SENTENCE_MIN_WORDS) return true;
  return false;
}

/** Join a held fragment with the next flush's transcript. The
 * flushes cover disjoint audio, so the texts never overlap — a
 * plain join, with the boundary normalised to one space. */
export function mergeSentenceParts(held: string, next: string): string {
  return `${held.trim()} ${next.trim()}`.trim();
}
