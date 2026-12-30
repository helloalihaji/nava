# Goftogoo — 100% Offline Live Voice Conversation Translator PWA

Lightweight, mobile-first, zero-backend **Live Voice Conversation Translator PWA** for face-to-face bilingual conversations — completely offline (Airplane Mode safe) after a one-time language pack download.

Powered by Apache 2.0 WebAssembly engines:
- **Speech-to-Text + Silero VAD + Spoken Language ID**: [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr) (`tinyasr` + `tinylid` + `silero_vad.onnx`)
- **Direct Neural Machine Translation**: [`dkaraush/tinytranslate`](https://github.com/dkaraush/tinytranslate) (direct `A ⇄ B` without pivoting through English)

## First-Class Featured Languages
- **Persian (`fa`)** — RTL (`en-fa.tzf.gz` combined when paired with English, `fa.tzf.gz` standalone otherwise)
- **English (`en`)** — LTR (`en-fa.tzf.gz` for EN⇄FA, `en-ru-uk.tzf.gz` for EN⇄RU and other pairs)
- **Russian (`ru`)** — LTR (`en-ru-uk.tzf.gz`)
- **Armenian (`hy`)** — LTR (`ka-hy.tzf.gz`)
- **Vietnamese (`vi`)** — LTR (`vi.tzf.gz`)

An extensible registry (`src/registry/languages.ts`) makes enabling additional languages (`tr`, `ar`, `uk`, `ka`, `fr`, `de`, `es`, and the rest of the 75+/82 supported languages) a one-line toggle in Settings.

## Key Engineering Highlights
- **Dedicated Web Workers** (`src/workers/asr.worker.ts`, `lid.worker.ts`, `translate.worker.ts`) keep microphone capture and 60fps audio metering smooth.
- **iOS Safari RAM Safety**:
  - Pairs covered by a combined model (`en ⇄ fa`, `en ⇄ ru`) load only **one** ASR model.
  - Pairs needing two separate ASR models (e.g., `fa ⇄ hy`) keep `tinylid` (~4 MiB, single-threaded) warm and swap only the active ASR model from local cache (`tinyasr_free` before `tinyasr_load`) so two ~120 MiB models are never held in RAM simultaneously.
- **Offline Storage (`src/storage/packStore.ts`)**: Stores compressed `.gz` model packs in **OPFS** (with automatic **IndexedDB** fallback for older iOS Safari), requests `navigator.storage.persist()`, and decompresses on-the-fly with native `DecompressionStream("gzip")`.
- **Multi-Threaded WASM + Graceful Fallback**:
  - `public/_headers` sets `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` for Cloudflare Pages.
  - `public/sw.js` precaches the app shell + WASM binaries and injects COOP/COEP headers on static hosts like GitHub Pages.
  - Automatically detects `crossOriginIsolated`, `SharedArrayBuffer`, Relaxed SIMD, and SIMD128, falling back seamlessly to single-threaded WASM when unavailable.
- **Face-to-Face 180° Split Mode**: Rotates the top pane 180° so two people sitting across a table can both read live transcriptions and translations upright.
- **Unified Tap + Hold-to-Talk Record Control**: Quick tap starts a continuous VAD end-of-turn conversation loop; press-and-hold (>320 ms) works as push-to-talk. Includes a quick manual `A / Auto / B` speaker override pill for noisy rooms and **Casual** register (`ctrl_mask = 1 << 1`) by default.

## Development & Build

```bash
npm install
npm run dev      # http://localhost:5173 (with COOP/COEP headers enabled)
npm run build    # Type-check + static build to dist/
npm run preview  # Preview dist/ with COOP/COEP headers
```

## Model Hosting, CORS & `COEP: require-corp`
By default, model packs download directly from `raw.githubusercontent.com/dkaraush/tinyasr/main/models/` and `raw.githubusercontent.com/dkaraush/tinytranslate/main/models/`, which serve both:
- `Access-Control-Allow-Origin: *`
- `Cross-Origin-Resource-Policy: cross-origin`

For production reliability, faster global CDN edge speed, or strict enterprise networks, you can self-host the `.gz` model files either in `public/models/` (same-origin) or on **Cloudflare R2** (with `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`) and point the build to your bucket via environment variables:

```bash
VITE_ASR_MODEL_BASE="https://models.yourdomain.com/tinyasr/" \
VITE_TRANSLATE_MODEL_BASE="https://models.yourdomain.com/tinytranslate/" \
npm run build
```

## Deploying
- **Cloudflare Pages**: Connect repo, Build command `npm run build`, Output directory `dist`. `public/_headers` is copied into `dist/_headers` automatically.
- **GitHub Pages**: Publish `dist/`. `public/sw.js` enables offline caching and cross-origin isolation headers automatically after first load.
