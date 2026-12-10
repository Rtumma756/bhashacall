// Repro for JusTalk V5 fix round, issues 2 (sticky bottom bar)
// and 3 (call timer stuck at 00:00) — Dec 9, 2026.
// Runs against the LOCAL dev server + local PeerJS server, stubbed
// legs only (zero upstream provider calls). Investigation only —
// no app code is touched.
//
// A: control pair (fake mic via --use-fake-device-for-media-stream):
//    host 1920x1000, joiner 390x844. Expect: timer ticks once the
//    remote stream arrives; sticky bar computed position + box at
//    scroll 0 / mid / bottom at both widths.
// B: mic-blocked pair (getUserMedia stubbed to reject
//    NotAllowedError on BOTH sides, as in the Dec 9 live-browser
//    UAT where no mic was available): both reach the calling screen
//    via the data channel/roster with no media stream anywhere.
//    Expect per the UAT: timer stays 00:00 for the whole call.
import { chromium } from "playwright";

const BASE = "http://localhost:3000";
const results = { checks: {}, notes: [] };
const log = (m) => {
  results.notes.push(m);
  console.log(m);
};
const check = (name, pass, detail) => {
  results.checks[name] = { pass, detail };
  console.log(`${pass ? "PASS" : "FAIL"} ${name}: ${detail}`);
};

async function hook(page) {
  return page.evaluate(() => window.__BHASHACALL__);
}

async function waitForHook(page, pred, timeoutMs = 30_000, label = "") {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await hook(page);
      if (last && pred(last)) return last;
    } catch {}
    await page.waitForTimeout(250);
  }
  throw new Error(`hook condition not met (${label}) in ${timeoutMs}ms; last=${JSON.stringify(last)?.slice(0, 400)}`);
}

async function installStubs(page, { blockMic = false } = {}) {
  await page.addInitScript((block) => {
    const w = window;
    w.__BHASHACALL_TEST__ = { v4WatchdogMs: 60000, v4ConfirmDelayMs: 120000 };
    w.__CALL_V4_TEST__ = {
      connect: async (opts) => {
        opts.callbacks.onopen();
        return { sendRealtimeInput: () => {}, close: () => {} };
      },
    };
    if (block) {
      const err = () => Promise.reject(new DOMException("Permission denied by test stub", "NotAllowedError"));
      if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = err;
      else Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: err, enumerateDevices: async () => [] } });
    }
  }, blockMic);
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/api/v4-live-token")) {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ token: "stub-token" }) });
    } else if (route.request().method() === "POST") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ translated: "stub", via: "stub", text: "" }) });
    } else {
      await route.continue();
    }
  });
  page.on("pageerror", (e) => log(`PAGEERROR: ${String(e).slice(0, 200)}`));
}

async function connectPair(browser, hostViewport, joinerViewport, { blockMic = false } = {}) {
  const ctxA = await browser.newContext({ viewport: hostViewport });
  const ctxB = await browser.newContext({ viewport: joinerViewport });
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  await installStubs(host, { blockMic });
  await installStubs(joiner, { blockMic });
  await host.goto(BASE + "/");
  await host.getByTestId("create-btn").click();
  await host.getByTestId("room-code").waitFor({ timeout: 30_000 });
  const code = ((await host.getByTestId("room-code").textContent()) ?? "").trim().toLowerCase();
  if (!code) throw new Error("no room code");
  await joiner.goto(`${BASE}/?room=${code}&hostLang=te`);
  await joiner.getByTestId("joiner-question").waitFor({ timeout: 30_000 });
  await joiner.getByTestId("joiner-lang-en").click();
  return { ctxA, ctxB, host, joiner, code };
}

// Measure the sticky bar: computed position + box at several
// scroll positions, plus sticky-breakers on every ancestor.
async function measureBar(page, label) {
  return page.evaluate((lbl) => {
    const bar = document.querySelector('[data-testid="voice-mode-toggle"]');
    if (!bar) return { label: lbl, found: false };
    const cs = getComputedStyle(bar);
    const breakers = [];
    let el = bar.parentElement;
    while (el && el !== document.body) {
      const s = getComputedStyle(el);
      if (s.overflow !== "visible" || s.overflowX !== "visible" || s.overflowY !== "visible") breakers.push(`${el.tagName}.${el.className} overflow=${s.overflow}`);
      if (s.transform !== "none") breakers.push(`${el.tagName}.${el.className} transform`);
      if (s.filter !== "none") breakers.push(`${el.tagName}.${el.className} filter`);
      el = el.parentElement;
    }
    const r = bar.getBoundingClientRect();
    return {
      label: lbl,
      found: true,
      position: cs.position,
      bottom: cs.bottom,
      zIndex: cs.zIndex,
      box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), bottom: Math.round(r.bottom) },
      viewportH: window.innerHeight,
      scrollY: Math.round(window.scrollY),
      scrollHeight: document.documentElement.scrollHeight,
      maxScroll: document.documentElement.scrollHeight - window.innerHeight,
      ancestorBreakers: breakers,
    };
  }, label);
}

async function scrollAndMeasure(page, label) {
  const out = {};
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(400);
  out.top = await measureBar(page, `${label}@scroll0`);
  const max = out.top.maxScroll;
  if (max > 0) {
    await page.evaluate((y) => window.scrollTo(0, y), Math.floor(max / 2));
    await page.waitForTimeout(400);
    out.mid = await measureBar(page, `${label}@scrollMid`);
    await page.evaluate((y) => window.scrollTo(0, y), max);
    await page.waitForTimeout(400);
    out.bottom = await measureBar(page, `${label}@scrollMax`);
  }
  return out;
}

const browser = await chromium.launch({
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
});
try {
  // ============ A: control pair, fake mic ============
  log("=== A: control pair (fake mic) ===");
  const a = await connectPair(browser, { width: 1920, height: 1000 }, { width: 390, height: 844 });
  await waitForHook(a.joiner, (h) => h.screen === "calling" && h.callState === "connected", 30_000, "A joiner connected");
  await waitForHook(a.host, (h) => h.screen === "calling" && h.callState === "connected", 30_000, "A host connected");
  log(`A connected, room ${a.code}`);
  const timerA0 = await a.host.getByTestId("timer").textContent();
  const elapsedA0 = (await hook(a.host)).elapsed;
  await a.host.waitForTimeout(6000);
  const timerA1 = await a.host.getByTestId("timer").textContent();
  const elapsedA1 = (await hook(a.host)).elapsed;
  check("A-timer-ticks-with-stream", timerA1 !== timerA0 && elapsedA1 > elapsedA0, `timer ${timerA0} -> ${timerA1} over 6s, hook elapsed ${elapsedA0} -> ${elapsedA1}`);
  const barA1920 = await scrollAndMeasure(a.host, "A-host-1920x1000");
  log("A host 1920 bar: " + JSON.stringify(barA1920, null, 1));
  const barA390 = await scrollAndMeasure(a.joiner, "A-joiner-390x844");
  log("A joiner 390 bar: " + JSON.stringify(barA390, null, 1));
  const pos1920 = barA1920.top.position;
  check("A-bar-1920-computed-position", pos1920 === "sticky" || pos1920 === "fixed", `computed position at 1920px = "${pos1920}" (sticky rule is inside @media max-width:991.98px only)`);
  if (barA1920.top.maxScroll > 0) {
    const pinned = barA1920.top.box.bottom <= barA1920.top.viewportH + 1;
    check("A-bar-1920-pinned-at-scroll0", pinned, `bar bottom=${barA1920.top.box.bottom} vs viewport ${barA1920.top.viewportH} at scrollY=0`);
  } else {
    log("A host 1920: page not scrollable (scrollHeight <= viewport); bar-in-viewport check N/A at this content height");
  }
  const pos390 = barA390.top.position;
  check("A-bar-390-computed-position", pos390 === "sticky" || pos390 === "fixed", `computed position at 390px = "${pos390}"`);
  if (barA390.top.maxScroll > 0) {
    const pinned390 = barA390.top.box.bottom <= barA390.top.viewportH + 1;
    check("A-bar-390-pinned-at-scroll0", pinned390, `bar bottom=${barA390.top.box.bottom} vs viewport ${barA390.top.viewportH} at scrollY=0`);
  } else {
    log("A joiner 390: page not scrollable; bar-in-viewport check N/A at this content height");
  }
  await a.host.screenshot({ path: "v5-live-proof/repro-sticky-timer-1920-top.png" }).catch(() => {});
  await a.ctxA.close();
  await a.ctxB.close();

  // ============ B: mic-blocked pair ============
  log("=== B: mic-blocked pair (gUM rejects NotAllowedError both sides) ===");
  const b = await connectPair(browser, { width: 1920, height: 1000 }, { width: 1920, height: 1000 }, { blockMic: true });
  await waitForHook(b.joiner, (h) => h.screen === "calling", 30_000, "B joiner on calling screen");
  await waitForHook(b.host, (h) => h.screen === "calling", 30_000, "B host on calling screen");
  await b.host.waitForTimeout(2000);
  const hb = await hook(b.host);
  const jb = await hook(b.joiner);
  log(`B on calling screen: host callState=${hb.callState} peerCount=${hb.peerCount ?? hb.participants?.length} mediaFlowing=${hb.mediaFlowing} error="${(hb.error ?? "").slice(0, 80)}" | joiner callState=${jb.callState} mediaFlowing=${jb.mediaFlowing}`);
  const timerB0 = await b.host.getByTestId("timer").textContent();
  const timerJB0 = await b.joiner.getByTestId("timer").textContent();
  log(`B timer at t=0: host=${timerB0} joiner=${timerJB0}`);
  await b.host.waitForTimeout(25000);
  const timerB1 = await b.host.getByTestId("timer").textContent();
  const timerJB1 = await b.joiner.getByTestId("timer").textContent();
  const hb1 = await hook(b.host);
  const jb1 = await hook(b.joiner);
  log(`B timer at t=25s: host=${timerB1} (hook elapsed=${hb1.elapsed}, callState=${hb1.callState}, screen=${hb1.screen}) joiner=${timerJB1} (hook elapsed=${jb1.elapsed}, callState=${jb1.callState}, screen=${jb1.screen})`);
  // Dec 9 (V5 fix round): was a bug-reproduction assertion
  // (passed only while the timer was stuck at 00:00). Now
  // asserts the FIX: the timer advances mic-blocked.
  check("B-timer-ticks-mic-blocked", timerB1 !== "00:00" && timerJB1 !== "00:00", `after 25s on the calling screen: host=${timerB1} joiner=${timerJB1} (fix: timer advances mic-blocked)`);
  await b.host.screenshot({ path: "v5-live-proof/repro-sticky-timer-micblocked.png" }).catch(() => {});
  await b.ctxA.close();
  await b.ctxB.close();

  console.log("RESULT " + JSON.stringify(results, null, 2));
  const failed = Object.values(results.checks).filter((c) => !c.pass).length;
  process.exitCode = failed > 0 ? 1 : 0;
} finally {
  await browser.close();
}
