// Goftogoo PWA Service Worker
// 1. Precaches the app shell and core WASM binaries so reloading offline works reliably.
// 2. Adds COOP/COEP headers on same-origin responses so multi-threaded WASM (SharedArrayBuffer)
//    also works on static hosts like GitHub Pages that don't support custom HTTP headers.
// 3. Passes cross-origin model downloads straight through to our OPFS/IndexedDB packStore.

const CACHE_NAME = "goftogoo-shell-v5";

const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  /*__PRECACHE_ASSETS__*/
  "./wasm/tinyasr.wasm",
  "./wasm/tinyasr-relaxed.wasm",
  "./wasm/tinyasr-mt.wasm",
  "./wasm/tinyasr-mt-relaxed.wasm",
  "./wasm/tinytranslate.wasm",
  "./wasm/tinytranslate-relaxed.wasm",
  "./wasm/tinytranslate-mt.wasm",
  "./wasm/tinytranslate-mt-relaxed.wasm",
  "./wasm/tinytranslate-scalar.wasm",
  "./wasm/tinytranslate-mt-scalar.wasm",
];

function withIsolationHeaders(response) {
  if (
    !response ||
    response.status === 0 ||
    response.type === "opaque" ||
    (response.status >= 300 && response.status < 400)
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  if (!headers.has("Cross-Origin-Opener-Policy")) {
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
  }
  if (!headers.has("Cross-Origin-Embedder-Policy")) {
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  }
  if (!headers.has("Cross-Origin-Resource-Policy")) {
    headers.set("Cross-Origin-Resource-Policy", "same-origin");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(
          PRECACHE_URLS.map((url) =>
            cache.add(new Request(url, { cache: "reload" }))
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;

  const url = new URL(req.url);

  // Let cross-origin model downloads (GitHub Raw / R2 / HuggingFace) bypass SW caching
  // so streaming progress bars stay exact and packs are stored once in OPFS/IndexedDB.
  if (url.origin !== self.location.origin) return;

  // Never cache local /models/* large binaries in SW CacheStorage either (handled by packStore).
  if (url.pathname.includes("/models/")) return;

  // Navigation requests: network-first with offline cache fallback.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy1 = res.clone();
            const copy2 = res.clone();
            caches.open(CACHE_NAME).then((c) => {
              c.put("./index.html", copy1);
              c.put("./", copy2);
            });
          }
          return withIsolationHeaders(res);
        })
        .catch(async () => {
          const cached =
            (await caches.match(req)) ||
            (await caches.match("./index.html")) ||
            (await caches.match("./"));
          return cached ? withIsolationHeaders(cached) : Response.error();
        })
    );
    return;
  }

  // Static assets & WASM: cache-first, populating cache on first fetch.
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return withIsolationHeaders(cached);
      return fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return withIsolationHeaders(res);
      });
    })
  );
});
