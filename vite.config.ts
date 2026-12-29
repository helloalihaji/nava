import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

/**
 * Injects every built file in dist/assets/ (main JS, CSS, and all 3 Web Worker bundles)
 * into dist/sw.js PRECACHE_URLS so the PWA reloads and boots all workers 100% in Airplane Mode.
 */
function injectSwPrecachePlugin(): Plugin {
  return {
    name: "nava-sw-precache",
    apply: "build",
    closeBundle() {
      const distDir = path.resolve("dist");
      const assetsDir = path.join(distDir, "assets");
      const swPath = path.join(distDir, "sw.js");
      if (!fs.existsSync(swPath) || !fs.existsSync(assetsDir)) return;

      const assetUrls = fs
        .readdirSync(assetsDir)
        .filter((f) => /\.(js|css)$/.test(f))
        .sort()
        .map((f) => `  "./assets/${f}",`)
        .join("\n");

      const swSrc = fs.readFileSync(swPath, "utf8");
      const updated = swSrc.replace("  /*__PRECACHE_ASSETS__*/", assetUrls);
      fs.writeFileSync(swPath, updated, "utf8");
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [injectSwPrecachePlugin()],
  server: {
    host: true,
    port: 5173,
    headers: isolationHeaders,
  },
  preview: {
    host: true,
    port: 4173,
    headers: isolationHeaders,
  },
  worker: {
    format: "es",
  },
  build: {
    target: "es2022",
    sourcemap: false,
    assetsInlineLimit: 0,
  },
});
