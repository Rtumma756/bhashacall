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
    autoGainControl: false,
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
  if (!track || !before || before.echoCancellation !== false) return before;
  try {
    await track.applyConstraints({ echoCancellation: true });
  } catch {
    /* refused — the granted track stands */
  }
  return micSettingsSnapshot(track);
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
  if (base.startsWith("audio/")) return base;
  return "audio/webm";
}
