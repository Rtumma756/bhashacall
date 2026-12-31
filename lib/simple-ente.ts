/**
 * Simple EN<->Telugu rebuild — pure helpers (Dec 31, 2026, marker
 * simple-ente-r2). Stateless clause pipeline per AUDIT-R17.md:
 * reuse lib/peer, lib/stt-capture (worklet/WAV/mic ladder), VAD
 * extract from lib/jtce-vnext/speaker, groq routes, TTS prime.
 * No engines/ledger/speculative provisional. This file only holds
 * code/queue/backoff/row/ring-slice logic so it is unit-testable.
 */
export const SIMPLE_MARKER = "simple-ente-r2";
export type SimpleLang = "en" | "te";
export const otherLang = (l: SimpleLang): SimpleLang => (l === "en" ? "te" : "en");
export const langLabel = (l: SimpleLang) => (l === "en" ? "English" : "తెలుగు Telugu");

export function makeCode(rand: () => number = Math.random): string {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 6; i++) out += chars[Math.floor(rand() * chars.length)];
  return out;
}
export const hostPeerId = (code: string) => `bc-${code.trim().toUpperCase()}`;
export const guestPeerId = (code: string, rand: () => number = Math.random) =>
  `bc-${code.trim().toUpperCase()}-g${Math.floor(rand() * 1e6).toString(36)}`;

/** Quota (429): queue + backoff retry, call never torn down.
 *  Other leg failures: retry once, then drop the clause visibly. */
export const isQuotaStatus = (status: number) => status === 429;
export function backoffMs(attempt: number): number {
  return Math.min(16_000, 2_000 * 2 ** Math.max(0, attempt));
}
export const MAX_QUOTA_RETRIES = 4;
export const MAX_LEG_RETRIES = 1;

/** Sequential queue: clauses processed/spoken one at a time, in order. */
export class SerialQueue {
  private chain: Promise<unknown> = Promise.resolve();
  depth = 0;
  run<T>(job: () => Promise<T>): Promise<T> {
    this.depth++;
    const p = this.chain.then(job, job);
    this.chain = p.catch(() => undefined).then(() => { this.depth--; });
    return p;
  }
}

export interface SimpleRow {
  seq: number;
  heard: string;
  translated: string;
  at: number;
}
/** Append a final clause once (dedupe by seq across reconnects),
 *  held on screen, capped. No provisional rows (AUDIT-R17). */
export function applyClause(rows: SimpleRow[], row: SimpleRow, cap = 12): SimpleRow[] {
  if (rows.some((r) => r.seq === row.seq)) return rows;
  return [...rows, row].sort((a, b) => a.seq - b.seq).slice(-cap);
}

/**
 * End-anchored PCM ring (r14 lesson): frames arrive with wall-clock
 * timestamps; a clause [startMs,endMs] is sliced from the ring by
 * time, so a late VAD event still gets exactly its own audio.
 */
export class PcmRing {
  private frames: Array<{ tMs: number; pcm: Float32Array }> = [];
  constructor(private keepMs = 30_000) {}
  push(tMs: number, pcm: Float32Array): void {
    this.frames.push({ tMs, pcm });
    while (this.frames.length && tMs - this.frames[0].tMs > this.keepMs) this.frames.shift();
  }
  slice(startMs: number, endMs: number): Float32Array {
    const parts = this.frames.filter((f) => f.tMs >= startMs - 20 && f.tMs <= endMs);
    const total = parts.reduce((n, f) => n + f.pcm.length, 0);
    const out = new Float32Array(total);
    let off = 0;
    for (const f of parts) { out.set(f.pcm, off); off += f.pcm.length; }
    return out;
  }
  clear(): void { this.frames = []; }
}

/** Heartbeat health: stale when no pong inside the window. */
export const heartbeatStale = (lastSeenMs: number, nowMs: number, windowMs = 15_000) =>
  lastSeenMs > 0 && nowMs - lastSeenMs > windowMs;

/** Reconnect backoff for guest re-dial: 1s/2s/5s, cap 10s (AUDIT-R17). */
export function redialDelayMs(attempt: number): number {
  return [1_000, 2_000, 5_000][Math.min(attempt, 2)] ?? 10_000;
}
