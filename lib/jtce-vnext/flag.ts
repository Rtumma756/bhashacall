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
export const JTCE_BUILD_MARKER = "JTCE vNext · build 20261230-r1";

export type JtceMode = "vnext" | "off";

export function resolveJtceMode(input: {
  search: string;
  stored: string | null;
}): { mode: JtceMode; store: string | null; clearStored: boolean } {
  const params = new URLSearchParams(
    input.search.startsWith("?") ? input.search.slice(1) : input.search,
  );
  const all = params.getAll("jtce");
  // Kill switch wins over every duplicate (?jtce=vnext&jtce=0).
  if (all.includes("0") || all.includes("off")) {
    return { mode: "off", store: null, clearStored: true };
  }
  if (all.includes("vnext")) return { mode: "vnext", store: "vnext", clearStored: false };
  // An explicit non-vnext value (old ?jtce=1 benchmark link)
  // must not half-enable vNext from a stored opt-in.
  if (all.length > 0) return { mode: "off", store: null, clearStored: false };
  if (input.stored === "vnext") return { mode: "vnext", store: null, clearStored: false };
  return { mode: "off", store: null, clearStored: false };
}

/** Carry the flag forward into invite/share links so the guest
 *  lands in the same mode as the host. */
export function withJtceParam(url: string, mode: JtceMode, generation?: string): string {
  if (mode !== "vnext") return url;
  let out = /[?&]jtce=/.test(url)
    ? url.replace(/([?&]jtce=)[^&]*/, "$1vnext")
    : url + (url.includes("?") ? "&" : "?") + "jtce=vnext";
  // Room generation rides the invite link (fix round 1): a
  // stale-generation link is recognisable instead of landing
  // the joiner alone in a lookalike room.
  if (generation) {
    out = /[?&]gen=/.test(out)
      ? out.replace(/([?&]gen=)[^&]*/, `$1${encodeURIComponent(generation)}`)
      : out + (out.includes("?") ? "&" : "?") + `gen=${encodeURIComponent(generation)}`;
  }
  return out;
}

/** Generation carried by an invite link, if any. */
export function generationFromSearch(search: string): string | null {
  const params = new URLSearchParams(
    search.startsWith("?") ? search.slice(1) : search,
  );
  const gen = params.get("gen");
  return gen && /^[a-z0-9]{4,32}$/i.test(gen) ? gen : null;
}
