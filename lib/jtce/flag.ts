/**
 * JTCE Week 1 (JTCE-001…004) feature flag.
 * Default OFF = existing JusTalk behaviour preserved exactly.
 * Opt in per device with `?jtce=1` or localStorage
 * `justalk-jtce=1`; `?jtce=0` explicitly wins over storage so a
 * phone test can always get back to P0 without clearing storage.
 * PeerJS transport is untouched either way.
 */
export const JTCE_FLAG_PARAM = "jtce";
export const JTCE_FLAG_STORAGE_KEY = "justalk-jtce";

export function resolveJtceFlag(
  searchParams?: string | null,
  stored?: string | null,
): boolean {
  if (searchParams) {
    try {
      const v = new URLSearchParams(searchParams).get(JTCE_FLAG_PARAM);
      if (v === "1" || v === "true") return true;
      if (v === "0" || v === "false") return false;
    } catch {
      /* malformed query — fall through */
    }
  }
  return stored === "1" || stored === "true";
}

export function readJtceFlag(): boolean {
  if (typeof window === "undefined") return false;
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(JTCE_FLAG_STORAGE_KEY);
  } catch {
    stored = null;
  }
  return resolveJtceFlag(window.location.search, stored);
}
