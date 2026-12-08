"""JusTalk V4 trials — bench audio generation (Dec 8, 2026).

Real recorded audio ONLY: Kokoro TTS (local, free) renders the fixed
phrase sets to WAV. Hindi via hm_omega / hm_psi with lang="hi" on
Devanagari input; English via af_heart / am_adam with lang="en-us".
Two speakers per language where the set allows (voices alternate).

Sets (see V4-TRIAL-REPORT.md for the design source):
- STT bench: 10 items per language (greeting, fragment, name/place,
  numbers, code-switch, long sentence, Indian English, hesitation /
  repair, fast + 8kHz variant, silence-then-word).
- Translation bench: 12 turns per direction (hi->en and en->hi),
  with reference translations for meaning scoring (0-2).
- Phase 2 dialogue: 5 turns with cross-turn references.

Output: v4-trials/audio/<id>.wav (24 kHz mono) + manifest.json with
the reference text per item. Format conversion (16k PCM WAV for the
Live leg, webm/opus + mp4 for the OpenRouter F5 test) is done by
convert.sh with ffmpeg. Telugu/Gujarati audio comes from FLEURS
(download_fleurs.py) — Kokoro has no te/gu voices.
"""
import json
import wave
from pathlib import Path

import numpy as np
from kokoro_onnx import Kokoro

BASE = Path.home() / "workspace" / "many-gitas"
MODEL = BASE / "assets" / "voices" / "model" / "kokoro-v1.0.onnx"
VOICES = BASE / "assets" / "voices" / "model" / "voices-v1.0.bin"
OUT = Path.home() / "workspace" / "bhashacall" / "v4-trials" / "audio"
OUT.mkdir(parents=True, exist_ok=True)

# (id, lang, voice, speed, kokoro_lang, text, reference_transcript)
# reference_transcript is the exact text the STT leg should return
# (normalised: no trailing punctuation differences scored — the
# scorer normalises punctuation/case).
STT_HI = [
    ("stt-hi-01-greeting", "hi", "hm_omega", 1.0, "hi",
     "नमस्ते, आप कैसे हैं?", "नमस्ते, आप कैसे हैं?"),
    ("stt-hi-02-fragment", "hi", "hm_psi", 1.0, "hi",
     "हाँ, ठीक है।", "हाँ, ठीक है।"),
    ("stt-hi-03-name-place", "hi", "hm_omega", 1.0, "hi",
     "कल हैदराबाद में मीटिंग है क्या?", "कल हैदराबाद में मीटिंग है क्या?"),
    ("stt-hi-04-numbers", "hi", "hm_psi", 1.0, "hi",
     "तीन बजे, पंद्रह दिसंबर, पाँच हज़ार रुपये।",
     "तीन बजे, पंद्रह दिसंबर, पाँच हज़ार रुपये।"),
    ("stt-hi-05-codeswitch", "hi", "hm_omega", 1.0, "hi",
     "कल मीटिंग है, तीन बजे, प्लीज़ कन्फर्म कर देना।",
     "कल मीटिंग है, तीन बजे, प्लीज़ कन्फर्म कर देना।"),
    ("stt-hi-06-long", "hi", "hm_psi", 1.0, "hi",
     "मैंने कल रात को सारी रिपोर्ट पढ़ ली और मुझे लगता है कि हमें बजट पर दोबारा बात करनी चाहिए।",
     "मैंने कल रात को सारी रिपोर्ट पढ़ ली और मुझे लगता है कि हमें बजट पर दोबारा बात करनी चाहिए।"),
    ("stt-hi-07-hesitation", "hi", "hm_omega", 1.0, "hi",
     "मैं मतलब, कल नहीं, परसों आता हूँ।",
     "मैं मतलब, कल नहीं, परसों आता हूँ।"),
    ("stt-hi-08-fast", "hi", "hm_psi", 1.3, "hi",
     "जल्दी करो, ट्रेन छूट जाएगी, सामान उठाओ और चलो।",
     "जल्दी करो, ट्रेन छूट जाएगी, सामान उठाओ और चलो।"),
    ("stt-hi-09-word", "hi", "hm_omega", 1.0, "hi",
     "हैलो?", "हैलो?"),
]

STT_EN = [
    ("stt-en-01-greeting", "en", "af_heart", 1.0, "en-us",
     "Hello, how are you doing today?", "Hello, how are you doing today?"),
    ("stt-en-02-fragment", "en", "am_adam", 1.0, "en-us",
     "Yeah, fine.", "Yeah, fine."),
    ("stt-en-03-name-place", "en", "af_heart", 1.0, "en-us",
     "Is there a meeting in Hyderabad tomorrow?",
     "Is there a meeting in Hyderabad tomorrow?"),
    ("stt-en-04-numbers", "en", "am_adam", 1.0, "en-us",
     "Three o'clock, 15 December, five thousand rupees.",
     "Three o'clock, 15 December, five thousand rupees."),
    ("stt-en-05-codeswitch", "en", "af_heart", 1.0, "en-us",
     "The meeting is tomorrow, please slides bhej do.",
     "The meeting is tomorrow, please slides bhej do."),
    ("stt-en-06-long", "en", "am_adam", 1.0, "en-us",
     "I read the whole report last night and I think we should talk about the budget again before we decide anything.",
     "I read the whole report last night and I think we should talk about the budget again before we decide anything."),
    ("stt-en-07-indian", "en", "af_heart", 1.0, "en-us",
     "I will revert back by EOD, kindly do the needful.",
     "I will revert back by EOD, kindly do the needful."),
    ("stt-en-08-hesitation", "en", "am_adam", 1.0, "en-us",
     "I mean, not tomorrow, I will come the day after.",
     "I mean, not tomorrow, I will come the day after."),
    ("stt-en-09-fast", "en", "af_heart", 1.3, "en-us",
     "Hurry up, we will miss the train, grab your bags and let's go.",
     "Hurry up, we will miss the train, grab your bags and let's go."),
    ("stt-en-10-word", "en", "am_adam", 1.0, "en-us",
     "Hello?", "Hello?"),
]

# Translation bench: (id, from_lang, to_lang, voice, kokoro_lang, text, reference_translation)
# Reference translations are the meaning target for 0-2 scoring.
TR_HI_EN = [
    ("tr-hi-en-01-plain", "hi", "en", "hm_omega", "hi",
     "मैं कल सुबह दस बजे आऊँगा।", "I will come tomorrow at ten in the morning."),
    ("tr-hi-en-02-idiom", "hi", "en", "hm_psi", "hi",
     "मुझे इस काम में हाथ बँटाना होगा।", "I will have to lend a hand with this work."),
    ("tr-hi-en-03-sarcasm", "hi", "en", "hm_omega", "hi",
     "वाह, एक और मीटिंग। बहुत अच्छा।", "Oh great, another meeting. Wonderful."),
    ("tr-hi-en-04-fragment", "hi", "en", "hm_psi", "hi",
     "और फिर, तुम जानते हो?", "And then — you know?"),
    ("tr-hi-en-05-codeswitch", "hi", "en", "hm_omega", "hi",
     "कल मीटिंग है, प्लीज़ स्लाइड्स भेज दो।",
     "There is a meeting tomorrow, please send the slides."),
    ("tr-hi-en-06-numbers", "hi", "en", "hm_psi", "hi",
     "मंगलवार नौ तारीख़ को साढ़े चार हज़ार रुपये।",
     "Four thousand five hundred rupees on Tuesday the 9th."),
    ("tr-hi-en-07a-polite", "hi", "en", "hm_omega", "hi",
     "क्या आप कृपया दरवाज़ा बंद कर देंगे?", "Could you please close the door?"),
    ("tr-hi-en-07b-blunt", "hi", "en", "hm_psi", "hi",
     "दरवाज़ा बंद करो।", "Close the door."),
    ("tr-hi-en-08-negation", "hi", "en", "hm_omega", "hi",
     "अभी मत भेजो।", "Don't send it yet."),
    ("tr-hi-en-09-question", "hi", "en", "hm_psi", "hi",
     "तुम्हें क्या लगता है, क्या वह आएगा?", "What do you think — will he actually come?"),
    ("tr-hi-en-10-long", "hi", "en", "hm_omega", "hi",
     "मैंने उसे फ़ाइल भेज दी थी। उसने कहा कि वह उसे आज देखेगा। अगर उसे कुछ समझ न आए तो वह मुझे फ़ोन करेगा।",
     "I had sent him the file. He said he would look at it today. If anything is unclear, he will call me."),
    ("tr-hi-en-11-names", "hi", "en", "hm_psi", "hi",
     "राहुल कल दिल्ली से मुंबई जा रहा है।", "Rahul is going from Delhi to Mumbai tomorrow."),
    ("tr-hi-en-12-interrupt", "hi", "en", "hm_omega", "hi",
     "रुको, रुको, मैं अभी बता रहा हूँ।", "Wait, wait — I am telling you right now."),
]

TR_EN_HI = [
    ("tr-en-hi-01-plain", "en", "hi", "af_heart", "en-us",
     "I will come tomorrow at ten in the morning.", "मैं कल सुबह दस बजे आऊँगा।"),
    ("tr-en-hi-02-idiom", "en", "hi", "am_adam", "en-us",
     "It's raining cats and dogs.", "मूसलाधार बारिश हो रही है।"),
    ("tr-en-hi-03-sarcasm", "en", "hi", "af_heart", "en-us",
     "Oh great, another meeting.", "वाह, एक और मीटिंग।"),
    ("tr-en-hi-04-fragment", "en", "hi", "am_adam", "en-us",
     "And then, you know?", "और फिर, तुम जानते हो?"),
    ("tr-en-hi-05-codeswitch", "en", "hi", "af_heart", "en-us",
     "Kal meeting hai, please slides bhej do.",
     "कल मीटिंग है, कृपया स्लाइड्स भेज दो।"),
    ("tr-en-hi-06-numbers", "en", "hi", "am_adam", "en-us",
     "Four thousand five hundred rupees on Tuesday the 9th.",
     "मंगलवार नौ तारीख़ को साढ़े चार हज़ार रुपये।"),
    ("tr-en-hi-07a-polite", "en", "hi", "af_heart", "en-us",
     "Could you please close the door?", "क्या आप कृपया दरवाज़ा बंद कर देंगे?"),
    ("tr-en-hi-07b-blunt", "en", "hi", "am_adam", "en-us",
     "Close the door.", "दरवाज़ा बंद करो।"),
    ("tr-en-hi-08-negation", "en", "hi", "af_heart", "en-us",
     "Don't send it yet.", "अभी मत भेजो।"),
    ("tr-en-hi-09-question", "en", "hi", "am_adam", "en-us",
     "Do you think he will actually come?", "तुम्हें क्या लगता है, क्या वह आएगा?"),
    ("tr-en-hi-10-long", "en", "hi", "af_heart", "en-us",
     "I sent him the file. He said he would look at it today. If anything is unclear, he will call me.",
     "मैंने उसे फ़ाइल भेज दी थी। उसने कहा कि वह उसे आज देखेगा। अगर उसे कुछ समझ न आए तो वह मुझे फ़ोन करेगा।"),
    ("tr-en-hi-11-names", "en", "hi", "am_adam", "en-us",
     "Rahul is going from Delhi to Mumbai tomorrow.",
     "राहुल कल दिल्ली से मुंबई जा रहा है।"),
    ("tr-en-hi-12-interrupt", "en", "hi", "af_heart", "en-us",
     "Wait, wait, I am telling you right now.", "रुको, रुको, मैं अभी बता रहा हूँ।"),
]

# Phase 2 dialogue (hi->en): cross-turn references.
# Turn 3 "उसको भेज दो" refers to turn 1's file; turn 4 "वह वाला"
# refers to turn 2's budget report; turn 5 "कल वाली बात" refers
# to turn 1-2.
P2 = [
    ("p2-01", "hi", "en", "hm_omega", "hi",
     "मैंने राहुल को बजट वाली फ़ाइल भेज दी है।",
     "I have sent the budget file to Rahul."),
    ("p2-02", "hi", "en", "hm_psi", "hi",
     "उसने कहा कि वह उसे आज शाम तक देख लेगा।",
     "He said he will look at it by this evening."),
    ("p2-03", "hi", "en", "hm_omega", "hi",
     "अगर उसको कुछ समझ न आए तो उसको फ़ोन कर देना।",
     "If he doesn't understand something, call him."),
    ("p2-04", "hi", "en", "hm_psi", "hi",
     "वह वाला काम पहले कर लो, दूसरा बाद में।",
     "Do that one first, the other one later."),
    ("p2-05", "hi", "en", "hm_omega", "hi",
     "कल वाली बात पर भी ध्यान देना।",
     "Also pay attention to what we discussed yesterday."),
]

# Silence probe: 2 s of digital silence (no TTS) — tests
# hallucinations / false triggers. Built by convert.sh.
SILENCE = [
    ("stt-hi-10-silence", "hi", "2s silence then no speech",
     "2s silence then no speech"),
    ("stt-en-11-silence", "en", "2s silence then no speech",
     "2s silence then no speech"),
]


def save_wav(path: Path, audio: np.ndarray, sr: int) -> None:
    pcm = np.clip(audio, -1.0, 1.0)
    pcm = (pcm * 32767).astype(np.int16)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def main() -> None:
    kokoro = Kokoro(str(MODEL), str(VOICES))
    manifest: dict = {"stt": [], "translation": [], "phase2": [], "silence": []}
    jobs = []
    for row in STT_HI + STT_EN:
        # (id, lang, voice, speed, kokoro_lang, text, ref)
        jobs.append(("stt", row[0], row[1], row[2], row[3], row[4], row[5], row[6]))
    for row in TR_HI_EN + TR_EN_HI + P2:
        # (id, from, to, voice, kokoro_lang, text, ref) — speed 1.0
        jobs.append(("translation" if row[0].startswith("tr-") else "phase2",
                     row[0], row[1], row[3], 1.0, row[4], row[5], row[6]))
    for item_id, voice, speed, lang, text, ref in [
        (r[0], r[2], r[3], r[4], r[5], r[6]) for r in STT_HI + STT_EN
    ]:
        pass  # manifest filled below from jobs
    for kind, item_id, lang, voice, speed, klang, text, ref in jobs:
        out = OUT / f"{item_id}.wav"
        try:
            audio, sr = kokoro.create(text, voice=voice, speed=speed, lang=klang)
        except Exception as e:
            print(f"{item_id}: RENDER FAILED: {type(e).__name__}: {e}")
            continue
        save_wav(out, audio, sr)
        dur = len(audio) / sr
        print(f"{item_id}: {dur:.2f}s {voice}/{klang} -> {out.name}")
        entry = {
            "id": item_id,
            "lang": lang,
            "voice": voice,
            "kokoro_lang": klang,
            "speed": speed,
            "text": text,
            "reference": ref,
            "duration_s": round(dur, 2),
            "file": f"{item_id}.wav",
        }
        if kind == "translation":
            entry["from"] = lang
            # to-lang is encoded in the id: tr-hi-en-* / tr-en-hi-*
            entry["to"] = "en" if "-hi-en-" in item_id else "hi"
        if kind == "phase2":
            entry["from"] = "hi"
            entry["to"] = "en"
        manifest[kind].append(entry)
    for item_id, lang, text, ref in SILENCE:
        manifest["silence"].append(
            {"id": item_id, "lang": lang, "text": text, "reference": ref,
             "file": f"{item_id}.wav"})
    with open(OUT / "manifest.json", "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    print(f"manifest: {len(manifest['stt'])} stt, "
          f"{len(manifest['translation'])} translation, "
          f"{len(manifest['phase2'])} phase2 items")


if __name__ == "__main__":
    main()
