import "./styles/app.css";
import { controller } from "./engine/conversationController";
import { mountApp } from "./ui/App";

// Register Service Worker for offline PWA precaching + COOP/COEP isolation on GitHub Pages
async function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  try {
    await navigator.serviceWorker.register("./sw.js");
    // If host (e.g. GitHub Pages) didn't send COOP/COEP headers on first load,
    // wait for SW activation and reload once so SharedArrayBuffer / multi-threaded WASM enables.
    if (!self.crossOriginIsolated) {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          navigator.serviceWorker.addEventListener(
            "controllerchange",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
      }
      let tried = false;
      try {
        tried = sessionStorage.getItem("nava.coiReload") === "1";
        sessionStorage.setItem("nava.coiReload", "1");
      } catch {
        // ignore
      }
      if (!tried) {
        location.reload();
      }
    }
  } catch (err) {
    console.warn("[Nava] Service worker registration skipped:", err);
  }
}

const root = document.getElementById("app");
if (root) {
  mountApp(root);
}

void controller.init();
void registerServiceWorker();
