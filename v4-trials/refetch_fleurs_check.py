#!/usr/bin/env python3
"""JusTalk V5 Phase 3 (Worker B) — F-7 re-fetch check.

Re-fetches the FLEURS te/gu rows with the FIXED download_fleurs2
machinery (RangeReader + float-aware decode + verify_speech) into
/tmp/fleurs-refetch/ WITHOUT touching v4-trials/audio or the
manifest, then compares per-file speech stats (and bytes) against
the existing corpus. A file is REPLACED only if the fresh fetch
decodes to different audio (different stats/bytes) — a matching
fresh fetch CONFIRMS the existing file.

Run: /tmp/phase3-venv/bin/python v4-trials/refetch_fleurs_check.py
Writes /tmp/fleurs-refetch/comparison.json
"""
import hashlib
import json
import sys
import time
import wave
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parent))
from download_fleurs2 import (  # noqa: E402
    URLS, WANT, RangeReader, decode_audio_bytes, verify_speech,
)

REFETCH_DIR = Path("/tmp/fleurs-refetch")
REFETCH_DIR.mkdir(parents=True, exist_ok=True)
EXISTING = Path.home() / "workspace" / "bhashacall" / "v4-trials" / "audio"


def sha256(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:16]


def save_wav_16k(path: Path, pcm: np.ndarray, sr: int) -> bytes:
    pcm = np.clip(pcm, -1.0, 1.0)
    pcm = (pcm * 32767).astype(np.int16)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())
    return path.read_bytes()


def stats_of_wav_file(path: Path) -> dict:
    b = path.read_bytes()
    decoded = decode_audio_bytes(b)
    if decoded is None:
        return {"decode": "FAILED"}
    pcm, sr = decoded
    ok, reason, stats = verify_speech(pcm, sr)
    stats["decode"] = "ok"
    stats["verdict"] = "PASS" if ok else f"REJECT: {reason}"
    stats["sha256"] = sha256(b)
    return stats


def main() -> None:
    comparison = {"rows": []}
    for lang, url in URLS.items():
        table = None
        for attempt in range(3):
            try:
                reader = RangeReader(url)
                pf = pq.ParquetFile(reader)
                print(f"{lang}: rows={pf.metadata.num_rows} row_groups={pf.metadata.num_row_groups} (attempt {attempt + 1})", flush=True)
                table = pf.read_row_group(0, columns=["audio", "transcription"])
                break
            except Exception as e:
                print(f"{lang}: read attempt {attempt + 1} FAILED: {type(e).__name__}: {str(e)[:200]}", flush=True)
                table = None
                time.sleep(5)
        if table is None:
            print(f"{lang}: giving up after 3 attempts")
            comparison["rows"].append({"lang": lang, "status": "FETCH FAILED"})
            continue
        audio_col = table.column("audio")
        text_col = table.column("transcription")
        for idx, row_no in enumerate(WANT[lang], start=1):
            item_id = f"fleurs-{lang}-{idx:02d}"
            row = {"item": item_id, "row_no": row_no}
            try:
                audio = audio_col[row_no].as_py()
                text = text_col[row_no].as_py()
                row["transcription_matches_manifest"] = None
                decoded = decode_audio_bytes(audio["bytes"])
                if decoded is None:
                    row["fresh"] = {"decode": "FAILED"}
                    print(f"{item_id}: fresh fetch could not decode", flush=True)
                    comparison["rows"].append(row)
                    continue
                pcm, sr = decoded
                ok, reason, stats = verify_speech(pcm, sr)
                fresh_bytes = save_wav_16k(REFETCH_DIR / f"{item_id}.wav", pcm, sr)
                row["fresh"] = {"sr": sr, "duration_s": round(len(pcm) / sr, 2),
                                "stats": stats, "verdict": "PASS" if ok else f"REJECT: {reason}",
                                "sha256": sha256(fresh_bytes), "text": text}
                existing = EXISTING / f"{item_id}.wav"
                if existing.exists():
                    row["existing"] = stats_of_wav_file(existing)
                    row["bytes_identical"] = row["existing"].get("sha256") == row["fresh"]["sha256"]
                    row["recommendation"] = (
                        "KEEP — fresh fetch is byte-identical"
                        if row["bytes_identical"] else
                        "REVIEW — fresh fetch differs; see stats"
                    )
                else:
                    row["existing"] = None
                    row["recommendation"] = "MISSING from corpus — fresh fetch available"
                print(f"{item_id}: fresh verdict={row['fresh']['verdict']} stats={stats} "
                      f"identical={row.get('bytes_identical')} -> {row['recommendation']}", flush=True)
            except Exception as e:
                row["error"] = f"{type(e).__name__}: {str(e)[:200]}"
                print(f"{item_id}: FAILED: {row['error']}", flush=True)
            comparison["rows"].append(row)
        del table, audio_col, text_col
    (REFETCH_DIR / "comparison.json").write_text(
        json.dumps(comparison, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"wrote {REFETCH_DIR / 'comparison.json'}")


if __name__ == "__main__":
    main()
