// Dedicated Web Worker for tinylid + Silero VAD spoken language identification.
// Uses single-threaded tinyasr(-relaxed).wasm to avoid allocating an extra 64 MiB
// SharedArrayBuffer on iOS Safari — tinylid is ~4 MiB and runs in ~15-30 ms per check.

import { instantiateEngine, type WasmRuntime } from "./wasmRuntime";

interface LidExports {
  tinylid_alloc: (len: number) => number;
  tinylid_dealloc: (p: number, len: number) => void;
  tinylid_load: (modelPtr: number, len: number) => number;
  tinylid_free: (h: number) => void;
  tinylid_set_vad: (h: number, vadPtr: number, len: number) => number;
  tinylid_speech: (h: number, audioPtr: number, n: number, outPtr: number) => number | bigint;
  tinylid_num_languages: (h: number) => number;
  tinylid_language: (h: number, i: number) => number;
  tinylid_predict: (
    h: number,
    audioPtr: number,
    n: number,
    sampleRate: number,
    exact: number,
    probsOut: number
  ) => number;
  tinylid_restrict: (h: number, probsPtr: number, langsPtr: number, outPtr: number) => number;
}

const textEncoder = new TextEncoder();

let rt: WasmRuntime | null = null;
let ex: LidExports | null = null;
let lidPtr = 0;
let langs: string[] = [];
let hasVad = false;

function putBytes(bytes: Uint8Array): [number, number] {
  const ptr = ex!.tinylid_alloc(bytes.length);
  if (!ptr) throw new Error(`tinylid_alloc failed (${bytes.length} bytes)`);
  rt!.u8().set(bytes, ptr);
  return [ptr, bytes.length];
}

function putCString(str: string): [number, number] {
  return putBytes(textEncoder.encode(str + "\0"));
}

function freeBuf([ptr, len]: [number, number]) {
  if (ptr) ex!.tinylid_dealloc(ptr, len);
}

self.onmessage = async (ev: MessageEvent) => {
  const m = ev.data;
  try {
    if (m.type === "init") {
      // Single-threaded intentionally: tiny model (~4 MiB), zero extra 64 MiB SAB overhead
      rt = await instantiateEngine({ wasm: m.wasm, mt: null, threads: 1 }, "tinyasr", true);
      ex = rt.exports as unknown as LidExports;

      const modelBuf = putBytes(new Uint8Array(m.model));
      lidPtr = ex.tinylid_load(modelBuf[0], modelBuf[1]);
      freeBuf(modelBuf);
      if (!lidPtr) throw new Error("Failed to load tinylid.bin");

      if (m.vad) {
        const vadBuf = putBytes(new Uint8Array(m.vad));
        const vadRc = ex.tinylid_set_vad(lidPtr, vadBuf[0], vadBuf[1]);
        freeBuf(vadBuf);
        hasVad = vadRc === 0;
      }

      const n = ex.tinylid_num_languages(lidPtr);
      langs = [];
      for (let i = 0; i < n; i++) {
        langs.push(rt.readCString(ex.tinylid_language(lidPtr, i)));
      }
      self.postMessage({ type: "ready", langs, hasVad });
    } else if (m.type === "detectPair") {
      if (!lidPtr || !ex || !rt) {
        self.postMessage({ type: "result", id: m.id, winner: null, speechSec: 0 });
        return;
      }

      const pcm = m.pcm as Float32Array;
      const langA = String(m.langA);
      const langB = String(m.langB);
      const pcmBytes = pcm.length * 4;
      const audioPtr = ex.tinylid_alloc(pcmBytes);
      if (!audioPtr) throw new Error(`tinylid_alloc failed (${pcmBytes} bytes)`);
      new Float32Array(rt.memory.buffer, audioPtr, pcm.length).set(pcm);

      let speechPtr = audioPtr;
      let speechLen = pcm.length;
      let allocatedSpeech = 0;

      try {
        if (hasVad) {
          allocatedSpeech = ex.tinylid_alloc(pcmBytes);
          if (!allocatedSpeech) throw new Error(`tinylid_alloc speech failed (${pcmBytes} bytes)`);
          const writtenRaw = ex.tinylid_speech(lidPtr, audioPtr, pcm.length, allocatedSpeech);
          const written = Number(writtenRaw);
          if (written >= 0) {
            speechPtr = allocatedSpeech;
            speechLen = written;
          }
        }

        const speechSec = speechLen / 16000;
        if (speechSec < 0.35) {
          self.postMessage({
            type: "result",
            id: m.id,
            winner: null,
            speechSec,
            pA: 0.5,
            pB: 0.5,
            confidence: 0,
          });
          return;
        }

        const nLangs = langs.length;
        let probsPtr = 0;
        let restrictedPtr = 0;
        let candBuf: [number, number] | null = null;

        try {
          probsPtr = ex.tinylid_alloc(nLangs * 4);
          restrictedPtr = ex.tinylid_alloc(nLangs * 4);
          if (!probsPtr || !restrictedPtr) throw new Error("tinylid_alloc probs failed");
          candBuf = putCString(`${langA},${langB}`);

          const rc = ex.tinylid_predict(lidPtr, speechPtr, speechLen, 16000, 0, probsPtr);
          if (rc !== 0) {
            self.postMessage({ type: "result", id: m.id, winner: null, speechSec });
            return;
          }
          ex.tinylid_restrict(lidPtr, probsPtr, candBuf[0], restrictedPtr);
          const restricted = new Float32Array(rt.memory.buffer, restrictedPtr, nLangs);
          const rawProbs = new Float32Array(rt.memory.buffer, probsPtr, nLangs);

          const idxA = langs.indexOf(langA);
          const idxB = langs.indexOf(langB);
          const pA = idxA >= 0 ? restricted[idxA] : 0;
          const pB = idxB >= 0 ? restricted[idxB] : 0;
          const rawA = idxA >= 0 ? rawProbs[idxA] : 0;
          const rawB = idxB >= 0 ? rawProbs[idxB] : 0;

          const pairSum = pA + pB;
          const normA = pairSum > 1e-6 ? pA / pairSum : 0.5;
          const normB = pairSum > 1e-6 ? pB / pairSum : 0.5;

          const winner = normA >= normB ? langA : langB;
          const confidence = Math.max(normA, normB);

          self.postMessage({
            type: "result",
            id: m.id,
            winner,
            speechSec,
            pA: normA,
            pB: normB,
            rawA,
            rawB,
            pairMass: pairSum,
            confidence,
          });
        } finally {
          if (candBuf) freeBuf(candBuf);
          if (probsPtr) ex.tinylid_dealloc(probsPtr, nLangs * 4);
          if (restrictedPtr) ex.tinylid_dealloc(restrictedPtr, nLangs * 4);
        }
      } finally {
        if (allocatedSpeech) ex.tinylid_dealloc(allocatedSpeech, pcmBytes);
        ex.tinylid_dealloc(audioPtr, pcmBytes);
      }
    }
  } catch (err) {
    self.postMessage({
      type: "error",
      id: m?.id,
      text: err instanceof Error ? err.message : String(err),
    });
  }
};
