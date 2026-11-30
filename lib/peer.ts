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

export type Lang = "hi" | "te" | "en";

export const LANGS: Array<{ code: Lang; label: string; native: string }> = [
  { code: "hi", label: "Hindi", native: "हिन्दी" },
  { code: "te", label: "Telugu", native: "తెలుగు" },
  { code: "en", label: "English", native: "English" },
];

export const LANG_NAME: Record<Lang, string> = {
  hi: "Hindi",
  te: "Telugu",
  en: "English",
};

/** BCP-47 code for the Gemini Live transcription language hint
 * (input/outputAudioTranscription.languageCodes). */
export const LANG_BCP47: Record<Lang, string> = {
  hi: "hi-IN",
  te: "te-IN",
  en: "en-IN",
};

/** Script name used in the translator instruction. */
export const LANG_SCRIPT: Record<Lang, string> = {
  hi: "Devanagari",
  te: "Telugu",
  en: "Latin",
};

/** Language from a BCP-47 code ("te-IN" -> "te"), or null if unknown. */
export function langFromBcp47(code: string | undefined): Lang | null {
  if (!code) return null;
  const prefix = code.split("-")[0]?.toLowerCase();
  return prefix === "hi" || prefix === "te" || prefix === "en" ? prefix : null;
}

const SCRIPT_RANGES: Record<Lang, Array<[number, number]>> = {
  te: [[0x0c00, 0x0c7f]],
  hi: [[0x0900, 0x097f]],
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
 * path uses free public TURN relays, in this order (UDP, then TCP,
 * then TLS — the most firewall-friendly last):
 *
 * - PeerJS's own TURN (eu-0 / us-0.turn.peerjs.com:3478,
 *   peerjs/peerjsp) — shipped as PeerJS's DEFAULT config, which our
 *   `config:` here REPLACES (PeerJS merges options shallowly), so it
 *   has to be listed explicitly or the call loses it entirely. This
 *   was the round-3 diagnosis: until now the app had FEWER relay
 *   options than PeerJS out of the box.
 * - OpenRelay (metered.ca's public demo relay, openrelayproject /
 *   openrelayproject, 20 GB/mo free) on 80 and 443, UDP + TCP, plus
 *   TURNS (TLS on 443) for networks that only pass HTTPS-shaped
 *   traffic.
 * - bistri (homeo/homeo) and AnyFirewall (webrtc/webrtc) as
 *   fallbacks — old public demo credentials, still cited in the
 *   PeerJS docs, but never verified live from here (AnyFirewall is
 *   even reported not to connect from Canada).
 *
 * None of these was verifiable by allocation from the build VM (its
 * egress fabric intercepts direct TCP and refuses CONNECT tunnels to
 * these hosts), so "no relay found" on a phone is diagnosed from the
 * phone's own diagnostics line (see getIcePairInfo), not from here.
 */
export const ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
  {
    urls: ["turn:eu-0.turn.peerjs.com:3478", "turn:us-0.turn.peerjs.com:3478"],
    username: "peerjs",
    credential: "peerjsp",
  },
  {
    urls: "turn:openrelay.metered.ca:80",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
  {
    urls: "turn:openrelay.metered.ca:443",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
  {
    urls: "turn:openrelay.metered.ca:443?transport=tcp",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
  {
    urls: "turn:turn.bistri.com:80",
    username: "homeo",
    credential: "homeo",
  },
  {
    urls: "turn:turn.bistri.com:80?transport=tcp",
    username: "homeo",
    credential: "homeo",
  },
  {
    urls: "turn:turn.anyfirewall.com:443?transport=tcp",
    username: "webrtc",
    credential: "webrtc",
  },
  {
    urls: "turns:openrelay.metered.ca:443?transport=tcp",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
];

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
  };
  if (!pc) return none;
  let report: RTCStatsReport;
  try {
    report = await pc.getStats();
  } catch {
    return none;
  }
  let relayAvailable = false;
  let hasHost = false;
  let hasSrflx = false;
  let hasRelay = false;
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
    return { kind: null, protocol: null, relayAvailable, hasHost, hasSrflx, hasRelay };
  const localType = pair.localCandidateId ? candTypes.get(pair.localCandidateId) : undefined;
  const remoteType = pair.remoteCandidateId ? candTypes.get(pair.remoteCandidateId) : undefined;
  const kind =
    localType === "relay" || remoteType === "relay"
      ? "relay"
      : localType === "srflx" || remoteType === "srflx"
        ? "srflx"
        : "direct";
  return { kind, protocol: pair.protocol ?? null, relayAvailable, hasHost, hasSrflx, hasRelay };
}

export function createPeer(id: string, config: PeerConfig = DEFAULT_PEER_CONFIG): Peer {
  return new Peer(id, {
    host: config.host,
    port: config.port,
    path: config.path,
    secure: config.secure,
    config: {
      iceServers: ICE_SERVERS,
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

export type HelloMessage = { type: "hello"; lang: Lang };
export type ByeMessage = { type: "bye" };
export type PeerMessage = HelloMessage | ByeMessage;

export function isHelloMessage(m: unknown): m is HelloMessage {
  return (
    !!m &&
    typeof m === "object" &&
    (m as { type?: unknown }).type === "hello" &&
    ["hi", "te", "en"].includes((m as { lang?: unknown }).lang as string)
  );
}

export function isByeMessage(m: unknown): m is ByeMessage {
  return !!m && typeof m === "object" && (m as { type?: unknown }).type === "bye";
}

export type { DataConnection, MediaConnection };
