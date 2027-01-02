/**
 * BhashaCall rooms + PeerJS wiring.
 *
 * A room is a short 6-character code. The host's PeerJS peer id is
 * derived from the code (`bc-<code>`), so the joiner needs nothing but
 * the code — no account, no server of ours. Signaling runs on the free
 * PeerJS public cloud (0.peerjs.com); media is peer-to-peer WebRTC.
 * STUN alone fails on mobile data / carrier-grade NAT / symmetric NAT
 * — the exact symptom of a call that joins but never carries voice —
 * so the media path also uses the free public OpenRelay TURN relay
 * (openrelay.metered.ca, public demo credentials): when no direct
 * peer-to-peer path can be built, the relay carries the audio.
 */
import { Peer, type DataConnection, type MediaConnection } from "peerjs";
import { selectIceServers } from "./simple-ente";

export type Lang = "hi" | "te" | "gu" | "en";

export const LANGS: Array<{ code: Lang; label: string; native: string }> = [
  { code: "hi", label: "Hindi", native: "हिन्दी" },
  { code: "te", label: "Telugu", native: "తెలుగు" },
  { code: "gu", label: "Gujarati", native: "ગુજરાતી" },
  { code: "en", label: "English", native: "English" },
];

export const LANG_NAME: Record<Lang, string> = {
  hi: "Hindi",
  te: "Telugu",
  gu: "Gujarati",
  en: "English",
};

/** BCP-47 code for the Gemini Live transcription language hint
 * (input/outputAudioTranscription.languageCodes). */
export const LANG_BCP47: Record<Lang, string> = {
  hi: "hi-IN",
  te: "te-IN",
  gu: "gu-IN",
  en: "en-IN",
};

/** Script name used in the translator instruction. */
export const LANG_SCRIPT: Record<Lang, string> = {
  hi: "Devanagari",
  te: "Telugu",
  gu: "Gujarati",
  en: "Latin",
};

/** Language from a BCP-47 code ("te-IN" -> "te"), or null if unknown. */
export function langFromBcp47(code: string | undefined): Lang | null {
  if (!code) return null;
  const prefix = code.split("-")[0]?.toLowerCase();
  return prefix === "hi" || prefix === "te" || prefix === "gu" || prefix === "en" ? prefix : null;
}

/**
 * ASR language codes for one speaker (mixed speech, Dec 1, 2026):
 * people mix languages mid-sentence (Telugu with English and Hindi
 * words in it), so the Live session gets the full candidate list,
 * the speaker's chosen language first. A non-empty list biases
 * recognition toward those languages; an empty list would be
 * auto-detect, which mis-detects on short utterances (the "debería"
 * case) — never used here.
 */
export function asrLanguageCodes(primary: Lang, pair?: readonly Lang[]): string[] {
  // Dec 16 language lock: when the selected pair is known, ASR
  // candidates are the pair + English code-mix ONLY — offering
  // Gujarati/Hindi candidates in an EN<->TE call invited the
  // silence hallucination to pick Gujarati.
  const candidates = pair
    ? [...new Set<Lang>([primary, ...pair, "en"])]
    : [primary, ...LANGS.map((l) => l.code).filter((c) => c !== primary)];
  return candidates.map((c) => LANG_BCP47[c]);
}

const SCRIPT_RANGES: Record<Lang, Array<[number, number]>> = {
  te: [[0x0c00, 0x0c7f]],
  hi: [[0x0900, 0x097f]],
  gu: [[0x0a80, 0x0aff]],
  en: [
    [0x0041, 0x005a],
    [0x0061, 0x007a],
    [0x00c0, 0x00ff],
    [0x0100, 0x017f],
  ],
};

/**
 * Does this text read as the expected language? The Live ASR can
 * mis-detect the language on short utterances (observed in the wild:
 * the Spanish word "debería" transcribed as the Telugu original) —
 * text with letters but none in the expected script is a
 * mis-transcription, not the peer's words, and must never be shown
 * as the original. Text with no letters at all (punctuation /
 * numbers) passes — there is nothing to judge.
 */
export function textMatchesLangScript(text: string, lang: Lang): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return true;
  const ranges = SCRIPT_RANGES[lang];
  return letters.some((ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return ranges.some(([lo, hi]) => cp >= lo && cp <= hi);
  });
}

/**
 * Does this text read as ANY language the app supports? Mixed speech
 * (Dec 1, 2026): a Telugu speaker's sentence can hold English words
 * (Latin) and Hindi words (Devanagari) — a chunk with letters but
 * none in the peer's own script is still their words, not a
 * mis-transcription. The guard's remaining job is dropping text in
 * scripts outside the app's world (Cyrillic, Arabic, CJK…).
 *
 * Accepted trade-off: script cannot distinguish Spanish from
 * English (both Latin), so a Spanish mis-transcription like
 * "debería" passes this guard now. Protection against that moves to
 * the multi-language ASR pin (the model is biased to the four app
 * languages) plus the rewritten instruction — not the guard. This is
 * a caption-only risk; the translation itself is audio-derived.
 */
export function textMatchesSupportedScripts(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return true;
  const allRanges = (Object.values(SCRIPT_RANGES) as Array<Array<[number, number]>>).flat();
  return letters.some((ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return allRanges.some(([lo, hi]) => cp >= lo && cp <= hi);
  });
}

/**
 * Does this transcription hold any real speech? Whisper returns
 * " ." and Gemini "00" for silence / a tone / noise — a turn
 * with no letters is no speech, not a sentence (a spoken number
 * transcribes as words, so requiring a letter is safe). The
 * engines, the heard paths and the transcript funnel all use
 * this, so a no-speech turn is never recorded, translated, shown
 * or counted as missed (Dec 6 UAT, room 6yec32: the transcript
 * filled with "English: ." while all three legs failed).
 * Note textMatchesSupportedScripts deliberately returns true for
 * letter-less text (its job is script filtering, not speech
 * detection) — that is how "." got through it.
 */
export function hasSpeechText(text: string): boolean {
  return /\p{L}/u.test(text);
}

/**
 * Dominant core script of a text by letter count (te/hi/gu/en),
 * or null when no core-script letters exist. Dec 13: the feed
 * badge and STT-leg acceptance read the script actually on
 * screen, not a possibly-wrong LID stamp.
 */
export function dominantScriptLang(text: string): Lang | null {
  const counts: Record<Lang, number> = { hi: 0, te: 0, gu: 0, en: 0 };
  for (const ch of text.match(/\p{L}/gu) ?? []) {
    const cp = ch.codePointAt(0) ?? 0;
    for (const lang of Object.keys(SCRIPT_RANGES) as Lang[]) {
      if (SCRIPT_RANGES[lang].some(([lo, hi]) => cp >= lo && cp <= hi)) {
        counts[lang]++;
        break;
      }
    }
  }
  let best: Lang | null = null;
  for (const lang of Object.keys(counts) as Lang[]) {
    if (counts[lang] > 0 && (best === null || counts[lang] > counts[best])) best = lang;
  }
  return best;
}

/** Supported-script vs unsupported-script letter counts. */
export function scriptLetterCounts(text: string): {
  supported: number;
  unsupported: number;
} {
  const allRanges = (Object.values(SCRIPT_RANGES) as Array<Array<[number, number]>>).flat();
  let supported = 0;
  let unsupported = 0;
  for (const ch of text.match(/\p{L}/gu) ?? []) {
    const cp = ch.codePointAt(0) ?? 0;
    if (allRanges.some(([lo, hi]) => cp >= lo && cp <= hi)) supported++;
    else unsupported++;
  }
  return { supported, unsupported };
}

/**
 * Is an STT leg's result usable as the speaker's words? Dec 13
 * (measured on Preview): Groq Whisper auto-detect on Telugu
 * audio returns Tamil-script garbage ("detectedLanguage:
 * Tamil") — the page script guard then dropped the heard text
 * AND its turn-sync, so the host's Telugu vanished while the
 * translation leg ran on garbage. A result with letters but no
 * supported script is a failed leg: fall through to the next
 * transcriber instead of surfacing/dropping it downstream.
 *
 * Proportion rule (Dec 13 QA D2): ANY-supported-letter was too
 * weak — Tamil garbage carrying one Latin letter ("…a") passed
 * as usable and won its leg. Unsupported-script letters must
 * not DOMINATE: usable only when supported letters exist and
 * unsupported letters are not the majority. Genuine code-mix
 * stays usable (te+en / hi+en are all supported scripts, and a
 * borrowed unsupported-script word inside a supported sentence
 * is a minority); a mostly-Tamil result with a Latin fragment
 * is a failed leg and falls through.
 */
export function sttResultUsable(text: string): boolean {
  if (!hasSpeechText(text)) return false;
  const { supported, unsupported } = scriptLetterCounts(text);
  return supported > 0 && unsupported <= supported;
}

/**
 * Language lock (Dec 16, EN<->TE call): a Gujarati sentence
 * hallucinated on silence reached the transcript of a call whose
 * selected pair was English/Telugu. STT text whose letters are
 * dominantly in a script OUTSIDE the selected pair (Latin
 * code-mix always allowed) is a mis-transcription, not speech:
 * reject it as a failed leg / no-speech turn. Code-mix evidence
 * stands: a foreign-script minority inside pair-script speech
 * (a quoted word/name) is kept; only pure/dominant foreign
 * script is rejected.
 */
export function languageLockViolation(
  text: string,
  pair: readonly Lang[],
): string | null {
  const allowed = new Set<Lang>([...pair, "en"]);
  let allowedLetters = 0;
  let foreignLetters = 0;
  let foreignLang: Lang | "other" | null = null;
  const foreignCounts = new Map<string, number>();
  for (const ch of text.match(/\p{L}/gu) ?? []) {
    const cp = ch.codePointAt(0) ?? 0;
    let lang: Lang | null = null;
    for (const l of Object.keys(SCRIPT_RANGES) as Lang[]) {
      if (SCRIPT_RANGES[l].some(([lo, hi]) => cp >= lo && cp <= hi)) { lang = l; break; }
    }
    if (lang !== null && allowed.has(lang)) allowedLetters++;
    else {
      foreignLetters++;
      const key = lang ?? "other";
      foreignCounts.set(key, (foreignCounts.get(key) ?? 0) + 1);
    }
  }
  if (foreignLetters === 0) return null;
  for (const [k, n] of foreignCounts) {
    if (foreignLang === null || n > (foreignCounts.get(foreignLang) ?? 0)) {
      foreignLang = k as Lang | "other";
    }
  }
  if (allowedLetters === 0 || foreignLetters >= allowedLetters) {
    return `language-lock: ${foreignLang} script outside selected pair ${pair.join("/")}`;
  }
  return null;
}

export function sttResultUsableForPair(
  text: string,
  sourceLang: Lang,
  targetLang: Lang,
): boolean {
  return sttResultUsable(text) &&
    languageLockViolation(text, [sourceLang, targetLang]) === null;
}

/**
 * May the page/engine script guard DROP this heard text before
 * it reaches the transcript store + turn-sync? (Dec 13 QA D3.)
 *
 * Gemini 4 Live Translate: NEVER. It is a streaming
 * speech-to-speech session covering 73 languages — the engine
 * already accepts its heard text in any script, and there is
 * no fallthrough leg inside the turn to rescue a dropped
 * heard side: the page re-imposing the core-four guard made a
 * wrong-script heard final vanish, leaving a translation-only
 * row that final-sync enrichment could not repair (the heard
 * side was never in the store to enrich from). The original
 * must show and sync exactly as heard; the translation is
 * audio-derived either way. A non-core peer is the same case.
 *
 * Legacy Live / speculative legs keep the guard: their world
 * is the core four, and a chunk in no supported script is a
 * mis-transcription (their STT legs additionally fall through
 * via sttResultUsable before text ever reaches the page).
 */
export function heardTextDroppedByScriptGuard(
  text: string,
  opts: { engine: "gemini4" | "live" | "groq" | "v4"; peerNonCore?: boolean },
): boolean {
  if (!text.trim()) return false;
  if (opts.engine === "gemini4" || opts.peerNonCore) return false;
  return !textMatchesSupportedScripts(text);
}

/**
 * Is this transcription ONLY filler sounds — a thinking noise
 * repeated ("हम्म हम्म हम्म", "um um", "hmm hmm")? Dec 10
 * (guest-stall fix): the V4 translate route's prompt tells the
 * model to output empty for fillers, and the chain then treats
 * empty as starvation failure — so every filler cost a FULL
 * failure (weight 1) toward the 3-failure session budget, and
 * the live probe proved "हम्म हम्म हम्म" DETERMINISTICALLY 502s.
 * A filler is not speech to translate: it terminates as
 * `dropped-no-speech-detected` (1/3 weight) before translate,
 * never reaching any leg.
 *
 * Deliberately narrow: EVERY token must be a filler token. A
 * repeated meaningful word ("no no no", "हाँ हाँ") is real
 * speech and passes — only the small filler lexicon below
 * (Latin hmm/um/uh/ah/oh/mmm + Devanagari हम्म/अं/अम्म/उं/उम्म)
 * counts. A single filler token ("hmm") also counts — a whole
 * turn of one thinking noise is still not a sentence.
 */
const FILLER_TOKEN_LATIN = /^(h+m+|u+m+|uh+|ah+|oh+|eh+|m+m+|hm+)$/i;
// Devanagari: "हम्म" is ह + म + ् + म, "हम्म्म" adds another
// ् + म — so the pattern is ह + म + one-or-more (् + म) +
// optional trailing virama: covers हम्म, हम्म्म, हम्म्.
// अं/अम्म/उं/उम्म/म्म are the other thinking noises.
const FILLER_TOKEN_DEVANAGARI = /^(हम(्म)+्?|अं|अम्म|उं|उम्म|म्म+)$/;
export function isFillerOnly(text: string): boolean {
  const tokens = text
    .split(/[\s,.;:!?…—–\-–—'"()\[\]{}]+/u)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return false;
  return tokens.every((t) => FILLER_TOKEN_LATIN.test(t) || FILLER_TOKEN_DEVANAGARI.test(t));
}

const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o/1/l
const RAND_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function makeRoomCode(): string {
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return code;
}

export function makeJoinerId(): string {
  let rand = "";
  for (let i = 0; i < 8; i++) {
    rand += RAND_ALPHABET[Math.floor(Math.random() * RAND_ALPHABET.length)];
  }
  return `bc-j-${rand}`;
}

/**
 * Stable identity for THIS browser profile (Dec 5, 2026 — the
 * phantom-third-person fix). A peer id is random per page load,
 * and sessionStorage (the restore path) is per-tab, so the same
 * person opening the room link in a second tab joined as a
 * brand-new person and the roster showed 3 people in a 2-person
 * call. localStorage IS shared across tabs of one browser
 * profile, so a device id stored there is the same for every
 * tab the person opens — the host recognises a rejoin by it and
 * replaces the stale roster entry instead of adding a second
 * one. It is a random opaque id, not a fingerprint: no account,
 * no personal data, and two different people on two devices
 * never collide. Two people sharing one browser profile would
 * share the id — acceptable: they are the same seat at the
 * same screen.
 */
const DEVICE_ID_KEY = "bhashacall-device-id";

export function getOrCreateDeviceId(): string {
  if (typeof window === "undefined" || !window.localStorage) return "";
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_KEY);
    if (existing && /^[a-z0-9]{12}$/.test(existing)) return existing;
    let id = "";
    for (let i = 0; i < 12; i++) {
      id += RAND_ALPHABET[Math.floor(Math.random() * RAND_ALPHABET.length)];
    }
    window.localStorage.setItem(DEVICE_ID_KEY, id);
    return id;
  } catch {
    return "";
  }
}

/** The host's peer id for a room code. */
export function hostPeerId(code: string): string {
  return `bc-${code.toLowerCase().trim()}`;
}

export function isValidRoomCode(code: string): boolean {
  return /^[a-z0-9]{6}$/i.test(code.trim());
}

/**
 * ICE servers for the media connection. STUN alone cannot build a
 * media path on mobile data / carrier-grade NAT / symmetric NAT — the
 * call joins (signaling works) but no voice ever flows. So the media
 * path needs a TURN relay. What actually relays, as of round 7
 * (Nov 30, 2026) — verified by public evidence, NOT by allocation
 * from the build VM (its egress fabric intercepts all TURN traffic,
 * so no server could be proven alive or dead from here):
 *
 * - PeerJS's own TURN (eu-0 / us-0.turn.peerjs.com:3478,
 *   peerjs/peerjsp) is DEAD: PeerJS decommissioned its free relay
 *   and the whole turn.peerjs.com subdomain is NXDOMAIN (confirmed
 *   independently Jul + Sep 2026; signaling on 0.peerjs.com still
 *   works, which is why rooms are found but relaying fails). The
 *   entries are REMOVED — dead TURN entries only slow ICE
 *   gathering. PeerJS 1.5.5 still ships them as its defaults.
 * - The OpenRelay static pair (openrelayproject /
 *   openrelayproject on openrelay.metered.ca) is STALE: Metered's
 *   own page no longer documents it and requires signup + an API
 *   key for that host. The no-signup mechanism Metered DOES still
 *   document is STATIC AUTH on staticauth.openrelay.metered.ca
 *   (the coturn TURN-REST / use-auth-secret scheme Nextcloud Talk
 *   and Jitsi use): the client computes a TIME-LIMITED credential
 *   — username "<expiry>:<label>", credential =
 *   base64(HMAC-SHA1(secret, username)) — with the published
 *   shared secret. The secret is public by design (in Metered's
 *   docs); the credential expires, so a stale credential can never
 *   linger. Whether the endpoint actually allocates on a real
 *   network is UNVERIFIED from here — it is best-effort, and the
 *   call falls back gracefully (STUN-only) if it does not.
 * - bistri (homeo/homeo) and AnyFirewall (webrtc/webrtc) are
 *   2013-era demo credentials, long dead — REMOVED.
 * - Cloudflare Realtime TURN (1,000 GB/mo free egress, then
 *   $0.05/GB) is the verified free tier with real headroom, but it
 *   needs the user's own TURN key: the server mints short-lived
 *   credentials via /api/turn (CF_TURN_KEY_ID +
 *   CF_TURN_KEY_API_TOKEN in Vercel env). Unconfigured, the route
 *   answers {configured:false} and the client just uses the
 *   no-signup relay above.
 *
 * Order: STUN first, then the no-signup relay (UDP, TCP, TLS on
 * 443), then the minted Cloudflare relay when configured.
 */
export const STUN_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

/**
 * Back-compat name for the static baseline (STUN only). The list a
 * peer is ACTUALLY built with — baseline + live TURN entries — is
 * getIceServers() / getResolvedIceServers().
 */
export const ICE_SERVERS: RTCIceServer[] = STUN_SERVERS;

/** No-signup relay (round 7): Metered's static-auth endpoint. */
const STATIC_AUTH_HOST = "staticauth.openrelay.metered.ca";
/** Published shared secret from Metered's own Open Relay docs —
 * public by design (the same value Nextcloud Talk ships), not a
 * private credential. The derived credential is time-limited. */
const STATIC_AUTH_SECRET = "openrelayprojectsecret";
const STATIC_AUTH_LABEL = "bhashacall";
const STATIC_AUTH_TTL_S = 24 * 3600;

type StaticAuthCred = { username: string; credential: string; expiresAtMs: number };
let cachedStaticAuth: StaticAuthCred | null = null;

/**
 * Compute a time-limited TURN credential for the static-auth relay
 * (TURN REST API scheme: username "<expiry>:<label>", credential
 * base64(HMAC-SHA1(secret, username))). Cached until near expiry.
 * Returns null when WebCrypto is unavailable or the computation
 * fails — the caller then just omits the relay.
 */
async function computeStaticAuth(): Promise<StaticAuthCred | null> {
  if (typeof window === "undefined" || !window.crypto?.subtle) return null;
  if (cachedStaticAuth && Date.now() < cachedStaticAuth.expiresAtMs - 60_000) {
    return cachedStaticAuth;
  }
  try {
    const expiry = Math.floor(Date.now() / 1000) + STATIC_AUTH_TTL_S;
    const username = `${expiry}:${STATIC_AUTH_LABEL}`;
    const enc = new TextEncoder();
    const key = await window.crypto.subtle.importKey(
      "raw",
      enc.encode(STATIC_AUTH_SECRET),
      { name: "HMAC", hash: "SHA-1" },
      false,
      ["sign"],
    );
    const sig = await window.crypto.subtle.sign("HMAC", key, enc.encode(username));
    let bin = "";
    for (const b of new Uint8Array(sig)) bin += String.fromCharCode(b);
    const credential = btoa(bin);
    cachedStaticAuth = { username, credential, expiresAtMs: expiry * 1000 };
    return cachedStaticAuth;
  } catch {
    return null;
  }
}

type MintedTurnCache = { iceServers: RTCIceServer[]; expiresAtMs: number };
let cachedMintedTurn: MintedTurnCache | null = null;

/**
 * Short-lived Cloudflare TURN credentials minted server-side by
 * /api/turn (only when CF_TURN_KEY_ID + CF_TURN_KEY_API_TOKEN are
 * set in Vercel env). Any failure — unconfigured route, network,
 * timeout — returns [] so call setup falls back to the no-signup
 * relay instead of hanging. Cached 1 h (the minted credentials
 * themselves live 1 h, Dec 3 — was 24 h).
 */
async function fetchMintedTurn(): Promise<RTCIceServer[]> {
  if (typeof window === "undefined") return [];
  if (cachedMintedTurn && Date.now() < cachedMintedTurn.expiresAtMs) {
    return cachedMintedTurn.iceServers;
  }
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 4000);
    let res: Response;
    try {
      res = await fetch("/api/turn", { signal: ctrl.signal });
    } finally {
      clearTimeout(to);
    }
    if (!res.ok) return [];
    const data: unknown = await res.json();
    const servers = (data as { iceServers?: unknown })?.iceServers;
    if (!Array.isArray(servers)) return [];
    const valid = servers.filter(
      (s): s is RTCIceServer =>
        !!s && typeof s === "object" && "urls" in (s as Record<string, unknown>),
    );
    if (valid.length > 0) {
      cachedMintedTurn = { iceServers: valid, expiresAtMs: Date.now() + 3600_000 };
    }
    return valid;
  } catch {
    return [];
  }
}

let resolvedIceServers: RTCIceServer[] | null = null;

/**
 * The full ICE list a peer is built with: STUN baseline + the
 * no-signup static-auth relay (computed time-limited credentials)
 * + server-minted Cloudflare TURN when /api/turn is configured.
 * Safe to call repeatedly (both dynamic parts are cached).
 */
export interface IceOptions {
  /** Simple page (r4): prefer server-minted Cloudflare TURN +
   *  STUN, dropping the unverified static-auth variants when a
   *  minted relay exists (see selectIceServers). Main app keeps
   *  the full list (default false). */
  preferMintedTurn?: boolean;
}

export async function getIceServers(opts: IceOptions = {}): Promise<RTCIceServer[]> {
  // Minted first when preferred: if a verified relay exists we
  // never even compute the static-auth credential.
  const minted = opts.preferMintedTurn ? await fetchMintedTurn() : null;
  const [staticAuth, mintedAll] = minted && minted.length > 0
    ? [null, minted] as const
    : await Promise.all([computeStaticAuth(), minted ? Promise.resolve(minted) : fetchMintedTurn()]);
  const staticServers: RTCIceServer[] = staticAuth
    ? (() => {
        const cred = { username: staticAuth.username, credential: staticAuth.credential };
        return [
          { urls: `turn:${STATIC_AUTH_HOST}:80`, ...cred },
          { urls: `turn:${STATIC_AUTH_HOST}:443`, ...cred },
          { urls: `turn:${STATIC_AUTH_HOST}:80?transport=tcp`, ...cred },
          { urls: `turn:${STATIC_AUTH_HOST}:443?transport=tcp`, ...cred },
          { urls: `turns:${STATIC_AUTH_HOST}:443?transport=tcp`, ...cred },
        ];
      })()
    : [];
  const servers = selectIceServers(
    STUN_SERVERS, staticServers, mintedAll, !!opts.preferMintedTurn);
  resolvedIceServers = servers;
  return servers;
}

/**
 * The list the last created peer was actually built with (null
 * before any peer exists). The page hook exposes this so the suite
 * can assert the live TURN config without reading bundle text.
 */
export function getResolvedIceServers(): RTCIceServer[] | null {
  return resolvedIceServers;
}

/**
 * How the media is actually flowing, read from the live
 * RTCPeerConnection stats — so the call screen can say in plain
 * words whether the audio is direct, via the internet (STUN), or via
 * a relay (TURN), and whether a relay was even reachable.
 */
export interface IcePairInfo {
  /** "direct" (host-host) | "srflx" (STUN) | "relay" (TURN) | null (no pair selected yet) */
  kind: "direct" | "srflx" | "relay" | null;
  protocol: string | null;
  /** True when a relay (TURN) candidate was gathered at all — i.e.
   * a TURN allocation succeeded and a relay path exists. */
  relayAvailable: boolean;
  /** Which candidate types ICE actually gathered (either side).
   * Distinguishes "gathered host/srflx but no relay" from "gathered
   * nothing at all" — the two failure modes look identical in the
   * pair state but have different causes. */
  hasHost: boolean;
  hasSrflx: boolean;
  hasRelay: boolean;
  /** Inbound RTP bytes received on the media pc (sum over
   * inbound-rtp audio stats). 0 while ICE is connected but no
   * media has ever flowed — the 4:37 p.m. Nov 30 test showed a
   * "connected direct" pair carrying zero audio, so the call
   * screen must not claim "Call connected" on ICE state alone. */
  remoteBytesReceived: number;
  /** Number of TURN server entries the live pc was built with
   * (from pc.getConfiguration()). 0 means no relay was ever
   * offered — e.g. the static-auth credential could not be
   * computed — which is a different failure from "offered but no
   * allocation". Round 8: the Nov 30 8:04 p.m. failure (both
   * phones on mobile data, no relay found) could not tell these
   * apart from the phone alone. */
  turnOffered: number;
}

/** One ICE candidate error (RTCIceCandidateErrorEvent): the
 * browser's per-server failure report — the only signal that
 * distinguishes "TURN server unreachable" from "credential
 * rejected" from "carrier blocks TURN". errorCode 701 = STUN/TURN
 * host lookup failed; other codes are server/network-specific.
 * Round 8: without this, every relay failure looked identical
 * ("no relay found"). */
export interface IceCandidateErrorInfo {
  url: string;
  errorCode: number | null;
  errorText: string;
}

type PairStat = {
  state?: string;
  nominated?: boolean;
  localCandidateId?: string;
  remoteCandidateId?: string;
  protocol?: string;
};

export async function getIcePairInfo(
  pc: RTCPeerConnection | null | undefined,
): Promise<IcePairInfo> {
  const none: IcePairInfo = {
    kind: null,
    protocol: null,
    relayAvailable: false,
    hasHost: false,
    hasSrflx: false,
    hasRelay: false,
    remoteBytesReceived: 0,
    turnOffered: 0,
  };
  if (!pc) return none;
  let report: RTCStatsReport;
  try {
    report = await pc.getStats();
  } catch {
    return none;
  }
  // How many TURN entries the pc was actually built with — read
  // live from its configuration, not from what getIceServers()
  // returned (a config PeerJS dropped would show up here).
  let turnOffered = 0;
  try {
    const servers = pc.getConfiguration().iceServers ?? [];
    for (const s of servers) {
      const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
      if (urls.some((u) => typeof u === "string" && u.startsWith("turn"))) turnOffered++;
    }
  } catch {
    /* getConfiguration never throws in practice; unknown on failure */
  }
  let relayAvailable = false;
  let hasHost = false;
  let hasSrflx = false;
  let hasRelay = false;
  let remoteBytesReceived = 0;
  const candTypes = new Map<string, string>();
  report.forEach((stat) => {
    const s = stat as unknown as { type?: string; id?: string; candidateType?: string };
    if ((s.type === "local-candidate" || s.type === "remote-candidate") && s.id && s.candidateType) {
      candTypes.set(s.id, s.candidateType);
      // Either side having a relay allocation means a relay path
      // exists — the peer's allocation can carry the media even when
      // this side's own allocation failed.
      if (s.candidateType === "relay") {
        relayAvailable = true;
        hasRelay = true;
      } else if (s.candidateType === "srflx") {
        hasSrflx = true;
      } else if (s.candidateType === "host") {
        hasHost = true;
      }
    }
    // Inbound RTP bytes: the only proof media is actually flowing.
    // ICE "connected" with 0 bytes is a silent pair, not a call.
    if (s.type === "inbound-rtp") {
      const bytes = (stat as unknown as { bytesReceived?: unknown }).bytesReceived;
      if (typeof bytes === "number") remoteBytesReceived += bytes;
    }
  });
  // Holder object (not a plain variable): TS does not track
  // assignments to an outer variable made inside a forEach callback,
  // so the selected pair is kept on an object property instead.
  const pairHolder: { current: PairStat | null } = { current: null };
  report.forEach((stat) => {
    const s = stat as unknown as PairStat & { type?: string };
    if (s.type !== "candidate-pair") return;
    if (s.state === "succeeded") pairHolder.current = s;
    else if (!pairHolder.current && s.nominated) pairHolder.current = s;
  });
  const pair = pairHolder.current;
  if (!pair)
    return { kind: null, protocol: null, relayAvailable, hasHost, hasSrflx, hasRelay, remoteBytesReceived, turnOffered };
  const localType = pair.localCandidateId ? candTypes.get(pair.localCandidateId) : undefined;
  const remoteType = pair.remoteCandidateId ? candTypes.get(pair.remoteCandidateId) : undefined;
  const kind =
    localType === "relay" || remoteType === "relay"
      ? "relay"
      : localType === "srflx" || remoteType === "srflx"
        ? "srflx"
        : "direct";
  return { kind, protocol: pair.protocol ?? null, relayAvailable, hasHost, hasSrflx, hasRelay, remoteBytesReceived, turnOffered };
}

/**
 * Create a PeerJS peer with the resolved ICE list (STUN + live TURN
 * entries). Async because the static-auth credential is computed
 * with WebCrypto and the minted Cloudflare credentials are fetched
 * from /api/turn — both cached, so the common path is fast. Callers
 * are all async (createCall / joinCall).
 */
export async function createPeer(
  id: string,
  config: PeerConfig = DEFAULT_PEER_CONFIG,
  iceOpts: IceOptions = {},
): Promise<Peer> {
  const iceServers = await getIceServers(iceOpts);
  return new Peer(id, {
    host: config.host,
    port: config.port,
    path: config.path,
    secure: config.secure,
    config: {
      iceServers,
    },
  });
}

/**
 * Signaling server config. Defaults to the free PeerJS public cloud.
 * Overridable at RUNTIME (server env, read per request by
 * /api/peer-config — not NEXT_PUBLIC_*, which would be baked in at
 * build time): PEER_HOST / PEER_PORT / PEER_PATH / PEER_SECURE.
 * Point it at a self-hosted PeerServer (`npx peer --port 9000`) to
 * run signaling yourself.
 */
export interface PeerConfig {
  host: string;
  port: number;
  path: string;
  secure: boolean;
}

export const DEFAULT_PEER_CONFIG: PeerConfig = {
  host: "0.peerjs.com",
  port: 443,
  path: "/",
  secure: true,
};

let cachedConfig: PeerConfig | null = null;

/** Fetch the runtime signaling config (cached after the first call). */
export async function getPeerConfig(): Promise<PeerConfig> {
  if (cachedConfig) return cachedConfig;
  try {
    const res = await fetch("/api/peer-config");
    const data: unknown = await res.json();
    if (data && typeof data === "object") {
      const d = data as Partial<PeerConfig>;
      cachedConfig = {
        host: typeof d.host === "string" && d.host ? d.host : DEFAULT_PEER_CONFIG.host,
        port: typeof d.port === "number" && d.port > 0 ? d.port : DEFAULT_PEER_CONFIG.port,
        path: typeof d.path === "string" && d.path ? d.path : DEFAULT_PEER_CONFIG.path,
        secure: typeof d.secure === "boolean" ? d.secure : DEFAULT_PEER_CONFIG.secure,
      };
      return cachedConfig;
    }
  } catch {
    /* fall through to default */
  }
  cachedConfig = DEFAULT_PEER_CONFIG;
  return cachedConfig;
}

export type HelloMessage = {
  type: "hello";
  lang: Lang;
  /** Dec 12 hero: full Gemini Live Translate catalogue code
   * (lib/justtalk-languages.ts) when the sender picked a
   * non-core language; `lang` stays the core fallback every
   * existing path routes on. Absent from old clients and for
   * core picks that need no override. */
  langCode?: string;
  /** Conference identity (Dec 11): chosen display name + mute
   * state, so every phone renders the same avatar/name/chip.
   * Absent from old clients — they render as Host / Guest N. */
  name?: string;
  muted?: boolean;
  /** Stable per-browser-profile id (Dec 5): the host recognises
   * a rejoin from the same device and replaces the stale roster
   * entry instead of counting a second person. Absent from old
   * clients — dedupe then falls back to the recallFrom path. */
  deviceId?: string;
  /** JTCE round 2: capabilities ("speaker1" = speaker-owned
   *  capture) + room generation. Absent = legacy peer. */
  jtceCaps?: string[];
  /** Option A SRC-f: cap announcement stamp — sender epoch
   *  (per call-session incarnation) + monotonic seq bumped on
   *  every cap-state change, so a delayed hello/roster can
   *  never rewind caps. Absent from old clients. */
  jtceCapsSeq?: number;
  jtceCapsEpoch?: string;
  jtceGeneration?: string;
};
export type ByeMessage = { type: "bye"; endForAll?: boolean };
/** Fast close (Dec 5 follow-up #3): a tab going away for real
 * (pagehide while visible — a close, a navigation, or a reload)
 * tells its peers it is leaving, so the survivor ends the call
 * after a short return-grace instead of waiting out the 3-minute
 * backgrounded grace (the Dec 5 UAT: 121–151 s). NOT a bye: a
 * reload fires pagehide too, and the reloaded tab rejoins within
 * seconds — its hello (or media, or "returned") cancels the
 * grace. A minimise/background sends "backgrounded", never this,
 * and keeps the 3-minute grace. `at` is the sender's wall-clock
 * ms, for diagnostics only. */
export type LeavingMessage = { type: "leaving"; at: number };
// Moderated mode: the floor. "mine" = the sender holds the floor,
// "yours" = the floor is handed to the receiver, "open" = nobody
// holds it, "take" = the sender is TAKING the floor because the
// previous turn completed on their side (its translation text is
// final and its voice-over has drained) or because the holder
// talked past the max-turn safeguard — a take always wins over a
// held floor, unlike a speculative "mine" claim, which the host
// keeps on a genuine simultaneous take. Sent over the data
// channel; both sides converge on the same floor state.
export type FloorMessage = { type: "floor"; state: "mine" | "yours" | "open" | "take" };
// Four call modes, shared across the call (user, Nov 30 — a switch
// on either phone applies on both). The mode rides the data channel
// like the floor; `at` is the sender's wall-clock ms of the tap,
// so a late or stale message can never rewind a newer switch, and
// a near-simultaneous switch is settled by the host-wins tie-break
// on receipt (see applyModeMessage in app/page.tsx).
export type VoiceMode = "call" | "text" | "translated" | "moderated";
export type ModeMessage = { type: "mode"; mode: VoiceMode; at: number };

/** Max people in one call (host + joiners). Mesh: every client
 * opens a media + data connection to every other participant.
 * Fully free — the only cap is 4 people per call. */
export const MAX_PARTICIPANTS = 4;

/** Group calls — the roster. The HOST is the source of truth: it
 * broadcasts the full participant list (itself + every joiner)
 * whenever someone joins or leaves. `v` is a monotonically
 * increasing version so a late duplicate delivery can never rewind
 * a newer roster. The roster rides the data channel when it is
 * open AND the media path (return-call / roster-push metadata)
 * when it is not — the data channel is the flakiest part of
 * WebRTC, and a joiner that never learns the roster can never
 * mesh. */
export type RosterPeer = {
  id: string;
  lang: Lang | null;
  /** Dec 12 hero fix: full catalogue code (e.g. "fr"/"es") when
   * the participant picked a non-core language; `lang` then holds
   * only the core fallback ("en") and must never be shown as
   * their language. Rides the host roster so every phone labels
   * the peer correctly even when the data channel (hello) never
   * opens. Absent from old clients = core pick, `lang` is truth. */
  langCode?: string | null;
  /** Conference identity (Dec 11): display name + mute state ride
   * the host roster so join/leave/rejoin and mid-call changes
   * converge on every phone from one source of truth. */
  name?: string | null;
  muted?: boolean;
  /** Stable avatar colour slot assigned by the host at join
   * (Dec 11 conference fix D9) — a departure never recolours
   * the survivors. Absent from old clients (roster index). */
  colorIndex?: number | null;
  /** JTCE round 2 capability list, host-relayed. Absent/null
   *  = host does not know (legacy host) — never a clear. */
  jtceCaps?: string[] | null;
  jtceCapsSeq?: number | null;
  jtceCapsEpoch?: string | null;
};
// The host's current voice mode rides along (modeAt is its
// switch timestamp) so a late joiner — or a peer whose data
// channel was down during a switch — converges on the room's
// mode without a separate message.
export type RosterMessage = {
  type: "roster";
  v: number;
  peers: RosterPeer[];
  mode?: VoiceMode;
  modeAt?: number;
  /** The room's current host (Dec 3 host-drop resilience): the
   * original host id, or a promoted survivor's id after a
   * handover. A joiner applies it as the host to dial/floor-take
   * to; a promoted survivor steps down if a roster names a
   * higher-authority host (the original host, or a lower id). */
  host?: string;
  /** R15: host room generation rides the roster (which already
   * travels data + media-metadata), so generation convergence
   * is NOT data-channel-only (TESTER-R14 HIGH: hello-only
   * announce never landed in the VM, generations diverged,
   * every foreign-generation envelope was dropped). Absent
   * from legacy/plain hosts. */
  jtceGeneration?: string;
};
/** The room is full (max 4). Sent by the host to a 5th joiner —
 * on the data channel AND as metadata on a short return call, so
 * it arrives even when the data channel never opens. */
export type FullMessage = { type: "full" };
/** Speaking indicator (Dec 1): one side tells the other it is
 * speaking right now, so the peer's tile can show the indicator
 * even when the local RMS meter cannot measure the remote stream
 * (analyser unavailable). Sent on change (debounced) with a
 * heartbeat while speaking; `at` is the sender's wall-clock ms.
 * Best-effort — the local RMS meter is the primary signal and the
 * peer signal only ORs in, expiring a few seconds after the last
 * refresh so a stale "true" can never stick the badge on. */
export type SpeakingMessage = { type: "speaking"; speaking: boolean; at: number };
/** Minimize / background (Dec 3): a side tells its peers it is
 * leaving the foreground — its socket may die within seconds
 * (iOS suspends the WKWebView), so the receiver extends the ICE
 * recovery grace for that peer to 3 minutes instead of ending
 * the call at 30 s, and shows a "stepped away" note. Best-effort
 * — sent on hide/pagehide; if it never arrives, the normal 30 s
 * grace still applies. `at` is the sender's wall-clock ms. */
export type BackgroundedMessage = { type: "backgrounded"; at: number };
/** Return from background (Dec 5 follow-up): a side tells its
 * peers it is back in the foreground, so a "stepped away" note
 * left by its earlier hide clears at once. The old code had no
 * such signal — the only clears were a speaking signal and (in
 * a comment only) media/hello, none of which arrive while audio
 * is blocked, so a transient hide left a permanent note. `at`
 * is the sender's wall-clock ms. */
export type ReturnedMessage = { type: "returned"; at: number };
/** Same-device replacement (Dec 5 round 3): the host tells a peer
 * its roster slot was taken by a rejoin from the same browser
 * profile (another tab) — the peer must end QUIETLY (no bye:
 * a bye would end the host's 1:1 call) and must not recover or
 * re-dial, or the two tabs swap the slot back and forth
 * forever. Sent on the old peer's data connection just before
 * the host closes it; best-effort — if the channel is down the
 * peer's recovery re-dial is still deduped by the host, and the
 * recall/redial budgets bound the fight. `at` is the sender's
 * wall-clock ms. */
export type ReplacedMessage = { type: "replaced"; at: number };
/** Group Moderated mode — a waiting participant asks the HOST for
 * the floor (its translation of the holder's turn completed). The
 * host arbitrates and broadcasts the result. */
export type FloorTakeMessage = { type: "floor-take"; from: string };
/** Group Moderated mode — the host's broadcast of who holds the
 * floor (a peer id, or null = open). Every participant applies
 * it: holder === me → "mine", null → "open", anyone else →
 * "theirs". */
export type FloorStateMessage = { type: "floor-state"; holder: string | null };

/** Conversation repair (Dec 2): "ask the speaker to clarify" —
 * a gentle nudge to ONE peer (sent on that peer's data conn
 * only, never broadcast). The receiver shows a small notice;
 * nothing is interrupted, muted, or auto-replayed. `turnId`
 * names the turn that was unclear, for the diagnostics. */
export type ClarifyMessage = { type: "clarify"; from: string; turnId?: string };
/** Web Speech fallback (Dec 3): MY speech, transcribed on my
 * phone and translated (or the original, translated=false when
 * the keyless MT failed), sent to ONE peer. The receiver shows
 * it as that peer's turn (translated, or the heard line when
 * untranslated) and voices it in Translated only. Sent on the
 * peer's data channel when it is open, and on the media path
 * (a return call carrying it in metadata) when it is not — the
 * same dual transport as the roster push. */
export type WsTextMessage = {
  type: "ws-text";
  from: string;
  text: string;
  translated: boolean;
  at: number;
};

/** Dec 9 (phone-test #2, P2 — side-by-side): one side's turns,
 * synced to the other phone over the data channel, so BOTH
 * phones render BOTH sides. Each phone transcribes only the
 * REMOTE peer's audio (its Live session runs on the incoming
 * stream; the local mic is never transcribed) — so without a
 * sync the host's own turns never enter the host's transcript
 * (the Dec 9 screenshot: every visible turn is Guest 1). The
 * transcriber syncs its turns to the speaker's phone, which
 * renders them as its own side (`speaker === myPeerId` → the
 * local participant). Finals sync unthrottled; interim heard /
 * translated sync throttled (~500 ms per turn id) so the
 * receiver's interim row rolls too. Synced turns are never
 * diag-counted on the receiver (the transcriber counted them)
 * and never re-synced. 1:1 calls only — in a group call every
 * phone transcribes every remote peer, so a sync would double
 * every turn (see sendTurnSync). The engine turn id rides
 * along, so the receiver patches by id, never FIFO. */
export type TurnSyncMessage = {
  type: "turn-sync";
  /** The sender (the transcriber). */
  from: string;
  /** The peer whose speech this turn is (the remote peer from
   * the sender's side; the receiver maps it to its local
   * participant when it is itself). */
  speaker: string;
  /** The engine's turn id (v4-N / groq-N). */
  turnId: string;
  heard?: string;
  heardFinal?: boolean;
  translated?: string;
  translatedFinal?: boolean;
  detectedLang?: Lang | null;
  turnRms?: number;
  sameLanguage?: boolean;
  /** Dec 10 (guest-stall fix): the translate leg failed for this
   * turn — the receiver marks its copy failed (terminal) instead
   * of showing "Translating…" forever. Only ever sent for a turn
   * the receiver already has (the heard sync came first); a
   * failed patch for an unknown turn id is dropped. */
  failed?: boolean;
  /** Dec 11 fix round (D3): the turn's final was dropped by a
   * guard (filler/dedup/bleed/quiet) after its interim row had
   * already synced — the receiver removes its copy of the row
   * instead of leaving a stale LIVE row open forever. */
  remove?: boolean;
  /** Dec 11 hold round: force-remove (no-speech/bleed only).
   * Fix round 2: also the terminal guard-drop removal
   * (duplicate/quiet) — the receiver tombstones the id. */
  removeForce?: boolean;
  /** Dec 11 hold fix round 2 (D6): patch freshness sequence, so
   * the speaker's copy applies the same stale-interim guard. */
  patchSeq?: number;
  /** Dec 11 hold fix round 2 (D5/D8): terminal guard drop mark. */
  guardDropped?: boolean;
  /** Fix round 2 (QA NO-SHIP D5): abandon the shown interim
   * translation (stream reset, all legs rejected) — receiver
   * clears its copy; the heard row stands for rescue. */
  clearTranslated?: boolean;
  /** Astra Dec 20: Delayed job state sync (visible retrying,
   * never indefinite Translating…). */
  delayed?: boolean;
  /** Dec 11 conference fan-out: this turn was translated ONCE by
   * the designated listener for `targetLang` and broadcast to the
   * room. Receivers whose language is targetLang render + voice
   * it; same-language-as-speaker receivers render the heard line
   * only and hear the original (no TTS); other targets ignore the
   * translated half (their own designated listener serves them). */
  fanout?: boolean;
  targetLang?: Lang;
  sourceLang?: Lang | null;
  /** Dec 11 conference fix D3: this fan-out comes from a
   * same-target listener who self-designated after the
   * designated translator stayed silent past the takeover
   * timeout. Receivers accept it only while the designated
   * translator is still silent on their side (D4). */
  takeover?: boolean;
  /** JTCE vNext (Dec 30, ?jtce=vnext only): additive ledger
   * identity for this turn. Old clients ignore it; absence is
   * always tolerated (mixed-version rooms degrade to legacy). */
  jtce?: {
    generation?: string;
    ledgerId?: string;
    servedBy?: string;
  };
  at: number;
};

/** JTCE vNext playback-intent (Dec 30): a phone announces the
 * exact TTS text it is ABOUT to play, before first audio, so
 * every phone in the room pre-registers the echo fingerprint
 * (same-room speakerphone). Additive: old clients ignore the
 * unknown type; sent only in ?jtce=vnext mode. */
export type PlaybackIntentMessage = {
  type: "playback-intent";
  from: string;
  generation?: string;
  utteranceId: string;
  text: string;
  lang: Lang;
  startsAtMs: number;
  /** Round 2 receiver-relative timing (preferred source). */
  startsInMs?: number;
  estimatedDurationMs: number;
  at: number;
};

export function isPlaybackIntentMessage(m: unknown): m is PlaybackIntentMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as {
    type?: unknown; from?: unknown; generation?: unknown;
    utteranceId?: unknown; text?: unknown; lang?: unknown;
    startsAtMs?: unknown; estimatedDurationMs?: unknown; at?: unknown;
  };
  return (
    o.type === "playback-intent" &&
    typeof o.from === "string" &&
    (o.generation === undefined || typeof o.generation === "string") &&
    typeof o.utteranceId === "string" &&
    typeof o.text === "string" && o.text.length > 0 && o.text.length <= 2000 &&
    (o.lang === "hi" || o.lang === "te" || o.lang === "gu" || o.lang === "en") &&
    typeof o.startsAtMs === "number" &&
    typeof o.estimatedDurationMs === "number" &&
    typeof o.at === "number"
  );
}

/** JTCE vNext control (fix round 1): generation negotiation,
 *  anti-entropy sync request/response (legacy replay entries),
 *  and delivery receipts for the hearing matrix. Additive:
 *  old clients ignore the unknown type; sent only in
 *  ?jtce=vnext mode. Entries are size-capped on receipt. */
export type JtceControlMessage = {
  type: "jtce";
  kind: "generation" | "sync-request" | "sync" | "receipt" | "presence";
  from: string;
  generation?: string;
  /** sync-request: per-speaker seen seq sets (legacy compat). */
  seen?: Record<string, number[]>;
  /** sync-request: stable seen utterance keys (round 2). */
  seenKeys?: string[];
  offset?: number;
  hasMore?: boolean;
  presenceState?: "joined" | "away" | "left" | "ended";
  /** sync: replay entries (ledger ReplayEntry shapes). */
  entries?: unknown[];
  /** receipt: ledger utterance id rendered/voiced here. */
  utteranceId?: string;
  at: number;
};

export function isJtceControlMessage(m: unknown): m is JtceControlMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as Record<string, unknown>;
  return (
    o.type === "jtce" &&
    (o.kind === "generation" || o.kind === "sync-request" ||
      o.kind === "sync" || o.kind === "receipt" ||
      o.kind === "presence") &&
    typeof o.from === "string" &&
    (o.generation === undefined || typeof o.generation === "string") &&
    (o.entries === undefined || (Array.isArray(o.entries) && o.entries.length <= 200)) &&
    typeof o.at === "number"
  );
}


/** JTCE round 2 speaker-owned clause envelopes over the
 *  existing datachannel. Additive: old clients ignore the
 *  unknown type; mixed rooms degrade per-speaker. Envelope
 *  shape is validated by lib/jtce-vnext/speaker.ts
 *  validateSpeakerEnvelope (speaker-mismatch rejected). */
export type JtceEnvelopeMessage = {
  type: "jtce-envelope";
  from: string;
  envelope: unknown;
  at: number;
};

export function isJtceEnvelopeMessage(m: unknown): m is JtceEnvelopeMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as Record<string, unknown>;
  return (
    o.type === "jtce-envelope" &&
    typeof o.from === "string" &&
    !!o.envelope && typeof o.envelope === "object" &&
    JSON.stringify(o.envelope).length <= 16384 &&
    typeof o.at === "number"
  );
}

/** Conference profile update (Dec 11): name / language / mute
 * changed mid-call. Broadcast to every peer; the host folds it
 * into the roster so late joiners converge too. */
export type ProfileMessage = {
  type: "profile";
  from: string;
  lang: Lang;
  /** Full catalogue code, as HelloMessage.langCode (the hello
   * is the join carrier; profile keeps it current on changes). */
  langCode?: string;
  name?: string;
  muted?: boolean;
  at: number;
};

/** Minimal host controls (Dec 11): the host may ask one
 * participant to mute (their own app honours it — a page cannot
 * force another phone's mic) or end the call for everyone.
 * Receivers honour it only from the current host id. */
/** Presence heartbeat (Dec 11 conference fix D2): a guest tells
 * the host "I am still here" every few seconds, with its
 * profile, so the host can prune a departed guest even when
 * the bye/leaving signals never arrive (data channel down).
 * Sent on the data channel when open, and as media-call
 * metadata ({presence:true}) when it is not. */
export type PresenceMessage = {
  type: "presence";
  from: string;
  lang: Lang;
  /** Full catalogue code, as HelloMessage.langCode. */
  langCode?: string;
  name?: string;
  muted?: boolean;
  at: number;
};

export type HostControlMessage = {
  type: "host-control";
  action: "mute-request" | "end-for-all";
  from: string;
  target?: string;
  at: number;
};

export type PeerMessage =
  | HelloMessage
  | ByeMessage
  | FloorMessage
  | ModeMessage
  | SpeakingMessage
  | RosterMessage
  | FullMessage
  | FloorTakeMessage
  | FloorStateMessage
  | ClarifyMessage
  | BackgroundedMessage
  | ReturnedMessage
  | ReplacedMessage
  | LeavingMessage
  | WsTextMessage
  | TurnSyncMessage
  | PlaybackIntentMessage
  | JtceControlMessage
  | JtceEnvelopeMessage
  | ProfileMessage
  | PresenceMessage
  | HostControlMessage;

export function isFloorMessage(m: unknown): m is FloorMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; state?: unknown };
  return (
    o.type === "floor" &&
    (o.state === "mine" || o.state === "yours" || o.state === "open" || o.state === "take")
  );
}

export function isModeMessage(m: unknown): m is ModeMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; mode?: unknown; at?: unknown };
  return (
    o.type === "mode" &&
    (o.mode === "call" || o.mode === "text" || o.mode === "translated" || o.mode === "moderated") &&
    typeof o.at === "number"
  );
}

export function isHelloMessage(m: unknown): m is HelloMessage {
  return (
    !!m &&
    typeof m === "object" &&
    (m as { type?: unknown }).type === "hello" &&
    ["hi", "te", "gu", "en"].includes((m as { lang?: unknown }).lang as string) &&
    ((m as { deviceId?: unknown }).deviceId === undefined ||
      typeof (m as { deviceId?: unknown }).deviceId === "string") &&
    ((m as { name?: unknown }).name === undefined ||
      typeof (m as { name?: unknown }).name === "string") &&
    ((m as { muted?: unknown }).muted === undefined ||
      typeof (m as { muted?: unknown }).muted === "boolean") &&
    ((m as { jtceCaps?: unknown }).jtceCaps === undefined ||
      (Array.isArray((m as { jtceCaps?: unknown }).jtceCaps) &&
        ((m as { jtceCaps: unknown[] }).jtceCaps.length <= 8))) &&
    ((m as { jtceCapsSeq?: unknown }).jtceCapsSeq === undefined ||
      (typeof (m as { jtceCapsSeq?: unknown }).jtceCapsSeq === "number" &&
        Number.isFinite((m as { jtceCapsSeq: number }).jtceCapsSeq))) &&
    ((m as { jtceCapsEpoch?: unknown }).jtceCapsEpoch === undefined ||
      (typeof (m as { jtceCapsEpoch?: unknown }).jtceCapsEpoch === "string" &&
        ((m as { jtceCapsEpoch: string }).jtceCapsEpoch.length <= 64))) &&
    ((m as { langCode?: unknown }).langCode === undefined ||
      (typeof (m as { langCode?: unknown }).langCode === "string" &&
        ((m as { langCode: string }).langCode.length <= 12)))
  );
}

export function isByeMessage(m: unknown): m is ByeMessage {
  return !!m && typeof m === "object" && (m as { type?: unknown }).type === "bye";
}

export function isLeavingMessage(m: unknown): m is LeavingMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; at?: unknown };
  return o.type === "leaving" && typeof o.at === "number";
}

export function isRosterMessage(m: unknown): m is RosterMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; v?: unknown; peers?: unknown };
  return (
    o.type === "roster" &&
    typeof o.v === "number" &&
    ((o as { jtceGeneration?: unknown }).jtceGeneration === undefined ||
      (typeof (o as { jtceGeneration?: unknown }).jtceGeneration === "string" &&
        ((o as { jtceGeneration: string }).jtceGeneration.length <= 64))) &&
    Array.isArray(o.peers) &&
    o.peers.every(
      (p) =>
        !!p &&
        typeof p === "object" &&
        typeof (p as { id?: unknown }).id === "string" &&
        ((p as { lang?: unknown }).lang === null ||
          (p as { lang?: unknown }).lang === "hi" ||
          (p as { lang?: unknown }).lang === "te" ||
          (p as { lang?: unknown }).lang === "gu" ||
          (p as { lang?: unknown }).lang === "en") &&
        ((p as { name?: unknown }).name === undefined ||
          (p as { name?: unknown }).name === null ||
          typeof (p as { name?: unknown }).name === "string") &&
        ((p as { muted?: unknown }).muted === undefined ||
          typeof (p as { muted?: unknown }).muted === "boolean") &&
        ((p as { colorIndex?: unknown }).colorIndex === undefined ||
          (p as { colorIndex?: unknown }).colorIndex === null ||
          typeof (p as { colorIndex?: unknown }).colorIndex === "number") &&
        ((p as { langCode?: unknown }).langCode === undefined ||
          (p as { langCode?: unknown }).langCode === null ||
          (typeof (p as { langCode?: unknown }).langCode === "string" &&
            (p as { langCode: string }).langCode.length <= 12)),
    )
  );
}

export function isFullMessage(m: unknown): m is FullMessage {
  return !!m && typeof m === "object" && (m as { type?: unknown }).type === "full";
}

export function isSpeakingMessage(m: unknown): m is SpeakingMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; speaking?: unknown; at?: unknown };
  return o.type === "speaking" && typeof o.speaking === "boolean" && typeof o.at === "number";
}

export function isBackgroundedMessage(m: unknown): m is BackgroundedMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; at?: unknown };
  return o.type === "backgrounded" && typeof o.at === "number";
}

export function isReturnedMessage(m: unknown): m is ReturnedMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; at?: unknown };
  return o.type === "returned" && typeof o.at === "number";
}

export function isReplacedMessage(m: unknown): m is ReplacedMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; at?: unknown };
  return o.type === "replaced" && typeof o.at === "number";
}

export function isFloorTakeMessage(m: unknown): m is FloorTakeMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; from?: unknown };
  return o.type === "floor-take" && typeof o.from === "string";
}

export function isFloorStateMessage(m: unknown): m is FloorStateMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; holder?: unknown };
  return o.type === "floor-state" && (o.holder === null || typeof o.holder === "string");
}

export function isClarifyMessage(m: unknown): m is ClarifyMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; from?: unknown; turnId?: unknown };
  return (
    o.type === "clarify" &&
    typeof o.from === "string" &&
    (o.turnId === undefined || typeof o.turnId === "string")
  );
}

export function isWsTextMessage(m: unknown): m is WsTextMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; from?: unknown; text?: unknown; translated?: unknown; at?: unknown };
  return (
    o.type === "ws-text" &&
    typeof o.from === "string" &&
    typeof o.text === "string" &&
    typeof o.translated === "boolean" &&
    typeof o.at === "number"
  );
}

export function isTurnSyncMessage(m: unknown): m is TurnSyncMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as {
    type?: unknown;
    from?: unknown;
    speaker?: unknown;
    turnId?: unknown;
    heard?: unknown;
    heardFinal?: unknown;
    translated?: unknown;
    translatedFinal?: unknown;
    detectedLang?: unknown;
    turnRms?: unknown;
    sameLanguage?: unknown;
    failed?: unknown;
    remove?: unknown;
    removeForce?: unknown;
    patchSeq?: unknown;
    guardDropped?: unknown;
    fanout?: unknown;
    takeover?: unknown;
    targetLang?: unknown;
    sourceLang?: unknown;
    at?: unknown;
  };
  return (
    o.type === "turn-sync" &&
    typeof o.from === "string" &&
    typeof o.speaker === "string" &&
    typeof o.turnId === "string" &&
    (o.heard === undefined || typeof o.heard === "string") &&
    (o.heardFinal === undefined || typeof o.heardFinal === "boolean") &&
    (o.translated === undefined || typeof o.translated === "string") &&
    (o.translatedFinal === undefined || typeof o.translatedFinal === "boolean") &&
    (o.detectedLang === undefined ||
      o.detectedLang === null ||
      o.detectedLang === "hi" ||
      o.detectedLang === "te" ||
      o.detectedLang === "gu" ||
      o.detectedLang === "en") &&
    (o.turnRms === undefined || typeof o.turnRms === "number") &&
    (o.sameLanguage === undefined || typeof o.sameLanguage === "boolean") &&
    (o.failed === undefined || typeof o.failed === "boolean") &&
    (o.remove === undefined || typeof o.remove === "boolean") &&
    (o.removeForce === undefined || typeof o.removeForce === "boolean") &&
    (o.patchSeq === undefined || typeof o.patchSeq === "number") &&
    (o.guardDropped === undefined || typeof o.guardDropped === "boolean") &&
    (o.fanout === undefined || typeof o.fanout === "boolean") &&
    (o.takeover === undefined || typeof o.takeover === "boolean") &&
    (o.targetLang === undefined ||
      o.targetLang === "hi" || o.targetLang === "te" ||
      o.targetLang === "gu" || o.targetLang === "en") &&
    (o.sourceLang === undefined || o.sourceLang === null ||
      o.sourceLang === "hi" || o.sourceLang === "te" ||
      o.sourceLang === "gu" || o.sourceLang === "en") &&
    typeof o.at === "number"
  );
}

export function isProfileMessage(m: unknown): m is ProfileMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; from?: unknown; lang?: unknown; langCode?: unknown; name?: unknown; muted?: unknown; at?: unknown };
  return (
    o.type === "profile" &&
    typeof o.from === "string" &&
    (o.lang === "hi" || o.lang === "te" || o.lang === "gu" || o.lang === "en") &&
    (o.langCode === undefined || (typeof o.langCode === "string" && o.langCode.length <= 12)) &&
    (o.name === undefined || typeof o.name === "string") &&
    (o.muted === undefined || typeof o.muted === "boolean") &&
    typeof o.at === "number"
  );
}

export function isHostControlMessage(m: unknown): m is HostControlMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; action?: unknown; from?: unknown; target?: unknown; at?: unknown };
  return (
    o.type === "host-control" &&
    (o.action === "mute-request" || o.action === "end-for-all") &&
    typeof o.from === "string" &&
    (o.target === undefined || typeof o.target === "string") &&
    typeof o.at === "number"
  );
}

export type { DataConnection, MediaConnection };

export function isPresenceMessage(m: unknown): m is PresenceMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as { type?: unknown; from?: unknown; lang?: unknown; langCode?: unknown; name?: unknown; muted?: unknown; at?: unknown };
  return (
    o.type === "presence" &&
    typeof o.from === "string" &&
    (o.lang === "hi" || o.lang === "te" || o.lang === "gu" || o.lang === "en") &&
    (o.langCode === undefined || (typeof o.langCode === "string" && o.langCode.length <= 12)) &&
    (o.name === undefined || typeof o.name === "string") &&
    (o.muted === undefined || typeof o.muted === "boolean") &&
    typeof o.at === "number"
  );
}
