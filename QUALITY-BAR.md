# JusTalk quality bar — the good aspects, kept

This file is the permanent record of what is good about JusTalk and must
never be lost to a new fix. The items are grouped the way the user gave
them: call quality, session, translation. Every item is covered by the
regression suite, and no fix or update ships unless the suite is green.
Last updated: Dec 3, 2026.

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
   first, same-tab wa.me navigation as the fallback. The suite
   (1b/1c) fails if a popup opens.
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
   voice applies fast, no lag.
7. **TTS is clean** — Dec 3 review: peak −1.3 dBFS, RMS −16 dB, nothing
   hallucinated.

## Process rule (user, Dec 3)

New fixes must never compromise the basics. Regression test cases run
after EACH fix or any update to hold the good aspects above. The suite
is the gate: no ship without green.
