import type { PackDescriptor } from "../registry/languages";

const IDB_NAME = "nava-model-packs-v1";
const IDB_STORE = "packs";
const OPFS_DIR = "nava-packs";

export interface StoredPackMeta {
  id: string;
  bytes: number;
  updatedAt: number;
}

export interface StorageSummary {
  backend: "opfs" | "indexeddb";
  persisted: boolean;
  totalBytes: number;
  quotaBytes: number | null;
  usageBytes: number | null;
  packs: Record<string, StoredPackMeta>;
}

export interface DownloadProgress {
  packId: string;
  label: string;
  loaded: number;
  total: number;
}

interface StorageBackend {
  name: "opfs" | "indexeddb";
  list(): Promise<Record<string, StoredPackMeta>>;
  get(id: string): Promise<ArrayBuffer | null>;
  put(id: string, data: ArrayBuffer): Promise<void>;
  remove(id: string): Promise<void>;
  clear(): Promise<void>;
}

/** Safe filename from pack ID (e.g. "asr:en-fa.tzf.gz" -> "asr__en-fa.tzf.gz") */
function toSafeFileName(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "__");
}
function fromSafeFileName(name: string): string {
  const idx = name.indexOf("__");
  if (idx === -1) return name;
  return `${name.slice(0, idx)}:${name.slice(idx + 2)}`;
}

async function createOpfsBackend(): Promise<StorageBackend | null> {
  try {
    if (!navigator.storage || typeof navigator.storage.getDirectory !== "function") {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(OPFS_DIR, { create: true });
    // Verify createWritable works on this browser (older iOS Safari lacks main-thread createWritable)
    const probe = await dir.getFileHandle(".probe", { create: true });
    if (typeof probe.createWritable !== "function") {
      await dir.removeEntry(".probe").catch(() => {});
      return null;
    }
    const w = await probe.createWritable();
    await w.write(new Uint8Array([1]));
    await w.close();
    await dir.removeEntry(".probe").catch(() => {});

    return {
      name: "opfs",
      async list() {
        const result: Record<string, StoredPackMeta> = {};
        const entries = (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();
        for await (const [name, handle] of entries) {
          if (name.startsWith(".") || name.endsWith(".tmp") || handle.kind !== "file") continue;
          const file = await (handle as FileSystemFileHandle).getFile();
          const id = fromSafeFileName(name);
          result[id] = { id, bytes: file.size, updatedAt: file.lastModified };
        }
        return result;
      },
      async get(id) {
        try {
          const fh = await dir.getFileHandle(toSafeFileName(id));
          const file = await fh.getFile();
          return await file.arrayBuffer();
        } catch {
          return null;
        }
      },
      async put(id, data) {
        const finalName = toSafeFileName(id);
        const fh = await dir.getFileHandle(finalName, { create: true });
        const writable = await fh.createWritable();
        try {
          await writable.write(data);
          await writable.close();
        } catch (err) {
          await writable.abort().catch(() => {});
          await dir.removeEntry(finalName).catch(() => {});
          throw err;
        }
      },
      async remove(id) {
        try {
          await dir.removeEntry(toSafeFileName(id));
        } catch {
          // ignore if absent
        }
      },
      async clear() {
        const entries = (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();
        const names: string[] = [];
        for await (const [name] of entries) names.push(name);
        await Promise.all(names.map((n) => dir.removeEntry(n).catch(() => {})));
      },
    };
  } catch {
    return null;
  }
}

function openIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

function createIdbBackend(): StorageBackend {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const db = () => (dbPromise ||= openIdb());

  return {
    name: "indexeddb",
    async list() {
      const d = await db();
      return new Promise((resolve, reject) => {
        const tx = d.transaction(IDB_STORE, "readonly");
        const store = tx.objectStore(IDB_STORE);
        const out: Record<string, StoredPackMeta> = {};
        const cur = store.openCursor();
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c) return resolve(out);
          const v = c.value as { id: string; bytes: number; updatedAt: number };
          out[v.id] = { id: v.id, bytes: v.bytes, updatedAt: v.updatedAt };
          c.continue();
        };
        cur.onerror = () => reject(cur.error);
      });
    },
    async get(id) {
      const d = await db();
      return new Promise((resolve, reject) => {
        const tx = d.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).get(id);
        req.onsuccess = () => {
          const v = req.result as { data: ArrayBuffer } | undefined;
          resolve(v ? v.data : null);
        };
        req.onerror = () => reject(req.error);
      });
    },
    async put(id, data) {
      const d = await db();
      return new Promise((resolve, reject) => {
        const tx = d.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).put({
          id,
          bytes: data.byteLength,
          updatedAt: Date.now(),
          data,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async remove(id) {
      const d = await db();
      return new Promise((resolve, reject) => {
        const tx = d.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async clear() {
      const d = await db();
      return new Promise((resolve, reject) => {
        const tx = d.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
  };
}

export async function gunzipBuffer(buf: ArrayBuffer): Promise<ArrayBuffer> {
  const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (head[0] !== 0x1f || head[1] !== 0x8b) {
    return buf;
  }
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

export class PackStore {
  private backendPromise: Promise<StorageBackend>;
  private inflight = new Map<string, Promise<void>>();
  private persisted = false;
  private cachedMeta: Record<string, StoredPackMeta> = {};

  constructor() {
    this.backendPromise = this.initBackend();
  }

  private async initBackend(): Promise<StorageBackend> {
    if (navigator.storage && typeof navigator.storage.persist === "function") {
      try {
        this.persisted = await navigator.storage.persist();
      } catch {
        this.persisted = false;
      }
    }
    const opfs = await createOpfsBackend();
    const backend = opfs ?? createIdbBackend();
    this.cachedMeta = await backend.list();
    return backend;
  }

  async refresh(): Promise<StorageSummary> {
    const backend = await this.backendPromise;
    this.cachedMeta = await backend.list();
    let quotaBytes: number | null = null;
    let usageBytes: number | null = null;
    if (navigator.storage && typeof navigator.storage.estimate === "function") {
      try {
        const est = await navigator.storage.estimate();
        quotaBytes = est.quota ?? null;
        usageBytes = est.usage ?? null;
      } catch {
        // ignore
      }
    }
    const totalBytes = Object.values(this.cachedMeta).reduce((s, p) => s + p.bytes, 0);
    return {
      backend: backend.name,
      persisted: this.persisted,
      totalBytes,
      quotaBytes,
      usageBytes,
      packs: { ...this.cachedMeta },
    };
  }

  getCachedIds(): Set<string> {
    return new Set(Object.keys(this.cachedMeta));
  }

  has(id: string): boolean {
    return id in this.cachedMeta;
  }

  async readRaw(id: string): Promise<ArrayBuffer | null> {
    const backend = await this.backendPromise;
    return backend.get(id);
  }

  async readDecompressed(id: string): Promise<ArrayBuffer> {
    const raw = await this.readRaw(id);
    if (!raw) throw new Error(`Offline pack not cached: ${id}`);
    return gunzipBuffer(raw);
  }

  async downloadPack(
    pack: PackDescriptor,
    onProgress?: (p: DownloadProgress) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const backend = await this.backendPromise;
    if (pack.id in this.cachedMeta) {
      onProgress?.({
        packId: pack.id,
        label: pack.label,
        loaded: pack.bytes,
        total: pack.bytes,
      });
      return;
    }
    const existing = this.inflight.get(pack.id);
    if (existing) return existing;

    const job = (async () => {
      // Request persistent storage again inside user-triggered download gesture (helps iOS/Safari)
      if (!this.persisted && navigator.storage?.persist) {
        try {
          this.persisted = await navigator.storage.persist();
        } catch {
          // ignore
        }
      }

      const res = await fetch(pack.url, { mode: "cors", signal });
      if (!res.ok) {
        throw new Error(`Download failed (${res.status}) for ${pack.file}`);
      }
      const total = Number(res.headers.get("content-length")) || pack.bytes;
      if (!res.body) {
        const buf = await res.arrayBuffer();
        await backend.put(pack.id, buf);
        this.cachedMeta[pack.id] = { id: pack.id, bytes: buf.byteLength, updatedAt: Date.now() };
        onProgress?.({ packId: pack.id, label: pack.label, loaded: buf.byteLength, total: buf.byteLength });
        return;
      }

      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let loaded = 0;
      onProgress?.({ packId: pack.id, label: pack.label, loaded: 0, total });

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loaded += value.byteLength;
          onProgress?.({ packId: pack.id, label: pack.label, loaded, total });
        }
      }

      // Concatenate into single ArrayBuffer cleanly
      const combined = new Uint8Array(loaded);
      let offset = 0;
      for (const c of chunks) {
        combined.set(c, offset);
        offset += c.byteLength;
      }

      if (combined.byteLength < 64) {
        throw new Error(`Downloaded pack ${pack.file} is unexpectedly small (${combined.byteLength} bytes)`);
      }

      await backend.put(pack.id, combined.buffer);
      this.cachedMeta[pack.id] = {
        id: pack.id,
        bytes: combined.byteLength,
        updatedAt: Date.now(),
      };
      onProgress?.({ packId: pack.id, label: pack.label, loaded: combined.byteLength, total: combined.byteLength });
    })();

    this.inflight.set(pack.id, job);
    try {
      await job;
    } finally {
      this.inflight.delete(pack.id);
    }
  }

  async deletePack(id: string): Promise<void> {
    const backend = await this.backendPromise;
    await backend.remove(id);
    delete this.cachedMeta[id];
  }

  async clearAll(): Promise<void> {
    const backend = await this.backendPromise;
    await backend.clear();
    this.cachedMeta = {};
  }
}

export const packStore = new PackStore();
