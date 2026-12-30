// Shared WebAssembly instantiation & thread-pool runtime for tinyasr, tinylid, and tinytranslate.
// Matches the exact ABI of web/wasm/src/lib.rs in dkaraush/tinyasr and dkaraush/tinytranslate.

const SPIN = 2000;

const HELPER_WORKER_SOURCE = `
onmessage = ev => {
  const w = ev.data;
  const env = {
    memory: w.memory,
    parallel_for: () => { throw new Error("nested parallel step"); }
  };
  if (w.needsClock) env.now = () => performance.now() / 1000;
  const e = new WebAssembly.Instance(w.mod, { env }).exports;
  e.__stack_pointer.value = w.top;
  e.__wasm_init_tls(w.tls);
  postMessage("up");
  const ctl = w.ctl;
  const runTask = e[w.name + "_web_task"];
  let seen = 0;
  for (;;) {
    for (let k = 0; Atomics.load(ctl, 0) === seen; k++) {
      if (k > w.spin) Atomics.wait(ctl, 0, seen);
    }
    seen = Atomics.load(ctl, 0);
    const n = ctl[1], task = ctl[4], ctx = ctl[5];
    for (;;) {
      const i = Atomics.add(ctl, 2, 1);
      if (i >= n) break;
      runTask(task, ctx, i);
    }
    Atomics.add(ctl, 3, 1);
    Atomics.notify(ctl, 3);
  }
};
`;

export interface WasmInitPayload {
  wasm: ArrayBuffer;
  mt: ArrayBuffer | null;
  threads: number;
}

export interface WasmRuntime {
  exports: Record<string, unknown>;
  memory: WebAssembly.Memory;
  threads: number;
  helperCount: number;
  u8: () => Uint8Array;
  readCString: (ptr: number) => string;
  terminateHelpers: () => void;
}

const textDecoder = new TextDecoder();

export async function instantiateEngine(
  payload: WasmInitPayload,
  name: "tinyasr" | "tinytranslate",
  needsClock: boolean
): Promise<WasmRuntime> {
  const now = () => performance.now() / 1000;

  if (
    payload.mt &&
    payload.threads > 1 &&
    self.crossOriginIsolated &&
    typeof SharedArrayBuffer === "function"
  ) {
    const helpers: Worker[] = [];
    let helperUrl: string | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      // Exact limits from build.sh: 64 MiB initial (1024 pages), 1 GiB max (16384 pages)
      const memory = new WebAssembly.Memory({
        initial: 1024,
        maximum: 16384,
        shared: true,
      });
      const ctl = new Int32Array(new SharedArrayBuffer(64));
      let helperCount = 0;
      let runTask: ((task: number, ctx: number, i: number) => void) | null = null;

      const parallel_for = (n: number, task: number, ctx: number) => {
        if (Atomics.load(ctl, 6) !== 0) {
          throw new Error(`${name}: helper thread previously crashed`);
        }
        ctl[1] = n;
        ctl[4] = task;
        ctl[5] = ctx;
        Atomics.store(ctl, 2, 0);
        Atomics.store(ctl, 3, 0);
        Atomics.add(ctl, 0, 1);
        Atomics.notify(ctl, 0);
        try {
          for (;;) {
            const i = Atomics.add(ctl, 2, 1);
            if (i >= n) break;
            runTask!(task, ctx, i);
          }
        } finally {
          // Always wait for helpers to finish referencing ctx before unwinding; break if a helper faulted
          for (let k = 0, done: number; (done = Atomics.load(ctl, 3)) < helperCount; k++) {
            if (Atomics.load(ctl, 6) !== 0) break;
            if (k > SPIN) Atomics.wait(ctl, 3, done, 2);
          }
        }
      };

      const mod = new WebAssembly.Module(payload.mt);
      const env: WebAssembly.ModuleImports = { memory, parallel_for };
      if (needsClock) env.now = now;
      const ex = new WebAssembly.Instance(mod, { env }).exports as Record<string, unknown>;
      runTask = ex[`${name}_web_task`] as ((t: number, c: number, i: number) => void) | null;
      if (!runTask) throw new Error(`${name}: missing _web_task export`);

      const alloc = ex[`${name}_alloc`] as (n: number) => number;
      const tlsSize = (ex.__tls_size as WebAssembly.Global).value as number;
      const STACK = 1 << 20;

      helperUrl = URL.createObjectURL(
        new Blob([HELPER_WORKER_SOURCE], { type: "text/javascript" })
      );

      await new Promise<void>((resolve, reject) => {
        let up = 0;
        const needed = payload.threads - 1;
        timeoutId = setTimeout(
          () => reject(new Error(`${name}: helper startup timed out`)),
          10_000
        );
        for (let k = 0; k < needed; k++) {
          const w = new Worker(helperUrl!);
          helpers.push(w);
          w.onerror = (e) => {
            e.preventDefault();
            reject(new Error(`${name}: helper worker error`));
          };
          w.onmessageerror = () => reject(new Error(`${name}: helper message error`));
          w.onmessage = () => {
            if (++up === needed) resolve();
          };
          w.postMessage({
            mod,
            name,
            needsClock,
            memory,
            ctl,
            top: alloc(STACK) + STACK,
            tls: alloc(tlsSize),
            spin: SPIN,
          });
        }
      });

      helperCount = helpers.length;
      for (const w of helpers) {
        w.onmessage = null;
        w.onmessageerror = null;
        // If a helper dies later (e.g., iOS Safari memory eviction), wake parallel_for instead of deadlocking
        w.onerror = () => {
          Atomics.store(ctl, 6, 1);
          Atomics.add(ctl, 3, 1);
          Atomics.notify(ctl, 3);
        };
      }

      const u8 = () => new Uint8Array(memory.buffer);
      return {
        exports: ex,
        memory,
        threads: helperCount + 1,
        helperCount,
        u8,
        readCString(ptr: number) {
          if (!ptr) return "";
          const m = u8();
          let end = ptr;
          while (end < m.length && m[end] !== 0) end++;
          // Copy slice because TextDecoder rejects SharedArrayBuffer views directly
          return textDecoder.decode(m.slice(ptr, end));
        },
        terminateHelpers() {
          for (const w of helpers) w.terminate();
        },
      };
    } catch (err) {
      helpers.forEach((w) => w.terminate());
      console.warn(`[${name}] Falling back to single-threaded WASM:`, err);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (helperUrl) URL.revokeObjectURL(helperUrl);
    }
  }

  const imports: WebAssembly.Imports = needsClock ? { env: { now } } : {};
  const ex = new WebAssembly.Instance(new WebAssembly.Module(payload.wasm), imports)
    .exports as Record<string, unknown>;
  const memory = ex.memory as WebAssembly.Memory;
  const u8 = () => new Uint8Array(memory.buffer);

  return {
    exports: ex,
    memory,
    threads: 1,
    helperCount: 0,
    u8,
    readCString(ptr: number) {
      if (!ptr) return "";
      const m = u8();
      let end = ptr;
      while (end < m.length && m[end] !== 0) end++;
      return textDecoder.decode(m.slice(ptr, end));
    },
    terminateHelpers() {},
  };
}
