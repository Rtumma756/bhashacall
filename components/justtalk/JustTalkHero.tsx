"use client";

/**
 * Just Talk hero backdrop + mascot controller (Dec 12, 2026).
 *
 * Presentation layer only. The photograph is a clean plate made
 * from the approved reference (all baked-in UI removed; the two
 * golden snub-nosed monkeys, headsets, moss branch, mountains and
 * waterfall kept), served as hero-desktop / hero-mobile (mobile
 * art direction keeps BOTH monkeys in frame) with a JPG fallback.
 * Real nav / heading / panel render on top in app/page.tsx.
 *
 * Living animation layered on the photo:
 *  - subtle breathing scale on the plate,
 *  - cyan→purple waveform bars between the monkeys, amplitude
 *    and speed driven by `state`,
 *  - drifting mist / foliage shimmer,
 *  - left/right speaking glow (who is talking).
 * `prefers-reduced-motion` freezes all of it (globals.css), and
 * the still plate + static waveform remain as the fallback.
 *
 * State mapping (wired in app/page.tsx from existing states, no
 * engine changes):
 *  idle         home screen
 *  connecting   waiting screen / callState connecting / reconnecting
 *  speaking     I am speaking (localSpeaking) — left glow
 *  listening    peer speaking, or connected and quiet — right glow
 *               when the peer is the one talking
 *  translating  translation voice-over playing / turn in flight
 *               (liveState "speaking" / translationPending)
 *  interrupted  reconnecting mid-call / audio blocked notes
 *  ended        ended screen (waveform settles, dimmed)
 */
export type JustTalkHeroState =
  | "idle"
  | "connecting"
  | "speaking"
  | "listening"
  | "translating"
  | "interrupted"
  | "ended";

const BARS = [
  0.32, 0.5, 0.38, 0.66, 0.45, 0.85, 0.58, 1, 0.72, 0.92, 0.6, 0.8, 0.52, 0.95,
  0.68, 0.44, 0.78, 0.56, 0.88, 0.48, 0.64, 0.4, 0.54, 0.34,
];

export function JustTalkHero({
  state,
  speakingSide = null,
  variant = "home",
}: {
  state: JustTalkHeroState;
  speakingSide?: "left" | "right" | null;
  variant?: "home" | "call";
}) {
  return (
    <div
      className={`jt-hero jt-hero-${variant} jt-state-${state}`}
      data-testid="justtalk-hero"
      data-hero-state={state}
      aria-hidden="true"
    >
      <picture className="jt-hero-picture">
        <source
          media="(max-width: 1023px)"
          srcSet="/justtalk/hero-mobile.webp"
          type="image/webp"
        />
        <source media="(max-width: 1023px)" srcSet="/justtalk/hero-mobile.jpg" />
        <source srcSet="/justtalk/hero-desktop.webp" type="image/webp" />
        <img
          className="jt-hero-img"
          src="/justtalk/hero-desktop.jpg"
          alt=""
          fetchPriority="high"
          draggable={false}
        />
      </picture>
      <div className="jt-hero-topshade" />
      <div className="jt-hero-bottomshade" />
      <div className="jt-mist jt-mist-a" />
      <div className="jt-mist jt-mist-b" />
      <div
        className={`jt-glow jt-glow-left${speakingSide === "left" ? " jt-glow-on" : ""}`}
      />
      <div
        className={`jt-glow jt-glow-right${speakingSide === "right" ? " jt-glow-on" : ""}`}
      />
      <div className="jt-waveform">
        {BARS.map((h, i) => (
          <span
            key={i}
            className="jt-wave-bar"
            style={
              {
                "--jt-bar-h": h,
                animationDelay: `${(i % 12) * 0.09}s`,
              } as React.CSSProperties
            }
          />
        ))}
      </div>
    </div>
  );
}

/** Small cyan→purple waveform mark used in the nav + above the
 * heading (the reference logo). Pure CSS bars, no emoji. */
export function JustTalkWaveMark({ className = "" }: { className?: string }) {
  const heights = [0.45, 0.75, 1, 0.6, 0.9, 0.5, 0.7];
  return (
    <span className={`jt-wavemark ${className}`} aria-hidden="true">
      {heights.map((h, i) => (
        <span
          key={i}
          className="jt-wavemark-bar"
          style={{ "--jt-bar-h": h } as React.CSSProperties}
        />
      ))}
    </span>
  );
}
