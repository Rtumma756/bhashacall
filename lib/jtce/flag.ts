/**
 * JTCE Week 1 (JTCE-001…004) feature flag.
 * Default OFF = existing JusTalk behaviour preserved exactly.
 * Opt in per device with `?jtce=1` or localStorage
 * `justalk-jtce=1`; `?jtce=0` explicitly wins over storage AND
 * clears the stored opt-in (QA L8), so a phone test can always
 * get back to P0 and stay there on later loads without the
 * param. PeerJS transport is untouched either way.
 */
export const JTCE_FLAG_PARAM = "jtce";
export const JTCE_FLAG_STORAGE_KEY = "justalk-jtce";

/** Explicit param value: true / false / null (absent or bogus). */
export function jtceFlagParam(searchParams?: string | null): boolean | null {
  if (!searchParams) return null;
  try {
    const v = new URLSearchParams(searchParams).get(JTCE_FLAG_PARAM);
    if (v === "1" || v === "true") return true;
    if (v === "0" || v === "false") return false;
  } catch {
    /* malformed query — treated as absent */
  }
  return null;
}

export function resolveJtceFlag(
  searchParams?: string | null,
  stored?: string | null,
): boolean {
  const param = jtceFlagParam(searchParams);
  if (param !== null) return param;
  return stored === "1" || stored === "true";
}

/** Append jtce=1 to a same-app link when the flag is on, so a
 * guest opening the invite (and a host reopening their own tab)
 * keeps the trace UI instead of silently dropping to P0. */
export function withJtceFlag(url: string, enabled: boolean): string {
  if (!enabled) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${JTCE_FLAG_PARAM}=1`;
}

export function readJtceFlag(): boolean {
  if (typeof window === "undefined") return false;
  // UAT fix: ?jtce=1 PERSISTS (localStorage), so create/join
  // URL rewrites that drop the query cannot lose the flag.
  if (jtceFlagParam(window.location.search) === true) {
    try {
      window.localStorage.setItem(JTCE_FLAG_STORAGE_KEY, "1");
    } catch {
      /* storage unavailable — param still wins this load */
    }
    return true;
  }
  // QA L8: ?jtce=0 clears any stored opt-in, not just this load.
  if (jtceFlagParam(window.location.search) === false) {
    try {
      window.localStorage.removeItem(JTCE_FLAG_STORAGE_KEY);
    } catch {
      /* storage unavailable — param still wins this load */
    }
    return false;
  }
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(JTCE_FLAG_STORAGE_KEY);
  } catch {
    stored = null;
  }
  return resolveJtceFlag(window.location.search, stored);
}
