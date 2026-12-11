/**
 * Server-side guards for the minting routes (Dec 3, SEC-1/SEC-2).
 *
 * /api/live-token mints ephemeral Gemini tokens — each mint burns
 * one of the ~20/day free-tier requests, so an unguarded route
 * lets anyone exhaust the quota by itself. /api/turn mints live
 * TURN credentials — unguarded, anyone can harvest them. Both
 * routes now require:
 *
 *  1. Origin check — a browser request whose Origin/Referer is
 *     present and foreign is rejected. Same-origin fetch from the
 *     app sends the site's own Origin (POST) or no Origin at all
 *     (same-origin GET), so legit calls pass. This stops another
 *     website minting tokens in the user's browser; it is not a
 *     defence against curl — nothing is, for a route the app
 *     itself must call — which is what the per-IP bucket is for.
 *  2. Per-IP token bucket — a fixed window (1 h) with a per-route
 *     cap. A legit call mints a handful of tokens (1 prefetch +
 *     1 per peer session + retries / mode-flip restarts); the caps
 *     leave headroom for that and still bound abuse. Exceeding the
 *     cap answers 429 with the same { error: "rate_limited" }
 *     shape the client already maps to its "free tier is busy"
 *     UI, so a legit user who trips it sees a retryable pause,
 *     not a crash.
 *
 * The buckets live in module memory: on Vercel serverless each
 * instance tracks its own counters (best-effort, not exact). That
 * is enough here — the quota itself is the hard backstop, and
 * these guards raise the cost of burning it from "one fetch" to
 * "one fetch per IP per instance per hour".
 *
 * ALLOWED_ORIGINS (comma-separated hosts or origins, optional):
 * extra origins allowed through the check — e.g. a second
 * deployment domain the app is served from.
 */

const WINDOW_MS = 60 * 60 * 1000; // 1 h fixed window

type Bucket = { count: number; windowStart: number };
const buckets = new Map<string, Bucket>();
// V5 Phase 3 (F-6): burst buckets live in a separate map so the
// hourly and burst windows never collide on the same key.
const burstBuckets = new Map<string, Bucket>();

function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const real = req.headers.get("x-real-ip")?.trim();
  if (real) return real;
  return "unknown";
}

/**
 * True when the request is allowed through the origin check:
 * no Origin/Referer (same-origin fetch, server-to-server, curl),
 * or an Origin/Referer whose host is the request's own host or
 * an ALLOWED_ORIGINS entry.
 */
export function isAllowedOrigin(req: Request): boolean {
  const origin = req.headers.get("origin") ?? req.headers.get("referer") ?? null;
  if (!origin) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const host = req.headers.get("host") ?? "";
  if (host && originHost === host) return true;
  const allow = (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const entry of allow) {
    try {
      if (new URL(entry).host === originHost) return true;
    } catch {
      if (entry === originHost) return true;
    }
  }
  return false;
}

/**
 * Fixed-window per-IP bucket for one route (`key`). Returns
 * { ok, remaining }. Callers answer 429 when !ok.
 */
export function checkRateLimit(
  req: Request,
  key: string,
  limit: number,
): { ok: boolean; remaining: number } {
  return checkRateLimitWindow(req, key, limit, WINDOW_MS, buckets);
}

/**
 * V5 Phase 3 (F-6): fixed-window per-IP bucket with an explicit
 * window, over the given bucket store. The hourly bucket
 * (`checkRateLimit`) is the sustained cap; the burst bucket is
 * the short-window cap. Both are per-serverless-instance
 * in-memory — best-effort, not exact (see module header).
 */
export function checkRateLimitWindow(
  req: Request,
  key: string,
  limit: number,
  windowMs: number,
  store: Map<string, Bucket> = buckets,
): { ok: boolean; remaining: number } {
  const bucketKey = `${key}:${clientIp(req)}`;
  const now = Date.now();
  const existing = store.get(bucketKey);
  if (!existing || now - existing.windowStart >= windowMs) {
    store.set(bucketKey, { count: 1, windowStart: now });
    return { ok: true, remaining: limit - 1 };
  }
  if (existing.count >= limit) return { ok: false, remaining: 0 };
  existing.count += 1;
  return { ok: true, remaining: limit - existing.count };
}

/**
 * V5 Phase 3 (F-6, architecture §7.10.1 layers 0–1): the guard
 * for the expensive routes (`/api/v4/translate`,
 * `/api/v4/stt-openrouter`, `/api/v4/stt-live`, trial routes).
 * Origin check first (foreign Origin/Referer → 403, before any
 * provider call), then the per-IP buckets: sustained hourly cap
 * plus a burst cap. The caps were recalibrated Dec 10
 * (guest-stall fix, item 6) against MEASURED real-call traffic
 * (v5-live-proof/probe-translate-rate.mjs/.json, local two-phone
 * call, healthy upstream): a fast pace (a turn every 4 s) makes
 * 15.0 translate POSTs/min, a normal pace (a turn every 8 s)
 * 7.5/min — exactly 1 POST per turn, 0 rescue POSTs while the
 * upstream is healthy (the rescue only fires for stale turns).
 * The old 60/hr + 10/min burst were "design starting values…
 * to be validated against real-call traffic" — and they fail
 * that validation: a normal call exceeds 10/min by design, and
 * the old rescue loop (1 POST/s per stuck turn) blew the burst
 * cap on its own. The new budgets leave headroom over measured
 * traffic: burst 30/min (2× the fastest measured pace, and room
 * for the bounded rescue's ≤3 attempts per stuck turn), hourly
 * 600 (10/min sustained — an hour-long call at the fast pace
 * plus rescue headroom). The guard stays — rate limiting is not
 * removed — but it no longer throttles a legit call.
 *
 * Honest limits (stated, not hidden): buckets are
 * per-serverless-instance in-memory, so a burst spread across N
 * instances gets N× the budget, counts reset on instance
 * recycle / cold start, and there is no global daily cap. This
 * layer is a dampener, not a guarantee — the room-token layer
 * (Phase 8) is the real enforcement.
 *
 * The `engine` parameter (`v4` | `v5`, from a query param or a
 * body/form field) is accepted and ignored for the bucket: V5
 * callers send `engine=v5`, V4 callers omit it, and both are
 * treated identically today — the parameter exists so a future
 * split needs no route change (shared-route discipline §1.3).
 */
/** Burst cap for the expensive routes (per IP, per minute).
 * Dec 11 latency-first recalibration (speculative partial
 * translation): a normal-pace direction now makes 7.5 final +
 * <=8 speculative (client-capped, lib/v5-latency.ts
 * SPEC_MAX_PER_MIN) = ~15.5 translate POSTs/min; both phones on
 * one household IP = ~31/min. Fast pace (turn/4 s/direction):
 * 15 final + 8 speculative = 23/min/direction, 46/min per IP,
 * plus bounded-rescue headroom. Burst 60/min covers the fast
 * measured pace with headroom; the client speculative cap +
 * 429 shed keep finals prioritised under Groq's 30 req/min
 * upstream cap. The guard stays — it is recalibrated to the
 * new measured-by-construction traffic, not removed. */
export const EXPENSIVE_ROUTE_BURST_PER_MIN = 60;
/** Sustained cap for the expensive routes (per IP, per hour).
 * Dec 11: a normal hour-long 1:1 call from one IP is
 * ~31/min sustained = ~1,860/hr; 2,400 (40/min sustained)
 * covers it plus rescue headroom without throttling a legit
 * call. (The old 600 would have tripped mid-call once
 * speculative translation landed.) */
export const EXPENSIVE_ROUTE_HOURLY = 2400;
export function guardExpensiveRoute(
  req: Request,
  key: string,
  hourlyLimit = EXPENSIVE_ROUTE_HOURLY,
): { ok: true } | { ok: false; status: number; error: string } {
  if (!isAllowedOrigin(req)) {
    return { ok: false, status: 403, error: "forbidden_origin" };
  }
  if (!checkRateLimit(req, key, hourlyLimit).ok) {
    return { ok: false, status: 429, error: "rate_limited" };
  }
  if (!checkRateLimitWindow(req, `${key}:burst`, EXPENSIVE_ROUTE_BURST_PER_MIN, 60_000, burstBuckets).ok) {
    return { ok: false, status: 429, error: "rate_limited" };
  }
  return { ok: true };
}
