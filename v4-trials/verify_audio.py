#!/usr/bin/env python3
"""JusTalk V5 Phase 3 (Worker B) — F-7 verification of the existing
v4-trials/audio corpus.

The pre-fix corpus must not be trusted blindly: every .wav in
v4-trials/audio is decoded with the FIXED decoder
(download_fleurs2.decode_audio_bytes — float-aware, no silent int16
fallback) and gated with the F-7 speech-stat check
(verify_speech: peak/RMS/ZCR/active-windows). Reports per-file:
format tag, sample rate, channels, duration, peak, RMS, ZCR,
active fraction, PASS/REJECT. Non-wav files are listed, not decoded.

Run: /tmp/phase3-venv/bin/python v4-trials/verify_audio.py
Writes v4-trials/audio-verification-phase3.json (evidence).
"""
import json
import sys
import wave
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from download_fleurs2 import decode_audio_bytes, verify_speech, _wav_format_tag  # noqa: E402

ROOT = Path.home() / "workspace" / "bhashacall"
AUDIO = ROOT / "v4-trials" / "audio"
OUT = ROOT / "v4-trials" / "audio-verification-phase3.json"


def main() -> None:
    files = sorted(AUDIO.glob("*.wav"))
    report = {"files": [], "summary": {}}
    n_pass = n_reject = n_skip = 0
    for path in files:
        b = path.read_bytes()
        tag = _wav_format_tag(b)
        entry = {"file": path.name, "format_tag": tag,
                 "format": {1: "PCM", 3: "IEEE float"}.get(tag, "other/unknown")}
        # -sil / -8k / silence items are derived/degenerate by design:
        # still verify them, but a "silence" item is EXPECTED to fail
        # the speech gate (it is 2s of digital silence by construction).
        try:
            with wave.open(str(path), "rb") as w:
                entry["channels"] = w.getnchannels()
                entry["sampwidth"] = w.getsampwidth()
                entry["framerate"] = w.getframerate()
                entry["frames"] = w.getnframes()
                entry["duration_s"] = round(w.getnframes() / w.getframerate(), 2) if w.getframerate() else 0
        except Exception as e:
            entry["wave_parse_error"] = f"{type(e).__name__}: {str(e)[:100]}"
        decoded = decode_audio_bytes(b)
        if decoded is None:
            entry["decode"] = "FAILED (no silent fallback — fails loudly, as designed)"
            entry["verdict"] = "REJECT"
            n_reject += 1
        else:
            pcm, sr = decoded
            ok, reason, stats = verify_speech(pcm, sr)
            entry["decode"] = "ok"
            entry["stats"] = stats
            entry["verdict"] = "PASS" if ok else f"REJECT: {reason}"
            if ok:
                n_pass += 1
            else:
                n_reject += 1
        if "silence" in path.name or path.name.endswith("-sil.wav"):
            entry["note"] = "silence probe by construction — a REJECT here is EXPECTED, not a defect"
            if entry["verdict"] != "PASS":
                n_reject -= 1
                n_skip += 1
                entry["verdict"] = "EXPECTED-SILENCE"
        report["files"].append(entry)
    report["summary"] = {
        "total_wav": len(files),
        "pass": n_pass,
        "reject": n_reject,
        "expected_silence": n_skip,
        "verdict": "PASS" if n_reject == 0 else "FAIL — see REJECT entries",
    }
    OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"total .wav: {len(files)}  PASS: {n_pass}  REJECT: {n_reject}  EXPECTED-SILENCE: {n_skip}")
    for e in report["files"]:
        if e["verdict"] not in ("PASS", "EXPECTED-SILENCE"):
            print("REJECT:", e["file"], e.get("verdict"), e.get("stats"), e.get("note", ""))
    print(f"wrote {OUT}")
    # FLEURS te/gu detail (the F-7 rows).
    print("\nFLEURS te/gu (source wavs):")
    for e in report["files"]:
        if e["file"].startswith("fleurs-") and not e["file"].endswith(("-16k.wav", ".webm", ".mp4")):
            print(f"  {e['file']}: {e.get('format')} sr={e.get('framerate')} dur={e.get('duration_s')}s "
                  f"stats={e.get('stats')} verdict={e['verdict']}")


if __name__ == "__main__":
    main()
