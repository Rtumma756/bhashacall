# Astra sanitized log packet — JusTalk Dec 20, 2026 21:19 EST
No secrets, recordings, keys, or personal data. Targeted excerpts only.

Preview a9z4b28lv @7180617, deployment dpl_8euQfnB3RchvF3bzs8LXAefp4YPk, ready 21:06:39 EST.
Window 21:09-21:29 EST: 340 info logs, /api/diag 293, /api/groq-transcribe 27, /api/v4-live-token 6, /api/v4/translate 3. No error/fatal/warning runtime logs, no 502.
21:19:34 client diag: v4 speculative shed 60s (final translate 429), turn dropped-translate-failed
21:19:49 /api/v4/translate 429 speculative=true Groq openai/gpt-oss-120b RPM limit 10 used 10, retry 6s
21:20:02 final translate 429 shed, turn dropped-translate-failed
21:20:49 speculative 429 same RPM
Screenshot 21:19: GU guest source mixed GU+EN, EN host hallucination repeated x2, both Translating, both Speaking. 21:20 echo both ways: host EN picked up as guest speech and vice versa (TTS self-pickup + same-room cross-talk).
Architecture: receiver-side transcription, mic open during TTS (overlap rule), echo guard registers played TTS only, peer live voice not fingerprinted, repetition guard >=3 repeats, rescue sweeps heard-finals only not stuck interims, speculative translates share Groq RPM with finals.
Ask Astra: fix suggestion prioritized — mic mute during audible TTS+tail vs overlap tradeoff, fingerprint peer source+translation, speculative vs final quota arbitration, 429 retry/alternate leg, stuck interim terminal, repetition x2. Free tier only.
