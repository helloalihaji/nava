// Coordinates the 3 dedicated Web Workers (tinyasr, tinylid, tinytranslate) with PackStore.
// Guarantees strict single-ASR-model RAM budget on mobile Safari and clean worker messaging.

import {
  SHARED_PACKS,
  asrPackId,
  getLang,
  resolveAsrPlan,
  translatePackIds,
} from "../registry/languages";
import { packStore } from "../storage/packStore";
import {
  detectCapabilities,
  pickAsrWasm,
  pickTranslateWasm,
  type WasmCapabilities,
} from "../workers/wasmLoader";
import type { AsrEvent } from "../workers/asr.worker";

export interface LidResult {
  winner: string | null;
  speechSec: number;
  pA: number;
  pB: number;
  confidence: number;
  pairMass?: number;
}

export interface RuntimeInfo {
  asrThreads: number;
  asrVariant: string;
  translateThreads: number;
  translateVariant: string;
  crossOriginIsolated: boolean;
  lidReady: boolean;
  hasVadInLid: boolean;
  activeAsrModel: string | null;
}

export interface AsrEventEnvelope {
  turnId: number;
  events: AsrEvent[];
  reset?: boolean;
  lang?: string;
  finished?: boolean;
}

type Pending = { resolve: (val: unknown) => void; reject: (err: Error) => void };

export class EngineManager {
  readonly capabilities: WasmCapabilities;

  private asrWorker: Worker | null = null;
  private lidWorker: Worker | null = null;
  private trWorker: Worker | null = null;

  private asrReadyPromise: Promise<void> | null = null;
  private lidReadyPromise: Promise<void> | null = null;
  private trReadyPromise: Promise<void> | null = null;

  private asrReqSeq = 0;
  private asrPending = new Map<number, Pending>();
  private turnFinishWaiters = new Map<number, (events: AsrEvent[]) => void>();
  private asrEventListener: ((env: AsrEventEnvelope) => void) | null = null;

  private lidReqSeq = 0;
  private lidPending = new Map<number, Pending>();

  private trReqSeq = 0;
  private trPending = new Map<number, Pending>();
  private trStreamCallbacks = new Map<
    number,
    {
      onPartial?: (text: string) => void;
      resolve: (res: { text: string; ms: number; steps: number }) => void;
      reject: (err: Error) => void;
    }
  >();

  private loadedAsrFile: string | null = null;
  private coreLoaded = false;
  private loadedTrLangs = new Set<string>();
  private trSetupChain: Promise<void> = Promise.resolve();

  runtimeInfo: RuntimeInfo;

  constructor() {
    this.capabilities = detectCapabilities();
    this.runtimeInfo = {
      asrThreads: this.capabilities.asrThreads,
      asrVariant: "pending",
      translateThreads: this.capabilities.translateThreads,
      translateVariant: "pending",
      crossOriginIsolated: this.capabilities.crossOriginIsolated,
      lidReady: false,
      hasVadInLid: false,
      activeAsrModel: null,
    };
  }

  onAsrEvents(fn: (env: AsrEventEnvelope) => void) {
    this.asrEventListener = fn;
  }

  private handleAsrCrash(err: Error) {
    try {
      this.asrWorker?.terminate();
    } catch {
      // ignore
    }
    this.asrWorker = null;
    this.asrReadyPromise = null;
    this.loadedAsrFile = null;
    this.runtimeInfo.activeAsrModel = null;
    for (const [, p] of this.asrPending) p.reject(err);
    this.asrPending.clear();
    for (const [, w] of this.turnFinishWaiters) w([]);
    this.turnFinishWaiters.clear();
  }

  private handleLidCrash(err: Error) {
    try {
      this.lidWorker?.terminate();
    } catch {
      // ignore
    }
    this.lidWorker = null;
    this.lidReadyPromise = null;
    this.runtimeInfo.lidReady = false;
    for (const [, p] of this.lidPending) p.reject(err);
    this.lidPending.clear();
  }

  private handleTranslateCrash(err: Error) {
    try {
      this.trWorker?.terminate();
    } catch {
      // ignore
    }
    this.trWorker = null;
    this.trReadyPromise = null;
    this.coreLoaded = false;
    this.loadedTrLangs.clear();
    for (const [, p] of this.trPending) p.reject(err);
    this.trPending.clear();
    for (const [, cb] of this.trStreamCallbacks) cb.reject(err);
    this.trStreamCallbacks.clear();
  }

  /** Boot tinyasr worker (requires silero_vad.onnx.gz cached) */
  async ensureAsrWorker(): Promise<void> {
    if (this.asrReadyPromise) return this.asrReadyPromise;
    this.asrReadyPromise = (async () => {
      const [picked, vad] = await Promise.all([
        pickAsrWasm(this.capabilities.asrThreads),
        packStore.readDecompressed(SHARED_PACKS.vad.id),
      ]);
      this.runtimeInfo.asrVariant = picked.variant;

      const worker = new Worker(new URL("../workers/asr.worker.ts", import.meta.url), {
        type: "module",
      });
      this.asrWorker = worker;

      await new Promise<void>((resolve, reject) => {
        let booted = false;
        worker.onerror = (e) => {
          const err = new Error(e.message || "ASR worker crashed");
          this.handleAsrCrash(err);
          if (!booted) reject(err);
        };
        worker.onmessage = (ev: MessageEvent) => {
          const m = ev.data;
          if (m.type === "ready") {
            booted = true;
            this.runtimeInfo.asrThreads = m.threads;
            resolve();
          } else if (m.type === "modelLoaded" || m.type === "started" || m.type === "replayed") {
            if (m.file && !m.stale) {
              this.loadedAsrFile = m.file;
              this.runtimeInfo.activeAsrModel = m.file;
            }
            const p = this.asrPending.get(m.reqId);
            if (p) {
              this.asrPending.delete(m.reqId);
              p.resolve(m);
            }
          } else if (m.type === "modelUnloaded") {
            this.loadedAsrFile = null;
            this.runtimeInfo.activeAsrModel = null;
          } else if (m.type === "events") {
            this.asrEventListener?.({
              turnId: m.turnId,
              events: m.events,
              reset: m.reset,
              lang: m.lang,
              finished: m.finished,
            });
          } else if (m.type === "turnFinished" || m.type === "stopped") {
            const waiter = this.turnFinishWaiters.get(m.turnId);
            if (waiter) {
              this.turnFinishWaiters.delete(m.turnId);
              waiter(m.events || []);
            } else if (m.events?.length) {
              this.asrEventListener?.({
                turnId: m.turnId,
                events: m.events,
                finished: true,
              });
            }
          } else if (m.type === "error") {
            const err = new Error(m.text || "ASR worker error");
            if (m.turnId && this.turnFinishWaiters.has(m.turnId)) {
              const waiter = this.turnFinishWaiters.get(m.turnId)!;
              this.turnFinishWaiters.delete(m.turnId);
              waiter([]);
            }
            if (m.reqId && this.asrPending.has(m.reqId)) {
              const p = this.asrPending.get(m.reqId)!;
              this.asrPending.delete(m.reqId);
              p.reject(err);
            } else {
              console.error("[ASR]", err);
            }
          }
        };

        const transfers: Transferable[] = [picked.wasm, vad];
        if (picked.mt) transfers.push(picked.mt);
        worker.postMessage(
          { type: "init", wasm: picked.wasm, mt: picked.mt, threads: picked.threads, vad },
          transfers
        );
      });
    })().catch((err) => {
      this.asrReadyPromise = null;
      throw err;
    });
    return this.asrReadyPromise;
  }

  /** Boot tinylid worker (requires tinylid.bin.gz + silero_vad.onnx.gz cached) */
  async ensureLidWorker(): Promise<void> {
    if (this.lidReadyPromise) return this.lidReadyPromise;
    this.lidReadyPromise = (async () => {
      const [picked, model, vad] = await Promise.all([
        pickAsrWasm(1),
        packStore.readDecompressed(SHARED_PACKS.lid.id),
        packStore.readDecompressed(SHARED_PACKS.vad.id),
      ]);

      const worker = new Worker(new URL("../workers/lid.worker.ts", import.meta.url), {
        type: "module",
      });
      this.lidWorker = worker;

      await new Promise<void>((resolve, reject) => {
        let booted = false;
        worker.onerror = (e) => {
          const err = new Error(e.message || "LID worker crashed");
          this.handleLidCrash(err);
          if (!booted) reject(err);
        };
        worker.onmessage = (ev: MessageEvent) => {
          const m = ev.data;
          if (m.type === "ready") {
            booted = true;
            this.runtimeInfo.lidReady = true;
            this.runtimeInfo.hasVadInLid = Boolean(m.hasVad);
            resolve();
          } else if (m.type === "result") {
            const p = this.lidPending.get(m.id);
            if (p) {
              this.lidPending.delete(m.id);
              p.resolve(m as LidResult);
            }
          } else if (m.type === "error") {
            const p = this.lidPending.get(m.id);
            if (p) {
              this.lidPending.delete(m.id);
              p.reject(new Error(m.text));
            }
          }
        };

        worker.postMessage(
          { type: "init", wasm: picked.wasm, model, vad },
          [picked.wasm, model, vad]
        );
      });
    })().catch((err) => {
      this.lidReadyPromise = null;
      throw err;
    });
    return this.lidReadyPromise;
  }

  /** Boot tinytranslate worker (requires core.ttpack.gz cached) */
  async ensureTranslateWorker(): Promise<void> {
    if (this.trReadyPromise) return this.trReadyPromise;
    this.trReadyPromise = (async () => {
      const picked = await pickTranslateWasm(this.capabilities.translateThreads);
      this.runtimeInfo.translateVariant = picked.variant;

      const worker = new Worker(new URL("../workers/translate.worker.ts", import.meta.url), {
        type: "module",
      });
      this.trWorker = worker;

      await new Promise<void>((resolve, reject) => {
        let booted = false;
        worker.onerror = (e) => {
          const err = new Error(e.message || "Translate worker crashed");
          this.handleTranslateCrash(err);
          if (!booted) reject(err);
        };
        worker.onmessage = (ev: MessageEvent) => {
          const m = ev.data;
          if (m.type === "ready") {
            booted = true;
            this.runtimeInfo.translateThreads = m.threads;
            resolve();
          } else if (m.type === "coreLoaded" || m.type === "packLoaded") {
            const p = this.trPending.get(m.reqId);
            if (p) {
              this.trPending.delete(m.reqId);
              p.resolve(m);
            }
          } else if (m.type === "partial") {
            this.trStreamCallbacks.get(m.id)?.onPartial?.(m.text);
          } else if (m.type === "done") {
            const cb = this.trStreamCallbacks.get(m.id);
            if (cb) {
              this.trStreamCallbacks.delete(m.id);
              cb.resolve({ text: m.text, ms: m.ms, steps: m.steps });
            }
          } else if (m.type === "error") {
            const err = new Error(m.text || "Translation error");
            if (m.reqId && this.trPending.has(m.reqId)) {
              const p = this.trPending.get(m.reqId)!;
              this.trPending.delete(m.reqId);
              p.reject(err);
            } else if (m.id && this.trStreamCallbacks.has(m.id)) {
              const cb = this.trStreamCallbacks.get(m.id)!;
              this.trStreamCallbacks.delete(m.id);
              cb.reject(err);
            }
          }
        };

        const transfers: Transferable[] = [picked.wasm];
        if (picked.mt) transfers.push(picked.mt);
        worker.postMessage(
          { type: "init", wasm: picked.wasm, mt: picked.mt, threads: picked.threads },
          transfers
        );
      });
    })().catch((err) => {
      this.trReadyPromise = null;
      throw err;
    });
    return this.trReadyPromise;
  }

  /** Loads/swaps the single active ASR model in WASM RAM */
  async ensureAsrModel(file: string): Promise<void> {
    await this.ensureAsrWorker();
    if (this.loadedAsrFile === file) return;
    const buf = await packStore.readDecompressed(asrPackId(file));
    const reqId = ++this.asrReqSeq;
    await new Promise<void>((resolve, reject) => {
      this.asrPending.set(reqId, {
        resolve: () => resolve(),
        reject,
      });
      this.asrWorker!.postMessage({ type: "loadModel", reqId, file, buf }, [buf]);
    });
  }

  /** Loads tinytranslate core + language packs for [langA, langB], serialized so concurrent calls never clash */
  async ensureTranslatePair(langA: string, langB: string): Promise<void> {
    const run = this.trSetupChain.then(() => this.doEnsureTranslatePair(langA, langB));
    this.trSetupChain = run.catch(() => {});
    return run;
  }

  private async doEnsureTranslatePair(langA: string, langB: string): Promise<void> {
    await this.ensureTranslateWorker();

    if (!this.coreLoaded) {
      const coreBuf = await packStore.readDecompressed(SHARED_PACKS.translateCore.id);
      const reqId = ++this.trReqSeq;
      await new Promise<void>((resolve, reject) => {
        this.trPending.set(reqId, { resolve: () => resolve(), reject });
        this.trWorker!.postMessage({ type: "core", reqId, buf: coreBuf }, [coreBuf]);
      });
      this.coreLoaded = true;
    }

    // Evict languages outside the current pair to keep mobile RAM lean
    const keep = [langA, langB];
    for (const c of [...this.loadedTrLangs]) {
      if (!keep.includes(c)) this.loadedTrLangs.delete(c);
    }
    this.trWorker!.postMessage({ type: "retainLanguages", langs: keep });

    for (const code of keep) {
      if (this.loadedTrLangs.has(code)) continue;
      const ids = translatePackIds(code);
      const [langBuf, inBuf, outBuf] = await Promise.all([
        packStore.readDecompressed(ids.lang),
        packStore.readDecompressed(ids.in),
        packStore.readDecompressed(ids.out),
      ]);

      const sendPack = (kind: "lang" | "in" | "out", buf: ArrayBuffer) => {
        const reqId = ++this.trReqSeq;
        return new Promise<void>((resolve, reject) => {
          this.trPending.set(reqId, { resolve: () => resolve(), reject });
          this.trWorker!.postMessage({ type: "pack", reqId, kind, lang: code, buf }, [buf]);
        });
      };

      await sendPack("lang", langBuf);
      await sendPack("in", inBuf);
      await sendPack("out", outBuf);
      this.loadedTrLangs.add(code);
    }
  }

  /** Warm up ASR (for initialLang), LID, and Translate workers for the active pair */
  async preparePair(langA: string, langB: string, initialLang: string): Promise<void> {
    const plan = resolveAsrPlan(langA, langB, packStore.getCachedIds());
    const initialFile = plan.fileForLang[initialLang] || plan.files[0];

    await Promise.all([
      this.ensureAsrModel(initialFile),
      this.ensureLidWorker(),
      this.ensureTranslatePair(langA, langB),
    ]);
  }

  async startAsrTurn(file: string, langCode: string, turnId: number): Promise<void> {
    await this.ensureAsrModel(file);
    const asrLang = getLang(langCode).asrCode;
    const reqId = ++this.asrReqSeq;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.asrPending.delete(reqId)) reject(new Error("ASR session start timed out"));
      }, 8000);
      this.asrPending.set(reqId, {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.asrWorker!.postMessage({ type: "start", reqId, file, lang: asrLang, turnId });
    });
  }

  pushAudio(pcm: Float32Array, turnId: number) {
    if (!this.asrWorker) return;
    const copy = pcm.slice();
    this.asrWorker.postMessage({ type: "audio", pcm: copy, turnId }, [copy.buffer]);
  }

  /** Swap model if needed, replay buffered chunks, and await exact worker confirmation + events */
  async replayAsrTurn(
    file: string,
    langCode: string,
    chunks: Float32Array[],
    turnId: number,
    finish: boolean
  ): Promise<{ events: AsrEvent[]; stale?: boolean }> {
    await this.ensureAsrWorker();
    const asrLang = getLang(langCode).asrCode;
    const cloned = chunks.map((c) => c.slice());
    const transfers: Transferable[] = cloned.map((c) => c.buffer);

    let buf: ArrayBuffer | undefined;
    if (file !== this.loadedAsrFile) {
      buf = await packStore.readDecompressed(asrPackId(file));
      transfers.push(buf);
    }

    const reqId = ++this.asrReqSeq;
    return new Promise<{ events: AsrEvent[]; stale?: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.asrPending.delete(reqId)) reject(new Error("ASR replay timed out"));
      }, 12_000);
      this.asrPending.set(reqId, {
        resolve: (res) => {
          clearTimeout(timer);
          const r = res as { events?: AsrEvent[]; stale?: boolean };
          resolve({ events: r.events || [], stale: r.stale });
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.asrWorker!.postMessage(
        { type: "replay", reqId, file, lang: asrLang, chunks: cloned, turnId, finish, buf },
        transfers
      );
    });
  }

  finishAsrTurn(turnId: number): Promise<AsrEvent[]> {
    if (!this.asrWorker) return Promise.resolve([]);
    return new Promise<AsrEvent[]>((resolve) => {
      const timer = setTimeout(() => {
        if (this.turnFinishWaiters.delete(turnId)) resolve([]);
      }, 4500);
      this.turnFinishWaiters.set(turnId, (evs) => {
        clearTimeout(timer);
        resolve(evs);
      });
      this.asrWorker!.postMessage({ type: "finishTurn", turnId });
    });
  }

  stopAsr(turnId: number): Promise<AsrEvent[]> {
    if (!this.asrWorker) return Promise.resolve([]);
    return new Promise<AsrEvent[]>((resolve) => {
      const timer = setTimeout(() => {
        if (this.turnFinishWaiters.delete(turnId)) resolve([]);
      }, 4500);
      this.turnFinishWaiters.set(turnId, (evs) => {
        clearTimeout(timer);
        resolve(evs);
      });
      this.asrWorker!.postMessage({ type: "stop", turnId });
    });
  }

  async detectPair(pcm: Float32Array, langA: string, langB: string): Promise<LidResult> {
    await this.ensureLidWorker();
    const id = ++this.lidReqSeq;
    const copy = pcm.slice();
    return new Promise<LidResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.lidPending.delete(id)) reject(new Error("Language ID timed out"));
      }, 5000);
      this.lidPending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as LidResult);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.lidWorker!.postMessage(
        {
          type: "detectPair",
          id,
          pcm: copy,
          langA: getLang(langA).lidCode,
          langB: getLang(langB).lidCode,
        },
        [copy.buffer]
      );
    });
  }

  async translateText(
    src: string,
    tgt: string,
    text: string,
    opts: {
      beam?: number;
      ctrlMask: number;
      onPartial?: (text: string) => void;
    }
  ): Promise<{ text: string; ms: number; steps: number }> {
    await this.ensureTranslatePair(src, tgt);
    const id = ++this.trReqSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.trStreamCallbacks.delete(id)) reject(new Error("Translation timed out"));
      }, 25_000);
      this.trStreamCallbacks.set(id, {
        onPartial: opts.onPartial,
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.trWorker!.postMessage({
        type: "translate",
        id,
        src,
        tgt,
        text,
        beam: opts.beam ?? 4,
        ctrlMask: opts.ctrlMask,
      });
    });
  }

  /** Reset loaded flags if user deletes a pack in Pack Manager */
  invalidatePack(packId: string) {
    if (packId === `asr:${this.loadedAsrFile}` && this.asrWorker) {
      this.asrWorker.postMessage({ type: "unloadModel" });
      this.loadedAsrFile = null;
      this.runtimeInfo.activeAsrModel = null;
    }
    if (packId.startsWith("tr:")) {
      const file = packId.slice(3);
      if (file === "core.ttpack.gz") {
        this.coreLoaded = false;
      } else {
        const lang = file.split(/[._]/)[0];
        this.loadedTrLangs.delete(lang);
      }
    }
  }
}

export const engineManager = new EngineManager();
