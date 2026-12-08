#!/usr/bin/env python3
"""JusTalk V5 Phase 3 (Worker B) — render the Phase 3 conversational /
codeswitch STT audio with Kokoro TTS (local, free), same method as
Dec 8 (v4-trials/generate_audio.py). Only hi/en: Kokoro has no te/gu
voice, so conv-te-01 / conv-gu-01 / cs-te-en-01 stay audio-pending.

cs-hi-en-01 is mixed-script (Devanagari + Latin). Kokoro's hi voice
is tried first; if it cannot render the Latin span, fall back to the
en voice on the romanised sentence — and record which rendering was
used in the manifest (voice + text + reference + lid-hi-en-01), so
the bench never scores audio against the wrong reference.

Every rendered file is verified with the F-7 speech-stat gate
(download_fleurs2.verify_speech) BEFORE it is kept, then converted
with ffmpeg to -16k.wav / .webm / .mp4 (convert.sh commands) and the
three served variants are mirrored to public/v4-audio/.

Run with the Phase 3 venv: /tmp/phase3-venv/bin/python
v4-trials/generate_phase3_audio.py
"""
import json
import subprocess
import sys
import wave
from pathlib import Path

import numpy as np
from kokoro_onnx import Kokoro

sys.path.insert(0, str(Path(__file__).resolve().parent))
from download_fleurs2 import verify_speech  # noqa: E402  (F-7 speech gate)

ROOT = Path.home() / "workspace" / "bhashacall"
AUDIO = ROOT / "v4-trials" / "audio"
PUBLIC = ROOT / "public" / "v4-audio"
MODEL = Path.home() / "workspace" / "many-gitas" / "assets" / "voices" / "model" / "kokoro-v1.0.onnx"
VOICES = Path.home() / "workspace" / "many-gitas" / "assets" / "voices" / "model" / "voices-v1.0.bin"
MANIFESTS = [AUDIO / "manifest.json", PUBLIC / "manifest.json"]

# (id, voice, kokoro_lang, speed, text)
JOBS = [
    ("conv-hi-01", "hm_omega", "hi", 1.0, "कल की मीटिंग में क्या हुआ? मैं देर से आया था।"),
    ("conv-hi-02", "hm_psi", "hi", 1.0, "मैं मतलब, कल नहीं, परसों आता हूँ, ठीक है?"),
    ("conv-en-01", "af_heart", "en-us", 1.0,
     "So what happened at yesterday's meeting? I was late — did I miss anything important?"),
    ("conv-en-02", "am_adam", "en-us", 1.0,
     "I mean, not tomorrow — the day after. Is that okay with you?"),
    ("cs-hi-en-01", "hm_omega", "hi", 1.0, "कल मीटिंग है, but I won't be able to attend."),
]
# Fallback for the mixed-script row only: en voice on romanised text.
CS_FALLBACK = ("cs-hi-en-01", "af_heart", "en-us", 1.0,
               "Kal meeting hai, but I won't be able to attend.")


def save_wav(path: Path, audio: np.ndarray, sr: int) -> None:
    pcm = np.clip(audio, -1.0, 1.0)
    pcm = (pcm * 32767).astype(np.int16)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def convert(item_id: str) -> None:
    """convert.sh commands for one id, in v4-trials/audio."""
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", f"{item_id}.wav",
                    "-ar", "16000", "-ac", "1", f"{item_id}-16k.wav"],
                   cwd=AUDIO, check=True)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", f"{item_id}.wav",
                    "-c:a", "libopus", "-b:a", "32k", f"{item_id}.webm"],
                   cwd=AUDIO, check=True)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", f"{item_id}.wav",
                    "-c:a", "aac", "-b:a", "64k", f"{item_id}.mp4"],
                   cwd=AUDIO, check=True)
    for suffix in ("-16k.wav", ".webm", ".mp4"):
        src = AUDIO / f"{item_id}{suffix}"
        dst = PUBLIC / f"{item_id}{suffix}"
        dst.write_bytes(src.read_bytes())


def main() -> None:
    kokoro = Kokoro(str(MODEL), str(VOICES))
    manifest = json.loads(MANIFESTS[0].read_text(encoding="utf-8"))
    by_id = {e["id"]: e for e in manifest["stt"]}
    for item_id, voice, klang, speed, text in JOBS:
        out = AUDIO / f"{item_id}.wav"
        used_voice, used_klang, used_text = voice, klang, text
        try:
            audio, sr = kokoro.create(text, voice=voice, speed=speed, lang=klang)
        except Exception as e:
            print(f"{item_id}: hi-voice render FAILED ({type(e).__name__}: {e})")
            if item_id != "cs-hi-en-01":
                raise
            _, used_voice, used_klang, _, used_text = CS_FALLBACK
            print(f"{item_id}: falling back to en voice on romanised text")
            audio, sr = kokoro.create(used_text, voice=used_voice, speed=speed, lang=used_klang)
        ok, reason, stats = verify_speech(np.asarray(audio, dtype=np.float32), sr)
        dur = len(audio) / sr
        print(f"{item_id}: {dur:.2f}s sr={sr} voice={used_voice}/{used_klang} "
              f"verify={'OK' if ok else 'REJECTED: ' + reason} stats={stats}")
        if not ok:
            print(f"{item_id}: NOT SAVED — failed the F-7 speech gate")
            continue
        save_wav(out, np.asarray(audio, dtype=np.float32), sr)
        convert(item_id)
        entry = by_id[item_id]
        entry["duration_s"] = round(dur, 2)
        entry["voice"] = used_voice
        entry["kokoro_lang"] = used_klang
        if used_text != text:
            entry["text"] = used_text
            entry["reference"] = used_text
            for row in manifest.get("lid", []):
                if row["id"] == "lid-hi-en-01":
                    row["text"] = used_text
                    row["expectedSpans"] = [
                        {"text": "Kal meeting hai,", "lang": "hi"},
                        {"text": "but I won't be able to attend.", "lang": "en"}]
                    row["note"] = ("Romanised rendering (Kokoro hi voice could not render the "
                                   "mixed-script text); borrowed word 'meeting' inside the hi "
                                   "span must NOT flip the language.")
        print(f"{item_id}: saved + converted + mirrored to public/v4-audio/")
    for path in MANIFESTS:
        path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print("manifests updated (both copies)")


if __name__ == "__main__":
    main()
