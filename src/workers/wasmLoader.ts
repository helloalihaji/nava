// WASM capability detection & binary picker for tinyasr and tinytranslate.

export interface WasmCapabilities {
  crossOriginIsolated: boolean;
  sharedArrayBuffer: boolean;
  relaxedSimd: boolean;
  simd128: boolean;
  isIOSLike: boolean;
  asrThreads: number;
  translateThreads: number;
}

export interface PickedWasm {
  wasm: ArrayBuffer;
  mt: ArrayBuffer | null;
  variant: "relaxed" | "simd" | "scalar";
  threads: number;
}

const wasmBytesCache = new Map<string, Promise<ArrayBuffer>>();

function fetchWasmFile(filename: string): Promise<ArrayBuffer> {
  const existing = wasmBytesCache.get(filename);
  if (existing) return existing;
  const p = fetch(`./wasm/${filename}`)
    .then((r) => {
      if (!r.ok) throw new Error(`Failed to fetch ./wasm/${filename} (${r.status})`);
      return r.arrayBuffer();
    })
    .catch((err) => {
      wasmBytesCache.delete(filename);
      throw err;
    });
  wasmBytesCache.set(filename, p);
  return p;
}

function isIOSPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return (
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

export function detectCapabilities(): WasmCapabilities {
  const isolated = Boolean(self.crossOriginIsolated);
  const sab = typeof SharedArrayBuffer === "function";
  const cores = navigator.hardwareConcurrency || 1;
  const isIOSLike = isIOSPlatform();

  // Keep thread count conservative on iOS Safari to reduce shared-memory + worker stack pressure
  const canThread = isolated && sab && cores > 1;
  const asrThreads = canThread ? Math.min(isIOSLike ? 2 : 4, cores) : 1;
  const translateThreads = canThread ? Math.min(isIOSLike ? 2 : 4, cores) : 1;

  return {
    crossOriginIsolated: isolated,
    sharedArrayBuffer: sab,
    relaxedSimd: false,
    simd128: false,
    isIOSLike,
    asrThreads,
    translateThreads,
  };
}

export async function pickAsrWasm(threads: number): Promise<PickedWasm> {
  const tryOrder: Array<{ suffix: string; variant: "relaxed" | "simd" }> = [
    { suffix: "-relaxed", variant: "relaxed" },
    { suffix: "", variant: "simd" },
  ];

  let wasm: ArrayBuffer | null = null;
  let variant: "relaxed" | "simd" = "simd";

  for (const cand of tryOrder) {
    try {
      const buf = await fetchWasmFile(`tinyasr${cand.suffix}.wasm`);
      if (WebAssembly.validate(buf)) {
        wasm = buf.slice(0);
        variant = cand.variant;
        break;
      }
    } catch {
      // try next
    }
  }
  if (!wasm) throw new Error("No compatible tinyasr WebAssembly build found");

  let mt: ArrayBuffer | null = null;
  if (threads > 1) {
    for (const cand of tryOrder) {
      try {
        const buf = await fetchWasmFile(`tinyasr-mt${cand.suffix}.wasm`);
        if (WebAssembly.validate(buf)) {
          mt = buf.slice(0);
          break;
        }
      } catch {
        // fallback
      }
    }
  }

  return { wasm, mt, variant, threads: mt ? threads : 1 };
}

export async function pickTranslateWasm(threads: number): Promise<PickedWasm> {
  const tryOrder: Array<{ suffix: string; variant: "relaxed" | "simd" | "scalar" }> = [
    { suffix: "-relaxed", variant: "relaxed" },
    { suffix: "", variant: "simd" },
    { suffix: "-scalar", variant: "scalar" },
  ];

  let wasm: ArrayBuffer | null = null;
  let variant: "relaxed" | "simd" | "scalar" = "scalar";

  for (const cand of tryOrder) {
    try {
      const buf = await fetchWasmFile(`tinytranslate${cand.suffix}.wasm`);
      if (WebAssembly.validate(buf)) {
        wasm = buf.slice(0);
        variant = cand.variant;
        break;
      }
    } catch {
      // try next
    }
  }
  if (!wasm) throw new Error("No compatible tinytranslate WebAssembly build found");

  let mt: ArrayBuffer | null = null;
  if (threads > 1) {
    for (const cand of tryOrder) {
      try {
        const buf = await fetchWasmFile(`tinytranslate-mt${cand.suffix}.wasm`);
        if (WebAssembly.validate(buf)) {
          mt = buf.slice(0);
          break;
        }
      } catch {
        // fallback
      }
    }
  }

  return { wasm, mt, variant, threads: mt ? threads : 1 };
}
