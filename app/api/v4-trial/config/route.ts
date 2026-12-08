import { NextResponse } from "next/server";

/**
 * GET /api/v4-trial/config — V4 trial (Dec 8, 2026). Presence
 * only: which trial legs have a key in this deployment's env.
 * No upstream call, no key material, ever. The bench harness
 * reads this before probing so a missing leg is recorded as
 * "not configured" instead of probed into a 503.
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
