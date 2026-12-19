/**
 * JTCE-R1 AudioWorklet tap for the ACTUAL playback path.
 *
 * Flag-off: callers never import-invoke this; sources connect
 * straight to destination exactly as before. Flag-on (?jtce=1):
 * the source routes src -> tap worklet -> destination. The
 * processor is a bit-transparent passthrough that reports the
 * graph frames it rendered, batched, plus a flush reply. It
 * retains no audio and posts only frame ranges.
 *
 * Honesty: if the module is not loaded before the segment must
 * start, attach returns null and the caller plays direct — that
 * segment's evidence stays unknown/estimated, never upgraded.
 * getOutputTimestamp (where available) is captured as an
 * ESTIMATE only; it never completes a segment.
 */
import type { GraphQuantumAck, OutputTimestampEstimate } from "./rendered-range";

export const RENDERED_TAP_PROCESSOR = "jtce-rendered-tap";

/** Passthrough processor: copies input to output verbatim and
 * reports rendered graph-frame batches. Exported for tests. */
export const RENDERED_TAP_WORKLET = `
class JtceRenderedTap extends AudioWorkletProcessor {
  constructor(options) {
    super();
    // Armed window [startFrame, endFrame]: quanta outside it are
    // graph-clock passage / silence, NEVER rendering evidence.
    const o = (options && options.processorOptions) || {};
    this.startFrame = Number.isInteger(o.startFrame) ? o.startFrame : 0;
    this.endFrame = Number.isInteger(o.endFrame) ? o.endFrame : Infinity;
    this.batchStart = null;
    this.quanta = 0;
    this.sourceNonZero = 0;
    this.sourcePresent = false;
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === "flush") {
        // Disarm FIRST: post-flush silence quanta must never report.
        this.endFrame = Math.min(currentFrame, this.endFrame);
        if (this.batchStart !== null && this.endFrame > this.batchStart)
          this.port.postMessage({ type: "quantum", graphStart: this.batchStart, graphEnd: this.endFrame, sourceNonZeroFrames: this.sourceNonZero, sourcePresent: this.sourcePresent });
        this.batchStart = null; this.quanta = 0;
        this.sourceNonZero = 0; this.sourcePresent = false;
      }
    };
  }
  process(inputs, outputs) {
    const input = inputs[0], output = outputs[0];
    for (let ch = 0; ch < output.length; ch++) {
      const src = input[Math.min(ch, input.length - 1)];
      if (src) output[ch].set(src); else output[ch].fill(0);
    }
    const frames = output[0] ? output[0].length : 128;
    // Source-backed validation: count non-silent source
    // frames; absent/zero input is not rendering evidence.
    if (input[0]) {
      this.sourcePresent = true;
      for (let i = 0; i < input[0].length; i++)
        if (input[0][i] !== 0) this.sourceNonZero++;
    }
    const qStart = Math.max(currentFrame, this.startFrame);
    const qEnd = Math.min(currentFrame + frames, this.endFrame);
    if (qEnd <= qStart) return true; // outside armed window: silence
    if (this.batchStart === null) this.batchStart = qStart;
    this.quanta += 1;
    // Batch ~8 quanta (~21 ms @48k) to bound message rate; ranges
    // are clamped to the armed segment window.
    if (this.quanta >= 8 || qEnd >= this.endFrame) {
      this.port.postMessage({ type: "quantum", graphStart: this.batchStart, graphEnd: qEnd, sourceNonZeroFrames: this.sourceNonZero, sourcePresent: this.sourcePresent });
      this.batchStart = null; this.quanta = 0;
      this.sourceNonZero = 0; this.sourcePresent = false;
    }
    return true;
  }
}
registerProcessor("${RENDERED_TAP_PROCESSOR}", JtceRenderedTap);
`;

type TapState = "loading" | "ready" | "failed";
const tapState = new WeakMap<BaseAudioContext, TapState>();

/** Preload the tap module (call at session start, flag-on only).
 * Never throws; failure leaves evidence unknown, playback intact. */
export function preloadRenderedTap(ctx: BaseAudioContext): void {
  try {
    if (tapState.has(ctx)) return;
    if (!ctx.audioWorklet || typeof AudioWorkletNode === "undefined") {
      tapState.set(ctx, "failed");
      return;
    }
    tapState.set(ctx, "loading");
    const url = URL.createObjectURL(
      new Blob([RENDERED_TAP_WORKLET], { type: "application/javascript" }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    Promise.race([
      ctx.audioWorklet.addModule(url),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("tap addModule timeout")), 5000);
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

export function renderedTapReady(ctx: BaseAudioContext): boolean {
  return tapState.get(ctx) === "ready";
}

export interface RenderedTapHandle {
  node: AudioWorkletNode;
  /** Ask the processor to flush its partial batch, then detach. */
  flushAndDetach(): void;
  detach(): void;
}

/**
 * Create a tap node for one segment. Returns null when the module
 * is not ready — caller MUST then connect direct and record the
 * segment tapInserted=false (unknown evidence, honest).
 */
export function createRenderedTap(
  ctx: AudioContext,
  identity: { segmentId: string; revisionId: string; generation: number },
  onAck: (ack: GraphQuantumAck) => void,
  window?: { startFrame: number; endFrame: number },
): RenderedTapHandle | null {
  if (!renderedTapReady(ctx)) return null;
  try {
    const node = new AudioWorkletNode(ctx, RENDERED_TAP_PROCESSOR, {
      numberOfInputs: 1, numberOfOutputs: 1,
      processorOptions: window ?? {},
    });
    node.port.onmessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; graphStart?: number; graphEnd?: number; sourceNonZeroFrames?: number; sourcePresent?: boolean };
      if (d?.type === "quantum" &&
          Number.isInteger(d.graphStart) && Number.isInteger(d.graphEnd)) {
        try {
          onAck({
            ...identity,
            graphStart: d.graphStart as number,
            graphEnd: d.graphEnd as number,
            sourceNonZeroFrames: d.sourceNonZeroFrames,
            sourcePresent: d.sourcePresent,
          });
        } catch { /* evidence must never break playback */ }
      }
    };
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      try { node.disconnect(); } catch { /* already gone */ }
      try { node.port.close(); } catch { /* ignore */ }
    };
    return {
      node,
      detach,
      flushAndDetach() {
        try { node.port.postMessage({ type: "flush" }); } catch { /* ignore */ }
        // Give the flush reply a beat to land before closing.
        setTimeout(detach, 120);
      },
    };
  } catch {
    return null;
  }
}

/** getOutputTimestamp where available — ESTIMATE only. */
export function outputTimestampEstimate(
  ctx: AudioContext,
  scheduledStartCtxTime: number,
  totalSamples: number,
): OutputTimestampEstimate {
  try {
    const fn = (ctx as AudioContext & {
      getOutputTimestamp?: () => { contextTime?: number; outputTimestamp?: number };
    }).getOutputTimestamp;
    if (typeof fn === "function") {
      const ts = fn.call(ctx);
      const contextTime = typeof ts?.contextTime === "number" ? ts.contextTime : null;
      const outputTimestamp =
        typeof ts?.outputTimestamp === "number" ? ts.outputTimestamp : null;
      const est = contextTime === null ? null
        : Math.max(0, Math.min(totalSamples,
            Math.round((contextTime - scheduledStartCtxTime) * ctx.sampleRate)));
      return { method: "getOutputTimestamp", contextTime, outputTimestamp, estimatedRenderedSamples: est };
    }
  } catch { /* fall through to elapsed estimate */ }
  const est = Math.max(0, Math.min(totalSamples,
    Math.round((ctx.currentTime - scheduledStartCtxTime) * ctx.sampleRate)));
  return {
    method: "currentTime-elapsed", contextTime: ctx.currentTime,
    outputTimestamp: null, estimatedRenderedSamples: est,
  };
}
