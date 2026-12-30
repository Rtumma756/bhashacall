/**
 * JTCE vNext — feature flag resolution (Dec 30, 2026).
 *
 * Pure: no DOM, no env reads (callers pass search + stored
 * value). Unit-tested in node.
 *
 * Default OFF everywhere; production path unchanged when off.
 * Activation priority (AUDIT-DESIGN §2.12):
 *   ?jtce=vnext  → on, and stored so invite/rejoin keeps it
 *   ?jtce=0      → kill switch: off, clears stored opt-in
 *   stored "vnext" → on (guest stripped the param)
 *   otherwise    → off (legacy pipeline, seamless fallback)
 * A new param value, so old ?jtce=0/1 benchmark links cannot
 * half-enable vNext, and ?engine= is not overloaded further.
 */

export const JTCE_STORAGE_KEY = "justalk-jtce-vnext";
export const JTCE_BUILD_MARKER = "JTCE vNext · build 20261230";

export type JtceMode = "vnext" | "off";

export function resolveJtceMode(input: {
  search: string;
  stored: string | null;
}): { mode: JtceMode; store: string | null; clearStored: boolean } {
  const params = new URLSearchParams(
    input.search.startsWith("?") ? input.search.slice(1) : input.search,
  );
  const param = params.get("jtce");
  if (param === "vnext") return { mode: "vnext", store: "vnext", clearStored: false };
  if (param === "0" || param === "off") {
    return { mode: "off", store: null, clearStored: true };
  }
  if (input.stored === "vnext") return { mode: "vnext", store: null, clearStored: false };
  return { mode: "off", store: null, clearStored: false };
}

/** Carry the flag forward into invite/share links so the guest
 *  lands in the same mode as the host. */
export function withJtceParam(url: string, mode: JtceMode): string {
  if (mode !== "vnext") return url;
  if (/[?&]jtce=/.test(url)) return url.replace(/([?&]jtce=)[^&]*/, "$1vnext");
  return url + (url.includes("?") ? "&" : "?") + "jtce=vnext";
}
