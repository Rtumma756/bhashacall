/**
 * v5-feature-flag.ts — JusTalk V5 Phase 3 (architecture §1.3).
 *
 * One flag, two engines, one signalling layer. The flag selects
 * the speech engine (V4 `CallV4Session` vs V5 session/coordinator
 * behaviour) per call. Signalling, room codes, roster, TURN, and
 * the call UI shell are shared and are NOT forked.
 *
 * The flag is per-call, not per-deployment, so V4 and V5 can be
 * tested side by side on the same deployment, and is flippable
 * without a redeploy (a wrong-flag call is recoverable by ending
 * the call and rejoining, never by redeploying).
 *
 * Default is `v4`: V4 stays the fallback until V5 passes
 * real-world acceptance (directive §15, audit §9.3). V5 is
 * selected with `?engine=v5` or a stored `justalk-engine=v5`
 * preference. No provider calls, no spending.
 */

/** Which speech engine a call runs. */
export type V5EngineFlag = "v4" | "v5";

export const V5_ENGINE_FLAG_DEFAULT: V5EngineFlag = "v4";
export const V5_ENGINE_FLAG_PARAM = "engine";
export const V5_ENGINE_FLAG_STORAGE_KEY = "justalk-engine";

/**
 * Pure resolution (no window access) so unit tests can drive it:
 * an explicit `?engine=` value wins, then a stored preference,
 * then the default (`v4`).
 */
export function resolveEngineFlag(
  searchParams?: string | null,
  stored?: string | null,
): V5EngineFlag {
  if (searchParams) {
    try {
      const v = new URLSearchParams(searchParams).get(V5_ENGINE_FLAG_PARAM);
      if (v === "v4" || v === "v5") return v;
    } catch {
      /* malformed query — fall through to stored/default */
    }
  }
  if (stored === "v4" || stored === "v5") return stored;
  return V5_ENGINE_FLAG_DEFAULT;
}

/** Browser helper: read the flag from the live location +
 * localStorage. Safe to call during SSR (returns the default). */
export function readEngineFlag(): V5EngineFlag {
  if (typeof window === "undefined") return V5_ENGINE_FLAG_DEFAULT;
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(V5_ENGINE_FLAG_STORAGE_KEY);
  } catch {
    stored = null;
  }
  return resolveEngineFlag(window.location.search, stored);
}
