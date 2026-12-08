"""JusTalk V4 trials — FLEURS Telugu/Gujarati samples, take 3.

The parquet files are Xet-backed, so fsspec range reads fail and
the datasets-server rows API trips its scan limit. This version
drives pyarrow with a hand-rolled seekable reader that issues
HTTP Range GETs against the resolved CDN URL, reads each file's
single row group ONCE (re-reading per row re-downloads the whole
~300-670 MB audio column and breaks the connection), and extracts
the wanted rows by scalar access (to_pylist() on the audio column
materialises every sample as a Python float and OOMs the VM).

FLEURS stores the original audio file bytes (WAV, 16 kHz mono)
in audio.bytes — decoded with the wave module. FLEURS is read
speech (Wikipedia sentences), NOT conversational speech — flagged
as a limitation in the trial report.
"""
import gc
import io
import json
import time
import wave
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
import requests

OUT = Path.home() / "workspace" / "bhashacall" / "v4-trials" / "audio"
MANIFEST = OUT / "manifest.json"

URLS = {
    "te": "https://huggingface.co/datasets/google/fleurs/resolve/refs%2Fconvert%2Fparquet/te_in/test/0000.parquet",
    "gu": "https://huggingface.co/datasets/google/fleurs/resolve/refs%2Fconvert%2Fparquet/gu_in/test/0000.parquet",
}
WANT = {
    "te": [0, 50, 120, 200, 310],
    "gu": [0, 40, 110, 190, 280],
}


class RangeReader:
    """Seekable read-only file over HTTP Range GETs."""

    def __init__(self, url: str):
        self.session = requests.Session()
        r = self.session.head(url, allow_redirects=True, timeout=30)
        r.raise_for_status()
        self.url = r.url
        self.size = int(r.headers["Content-Length"])
        self.pos = 0
        self.cache: dict[tuple[int, int], bytes] = {}

    def seek(self, pos: int, whence: int = 0) -> int:
        if whence == 0:
            self.pos = pos
        elif whence == 1:
            self.pos += pos
        elif whence == 2:
            self.pos = self.size + pos
        return self.pos

    def tell(self) -> int:
        return self.pos

    def read(self, n: int = -1) -> bytes:
        if n is None or n < 0:
            n = self.size - self.pos
        if n == 0:
            return b""
        start, end = self.pos, min(self.pos + n, self.size)
        key = (start, end)
        # Cache only small reads (footer/metadata). Big column
        # chunks stream through uncached — caching them doubles
        # peak memory and OOMs the VM (Dec 8).
        if n <= 2 * 1024 * 1024:
            if key not in self.cache:
                r = self.session.get(
                    self.url,
                    headers={"Range": f"bytes={start}-{end - 1}"},
                    timeout=60,
                )
                r.raise_for_status()
                self.cache[key] = r.content
            data = self.cache[key]
        else:
            r = self.session.get(
                self.url,
                headers={"Range": f"bytes={start}-{end - 1}"},
                timeout=180,
            )
            r.raise_for_status()
            data = r.content
        self.pos = end
        return data

    def seekable(self) -> bool:
        return True

    def readable(self) -> bool:
        return True

    @property
    def closed(self) -> bool:
        return False

    def close(self) -> None:
        pass


def save_wav(path: Path, pcm: np.ndarray, sr: int) -> None:
    pcm = np.clip(pcm, -1.0, 1.0)
    pcm = (pcm * 32767).astype(np.int16)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def decode_audio_bytes(b: bytes):
    """FLEURS audio.bytes is the original WAV file (16 kHz mono).
    Fall back to raw s16 PCM at 16 kHz if the header is absent."""
    try:
        with wave.open(io.BytesIO(b), "rb") as w:
            n = w.getnframes()
            raw = w.readframes(n)
            sr = w.getframerate()
            ch = w.getnchannels()
            width = w.getsampwidth()
            if width == 2:
                pcm = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            elif width == 4:
                pcm = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
            else:
                return None
            if ch == 2:
                pcm = pcm.reshape(-1, 2).mean(axis=1)
            return pcm, sr
    except Exception:
        pass
    try:
        return np.frombuffer(b, dtype=np.int16).astype(np.float32) / 32768.0, 16000
    except Exception:
        return None


def main() -> None:
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    have = {e["id"] for e in manifest["stt"]}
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
            continue
        audio_col = table.column("audio")
        text_col = table.column("transcription")
        for idx, row_no in enumerate(WANT[lang], start=1):
            item_id = f"fleurs-{lang}-{idx:02d}"
            if item_id in have:
                print(f"{item_id}: already in manifest, skipping")
                continue
            try:
                audio = audio_col[row_no].as_py()
                text = text_col[row_no].as_py()
                decoded = decode_audio_bytes(audio["bytes"])
                if decoded is None:
                    print(f"{item_id}: could not decode audio bytes")
                    continue
                pcm, sr = decoded
                out = OUT / f"{item_id}.wav"
                save_wav(out, pcm, sr)
                dur = len(pcm) / sr
                print(f"{item_id}: row {row_no} {dur:.2f}s sr={sr} text={text!r}", flush=True)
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
                print(f"{item_id}: FAILED: {type(e).__name__}: {str(e)[:200]}")
        del table, audio_col, text_col
        gc.collect()
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print("manifest updated")


if __name__ == "__main__":
    main()
