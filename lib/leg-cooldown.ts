/**
 * leg-cooldown.ts — persistent per-leg cooldowns (Dec 13 parity
 * round, phone test 16:53-16:56 EST).
 *
 * The holding round cooled a deterministic-400 leg for 10 min —
 * but the cooldown lived on the engine INSTANCE. The budget then
 * killed the session, the page restarted the engine, and the
 * fresh instance re-probed the same dead shape (OpenRouter 400
 * x5/device, Gemini transcribe 400 x4/device, 7 Live opens in
 * 3 min). A cooldown is a property of the DEVICE + leg, not of
 * one session object: it lives in module state (survives engine
 * restarts in-page) AND localStorage (survives a page reload /
 * rejoin), with an expiry so a fixed upstream is re-probed
 * after the window, never forever.
 *
 * Pure-ish: storage is injectable for unit tests; every storage
 * access is guarded (private mode / quota / SSR never throw).
 */

export const LEG_COOLDOWN_STORAGE_KEY = "justalk-leg-cooldown-v1";
/** Deterministic request-shape refusal (400/415): the identical
 * shape will fail identically — cool long. */
export const DETERMINISTIC_LEG_COOLDOWN_MS = 600_000;
/** All-legs-502 backoff (unchanged from Dec 9). */
export const ALL_LEGS_502_COOLDOWN_MS = 60_000;

export interface CooldownStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const moduleCoolUntil = new Map<string, number>();
let storageOverride: CooldownStorage | null | undefined;
let loadedFromStorage = false;

function storage(): CooldownStorage | null {
  if (storageOverride !== undefined) return storageOverride;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    /* private mode — module state still works */
  }
  return null;
}

function loadFromStorage(nowMs: number): void {
  if (loadedFromStorage) return;
  loadedFromStorage = true;
  const store = storage();
  if (!store) return;
  try {
    const raw = store.getItem(LEG_COOLDOWN_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return;
    for (const [name, until] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof until === "number" && until > nowMs) {
        const existing = moduleCoolUntil.get(name) ?? 0;
        if (until > existing) moduleCoolUntil.set(name, until);
      }
    }
  } catch {
    /* corrupt storage is ignored — cooldowns re-arm on failure */
  }
}

function persist(nowMs: number): void {
  const store = storage();
  if (!store) return;
  try {
    const live: Record<string, number> = {};
    for (const [name, until] of moduleCoolUntil) {
      if (until > nowMs) live[name] = until;
    }
    store.setItem(LEG_COOLDOWN_STORAGE_KEY, JSON.stringify(live));
  } catch {
    /* quota/private — module state still holds this page */
  }
}

/** Cool `name` until now+ms (never shortens an existing longer
 * cooldown). Persists across engine restarts and page reloads. */
export function coolLeg(name: string, ms: number, nowMs = Date.now()): number {
  loadFromStorage(nowMs);
  const until = nowMs + ms;
  const existing = moduleCoolUntil.get(name) ?? 0;
  if (until > existing) moduleCoolUntil.set(name, until);
  persist(nowMs);
  return moduleCoolUntil.get(name) ?? until;
}

export function legCoolUntilMs(name: string, nowMs = Date.now()): number {
  loadFromStorage(nowMs);
  return moduleCoolUntil.get(name) ?? 0;
}

export function isLegCooled(name: string, nowMs = Date.now()): boolean {
  return nowMs < legCoolUntilMs(name, nowMs);
}

/** True when EVERY named leg is cooled — the fallback is dead
 * as a whole, so a turn failure there is a dead-fallback
 * condition, not an engine failure (budget rule, Dec 13). */
export function allLegsCooled(names: string[], nowMs = Date.now()): boolean {
  return names.length > 0 && names.every((n) => isLegCooled(n, nowMs));
}

/** Deterministic shape refusal: HTTP 400/415 from the route, or
 * a route 502 carrying upstreamStatus 400/415. Anything else
 * (429/5xx/timeout/network) is transient and must NOT arm the
 * long cooldown. */
export function isDeterministicShapeRefusal(
  status: number | null | undefined,
  upstreamStatus?: number | null,
): boolean {
  return (
    status === 400 ||
    status === 415 ||
    upstreamStatus === 400 ||
    upstreamStatus === 415
  );
}

/** Test seam: inject storage + reset module state (simulates a
 * page reload when storage is kept, a fresh device when not). */
export function resetLegCooldownsForTest(store?: CooldownStorage | null): void {
  moduleCoolUntil.clear();
  loadedFromStorage = false;
  storageOverride = store;
}
