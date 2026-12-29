// 16 kHz mono Float32 microphone capture pipeline with iOS Safari AudioContext gesture unlock,
// AudioWorklet resampling (3-tap anti-alias + linear interpolation), ScriptProcessor fallback,
// and real-time RMS volume metering.

export interface MicChunkInfo {
  pcm: Float32Array;
  rms: number;
  peak: number;
}

export interface MicCallbacks {
  onChunk: (info: MicChunkInfo) => void;
  onStatus?: (msg: string) => void;
  onError?: (err: Error) => void;
}

const WORKLET_PROCESSOR_SRC = `
class NavaResampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.t = 0;
    this.prevRaw = 0;
    this.prevFilt = 0;
    this.out = [];
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || ch.length === 0) return true;
    const r = this.ratio;
    const n = ch.length;
    const x = new Float32Array(n);
    for (let j = 0; j < n; j++) {
      const a = j > 0 ? ch[j - 1] : this.prevRaw;
      const b = ch[j];
      const d = j + 1 < n ? ch[j + 1] : ch[j];
      x[j] = r >= 2 ? (a + b + d) / 3 : b;
    }
    let t = this.t;
    while (t < n - 1) {
      const k = Math.floor(t);
      const f = t - k;
      const a = k < 0 ? this.prevFilt : x[k];
      this.out.push(a + (x[k + 1] - a) * f);
      t += r;
    }
    this.t = t - n;
    this.prevRaw = ch[n - 1];
    this.prevFilt = x[n - 1];
    if (this.out.length >= 640) {
      const chunk = Float32Array.from(this.out);
      this.out.length = 0;
      this.port.postMessage(chunk, [chunk.buffer]);
    }
    return true;
  }
}
registerProcessor("nava-resampler", NavaResampler);
`;

function computeLevels(pcm: Float32Array): { rms: number; peak: number } {
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i];
    sumSq += v * v;
    const av = Math.abs(v);
    if (av > peak) peak = av;
  }
  const rms = Math.sqrt(sumSq / (pcm.length || 1));
  return { rms, peak };
}

export class MicCapture {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioNode | null = null;
  private active = false;
  private rawMode = true;
  private heardSamples = 0;
  private maxPeak = 0;
  private callbacks: MicCallbacks | null = null;
  private workletRegistered = false;

  /**
   * Call synchronously inside the user's pointerdown / click gesture
   * so iOS Safari unlocks Web Audio cleanly before any await.
   */
  unlockAudioContext(): AudioContext {
    if (!this.ctx || this.ctx.state === "closed") {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
      this.workletRegistered = false;
      this.ctx.addEventListener("statechange", () => {
        if (this.active && this.ctx && this.ctx.state !== "running" && this.ctx.state !== "closed") {
          void this.ctx.resume().catch(() => {});
        }
      });
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  async start(callbacks: MicCallbacks): Promise<void> {
    this.stop();
    this.callbacks = callbacks;
    this.active = true;
    this.rawMode = true;
    this.heardSamples = 0;
    this.maxPeak = 0;

    const ctx = this.unlockAudioContext();
    await this.openStream(ctx, true);
  }

  private async openStream(ctx: AudioContext, raw: boolean): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone capture is not supported in this browser (HTTPS required).");
    }

    const constraints: MediaStreamConstraints = {
      audio: raw
        ? {
            channelCount: 1,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          }
        : { channelCount: 1 },
    };

    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    if (!this.active) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    this.stream = stream;
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const source = ctx.createMediaStreamSource(stream);
    this.source = source;

    const handlePcm = (pcm: Float32Array) => {
      if (!this.active || !this.callbacks) return;
      const { rms, peak } = computeLevels(pcm);
      if (peak > this.maxPeak) this.maxPeak = peak;
      this.heardSamples += pcm.length;

      // Some mobile/desktop mic drivers emit pure zeros when browser audio processing is disabled.
      // After 2 seconds of near-zero audio in raw mode, seamlessly reopen with default processing.
      if (this.heardSamples >= 32_000 && this.maxPeak < 0.0008 && this.rawMode) {
        this.rawMode = false;
        this.heardSamples = 0;
        this.teardownNodes();
        this.openStream(ctx, false).catch((err) => {
          this.callbacks?.onError?.(err instanceof Error ? err : new Error(String(err)));
        });
        return;
      }

      this.callbacks.onChunk({ pcm, rms, peak });
    };

    if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
      try {
        if (!this.workletRegistered) {
          const blobUrl = URL.createObjectURL(
            new Blob([WORKLET_PROCESSOR_SRC], { type: "text/javascript" })
          );
          try {
            await ctx.audioWorklet.addModule(blobUrl);
            this.workletRegistered = true;
          } finally {
            URL.revokeObjectURL(blobUrl);
          }
        }
        const workletNode = new AudioWorkletNode(ctx, "nava-resampler");
        workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => handlePcm(ev.data);
        source.connect(workletNode);
        this.node = workletNode;
        return;
      } catch {
        // Fall through to ScriptProcessor fallback
      }
    }

    // ScriptProcessorNode fallback for environments without AudioWorklet
    const ratio = ctx.sampleRate / 16000;
    let phase = 0;
    let prevRaw = 0;
    let prevFilt = 0;
    const acc: number[] = [];
    const sp = ctx.createScriptProcessor(2048, 1, 1);
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    sp.onaudioprocess = (ev) => {
      const ch = ev.inputBuffer.getChannelData(0);
      const n = ch.length;
      const x = new Float32Array(n);
      for (let j = 0; j < n; j++) {
        const a = j > 0 ? ch[j - 1] : prevRaw;
        const b = ch[j];
        const d = j + 1 < n ? ch[j + 1] : ch[j];
        x[j] = ratio >= 2 ? (a + b + d) / 3 : b;
      }
      let t = phase;
      while (t < n - 1) {
        const k = Math.floor(t);
        const f = t - k;
        const a = k < 0 ? prevFilt : x[k];
        acc.push(a + (x[k + 1] - a) * f);
        t += ratio;
      }
      phase = t - n;
      prevRaw = ch[n - 1];
      prevFilt = x[n - 1];
      if (acc.length >= 640) {
        const chunk = Float32Array.from(acc);
        acc.length = 0;
        handlePcm(chunk);
      }
    };

    source.connect(sp);
    sp.connect(silentGain);
    silentGain.connect(ctx.destination);
    this.node = sp;
  }

  private teardownNodes() {
    try {
      this.source?.disconnect();
      this.node?.disconnect();
    } catch {
      // ignore
    }
    this.source = null;
    this.node = null;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }

  stop() {
    this.active = false;
    this.callbacks = null;
    this.teardownNodes();
  }

  isRunning(): boolean {
    return this.active;
  }
}
