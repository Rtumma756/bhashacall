import { NextResponse } from "next/server";
import { guardExpensiveRoute } from "@/lib/rate-limit";

/**
 * /api/v4-trial/stt-deepgram — V4 trial, Deepgram Nova-3
 * Multilingual failover leg (Dec 8, 2026).
 *
 * Status: BLOCKED — no Deepgram account exists and no
 * DEEPGRAM_API_KEY is set in Vercel env. Parent task: create
 * the free Deepgram account ($200 credit, no card) and put the
 * key in the Vercel project env (Preview + Production). Do NOT
 * create an account from this branch.
 *
 * The harness code path is prepared in lib/v4-deepgram.ts
 * (deepgramTranscribeLive: Nova-3 WebSocket, pinned language
 * per speaker, 16 kHz mono PCM, timestamped interim/final
 * events). This route gates on the key and answers 503 until
 * the key exists; wiring the route to the harness is a one-step
 * change once the key lands (POST multipart WAV -> parse with
 * parseWavPcm16 -> deepgramTranscribeLive -> event log).
 */
export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({
    configured: Boolean(process.env.DEEPGRAM_API_KEY),
    blocked: "no_deepgram_account",
    model: "nova-3",
  });
}

export async function POST(req: Request): Promise<NextResponse> {
  // V5 Phase 3 (F-6): origin check + per-IP bucket at 30/hr
  // (§7.10.1 layer 1). The leg itself is still unconfigured
  // (no Deepgram account) and returns 503 below.
  const guard = guardExpensiveRoute(req, "v4-trial-stt-deepgram", 30);
  if (!guard.ok) {
    return NextResponse.json({ error: guard.error }, { status: guard.status });
  }
  return NextResponse.json(
    { error: "not_configured", reason: "deepgram_key_missing", blocked: "no_deepgram_account" },
    { status: 503 },
  );
}
