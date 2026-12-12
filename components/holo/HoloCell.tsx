"use client";

import { Component, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { motion } from "framer-motion";
import type { HoloLane } from "@/lib/holo-lane";
import type { HoloPointer } from "./HoloFigure";

/**
 * JusTalk V5 dual holograms (Dec 10, 2026) — one hologram cell.
 *
 * The canvas is lazy-loaded (next/dynamic, ssr:false) so the
 * landing/join screens pay nothing; the HTML text block below
 * the figure is always rendered, so the turn is readable even
 * before the chunk lands or when 3D fails. Text is the same
 * twoLineFeedLines output as the feed (props), materialised by
 * Framer Motion on a new turn id; interim text streams in place
 * on the same node (same key → no remount, no flicker).
 *
 * Fallback: WebGL unavailable, context probe fails, or the error
 * boundary trips → a CSS glass silhouette + the same text,
 * data-testid="holo-fallback". The call keeps working.
 */

const HoloCanvas = dynamic(() => import("./HoloFigure").then((m) => m.HoloCanvas), {
  ssr: false,
});

export interface HoloCellProps {
  lane: HoloLane;
  /** "HOST" / "GUEST 1" — text identity, never colour alone. */
  label: string;
  /** Detected-language display name for the turn (or the lane's
   * participant language when the lane has no turn yet). */
  langName: string;
  turnId: string | null;
  /** twoLineFeedLines output: [heard line, translation line]. */
  lines: string[];
  isInterim: boolean;
  /** Translation still generating for this turn. */
  translating: boolean;
  speaking: boolean;
  /** showOriginal toggle (and per-turn hide) from the feed. */
  showHeard: boolean;
  reducedMotion: boolean;
  color: string;
}

function probeWebGL(): boolean {
  try {
    const c = document.createElement("canvas");
    return !!(c.getContext("webgl2") || c.getContext("webgl"));
  } catch {
    return false;
  }
}

class HoloCanvasBoundary extends Component<
  { onError: () => void; children: ReactNode },
  { error: boolean }
> {
  state = { error: false };

  static getDerivedStateFromError(): { error: boolean } {
    return { error: true };
  }

  componentDidCatch(): void {
    this.props.onError();
  }

  render(): ReactNode {
    if (this.state.error) return null;
    return this.props.children;
  }
}

export function HoloCell(props: HoloCellProps) {
  const { lane, label, langName, turnId, lines, isInterim, translating, speaking, showHeard, reducedMotion, color } = props;
  const [webglSupported, setWebglSupported] = useState(true);
  const [renderError, setRenderError] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [tilt, setTilt] = useState({ x: 0, y: 0 });
  const [tabVisible, setTabVisible] = useState(true);
  const [isMobile, setIsMobile] = useState(false);
  const pointerRef = useRef<HoloPointer>({ x: 0, y: 0 });

  useEffect(() => {
    setWebglSupported(probeWebGL());
    setIsMobile(window.matchMedia("(max-width: 991px)").matches);
    const onVis = () => setTabVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const fallback = !webglSupported || renderError;
  const heardLine = showHeard ? lines[0] : undefined;
  const translationLine = lines[1];

  return (
    <div
      className={`holo-cell holo-${lane}${hovered ? " holo-hover" : ""}`}
      data-testid={`holo-${lane}`}
      data-speaker={lane}
      data-active={speaking ? "true" : "false"}
      style={{ "--holo-color": color } as CSSProperties}
      onPointerMove={(e) => {
        // Hover tilt is a desktop-pointer affordance only; touch
        // pointers are a no-op.
        if (e.pointerType !== "mouse") return;
        const rect = e.currentTarget.getBoundingClientRect();
        const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
        pointerRef.current = { x: nx, y: ny };
        setTilt({ x: nx, y: ny });
        setHovered(true);
      }}
      onPointerLeave={() => {
        pointerRef.current = { x: 0, y: 0 };
        setTilt({ x: 0, y: 0 });
        setHovered(false);
      }}
    >
      <div
        className="holo-canvas-wrap"
        style={
          hovered && !reducedMotion
            ? { transform: `perspective(600px) rotateY(${tilt.x * 4}deg) rotateX(${(-tilt.y * 4).toFixed(2)}deg)` }
            : undefined
        }
      >
        {fallback ? (
          <div className="holo-fallback" data-testid="holo-fallback" aria-hidden="true">
            <div className="holo-silhouette" />
            <div className="holo-base-ring" />
          </div>
        ) : (
          <HoloCanvasBoundary onError={() => setRenderError(true)}>
            <HoloCanvas
              color={color}
              speaking={speaking}
              reducedMotion={reducedMotion}
              active={tabVisible}
              mobile={isMobile}
              pointerRef={pointerRef}
            />
          </HoloCanvasBoundary>
        )}
      </div>
      <div className="holo-text" data-turn-id={turnId ?? undefined}>
        <div className="holo-chip">
          <span className="holo-chip-label">{label}</span>
          <span className="holo-chip-lang">{langName}</span>
          {isInterim && <span className="holo-live">● LIVE</span>}
        </div>
        <motion.div
          key={turnId ?? "empty"}
          initial={reducedMotion ? false : { opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.35, ease: "easeOut" }}
          className="holo-lines"
        >
          {heardLine ? (
            <div className="holo-heard">{heardLine}</div>
          ) : !turnId ? (
            <div className="holo-heard holo-placeholder">Listening…</div>
          ) : null}
          {translationLine ? (
            <div className="holo-translated">{translationLine}</div>
          ) : translating ? (
            <div className="holo-translated holo-translating">
              Translating…
              <span className="spinner-grow spinner-grow-sm text-success ms-2" role="status" aria-label="Still translating" />
            </div>
          ) : null}
        </motion.div>
      </div>
    </div>
  );
}
