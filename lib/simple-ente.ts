/**
 * Simple 4-language call — pure helpers (Jan 1, 2027, marker
 * simple-4lang-r4; r3 was 4-language, r2 EN<->Telugu only). Stateless clause
 * pipeline per AUDIT-R17.md: reuse lib/peer, lib/stt-capture
 * (worklet/WAV/mic ladder), VAD extract from lib/jtce-vnext/speaker,
 * groq routes (server allowlist already hi/te/gu/en), TTS prime.
 * No engines/ledger/speculative provisional. This file only holds
 * language/code/queue/backoff/row/ring-slice logic so it is
 * unit-testable.
 */
export const SIMPLE_MARKER = "simple-4lang-r4";
export type SimpleLang = "en" | "hi" | "gu" | "te";
export interface SimpleLangMeta {
  code: SimpleLang;
  /** English name, e.g. "Hindi". */
  label: string;
  /** Native-script name, e.g. "हिन्दी". */
  native: string;
  /** BCP-47 for speechSynthesis / ASR hint, e.g. "hi-IN". */
  bcp47: string;
}
export const SIMPLE_LANGS: SimpleLangMeta[] = [
  { code: "en", label: "English", native: "English", bcp47: "en-IN" },
  { code: "hi", label: "Hindi", native: "हिन्दी", bcp47: "hi-IN" },
  { code: "gu", label: "Gujarati", native: "ગુજરાતી", bcp47: "gu-IN" },
  { code: "te", label: "Telugu", native: "తెలుగు", bcp47: "te-IN" },
];
export const isSimpleLang = (v: unknown): v is SimpleLang =>
  v === "en" || v === "hi" || v === "gu" || v === "te";
export const langMeta = (l: SimpleLang): SimpleLangMeta =>
  SIMPLE_LANGS.find((m) => m.code === l) ?? SIMPLE_LANGS[0];
/** "हिन्दी Hindi" style label (English stays plain "English"). */
export const langLabel = (l: SimpleLang) => {
  const m = langMeta(l);
  return m.native === m.label ? m.label : `${m.native} ${m.label}`;
};
/** A call pair must be two different languages. */
export const isValidPair = (a: SimpleLang, b: SimpleLang) => a !== b;
/** Legacy r2 default counterpart (old links carry no peer param):
 *  en<->te habit preserved; hi/gu default the other side to English. */
export const otherLang = (l: SimpleLang): SimpleLang =>
  l === "en" ? "te" : "en";

/** Guest share link encodes BOTH sides: lang = guest speaks,
 *  peer = host speaks. Backward compatible: r2 links
 *  (?code&role=guest&lang=te) still parse, peer defaults via
 *  otherLang. */
export function buildGuestLink(
  origin: string, code: string, guestLang: SimpleLang, hostLang: SimpleLang,
): string {
  return `${origin}/simple?code=${code.trim().toUpperCase()}&role=guest&lang=${guestLang}&peer=${hostLang}`;
}
export interface SimpleLinkParams {
  code: string;
  role: "host" | "guest";
  /** This phone's language (preset from link, changeable). */
  lang: SimpleLang;
  /** The other phone's language as encoded/expected. */
  peer: SimpleLang;
}
export function parseSimpleParams(search: string): SimpleLinkParams {
  const q = new URLSearchParams(search);
  const role = q.get("role") === "guest" ? "guest" : "host";
  const langRaw = q.get("lang");
  const lang: SimpleLang = isSimpleLang(langRaw)
    ? langRaw
    : role === "guest" ? "te" : "en";
  const peerRaw = q.get("peer");
  const peer: SimpleLang = isSimpleLang(peerRaw) ? peerRaw : otherLang(lang);
  return { code: (q.get("code") || "").toUpperCase(), role, lang, peer };
}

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
  /** Utterance identity (r3 architecture): dedupe/correction by id,
   *  never by text. Optional for rows saved by older builds. */
  id?: string;
  state?: "provisional" | "committed" | "delivered" | "played" | "superseded";
  replacesId?: string;
}
/** Append a final clause once, held on screen, capped. Dedupe by
 *  utterance id when present (seq fallback for older peers); a
 *  correction removes the row it replaces. No provisional text rows
 *  (speaking indicator only, AUDIT-R17). */
export function applyClause(rows: SimpleRow[], row: SimpleRow, cap = 12): SimpleRow[] {
  if (row.id ? rows.some((r) => r.id === row.id)
             : rows.some((r) => r.seq === row.seq)) return rows;
  const kept = row.replacesId ? rows.filter((r) => r.id !== row.replacesId) : rows;
  return [...kept, row].sort((a, b) => a.seq - b.seq).slice(-cap);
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

/** r4 unavailable-id recovery: a fresh host code that is never the
 *  busy one (the old bc-<code> registration is still held on the
 *  PeerJS cloud by a prior tab/session). Bounded loop, then a
 *  deterministic mutation so recovery can never spin. */
export function recoveryCode(oldCode: string, rand: () => number = Math.random): string {
  const old = oldCode.trim().toUpperCase();
  for (let i = 0; i < 20; i++) {
    const c = makeCode(rand);
    if (c !== old) return c;
  }
  return (old[0] === "A" ? "B" : "A") + old.slice(1).padEnd(5, "2").slice(0, 5);
}

/** r4 generation guard: only the CURRENT data/media connection may
 *  schedule a reconnect. A replaced (stale) connection's late
 *  close/error/ICE-failed must never churn a healthy call. */
export const isCurrentConn = (connGen: number, currentGen: number) =>
  connGen === currentGen && connGen > 0;
export const shouldReconnectForConn = (
  connGen: number, currentGen: number, ended: boolean,
) => !ended && isCurrentConn(connGen, currentGen);

export interface IceServerLike {
  urls: string | string[];
  username?: string;
  credential?: string;
}
/** r4 ICE selection (simple page only): when the server-minted
 *  Cloudflare TURN is configured (verified configured:true on r3),
 *  prefer STUN + minted TURN and DROP the five unverified
 *  static-auth variants of one host — each is a separate TURN
 *  allocation iOS must gather, slowing/failing gathering for no
 *  proven relay. When no minted TURN exists, keep the free
 *  static-auth fallback (relay is never removed blindly).
 *  Dedupes identical url+username entries. */
export function selectIceServers<T extends IceServerLike>(
  stun: T[], staticAuth: T[], minted: T[], preferMintedTurn = false,
): T[] {
  const picked = preferMintedTurn && minted.length > 0
    ? [...stun, ...minted]
    : [...stun, ...staticAuth, ...minted];
  const seen = new Set<string>();
  return picked.filter((s) => {
    const key = `${Array.isArray(s.urls) ? s.urls.join(",") : s.urls}|${s.username ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Reconnect backoff for guest re-dial: 1s/2s/5s, cap 10s (AUDIT-R17). */
export function redialDelayMs(attempt: number): number {
  return [1_000, 2_000, 5_000][Math.min(attempt, 2)] ?? 10_000;
}
