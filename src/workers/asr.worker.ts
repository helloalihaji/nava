// Dedicated Web Worker for tinyasr + Silero VAD.
// iOS Safari RAM Safety: holds AT MOST ONE tinyasr_models instance in WASM memory at any time,
// explicitly calling tinyasr_free() before loading another model from local cache.

import { instantiateEngine, type WasmRuntime } from "./wasmRuntime";

export interface AsrWord {
  text: string;
  start: number;
  end: number;
  join?: boolean;
}

export type AsrEvent =
  | { type: "commit"; words: AsrWord[] }
  | { type: "replace"; words: AsrWord[] }
  | { type: "partial"; open: AsrWord[]; tail: AsrWord[] }
  | { type: "eou"; at: number; p: number };

interface AsrExports {
  tinyasr_alloc: (n: number) => number;
  tinyasr_dealloc: (p: number, n: number) => void;
  tinyasr_clock: () => number;
  tinyasr_load: (
    asrPtr: number,
    asrLen: number,
    vadPtr: number,
    vadLen: number,
    errPtr: number,
    errLen: number
  ) => number;
  tinyasr_free: (m: number) => void;
  tinyasr_lang_count: (m: number) => number;
  tinyasr_lang: (m: number, i: number) => number;
  tinyasr_set_parallel_for: (m: number, fn: number, user: number, threads: number) => void;
  tinyasr_web_parallel_for?: () => number;
  tinyasr_session_new: (
    m: number,
    langPtr: number,
    clock: number,
    beam: number,
    lowCpu: number,
    errPtr: number,
    errLen: number
  ) => number;
  tinyasr_session_push: (s: number, pcmPtr: number, len: number) => number;
  tinyasr_session_finish: (s: number) => number;
  tinyasr_session_free: (s: number) => void;
}

const BEAM = 1; // Greedy full-context pass (matches official web demo; ~20% faster in WASM)
const textEncoder = new TextEncoder();

let rt: WasmRuntime | null = null;
let ex: AsrExports | null = null;
let vadBytes: Uint8Array | null = null;

// Single-active-model slot for strict mobile RAM safety
let activeFile: string | null = null;
let activeModelPtr = 0;
let activeModelLangs: string[] = [];
let sessionPtr = 0;
let sessionTurnId = -1;
let highestTurnId = -1;

function putBytes(bytes: Uint8Array): [number, number] {
  const ptr = ex!.tinyasr_alloc(bytes.length);
  if (!ptr) throw new Error(`tinyasr_alloc failed (${bytes.length} bytes)`);
  rt!.u8().set(bytes, ptr);
  return [ptr, bytes.length];
}

function putCString(str: string): [number, number] {
  return putBytes(textEncoder.encode(str + "\0"));
}

function freeBuf([ptr, len]: [number, number]) {
  if (ptr) ex!.tinyasr_dealloc(ptr, len);
}

function withPcm<T>(pcm: Float32Array, fn: (ptr: number) => T): T {
  const byteLen = pcm.length * 4;
  const ptr = ex!.tinyasr_alloc(byteLen);
  if (!ptr) throw new Error(`tinyasr_alloc failed for PCM (${byteLen} bytes)`);
  new Float32Array(rt!.memory.buffer, ptr, pcm.length).set(pcm);
  try {
    return fn(ptr);
  } finally {
    ex!.tinyasr_dealloc(ptr, byteLen);
  }
}

function dropSession() {
  if (sessionPtr && ex) {
    ex.tinyasr_session_free(sessionPtr);
    sessionPtr = 0;
    sessionTurnId = -1;
  }
}

function unloadActiveModel() {
  dropSession();
  if (activeModelPtr && ex) {
    ex.tinyasr_free(activeModelPtr);
    activeModelPtr = 0;
    activeFile = null;
    activeModelLangs = [];
  }
}

function loadSingleModel(file: string, buf: ArrayBuffer): number {
  if (activeFile === file && activeModelPtr) return 0;
  if (!vadBytes) throw new Error("Silero VAD not initialized");

  const t0 = performance.now();
  // Explicitly free previous ASR model BEFORE allocating the new one (iOS Safari RAM safety!)
  unloadActiveModel();

  const asrBuf = putBytes(new Uint8Array(buf));
  const vadBuf = putBytes(vadBytes);
  const errPtr = ex!.tinyasr_alloc(512);
  rt!.u8()[errPtr] = 0;

  let modelPtr = 0;
  let errMsg = "";
  try {
    modelPtr = ex!.tinyasr_load(asrBuf[0], asrBuf[1], vadBuf[0], vadBuf[1], errPtr, 512);
    if (!modelPtr) errMsg = rt!.readCString(errPtr);
  } finally {
    freeBuf(asrBuf);
    freeBuf(vadBuf);
    ex!.tinyasr_dealloc(errPtr, 512);
  }

  if (!modelPtr) throw new Error(errMsg || `Failed to load ASR model ${file}`);

  if (rt!.helperCount > 0 && ex!.tinyasr_web_parallel_for) {
    ex!.tinyasr_set_parallel_for(modelPtr, ex!.tinyasr_web_parallel_for(), 0, rt!.threads);
  }

  const langs: string[] = [];
  const count = ex!.tinyasr_lang_count(modelPtr);
  for (let i = 0; i < count; i++) {
    langs.push(rt!.readCString(ex!.tinyasr_lang(modelPtr, i)));
  }

  activeFile = file;
  activeModelPtr = modelPtr;
  activeModelLangs = langs;
  return performance.now() - t0;
}

function startSession(lang: string) {
  dropSession();
  if (!activeModelPtr) throw new Error("No ASR model loaded");
  const langBuf = putCString(lang);
  const errPtr = ex!.tinyasr_alloc(512);
  rt!.u8()[errPtr] = 0;
  let s = 0;
  let errMsg = "";
  try {
    s = ex!.tinyasr_session_new(
      activeModelPtr,
      langBuf[0],
      ex!.tinyasr_clock(),
      BEAM,
      0,
      errPtr,
      512
    );
    if (!s) errMsg = rt!.readCString(errPtr);
  } finally {
    freeBuf(langBuf);
    ex!.tinyasr_dealloc(errPtr, 512);
  }
  if (!s) throw new Error(errMsg || `Could not start ASR session for "${lang}"`);
  sessionPtr = s;
}

function parseEvents(jsonPtr: number): AsrEvent[] {
  const raw = rt!.readCString(jsonPtr);
  if (!raw) return [];
  return JSON.parse(raw) as AsrEvent[];
}

function finishSession(): AsrEvent[] {
  if (!sessionPtr) return [];
  const s = sessionPtr;
  sessionPtr = 0;
  sessionTurnId = -1;
  try {
    return parseEvents(ex!.tinyasr_session_finish(s));
  } finally {
    ex!.tinyasr_session_free(s);
  }
}

self.onmessage = async (ev: MessageEvent) => {
  const m = ev.data;
  try {
    if (m.type === "init") {
      vadBytes = new Uint8Array(m.vad);
      rt = await instantiateEngine({ wasm: m.wasm, mt: m.mt, threads: m.threads }, "tinyasr", true);
      ex = rt.exports as unknown as AsrExports;
      self.postMessage({ type: "ready", threads: rt.threads });
    } else if (m.type === "loadModel") {
      const ms = loadSingleModel(m.file, m.buf);
      self.postMessage({
        type: "modelLoaded",
        reqId: m.reqId,
        file: m.file,
        langs: activeModelLangs,
        ms,
      });
    } else if (m.type === "unloadModel") {
      unloadActiveModel();
      self.postMessage({ type: "modelUnloaded" });
    } else if (m.type === "start") {
      const tid = typeof m.turnId === "number" ? m.turnId : -1;
      if (tid >= 0 && tid < highestTurnId) {
        self.postMessage({
          type: "started",
          reqId: m.reqId,
          lang: m.lang,
          file: activeFile,
          turnId: tid,
          stale: true,
        });
        return;
      }
      if (tid > highestTurnId) highestTurnId = tid;
      if (m.buf && m.file !== activeFile) {
        loadSingleModel(m.file, m.buf);
      }
      startSession(m.lang);
      sessionTurnId = tid;
      self.postMessage({
        type: "started",
        reqId: m.reqId,
        lang: m.lang,
        file: activeFile,
        turnId: tid,
      });
    } else if (m.type === "audio") {
      if (!sessionPtr || (m.turnId !== undefined && m.turnId !== sessionTurnId)) return;
      const pcm = m.pcm as Float32Array;
      const events = withPcm(pcm, (ptr) =>
        parseEvents(ex!.tinyasr_session_push(sessionPtr, ptr, pcm.length))
      );
      if (events.length > 0) {
        self.postMessage({ type: "events", turnId: m.turnId, events });
      }
    } else if (m.type === "replay") {
      const tid = typeof m.turnId === "number" ? m.turnId : -1;
      // Guard against stale async replay arriving after a newer turn already started!
      if (tid >= 0 && tid < highestTurnId) {
        self.postMessage({
          type: "replayed",
          reqId: m.reqId,
          turnId: tid,
          lang: m.lang,
          file: activeFile,
          finished: Boolean(m.finish),
          stale: true,
          events: [],
        });
        return;
      }
      if (tid > highestTurnId) highestTurnId = tid;
      if (m.buf && m.file !== activeFile) {
        loadSingleModel(m.file, m.buf);
      }
      startSession(m.lang);
      sessionTurnId = tid;
      const collected: AsrEvent[] = [];
      for (const chunk of m.chunks as Float32Array[]) {
        const chunkEvents = withPcm(chunk, (ptr) =>
          parseEvents(ex!.tinyasr_session_push(sessionPtr, ptr, chunk.length))
        );
        collected.push(...chunkEvents);
      }
      if (m.finish) {
        collected.push(...finishSession());
      }
      self.postMessage({
        type: "replayed",
        reqId: m.reqId,
        turnId: tid,
        lang: m.lang,
        file: activeFile,
        finished: Boolean(m.finish),
        events: collected,
      });
    } else if (m.type === "finishTurn") {
      const events = m.turnId === undefined || m.turnId === sessionTurnId ? finishSession() : [];
      self.postMessage({
        type: "turnFinished",
        turnId: m.turnId,
        events,
      });
    } else if (m.type === "stop") {
      const events =
        m.turnId === undefined || m.turnId >= sessionTurnId ? finishSession() : [];
      self.postMessage({ type: "stopped", turnId: m.turnId, events });
    }
  } catch (err) {
    self.postMessage({
      type: "error",
      reqId: m?.reqId,
      turnId: m?.turnId,
      text: err instanceof Error ? err.message : String(err),
    });
  }
};
