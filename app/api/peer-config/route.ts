import { NextResponse } from "next/server";
import type { PeerConfig } from "@/lib/peer";

/**
 * GET /api/peer-config — the WebRTC signaling server the app should use.
 *
 * Defaults to the free PeerJS public cloud (0.peerjs.com). Overridable
 * with server env vars (read at request time, so `next start` picks
 * them up without a rebuild): PEER_HOST, PEER_PORT, PEER_PATH,
 * PEER_SECURE ("false" for plain ws, e.g. a local PeerServer).
 * Nothing secret here — the signaling host is public by design.
 */
export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  const port = Number(process.env.PEER_PORT ?? 443);
  const config: PeerConfig = {
    host: process.env.PEER_HOST ?? "0.peerjs.com",
    port: Number.isFinite(port) && port > 0 ? port : 443,
    path: process.env.PEER_PATH ?? "/",
    secure: (process.env.PEER_SECURE ?? "true") !== "false",
  };
  return NextResponse.json(config);
}
