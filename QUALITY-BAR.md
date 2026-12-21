# JusTalk quality bar — the good aspects, kept

This file is the permanent record of what is good about JusTalk and must
never be lost to a new fix. The items are grouped the way the user gave
them: call quality, session, translation. Every item is covered by the
regression suite, and no fix or update ships unless the suite is green.
Last updated: Dec 13, 2026.

## Call quality (never drop)

1. **Quick connect** — when someone opens the app, they connect fast.
   Link joins included: connect + mic ready, quickly.
2. **Good call quality, everywhere** — headphones, wifi, speaker, whatever
   mode; wifi or cellular, whichever network the caller is on.
3. **Calls connect and hold.** Confirmed by his two-phone test Dec 1
   ("The call now gets connected well", "Able to talk"). WiFi calls
   confirmed via Cloudflare TURN relay, Dec 1 evening.
4. **Host-drop resilience** — if the host drops, remaining callers keep
   going and elect a new host (batch 1, live Dec 3).
5. **First-join sync** — both sides sync fast when joining (batch 1).
6. **Groq fallback live** — when Gemini hits quota, Groq takes over
   automatically (key live Dec 3, Production + Preview).
7. **Group calls, max 4.**
8. **Fully free** — no capped free minutes, no paid tiers.

## Session (never drop)

1. **Leaving must not kill the call.** Minimizing the app, or going to
   WhatsApp to share the invite link and coming back, must not drop
   the room or the call. (Reported Dec 3; fix landed Dec 3, suite
   proves the auto-rejoin locally — the real minimize / WhatsApp
   round-trip on his phone is still the proof.)
   **Dec 3 correction — no stray tab:** the first fix's "Share on
   WhatsApp" opened wa.me in a new tab (`window.open`, `_blank`),
   and on the phone the user came back to that blank wa.me tab,
   not the call. Sharing must open NO new tab: native share sheet
   first, clipboard copy as the fallback (Dec 4 — the same-tab
   wa.me navigation that replaced the popup still destroyed the
   call page and stranded the user on a blank page). The suite
   (1b/1c) fails if a popup opens or the page navigates away.
   **Dec 4 correction — the swipe-down report:** the Dec 3 fix
   held for the host, but the call still closed: (a) a JOINER had
   no restore path at all (card + auto-rejoin were host-only), so
   a destroyed joiner page landed on the home screen; (b) without
   Web Share, "Share on WhatsApp" navigated the tab to wa.me —
   the call page was gone; (c) when the sheet is destroyed the
   peer often gets no "backgrounded" signal, so its grace is 30 s
   instead of 3 min — and the other side ends the call while the
   user is away in Muse. Fixes: the joiner restores exactly like
   the host (same-room saved session → auto-rejoin < 5 min,
   restore card < 1 h; suite 1g/1h); the share fallback copies
   the link and stays on the page (suite 1c); a "Move call to
   Safari" path (suite 1j/1k — host link carries &host=1, joiner
   link carries &peer=<id>) — Safari keeps the call running while
   the user switches apps, which no in-app sheet can do: the
   sheet is destroyed on swipe-down, so "survives" means
   hold-the-seat + auto-rejoin, never uninterrupted audio in a
   dead webview. The ended call strips the room from the URL, so
   a reload after End is a fresh visit (suite 1e).
   **Disconnect rule (Dec 3, user-set):** the call disconnects ONLY
   on an explicit end (End / Cancel) or when the app is closed —
   NEVER on swipe-down, backgrounding, or a WhatsApp round-trip.
   A teardown-on-unmount effect that cleared the saved session
   (swipe-down cancelled the call outright) was removed; the
   suite (1d/1e/1f) pins both halves: a destroyed page reopens
   into the same room, an explicit End leaves nothing to restore,
   and pagehide never cancels. Platform limit, stated plainly: a
   web page cannot keep audio alive after its webview is
   destroyed — the seamless rejoin is what "survives" means here.
2. **Reload restore** — the call survives a reload. The suite skips
   this in the VM by design: the joiner's recovery re-dial needs a
   real media transport's death signal, which the VM's phantom
   media path never produces (Dec 3 probe). Two-phone proof:
   reload the host mid-call; the call must resume on both sides
   within ~15 s.
3. **Mode sync** — the host's mode wins, guests adopt it, no divergence.
4. **Host sees who is talking** — speaking indicator, live caption and
   feed update on the host's screen for remote peers.
   (Reported Dec 3; fix landed Dec 3 — ring + badge on the talker's
   tile and "Listening to …" caption proven locally through the
   same handler the wire uses. The real audio→signal path is his
   phone test.)
5. **Default mode is Call only** (user-confirmed Nov 30, reverted Dec 3).
   A first-time caller starts on plain voice.
6. **Batch 2 UX** — mode names (Original voice / Read translation /
   Hear translation / Take turns), streaming captions,
   Listening → Translating → Speaking pill, "Show what they said"
   toggle, bold numbers/dates, mobile sticky mode control, SMS +
   native share, earphone modal, offline banner.

## Translation (never drop)

1. **Near-instant text translation** — talking turns into text almost
   near-instant, without missing sense or meaning.
2. **Meaning-based translation, always** — never word-for-word. Meaning
   and essence of what the speaker said, on every path (Live, Groq,
   Web Speech).
3. **Text-only translation quality is the floor** — near-perfect transcript
   including code-mixed Hinglish, translation high for meaning, medium
   for fidelity, numbers intact, nothing hallucinated (Dec 3 review
   finding on a real Hindi↔Telugu call). New fixes must prove no
   regression on the same probe turns before/after.
4. **Translation works on his phone.** Confirmed by his phone test
   Dec 2, 11:48 p.m.
5. **Meaning and essence** — his Dec 2 bar: clear, non-choppy; maintains
   the meaning and essence of the speaker's language; flow as real-time
   as possible; for ALL callers, not just the host.
6. **Voice pick is quick** — picking/changing the spoken-translation
   voice applies fast, no lag. Within a language the pick prefers
   a natural-sounding voice ("Natural" / "Neural" / "Enhanced" /
   Google) over the first (legacy) match — the translated
   voice-over must not sound robotic when a natural voice is on
   the phone. (Dec 4; proven by the voice-warmup unit test.)
7. **TTS is clean** — Dec 3 review: peak −1.3 dBFS, RMS −16 dB, nothing
   hallucinated. Orpheus voice "autumn" is Groq's documented
   default (Dec 4 check — "tara" is not a Groq Orpheus voice and
   400s); the Live voice-over is the model's default voice.
8. **Any language in, the listener's language out** — the speaker may
   speak any language, or mix languages mid-sentence, whatever
   language they picked; the translation always goes into the OTHER
   person's chosen language. The spoken language is auto-detected
   per turn (Groq Whisper + gpt-oss, Live follows the speaker) —
   never pinned to the declared language. (Dec 3 live call:
   translation lagged on Telugu / Hindi / code-mixed speech,
   including Hindi spoken in Telugu script; the pinned declared
   language made Whisper transcribe garbage and the turn come
   back empty.)
9. **Whole sentences, with context** — a turn translates as a complete
   sentence, as soon as its meaning is clear — never a fragment or
   a guess; the last two turns travel as context so a fragment
   resolves against the conversation instead of being guessed
   from the fragment alone. (Dec 3, his words: "take the context
   and sentence along with the meaning", "not jumbled", "understand
   the nuances". A 15 s turn cap replaces the old 10 s — a long
   sentence was cut mid-thought.)
10. **Lagged turns pair with their own original** — a translation
    that arrives late attaches to the turn it belongs to (FIFO per
    peer), never to the turn that happened after it; the live
    caption mirrors the turn the patch touched. (Dec 3 live call:
    40 of 44 turns lagged; the old latest-open-turn rule paired
    every lagged turn with the NEXT turn's original — the "jumbled"
    feed. The fix is in lib/transcript-turns.ts, proven by the
    unit tests + the local suite's injectTurn probe.)
11. **Text only runs the Groq TEXT pipeline first** — Live speaks its
    translation in real time (AUDIO is its only modality) and the
    text only finalises when the speech ends: p50 13 s, p95 32 s
    in the Dec 3 call, 40 of 44 turns lagged, even though the
    session never failed. Text can never be instant through a
    voice that speaks in real time, and the audio is thrown away
    in Text only anyway. So Text only translates whole sentences
    via Groq (Whisper + gpt-oss, ~1 s) and falls back to Web
    Speech — never to Live-as-text. The spoken modes (Translated
    / Moderated) keep Live primary, Groq as the fallback. The
    suite (local 1b) proves which engine starts first per mode.
    (Dec 5: the text route has a second layer inside it — when
    Groq fails, OpenRouter ERNIE 5.5 Flash takes the turn
    instead (lib/translate-chain.ts; phase-2 verified 6/6 clean
    live, max_tokens 1000, output-only prompt). The chain is
    Groq → ERNIE → Web Speech; the route answers { translated,
    via } so the caller can see which engine served the turn.
    The ERNIE layer is dormant until OPENROUTER_API_KEY is set
    on the project — without it the Groq failure passes straight
    through, exactly as before. Stubbed chain-order tests:
    tests/unit/translate-chain.test.mjs; wiring pinned by local
    1g; live test 10 asserts the deployed route reports `via`.
    A live 429 after the single retry reports inconclusive,
    never red.)
12. **Stalled Live turns are rescued in-call (lag watchdog)** — a
    heard-final turn with no translation after 6 s is translated
    through Groq while the Live session is STILL UP: no teardown,
    no restart gap, no user-visible break. First-wins claim, so
    the watchdog and the session-end catch-up never translate the
    same turn twice; the last two turns travel as context; only
    complete (heard-final) sentences are rescued, and staleness
    is measured from the heard-final, not from turn creation (a
    long sentence is never rescued while it is still being
    spoken). (Dec 4 call: Live transcribed for ~175 s without
    ever completing a turn — 19 heard / 12 translated, 7 missed,
    latencies 69–175 s. The stall watchdog never fired because
    ANY server message, including a transcription, reset it; the
    fallback never engaged because the session never failed.
    The rescue bounds every turn to ~6 s + Groq time.)
13. **No repeats** — a translated-final whose text was already
    delivered for DIFFERENT heard text is a late re-delivery, not
    a new translation: it is dropped, never paired onto the next
    open turn. A genuine repeat of the same sentence (same heard
    text) is kept. (Dec 4 log: "Say something." ×2, "Mom, what
    are you doing?" ×2, translations landing on wrong turns.)
14. **A voice-over never waits forever** — a queued voice-over
    plays after 5 s at a pause (the polite cap; in 1:1 it still
    waits for MY side to be quiet) and after 10 s no matter what
    (the absolute ceiling). The ceiling exists because the polite
    cap never fires in a two-phones-in-one-room test: the local
    mic hears the other phone's speaker, so "my side quiet"
    never happens. (Dec 4 call: voice-over delays 53–185 s.)
    Both caps are set at session start, not only on mode switch,
    so a session started after the mode is set (a joiner) gets
    them from birth.
15. **The app's own voice-over never re-enters the pipeline** —
    while ANY voice-over plays on this phone (Live model audio,
    Groq Orpheus / speechSynthesis, a peer-side Web Speech
    voice-over, or a Repeat), the local mic track is held at the
    source; it re-opens 150 ms after the last voice-over ends.
    Covers Translated-only and Moderated. (Dec 4 feedback loop:
    the translated voice was picked up by the mic and translated
    again, then again on the other side.)
    **SUPERSEDED Dec 13, 2026 by #58** — the mic hold deleted
    host Telugu spoken during/overlapping the translated
    voice-over (Dec 13 phone test: "not picking host talking in
    Telugu"). Voice-over NEVER holds the local mic now; echo is
    handled by mic echoCancellation, the receiver session's
    input handling, bleed/dedup guards and
    `echoTargetLanguage:false`. Kept here as history — where
    #15 and #58 conflict, #58 governs.
16. **The pill says wait while a translation is in flight** —
    "Translating — please wait…" outranks engine state, in the
    spoken modes and Text only: the speaker waits for the
    in-flight translation to finish before speaking, so nobody
    talks over it.
17. **Seamless engine switching (standing rule, Dec 4)** — when
    Live falters, the switch to Groq (then Web Speech) drops no
    turns and shows no break: the turn store is engine-agnostic,
    the lag watchdog rescues stalled turns without tearing Live
    down, first-wins dedupe makes late engine finals harmless,
    and the fallback chain still advances on a real failure.
    This is the durable pattern for every new build, not just
    JusTalk: a clean engine-switch that never drops turns.
18. **A turn closes on turnComplete in EVERY mode (Dec 5)** —
    turnComplete is the completion signal: the model finished
    generating, so its full text is on screen. A turn whose
    output transcription never carries `finished` must not sit
    open forever with interim text — counted heard, never counted
    translated, its voice-over still playing. (Dec 5 call: 5
    heard / 2 translated / 4 played.) The close is guarded by
    turnTextFinal so a turn already closed on its flag is never
    double-closed.
19. **The lag rescue finishes stale interim translations (Dec 5)**
    — a turn whose translated side already carries interim text
    is still rescuable; only a FINAL translation closes a turn.
    The rescue re-checks the live turn BY ID after its fetch
    returns (the turn may have closed via Live meanwhile), so the
    result never lands on the NEXT open turn as a mis-pairing,
    and the fetch is time-boxed to 8 s so a hung route releases
    the claim for a later retry.
20. **One device is one person (Dec 5)** — a stable per-browser
    device id (localStorage, shared across tabs) identifies a
    rejoin: the host replaces the stale roster entry instead of
    counting a second person, whether the rejoin arrives on the
    media-call metadata or the hello. A peer who backgrounded
    the app and never comes back is pruned from the roster after
    the 3-minute grace (the host's heartbeat sweep), and a
    stepped-away peer is badged "Away" on their row with a dimmed
    avatar — never indistinguishable from a joined peer. (Dec 5
    call: 3 people in the roster in a 2-person call; 16
    backgrounded events, 0 removals.)
21. **A resume refused as "already connected" keeps its handle
    (Dec 5)** — 1008 "session is already connected to an existing
    client" is a transient collision (the server has not reaped
    the dead socket yet), NOT a dead handle: the reconnect loop
    retries the resume after its backoff. Only "not found /
    expired" drops the handle and goes fresh. (Dec 5 call: 1006
    → resume 1008 "already connected" → handle dropped.)
22. **A dead chain says so in plain words (Dec 5)** — when every
    input engine is dead (Groq failed 3x AND Web Speech refused),
    the mode shows a visible card with the cause ("this browser's
    speech service isn't available", "this browser has no speech
    recognition", or "every translation service failed") and a
    Retry that restarts the whole chain; the pill reads
    "Translation off — tap Retry", and the Listening pill names
    the engine in use ("Listening via Live / Groq / Web Speech").
    A mode must never go silently dead. (Dec 5 call: both
    Hear-only and Take-turns stopped picking up with nothing on
    screen.) "service-not-allowed" fails fast as
    "service-unavailable" instead of burning the 3-error budget
    on a deterministic refusal.
23. **A mic-less side can still join, and the host still leaves
    "Waiting…" (Dec 5 UAT)** — PeerJS needs a stream object to
    call, but an empty stream (no tracks) is enough: the joiner
    always places its media call and the host always dials,
    with the mic requested first and the mic-missing banner
    shown on denial. The host leaves "Waiting…" the moment the
    first peer is admitted to the roster — the screen flip is
    not gated on the first media stream, which may never arrive
    when both mics are blocked. The timer still starts on the
    first stream (media proof), and the call state stays
    "connecting" (never fake-connected) until audio flows.
    (Dec 5 UAT: host stuck on "Waiting…" 10+ s in two rooms,
    joiner at 00:00, no error anywhere.)
24. **A vanished host ends the lone joiner's call — no ghost
    roster (Dec 5 UAT)** — the roster heartbeat / silence
    watchdog runs on the call screen in any call state (not
    only "connected"), so a host that never connected still gets
    watched. A 1:1 joiner whose host goes silent ends the call
    with the honest "didn't come back" message instead of
    keeping the closed host as "stepped away" forever. A
    backgrounded host keeps its 3-minute grace before any
    handover or end — a minimise must not kill the call at 15 s.
    (Dec 5 UAT: host tab closed, joiner still 2/4 after 40+ s.)
25. **"Read translation" IS the Text-only mode (Dec 5 UAT)** —
    it renders SPOKEN words as text; typing was never a feature
    and there is no chat/message input anywhere in the app. The
    only text input is the 6-letter room-code join box. An empty
    feed in Read translation means no speech reached the
    engines (e.g. mic blocked), not a missing input.
26. **A departed peer is a silent host, never a relay failure
    (Dec 5 re-test)** — the pre-connect ICE effect ends a
    never-connected call with the relay error ONLY for a genuine
    transport failure. PeerJS's typed error classifies the close:
    "negotiation-failed" means ICE itself failed; a close with no
    preceding negotiation-failed means the far side went away
    (tab close / LEAVE). When the primary peer stepped away
    (backgrounded message) or closed clean — and a roster was
    heard, so the lone-host watchdog is armed — the ICE effect
    yields and the watchdog ends the lone joiner's call with the
    honest "didn't come back" message. The 1:1 never-connected
    media-error handler no longer ends the call on the spot (the
    close that follows classifies it). The relay message still
    fires for a genuine failure (peer present, ICE failed, no
    pair). (Dec 5 re-test: host tab closed, joiner's call ended
    with "no relay answered" instead of "didn't come back".)
27. **The host's mode wins at join — even with a zero stamp
    (Dec 5 re-test)** — the room's mode is shared, and a joiner
    adopts the host's mode on join (P0-1). Teardown resets the
    mode stamp to 0 while the mode itself persists across calls
    in the tab, so a roster carrying modeAt 0 is a valid mode to
    adopt, not an absent one. A stamped local switch is still
    protected from a stamp-less roster — the guard now lives in
    the roster path itself (a roster only adopts when its stamp
    is at least the local one), not in applyModeMessage. (Dec 5
    re-test: host tab opened room 2 with Take turns already
    selected, joiner stayed on Original voice.)
28. **The Listening pill names the live engine (Dec 5 re-test)**
    — once a session is listening, the pill reads "Listening via
    Live / Groq / Web Speech" (and the translation label
    "Translation live via …"), derived from the peer records (a
    live Live session wins, else Groq, else speaker-side Web
    Speech). **Dec 5 round 5 correction — "Starting
    translation…" is only honest while a session is actually
    starting:** a session object exists in connecting state, or
    a live remote stream exists for one to start from. A call
    with neither — both mics blocked, no stream, no session —
    reads "Translation off", not "Starting translation…". The
    old rule (liveState "connecting" ⇒ "Starting…") lied: the
    aggregate reports "connecting" when there are no sessions at
    all, so the pill claimed a start that never began and
    survived every mode switch. A callState gate does NOT fix
    it — with both mics blocked callState never leaves
    "connecting" either. Behavioural proof needs a keyed session
    with audio (a real phone); the suite pins the branches in
    source. (Dec 5 re-test: pill read "Starting translation…"
    with no engine name — consistent with audio never
    connecting.)
29. **A peer whose audio never arrived is "waiting for audio",
    not "stepped away" (Dec 5 follow-up)** — the away state
    carries WHY: a backgrounded peer WITH a live audio track
    reads "stepped away"; a backgrounded peer with no audio at
    all reads "waiting for audio…". The banner, the roster
    badge and the avatar all read that state, so a peer who
    never left is never shown as having left. A "returned"
    message, a fresh hello, media arriving, or a speaking
    signal clears the note at once — and a tab only ever sends
    "backgrounded" after it has actually been visible, so a
    background tab loading behind the current one never flags
    its peer. (Dec 5 UAT: both tabs open, mic blocked, each
    side showed the other as stepped away.)
30. **A host mode switch converges on the joiner at once (Dec
    5 follow-up)** — switching re-broadcasts the roster
    immediately (not just on the 5 s heartbeat), and a mode
    message from the room's host applies even when its stamp
    looks older than the joiner's (the two phones' clocks can
    differ by more than the 1.5 s stale window); the stale-drop
    still guards non-host senders, and a roster tie adopts the
    host's mode. Exactly one mode button ever looks selected.
    (Dec 5 UAT: after the host switched to Take turns, the
    joiner showed both Original voice and Take turns green for
    ~10 s.)
31. **A tab closed for real ends the survivor's call in
    seconds, not minutes (Dec 5 follow-up)** — a visible tab
    going away (close, navigation, reload) sends "leaving" on
    pagehide, and the survivor ends the call after a 10 s
    return-grace with the honest "didn't come back" message,
    never a relay error. A reload's hello (or media, or
    "returned") cancels the grace, so reload-restore survives;
    a minimise/background sends "backgrounded", never
    "leaving", and keeps the 3-minute grace; a hidden tab
    being discarded by the OS, and a page entering the
    back/forward cache, likewise send only "backgrounded". If
    the "leaving" never arrives (crash, killed tab, dead
    channel) the watchdog/grace still ends the call exactly as
    before — 15 s with no signal, 3 minutes with a
    backgrounded signal. (Dec 5 UAT, room F67W9W: host tab
    closed, joiner's call ended honestly but only after
    121–151 s.)
32. **Join-time mode convergence is immediate, not
    heartbeat-only (Dec 5 round 3)** — the admission reply (a
    return call carrying the roster + the host's mode) is no
    longer gated on a live mic stream: it uses the empty-stream
    fallback, so a joiner adopts the host's mode at join even
    with the mic blocked on both sides, and the "Syncing the
    room's mode…" note clears at once instead of lingering
    until the 5 s heartbeat. (Dec 5 UAT, room 4YX4YH: the room
    started with the host on Hear translation and the joiner on
    Original voice.)
33. **A stale roster never rewinds a newer host mode switch
    (Dec 5 round 3)** — the mode's authorship is tracked
    (host-authored vs local tap): when the current mode came
    from the host, only a roster at least as new as that host
    mode may move it, so exactly one mode button ever looks
    selected at every sampled moment; a newer roster still
    converges, and a locally-tapped mode keeps the old
    first-30-s host-wins rule and stamp comparison. A mode
    switch is also a new roster snapshot: the host bumps the
    roster version on a switch, or the broadcast carries the
    same version as the admission roster and the receiver's
    version guard drops it as stale — which defeated the
    roster backstop entirely for a data-down peer (the mode
    message stayed pending and the 5 s heartbeat carried the
    same stale version, so the peer never learned the switch).
    (Dec 5 UAT, room 4YX4YH: after the host switched to Take
    turns, the joiner showed two green buttons for ~8 s.)
34. **A new tab rejoins as the SAME participant, never an
    extra guest (Dec 5 round 3)** — the unavailable-id retry
    mints a FRESH id (the old registration is still held by
    the live tab) while keeping the original peer id as the
    recall identity (recallFrom, a separate argument), so the
    re-call still carries recall:true, and the same-device
    dedupe has no self-id guard: peersRef never holds my own
    id, so a device-id match is always a remote peer, and tabs
    sharing one browser profile share one device id. (An
    earlier version of this fix passed the old id through as
    the new id — that kept the recall flag but reused the
    taken id, so the retry failed outright in production; the
    VM run only "passed" it because the old registration had
    dropped, leaving both tabs on one peer id.) The
    auto-rejoin itself is unchanged — the destroyed-page
    contract (items 1d/1g) requires a replacement tab to
    rejoin with no tap, so the fix is dedupe, not suppression.
    (Dec 5 UAT, room 5YGAW7: a new tab auto-rejoined as
    "Guest 2 — Telugu", roster 2→3.)
35. **A replaced tab ends quietly (Dec 5 round 3)** — when the
    host moves a roster slot to a same-profile rejoin, it first
    sends "replaced" on the old data connection; the replaced
    tab ends with "This call moved to another tab.", sends no
    bye (a bye would end the host's 1:1 call — the slot is
    still live, just under the new tab now), and does not
    recover or re-dial. If the channel is down, the signal
    also rides the media path (a short return call carrying
    {replaced:true}); the receiver's return-call branch ends
    quietly on it, exactly like the data-channel message.
    Safe for a flap recall: the old peer object was destroyed
    when the tab re-registered, so the return call can only
    land on a genuinely separate live tab. If neither path
    lands, the recall/redial budgets bound the swap fight and
    the roster never grows. (Dec 5 UAT: same class as the Dec 5
    "3 people shown when only 2 joined".)
36. **Mode persists across a host reload (Dec 5 round 4)** —
    the mode + modeAt are saved to storage on every switch
    while in a call and restored on load; the peer ids ride
    along too (re-saved on membership change), so a rejoining
    host can dial them back; a rejoining host carries its
    persisted mode into the room via the admission roster (the
    stamp survives the rejoin's own teardown, which otherwise
    zeroes it), and the joiner adopts it at join. (Dec 5 UAT,
    room TFBKE7: host set Hear translation in-call, reloaded,
    and reverted to Original voice; the joiner showed Original
    voice + "Syncing the room's mode…" and never adopted Hear
    translation.)
37. **A reload-restore rejoins in-call and the card never
    strands the user (Dec 5 round 4)** — a rejoin's peer
    registration retries on the backoff (~12 s) instead of one
    2.5 s retry; "That room code is busy" never fires for a
    rejoin of your own live room; the interrupted-call card
    persists — re-saved across retries, restored on give-up
    with the plain-words reason — for one tap to try again;
    the rejoining host dials its saved peers back (the joiner
    cannot re-dial: its media conn may not have closed yet —
    ICE takes seconds to notice a dead remote — and the 10 s
    leaving grace fires first), and media arriving cancels the
    grace, so the call is back inside the grace; the guest
    also re-dials on the 1.5 s redial loop while the grace is
    armed, and the recall works mic-less (empty-stream
    fallback). (Dec 5 UAT, room TFBKE7: the reloaded host
    landed in the lobby while the guest got "didn't come back"
    within ~5–10 s; one reload also showed "That room code is
    busy" and the card vanished.)
38. **The mode-button fill follows the pressed state in the
    same frame (Dec 5 round 4, corrected round 5)** — no
    transition on the mode toggle buttons, so the computed fill
    flips in the same style recalc as the class change: exactly
    one button is pressed and exactly one is green at every
    sampled moment. **Round 4's fix was a no-op in production:**
    its selector `.voice-mode-toggle .btn` matched nothing (that
    string is only a data-testid; the container class is
    `voice-mode-sticky`), so the rule never applied — and the
    round-4 test passed only because `waitForHook` poll latency
    exceeded the 150 ms Bootstrap transition. Round 5 fixed the
    selector to `[data-testid="voice-mode-toggle"].btn` and
    rewrote the test (1w) with a MutationObserver true-instant
    sample over the real wire. (Dec 5 UAT: after a remote mode
    switch the fill briefly showed the previous mode while the
    pressed state, banner and description already showed the new
    one.)
39. **The first roster (v=0) converges the joiner at once (Dec
    5 round 5)** — the version guard is `<`, not `<=`: the
    admission roster is v=0 and the joiner's last version is
    also 0, so `<=` dropped it as "stale" and the joiner waited
    for a later, version-bumped roster (the media return call: a
    second, serial ICE setup — the "many seconds" of the Dec 5
    UAT, vs <2 s in the harness). And the mode block runs BEFORE
    the membership guard: the pre-admission roster does not list
    the joiner yet, so a mode behind the membership guard never
    moved it. `handleIncomingCall` also reads `meta.roster`
    from any call from the host (dialPeer puts it in every
    call's metadata), host-caller only. **Round 5 follow-up:**
    the version guard stays AHEAD of the mode block, and the
    mode applies only from a NEWER roster or the FIRST roster
    (v=0, last=0) — never from a same-version re-broadcast (the
    5 s heartbeat). The first version of this fix let
    same-version heartbeats re-apply their mode on every beat,
    which rewound a local tap within 5 s (1q: the joiner tapped
    "text" and the heartbeat put it back on "call" — the
    first-30-s host-wins rule made every beat win). A mode
    change always bumps the version, so a same-version roster
    can only repeat a mode already heard.
    (Dec 5 UAT: a fresh joiner sat on "Original voice" +
    "Syncing the room's mode…" for many seconds before adopting
    the host's Take turns.)
40. **An unreached host is pruned from the roster (Dec 5 round
    5)** — on peer-unavailable before ever connecting, the host
    is dropped from the joiner's roster when no roster was ever
    heard (the seeded [host, me] roster is a guess, and the
    host's registration is gone). Teardown resets lastRosterAt
    to 0 — it never was reset, so a rejoin inherited the old
    timestamp and the prune could never fire. The host's own
    roster restores the entry the moment contact resumes; a
    host that was actually reached is never pruned this way.
    (Dec 5 UAT: after the joiner left and rejoined, the
    rejoined joiner's roster still listed the host even though
    the host was on the "Call ended" screen.)
41. **An empty-room join fails fast (Dec 5 round 5)** — the
    backoff is [1000, 2000, 3000] (~6 s, was [2500, 5000,
    10000] ≈ 17.5 s), the retries RE-DIAL on the same live
    peer instead of destroying and re-registering it (each
    registration costs ~5 s on the free PeerJS cloud — the VM
    probe measured ~33 s end to end with destroy/recreate),
    the roster is not re-seeded per retry (so a prune stands),
    and a 12 s join-budget watchdog ends the join with the same
    honest outcome when the server never sends the 4th
    peer-unavailable (the probe: the 4th re-dial's connections
    are created and then hang — no error, no close, no EXPIRE).
    The retry counter is a ref, not the joinCall parameter —
    the same error handler fires for every re-dial, so the
    parameter would stay 0 and the retries would never end.
    VM: ~19–20 s alone, ~25 s under full-suite load; phone
    (fast registration): ~8 s on the normal loop. The 35 s
    suite bound proves boundedness under load, not a phone
    time. (Dec 5 UAT: rejoining an empty room sat on
    "Still finding the room… (attempt 3 of 3)" for ~15 s.)
42. **Gemini transcribe fallback (Dec 6)** — when Groq Whisper
    fails, the SAME audio is transcribed via Gemini 3.5
    Flash-Lite (`/api/gemini-transcribe`, same contract as
    `/api/groq-transcribe`); both legs failing counts as ONE
    consecutive failure for the turn, with both legs named in
    the diag. Transcribe was a single point of failure: when
    Whisper died, no text was ever produced, so the Groq →
    ERNIE translate chain never ran — a translate-only Gemini
    leg would have been decoration at the end of a dead chain.
    (Dec 6, ~12:23 a.m. outage: Whisper HTTP 502 x9 in three
    clusters, each ending "groq transcribe failed 3x"; Web
    Speech then refused on iOS. Proven by test 1ac + live
    suite test 11.)
    **Model correction, same morning:** the leg was first
    built on gemini-3.8-flash and measured live at 50.7 s
    and 55.0 s for a 1 s tone — it could never rescue a turn.
    That is a known property of 3.8 Flash on the free tier
    (independent Nov 16 test: 1/6 success, 46.9 s to first
    token, 49.4 s total, 2x 503 "high demand", 3x timeout;
    the Flash series reasons before answering and the free
    tier queues behind paid traffic). The leg runs on
    gemini-3.5-flash-lite instead — the same sources agree
    the Lite models answer in ~1 s on the free tier, proven
    by the live probe after the switch.
43. **Gemini translate leg (Dec 6)** — the chain is Groq →
    ERNIE → Gemini Flash-Lite → Web Speech. Gemini is a genuinely
    separate provider (Google) with rate limits separate from
    the Gemini Live call's, so one provider going down no
    longer kills translation. Free tier only: gemini-3.5-flash-lite
    is free of charge on the Gemini API free tier (no billing,
    no card; reported limits ~5 RPM / 250K TPM / 20 RPD, thin
    — so Gemini sits LAST and only fires when both earlier
    legs fail). The key is the Live session's existing
    GEMINI_API_KEY — no new key. A leg with no key is skipped,
    never called with an empty key; the route 503s only when
    NO leg has a key. TRANSLATE_FORCE_GEMINI=1 (UAT only)
    skips Groq + ERNIE so a turn proves via Gemini — off by
    default, never left on outside a UAT window (it burns the
    thin Gemini quota on every turn).
44. **A slow leg times out at 4 s (Dec 6)** — each leg gets
    LEG_TIMEOUT_MS (4 s): a leg that hasn't answered is
    aborted and the chain falls through to the next leg, so a
    slow leg can never stall the whole turn; worst case is
    bounded at 3 legs x 4 s. Groq's proven bar is ~0.5–1 s
    and ERNIE proved 1.2–3.3 s, so 4 s is generous for every
    leg. (Dec 6 live baseline, parent probes 00:58–1:00 a.m.:
    6/6 correct but 3.9–10.7 s per turn via Groq — the two
    ~10 s turns would trip the 6 s lag watchdog, and the
    rescue calls the same route, so without a timeout the
    rescue stalls on the same slow leg. Same-input re-probe
    01:10 a.m.: 0.74–0.96 s, all via Groq — the slowness is
    transient upstream variance, not constant code slowness.
    The timeout bounds it instead of chasing it.)
45. **Raw audio fails open when translation dies (Dec 6)** —
    in Translated-only / Moderated modes the raw voice was
    muted entirely at all times (volume 0 + muted) — one
    clean translated voice by design. When translation died
    there was no voice-over AND the raw was muted: silence.
    Now, when the chain is dead, the raw is unmuted until
    translation recovers ("You're hearing their original
    voice now."). (Dec 6 outage: "translation service not
    available" AND "voice was not going through" — the
    silence was the ducking rule meeting a dead chain, not a
    Live-session failure: the Live session recorded no
    failure in the diag.)
46. **The fallback is said plainly on screen (Dec 6)** — when
    a leg fails, a notice names what failed and what carries
    the turn ("Groq transcription was unavailable —
    transcribing this call via Gemini.",
    "Groq translation was unavailable — translating via
    ERNIE.", "Groq and ERNIE translation was unavailable —
    translating via Gemini."), 8 s, cleared when a Groq leg
    serves again. No more dead "translation service not
    available" with no recovery path. (data-testid
    fallback-leg-note; proven by test 1ac.)
47. **Dec 6 outage, root cause on record** — 12:23 a.m., user
    on Wi-Fi: Groq Whisper HTTP 502 (three clusters of
    three, across two calls) → "groq transcribe failed 3x"
    → Web Speech refused on iOS ("recognition service not
    allowed in this browser") → no text, no translation,
    and the muted-raw rule silenced the voice. Wi-Fi ruled
    out as the cause: a Wi-Fi drop logs a network error
    (fetch throw); the log shows HTTP 502 (fetch resolved
    with a 502 response) and diag POSTs reached Vercel
    throughout. Unresolved: Vercel's runtime logs show NO
    /api/groq-transcribe or /api/groq-translate invocations
    in the outage windows (or in the 00:58–1:00 a.m. probe
    window, where only 2 of 6 probes appear) — either the
    502 was generated at Vercel's edge without invoking the
    function, or the log pipeline drops entries. The Gemini
    leg + the fail-open + the timeout make the call survive
    the next upstream outage either way.
48. **A rejoin lists only the rejoiner — no ghost host (Dec 6)**
    — the joiner's roster starts with ME ONLY; the host appears
    when contact is actually made (roster broadcast / hello /
    media call), never as a seeded guess. A rejoin to an ended
    room used to read "In this call (2/4)" with a ghost host
    until the first peer-unavailable pruned it (Dec 6 UAT, room
    SMF7KK). The round-5 prune stays as defence in depth.
    (Proven by test 1ad.)
49. **The mode pill names the selected mode (Dec 6)** — when a
    translation mode is selected and translation has not failed,
    the pill reads the mode ("Hear translation", "Read
    translation", "Take turns") instead of "Translation off".
    The pill used to report engine state (no session exists
    yet — mic blocked, no remote stream) while the user reads
    it as the mode (Dec 6 UAT). A real failure still says so
    ("Translation off — tap Retry", "Translation paused").
    (Proven by tests 1ae + 1aa.)
50. **A peer's language survives a reload (Dec 6)** — the saved
    session carries each peer's language, and a reload-restore
    seeds the peer records (and roster entries) with it, so the
    roster keeps "Guest — Hindi" from the first sighting instead
    of re-learning it over the wire (Dec 6 UAT: a host reload
    relabelled the guest "Guest 1"). A language learned after
    admission is written into the roster entry too (host-side),
    so the next save carries it. Older sessions (bare peer ids)
    read as unknown language, never as a different one.
    (Proven by test 1af.)
51. **The call timer starts on the first remote stream (Dec 6,
    confirmed, not a defect)** — the timer ticks only once media
    arrives; with both mics blocked and no audio ever flowing
    it correctly stays at 00:00 (Dec 6 UAT). Do not "fix" it
    to tick on connect.
52. **The fallback-leg notice fires in-call (Dec 6, confirmed)**
    — a turn served by ERNIE or Gemini sets the notice ("…via
    ERNIE" / "…via Gemini", data-testid fallback-leg-note, 8 s);
    the Dec 6 UAT did not see it because no leg failed and no
    turn was ever attempted (no audio flowed). Proven in-call
    by test 1ac (stubbed Groq 502 → notice names Gemini).
53. **A no-speech turn is never a turn (Dec 6 UAT, room 6yec32)** — Whisper returns " ." and Gemini "00" for silence/tone/noise; a transcription with no letters is no speech: it is never recorded as a heard turn, never shown in the transcript, never run through the translate chain, and never counted as missed. (Proven by unit tests no-speech + transcript-turns scenarios 11–13, Playwright test 1ag, and live test 12, which pins the tone's answers as letter-less.)
54. **Transcribe legs time out, back off, and cool down (Dec 6 UAT)** — each transcribe leg gets an 8 s hard timeout (a hung fetch used to block the turn chain); after a Groq failure the Gemini leg waits 750 ms; after a Gemini 429 the leg is skipped for 60 s instead of re-429ing (5 RPM free tier). The translate route cools the Gemini leg the same way, but only when the chain names Gemini as the throttled leg (rateLimitedLeg). (Proven by test 1ah — a hung Groq transcribe is abandoned and Gemini rescues the turn — and translate-chain unit checks 10b/22.)
55. **The dead-chain notice names the step that died (Dec 6 UAT)** — "Transcription stopped" when transcribe failed (Groq + Gemini named; ERNIE is a translate leg and never runs there), "Translation stopped" when the translate chain failed. The Dec 6 banner said Translation when the failure was in transcribe and translate never ran. (Proven by updated test 1j, which stubs transcribe 502s and expects "Transcription stopped" + chainDeadStep "transcribe".)
56. **A voice that goes quiet gets a plain-language state (Dec 6 UAT)** — in Original voice / Text only, when remote sound was heard before and has now been absent for 10 s, the call shows "Their voice has gone quiet — they may have stepped away or their app went to the background. The call is still connected." (auto-clears when sound returns; dismissible). The WebKit re-prime kick also fires again in that case (it used to fire only when sound was NEVER heard). The mode-switch mute/duck path itself is verified correct (setVoiceMode → syncRemoteAudioDuck un-mutes and ramps to 1); the Dec 6 silence itself was most likely the guest backgrounding (diag: "backgrounded: peer stepped away" at ~87 s) with the in-app webview suspending mic capture — a platform limit, not a code bug. (Proven by test 1aj.)
57. **The "mic sounds very quiet" suggestion fires only in the AEC gray zone (Dec 6 UAT)** — raw mic level present right now (RMS in (0.003, 0.01], below audibility). Pure silence (RMS ≈ 0) is a listener, not a broken mic — suggesting Take turns to someone quietly listening was a false positive (the Dec 6 call showed it while the user was listening). The gate reads the raw level, not the peak-held mic state (the speaking dot holds "live" for 3 s after the last sound, which let a silent mic read "live" with RMS ≈ 0). The mic re-acquire still runs on silence (bounded, inaudible); only the suggestion is gated. (Proven by test 1ai.)

58. **Overlap speech completes both sides (Dec 13; QA NO SHIP
    d6faf61 restored)** — even if the other person talks over
    me, my STT completes and theirs is picked up too; both
    transcripts are retained with correct attribution. Voice-over
    playback NEVER holds the local mic (the Dec 20 audible-TTS
    hold deleted genuine overlap in normal remote calls and was
    removed; only user mute + Moderated floor hold).
    Finals hold across later turns and
    turn-sync replay; a heard-final landing after the
    translated-final still shows the original. (Proven by unit
    host-telugu-overlap; phone test is final proof.)
59. **Echo never becomes a turn (Dec 13; Dec 20 #69)** — the
    played translation coming
    back through a same-room speakerphone mic is recognised
    against the recently played text (both phones' playback)
    and suppressed before it becomes a row or re-translates;
    genuine speech quoting words, code-mix, and overlapping
    speech are retained whole (proportion thresholds that
    scale with length + in-order contiguity, never shared-word
    matching; QA Dec 13: 3-of-5 and 4-of-5 quoting survive,
    meet/meeting + office/officer never fuzz-match). Played
    text registers at first audio / translated-final /
    play-start on every path (streamed Live, V4 clauses,
    Groq chunks, peer interim sync), idempotently. Layered
    with exact-first AEC
    ladder + applied-settings verification,
    `echoTargetLanguage:false`, bleed/dedup guards, and a
    playback-aware local-speech bar keyed to AUDIBLE playback
    (not generation/queue) that never disables the mic. Echo-suppressed counts ride the diag snapshot.
    (Proven by unit echo-guard; same-room phone test is
    final proof.)

60. **A shown translation never vanishes; quiet speech completes
    (Dec 13 holding round)** — once a speculative translation is
    displayed, the turn promotes to a held final (original +
    translation, synced to the peer) even if the final leg is
    guard-dropped; no guard erases a user-visible row (echo
    force-remove is the only deletion). Capture gates match the
    iOS scale: silence/speech RMS 0.004-0.006 (was 0.02, 3-10x
    above measured quiet Telugu 0.002-0.006), turn energy is
    speech-undiluted, bleed band below quiet speech, AGC on
    every EC rung, float analyser. Deterministic upstream 400
    (mp4 named .webm) is shape-fixed (WAV/filename/415) and the
    leg cooled per-leg — fail fast, never burn the budget
    re-asking. (Proven by unit holding; phone test final proof.)

61. **Host parity + legs never drop the session (Dec 13 parity
    round)** — chunked legs send only self-contained PCM-sliced
    WAV (headerless mid-stream recorder slices were the
    deterministic 400 on every leg after turn 1); deterministic
    leg cooldown persists across engine restart and page reload;
    dead-fallback failures never kill a healthy Live session;
    speech gate is adaptive per device (host rms 0.0015 passes,
    silence never mints a turn); speculative coverage/timing and
    confirm legs are host=guest; a same-language final never
    hides a shown translation; Gemini reconnect uses resumption
    handle + context priming with the client store authoritative;
    WebSpeech is disabled where unsupported. (Proven by unit
    parity; phone test final proof.)

62. **Translation quality: selected-language badge, pure
    target, gender held (Dec 13 Hindi/Gujarati phone test)** —
    a turn's badge is the speaker's SELECTED language, never
    the detected language of a code-mixed opening and never
    the target (Gujarati guest opening in Hindi badged HI);
    top language cards show selection/status only, never a
    duplicate of transcript text; translation renders the
    whole code-mixed utterance in ONLY the target language/
    script; speaker gender/person is preserved from the
    utterance/context, never defaulted masculine (બોલી ->
    बोलती हूँ, not बोलता हूँ); no invented words/names or stray
    trailing tokens (इंदू class stripped deterministically,
    same-script vocatives stand). Source/target per
    participant: speaker selected -> listener selected, with
    "auto" detection anchored by speakerLang. Accent/fast
    speech (Dec 13 7:06 p.m.): every STT leg gets the
    speaker's selected language as a hint (Live candidate
    list selected-first, chunked legs prompt-primed, never
    pinned — code-mix stands), 300 ms onset prefix padding,
    400 ms end-of-turn silence (Dec 20 continuous pickup,
    supersedes 500 ms; dedupe extension-merge rejoins splits
    without swallowing divergent utterances); NS stays off, anti-aliased
    16 kHz capture unchanged. QA round 1 (Dec 13 evening,
    NO-SHIP) added: Gujarati masculine progressive (કરી રહ્યો
    છું — neutral participle must not vote feminine), Hindi
    future आऊँगा/जाऊँगी (independent ऊ) flip, Gujarati habitual
    બોલતો/બોલતી છું flip, live-chunk STT leg actually consumes
    speakerLang (selected-first codes, was bare auto-detect),
    Gemini translate leg speakerLang wired end to end.
    Re-QA round 2 added: emphatic જ forms (કરી રહ્યો જ છું /
    બોલતો જ છું masc, રહી/બોલતી જ છું fem, no-pronoun and past
    — emphatic masculine must never read feminine and flip a
    correct Hindi translation), and Hindi -ता nouns (नेता/
    देवता/कर्ता class) neither vote masculine nor flip to
    नेती, while -ता verbs still vote and flip.
    (Proven by unit translation-quality 16 checks; phone test
    final proof.)

63. **Quota, hallucination, language lock (Dec 16 3-person
    EN<->TE call)** — finals own the shared Groq budget (10 RPM,
    daily RPD 100): speculative capped 2/min/engine 1:1,
    disabled at >=3 participants, shed 60 s device-wide after
    the first 429, aborted by any final; daily-limit 429 cools
    Groq 30 min (server translate + client STT) so finals go
    straight to OpenRouter/Gemini Flash-Lite. OpenRouter null
    content retries once (reasoning excluded) then FAILS as a
    leg — never an empty success that stops the chain; Gemini
    Flash-Lite is in the V4 translate + chunked-STT/confirm
    fallback chain (finals only, free tier). An rms~0/quiet
    single-leg final never stands unconfirmed (speculative-
    shown does not bypass); unconfirmed rms~0 shown rows
    retract + sync-remove, quiet real-energy rows hold
    failed/retry for rescue, never promoted/erased. Server
    no-speech filter on every STT route: silence returns empty
    before any upstream call. Language lock: dominant script
    outside the selected pair (Gujarati on silence in EN<->TE)
    is rejected at ASR candidates (pair + English only), STT
    legs, heard display and translation output; foreign
    minority code-mix stands. Coverage guard on every final
    (incl. Gemini 4): invented/dropped number, negation flip,
    invented entity, transliteration (romanised Telugu is not
    English; Latin output is not Telugu) rejects the leg and
    falls through. Original mode never clears the held
    transcript; in 3-person calls every phone holds original +
    translation (speaker display copy, no voice duplicate).
    Hear voice gate 275 ms pause + 50 ms poll + 50 ms lead
    (was 900+250+200). (Proven by unit dec16 17 checks + full
    unit suite; repeat live-call phone test final proof.)

64. **Coverage guard language-aware + common sentences (fix
    round 2, Dec 16 QA NO-SHIP D1-D5)** — coverage reads each
    side in its own language (speaker-selected under auto):
    romanised Hindi collisions do/teen/char/bees/tees and mat
    never count as number/negation on an English side, still
    count on a romanised Hindi side. Negation knows Telugu
    morphology (కూడదు should-not, కండి don't, లేదు-family
    not-yet/nobody, లేకుండా without) and discourse idioms (No
    problem = పర్వాలేదు = It's fine) vote on neither side.
    Numbers compose: 25 = twenty-five = ఇరవై ఐదు = పాతిక =
    पच्चीस = પચ્ચીસ, five people = ఐదుగురు, 5:30 = five thirty
    = ఐదున్నర = साढ़े पाँच, 2026 = two thousand twenty-six =
    రెండు వేల ఇరవై ఆరు; a lone weak "one" never counts.
    Language-lock/bleed shown speculative retracts at ANY
    energy, never promotes. A stream whose every leg is
    rejected emits reset and the abandoned interim clears
    (heard row stands for rescue). (Proven by unit
    common-sentences battery 16 checks + full unit suite;
    repeat live-call phone test final proof.)

65. **Coverage guard round 3 (Dec 16 re-QA blockers 1-5)** —
    "and"-compounds compose (two hundred and fifty = 250, two
    thousand and twenty-six = 2026, one hundred and five =
    105; list "five and thirty" stays separate). Negation is
    three-class pairwise (idiom / literal / real): No
    need/trouble/worries, Never mind, Don't mention it, Not
    bad and పర్లేదు/పర్వాలేదు render literally (అవసరం లేదు,
    ఏం కాదు, చెడ్డది కాదు), as idiom, or affirmatively
    (బాగుంది) without flipping, while real flips still reject
    (అవసరం లేదు vs "It is needed", "I will not come" ->
    పర్వాలేదు). Both = ఇద్దరం/మేమిద్దరం (ముగ్గురం-class
    inclusive forms count). Quarter clocks: ఐదు ముప్పావు =
    quarter to six, पौने पाँच/પોણા પાંચ = 4:45, सवा पाँच/
    સવા પાંચ = 5:15. clearTranslated advances translatedSeq
    so a throttled trailing interim cannot re-add abandoned
    streamed text. (Proven by unit common-sentences battery
    20 checks + full unit suite + tsc + build; re-QA, then
    repeat live-call phone test final proof.)

66. **Coverage guard round 4 (Dec 16 round-3 re-QA list +
    structural exit)** — Telugu couldn't -లేకపోయా-
    (రాలేకపోయాను/చేయలేకపోయాను), negative future 1pl/3pl
    curated stems (వెళ్లము/రాము/వెళ్లరు; affirmative
    వెళ్తాము/వెళ్తారు never negation), emphatic idiom nouns
    (ఏ ఇబ్బందీ/సమస్యా/అవసరమే లేదు), teen-hour clocks
    (పదకొండున్నర = 11:30, పన్నెండున్నర = 12:30,
    పన్నెండుంపావు = 12:15), plural scales (రెండు వేలు =
    2000, మూడు వందలు = 300), minors (పట్టించుకోకండి =
    never mind, చెడ్డగా లేదు = not bad, couple = 2, Indic
    hundreds బసో/ત્રણસો/દોઢસો/અઢીસો, ढाई/डेढ़/सवा सौ,
    चिंता की कोई बात नहीं = don't worry). Structural: when
    every attempted leg fails ONLY coverage
    (script/transliteration clean), coverage is a ranking at
    exhaustion — the least-violating leg is shown
    (coverageFallback; negation-flip > invented > dropped,
    earliest leg on a tie) in both chains, stream included
    (reset + pick whole). Transliteration/foreign script,
    upstream failure/empty/timeout, and speculative partials
    never get the pick. (Proven by unit common-sentences
    battery 29 checks + full unit suite 312 ok + tsc +
    build; re-QA, then repeat live-call phone test final
    proof.)

67. **Ambient hallucination + session lifecycle (Dec 17, rooms
    gzse79/6jnns8)** — stock phrases ("Thank you.", "Okay.",
    "That's okay.", "Good evening, Ms.", "Bello.") delivered
    above the adaptive gate on ambient energy must corroborate
    with a second leg or retract; repetition loops and
    subtitle credits reject at any energy; interims over no
    audio energy are withheld, never shown; Whisper segment
    confidence (no_speech_prob/avg_logprob/compression) filters
    non-speech server-side. Long quiet sentences, code-mix and
    clear-energy stock phrases pass untaxed. Explicit End
    clears session + diag transcript store and tombstones the
    room: reopening the same link starts fresh ("Previous call
    ended"), URL arrivals and duplicate tabs confirm instead
    of auto-joining, while pagehide/drop still auto-rejoins
    the same code (multi-drop preserved). (Proven by unit
    hallucination-session 14 checks + session.spec 1y/1z;
    live phone verdict final proof — NOT fixed until then.)

68. **Dec 20 hardening (Gemini 502 flap + audit, Preview only)**
    — a primary session that establishes then dies seconds
    later does NOT refill its retry budget: refill needs 60 s
    sustained listening, so a flapping Gemini leg exhausts
    after 3 retries and the Groq/V4 fallback stays primary
    instead of being pre-empted forever. Transient 5xx is
    retryable even when the body says "model unavailable"
    (403/404 still tier refusal). Repetition-loop/subtitle-
    credit finals retract on Live/Gemini4 as on Groq/V4;
    missing/NaN audio evidence fails closed (short turns
    corroborate); zero speech-energy multi-word finals
    corroborate at any RMS; repetition loops reject at any
    offset. Other-person-left is terminal (tombstones the
    dead room; moved-to-another-tab never does); tombstones
    remember up to 8 rooms and clear per-room on explicit
    create/join; clock-skewed stamps never auto-rejoin or
    hold a tab lock; far-future leg cooldowns cap at 31 min.
    (Proven by unit dec20-hardening 10 checks + full unit
    suite + tsc + build; Rakesh realtime verdict final
    proof — NOT fixed until then, no promotion.)

69. **Dec 20 21:19 systemic round (Preview only)** — log:
    Groq gpt-oss-120b RPM 10 exhausted, speculative 429, final
    translate dropped, echo both ways (TTS self-pickup +
    same-room cross-talk), host hallucination repeated x2, both
    phones stuck "Translating…". Fixes: (1) ~~mic mute during
    AUDIBLE TTS +300 ms tail~~ REMOVED by QA NO SHIP d6faf61 —
    it deleted genuine overlap in normal remote calls; mic
    never held by voice-over (#58 restored), echo handled at
    the text layer; (2) fingerprint registry registers peer
    source + peer translated text (applyTurnSync/update,
    peer-source/peer-translated, identity-scoped per turn,
    voice modes only) so a CONCURRENT near-verbatim duplicate
    (same-room cross-talk) suppresses interim+final, never
    self — QA NO SHIP narrowed it from duration+12 s tail at
    played-TTS thresholds (deleted genuine repeats/quotes/
    code-mix seconds later) to near-verbatim (>=90%
    containment, >=4 matched) expiring 2.5 s after sounding;
    (3) exact repetition x2 (unit>=3, 100% coverage) classifies
    confirm on V4 (second leg agrees or retract), rejects on
    Groq/Live finals, interim display dedupes to one unit;
    (4) stale Translating watchdog: interim 12 s promote+rescue,
    heard-final 75 s / own-copy 45 s terminal failed, shown
    interim translation 30 s closes on shown text — never
    infinite; final translate 429 retries bounded (1.5 s/4 s)
    via alternate legs (skipGroq), speculative cap 1/min/engine
    and shed before finals; (5) mixed source kept as spoken,
    translation pure target (existing guard re-verified).
    (Proven by unit dec20-evening 7 checks + full unit suite +
    tsc + build; Rakesh realtime verdict final proof — NOT
    fixed until then, no promotion.)

70. **Astra fix Dec 20 22:11 (Preview only, Rakesh approved
    mic-open + fingerprint)** — (1) provider speculative
    translation 0 RPM ALL participants (SPEC_MAX_PER_MIN=0,
    route refuses speculative), interim local only; final
    scheduler device-wide: 8 finals + 2 retries of the 10 RPM
    concept budget, finals before queued retries, <=2 in
    flight, over-budget waits never drops (cross-device key
    sharing remains: alternate-leg + retry-after is the net).
    (2) Final 429 never dropped: bounded alternate-leg retry
    (even after streamed interim, clause state reset first),
    retry-after respected (header/body/stream event, capped
    30 s), visible "Delayed — retrying…" state (feed + sync),
    terminal failed after bounded retries/rescue, late final
    reconciles a failed row idempotently (exact re-delivery
    drops, no duplicate TTS). (3) Watchdog authoritative job
    state: Delayed at 4 s, interim 8 s promote+rescue,
    heard-final 45 s / own-copy 30 s terminal failed, shown
    translation 15 s closes — no indefinite "Translating…".
    (4) Validation gateway (lib/validation-gateway) interim+
    final both sides at store + engine + Live callbacks:
    script leakage stripped/withheld interim, all-foreign
    final rejects to rescue (guardTranslation no longer
    restores leakage), repetition x2 dedupe/reject (V4 confirm
    exempt), loop/credit withhold/reject, stock heard interim
    withheld (final to evidence guard), echo fingerprint
    near-verbatim concurrent voice-only (#69 narrowing kept).
    QA NO SHIP 3ac89b8 D1/D2 fix: gateway also INSIDE the Groq
    fallback engine (lib/call-groq processTurn) before heard-
    final emit/translate and before translated-final emit/
    voiceOver — heard x2 rejects there (no confirm leg),
    translated reject emits Delayed for page rescue and is
    never voiced (page callbacks alone could not stop engine
    TTS); V4 final gateway-reject clears queued streamed
    clauses before terminate/skip drains them (already-audible
    clause cannot be un-played).
    (5) Bounded turn closure: 6 s checkpoint / 2.5 s
    no-progress finalize incomplete (V4 + Groq tick), VAD
    silence not the only closer; mic never held, overlap
    preserved. Residuals: checkpoint can split a >6 s
    sentence (continuation is a new turn); scheduler is
    per-device not cross-device; Gemini4/Live closure relies
    on page watchdog promote. (Proven by unit astra-dec20
    9 checks incl. D1 no-voice-on-reject + D2 queued-clause
    clear, full unit suite + tsc + build; independent re-QA,
    then Rakesh realtime verdict final proof — NOT fixed
    until then, no promotion.)

## Process rule (user, Dec 3)

New fixes must never compromise the basics. Regression test cases run
after EACH fix or any update to hold the good aspects above. The suite
is the gate: no ship without green.
