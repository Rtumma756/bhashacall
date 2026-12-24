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
/** Dec 20 hardening: no stored cooldown may extend further
 * than this from now (longest legitimate arm is the 30 min
 * daily-quota cool). A clock-skewed/corrupt far-future
 * expiry previously cooled a leg effectively forever,
 * silently killing that fallback leg on the device. */
export const MAX_LEG_COOLDOWN_MS = 31 * 60_000;

export interface CooldownStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const moduleCoolUntil = new Map<string, number>();
let storageOverride: CooldownStorage | null | undefined;

/**
 * Dec 13 parity QA D5(b): leg identity is DEVICE + LEG, not
 * engine + leg. `v4:groq-whisper` and `groq:whisper` are the
 * same upstream Whisper leg on the same phone — cooling one
 * must cool the other, or a failover engine re-probes the
 * deterministic 400 the first engine just learned. Engine
 * prefixes are stripped and known aliases folded; stored keys
 * from older builds canonicalise on load.
 */
export function canonicalLegName(name: string): string {
  let n = name.trim().toLowerCase();
  if (n.startsWith("v4:") || n.startsWith("groq:")) n = n.slice(n.indexOf(":") + 1);
  if (n === "whisper") n = "groq-whisper";
  return n;
}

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

/** Merge whatever is in storage right now into module state
 * (max expiry wins). Called on every read/write — Dec 13
 * parity QA D5(a): the old load-once + persist-own-map shape
 * let tab B's persist ERASE tab A's cooldown from
 * localStorage, and tab B never saw cooldowns A armed after B
 * loaded. Storage is tiny; re-reading it is free. */
function refreshFromStorage(nowMs: number): void {
  const store = storage();
  if (!store) return;
  try {
    const raw = store.getItem(LEG_COOLDOWN_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return;
    for (const [name, until] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof until === "number" && Number.isFinite(until) && until > nowMs) {
        const capped = Math.min(until, nowMs + MAX_LEG_COOLDOWN_MS);
        const key = canonicalLegName(name);
        const existing = moduleCoolUntil.get(key) ?? 0;
        if (capped > existing) moduleCoolUntil.set(key, capped);
      }
    }
  } catch {
    /* corrupt storage is ignored — cooldowns re-arm on failure */
  }
}

function persist(nowMs: number): void {
  const store = storage();
  if (!store) return;
  // Read-modify-write: merge other tabs' entries first so this
  // write can never erase a cooldown another tab just armed.
  refreshFromStorage(nowMs);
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
  refreshFromStorage(nowMs);
  const key = canonicalLegName(name);
  const boundedMs = Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_LEG_COOLDOWN_MS) : 0;
  const until = nowMs + boundedMs;
  const existing = moduleCoolUntil.get(key) ?? 0;
  if (until > existing) moduleCoolUntil.set(key, until);
  persist(nowMs);
  return moduleCoolUntil.get(key) ?? until;
}

export function legCoolUntilMs(name: string, nowMs = Date.now()): number {
  refreshFromStorage(nowMs);
  return moduleCoolUntil.get(canonicalLegName(name)) ?? 0;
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

/** Dec 24 te/gu fallback audit: a PLAIN 502 (route 502 that is
 * neither a deterministic shape refusal nor a 429) previously
 * cooled nothing, so every turn re-probed the dead leg serially.
 * For te/gu that meant BOTH backup legs — live-chunk and
 * gemini-transcribe, both Google — burning a timeout/502 each
 * per turn while OpenRouter was cooled: no transcript, dropped
 * turns. A plain 502 now cools the leg for 60 s (fail fast to
 * the next provider, re-probe after the window — seamless, no
 * turn waits on a known-dead leg). */
export const PLAIN_502_LEG_COOLDOWN_MS = 60_000;

/** The two Google STT backup legs (same provider + key): a plain
 * 502 from one is a provider-outage signal, so the sibling is
 * cooled too and skipped while cooled instead of being probed
 * serially on the same turn. Deterministic/429 cools stay
 * per-leg — a shape refusal or quota on one Google surface does
 * not prove the other is dead. */
export const GOOGLE_STT_LEGS = ["live-chunk", "gemini-transcribe"] as const;

export function isGoogleSttLeg(name: string): boolean {
  return (GOOGLE_STT_LEGS as readonly string[]).includes(canonicalLegName(name));
}

/** Plain 502: route answered 502 and it is not a deterministic
 * shape refusal (400/415 upstream — 10 min cool) and not a 429
 * (quota — its own cool). Upstream 5xx / absent upstream status
 * (timeout-or-unreachable thrown upstream) both count. */
export function isPlain502(
  status: number | null | undefined,
  upstreamStatus?: number | null,
): boolean {
  return (
    status === 502 &&
    upstreamStatus !== 429 &&
    !isDeterministicShapeRefusal(status, upstreamStatus)
  );
}

/** Cool `name` 60 s on a plain 502; a Google STT leg also cools
 * its Google sibling so the second Google leg is skipped while
 * cooled. Returns the canonical leg names cooled ([] when the
 * response was not a plain 502 — deterministic/429 handling is
 * the caller's, unchanged). Never shortens a longer cooldown
 * (coolLeg keeps the max expiry). */
export function coolLegOnPlain502(
  name: string,
  status: number | null | undefined,
  upstreamStatus?: number | null,
  nowMs = Date.now(),
): string[] {
  if (!isPlain502(status, upstreamStatus)) return [];
  const canonical = canonicalLegName(name);
  const legs = isGoogleSttLeg(canonical) ? [...GOOGLE_STT_LEGS] : [canonical];
  for (const leg of legs) coolLeg(leg, PLAIN_502_LEG_COOLDOWN_MS, nowMs);
  return legs;
}

/** Test seam: inject storage + reset module state (simulates a
 * page reload when storage is kept, a fresh device when not). */
export function resetLegCooldownsForTest(store?: CooldownStorage | null): void {
  moduleCoolUntil.clear();
  storageOverride = store;
}
