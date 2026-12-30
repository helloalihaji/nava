// 16 kHz mono Float32 microphone capture pipeline hardened for iOS Safari / Mobile WebKit:
// - Unlocks & resumes AudioContext from BOTH "suspended" and iOS-specific "interrupted" states
// - Connects AudioWorkletNode through a 0-gain sink so WebKit never suspends/GCs the processor
// - Cleanly stops each AudioWorkletProcessor (returning false) & closes its MessagePort on teardown
// - Uses a monotonic generation counter so cancelled/overlapping starts never leak dual streams
// - Monitors MediaStreamTrack "ended" so dead tracks never show a fake listening state

export interface MicChunkInfo {
  pcm: Float32Array;
  rms: number;
  peak: number;
}

export interface MicCallbacks {
  onChunk: (info: MicChunkInfo) => void;
  onError?: (err: Error) => void;
}

export class MicAbortedError extends Error {
  constructor() {
    super("Microphone start aborted");
    this.name = "MicAbortedError";
  }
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
    this.stopped = false;
    this.port.onmessage = (ev) => {
      if (ev.data && ev.data.type === "stop") this.stopped = true;
    };
  }
  process(inputs) {
    if (this.stopped) return false;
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
  return { rms: Math.sqrt(sumSq / (pcm.length || 1)), peak };
}

export class MicCapture {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioNode | null = null;
  private silentGain: GainNode | null = null;
  private active = false;
  private gen = 0;
  private callbacks: MicCallbacks | null = null;
  private workletRegistered = false;

  /**
   * Call synchronously inside pointerdown / click so iOS Safari unlocks Web Audio
   * from BOTH "suspended" and iOS-specific "interrupted" states.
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
    // Note: iOS Safari has a 4th AudioContextState: "interrupted" — checking !== "running" covers both!
    if (this.ctx.state !== "running") {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  async start(callbacks: MicCallbacks): Promise<void> {
    this.stop();
    const myGen = ++this.gen;
    this.callbacks = callbacks;
    this.active = true;

    const ctx = this.unlockAudioContext();
    await this.openStream(ctx, myGen);
  }

  private isStale(myGen: number): boolean {
    return !this.active || myGen !== this.gen;
  }

  private async openStream(ctx: AudioContext, myGen: number): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone capture is not supported in this browser (HTTPS required).");
    }

    // Request clean mono audio inside the user gesture (with single fallback if constraints fail).
    // Never reopen getUserMedia() asynchronously later outside a gesture (breaks iOS AVAudioSession).
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: true,
        },
      });
    } catch (primaryErr) {
      if (this.isStale(myGen)) throw new MicAbortedError();
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        throw primaryErr;
      }
    }

    if (this.isStale(myGen)) {
      stream.getTracks().forEach((t) => t.stop());
      throw new MicAbortedError();
    }

    // Resume from "suspended" OR iOS "interrupted"
    if (ctx.state !== "running") {
      try {
        await ctx.resume();
      } catch {
        // Recreate AudioContext if stuck permanently in an interrupted/broken state
        try {
          await ctx.close();
        } catch {
          // ignore
        }
        this.ctx = null;
        this.workletRegistered = false;
        ctx = this.unlockAudioContext();
        if (ctx.state !== "running") await ctx.resume();
      }
    }

    if (this.isStale(myGen)) {
      stream.getTracks().forEach((t) => t.stop());
      throw new MicAbortedError();
    }

    this.stream = stream;
    const track = stream.getAudioTracks()[0];
    if (track) {
      track.addEventListener("ended", () => {
        if (!this.isStale(myGen)) {
          this.callbacks?.onError?.(new Error("Microphone stream was interrupted by the system."));
        }
      });
    }

    const source = ctx.createMediaStreamSource(stream);
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    this.source = source;
    this.silentGain = silentGain;

    const handlePcm = (pcm: Float32Array) => {
      if (this.isStale(myGen) || !this.callbacks) return;
      const { rms, peak } = computeLevels(pcm);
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
        if (this.isStale(myGen)) {
          this.teardownNodes();
          throw new MicAbortedError();
        }
        const workletNode = new AudioWorkletNode(ctx, "nava-resampler");
        workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => handlePcm(ev.data);
        // Connect through 0-gain sink to destination so WebKit never suspends/GCs the worklet
        source.connect(workletNode);
        workletNode.connect(silentGain);
        silentGain.connect(ctx.destination);
        this.node = workletNode;
        return;
      } catch (err) {
        if (err instanceof MicAbortedError) throw err;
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

    sp.onaudioprocess = (ev) => {
      if (this.isStale(myGen)) return;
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
    if (this.node) {
      if (typeof AudioWorkletNode !== "undefined" && this.node instanceof AudioWorkletNode) {
        try {
          this.node.port.postMessage({ type: "stop" });
          this.node.port.onmessage = null;
          this.node.port.close();
        } catch {
          // ignore
        }
      } else if ("onaudioprocess" in this.node) {
        (this.node as ScriptProcessorNode).onaudioprocess = null;
      }
    }
    try {
      this.source?.disconnect();
      this.node?.disconnect();
      this.silentGain?.disconnect();
    } catch {
      // ignore
    }
    this.source = null;
    this.node = null;
    this.silentGain = null;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }

  stop() {
    this.gen++;
    this.active = false;
    this.callbacks = null;
    this.teardownNodes();
  }

  isRunning(): boolean {
    return this.active;
  }
}
