/**
 * JTCE-R2 AudioWorklet tap for the SOURCE capture path.
 *
 * Flag-off: callers never invoke this; the mic/engine-input
 * graph is byte-identical to before. Flag-on (?jtce=1): a
 * non-blocking side branch `source -> tap -> zero-gain -> dest`
 * observes the outgoing source audio BEFORE app VAD /
 * suppression / provider submission. The processor computes
 * per-batch RMS/peak and posts only {graphStart, graphEnd, rms,
 * peak} — no audio is retained, copied to the main thread, or
 * emitted in telemetry. The existing capture path is untouched
 * (side branch, not inline), so tap failure can never stall or
 * alter the audio the provider receives.
 *
 * Honesty: if the module is not loaded when capture starts,
 * attach returns null and the caller records tapInserted=false
 * (capture evidence unknown) — never upgraded after the fact.
 */

export const SOURCE_TAP_PROCESSOR = "jtce-source-tap";

/** Energy-only processor. Exported for tests. Batches ~8 quanta
 * (1024 frames ≈ 21 ms @48 kHz) to bound message rate; a flush
 * message emits the partial batch then disarms. */
export const SOURCE_TAP_WORKLET = `
class JtceSourceTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.armed = true;
    this.batchStart = null;
    this.batchEnd = null;
    this.quanta = 0;
    this.sumSq = 0;
    this.count = 0;
    this.peak = 0;
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === "flush") {
        this.emit();
        this.armed = false; // disarm: post-flush quanta never report
      }
    };
  }
  emit() {
    if (this.batchStart === null || this.count === 0) return;
    this.port.postMessage({
      type: "quantum",
      graphStart: this.batchStart,
      graphEnd: this.batchEnd,
      rms: Math.sqrt(this.sumSq / this.count),
      peak: this.peak,
    });
    this.batchStart = null; this.batchEnd = null;
    this.quanta = 0; this.sumSq = 0; this.count = 0; this.peak = 0;
  }
  process(inputs, outputs) {
    const input = inputs[0], output = outputs[0];
    // Bit-transparent passthrough (the branch ends in a
    // zero-gain sink; copying keeps the graph pulling).
    for (let ch = 0; ch < output.length; ch++) {
      const src = input[Math.min(ch, input.length - 1)];
      if (src) output[ch].set(src); else output[ch].fill(0);
    }
    if (!this.armed) return true;
    const ch0 = input[0];
    const frames = ch0 ? ch0.length : 128;
    if (this.batchStart === null) this.batchStart = currentFrame;
    this.batchEnd = currentFrame + frames;
    if (ch0) {
      for (let i = 0; i < ch0.length; i++) {
        const v = ch0[i];
        this.sumSq += v * v;
        const a = v < 0 ? -v : v;
        if (a > this.peak) this.peak = a;
      }
      this.count += ch0.length;
    } else {
      this.count += frames; // no input channel: digital silence
    }
    this.quanta += 1;
    if (this.quanta >= 8) this.emit();
    return true;
  }
}
registerProcessor("${SOURCE_TAP_PROCESSOR}", JtceSourceTap);
`;

type TapState = "loading" | "ready" | "failed";
const tapState = new WeakMap<BaseAudioContext, TapState>();

/** Preload the tap module (call at session start, flag-on only).
 * Never throws; failure leaves evidence unknown, audio intact. */
export function preloadSourceTap(ctx: BaseAudioContext): void {
  try {
    if (tapState.has(ctx)) return;
    if (!ctx.audioWorklet || typeof AudioWorkletNode === "undefined") {
      tapState.set(ctx, "failed");
      return;
    }
    tapState.set(ctx, "loading");
    const url = URL.createObjectURL(
      new Blob([SOURCE_TAP_WORKLET], { type: "application/javascript" }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    Promise.race([
      ctx.audioWorklet.addModule(url),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("source tap addModule timeout")), 5000);
      }),
    ]).then(
      () => tapState.set(ctx, "ready"),
      () => tapState.set(ctx, "failed"),
    ).finally(() => {
      if (timer) clearTimeout(timer);
      URL.revokeObjectURL(url);
    });
  } catch {
    tapState.set(ctx, "failed");
  }
}

export function sourceTapReady(ctx: BaseAudioContext): boolean {
  return tapState.get(ctx) === "ready";
}

export interface SourceTapQuantum {
  graphStart: number;
  graphEnd: number;
  rms: number;
  peak: number;
  /** Monotonic ms at receipt (≈ graphEnd on the main thread). */
  monoMs: number;
}

export interface SourceTapHandle {
  node: AudioWorkletNode;
  flushAndDetach(): void;
  detach(): void;
}

/**
 * Attach the tap as a side branch off `source`. Returns null
 * when the module is not ready — caller MUST record
 * tapInserted=false and leave the audio graph as-is.
 */
export function attachSourceTap(
  ctx: AudioContext,
  source: AudioNode,
  onQuantum: (q: SourceTapQuantum) => void,
): SourceTapHandle | null {
  if (!sourceTapReady(ctx)) return null;
  try {
    const node = new AudioWorkletNode(ctx, SOURCE_TAP_PROCESSOR, {
      numberOfInputs: 1, numberOfOutputs: 1,
    });
    const sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(node);
    node.connect(sink);
    sink.connect(ctx.destination);
    node.port.onmessage = (e: MessageEvent) => {
      const d = e.data as {
        type?: string; graphStart?: number; graphEnd?: number;
        rms?: number; peak?: number;
      };
      if (d?.type === "quantum" &&
          Number.isInteger(d.graphStart) && Number.isInteger(d.graphEnd) &&
          typeof d.rms === "number" && typeof d.peak === "number") {
        try {
          onQuantum({
            graphStart: d.graphStart as number,
            graphEnd: d.graphEnd as number,
            rms: d.rms, peak: d.peak,
            monoMs: performance.now(),
          });
        } catch { /* evidence must never break capture */ }
      }
    };
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      try { source.disconnect(node); } catch { /* already gone */ }
      try { node.disconnect(); } catch { /* already gone */ }
      try { sink.disconnect(); } catch { /* already gone */ }
      try { node.port.close(); } catch { /* ignore */ }
    };
    return {
      node,
      detach,
      flushAndDetach() {
        try { node.port.postMessage({ type: "flush" }); } catch { /* ignore */ }
        setTimeout(detach, 120);
      },
    };
  } catch {
    return null;
  }
}
