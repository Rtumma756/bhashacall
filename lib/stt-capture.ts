/**
 * stt-capture.ts — shared STT capture DSP + latency constants
 * (Dec 12, 2026 STT fix: "transcribing is slow and not picking
 * the voice to text clearly").
 *
 * Diagnosis this module answers (evidence in
 * FIX-REPORT-2026-12-12-STT.md):
 *  1. The capture worklets posted one PCM chunk per render
 *     quantum — 128 samples at 48 kHz = a ~2.7 ms sliver, ~375
 *     base64 WebSocket messages a second per session. Coalescing
 *     to 20 ms frames (the standard speech frame) costs at most
 *     20 ms and removes the message churn on the phone.
 *  2. Downsampling 48/44.1 kHz → 16 kHz was point-sampled linear
 *     interpolation with NO anti-alias filter: everything above
 *     8 kHz (fricatives, sibilance — the consonants that carry
 *     clarity) folded back into the speech band as aliasing
 *     noise. A Hann-windowed sinc low-pass (7.6 kHz cutoff) before
 *     decimation removes that aliasing (~100x at 12 kHz,
 *     unit-tested) while keeping the speech band flat.
 *  3. Mic constraints asked for noiseSuppression — the browser
 *     voice-processing NS eats quiet speech and word onsets.
 *     Echo cancellation stays ON (speakerphone echo must not
 *     re-enter the pipeline), NS goes OFF, auto-gain goes ON so
 *     a quiet speaker is lifted instead of transcribed as
 *     near-silence, mono pinned.
 *
 * Pure: no DOM, no env — unit-tested in node
 * (tests/unit/stt-latency.test.mjs). The worklet source below
 * embeds the same decimation algorithm as a string (worklets
 * cannot import); keep the two in step — the unit test pins the
 * shared constants and the algorithm markers.
 */

export const STT_CAPTURE_RATE = 16_000;
/** One coalesced capture frame: 20 ms of 16 kHz PCM. */
export const STT_CAPTURE_FRAME_MS = 20;
export const STT_CAPTURE_FRAME_SAMPLES = (STT_CAPTURE_RATE / 1000) * STT_CAPTURE_FRAME_MS; // 320

/** Mic constraints for every getUserMedia grant (page getMic /
 * reacquireMic). See header: EC on, NS off, AGC on, mono. The
 * fallback ladder below is a grant-recovery path, not the
 * clarity default. */
export const STT_MIC_CONSTRAINTS: MediaTrackConstraints = {
  // Dec 13 echo-hardening: echoCancellation as an EXACT
  // requirement on the first rung. A bare `true` is only an
  // ideal in MediaTrackConstraints — a browser may grant the
  // mic with AEC silently off, and with the mic now open
  // during voice-over (overlap rule, QUALITY-BAR #58) that
  // silent-off is exactly how speakerphone echo re-enters.
  // Exact makes the grant FAIL where AEC cannot be applied,
  // and the ladder below then tries the ideal form before
  // ever giving up on AEC. iOS Safari specifics: Safari
  // honours echoCancellation inconsistently with HFP
  // (Bluetooth hands-free) mics and may reject the exact rung
  // there — the ideal rung is the iOS landing spot, and the
  // applied settings are verified after grant either way
  // (enforceEchoCancellation + micSettings diag).
  echoCancellation: { exact: true },
  noiseSuppression: false,
  autoGainControl: true,
  channelCount: 1,
};

/** Grant fallback ladder (Dec 13 echo audit + hardening): host
 * and guest run the SAME getMic, so both ask for AEC first —
 * exact, then ideal (AGC dropped, the constraint most likely
 * to fight an iOS/HFP grant), and only then processing
 * EXPLICITLY off. The old fallback jumped straight to
 * echoCancellation:false when the processed grant failed,
 * losing AEC entirely on exactly the path where echo is
 * worst, while the voice-over now plays with the mic open
 * (overlap rule). The silent-mic reacquire escape still goes
 * straight to explicit-off: there AEC over-suppression IS the
 * suspected fault (round 12). */
export const MIC_CONSTRAINT_LADDER: MediaTrackConstraints[] = [
  STT_MIC_CONSTRAINTS,
  {
    echoCancellation: true,
    noiseSuppression: false,
    // Dec 13 holding round: AGC stays ON on the ideal rung.
    // Dropping it here was the quiet-host mechanism: phones
    // landing on this rung captured at rms 0.002-0.006, under
    // every 0.02 gate. If this grant fails, rung 3 still lands.
    autoGainControl: true,
    channelCount: 1,
  },
  { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
];
/** The explicit-off rung, named for the silent-mic escape. */
export const MIC_CONSTRAINTS_PROCESSING_OFF: MediaTrackConstraints =
  MIC_CONSTRAINT_LADDER[2];

/** Applied mic settings, as reported by the track itself —
 * the phone-test proof of which ladder rung landed and
 * whether AEC is actually on (requested != applied on iOS). */
export interface MicSettingsSnapshot {
  echoCancellation: boolean | null;
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
  sampleRate: number | null;
  channelCount: number | null;
  /** Chrome exposes the AEC kind ("system" / "browser"). */
  echoCancellationType: string | null;
}

export function micSettingsSnapshot(
  track: MediaStreamTrack | null | undefined,
): MicSettingsSnapshot | null {
  if (!track) return null;
  try {
    const st = track.getSettings() as MediaTrackSettings & {
      echoCancellationType?: string;
    };
    return {
      echoCancellation: st.echoCancellation ?? null,
      noiseSuppression: st.noiseSuppression ?? null,
      autoGainControl: st.autoGainControl ?? null,
      sampleRate: st.sampleRate ?? null,
      channelCount: st.channelCount ?? null,
      echoCancellationType: st.echoCancellationType ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Post-grant AEC enforcement: if the grant landed with AEC
 * off even though an EC-on rung was asked for (iOS Safari can
 * silently ignore the constraint), try once to switch it on
 * in place via applyConstraints. Best-effort — a refusal
 * leaves the track exactly as granted (never worse, mic never
 * held), and the returned snapshot says honestly what landed.
 * Never called for the explicit-off rung (silent-mic escape:
 * AEC over-suppression is the suspected fault there).
 */
export async function enforceEchoCancellation(
  track: MediaStreamTrack | null | undefined,
): Promise<MicSettingsSnapshot | null> {
  const before = micSettingsSnapshot(track);
  if (!track || !before) return before;
  // Dec 13 holding: enforce AGC too — a grant that landed with
  // AGC silently off captures quiet speech under every gate.
  if (before.echoCancellation !== false && before.autoGainControl !== false) return before;
  try {
    await track.applyConstraints({ echoCancellation: true, autoGainControl: true });
  } catch {
    /* refused — the granted track stands */
  }
  return micSettingsSnapshot(track);
}

/** Dec 13 holding + parity QA D6: gain for a decoded turn
 * before it is sent to a chunked STT leg. Quiet iOS capture
 * transcribes poorly; normalise peak toward 0.7 with a 16x
 * cap. The old shape was a CLIFF: gain 1 below rms 0.0015,
 * 16x at 0.0016 — host speech at rms ~0.0014 (peak 65/32767)
 * left completely un-normalised. Now the gain RAMPS in
 * between rms 0.0006 (near-silence, left alone — amplifying
 * room noise invents speech) and 0.0015 (full gain), so
 * 0.0014 and 0.0016 differ by a few percent, not 16x. */
export function quietSpeechGain(peak: number, rms: number): number {
  if (!(peak > 0) || rms <= 0.0006) return 1;
  const full = Math.min(16, Math.max(1, 0.7 / peak));
  const ramp = Math.min(1, (rms - 0.0006) / 0.0009);
  return 1 + (full - 1) * ramp;
}

/** Speech energy of a sample buffer: RMS of the loudest 30%
 * of 100 ms windows. The whole-window RMS dilutes a quiet
 * sentence with the silence around it inside the turn window,
 * which pushed genuine quiet speech under the gain floor. */
export function speechWindowRms(
  samples: ArrayLike<number>,
  windowSamples: number,
  scale = 1,
): number {
  if (samples.length === 0 || windowSamples <= 0) return 0;
  const windows: number[] = [];
  for (let start = 0; start < samples.length; start += windowSamples) {
    const end = Math.min(samples.length, start + windowSamples);
    let sum = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i] / scale;
      sum += v * v;
    }
    windows.push(Math.sqrt(sum / (end - start)));
  }
  windows.sort((a, b) => b - a);
  const take = Math.max(1, Math.ceil(windows.length * 0.3));
  let sum = 0;
  for (let i = 0; i < take; i++) sum += windows[i] * windows[i];
  return Math.sqrt(sum / take);
}

/** Encode 16 kHz mono Float32 PCM as a WAV blob (audio/wav —
 * the container every chunked leg accepts; iOS mp4 named .webm
 * was the deterministic upstream-400 shape). */
export function encodeWav16kMono(pcm: Float32Array): Blob {
  const samples = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const v = Math.max(-1, Math.min(1, pcm[i]));
    samples[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + samples.byteLength, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 16000 * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, samples.byteLength, true);
  return new Blob([header, samples.buffer as ArrayBuffer], { type: "audio/wav" });
}

/** Turn blob (webm/mp4) -> gain-normalised 16 kHz mono WAV. */
export async function blobToWav16k(blob: Blob, audioCtx: AudioContext): Promise<Blob> {
  const buf = await audioCtx.decodeAudioData(await blob.arrayBuffer());
  const channel = buf.getChannelData(0);
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < channel.length; i++) {
    const a = Math.abs(channel[i]);
    if (a > peak) peak = a;
    sum += channel[i] * channel[i];
  }
  void sum;
  const rms = speechWindowRms(channel, Math.max(1, Math.round(buf.sampleRate / 10)));
  const gain = quietSpeechGain(peak, rms);
  const pcm16 = resampleFloatToPcm16k(channel, buf.sampleRate);
  const pcm = new Float32Array(pcm16.length);
  for (let i = 0; i < pcm16.length; i++) {
    pcm[i] = Math.max(-1, Math.min(1, (pcm16[i] / 0x8000) * gain));
  }
  return encodeWav16kMono(pcm);
}

/** Bounded blobToWav16k: a hung decode falls through to the
 * next leg instead of stalling the turn. */
export async function blobToWav16kBounded(
  blob: Blob,
  audioCtx: AudioContext,
  timeoutMs = 5000,
): Promise<Blob> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      blobToWav16k(blob, audioCtx),
      new Promise<Blob>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error("decodeAudioData timed out") as Error & { code?: string };
          err.code = "V5_TIMEOUT";
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Stateful windowed-sinc decimator to 16 kHz Int16 PCM.
 * Feed Float32 chunks at `inputRate`; each push returns the
 * 16 kHz samples completed by that chunk (possibly none).
 * Upsampling (input below 16 kHz — a Bluetooth HFP mic at
 * 8 kHz) falls back to linear interpolation; there is no
 * aliasing to fight in that direction.
 */
export class Pcm16kResampler {
  private readonly step: number;
  private carry = new Float32Array(0);
  private pos = 0;

  constructor(private readonly inputRate: number) {
    this.step = inputRate / STT_CAPTURE_RATE;
  }

  push(input: Float32Array): Int16Array {
    if (input.length === 0) return new Int16Array(0);
    const merged = new Float32Array(this.carry.length + input.length);
    merged.set(this.carry, 0);
    merged.set(input, this.carry.length);
    this.carry = merged;
    const out: number[] = [];
    if (this.step >= 1) {
      // Decimate with a Hann-windowed sinc low-pass (cutoff
      // 7.6 kHz, radius 8 output samples): a plain window
      // average only attenuates a 12 kHz alias ~3x, the sinc
      // kernel ~100x while keeping the speech band flat
      // (unit-tested). Needs R samples of lookahead (0.5 ms).
      const radius = 8 * this.step;
      const fc = 0.475 / this.step; // cycles per input sample
      while (this.pos + this.step / 2 + radius < this.carry.length) {
        const center = this.pos + this.step / 2;
        let sum = 0;
        let weight = 0;
        for (let i = Math.ceil(center - radius); i <= Math.floor(center + radius); i++) {
          if (i < 0) continue;
          const d = i - center;
          const sinc = d === 0 ? 1 : Math.sin(2 * Math.PI * fc * d) / (2 * Math.PI * fc * d);
          const w = sinc * 0.5 * (1 + Math.cos((Math.PI * d) / radius));
          sum += this.carry[i] * w;
          weight += w;
        }
        out.push(weight !== 0 ? sum / weight : 0);
        this.pos += this.step;
      }
    } else {
      while (this.pos + 1 < this.carry.length) {
        const i = Math.floor(this.pos);
        const frac = this.pos - i;
        out.push(this.carry[i] + (this.carry[i + 1] - this.carry[i]) * frac);
        this.pos += this.step;
      }
    }
    const consumed = Math.floor(this.pos);
    if (consumed > 0) {
      this.carry = this.carry.slice(consumed);
      this.pos -= consumed;
    }
    const pcm = new Int16Array(out.length);
    for (let n = 0; n < out.length; n++) {
      const s = Math.max(-1, Math.min(1, out[n]));
      pcm[n] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return pcm;
  }
}

/** One-shot resample (turn-blob decode → 16 kHz PCM). */
export function resampleFloatToPcm16k(input: Float32Array, inputRate: number): Int16Array {
  return new Pcm16kResampler(inputRate).push(input);
}

/**
 * AudioWorklet processor source: decimate (windowed-sinc,
 * same algorithm as Pcm16kResampler) and coalesce into
 * STT_CAPTURE_FRAME_SAMPLES frames before posting — 50
 * messages/s instead of ~375. A partial frame is held only
 * until the next render quantum completes it (≤20 ms); the
 * worklet is fed continuously (silence included), so frames
 * never stall waiting for speech.
 */
export function captureWorkletSource(processorName: string): string {
  return `
class SttCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / ${STT_CAPTURE_RATE};
    this.pos = 0;
    this.carry = new Float32Array(0);
    this.frame = [];
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;
    const merged = new Float32Array(this.carry.length + input.length);
    merged.set(this.carry, 0);
    merged.set(input, this.carry.length);
    this.carry = merged;
    if (this.step >= 1) {
      const radius = 8 * this.step;
      const fc = 0.475 / this.step;
      while (this.pos + this.step / 2 + radius < this.carry.length) {
        const center = this.pos + this.step / 2;
        let sum = 0;
        let weight = 0;
        for (let i = Math.ceil(center - radius); i <= Math.floor(center + radius); i++) {
          if (i < 0) continue;
          const d = i - center;
          const sinc = d === 0 ? 1 : Math.sin(2 * Math.PI * fc * d) / (2 * Math.PI * fc * d);
          const w = sinc * 0.5 * (1 + Math.cos((Math.PI * d) / radius));
          sum += this.carry[i] * w;
          weight += w;
        }
        this.frame.push(weight !== 0 ? sum / weight : 0);
        this.pos += this.step;
      }
    } else {
      while (this.pos + 1 < this.carry.length) {
        const i = Math.floor(this.pos);
        const frac = this.pos - i;
        this.frame.push(this.carry[i] + (this.carry[i + 1] - this.carry[i]) * frac);
        this.pos += this.step;
      }
    }
    const consumed = Math.floor(this.pos);
    if (consumed > 0) {
      this.carry = this.carry.slice(consumed);
      this.pos -= consumed;
    }
    while (this.frame.length >= ${STT_CAPTURE_FRAME_SAMPLES}) {
      const chunk = this.frame.splice(0, ${STT_CAPTURE_FRAME_SAMPLES});
      const pcm = new Int16Array(chunk.length);
      for (let n = 0; n < chunk.length; n++) {
        const s = Math.max(-1, Math.min(1, chunk[n]));
        pcm[n] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor('${processorName}', SttCaptureProcessor);
`;
}

/** Dec 13 fine-tune (re-QA R3): shared opening words between
 * two cumulative transcript versions, punctuation/case-blind. */
function sharedOpeningWords(a: string, b: string): number {
  const norm = (t: string) =>
    t.trim().toLowerCase().replace(/[.,!?;:।"“”]/g, "").split(/\s+/).filter(Boolean);
  const aw = norm(a);
  const bw = norm(b);
  let n = 0;
  while (n < aw.length && n < bw.length && aw[n] === bw[n]) n++;
  return n;
}
/** A cumulative restatement that REVISES an earlier word
 * ("We will go tomorrow" -> "We will go today morning")
 * shares most of its opening with the held text and is
 * comparably long — it replaces, never appends whole (the
 * doubled-opening row). A short fragment that merely starts
 * with the same words is not a restatement. */
function isCumulativeRevision(held: string, next: string): boolean {
  const heldList = held.trim().split(/\s+/).filter(Boolean);
  const nextList = next.trim().split(/\s+/).filter(Boolean);
  const heldWords = heldList.length;
  const nextWords = nextList.length;
  if (heldWords < 3 || nextWords < heldWords - 1) return false;
  // QA D2: a completed sentence (terminal punctuation) is
  // never revised away by the next segment restating its
  // opening — that is new speech, append it.
  if (/[.!?।]$/.test(held.trim())) return false;
  const shared = sharedOpeningWords(held, next);
  if (shared >= 2 && shared >= Math.ceil(Math.min(heldWords, nextWords) / 2)) {
    return true;
  }
  // Early-word revision ("Tomorrow..." -> "Today...") is
  // indistinguishable from a genuine subject-swap segment
  // ("Rakesh will come home" + "Priya will come home") —
  // preserve speech; doubling there is the bounded residual.
  return false;
}

/**
 * Merge a rolling interim transcript with the finals already
 * accumulated for the turn. Interim text from the Live API is
 * cumulative for the current segment (it grows and revises),
 * while final segments append. Shapes handled:
 *  - interim empty → finals stand.
 *  - interim already contains the finals (cumulative whole
 *    turn) → interim is the display text.
 *  - finals already end with the interim (stale repeat) →
 *    finals stand.
 *  - otherwise the interim is the current segment growing
 *    after the finals → finals + interim.
 */
export function mergeInterimTranscript(finalsText: string, interimText: string): string {
  const finals = finalsText.trim();
  const interim = interimText.trim();
  if (!interim) return finals;
  if (!finals) return interim;
  if (interim.startsWith(finals)) return interim;
  if (finals.endsWith(interim)) return finals;
  // Stale interim that is only a prefix of the finals (QA Dec 12):
  // appending it would duplicate the opening words.
  if (finals.startsWith(interim + " ")) return finals;
  // Dec 13 fine-tune (R3): interim restates the whole turn with
  // a revised word — it is the display text, not an append.
  if (isCumulativeRevision(finals, interim)) return interim;
  return `${finals} ${interim}`;
}

/**
 * Append a FINAL segment (QA Dec 12): finals always append — a
 * repeated segment ("yes" + "yes", "thank you" + "you") is real
 * speech, not a stale interim, and must not be dropped by the
 * interim merge rule. The one exception is a cumulative final
 * that restates the whole turn: recognised when an interim was
 * streaming and the final extends the finals-so-far.
 */
/**
 * Accumulate one transcription DELTA into the held turn text
 * (Dec 13 parity QA D3). Live deltas arrive in three shapes
 * and the old append doubled two of them:
 *  - cumulative restatement: delta restates the whole turn so
 *    far and extends it ("మనం రేపు" then "మనం రేపు ఉదయం
 *    వెళ్దాం") — the delta REPLACES, never appends whole.
 *  - stale/shorter restatement: delta is a prefix of what is
 *    held — held text stands.
 *  - fragment: only the new words ("go tomorrow", possibly
 *    with a leading space, possibly overlapping the held tail
 *    by >=2 words: "will go to" + "go to office").
 * Exact-equal delta is a restatement, not a repeated word (a
 * genuine repeat arrives as a fragment or inside a cumulative
 * delta). `raw` mode is for modelTurn token text: fragments
 * concatenate with NO added space (documented Live pattern),
 * cumulative/overlap rules still apply.
 */
export function appendTranscriptionDelta(
  accumulated: string,
  delta: string,
  mode: "words" | "raw" = "words",
): string {
  if (!delta) return accumulated;
  if (!accumulated.trim()) return mode === "raw" ? delta : delta.trim();
  const acc = accumulated.trim();
  const next = delta.trim();
  if (!next) return accumulated;
  if (next === acc) return accumulated;
  // Cumulative restatement extending the held text.
  if (next.startsWith(acc)) {
    const boundary = next[acc.length] ?? "";
    if (mode === "raw" || boundary === "" || /[\s.,!?;:]/.test(boundary)) {
      return mode === "raw" ? delta : next;
    }
  }
  // Stale restatement: held text already contains the delta
  // as its opening (shorter cumulative) — never re-append.
  if (acc.startsWith(next) && /[\s.,!?;:]/.test(acc[next.length] ?? " ")) {
    return accumulated;
  }
  if (mode === "words") {
    // Dec 13 fine-tune (R3): cumulative revision — delta
    // restates the turn with an earlier word changed. Replace;
    // appending whole doubled the opening on screen.
    if (isCumulativeRevision(acc, next)) return next;
    // Overlapping fragment: held tail words == delta head
    // words (>=2 — a 1-word overlap is a genuine repeat).
    const accWords = acc.split(/\s+/);
    const nextWords = next.split(/\s+/);
    const maxOverlap = Math.min(accWords.length, nextWords.length - 1);
    for (let k = maxOverlap; k >= 2; k--) {
      if (accWords.slice(-k).join(" ") === nextWords.slice(0, k).join(" ")) {
        return `${acc} ${nextWords.slice(k).join(" ")}`;
      }
    }
    if (/^[\s.,!?;:]/.test(delta) || /[\s(]$/.test(accumulated)) {
      return `${acc}${/^[.,!?;:]/.test(next) ? "" : " "}${next}`;
    }
    return `${acc} ${next}`;
  }
  return accumulated + delta;
}

export function appendFinalSegment(
  finalsText: string,
  segmentText: string,
  interimText = "",
): string {
  const finals = finalsText.trim();
  const segment = segmentText.trim();
  if (!segment) return finals;
  if (!finals) return segment;
  const interim = interimText.trim();
  if (
    interim &&
    segment.length > finals.length &&
    segment.startsWith(finals) &&
    /[\s.,!?;:]/.test(segment[finals.length] ?? " ")
  ) {
    return segment;
  }
  return `${finals} ${segment}`;
}

/**
 * Normalise a recorded-audio mime type for upstream STT APIs.
 * MediaRecorder types carry codec parameters
 * ("audio/webm;codecs=opus"); some upload paths lose the type
 * entirely ("application/octet-stream" / ""). Upstreams reject
 * unknown types with an opaque 400 (measured Dec 12:
 * gemini-transcribe 502/upstream-400 on octet-stream, 200 on
 * audio/webm), so strip parameters and map the unknowns to
 * the container the recorder actually produces.
 */
export function normalizeAudioMime(mimeType: string | null | undefined): string {
  const base = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (base === "audio/x-wav" || base === "audio/wave" || base === "audio/vnd.wave") return "audio/wav";
  if (base.startsWith("audio/")) return base;
  return "audio/webm";
}

/** Dec 13 holding: filename must match the container — iOS
 * records mp4; naming those bytes turn.webm made Whisper /
 * Gemini reject the shape deterministically (upstream 400). */
export function audioFilenameForMime(mimeType: string): string {
  const m = (mimeType || "").toLowerCase();
  if (m.includes("mp4") || m.includes("m4a")) return "turn.m4a";
  if (m.includes("wav")) return "turn.wav";
  if (m.includes("ogg")) return "turn.ogg";
  if (m.includes("mpeg") || m.includes("mp3")) return "turn.mp3";
  return "turn.webm";
}

/**
 * Dec 13 parity round — THE deterministic-400 root cause.
 *
 * The engines sliced ONE continuous MediaRecorder with a
 * 250 ms timeslice and concatenated the chunks since the last
 * flush into the turn blob. Only the FIRST turn's blob carries
 * the container header (webm EBML / mp4 ftyp+moov); every later
 * turn is headerless mid-stream bytes named turn.webm/turn.m4a.
 * Whisper, OpenRouter input_audio and Gemini inlineData all
 * reject that shape deterministically (phone log 16:53-16:56:
 * OpenRouter 400 x5/device, Groq Whisper 400 x5, Gemini
 * transcribe 400 x4/device — every chunked leg, both phones,
 * while the first turn of a session could succeed). The holding
 * round fixed the FILENAME; the bytes were still not a file.
 * decodeAudioData on headerless bytes fails too, which is why
 * the Gemini WAV conversion fell back to raw mp4 and 415/400'd.
 *
 * Fix: turn audio for EVERY chunked leg is sliced from the
 * captured 16 kHz PCM (the same frames streamed to Live) and
 * encoded as a self-contained gain-normalised WAV. No recorder
 * container ever reaches an upstream again.
 */
export class TurnPcmBuffer {
  private chunks: Array<{ atMs: number; pcm: Int16Array }> = [];
  private totalSamples = 0;
  /** Keep at most this much audio (a max turn is 15 s; 25 s
   * covers the window plus flush/queue lag). */
  private readonly maxSamples = STT_CAPTURE_RATE * 25;

  push(pcm: Int16Array, atMs = Date.now()): void {
    if (pcm.length === 0) return;
    this.chunks.push({ atMs, pcm });
    this.totalSamples += pcm.length;
    while (this.totalSamples > this.maxSamples && this.chunks.length > 1) {
      this.totalSamples -= this.chunks.shift()!.pcm.length;
    }
  }

  /** Samples captured at/after `startMs` (chunk granularity
   * 20 ms — a chunk straddling the boundary is included whole,
   * ≤20 ms of pre-window audio, never a cut word onset). */
  sliceFrom(startMs: number): Int16Array {
    const parts = this.chunks.filter((c) => c.atMs + 20 >= startMs);
    const total = parts.reduce((n, c) => n + c.pcm.length, 0);
    const out = new Int16Array(total);
    let off = 0;
    for (const part of parts) {
      out.set(part.pcm, off);
      off += part.pcm.length;
    }
    return out;
  }

  /** Dec 24 EN pickup: speech evidence from the ACTUAL PCM
   * frames (every sample), not the analyser's sparse 10 ms
   * snapshot every 100 ms — that read rms 0.0004 while Live
   * heard "My translation is not working", so the guard
   * retracted real English. speechMs = 100 ms windows at/above
   * gate. */
  statsFrom(startMs: number, gate: number): { rms: number; peakRms: number; speechMs: number } {
    const pcm = this.sliceFrom(startMs);
    if (pcm.length === 0) return { rms: 0, peakRms: 0, speechMs: 0 };
    const win = STT_CAPTURE_RATE / 10;
    let peakRms = 0; let speechMs = 0;
    for (let start = 0; start < pcm.length; start += win) {
      const end = Math.min(pcm.length, start + win);
      let sum = 0;
      for (let i = start; i < end; i++) { const v = pcm[i] / 0x8000; sum += v * v; }
      const r = Math.sqrt(sum / (end - start));
      if (r > peakRms) peakRms = r;
      if (r >= gate) speechMs += 100;
    }
    return { rms: speechWindowRms(pcm, win, 0x8000), peakRms, speechMs };
  }

  /** Gain-normalised WAV for the turn window, or null when no
   * PCM was captured (capture node dead) — the caller must NOT
   * substitute a headerless recorder blob. */
  wavFrom(startMs: number): Blob | null {
    const pcm = this.sliceFrom(startMs);
    if (pcm.length < STT_CAPTURE_RATE / 10) return null; // <100 ms: no audio
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) {
      const v = pcm[i] / 0x8000;
      const a = Math.abs(v);
      if (a > peak) peak = a;
      sum += v * v;
    }
    void sum;
    const rms = speechWindowRms(pcm, STT_CAPTURE_RATE / 10, 0x8000);
    const gain = quietSpeechGain(peak, rms);
    const floats = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      floats[i] = Math.max(-1, Math.min(1, (pcm[i] / 0x8000) * gain));
    }
    return encodeWav16kMono(floats);
  }

  clear(): void {
    this.chunks = [];
    this.totalSamples = 0;
  }
}

/** The one payload shape every chunked STT leg sends (Dec 13
 * parity): WAV bytes, turn.wav filename, audio/wav mime,
 * language "auto" (code-mix — never pin the declared language).
 * Pure descriptor so unit tests pin filename/mime/fields per
 * leg without a network. */
export interface SttLegPayload {
  filename: string;
  mimeType: string;
  fields: Record<string, string>;
}

export function sttLegPayload(
  leg: "openrouter" | "groq-whisper" | "gemini-transcribe" | "live-chunk",
  audio: Blob,
  context?: string[],
  speakerLang?: string,
): SttLegPayload {
  // Dec 13 parity QA D6: the pin ENFORCES WAV. Deriving
  // filename/mime from audio.type meant a future caller
  // passing a webm/mp4 recorder blob silently reintroduced
  // the deterministic-400 headerless-slice shape. Every leg
  // call site is try-wrapped, so refusing here fails that leg
  // fast (next leg / dead-fallback) with no upstream burn.
  const type = (audio.type || "").toLowerCase();
  if (!type.includes("wav") && !type.includes("wave")) {
    throw new Error(`stt leg ${leg} requires WAV turn audio, got "${audio.type || "unknown"}"`);
  }
  const fields: Record<string, string> = { language: "auto" };
  // Dec 13 accent round: the speaker's SELECTED language rides
  // as a hint (never a pin — language stays "auto" for
  // code-mix) so accented/fast speech primes the leg toward
  // the right language instead of mis-detecting it.
  if (speakerLang && ["hi", "te", "gu", "en"].includes(speakerLang)) {
    fields.speakerLang = speakerLang;
  }
  if (leg === "openrouter" && context && context.length > 0) {
    fields.context = JSON.stringify(context);
  }
  return { filename: "turn.wav", mimeType: "audio/wav", fields };
}

/** Build the multipart body from the pinned payload shape. */
export function buildSttFormData(
  leg: "openrouter" | "groq-whisper" | "gemini-transcribe" | "live-chunk",
  audio: Blob,
  context?: string[],
  speakerLang?: string,
): FormData {
  const payload = sttLegPayload(leg, audio, context, speakerLang);
  const form = new FormData();
  form.append("file", audio, payload.filename);
  for (const [k, v] of Object.entries(payload.fields)) form.append(k, v);
  return form;
}

/** Sanitised upstream error detail for server logs/responses:
 * provider message only, truncated, key-shaped strings and
 * bearer tokens stripped. Never returns audio or key material. */
export function sanitizedUpstreamDetail(raw: unknown): string | undefined {
  let text = "";
  if (typeof raw === "string") text = raw;
  else if (raw && typeof raw === "object") {
    const err = (raw as { error?: unknown }).error;
    if (typeof err === "string") text = err;
    else if (err && typeof err === "object") {
      const m = (err as { message?: unknown }).message;
      const c = (err as { code?: unknown }).code;
      const t = (err as { type?: unknown }).type;
      text = [c, t, m]
        .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
        .join(": ");
    } else {
      const m = (raw as { message?: unknown }).message;
      if (typeof m === "string") text = m;
    }
  }
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [redacted]")
    .replace(/\b(sk|gsk|AIza)[A-Za-z0-9._\-]{8,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  return text || undefined;
}
