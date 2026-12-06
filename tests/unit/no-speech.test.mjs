/**
 * No-speech unit test (Dec 6 UAT, room 6yec32) — hasSpeechText in
 * lib/peer.ts: Whisper returns " ." and Gemini "00" for silence /
 * a tone / noise, and a turn with no letters is no speech, not a
 * sentence. A spoken number transcribes as words, so requiring a
 * letter is safe.
 *
 * Runs in plain node (no browser): compiles lib/peer.ts with tsc
 * and asserts the guard. Run: node tests/unit/no-speech.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

// lib/peer.ts imports peerjs, so — like transcript-turns.test.mjs
// — the compiled output must sit under the repo for node to
// resolve it from the project's node_modules (a /tmp dir cannot).
const outDir = join(process.cwd(), ".unit-tmp", "no-speech");
rmSync(outDir, { recursive: true, force: true });
execFileSync(
  "npx",
  ["tsc", "lib/peer.ts", "--outDir", outDir, "--module", "nodenext", "--target", "es2022", "--moduleResolution", "nodenext", "--skipLibCheck"],
  { cwd: process.cwd(), stdio: "pipe" },
);
const { hasSpeechText } = await import(join(outDir, "peer.js"));

// No speech: punctuation-only, digits-only, empty, whitespace.
for (const t of [".", " .", "00", "", "   ", "…", "—", "?", "5", "123", ".,"]) {
  assert.equal(hasSpeechText(t), false, JSON.stringify(t) + " is no speech");
}
// Real speech: any script, fragments, mixed with digits.
for (const t of ["Hello", "Hello.", "నమస్కారం", "नमस्ते", "5 apples", "mo", "a", "¡Hola!"]) {
  assert.equal(hasSpeechText(t), true, JSON.stringify(t) + " is speech");
}

console.log("no-speech: hasSpeechText cases pass (no-speech dropped, real speech kept)");

rmSync(outDir, { recursive: true, force: true });
