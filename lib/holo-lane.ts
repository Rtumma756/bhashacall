/**
 * JusTalk V5 dual holograms (Dec 10, 2026) — pure lane mapping
 * and fallback selection for the hologram stage.
 *
 * The holograms are a pure render consumer of the turn feed: each
 * one mirrors its lane's latest turn (the same turn object, the
 * same twoLineFeedLines output as the feed — never a second store,
 * never an engine call). These helpers are the only logic the
 * stage needs, kept pure so it is unit-testable in node.
 *
 * - latestTurnsByLane: the latest turn per lane (Host right,
 *   Guest left). The feed list is chronological, so the LAST
 *   matching turn in each lane wins — an open (interim) turn is a
 *   turn, so the hologram streams while the peer is speaking.
 *   Group calls: every non-host peer shares the guest lane; the
 *   chip (GUEST N) still disambiguates.
 * - holoFallbackReason: the static fallback (CSS glass silhouette
 *   + the same text) renders when WebGL is unavailable or the
 *   canvas render throws. WebGL-unavailable wins over a render
 *   error — if there is no context, there is nothing to render.
 */
export type HoloLane = "host" | "guest";

export type HoloFallbackReason = "webgl-unavailable" | "render-error";

export function latestTurnsByLane<T>(
  turns: readonly T[],
  laneOf: (t: T) => HoloLane,
): { host: T | null; guest: T | null } {
  let host: T | null = null;
  let guest: T | null = null;
  for (const t of turns) {
    if (laneOf(t) === "host") host = t;
    else guest = t;
  }
  return { host, guest };
}

export function holoFallbackReason(opts: {
  webglSupported: boolean;
  renderError: boolean;
}): HoloFallbackReason | null {
  if (!opts.webglSupported) return "webgl-unavailable";
  if (opts.renderError) return "render-error";
  return null;
}
