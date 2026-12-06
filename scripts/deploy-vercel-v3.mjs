// Deploy JusTalk V3 (OpenRouter variant) to Vercel — GIT-based.
//
// Why git, not file upload: the connector's upload_file passes
// each file as base64 inside a single argv string (128KB cap).
// app/page.tsx alone is ~544KB, lib/call-live.ts ~114KB —
// neither fits, and splitting them is out of scope. The
// Vercel connector deploys from a pushed branch instead
// (create_deployment with gitSource), which has no size cap.
// The branch must be pushed first (push works without new
// auth on this repo).
//
// Env vars are set separately in the Vercel dashboard
// (GEMINI_API_KEY, OPENROUTER_API_KEY, CF_TURN_KEY_ID,
// CF_TURN_KEY_API_TOKEN) — values are write-only, never
// stored here. After setting them, redeploy with this script
// (or Vercel redeploys on the next push to the branch).
//
// Usage: node scripts/deploy-vercel-v3.mjs
import { execFile, execFileSync } from "node:child_process";

const BRANCH = "justalk-v3-openrouter";
const PROJECT_ID = "prj_knKoBQqSRpr034kHuVgbVnDK8Uyo";
const TEAM_ID = "team_RioNrdga3Q1JDQxnbYBPW1HM";
const VERCEL_CLI = "/opt/hatch/bin/vercel";

function callTool(name, args) {
  return new Promise((resolve, reject) => {
    execFile(
      VERCEL_CLI,
      ["call-tool", "--name", name, "--arguments-json", JSON.stringify(args)],
      { maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`${name} failed: ${stderr || err.message}`));
        try {
          const outer = JSON.parse(stdout);
          const text = outer?.content?.[0]?.text;
          resolve(text ? JSON.parse(text) : outer);
        } catch (e) {
          reject(new Error(`${name} unparsable output: ${stdout.slice(0, 500)}`));
        }
      }
    );
  });
}

execFileSync("git", ["push", "origin", BRANCH], { stdio: "inherit" });
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf-8" }).trim();
console.log(`Deploying ${BRANCH} @ ${sha}...`);
const dep = await callTool("create_deployment", {
  teamId: TEAM_ID,
  requestBody: {
    name: "bhashacall-openrouter",
    target: "production",
    project: PROJECT_ID,
    gitSource: {
      type: "github",
      org: "Rtumma756",
      repo: "bhashacall",
      ref: BRANCH,
      sha,
    },
  },
});
const d = dep?.deployment ?? dep;
console.log("deployment:", d?.id);
console.log("url:", d?.url ? `https://${d.url}` : "(see above)");
console.log("state:", d?.readyState ?? d?.state);
