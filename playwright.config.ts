import { defineConfig } from "@playwright/test";

/**
 * JusTalk regression suite — the gate for QUALITY-BAR.md.
 * No fix or update ships unless this suite is green.
 *
 * Projects:
 * - local: UI + flow tests against the dev server (the code under
 *   test). Covers Call quality + Session.
 * - live: API + pipeline tests against production (the deployed
 *   build, where the Groq + Gemini keys live). Covers Translation.
 *
 * Notes:
 * - The fake-media flags give every page a working (fake) mic, so
 *   joins complete with a live mic track. Real speech never
 *   happens in the VM — tests that need a real voice drive the
 *   app through its own test hooks (injectSpeaking) and say so.
 * - The live project mints a couple of Live tokens per run
 *   (at session start only — the create/join prefetch was
 *   removed in V5 Phase 3, F-5). That is within the free quota,
 *   but do not run it in a tight loop.
 */
export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.spec.ts",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  retries: 1,
  // Serial: two Chromium instances + the dev server already
  // saturate this VM's 1.5 CPUs; parallel workers only add
  // timing flakiness to the WebRTC tests.
  workers: 1,
  reporter: [["list"], ["html", { open: "never", outputFolder: "tests/report" }]],
  use: {
    trace: "retain-on-failure",
    launchOptions: {
      args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
        // VM cell blocks UDP: ICE pairs via local TURN-over-TCP
        // (tests/turn-tcp-server.mjs); loopback relay candidates
        // must not be filtered, mDNS hostnames never resolve here.
        "--allow-loopback-in-peer-connection",
        "--disable-features=WebRtcHideLocalIpsWithMdns"],
    },
  },
  webServer: {
    // Local PeerJS signaling server + Next dev pointed at it
    // (tests/run-dev-with-peer.sh). The VM's egress proxy blocks
    // WebSocket tunnels to the PeerJS public cloud, so two pages
    // in the VM can never signal through the cloud; the local
    // server exercises the exact same app code. reuseExistingServer
    // is off on purpose: a stray dev server without the PEER_*
    // env would silently test against the cloud.
    command: "./tests/run-dev-with-peer.sh",
    url: "http://localhost:3000",
    reuseExistingServer: false,
    timeout: 180_000,
  },
  projects: [
    {
      name: "local",
      testMatch: ["call-quality.spec.ts", "session.spec.ts", "translation-local.spec.ts", "v4.spec.ts", "v5-phase3.spec.ts", "conference.spec.ts", "multi-drop.spec.ts", "gemini4.spec.ts", "justtalk-hero.spec.ts", "jtce-speaker.spec.ts", "simple-ente.spec.ts"],
      use: { baseURL: "http://localhost:3000" },
    },
    {
      name: "live",
      testMatch: "translation.spec.ts",
      use: { baseURL: "https://bhashacall-one.vercel.app" },
    },
  ],
});
