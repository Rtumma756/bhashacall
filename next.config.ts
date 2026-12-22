import type { NextConfig } from "next";

/**
 * Dec 22, 2026 audit headers (Preview only).
 * CSP notes: microphone is governed by Permissions-Policy (self).
 * connect-src stays broad (https:/wss:) because the client talks
 * directly to PeerJS signaling (0.peerjs.com), Gemini Live and
 * Deepgram websockets, and TURN/ICE endpoints vary — narrowing it
 * risks breaking the voice path awaiting Rakesh's verdict; recorded
 * as a residual. script-src keeps 'unsafe-inline' (Next inline
 * bootstrap, no nonce plumbing yet) — also a residual. No eval
 * allowance. blob:/data: allowed for recorded/TTS audio and
 * workers so mic capture and playback keep working. script-src
 * MUST include blob:: AudioWorklet.addModule(blob:) (call-live,
 * call-groq, call-v4 capture) is governed by script-src, not
 * worker-src — without it capture silently degrades to the
 * ScriptProcessor fallback (independent-tester defect, Dec 22).
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: data:",
  "font-src 'self' data:",
  "connect-src 'self' https: wss: blob: data:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: CSP },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "microphone=(self), camera=(), geolocation=(), payment=(), usb=()",
  },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains",
  },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
};

export default nextConfig;
