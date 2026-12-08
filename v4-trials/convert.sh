#!/bin/bash
# JusTalk V4 trials — format conversion (Dec 8, 2026).
# From each 24 kHz Kokoro WAV in v4-trials/audio/:
#   <id>.wav      (kept: 24 kHz source)
#   <id>-16k.wav  16 kHz mono PCM — Gemini Transcribe Live leg
#   <id>.webm     Opus in WebM — Chrome-style turn audio
#   <id>.mp4      AAC in MP4 — iOS Safari-style turn audio
#   <id>-8k.wav   8 kHz phone-quality variant (item 08 fast only)
# Silence probes (2 s digital silence + 1 s silence + word):
#   stt-hi-10-silence.wav, stt-en-11-silence.wav (2 s silence)
#   stt-hi-09-word / stt-en-10-word get a silence-prefixed twin:
#   <id>-sil.wav = 2 s silence + the word (endpointing test)
set -e
A=~/workspace/bhashacall/v4-trials/audio
cd "$A"

for f in stt-*.wav tr-*.wav p2-*.wav fleurs-*.wav; do
  [ -f "$f" ] || continue
  base="${f%.wav}"
  case "$base" in *-16k|*-sil|*-8k) continue;; esac
  # 16 kHz mono PCM WAV (Live leg input)
  ffmpeg -v error -y -i "$f" -ar 16000 -ac 1 "${base}-16k.wav"
  # webm/opus (Chrome MediaRecorder)
  ffmpeg -v error -y -i "$f" -c:a libopus -b:a 32k "${base}.webm"
  # mp4/AAC (iOS Safari MediaRecorder)
  ffmpeg -v error -y -i "$f" -c:a aac -b:a 64k "${base}.mp4"
done

# 8 kHz phone-quality variant of the fast items
for base in stt-hi-08-fast stt-en-09-fast; do
  ffmpeg -v error -y -i "${base}.wav" -ar 8000 -ac 1 "${base}-8k-tmp.wav"
  ffmpeg -v error -y -i "${base}-8k-tmp.wav" -ar 16000 -ac 1 "${base}-8k.wav"
  rm -f "${base}-8k-tmp.wav"
  ffmpeg -v error -y -i "${base}-8k.wav" -c:a libopus -b:a 32k "${base}-8k.webm"
done

# Silence probes: 2 s of digital silence
ffmpeg -v error -y -f lavfi -i anullsrc=r=16000:cl=mono -t 2 -c:a pcm_s16le stt-hi-10-silence.wav
ffmpeg -v error -y -f lavfi -i anullsrc=r=16000:cl=mono -t 2 -c:a pcm_s16le stt-en-11-silence.wav
for base in stt-hi-10-silence stt-en-11-silence; do
  ffmpeg -v error -y -i "${base}.wav" -c:a libopus -b:a 32k "${base}.webm"
  ffmpeg -v error -y -i "${base}.wav" -c:a aac -b:a 64k "${base}.mp4"
done

# Silence-prefixed word: 2 s silence + the single word (endpointing)
for base in stt-hi-09-word stt-en-10-word; do
  ffmpeg -v error -y -i stt-hi-10-silence.wav -i "${base}-16k.wav" \
    -filter_complex "[0:a][1:a]concat=n=2:v=0:a=1" "${base}-sil.wav"
  ffmpeg -v error -y -i "${base}-sil.wav" -c:a libopus -b:a 32k "${base}-sil.webm"
done

ls | wc -l
ls stt-hi-10-silence.wav stt-en-11-silence.wav stt-hi-09-word-sil.wav stt-en-10-word-sil.wav 2>&1
