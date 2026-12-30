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
 *   stored + room/gen → on (guest stripped the param);
 *   stored on a plain link → off (R6, no plain-link enable)
 *   otherwise    → off (legacy pipeline, seamless fallback)
 * A new param value, so old ?jtce=0/1 benchmark links cannot
 * half-enable vNext, and ?engine= is not overloaded further.
 */

export const JTCE_STORAGE_KEY = "justalk-jtce-vnext";
export const JTCE_BUILD_MARKER = "JTCE vNext · build 20261230-r10";

export const JTCE_SPEAKER_MARKER = "JTCE speaker · build 20261230-r10";

/** Round 2: "speaker" = speaker-owned capture inversion on top
 *  of the vnext ledger/context/quota layer. Distinct mode so
 *  phone results never conflate with the round-1 funnel. */
export type JtceMode = "speaker" | "vnext" | "off";

/** True for both JTCE modes (shared ledger/context layer). */
export function jtceOn(mode: JtceMode): boolean {
  return mode === "vnext" || mode === "speaker";
}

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
  if (all.includes("speaker")) return { mode: "speaker", store: "speaker", clearStored: false };
  if (all.includes("vnext")) return { mode: "vnext", store: "vnext", clearStored: false };
  // An explicit non-vnext value (old ?jtce=1 benchmark link)
  // must not half-enable vNext from a stored opt-in.
  if (all.length > 0) return { mode: "off", store: null, clearStored: false };
  // R6 stored-enable close: a stored opt-in must NOT turn a
  // later PLAIN link into JTCE (tester dock: plain-link
  // enable). Stored mode applies only when joining a room
  // (room/gen in the URL — invite/rejoin whose jtce param was
  // stripped); the home/plain link stays legacy until the
  // explicit ?jtce=speaker link is used again.
  const joining = params.has("room") || params.has("gen");
  if (joining && input.stored === "speaker") return { mode: "speaker", store: null, clearStored: false };
  if (joining && input.stored === "vnext") return { mode: "vnext", store: null, clearStored: false };
  return { mode: "off", store: null, clearStored: false };
}

/** Carry the flag forward into invite/share links so the guest
 *  lands in the same mode as the host. */
export function withJtceParam(url: string, mode: JtceMode, generation?: string): string {
  if (!jtceOn(mode)) return url;
  // Tester R1 F1: params must land BEFORE any #fragment —
  // appended after it they are never parsed as search.
  const hashAt = url.indexOf("#");
  const base = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const fragment = hashAt >= 0 ? url.slice(hashAt) : "";
  let out = /[?&]jtce=/.test(base)
    ? base.replace(/([?&]jtce=)[^&#]*/, `$1${mode}`)
    : base + (base.includes("?") ? "&" : "?") + `jtce=${mode}`;
  if (generation) {
    out = /[?&]gen=/.test(out)
      ? out.replace(/([?&]gen=)[^&#]*/, `$1${encodeURIComponent(generation)}`)
      : out + (out.includes("?") ? "&" : "?") + `gen=${encodeURIComponent(generation)}`;
  }
  return out + fragment;
}

/** Generation carried by an invite link, if any. */
export function generationFromSearch(search: string): string | null {
  const params = new URLSearchParams(
    search.startsWith("?") ? search.slice(1) : search,
  );
  const gen = params.get("gen");
  return gen && /^[a-z0-9]{4,32}$/i.test(gen) ? gen : null;
}

/** Engine A/B (Boost B vs ChatGPT): Gemini Live primary by
 *  default; Live Translate only behind explicit A/B flag —
 *  TE/GU support UNVERIFIED, never silently primary. */
export type JtceEngineAB = "gemini-live" | "live-translate-ab";
export const LIVE_TRANSLATE_TE_GU_VERIFIED = false;
export function resolveEngineAB(search: string): JtceEngineAB {
  const params = new URLSearchParams(
    search.startsWith("?") ? search.slice(1) : search,
  );
  return params.get("engine") === "live-translate"
    ? "live-translate-ab"
    : "gemini-live";
}
