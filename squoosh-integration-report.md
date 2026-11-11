# Squoosh Integration Feasibility Report
**Project:** Squeeze — Tauri v2 / React 19  
**Subject:** Viability of extracting Squoosh's image compression logic  
**Date:** June 2026  
**Note:** This evaluation is read-only. No modifications were made to `squoosh-dev`.

---

## Executive Summary

Integration is technically viable and the path is cleaner than expected. Squoosh's compression logic is genuinely decoupled from its UI — each codec is a standalone TypeScript module wrapping a pre-compiled WebAssembly binary. The Tauri webview runs full Chromium, meaning that WASM, Web Workers, and `SharedArrayBuffer` all work natively. No Rust changes are required. The practical bundle weight for a useful codec subset is around 3–4 MB compressed.

---

## 1. Architecture Overview

Squoosh is structured in four clear layers:

```
Preact UI (src/client/)
  └─ WorkerBridge (Comlink RPC)
       └─ Web Workers (src/features/encoders/*/worker/)
            └─ Emscripten WASM modules (codecs/*/enc/*.wasm + JS glue)
```

The key finding is that the boundary between layer 2 and layer 3 is a clean, hard interface. The worker files import nothing from Preact, PostCSS, idb-keyval, or any other UI concern. They are pure TypeScript that initialises a WASM module and exposes an `encode(ImageData, options) → ArrayBuffer` function.

---

## 2. Core Compression Modules

### Codecs Available

| Codec | Encoder | Decoder | Node variant | Notes |
|---|---|---|---|---|
| MozJPEG | ✅ | ✅ | ✅ | Workhorse JPEG encoder |
| WebP | ✅ | ✅ | ✅ | SIMD variant also available |
| AVIF | ✅ | ✅ | ✅ | Multi-thread + node variants |
| OxiPNG | ✅ | — | — | Rust-compiled, parallel variant |
| PNG (decode) | — | ✅ | — | Browser PNG decode |
| JPEG XL | ✅ | ✅ | ✅ | Experimental; large WASM |
| QOI | ✅ | ✅ | — | Lossless, tiny WASM |
| WebP2 | ✅ | ✅ | ✅ | Experimental Google format |

**Recommended subset for Squeeze:** MozJPEG, WebP, AVIF, OxiPNG. These cover the formats users actually need and are the most mature codecs in the set.

### Codec Interface Pattern

Every encoder follows an identical, minimal contract:

```typescript
// e.g. src/features/encoders/mozJPEG/worker/mozjpegEncode.ts
import mozjpeg_enc from 'codecs/mozjpeg/enc/mozjpeg_enc'
import { initEmscriptenModule } from 'features/worker-utils'

let emscriptenModule: Promise<MozJPEGModule>

export default async function encode(
  data: ImageData,
  options: EncodeOptions,
): Promise<ArrayBuffer> {
  if (!emscriptenModule) {
    emscriptenModule = initEmscriptenModule(mozjpeg_enc)
  }
  const module = await emscriptenModule
  const result = module.encode(data.data, data.width, data.height, options)
  return result.buffer as ArrayBuffer
}
```

The entire `worker-utils` helper is 10 lines:

```typescript
export function initEmscriptenModule<T>(moduleFactory): Promise<T> {
  return moduleFactory({ noInitialRun: true })
}

export function blobToArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  return new Response(blob).arrayBuffer()
}
```

This is the entirety of Squoosh's "framework" at the codec layer. There is nothing proprietary or complex to extract.

---

## 3. UI / Compression Coupling Assessment

**Coupling is minimal and intentional.** The UI communicates with compression workers exclusively through `WorkerBridge`, a Comlink-based RPC layer in `src/client/lazy-app/worker-bridge.ts`. This bridge is entirely replaceable — it is Squoosh's glue, not a dependency of the codecs themselves.

The following UI concerns are **completely absent** from the worker/codec layer:

- Preact / JSX
- PostCSS / CSS Modules
- `idb-keyval` (IndexedDB persistence)
- `file-drop-element` (drag-drop UI)
- `pointer-tracker` (pan/zoom UI)
- Service worker / offline cache
- The `comlink` library itself (used only in the bridge layer)

**Conclusion:** The codec workers can be lifted out of Squoosh and dropped into Squeeze with zero UI baggage.

---

## 4. Dependency Analysis

### Build-time dependencies (NOT needed for integration)

Squoosh's build system (Rollup, PostCSS, off-main-thread plugin, etc.) is only needed to produce the Squoosh web app. Since the WASM files are pre-compiled artifacts, Squeeze does not need any of it.

### Runtime dependencies required for the codec layer

| Dependency | Why needed | Bundlable? |
|---|---|---|
| `*.wasm` files | The codecs themselves | ✅ Yes — static assets |
| Emscripten JS glue (`*_enc.js`) | WASM loader | ✅ Yes — plain JS |
| `wasm-feature-detect` (npm, ~2 KB) | Thread support detection for AVIF | ✅ Yes — tiny npm package |

That is the complete list. No other runtime dependency is required to call an encoder.

### Node.js variants — significant finding

Several codecs ship `_node_enc` WASM variants (MozJPEG, WebP, AVIF, JXL, WP2) alongside their browser variants. These load WASM via `fs.readFileSync` rather than `fetch()`, making them suitable for running outside a browser context. This means a future Tauri Rust sidecar approach (spawning a Node.js subprocess) is also viable, should the webview approach ever become a constraint.

---

## 5. WASM Bundle Weight

### All codecs combined
~28.5 MB uncompressed across all WASM files. Not all are needed.

### Recommended subset (uncompressed)

| File | Size |
|---|---|
| `mozjpeg_enc.wasm` | 248 KB |
| `webp_enc.wasm` | 292 KB |
| `webp_enc_simd.wasm` | 364 KB |
| `avif_enc.wasm` | 2.7 MB |
| `avif_enc_mt.wasm` | 2.8 MB |
| `oxipng/pkg/squoosh_oxipng_bg.wasm` | 144 KB |
| `resize/pkg/squoosh_resize_bg.wasm` | 40 KB |
| **Subtotal** | **~6.6 MB** |

Compressed inside a macOS `.app` bundle, this subset lands at roughly **3–4 MB** — well within acceptable range for a desktop app. The AVIF encoder dominates; if AVIF is deprioritised, the subset drops to ~800 KB.

---

## 6. Integration Architecture for Squeeze

### Recommended approach: Webview-native WASM

Tauri's webview is a full Chromium-based engine. WASM, Web Workers, and `SharedArrayBuffer` all work as they would in Chrome. This means the Squoosh codec workers can run inside Squeeze's existing webview with no Rust changes.

**Proposed pipeline:**

```
User drops image file(s) in Squeeze UI
  └─ Tauri: read file bytes (readFile command, already wired)
       └─ ImageData: decode to raw RGBA (browser Canvas API or a decode WASM)
            └─ Codec worker: encode(ImageData, options) → ArrayBuffer
                 └─ Tauri: write output file (writeFile command)
                      └─ Queue item: update status to done
```

**What would need to be written for Squeeze:**

1. A thin `imageProcessor.ts` module that accepts a file path, reads it, dispatches to the right encoder worker, and writes the result — mirroring the existing `convertVideo` flow.
2. A settings panel for per-format options (quality, effort level, etc.) — straightforward given the existing card UI.
3. MIME-type sniffing to detect image vs. video files and route accordingly.

The codec workers themselves can be used essentially verbatim. The main adaptation is replacing Squoosh's `WorkerBridge`/Comlink wiring with direct `Worker` + `postMessage` calls, which is a handful of lines.

### Alternative: Native Rust compression

Rust has `image`, `mozjpeg`, `webp`, and `ravif` crates. This would avoid WASM entirely and compress in the Tauri backend. The trade-off is that codec coverage is narrower, quality tuning is less mature than Squoosh's Emscripten builds, and it discards the existing Squoosh investment entirely. Not recommended given the goal.

---

## 7. Licence

Squoosh is licensed under **Apache 2.0**. Commercial use, modification, and distribution are all permitted. Attribution is required (a notice in the app's About screen or bundled licence file satisfies this). No copyleft concern.

---

## 8. Conclusions

| Question | Finding |
|---|---|
| Is extracting Squoosh's compression logic viable? | **Yes — strongly.** The codec layer is clean, minimal, and has no UI coupling. |
| Can dependencies be bundled in the `.app`? | **Yes.** WASM files are static assets; the only npm runtime dependency is `wasm-feature-detect` at ~2 KB. |
| Can Squoosh's UI be discarded entirely? | **Yes.** Preact, PostCSS, Comlink, idb-keyval, and the entire build system are irrelevant to the compression logic. |

---

## 9. Recommended Next Steps

1. **Prove the extraction with one codec.** Copy `codecs/mozjpeg/enc/mozjpeg_enc.{wasm,js}` and the `mozjpegEncode.ts` worker into a scratch folder in Squeeze. Write a minimal `Worker` harness and confirm a JPEG roundtrip works inside the Tauri webview. This de-risks the approach before committing to the full integration.

2. **Define the target codec set.** MozJPEG, WebP, and AVIF cover ~95% of practical use cases. OxiPNG adds lossless PNG optimisation. JXL and WP2 are experimental and add significant bundle weight — probably omit for v1.

3. **Design the unified queue.** Video and image items should share the same queue UI. The status model (`pending → converting → done | error`) already maps cleanly to image compression. The main new requirement is a format/quality selector per item or globally.

4. **Handle decode.** Squoosh decodes via the browser's native `<canvas>` + `drawImage` for common formats (JPEG, PNG, WebP via browser support), falling back to WASM decoders for AVIF, JXL, etc. The same strategy works in Tauri's webview. This avoids bundling the full decoder WASM set.

5. **Attribution.** Add an About panel or bundled `NOTICE` file crediting the Squoosh project (Apache 2.0 requirement).
