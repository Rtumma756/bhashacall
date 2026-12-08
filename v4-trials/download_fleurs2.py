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


def _wav_format_tag(b: bytes) -> int | None:
    """WAVE fmt-chunk audio format tag (little-endian uint16 at
    offset 20): 1 = PCM, 3 = IEEE float. The stdlib wave module
    does not expose it, and sampwidth alone cannot tell 32-bit
    int PCM from 32-bit float — reading float bytes as int32
    produced the silent te/gu audio that destroyed the Dec 8
    runs (the samples decoded to near-zero)."""
    if len(b) < 22 or b[0:4] != b"RIFF" or b[8:12] != b"WAVE":
        return None
    return int.from_bytes(b[20:22], "little")


def _decode_float_wav(b: bytes):
    """Manual RIFF parse for WAVE_FORMAT_IEEE_FLOAT (tag 3).
    The stdlib wave module refuses tag 3 outright ("unknown
    format: 3"), so float files must be parsed by hand: walk
    the chunks to find "fmt " (channels / sample rate / bits)
    and "data", then read the payload as little-endian float32.
    Returns (pcm_float32, sr) or None."""
    try:
        if len(b) < 44 or b[0:4] != b"RIFF" or b[8:12] != b"WAVE":
            return None
        pos = 12
        fmt = None
        data = None
        while pos + 8 <= len(b):
            cid = b[pos:pos + 4]
            size = int.from_bytes(b[pos + 4:pos + 8], "little")
            body = b[pos + 8:pos + 8 + size]
            if cid == b"fmt ":
                fmt = body
            elif cid == b"data":
                data = body
                break
            pos += 8 + size + (size % 2)
        if fmt is None or data is None or len(fmt) < 16:
            return None
        tag = int.from_bytes(fmt[0:2], "little")
        ch = int.from_bytes(fmt[2:4], "little")
        sr = int.from_bytes(fmt[4:8], "little")
        bits = int.from_bytes(fmt[14:16], "little")
        if tag != 3 or bits != 32:
            return None
        pcm = np.frombuffer(data, dtype="<f4").astype(np.float32)
        if ch == 2:
            pcm = pcm.reshape(-1, 2).mean(axis=1)
        return pcm, sr
    except Exception as e:
        print(f"  decode: float parse failed: {type(e).__name__}: {str(e)[:120]}")
        return None


def decode_audio_bytes(b: bytes):
    """FLEURS audio.bytes is the original WAV file (16 kHz mono).
    Decodes 16-bit int PCM, 32-bit int PCM and 32-bit IEEE float
    (WAVE_FORMAT_IEEE_FLOAT, tag 3) — the float case is what the
    te/gu files actually are, and it needs a manual RIFF parse
    because the stdlib wave module refuses tag 3. Returns
    (pcm_float32, sr) or None. There is NO raw-bytes fallback
    any more: the old silent int16 fallback (Dec 8)
    reinterpreted arbitrary bytes as s16 and saved near-silence
    as if it were speech — it is deleted, so an undecodable
    file fails loudly instead."""
    if _wav_format_tag(b) == 3:
        return _decode_float_wav(b)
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
                print(f"  decode: unsupported sampwidth={width}")
                return None
            if ch == 2:
                pcm = pcm.reshape(-1, 2).mean(axis=1)
            return pcm, sr
    except Exception as e:
        print(f"  decode: wave parse failed: {type(e).__name__}: {str(e)[:120]}")
        return None


def verify_speech(pcm: np.ndarray, sr: int) -> tuple[bool, str, dict]:
    """Speech-stat gate (Dec 8): a saved file must actually
    contain speech. Rejects silence / DC / degenerate audio
    BEFORE it reaches the manifest — the Dec 8 te/gu rows were
    saved silent and scored as model failures (WER 1.0) when
    the audio itself was empty. Checks: peak and RMS floors,
    zero-crossing rate in the speech band, and at least 20% of
    100 ms windows above the speech RMS floor."""
    pcm = np.asarray(pcm, dtype=np.float32)
    peak = float(np.max(np.abs(pcm))) if pcm.size else 0.0
    rms = float(np.sqrt(np.mean(pcm ** 2))) if pcm.size else 0.0
    if pcm.size < 2:
        return False, "empty", {"peak": peak, "rms": rms, "zcr": 0.0, "active_frac": 0.0}
    zcr = float(np.mean(np.abs(np.diff(np.signbit(pcm).astype(np.int8))))) / 2.0
    win = max(1, sr // 10)
    n_win = max(1, len(pcm) // win)
    win_rms = np.sqrt(np.mean(pcm[: n_win * win].reshape(n_win, win) ** 2, axis=1))
    active_frac = float(np.mean(win_rms > 0.01))
    stats = {"peak": round(peak, 4), "rms": round(rms, 4), "zcr": round(zcr, 4), "active_frac": round(active_frac, 3)}
    if peak < 0.02:
        return False, f"peak {peak:.4f} < 0.02 (silent)", stats
    if rms < 0.002:
        return False, f"rms {rms:.4f} < 0.002 (silent)", stats
    if not (0.005 < zcr < 0.6):
        return False, f"zcr {zcr:.4f} outside speech band (0.005–0.6)", stats
    if active_frac < 0.2:
        return False, f"active windows {active_frac:.2f} < 0.20 (no speech)", stats
    return True, "ok", stats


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
                ok, reason, stats = verify_speech(pcm, sr)
                if not ok:
                    print(f"{item_id}: REJECTED — not speech: {reason} stats={stats} text={text!r}")
                    continue
                out = OUT / f"{item_id}.wav"
                save_wav(out, pcm, sr)
                dur = len(pcm) / sr
                print(f"{item_id}: row {row_no} {dur:.2f}s sr={sr} stats={stats} text={text!r}", flush=True)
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
