# JusTalk Live UAT — latency Preview, Dec 11, 2026 (~9:10 p.m. EST)

- Preview: https://bhashacall-g1ipi29ft-rtumma756.vercel.app (deployment `dpl_9fsVSg75vvnvDmUNhuQDLCMR7yWU`, commit `95066bd` per handoff)
- Method: Playwright, two Chromium contexts (host + guest self-join), 390×844, fake media devices, both muted after connect, `prefers-reduced-motion: reduce` (existing repro pattern — hologram renders a static frame). No API stubs — live Preview + live PeerJS signaling. Run twice (rooms `q4exxj`, `c4v763`); results identical, evidence below from run 2.
- VM egress note: Chromium's CONNECT through the egress proxy fails (`ERR_TUNNEL_CONNECTION_FAILED`) while curl succeeds, so the Preview host and `0.peerjs.com` were routed through socat tunnels via the egress proxy, keeping the real hostnames/origin. Other external hosts (Gemini Live WS, `vercel.live`) had no tunnel — see console errors. This is a VM limit, not a product failure.
- Production untouched; no deploy/push/merge; no product code edited.

## Checks

| Check | Verdict | Evidence |
|---|---|---|
| Landing loads | PASS | HTTP 200 in ~2.0 s, title "JusTalk — Free translated calls", create button visible |
| Create room | PASS | Room code `c4v763`, host URL `?room=c4v763&hostLang=te&host=1` |
| Guest joins via link | PASS | Joiner question ("They speak Hindi. What do you speak?"), picked English |
| Both connected | PASS | Host `peerCount=2, callState=connected`; guest `connected`, live mic tracks both sides |
| Language pickers (guest English / host Hindi) | PASS with observation | Host picker set Hindi (`myLang=hi`, card shows Hindi), guest English (`myLang=en`). **Observation:** the host's mid-call change did not propagate — after 5 s+ the guest still saw the host as Telugu (`peers=[te]`, card "Host (Speaker) Telugu") and both hologram labels read "HOST … Telugu". Host had defaulted to Telugu at room creation; picking Hindi before the guest joins (or a roster re-sync on language change) avoids the stale label. Worth checking on the phone test whether translation direction follows the card or the stale roster. |
| 4 modes present | PASS | Pills: Live Translation (`text`), Original Voice (`call`), Take Turns (`moderated`); Hear translation (`translated`) in Settings |
| Mode switching | PASS | Live Translation → Hear translation → Take Turns → Original Voice → Hear translation; guest converged to every mode (~5.9 s per switch incl. harness waits) |
| Holograms in Live Translation | PASS | 2 visible canvases (177×75) on host and guest in `text` and `translated`; screenshots non-blank (390×844, ~7.7k unique colors). Figure is faint at idle under reduced-motion in the VM — visual quality is a phone check. |
| Holograms in Take Turns | PASS | 2 visible canvases (177×75) on host and guest in `moderated`. No canvas in Original Voice, as expected. |
| Transcript area + controls | PASS | `transcript-panel`, `feed-list`, mute/end/speaker/settings, LIVE pill, show-original toggle present both sides; banner "You're hearing and reading the translation in real time." |
| 390px no horizontal overflow | PASS | Landing and call screen, host and guest: `scrollWidth - clientWidth = 0`. Visual note: the mode-pill row itself scrolls — "Take Turns" is partly off the right edge at 390px (host shot shows "…anslation" clipped on the left after switching). |
| No stuck banners at idle | PASS | After 6 s muted idle in Hear translation: no "Translating…", no "Translation paused", no retrying note, either side. "Listening — nothing to translate yet" + wake-lock warning ("screen couldn't be kept awake", VM Chromium) shown — neither is a stuck state. |
| Screenshots | PASS | `uat-latency-2026-12-11-host.png`, `uat-latency-2026-12-11-guest.png` (390×844, Hear translation, holograms up) |

## Console / network

- Page errors: none. HTTP ≥400 responses: none. Pending requests at end: none (no hung translate POSTs — muted fake mic produced no turns; feed empty both sides).
- Console errors (10, both runs same shape), all VM-egress, not product:
  - 4× per side: Gemini Live WebSocket (`wss://generativelanguage.googleapis.com/…BidiGenerateContentConstrained`) failed to connect — no egress tunnel for that host from the VM. The token mint against the Preview succeeded (no bad responses); on a phone this WS goes direct. The engine fell back to "Listening via V4 · Transcribe Live (chunked)" with no stuck banner.
  - 1× per side: `vercel.live/_next-live/feedback/feedback.js` `ERR_SSL_PROTOCOL_ERROR` — Vercel preview feedback widget, egress-blocked; cosmetic.

## Limits

- Fake mic + muted = **no real speech, transcription, translation, latency, or voice-output proof**. That remains the user's two-phone test.
- Reduced-motion + VM Chromium: hologram animation/visual quality, wake lock, iOS Safari behaviour, and real-network PeerJS/WebRTC (both contexts on one VM, host candidates) are not proven here.
- Gemini Live leg could not connect from the VM (egress), so only the chunked fallback path was observed at idle.
