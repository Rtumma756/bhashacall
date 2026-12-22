/**
 * Dec 22, 2026 audit guard (Preview only) — pure request classification
 * for the proxy: CSRF (cross-site / Origin mismatch) and body-size caps
 * on mutating API routes. No voice/translation logic lives here; route
 * handlers are untouched so the Astra verdict Preview behaviour is
 * unchanged for same-origin callers.
 *
 * JusTalk has no inbound webhooks and no Bearer-authenticated API
 * callers: every mutating /api/* route is called same-origin by the
 * app itself (guest join is PeerJS/WebRTC, not an API call), so no
 * exemptions are needed. Requests with neither Sec-Fetch-Site nor
 * Origin (non-browser health probes, curl) are allowed — browsers
 * always send Origin on POST, so a cross-site browser POST is caught
 * by at least one of the two checks.
 */

export const JSON_BODY_CAP_BYTES = 256_000; // matches /api/diag's existing cap
export const AUDIO_BODY_CAP_BYTES = 25 * 1024 * 1024; // Groq upload ceiling; utterances are far smaller

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Routes that accept multipart audio uploads (legitimately large). */
export function isAudioUploadPath(pathname: string): boolean {
  return /(transcribe|stt)/.test(pathname);
}

export function bodyCapFor(pathname: string, contentType: string | null): number {
  if (isAudioUploadPath(pathname) || (contentType ?? "").includes("multipart/form-data")) {
    return AUDIO_BODY_CAP_BYTES;
  }
  return JSON_BODY_CAP_BYTES;
}

export interface GuardInput {
  method: string;
  pathname: string;
  host: string | null;
  origin: string | null;
  secFetchSite: string | null;
  contentLength: string | null;
  contentType: string | null;
}

export type GuardVerdict =
  | { ok: true }
  | { ok: false; status: 403 | 413; error: string };

export function auditGuard(input: GuardInput): GuardVerdict {
  if (!input.pathname.startsWith("/api/") || !MUTATING.has(input.method.toUpperCase())) {
    return { ok: true };
  }
  // CSRF: explicit cross-site fetch metadata.
  if (input.secFetchSite === "cross-site") {
    return { ok: false, status: 403, error: "cross-site request blocked" };
  }
  // CSRF: Origin present but not this host.
  if (input.origin && input.host) {
    let originHost: string | null = null;
    try {
      originHost = new URL(input.origin).host;
    } catch {
      return { ok: false, status: 403, error: "invalid origin" };
    }
    if (originHost !== input.host) {
      return { ok: false, status: 403, error: "cross-origin request blocked" };
    }
  }
  // Body cap via Content-Length (chunked bodies without it pass;
  // route handlers still parse bounded fields — noted residual).
  if (input.contentLength) {
    const len = Number(input.contentLength);
    if (Number.isFinite(len) && len > bodyCapFor(input.pathname, input.contentType)) {
      return { ok: false, status: 413, error: "request body too large" };
    }
  }
  return { ok: true };
}
