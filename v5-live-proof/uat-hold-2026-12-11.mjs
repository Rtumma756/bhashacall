/** Headless two-window UAT — JusTalk hold-fix Preview (Dec 11, 2026).
 * Fake mic, 390x844, reduced motion. Preview + PeerJS routed via
 * socat tunnels (VM egress). injectTurn drives transcript hold
 * checks through the same updateTranscriptTurn engines use.
 * NO real speech/translation/voice proof. */
import { chromium } from "@playwright/test";

const BASE = "https://bhashacall-cfykxxd27-rtumma756.vercel.app";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};
const hook = (page) => page.evaluate(() => window.__BHASHACALL__ ?? null);
async function waitHook(page, pred, ms = 30000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < ms) {
    last = await hook(page).catch(() => null);
    if (last && pred(last)) return last;
    await page.waitForTimeout(300);
  }
  throw new Error(`waitHook timeout; last=${JSON.stringify(last)?.slice(0, 400)}`);
}
async function dismissEarphone(page) {
  const modal = page.getByTestId("earphone-nudge-modal");
  for (let i = 0; i < 16; i++) {
    if (await modal.isVisible().catch(() => false)) break;
    await page.waitForTimeout(250);
  }
  if (await modal.isVisible().catch(() => false)) {
    await page.getByRole("button", { name: "Got it" }).click({ force: true, timeout: 10000 }).catch(() => {});
    await modal.waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
  }
}

const browser = await chromium.launch({
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--host-resolver-rules=MAP bhashacall-cfykxxd27-rtumma756.vercel.app 127.0.0.2, MAP 0.peerjs.com 127.0.0.3",
    "--ignore-certificate-errors",
    "--no-proxy-server",
  ],
});
const mkCtx = () =>
  browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
const hostCtx = await mkCtx();
const guestCtx = await mkCtx();
const host = await hostCtx.newPage();
const guest = await guestCtx.newPage();
const errors = [];
for (const [label, page] of [["host", host], ["guest", guest]]) {
  page.on("pageerror", (e) => errors.push(`${label} pageerror: ${e.message}`));
  page.on("response", (r) => {
    if (r.status() >= 400) errors.push(`${label} HTTP ${r.status()} ${r.url().slice(0, 120)}`);
  });
}

try {
  const t0 = Date.now();
  const resp = await host.goto(BASE + "/", { timeout: 30000 });
  check("landing loads", resp.status() === 200, `HTTP ${resp.status()} in ${Date.now() - t0}ms title=${await host.title()}`);
  await host.getByTestId("create-btn").waitFor({ timeout: 15000 });
  check("create button visible", true);
  const overflow0 = await host.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("landing 390px no h-overflow", overflow0 <= 0, `overflow=${overflow0}`);

  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 20000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "").trim().toLowerCase();
  check("create room", !!code, `room=${code}`);

  await guest.goto(`${BASE}/?room=${code}&hostLang=te`, { timeout: 30000 });
  await guest.getByTestId("joiner-question").waitFor({ timeout: 20000 });
  await guest.getByTestId("joiner-lang-en").click();
  const gh = await waitHook(guest, (h) => h.screen === "calling" && h.callState === "connected" && h.micTrackId !== null, 40000);
  check("guest joins + connected", true, `guest mode=${gh.voiceMode}`);
  const hh = await waitHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 40000);
  check("host connected peerCount=2", true, `host mode=${hh.voiceMode} peers=${hh.peers?.map((p) => p.lang)}`);
  await host.waitForTimeout(2000);
  await dismissEarphone(host); await dismissEarphone(guest);

  // Modes: switch host to text (Live Translation) if not there
  const modeNow = (await hook(host)).voiceMode;
  if (modeNow !== "text") {
    await host.getByTestId("voice-mode-text").click().catch(async () => {
      await host.getByTestId("settings-btn").click();
      await host.getByTestId("voice-mode-text").click();
    });
    await dismissEarphone(host);
  }
  await waitHook(host, (h) => h.voiceMode === "text", 15000).catch(() => {});
  check("host in Live Translation (text)", (await hook(host)).voiceMode === "text", `mode=${(await hook(host)).voiceMode}`);
  await guest.waitForTimeout(3000);

  // Holograms + banner + gap at idle
  await host.waitForFunction(() => document.querySelectorAll("canvas").length >= 2, null, { timeout: 15000 }).catch(() => {});
  const holoHost = await host.evaluate(() =>
    [...document.querySelectorAll("canvas")]
      .map((c) => `${Math.round(c.getBoundingClientRect().width)}x${Math.round(c.getBoundingClientRect().height)}`));
  check("hologram canvases visible host", holoHost.length >= 2 && holoHost.every((s) => !s.startsWith("0x")), holoHost.join(",") || "no canvas");
  const bannerCount = await host.getByTestId("mode-status-banner").count();
  const bannerText = bannerCount ? await host.getByTestId("mode-status-banner").first().textContent() : "";
  const alerts = await host.evaluate(() =>
    ["live-error", "retry-translation", "retry-translation-chain", "remote-quiet-note"]
      .filter((id) => document.querySelector(`[data-testid="${id}"]`)));
  check("single status banner, no stacked alerts", bannerCount === 1 && alerts.length === 0,
    `banner="${bannerText?.trim()}" alerts=${alerts.join(",") || "none"}`);
  const gap = await host.evaluate(() => {
    const panel = document.querySelector('[data-testid="transcript-panel"]');
    const list = document.querySelector('[data-testid="feed-list"]');
    if (!panel || !list) return null;
    const pr = panel.getBoundingClientRect(), lr = list.getBoundingClientRect();
    return { panelH: Math.round(pr.height), listH: Math.round(lr.height), belowList: Math.round(pr.bottom - lr.bottom) };
  });
  check("no reserved empty gap below feed list", !!gap && gap.belowList < 40, JSON.stringify(gap));

  // Transcript hold via injectTurn (same store path as engines)
  const peerId = (await hook(host)).peers?.[0]?.id;
  check("guest peer id known to host", !!peerId, String(peerId).slice(0, 12));
  const epoch1 = "m0abc1234001", epoch2 = "m0abc1235001";
  const inject = (patch) => host.evaluate(([pid, p]) => window.__BHASHACALL__.injectTurn(pid, p), [peerId, patch]);
  const feedText = () => host.evaluate(() =>
    document.querySelector('[data-testid="feed-list"]')?.innerText ?? "");
  await inject({ heard: "We will meet tomorrow evening", turnId: `v4-${epoch1}-1`, patchSeq: 1 });
  await inject({ translated: "हम कल शाम मिलेंगे", turnId: `v4-${epoch1}-1`, patchSeq: 2 });
  await host.waitForTimeout(600);
  let feed = await feedText();
  check("speculative translation shows", feed.includes("हम कल शाम मिलेंगे"), feed.replace(/\n/g, " | ").slice(0, 160));
  check("no English: prefix in bubble", !/English\s*:/.test(feed));
  // blank + shorter + stale-longer (older patchSeq) must not replace
  await inject({ translated: "", turnId: `v4-${epoch1}-1`, patchSeq: 3 });
  await inject({ translated: "हम", turnId: `v4-${epoch1}-1`, patchSeq: 4 });
  await inject({ translated: "हम कल शाम बिल्कुल नहीं मिलेंगे दोस्त", turnId: `v4-${epoch1}-1`, patchSeq: 2 });
  await host.waitForTimeout(600);
  feed = await feedText();
  check("hold: blank/shorter/stale-longer never replace shown", feed.includes("हम कल शाम मिलेंगे") && !feed.includes("नहीं"), feed.replace(/\n/g, " | ").slice(0, 160));
  // final lands, then restart-epoch seq-1 (Retry simulation) must append as NEW latest
  await inject({ heard: "We will meet tomorrow evening", heardFinal: true, turnId: `v4-${epoch1}-1`, patchSeq: 5 });
  await inject({ translated: "हम कल शाम मिलेंगे।", translatedFinal: true, turnId: `v4-${epoch1}-1`, patchSeq: 6 });
  await inject({ heard: "Brand new sentence after retry", heardFinal: true, turnId: `v4-${epoch2}-1`, patchSeq: 1 });
  await inject({ translated: "रिट्राई के बाद नया वाक्य", translatedFinal: true, turnId: `v4-${epoch2}-1`, patchSeq: 2 });
  await host.waitForTimeout(800);
  feed = await feedText();
  const idxOld = feed.indexOf("हम कल शाम मिलेंगे।");
  const idxNew = feed.indexOf("रिट्राई के बाद नया वाक्य");
  check("restart turn lands after old final (latest last)", idxOld >= 0 && idxNew > idxOld, feed.replace(/\n/g, " | ").slice(0, 220));
  // failed turn keeps shown speculative
  await inject({ heard: "This one will fail to translate", heardFinal: true, turnId: `v4-${epoch2}-2`, patchSeq: 3 });
  await inject({ translated: "यह अनुवाद विफल होगा", turnId: `v4-${epoch2}-2`, patchSeq: 4 });
  await host.waitForTimeout(400);
  await inject({ failed: true, turnId: `v4-${epoch2}-2` });
  await host.waitForTimeout(600);
  feed = await feedText();
  check("failed turn holds shown speculative + retry affordance",
    feed.includes("यह अनुवाद विफल होगा") && /retry|incomplete|unavailable/i.test(feed),
    feed.replace(/\n/g, " | ").slice(0, 260));
  const banner2 = await host.getByTestId("mode-status-banner").count();
  check("still exactly one banner after turns", banner2 === 1, `count=${banner2}`);
  const overflow1 = await host.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("call screen 390px no h-overflow", overflow1 <= 0, `overflow=${overflow1}`);

  await host.screenshot({ path: "v5-live-proof/uat-hold-2026-12-11-host.png" });
  await guest.screenshot({ path: "v5-live-proof/uat-hold-2026-12-11-guest.png" });
  check("screenshots saved", true);
} catch (e) {
  check("UAT completed without harness error", false, e.message.slice(0, 300));
  await host.screenshot({ path: "v5-live-proof/uat-hold-2026-12-11-host.png" }).catch(() => {});
} finally {
  console.log("console/network issues:", errors.length ? errors.join(" ;; ") : "none");
  const failed = results.filter((r) => !r.ok);
  console.log(`UAT: ${results.length - failed.length}/${results.length} passed`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}
