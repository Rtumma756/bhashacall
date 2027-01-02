import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";

let turnProc: ChildProcess | null = null;
test.beforeAll(async () => {
  const up = await new Promise<boolean>((resolve) => {
    const sock = net.connect(3479, "127.0.0.1");
    sock.once("connect", () => { sock.destroy(); resolve(true); });
    sock.once("error", () => resolve(false));
  });
  if (!up) {
    turnProc = spawn("node", [join(__dirname, "turn-tcp-server.mjs"), "3479"],
      { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 800));
  }
});
test.afterAll(() => { turnProc?.kill(); });

/**
 * Simple 4-language synthetic E2E (390px, two contexts, local PeerServer).
 * r3: EN/HI/GU/TE any pair, pair-encoded share link, same-language
 * home guard, in-call language change propagating to the peer.
 * API legs are route-mocked; PeerJS signaling, WebRTC media, data
 * channel, render and TTS-queue paths run for real. injectSpoken
 * bypasses ASR only. NOT a phone verdict.
 */
const SHOT_DIR = join(__dirname, "..", "..");
const DICT: Record<string, string> = {
  "en>te:Hello, how are you?": "నమస్కారం, మీరు ఎలా ఉన్నారు?",
  "te>en:నేను బాగున్నాను": "I am doing well",
  "en>te:After the drop": "డ్రాప్ తర్వాత",
  "en>te:Recovered clause": "కోలుకున్న వాక్యం",
  "en>hi:Hello, how are you?": "नमस्ते, आप कैसे हैं?",
  "hi>en:मैं ठीक हूँ": "I am fine",
  "gu>te:તમે કેમ છો?": "మీరు ఎలా ఉన్నారు?",
  "te>gu:నేను బాగున్నాను": "હું ઠીક છું",
  "hi>gu:मैं ठीक हूँ": "હું ઠીક છું",
  "gu>hi:ફરી મળીએ": "फिर मिलेंगे",
};
function tinyWav(): Buffer {
  const samples = 1600;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write("WAVEfmt ", 8); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(samples * 2, 40);
  return buf;
}
async function mockLegs(page: Page, opts: { failTranslateTimes?: number } = {}) {
  let failsLeft = opts.failTranslateTimes ?? 0;
  // Local TURN-over-TCP relay (UDP is blocked in the VM cell).
  await page.route("**/api/turn", (r) => r.fulfill({ json: {
    configured: true,
    iceServers: [{ urls: "turn:127.0.0.1:3479?transport=tcp",
      username: "simple", credential: "simple-pass" }],
  } }));
  await page.route("**/api/groq-transcribe", (r) =>
    r.fulfill({ json: { text: "", noSpeech: true } }));
  await page.route("**/api/groq-translate", async (r) => {
    if (failsLeft > 0) { failsLeft--; return r.fulfill({ status: 500, json: { error: "drill" } }); }
    const body = r.request().postDataJSON() as { text: string; from: string; to: string };
    const key = `${body.from}>${body.to}:${body.text}`;
    return r.fulfill({ json: { translated: DICT[key] ?? `[${body.to}] ${body.text}` } });
  });
  await page.route("**/api/groq-tts", (r) =>
    r.fulfill({ contentType: "audio/wav", body: tinyWav() }));
}
async function phone(browser: import("@playwright/test").Browser): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    permissions: ["microphone"],
  });
  return { ctx, page: await ctx.newPage() };
}
async function state(page: Page) {
  // Hydration race: __simple is set in an effect after first paint.
  await page.waitForFunction(
    () => !!(window as unknown as { __simple?: unknown }).__simple,
    undefined, { timeout: 30_000 });
  return page.evaluate(() => (window as unknown as { __simple: { getState: () => unknown } }).__simple.getState()) as Promise<{
    status: string; code: string; hearOn: boolean; myLang: string; theirLang: string;
    counters: { sent: number; rendered: number; ttsStarted: number; dropped: number; reconnects: number; pings: number; frames: number; clauses: number; staleIgnored: number };
    diag: string; audioCtxState: string | null; audioLocked: boolean;
    remoteBlocked: boolean; captureMode: string; remotePaused: boolean | null;
    remoteHasStream: boolean; shareLink: string;
  }>;
}
async function joinPair(browser: import("@playwright/test").Browser, hb = 500, hostOpts = {},
  hostLang = "en", guestLang = "te") {
  const host = await phone(browser);
  const guest = await phone(browser);
  await mockLegs(host.page, hostOpts);
  await mockLegs(guest.page);
  await host.page.goto(`/simple?hb=${hb}`);
  await expect(host.page.getByTestId("hear-toggle")).toContainText("ON");
  if (hostLang !== "en") await host.page.getByTestId(`my-lang-${hostLang}`).click();
  if (guestLang !== "te") await host.page.getByTestId(`peer-lang-${guestLang}`).click();
  await host.page.getByRole("button", { name: "Create call" }).click();
  await expect.poll(async () => (await state(host.page)).code).toMatch(/^[A-Z2-9]{6}$/);
  const code = (await state(host.page)).code;
  await guest.page.goto(`/simple?code=${code}&role=guest&lang=${guestLang}&peer=${hostLang}&hb=${hb}`);
  // Guest preset from the pair-encoded link, before joining.
  await expect.poll(async () => (await state(guest.page)).myLang).toBe(guestLang);
  await expect.poll(async () => (await state(guest.page)).theirLang).toBe(hostLang);
  await expect(guest.page.getByTestId("hear-toggle")).toContainText("ON");
  await guest.page.getByRole("button", { name: "Join call" }).click();
  await expect.poll(async () => (await state(host.page)).status, { timeout: 30_000 }).toBe("connected");
  await expect.poll(async () => (await state(guest.page)).status, { timeout: 30_000 }).toBe("connected");
  return { host, guest, code };
}
const inject = (page: Page, text: string) =>
  page.evaluate((t) => (window as unknown as { __simple: { injectSpoken: (s: string) => Promise<void> } }).__simple.injectSpoken(t), text);

test("EN host + TE guest: translation both directions, boxes, Hear ON, End both sides", async ({ browser }) => {
  const { host, guest } = await joinPair(browser);
  await inject(host.page, "Hello, how are you?");
  await expect(guest.page.getByLabel("Them")).toContainText("నమస్కారం, మీరు ఎలా ఉన్నారు?");
  await expect(host.page.getByLabel("You")).toContainText("Hello, how are you?");
  await inject(guest.page, "నేను బాగున్నాను");
  await expect(host.page.getByLabel("Them")).toContainText("I am doing well");
  await expect(guest.page.getByLabel("You")).toContainText("నేను బాగున్నాను");
  // Played-voice counter visible (en TTS via mocked groq-tts on host).
  await expect(host.page.getByTestId("played")).toBeVisible();
  await expect.poll(async () => (await state(host.page)).counters.ttsStarted).toBeGreaterThan(0);
  await host.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-host-en-te.png") });
  await guest.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-guest-te.png") });
  await host.page.getByTestId("end-call").click();
  await expect.poll(async () => (await state(host.page)).status).toBe("ended");
  await expect.poll(async () => (await state(guest.page)).status, { timeout: 15_000 }).toBe("peer-ended");
  await host.ctx.close(); await guest.ctx.close();
});

test("r4 EN-HI share flow: 4-lang picker, same-lang guard, panel immediately, copy, guest joins via copied link preset Hindi, held boxes, End", async ({ browser }) => {
  const host = await phone(browser);
  const guest = await phone(browser);
  await host.ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
  await mockLegs(host.page); await mockLegs(guest.page);
  await host.page.goto("/simple?hb=500");
  await expect(host.page.getByText("simple-4lang-r4")).toBeVisible();
  // All 4 languages offered for both sides; defaults EN host / TE guest.
  for (const l of ["en", "hi", "gu", "te"]) {
    await expect(host.page.getByTestId(`my-lang-${l}`)).toBeVisible();
    await expect(host.page.getByTestId(`peer-lang-${l}`)).toBeVisible();
  }
  await expect(host.page.getByTestId("my-lang-en")).toHaveAttribute("aria-pressed", "true");
  await expect(host.page.getByTestId("peer-lang-te")).toHaveAttribute("aria-pressed", "true");
  // Same-language pair: plain warning + Create blocked.
  await host.page.getByTestId("peer-lang-en").click();
  await expect(host.page.getByTestId("same-lang-warning")).toBeVisible();
  await expect(host.page.getByTestId("same-lang-warning")).toContainText("pick two different");
  await expect(host.page.getByTestId("create-call")).toBeDisabled();
  // Pick Hindi for the other phone: warning clears, Create enabled.
  await host.page.getByTestId("peer-lang-hi").click();
  await expect(host.page.getByTestId("same-lang-warning")).toHaveCount(0);
  await expect(host.page.getByTestId("create-call")).toBeEnabled();
  await expect(host.page.getByTestId("hear-toggle")).toContainText("ON");
  await host.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-home.png") });
  await host.page.getByRole("button", { name: "Create call" }).click();
  // Panel immediately, while still waiting (no guest yet).
  const panel = host.page.getByTestId("share-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Send this link to the other phone");
  await expect(panel).toContainText("Waiting for the other phone");
  const link = await host.page.getByTestId("share-link").inputValue();
  expect(link).toMatch(/\/simple\?code=[A-Z2-9]{6}&role=guest&lang=hi&peer=en$/);
  await expect(panel).toContainText("हिन्दी Hindi");
  const code = (await state(host.page)).code;
  await expect(host.page.getByTestId("share-code")).toHaveText(code);
  await expect(host.page.getByTestId("share-qr").locator("svg")).toBeVisible();
  await expect(host.page.getByTestId("copy-link")).toBeVisible();
  await expect(host.page.getByTestId("share-button")).toBeVisible();
  await host.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-host-waiting.png") });
  // Copy actually copies + feedback.
  await host.page.getByTestId("copy-link").click();
  await expect(host.page.getByTestId("copy-link")).toContainText("Copied");
  const clipped = await host.page.evaluate(() => navigator.clipboard.readText());
  expect(clipped).toBe(link);
  // Guest joins via the copied link exactly as copied, preset Hindi/English.
  await guest.page.goto(clipped);
  await expect(guest.page.getByTestId("hear-toggle")).toContainText("ON");
  await expect.poll(async () => (await state(guest.page)).myLang).toBe("hi");
  await expect.poll(async () => (await state(guest.page)).theirLang).toBe("en");
  await expect(guest.page.getByTestId("my-lang-hi")).toHaveAttribute("aria-pressed", "true");
  await expect(guest.page.getByTestId("peer-lang-en")).toHaveAttribute("aria-pressed", "true");
  await guest.page.getByRole("button", { name: "Join call" }).click();
  await expect.poll(async () => (await state(host.page)).status, { timeout: 30_000 }).toBe("connected");
  await expect.poll(async () => (await state(guest.page)).status, { timeout: 30_000 }).toBe("connected");
  // Panel auto-collapsed, Share still reachable in-call; reopen + hide.
  await expect(host.page.getByTestId("share-open")).toBeVisible();
  await host.page.getByTestId("share-open").click();
  await expect(host.page.getByTestId("share-panel")).toBeVisible();
  await host.page.getByTestId("share-hide").click();
  await expect(host.page.getByTestId("share-open")).toBeVisible();
  // Fixed held boxes: size identical before/after clauses, latest held.
  const themBefore = await host.page.getByTestId("them-box").boundingBox();
  const youBefore = await host.page.getByTestId("you-box").boundingBox();
  await inject(host.page, "Hello, how are you?");
  await expect(guest.page.getByLabel("Them")).toContainText("नमस्ते, आप कैसे हैं?");
  // Guest Them box = English host; guest You box = Hindi (preset pair).
  await expect(guest.page.getByTestId("them-box")).toContainText("Them · English");
  await expect(guest.page.getByTestId("you-box")).toContainText("हिन्दी Hindi");
  await inject(guest.page, "मैं ठीक हूँ");
  await expect(host.page.getByLabel("Them")).toContainText("I am fine");
  await host.page.waitForTimeout(3_000); // held, not disappearing
  await expect(host.page.getByLabel("Them")).toContainText("I am fine");
  await expect(guest.page.getByLabel("Them")).toContainText("नमस्ते, आप कैसे हैं?");
  const themAfter = await host.page.getByTestId("them-box").boundingBox();
  const youAfter = await host.page.getByTestId("you-box").boundingBox();
  expect(themAfter?.height).toBe(themBefore?.height);
  expect(youAfter?.height).toBe(youBefore?.height);
  expect(themAfter?.height).toBe(248);
  await host.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-host-connected-hi.png") });
  await guest.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-guest-hi.png") });
  await host.page.getByTestId("end-call").click();
  await expect.poll(async () => (await state(host.page)).status).toBe("ended");
  await expect.poll(async () => (await state(guest.page)).status, { timeout: 15_000 }).toBe("peer-ended");
  await host.ctx.close(); await guest.ctx.close();
});

test("leg-failure drill: translate 500 drops clause visibly, call stays up, next clause recovers", async ({ browser }) => {
  const { host, guest } = await joinPair(browser, 500, { failTranslateTimes: 2 });
  await inject(host.page, "Hello, how are you?");
  await expect.poll(async () => (await state(host.page)).counters.dropped,
    { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
  expect((await state(host.page)).status).toBe("connected");
  await inject(host.page, "Recovered clause");
  await expect(guest.page.getByLabel("Them")).toContainText("కోలుకున్న వాక్యం");
  await guest.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-legfailure.png") });
  await host.ctx.close(); await guest.ctx.close();
});

test("drop is not End: data channel close auto-reconnects, clauses flow again", async ({ browser }) => {
  const { host, guest } = await joinPair(browser);
  await guest.page.evaluate(() =>
    (window as unknown as { __simple: { simulateDrop: () => void } }).__simple.simulateDrop());
  await expect.poll(async () => (await state(guest.page)).status, { timeout: 30_000 }).toBe("connected");
  await expect.poll(async () => (await state(guest.page)).counters.reconnects).toBeGreaterThan(0);
  await inject(host.page, "After the drop");
  await expect(guest.page.getByLabel("Them")).toContainText("డ్రాప్ తర్వాత");
  await guest.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-reconnect.png") });
  await host.ctx.close(); await guest.ctx.close();
});

test("soak synthetic accelerated: 10min of heartbeats (hb=250ms) + clauses, no teardown", async ({ browser }) => {
  test.setTimeout(120_000);
  const { host, guest } = await joinPair(browser, 250);
  for (let i = 0; i < 12; i++) {
    await inject(i % 2 ? guest.page : host.page, i % 2 ? "నేను బాగున్నాను" : "Hello, how are you?");
    await host.page.waitForTimeout(2_000);
    expect((await state(host.page)).status).toBe("connected");
    expect((await state(guest.page)).status).toBe("connected");
  }
  const hs = await state(host.page);
  const gs = await state(guest.page);
  // 24s+ at 250ms heartbeat ≈ 96+ pings ≈ 8-10 min at production 5s cadence.
  expect(hs.counters.pings + gs.counters.pings).toBeGreaterThan(120);
  expect(hs.counters.rendered).toBeGreaterThanOrEqual(6);
  expect(gs.counters.rendered).toBeGreaterThanOrEqual(6);
  await host.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-soak.png") });
  await host.ctx.close(); await guest.ctx.close();
});

test("r4 GU-TE non-English pair both ways, then in-call language change propagates (guest TE->HI, HI<->GU)", async ({ browser }) => {
  const { host, guest } = await joinPair(browser, 500, {}, "gu", "te");
  expect((await state(host.page)).myLang).toBe("gu");
  expect((await state(host.page)).theirLang).toBe("te");
  await inject(host.page, "તમે કેમ છો?");
  await expect(guest.page.getByLabel("Them")).toContainText("మీరు ఎలా ఉన్నారు?");
  await expect(guest.page.getByLabel("Them")).toContainText("ગુજરાતી Gujarati");
  await inject(guest.page, "నేను బాగున్నాను");
  await expect(host.page.getByLabel("Them")).toContainText("હું ઠીક છું");
  await expect(host.page.getByTestId("them-box")).toContainText("తెలుగు Telugu");
  const themBox = await host.page.getByTestId("them-box").boundingBox();
  expect(themBox?.height).toBe(248);
  await host.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-connected-gu-te.png") });
  // In-call change: guest Telugu -> Hindi propagates to host labels/state.
  await guest.page.getByTestId("incall-lang-hi").click();
  await expect.poll(async () => (await state(guest.page)).myLang).toBe("hi");
  await expect.poll(async () => (await state(host.page)).theirLang, { timeout: 15_000 }).toBe("hi");
  await expect(host.page.getByTestId("them-box")).toContainText("हिन्दी Hindi");
  // New pair works both ways: guest Hindi -> host Gujarati, host Gujarati -> guest Hindi.
  await inject(guest.page, "मैं ठीक हूँ");
  await expect(host.page.getByLabel("Them")).toContainText("હું ઠીક છું");
  await inject(host.page, "ફરી મળીએ");
  await expect(guest.page.getByLabel("Them")).toContainText("फिर मिलेंगे");
  await guest.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-guest-hi-after-change.png") });
  await host.page.getByTestId("end-call").click();
  await expect.poll(async () => (await state(guest.page)).status, { timeout: 15_000 }).toBe("peer-ended");
  await host.ctx.close(); await guest.ctx.close();
});

test("r4 architecture: notebook local+context hint, serving engine diag, correction replaces, interruption pauses voice", async ({ browser }) => {
  const host = await phone(browser);
  const guest = await phone(browser);
  await mockLegs(host.page); await mockLegs(guest.page);
  await host.page.goto("/simple?hb=500");
  // Notebook: add on home, persists across reload (localStorage), clear works.
  await expect(host.page.getByTestId("notebook")).toContainText("saved on this phone only");
  await host.page.getByTestId("notebook-input").fill("Rakesh");
  await host.page.getByTestId("notebook-add").click();
  await expect(host.page.getByTestId("notebook")).toContainText("name: Rakesh");
  await host.page.reload();
  await expect(host.page.getByTestId("notebook")).toContainText("name: Rakesh");
  await host.page.getByTestId("notebook-clear").click();
  await expect(host.page.getByTestId("notebook")).not.toContainText("name: Rakesh");
  await host.page.getByTestId("notebook-input").fill("Rakesh");
  await host.page.getByTestId("notebook-add").click();
  // Create EN host / TE guest (defaults) and join guest via panel link.
  await host.page.getByRole("button", { name: "Create call" }).click();
  const link = await host.page.getByTestId("share-link").inputValue();
  await guest.page.goto(`${link}&hb=500`);
  await guest.page.getByRole("button", { name: "Join call" }).click();
  await expect.poll(async () => (await state(host.page)).status, { timeout: 30_000 }).toBe("connected");
  await expect.poll(async () => (await state(guest.page)).status, { timeout: 30_000 }).toBe("connected");
  // Clause carries notebook context hint; diag names serving engine.
  await inject(host.page, "Hello, how are you?");
  await expect(guest.page.getByLabel("Them")).toContainText("నమస్కారం, మీరు ఎలా ఉన్నారు?");
  const hs = await state(host.page) as unknown as { lastEngine: string; lastContext: string[]; notebook: string[] };
  expect(hs.notebook).toEqual(["Rakesh"]);
  expect(hs.lastContext.join(" ")).toContain("Rakesh");
  expect(hs.lastEngine).toContain("translate=groq-translate-chain");
  await expect(host.page.getByTestId("engine")).toContainText("groq-translate-chain");
  // Correction: next host clause replaces the greeting on both screens.
  await host.page.getByTestId("correct-last").click();
  await expect(host.page.getByTestId("correct-last")).toContainText("Speak correction now");
  await inject(host.page, "Recovered clause");
  await expect(guest.page.getByLabel("Them")).toContainText("కోలుకున్న వాక్యం");
  await expect(guest.page.getByLabel("Them")).not.toContainText("నమస్కారం");
  await expect(host.page.getByLabel("You")).not.toContainText("Hello, how are you?");
  // Interruption: host speaking while English translation voice
  // starts -> voice pauses; host stops -> resumes. (Hook drives the
  // same handler VAD onset/final drive.)
  await host.page.evaluate(() =>
    (window as unknown as { __simple: { simulateInterruption: (b: boolean) => void } })
      .__simple.simulateInterruption(true));
  await inject(guest.page, "నేను బాగున్నాను");
  await expect(host.page.getByLabel("Them")).toContainText("I am doing well");
  await expect.poll(async () =>
    ((await state(host.page)) as unknown as { ttsPaused: boolean }).ttsPaused,
    { timeout: 15_000 }).toBe(true);
  await expect(host.page.getByTestId("tts-paused")).toBeVisible();
  await host.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-architecture.png") });
  await host.page.evaluate(() =>
    (window as unknown as { __simple: { simulateInterruption: (b: boolean) => void } })
      .__simple.simulateInterruption(false));
  await expect.poll(async () =>
    ((await state(host.page)) as unknown as { ttsPaused: boolean }).ttsPaused).toBe(false);
  await host.page.getByTestId("end-call").click();
  await expect.poll(async () => (await state(guest.page)).status, { timeout: 15_000 }).toBe("peer-ended");
  await host.ctx.close(); await guest.ctx.close();
});

test("r4 capture frames flow with fake mic + remote audio primed (gesture ctx running)", async ({ browser }) => {
  const { host, guest } = await joinPair(browser);
  // Frames actually arrive on BOTH phones (r3 iOS: zero frames).
  await expect.poll(async () => (await state(host.page)).counters.frames, { timeout: 15_000 }).toBeGreaterThan(10);
  await expect.poll(async () => (await state(guest.page)).counters.frames, { timeout: 15_000 }).toBeGreaterThan(10);
  for (const p of [host.page, guest.page]) {
    const st = await state(p);
    expect(st.audioCtxState).toBe("running");
    expect(st.audioLocked).toBe(false);
    expect(["worklet", "script"]).toContain(st.captureMode);
    expect(st.remoteHasStream).toBe(true);
    expect(st.remoteBlocked).toBe(false);
    await expect(p.getByTestId("mic-meter")).toBeVisible();
    await expect(p.getByTestId("capture-info")).toContainText("frames");
    await expect(p.getByTestId("tap-to-hear")).toHaveCount(0);
  }
  // Hear tap (gesture) kicks remote audio, call stays connected.
  await host.page.getByTestId("hear-toggle").click();
  await expect(host.page.getByTestId("hear-toggle")).toContainText("OFF");
  await host.page.getByTestId("hear-toggle").click();
  await expect(host.page.getByTestId("hear-toggle")).toContainText("ON");
  await expect.poll(async () => (await state(host.page)).status).toBe("connected");
  await expect.poll(async () => (await state(host.page)).remoteBlocked).toBe(false);
  await host.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-host-connected.png") });
  await guest.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-guest-connected.png") });
  await host.ctx.close(); await guest.ctx.close();
});

test("r4 unavailable-id: second host on a busy code recovers with fresh code + updated share panel", async ({ browser }) => {
  const host1 = await phone(browser);
  const host2 = await phone(browser);
  const guest = await phone(browser);
  await mockLegs(host1.page); await mockLegs(host2.page); await mockLegs(guest.page);
  await host1.page.goto("/simple?hb=500");
  await host1.page.getByRole("button", { name: "Create call" }).click();
  await expect.poll(async () => (await state(host1.page)).status, { timeout: 30_000 }).toBe("waiting");
  const busyCode = (await state(host1.page)).code;
  // Host2 tries to register the SAME bc-<code> (prior tab still holds it).
  await host2.page.goto("/simple?hb=500");
  await state(host2.page); // hydration: __simple hook installed
  await host2.page.evaluate((c) =>
    (window as unknown as { __simple: { startWithCode: (r: string, c: string) => Promise<void> } })
      .__simple.startWithCode("host", c), busyCode);
  // Recovery: fresh code, waiting (not stuck starting), panel updated.
  await expect.poll(async () => (await state(host2.page)).code, { timeout: 30_000 }).not.toBe(busyCode);
  await expect.poll(async () => (await state(host2.page)).status, { timeout: 30_000 }).toBe("waiting");
  const fresh = (await state(host2.page)).code;
  expect(fresh).toMatch(/^[A-Z2-9]{6}$/);
  await expect(host2.page.getByTestId("share-code")).toHaveText(fresh);
  const link = await host2.page.getByTestId("share-link").inputValue();
  expect(link).toContain(`code=${fresh}`);
  await expect(host2.page.getByTestId("code-recovered")).toContainText("was busy");
  await host2.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-host-waiting.png") });
  // Guest joins via the UPDATED link and the call works.
  await guest.page.goto(`${link}&hb=500`);
  await guest.page.getByRole("button", { name: "Join call" }).click();
  await expect.poll(async () => (await state(host2.page)).status, { timeout: 30_000 }).toBe("connected");
  await expect.poll(async () => (await state(guest.page)).status, { timeout: 30_000 }).toBe("connected");
  await inject(host2.page, "Hello, how are you?");
  await expect(guest.page.getByLabel("Them")).toContainText("నమస్కారం, మీరు ఎలా ఉన్నారు?");
  await host1.ctx.close(); await host2.ctx.close(); await guest.ctx.close();
});

test("r4 stale-conn close does not reconnect-loop: guest redial replaces conns, clauses still flow", async ({ browser }) => {
  const { host, guest } = await joinPair(browser);
  const before = (await state(guest.page)).counters.reconnects;
  // Real redial while connected: new data+media replace old, old
  // close/error events fire stale and must be ignored.
  await guest.page.evaluate(() =>
    (window as unknown as { __simple: { redialForTest: () => void } }).__simple.redialForTest());
  await expect.poll(async () => (await state(guest.page)).status, { timeout: 30_000 }).toBe("connected");
  await guest.page.waitForTimeout(4_000); // stale events + heartbeat window
  // Host may transiently sit in waiting if the old conn's close
  // beats the new conn's offer; it must converge to connected.
  await expect.poll(async () => (await state(host.page)).status, { timeout: 30_000 }).toBe("connected");
  await expect.poll(async () => (await state(guest.page)).status, { timeout: 30_000 }).toBe("connected");
  const gs = await state(guest.page);
  expect(gs.counters.reconnects).toBe(before); // guest stale closes ignored, no loop
  await inject(host.page, "After the drop");
  await expect(guest.page.getByLabel("Them")).toContainText("డ్రాప్ తర్వాత");
  await guest.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-stale-redial.png") });
  await host.ctx.close(); await guest.ctx.close();
});

test("r4 double-tap Create: start guard keeps one code/panel", async ({ browser }) => {
  const host = await phone(browser);
  await mockLegs(host.page);
  await host.page.goto("/simple?hb=500");
  await expect(host.page.getByText("simple-4lang-r4")).toBeVisible();
  await host.page.screenshot({ path: join(SHOT_DIR, "uat-simple-r4-home.png") });
  // Two synchronous clicks in one task = double-tap before re-render.
  await host.page.evaluate(() => {
    const btn = document.querySelector('[data-testid="create-call"]') as HTMLButtonElement;
    btn.click(); btn.click();
  });
  await expect.poll(async () => (await state(host.page)).status, { timeout: 30_000 }).toBe("waiting");
  const code = (await state(host.page)).code;
  await host.page.waitForTimeout(2_000);
  expect((await state(host.page)).code).toBe(code);
  await expect(host.page.getByTestId("share-code")).toHaveText(code);
  await host.ctx.close();
});
