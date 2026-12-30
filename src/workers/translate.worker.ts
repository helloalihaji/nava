// Dedicated Web Worker for tinytranslate direct neural translation.
// Keeps core.ttpack loaded once, holds language packs only for the active pair,
// and swaps the directed tinytranslate_translator (A->B / B->A) in WASM RAM on demand.

import { instantiateEngine, type WasmRuntime } from "./wasmRuntime";

interface TranslateExports {
  tinytranslate_alloc: (n: number) => number;
  tinytranslate_dealloc: (p: number, n: number) => void;
  tinytranslate_core_load: (dataPtr: number, len: number, errPtr: number, errLen: number) => number;
  tinytranslate_core_free: (core: number) => void;
  tinytranslate_load: (
    core: number,
    srcLang: number,
    srcLangLen: number,
    srcIn: number,
    srcInLen: number,
    tgtLang: number,
    tgtLangLen: number,
    tgtOut: number,
    tgtOutLen: number,
    errPtr: number,
    errLen: number
  ) => number;
  tinytranslate_free: (tr: number) => void;
  tinytranslate_set_parallel_for: (tr: number, fn: number, user: number, threads: number) => void;
  tinytranslate_web_parallel_for?: () => number;
  tinytranslate_stream_new: (
    tr: number,
    textPtr: number,
    textLen: number,
    isHtml: number,
    beam: number,
    ctrlMask: number
  ) => number;
  tinytranslate_stream_next: (s: number) => number;
  tinytranslate_stream_free: (s: number) => void;
}

const textEncoder = new TextEncoder();

let rt: WasmRuntime | null = null;
let ex: TranslateExports | null = null;
let corePtr = 0;
let trPtr = 0;
let activePair = "";

const langBufs: Record<string, Uint8Array> = {};
const inBufs: Record<string, Uint8Array> = {};
const outBufs: Record<string, Uint8Array> = {};

function putBytes(bytes: Uint8Array): [number, number] {
  const ptr = ex!.tinytranslate_alloc(bytes.length);
  if (!ptr) throw new Error(`tinytranslate_alloc failed (${bytes.length} bytes)`);
  rt!.u8().set(bytes, ptr);
  return [ptr, bytes.length];
}

function freeBuf([ptr, len]: [number, number]) {
  if (ptr) ex!.tinytranslate_dealloc(ptr, len);
}

function ensureCore(buf: ArrayBuffer): number {
  if (corePtr) return 0;
  const t0 = performance.now();
  const coreBuf = putBytes(new Uint8Array(buf));
  const errPtr = ex!.tinytranslate_alloc(256);
  rt!.u8()[errPtr] = 0;
  let ptr = 0;
  let errMsg = "";
  try {
    ptr = ex!.tinytranslate_core_load(coreBuf[0], coreBuf[1], errPtr, 256);
    if (!ptr) errMsg = rt!.readCString(errPtr);
  } finally {
    freeBuf(coreBuf);
    ex!.tinytranslate_dealloc(errPtr, 256);
  }
  if (!ptr) throw new Error(errMsg || "Could not load tinytranslate core.ttpack");
  corePtr = ptr;
  return performance.now() - t0;
}

function ensurePair(src: string, tgt: string): number {
  const key = `${src}->${tgt}`;
  if (activePair === key && trPtr) return 0;
  if (!corePtr) throw new Error("Translation core not loaded");

  const sl = langBufs[src];
  const si = inBufs[src];
  const tl = langBufs[tgt];
  const to = outBufs[tgt];
  if (!sl || !si || !tl || !to) {
    throw new Error(`Missing translation language packs for ${key}`);
  }

  const t0 = performance.now();
  if (trPtr) {
    ex!.tinytranslate_free(trPtr);
    trPtr = 0;
    activePair = "";
  }

  let a: [number, number] | null = null;
  let b: [number, number] | null = null;
  let c: [number, number] | null = null;
  let d: [number, number] | null = null;
  let errPtr = 0;
  let tr = 0;
  let errMsg = "";
  try {
    a = putBytes(sl);
    b = putBytes(si);
    c = putBytes(tl);
    d = putBytes(to);
    errPtr = ex!.tinytranslate_alloc(256);
    if (!errPtr) throw new Error("tinytranslate_alloc failed for err buffer");
    rt!.u8()[errPtr] = 0;
    tr = ex!.tinytranslate_load(corePtr, a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1], errPtr, 256);
    if (!tr) errMsg = rt!.readCString(errPtr);
  } finally {
    if (a) freeBuf(a);
    if (b) freeBuf(b);
    if (c) freeBuf(c);
    if (d) freeBuf(d);
    if (errPtr) ex!.tinytranslate_dealloc(errPtr, 256);
  }

  if (!tr) throw new Error(errMsg || `Could not load translator for ${key}`);

  if (rt!.helperCount > 0 && ex!.tinytranslate_web_parallel_for) {
    ex!.tinytranslate_set_parallel_for(tr, ex!.tinytranslate_web_parallel_for(), 0, rt!.threads);
  }

  trPtr = tr;
  activePair = key;
  return performance.now() - t0;
}

function retainLanguages(keep: string[]) {
  const keepSet = new Set(keep);
  for (const map of [langBufs, inBufs, outBufs]) {
    for (const code of Object.keys(map)) {
      if (!keepSet.has(code)) delete map[code];
    }
  }
  if (activePair) {
    const [s, t] = activePair.split("->");
    if (!keepSet.has(s) || !keepSet.has(t)) {
      if (trPtr && ex) ex.tinytranslate_free(trPtr);
      trPtr = 0;
      activePair = "";
    }
  }
}

self.onmessage = async (ev: MessageEvent) => {
  const m = ev.data;
  try {
    if (m.type === "init") {
      rt = await instantiateEngine(
        { wasm: m.wasm, mt: m.mt, threads: m.threads },
        "tinytranslate",
        false
      );
      ex = rt.exports as unknown as TranslateExports;
      self.postMessage({ type: "ready", threads: rt.threads });
    } else if (m.type === "core") {
      const ms = ensureCore(m.buf);
      self.postMessage({ type: "coreLoaded", reqId: m.reqId, ms });
    } else if (m.type === "pack") {
      const bytes = new Uint8Array(m.buf);
      if (m.kind === "lang") langBufs[m.lang] = bytes;
      else if (m.kind === "in") inBufs[m.lang] = bytes;
      else outBufs[m.lang] = bytes;
      self.postMessage({ type: "packLoaded", reqId: m.reqId, kind: m.kind, lang: m.lang });
    } else if (m.type === "retainLanguages") {
      retainLanguages(m.langs as string[]);
      self.postMessage({ type: "retained" });
    } else if (m.type === "translate") {
      const loadMs = ensurePair(m.src, m.tgt);
      const utf8 = textEncoder.encode(String(m.text || ""));
      if (utf8.length === 0) {
        self.postMessage({ type: "done", id: m.id, text: "", ms: 0, loadMs, steps: 0 });
        return;
      }
      const inp = putBytes(utf8);
      const t0 = performance.now();
      const beam = typeof m.beam === "number" ? m.beam : 4;
      const ctrlMask = typeof m.ctrlMask === "number" ? m.ctrlMask : 1 << 1;

      try {
        // is_html = 0 for plain spoken transcript text
        const stream = ex!.tinytranslate_stream_new(trPtr, inp[0], inp[1], 0, beam, ctrlMask);
        if (!stream) throw new Error("Could not create translation stream");
        let last = "";
        let steps = 0;
        let lastEmit = 0;
        try {
          for (;;) {
            const p = ex!.tinytranslate_stream_next(stream);
            if (!p) break;
            const txt = rt!.readCString(p);
            const now = performance.now();
            steps++;
            if (txt !== last) {
              last = txt;
              if (steps === 1 || now - lastEmit >= 24) {
                lastEmit = now;
                self.postMessage({ type: "partial", id: m.id, text: last, steps, ms: now - t0 });
              }
            }
          }
        } finally {
          ex!.tinytranslate_stream_free(stream);
        }
        self.postMessage({
          type: "done",
          id: m.id,
          text: last,
          ms: performance.now() - t0,
          loadMs,
          steps,
        });
      } finally {
        freeBuf(inp);
      }
    }
  } catch (err) {
    self.postMessage({
      type: "error",
      reqId: m?.reqId,
      id: m?.id,
      text: err instanceof Error ? err.message : String(err),
    });
  }
};
