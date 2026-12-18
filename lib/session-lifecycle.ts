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

export function writeTombstone(storage: StorageLike, room: string, now = Date.now()): void {
  if (!room) return;
  try {
    storage.setItem(ENDED_TOMBSTONE_KEY, JSON.stringify({ room: room.toLowerCase(), at: now }));
  } catch {
    /* private mode — session clear still applies */
  }
}

export function readTombstone(storage: StorageLike, now = Date.now()): EndedTombstone | null {
  try {
    const raw = storage.getItem(ENDED_TOMBSTONE_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<EndedTombstone>;
    if (typeof d.room !== "string" || typeof d.at !== "number") return null;
    if (now - d.at > TOMBSTONE_TTL_MS) {
      storage.removeItem(ENDED_TOMBSTONE_KEY);
      return null;
    }
    return { room: d.room.toLowerCase(), at: d.at };
  } catch {
    return null;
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
  const t = readTombstone(storage, now);
  return t !== null && t.room === room.toLowerCase();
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
  if (input.savedAgeMs <= input.autoFreshMs) return "auto-rejoin";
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
