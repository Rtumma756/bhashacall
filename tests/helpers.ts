import type { Page } from "@playwright/test";

/** The page's test hook — the live state the suite reads. */
export type Hook = {
  screen: string;
  callState: string;
  liveState: string;
  liveFailed: string | null;
  // Dec 5: every input engine is dead (chain-exhausted) — null
  // while any engine is up. V5 Phase 3 (D3): this is now a
  // DERIVED mirror only (non-null iff some peer is
  // `failed-open`), written exclusively by the single per-peer
  // setter — never set directly by any engine.
  chainDead: "service-unavailable" | "unsupported" | "exhausted" | null;
  chainDeadStep: "transcribe" | "translate" | null;
  // V5 Phase 3: the V5 engine state the suite reads for the
  // D1/D2/D3/S1/S2/S3 gates (stubbed legs). `translationStates`
  // is the per-peer §7.5 authority; `ledger` is per-peer
  // outcome-ledger snapshots; `turnRecords` are the engine's
  // segmentation records with their terminal outcomes.
  v5: {
    engineFlag: "v4" | "v5";
    translationStates: Record<
      string,
      { state: string; cause: string | null; failedAt: number | null; engine: string | null }
    >;
    modeApplied: {
      mode: string;
      speakTranslation: boolean;
      remoteInputAllowed: boolean;
      uninterruptiblePlayback: boolean;
      micHeld: boolean;
      readBackOk: boolean;
    } | null;
    queueDepth: number;
    shedCount: number;
    oldestTurnAgeMs: number;
    stageWaits: Record<string, { sttMs: number | null; ttsMs: number | null }>;
    ledger: Record<
      string,
      {
        consecutiveWeight: number;
        consecutiveDrops: number;
        delivered: number;
        deliveredOriginalOnly: number;
        dropped: number;
        byReason: Record<string, number>;
        budgetExhausted: boolean;
        entries: Array<{ outcome: string }>;
      } | null
    >;
    turnRecords: Array<{ peerId: string; turnId: string; outcome: string | null; lifecycle: string }>;
    rescueWastedPosts: number;
    liveExhausted: boolean;
    reProbeInSec: number;
  };
  // Dec 5: this browser profile's stable device id.
  deviceId: string;
  voiceMode: string;
  role: string | null;
  roomCode: string;
  error: string;
  mediaFlowing: boolean;
  mediaIce: string;
  micTrackId: string | null;
  peerCount: number;
  hostId: string | null;
  myPeerId: string | null;
  iceServers: Array<{ urls?: string | string[] }>;
  participants: Array<{ id: string; isMe: boolean; isHost: boolean; speaking: boolean; lang: string | null; isAway: boolean; hasAudio: boolean; awayKind: "away" | "no-audio" | null; name: string | null; displayName: string; initials: string; color: string; muted: boolean }>;
  muted: boolean;
  myName: string;
  myLang: string;
  myLangCode: string;
  theirLangCode: string;
  hostNotice: string | null;
  peerNotice: string | null;
  conference: {
    participants: Array<{ id: string; lang: string | null; langCode?: string | null; name?: string | null; muted?: boolean; isHost?: boolean }>;
    routing: Record<string, { action: string; designatedId: string | null; targetLang: string | null }>;
    plans: Record<string, { targetLangs: string[]; designated: Record<string, string>; originalListeners: string[]; fanoutListeners: string[] }>;
    fanout: { translated: number; byTarget: Record<string, number>; duplicatesRefused: number; received: number };
    latency: Record<string, { count: number; p50: number; p95: number; max: number; dropped: number }>;
    takeoverSpeakers: string[];
    peerLastSeen: Record<string, number>;
    voiceQueueSize: number;
    voiceQueueOrder: string[];
  };
  injectProfile: (msg: { type: "profile"; from: string; lang: string; name?: string; muted?: boolean; at: number }) => void;
  injectHostControl: (msg: { type: "host-control"; action: string; from: string; target?: string; at: number }, connectionSenderId?: string) => void;
  peers: Array<{
    id: string;
    deviceId: string | null;
    maxQueueWaitMs: number | null;
    queuedTurnsMax: number;
    liveState: string;
    // V4 (Dec 8): the live STT leg on this peer's V4 session.
    v4SttLeg: "live" | "live-chunk" | "openrouter" | "groq-whisper" | null;
    translatorKind: string | null;
  }>;
  // Dec 3: the roster version the last applied roster carried.
  rosterVersion: number;
  translatedCaption: string;
  transcriptTurns: Array<{ peerId: string; heard?: string; heardFinal?: boolean; translated?: string; final?: boolean }>;
  // V4 (Dec 8): the feed's visible turns — the page exposes
  // feedTurns at runtime; the type was missing until now.
  feedTurns: Array<{ peerId: string; heard?: string; heardFinal?: boolean; translated?: string; final?: boolean }>;
  // Dec 4 swipe-down fix: whether a restore card is showing, for
  // which room/role, and where it came from ("session" | "local" |
  // "url" — the URL source is the Move-to-Safari host restore).
  restoreSession: boolean;
  restoreRoom: string | null;
  restoreRole: string | null;
  restoreSource: string | null;
  // Dec 5 round 4: the mode's switch stamp, and whether a rejoin
  // is retrying its peer registration.
  modeStamp: number;
  rejoining: boolean;
  translatorKinds: Record<string, string | null>;
  // Dec 3 translation fix: engine attempts in start order, and
  // the injectTurn test seam (FIFO pairing probe).
  engineAttempts: string[];
  primaryEngine: string;
  engineUi: string;
  gemini4: { sessionsStarted: number; sessionsAttempted: number; sessionsFailed: number; rateLimited: number; goAways: number; resumptions: number; heldInputLostMs: number; heldInputRescuedMs: number; totalTokensReported: number | null; observedTokensPerMinute: number | null; latency: Record<string, { p50: number; p95: number; count: number; dropped: number }> };
  injectTurn: (peerId: string, patch: { heard?: string; heardFinal?: boolean; translated?: string; translatedFinal?: boolean }) => void;
  // Dec 4 lag rescue: run the shared rescue for one peer (the
  // watchdog and session-end catch-up use the same path).
  rescueTurns: (peerId: string) => Promise<void>;
  modePending: boolean;
  // Dec 5 round 3: whether the current mode came from the host.
  modeFromHost: boolean;
  // Dec 6: the transient fallback-leg notice ("…via Gemini").
  legNotice: string | null;
  injectSpeaking: (from: string, speaking: boolean) => void;
  injectMode: (mode: string) => void;
  injectHostMode: (mode: string, at?: number) => void;
  // Dec 5 round 5: simulate receiving a roster from the host.
  injectRoster: (msg: {
    type: "roster";
    v: number;
    peers: Array<{ id: string; lang: string | null }>;
    mode?: string;
    modeAt?: number;
    host?: string;
  }) => void;
  // Dec 9 P2: turn sync — the last send attempt (recorded even
  // when the channel is down) and the receive-path seam.
  turnSyncSends: {
    count: number;
    last: {
      type: "turn-sync";
      from: string;
      speaker: string;
      turnId: string;
      heard?: string;
      heardFinal?: boolean;
      translated?: string;
      translatedFinal?: boolean;
      detectedLang?: string | null;
      turnRms?: number;
      sameLanguage?: boolean;
      at: number;
    } | null;
    lastSent: boolean;
    sent: Array<{
      type: "turn-sync";
      from: string;
      speaker: string;
      turnId: string;
      heard?: string;
      heardFinal?: boolean;
      translated?: string;
      translatedFinal?: boolean;
      detectedLang?: string | null;
      turnRms?: number;
      sameLanguage?: boolean;
      at: number;
    }>;
  };
  injectTurnSync: (msg: {
    type: "turn-sync";
    from: string;
    speaker: string;
    turnId: string;
    heard?: string;
    heardFinal?: boolean;
    translated?: string;
    translatedFinal?: boolean;
    detectedLang?: string | null;
    turnRms?: number;
    sameLanguage?: boolean;
    fanout?: boolean;
    takeover?: boolean;
    targetLang?: string;
    sourceLang?: string | null;
    at: number;
  }, connectionSenderId?: string) => void;
  injectBackgrounded: (from: string) => void;
  injectReturned: (from: string) => void;
  injectLeaving: (from: string) => void;
  injectBye: (from: string, endForAll?: boolean) => void;
  // Dec 5 round 3: simulate the host's "replaced" message.
  injectReplaced: () => void;
  injectFull: () => void;
};

export async function hook(page: Page): Promise<Hook> {
  return (await page.evaluate(() => (window as unknown as { __BHASHACALL__?: unknown }).__BHASHACALL__)) as Hook;
}

export async function waitForHook(
  page: Page,
  pred: (h: Hook) => boolean,
  timeoutMs = 15_000,
): Promise<Hook> {
  const start = Date.now();
  let last: Hook | null = null;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await hook(page);
      if (last && pred(last)) return last;
    } catch {
      /* hook not mounted yet */
    }
    await page.waitForTimeout(250);
  }
  throw new Error(`hook condition not met in ${timeoutMs}ms; last=${JSON.stringify(last)}`);
}

/** Host creates a room (Telugu — the hero default is English
 * since the Dec 12 redesign, so pick Telugu in the Your Language
 * dropdown first) and lands on the waiting screen. Returns the
 * 6-letter room code. */
export async function createRoom(page: Page): Promise<string> {
  await page.goto("/");
  await page.getByTestId("your-lang-btn").click();
  await page.getByTestId("lang-te").click();
  await page.getByTestId("create-btn").click();
  await page.getByTestId("room-code").waitFor({ timeout: 15_000 });
  const code = ((await page.getByTestId("room-code").textContent()) ?? "").trim().toLowerCase();
  if (!code) throw new Error("no room code on the waiting screen");
  return code;
}

/** Joiner opens the invite link, picks a language, and lands on
 * the calling screen with the media connected and the mic live.
 * (The screen flips to "calling" as soon as the join starts, so
 * the wait is for connected + mic — that is what a join means.) */
export async function joinRoom(page: Page, code: string, lang = "en"): Promise<void> {
  await page.goto(`/?room=${code}&hostLang=te`);
  await page.getByTestId("joiner-question").waitFor({ timeout: 15_000 });
  await page.getByTestId(`joiner-lang-${lang}`).click();
  await waitForHook(
    page,
    (h) => h.screen === "calling" && h.callState === "connected" && h.micTrackId !== null,
    30_000,
  );
}

/** Two pages in one call: host (te) + joiner (en), both on the
 * calling screen. Returns [host, joiner]. */
export async function twoPageCall(
  browser: import("@playwright/test").Browser,
): Promise<[Page, Page]> {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const host = await ctxA.newPage();
  const joiner = await ctxB.newPage();
  const code = await createRoom(host);
  await joinRoom(joiner, code, "en");
  // Both sides connected (media flowing on the host proves the
  // peer connection is up, not just the screens).
  await waitForHook(host, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  await waitForHook(joiner, (h) => h.peerCount >= 2 && h.callState === "connected", 30_000);
  return [host, joiner];
}

/** The one-time earphone modal fires on the first entry into a
 * translation mode (fresh localStorage per test) and blocks
 * clicks until dismissed. Call after any mode switch that can
 * open it; a no-op when it never appeared. */
export async function dismissEarphone(page: Page): Promise<void> {
  // Dec 10 (phone-test-3 regression fix): the earphone modal is a
  // one-time nudge, but clearing it was flaky in two ways. (1)
  // The "Got it" button unmounts its own modal on click, so a
  // plain click can time out on actionability even though the
  // tap lands — force-click it instead, and confirm the modal
  // is actually hidden. (2) The modal can RENDER LATE: the
  // useEffect that opens it runs after the mode-switch commit,
  // and a slow switch (roster via return-call, D1 applicator
  // restarts) can delay the render past a single isVisible
  // check — so wait up to 5 s for it to appear before
  // concluding there is nothing to dismiss. A modal left open
  // blocks every later click on the page.
  const modal = page.getByTestId("earphone-nudge-modal");
  const deadline = Date.now() + 10_000;
  // Wait for the modal to appear (up to 5 s).
  let visible = false;
  const appearDeadline = Date.now() + 5000;
  while (Date.now() < appearDeadline) {
    try {
      visible = await modal.isVisible();
    } catch {
      visible = false;
    }
    if (visible) break;
    await page.waitForTimeout(250);
  }
  if (!visible) return;
  // Dismiss it and confirm it is hidden; retry while time remains.
  // The force-click timeout is 10 s, not 2 s: the main thread can
  // be saturated for seconds after a mode switch (translator
  // restarts + the hologram render loop on software WebGL), and
  // a 2 s timeout aborts the click before it lands — measured
  // 3.6 s for a force-click on "Got it" in the 1t flow.
  while (Date.now() < deadline) {
    try {
      await page.getByRole("button", { name: "Got it" }).click({ force: true, timeout: 10000 });
    } catch {
      /* click missed a re-render — re-poll */
    }
    try {
      await modal.waitFor({ state: "hidden", timeout: 2000 });
      return;
    } catch {
      /* still open — loop and retry */
    }
  }
}

/** Read a repo file from the test (source-level assertions — the
 * instruction must be present in every translation path, the
 * default must stay Call only, the free rule must hold). */
export async function readRepoFile(rel: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  return readFile(join(process.cwd(), rel), "utf-8");
}

/** Extract every digit group from a string (numbers must survive
 * translation intact). A thousands comma is formatting, not a
 * different number — "2,500" is 2500, so digit-commas are
 * stripped first (Dec 6: Groq returned "2,500" for the 2500
 * probe and the split groups ["2","500"] failed a test whose
 * meaning was intact). */
export function digitGroups(s: string): string[] {
  return s.replace(/(\d),(\d)/g, "$1$2").match(/\d+/g) ?? [];
}
