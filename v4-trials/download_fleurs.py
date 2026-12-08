"""JusTalk V4 trials — FLEURS Telugu/Gujarati samples (Dec 8, 2026).

Downloads a handful of test-split utterances from google/fleurs
(open data, Hugging Face) via HTTP range reads of the parquet
file — the full te_in/test parquet is 331 MB, so only the footer
+ first row group(s) are fetched, never the whole file.

FLEURS is read speech (Wikipedia sentences), NOT conversational
speech — flagged as a limitation in the trial report. It is the
only real te/gu audio available to this trial (Kokoro has no
te/gu voices).

Output: v4-trials/audio/fleurs-te-*.wav / fleurs-gu-*.wav (16 kHz
mono, as stored) + entries appended to manifest.json under "stt"
with source "fleurs-test".
"""
import json
import wave
from pathlib import Path

import fsspec
import numpy as np
import pyarrow.parquet as pq
import requests


def resolve(url: str) -> str:
    """Follow HF's 302 to the signed CDN URL (fsspec won't)."""
    r = requests.head(url, allow_redirects=True, timeout=30)
    r.raise_for_status()
    return r.url

OUT = Path.home() / "workspace" / "bhashacall" / "v4-trials" / "audio"
MANIFEST = OUT / "manifest.json"

URLS = {
    "te": "https://huggingface.co/datasets/google/fleurs/resolve/refs%2Fconvert%2Fparquet/te_in/test/0000.parquet",
    "gu": "https://huggingface.co/datasets/google/fleurs/resolve/refs%2Fconvert%2Fparquet/gu_in/test/0000.parquet",
}

# 5 utterances per language, spread across the test split so they
# are not all one speaker: row offsets into the test split.
WANT = {
    "te": [0, 50, 120, 200, 310],
    "gu": [0, 40, 110, 190, 280],
}


def save_wav(path: Path, pcm: np.ndarray, sr: int) -> None:
    pcm = np.clip(pcm, -1.0, 1.0)
    pcm = (pcm * 32767).astype(np.int16)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def main() -> None:
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    for lang, url in URLS.items():
        try:
            fs = fsspec.filesystem("http")
            pf = pq.ParquetFile(fs.open(resolve(url), "rb"))
        except Exception as e:
            print(f"{lang}: PARQUET OPEN FAILED: {type(e).__name__}: {e}")
            continue
        print(f"{lang}: rows={pf.metadata.num_rows} row_groups={pf.metadata.num_row_groups}")
        cols = pf.schema.names
        print(f"{lang}: columns={cols}")
        for idx, row_no in enumerate(WANT[lang], start=1):
            try:
                # Read one row via a row-group slice: find the group
                # containing the row, read that group, take the row.
                remaining = row_no
                table = None
                for rg in range(pf.metadata.num_row_groups):
                    n = pf.metadata.row_group(rg).num_rows
                    if remaining < n:
                        table = pf.read_row_group(rg, columns=["audio", "transcription"])
                        break
                    remaining -= n
                if table is None:
                    print(f"{lang} row {row_no}: out of range")
                    continue
                row = table.slice(remaining, 1).to_pylist()[0]
                audio = row["audio"]
                pcm = np.asarray(audio["array"], dtype=np.float32)
                sr = int(audio["sampling_rate"])
                text = row["transcription"]
                item_id = f"fleurs-{lang}-{idx:02d}"
                out = OUT / f"{item_id}.wav"
                save_wav(out, pcm, sr)
                dur = len(pcm) / sr
                print(f"{item_id}: row {row_no} {dur:.2f}s sr={sr} text={text!r}")
                manifest["stt"].append({
                    "id": item_id,
                    "lang": lang,
                    "voice": "fleurs-test-speaker",
                    "source": "fleurs-test",
                    "text": text,
                    "reference": text,
                    "duration_s": round(dur, 2),
                    "file": f"{item_id}.wav",
                })
            except Exception as e:
                print(f"{lang} row {row_no}: FAILED: {type(e).__name__}: {e}")
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print("manifest updated")


if __name__ == "__main__":
    main()
