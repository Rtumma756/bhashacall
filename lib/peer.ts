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
 * path uses free public TURN relays: OpenRelay first (metered.ca's
 * public demo relay), then bistri and AnyFirewall as fallbacks — all
 * public demo credentials, best-effort, no signup, no key of ours.
 * If none of the relays is reachable from a phone's network, the
 * diagnostics line on the call screen says so (see getIcePairInfo).
 */
export const ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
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
  const none: IcePairInfo = { kind: null, protocol: null, relayAvailable: false };
  if (!pc) return none;
  let report: RTCStatsReport;
  try {
    report = await pc.getStats();
  } catch {
    return none;
  }
  let relayAvailable = false;
  const candTypes = new Map<string, string>();
  report.forEach((stat) => {
    const s = stat as unknown as { type?: string; id?: string; candidateType?: string };
    if ((s.type === "local-candidate" || s.type === "remote-candidate") && s.id && s.candidateType) {
      candTypes.set(s.id, s.candidateType);
      // Either side having a relay allocation means a relay path
      // exists — the peer's allocation can carry the media even when
      // this side's own allocation failed.
      if (s.candidateType === "relay") relayAvailable = true;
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
  if (!pair) return { kind: null, protocol: null, relayAvailable };
  const localType = pair.localCandidateId ? candTypes.get(pair.localCandidateId) : undefined;
  const remoteType = pair.remoteCandidateId ? candTypes.get(pair.remoteCandidateId) : undefined;
  const kind =
    localType === "relay" || remoteType === "relay"
      ? "relay"
      : localType === "srflx" || remoteType === "srflx"
        ? "srflx"
        : "direct";
  return { kind, protocol: pair.protocol ?? null, relayAvailable };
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
