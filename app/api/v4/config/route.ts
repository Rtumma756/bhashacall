import { NextResponse } from "next/server";

/**
 * GET /api/v4/config — JusTalk V4 (Dec 8, 2026). Presence only:
 * which V4 legs have a key in this deployment's env. No upstream
 * call, no key material, ever. The engine reads this at session
 * start so a missing leg fails fast with "no-key" instead of
 * burning the speaker's first sentence on a 503.
 *
 * Legs: groq (Arm B translate + Whisper confirmatory), gemini
 * (Transcribe Live streaming + chunked fallback), openrouter
 * (te primary STT + Arm D translate fallback), deepgram (NOT a
 * V4 leg yet — no key; pre-release gate, reported for parity
 * with the trial config route).
 */
export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({
    groq: Boolean(process.env.GROQ_API_KEY),
    gemini: Boolean(process.env.GEMINI_API_KEY),
    openrouter: Boolean(process.env.OPENROUTER_API_KEY),
    deepgram: Boolean(process.env.DEEPGRAM_API_KEY),
  });
}
