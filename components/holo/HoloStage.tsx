"use client";

import { useEffect, useState } from "react";
import { HoloCell, type HoloCellProps } from "./HoloCell";

/**
 * JusTalk V5 dual holograms (Dec 10, 2026) — the two-cell stage.
 *
 * Guest left, Host right, aligned over the lane columns (desktop
 * ≥992px mirrors the transcript grid: two minmax(300px,1fr)
 * columns with the 16px centre gutter; 390px is a compact dual
 * strip, ~120px tall, between the panel head (toggle row) and
 * the feed list — the reference screen's slot
 * (reference-call-screen.jpg, Dec 10 ~9:20 a.m.). Rendered only
 * on the call screen, only in spoken modes — Call-only mode
 * hides the whole stage (the panel keeps its existing copy).
 * Each cell is a pure render consumer of its lane's latest
 * turn; nothing here calls the engine.
 *
 * prefers-reduced-motion → static frame: no float, no parallax,
 * no scan animation (the canvas gets frameloop="never", the text
 * appears without the materialise animation).
 */

export interface HoloStageProps {
  guest: Omit<HoloCellProps, "lane" | "reducedMotion">;
  host: Omit<HoloCellProps, "lane" | "reducedMotion">;
}

export function HoloStage({ guest, host }: HoloStageProps) {
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  return (
    <div className="holo-stage" data-testid="holo-stage" role="group" aria-label="Live holograms">
      <HoloCell lane="guest" reducedMotion={reducedMotion} {...guest} />
      <HoloCell lane="host" reducedMotion={reducedMotion} {...host} />
    </div>
  );
}
