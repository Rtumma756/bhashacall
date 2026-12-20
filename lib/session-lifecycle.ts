/**
 * session-lifecycle.ts — Dec 17, 2026 (user: "Tried close call
 * and open in Safari — it opened already-open/old session
 * instead of fresh"). Log evidence (room 6jnns8, 23:01-23:02
 * EST): after the call ended, four fresh page loads re-entered
 * the same room for 4-8 s each and pagehide-ended — the saved
 * session auto-rejoined an old room on every reopen.
 *
 * The distinction this module enforces:
 *  - DROP (pagehide / reload / discarded tab / minimize): the
 *    saved session may auto-rejoin the SAME code — multi-drop
 *    recovery depends on it, unchanged.
 *  - EXPLICIT END (End button, host end-for-all, dismissing
 *    the restore card): clear the session AND write a
 *    tombstone for that room. Reopening the same link after
 *    an explicit End never auto-rejoins and never offers the
 *    interrupted-call card for that room — it shows
 *    "Previous call ended — start new or join with code" and
 *    joining again takes an explicit confirm tap.
 *  - URL ARRIVAL (a link opened in Safari / a fresh tab):
 *    never auto-rejoin, whatever storage holds. A join link
 *    asks (joiner question); a host link shows the restore
 *    card. Auto-rejoin is only for the bare-URL return
 *    (reload / share-and-return / discarded tab).
 *  - DUPLICATE TAB: if another tab on this device holds the
 *    live call (heartbeat lock), a new tab does not auto-join
 *    a second copy — it prompts instead.
 *
 * Pure decision logic + storage helpers with injected storage
 * so node unit tests cover it without a DOM.
 */

export const ENDED_TOMBSTONE_KEY = "bhashacall-ended";
export const TAB_LOCK_KEY = "bhashacall-tab-lock";
/** A tombstone blocks resurrection for an hour — long enough
 * for the close-and-reopen confusion, short enough that a
 * genuinely new call reusing a code later is unaffected.
 * Explicitly joining/creating clears it sooner. */
export const TOMBSTONE_TTL_MS = 60 * 60 * 1000;
/** A tab lock heartbeat fresher than this = another live tab. */
export const TAB_LOCK_FRESH_MS = 6000;

export interface EndedTombstone {
  room: string;
  at: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Dec 20 hardening: remember several ended rooms, not one.
 * Ending room B used to overwrite room A's tombstone, so
 * reopening A's link afterwards offered the dead room again.
 * Stored as a list; the old single-object shape still reads. */
export const TOMBSTONE_MAX_ROOMS = 8;
/** Clock-skew allowance: a stamp further in the future than
 * this is corrupt/skewed and must not block (or hold) forever. */
export const CLOCK_SKEW_ALLOWANCE_MS = 5 * 60 * 1000;

function readTombstones(storage: StorageLike, now: number): EndedTombstone[] {
  try {
    const raw = storage.getItem(ENDED_TOMBSTONE_KEY);
    if (!raw) return [];
    const d: unknown = JSON.parse(raw);
    const list: unknown[] = Array.isArray(d) ? d : [d];
    const out: EndedTombstone[] = [];
    for (const e of list) {
      const t = e as Partial<EndedTombstone> | null;
      if (!t || typeof t.room !== "string" || typeof t.at !== "number") continue;
      if (!Number.isFinite(t.at)) continue;
      if (t.at - now > CLOCK_SKEW_ALLOWANCE_MS) continue; // future-corrupt
      if (now - t.at > TOMBSTONE_TTL_MS) continue; // expired
      out.push({ room: t.room.toLowerCase(), at: t.at });
    }
    return out;
  } catch {
    return [];
  }
}

export function writeTombstone(storage: StorageLike, room: string, now = Date.now()): void {
  if (!room) return;
  try {
    const kept = readTombstones(storage, now).filter(
      (t) => t.room !== room.toLowerCase(),
    );
    kept.push({ room: room.toLowerCase(), at: now });
    storage.setItem(
      ENDED_TOMBSTONE_KEY,
      JSON.stringify(kept.slice(-TOMBSTONE_MAX_ROOMS)),
    );
  } catch {
    /* private mode — session clear still applies */
  }
}

export function readTombstone(storage: StorageLike, now = Date.now()): EndedTombstone | null {
  const list = readTombstones(storage, now);
  return list.length > 0 ? list[list.length - 1] : null;
}

/** Clear only one room's tombstone (explicit rejoin/create of
 * THAT room) — other ended rooms stay tombstoned. */
export function clearTombstoneForRoom(
  storage: StorageLike,
  room: string,
  now = Date.now(),
): void {
  if (!room) return;
  try {
    const kept = readTombstones(storage, now).filter(
      (t) => t.room !== room.toLowerCase(),
    );
    if (kept.length === 0) storage.removeItem(ENDED_TOMBSTONE_KEY);
    else storage.setItem(ENDED_TOMBSTONE_KEY, JSON.stringify(kept));
  } catch {
    /* ignore */
  }
}

export function clearTombstone(storage: StorageLike): void {
  try {
    storage.removeItem(ENDED_TOMBSTONE_KEY);
  } catch {
    /* ignore */
  }
}

/** True when this room was explicitly ended on this device. */
export function isTombstoned(
  storage: StorageLike,
  room: string | null | undefined,
  now = Date.now(),
): boolean {
  if (!room) return false;
  return readTombstones(storage, now).some(
    (t) => t.room === room.toLowerCase(),
  );
}

export type RestoreDecision =
  /** Bare-URL drop return, fresh session: rejoin same code. */
  | "auto-rejoin"
  /** Offer the interrupted-call card; joining takes a tap. */
  | "restore-card"
  /** Previous call explicitly ended: fresh home + plain note. */
  | "ended-fresh"
  /** No restore: normal home / joiner question. */
  | "none";

export interface RestoreInputs {
  /** Saved session room, if any. */
  savedRoom: string | null;
  /** Room code in the URL, if any (join/host link arrival). */
  urlRoom: string | null;
  /** Saved session age in ms (Infinity when unknown). */
  savedAgeMs: number;
  /** Auto-rejoin freshness window. */
  autoFreshMs: number;
  /** The saved/URL room was explicitly ended on this device. */
  tombstoned: boolean;
  /** Another tab on this device holds the live call. */
  duplicateTab: boolean;
  /** Restore came from the URL alone (host move-to-Safari). */
  urlOnlyRestore: boolean;
  /** Saved session came from sessionStorage — same tab reload,
   * not a fresh link arrival, so the URL rule does not apply. */
  sameTabReload?: boolean;
}

/**
 * Decide what a fresh page load does with a saved session.
 * Order matters: tombstone first (explicit End wins over
 * every restore path), then URL arrival (confirm, never
 * auto), then duplicate tab, then the drop auto-rejoin.
 */
export function decideRestore(input: RestoreInputs): RestoreDecision {
  const room = input.savedRoom ?? input.urlRoom;
  if (!room) return "none";
  if (input.tombstoned) return "ended-fresh";
  if (!input.savedRoom && !input.urlOnlyRestore) return "none";
  // A link opened fresh (Safari handoff, tapped invite) always
  // asks first — auto-joining from a URL is the resurrection
  // the user reported.
  if (input.urlRoom && !input.sameTabReload) return "restore-card";
  if (input.urlOnlyRestore) return "restore-card";
  if (input.duplicateTab) return "restore-card";
  // A negative age is clock skew/corruption, not freshness:
  // confirm on the card instead of auto-joining a stale room.
  if (input.savedAgeMs >= 0 && input.savedAgeMs <= input.autoFreshMs) return "auto-rejoin";
  return "restore-card";
}

/** Tab-lock heartbeat: the tab in a call stamps this; a new
 * tab reading a fresh stamp from a DIFFERENT tab id knows the
 * call is already open elsewhere on this device. */
export function stampTabLock(storage: StorageLike, tabId: string, now = Date.now()): void {
  try {
    storage.setItem(TAB_LOCK_KEY, JSON.stringify({ tabId, at: now }));
  } catch {
    /* ignore */
  }
}

export function otherTabHoldsCall(
  storage: StorageLike,
  myTabId: string,
  now = Date.now(),
): boolean {
  try {
    const raw = storage.getItem(TAB_LOCK_KEY);
    if (!raw) return false;
    const d = JSON.parse(raw) as { tabId?: unknown; at?: unknown };
    if (typeof d.tabId !== "string" || typeof d.at !== "number") return false;
    if (d.tabId === myTabId) return false;
    if (!Number.isFinite(d.at) || d.at - now > CLOCK_SKEW_ALLOWANCE_MS) return false;
    return now - d.at <= TAB_LOCK_FRESH_MS;
  } catch {
    return false;
  }
}

export function clearTabLock(storage: StorageLike, myTabId: string): void {
  try {
    const raw = storage.getItem(TAB_LOCK_KEY);
    if (!raw) return;
    const d = JSON.parse(raw) as { tabId?: unknown };
    if (d.tabId === myTabId) storage.removeItem(TAB_LOCK_KEY);
  } catch {
    /* ignore */
  }
}

export function readTabLock(storage: StorageLike): { tabId: string; at: number } | null {
  try {
    const raw = storage.getItem(TAB_LOCK_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as { tabId?: unknown; at?: unknown };
    if (typeof d.tabId !== "string" || typeof d.at !== "number") return null;
    return { tabId: d.tabId, at: d.at };
  } catch {
    return null;
  }
}

/**
 * Dec 20 hardening: which end-of-call reasons are TERMINAL
 * (tombstone the room) vs a drop (session may restore).
 * Previously only "You ended…" / host-ended tombstoned, so
 * when the OTHER person left a 1:1 (or the last peer left a
 * group), reopening the old link offered the dead room
 * again. "Moved to another tab" (quiet) must NEVER
 * tombstone: the call is live in the other tab, and a
 * tombstone would block that tab re-saving its session.
 * A dropped connection is not terminal here — teardown
 * already clears the saved session, and the user may
 * explicitly rejoin the same code.
 */
export function isTerminalEndReason(reason: string, quiet = false): boolean {
  if (quiet) return false;
  return (
    /^You ended/.test(reason) ||
    reason === "The host ended the call." ||
    reason === "The other person left the call."
  );
}
