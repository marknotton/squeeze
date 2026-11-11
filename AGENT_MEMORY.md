# Squeeze — Agent Handoff Memory

Read this first. It is a snapshot of the project as of 2026-10-08 (app version 0.2.0).

## What it is
**Squeeze** is a small macOS-first desktop utility (Tauri v2 + React 19 + TypeScript) for batch-compressing media. Bundle id `studio.yello.squeeze`. Owner: Mark Notton (Yello Studio). Not a git repo (no history). Package manager: **Yarn 4.9.2** (`.yarnrc.yml`; a stale `package-lock.json` also exists — ignore it, use yarn).

Three **job types** (chosen on first screen, then the whole UI is scoped to it):
1. `image` — Compress & convert JPG/PNG/WebP/AVIF/BMP/TIFF → **jpeg | webp | avif | png**. Done entirely **in the webview** via Squoosh WASM codecs.
2. `video` — Re-encode any common video → MP4 (H.264 + AAC) via **bundled FFmpeg sidecar**.
3. `video-to-gif` — Video → animated GIF (FFmpeg palettegen → gifsicle), or re-optimise an existing GIF (gifsicle only). Many GIF knobs (lossy, colours, dither, frame dedupe/drop, resize/scale).

Shared UX: drop/browse files → choose output dir → options → queue → "Squeeze N Files". Output name = `<stem><suffix>.<ext>`, default suffix `-compressed`. Overwrite detection with confirm modal. Per-file results show size before → after and % saved. Cancel kills the running sidecar. "Show in Finder" links. Error log card. Files can also arrive via Finder "Open With"/double-click (macOS file associations) and window drag-drop.

## Layout
```
index.html, vite.config.ts, tsconfig*.json, package.json
src/
  main.tsx            React entry (imports styles.css, renders <App/>)
  App.tsx   (~1000 lines) ALL UI + orchestration: job types, queue state, conversion loop, event listeners, GifOptionsFields, JobTypePicker, modal
  imageProcessor.ts   Lazy-loads WASM codecs, decodes via <canvas>, encodes, writes via Rust cmd
  icons.tsx           3 inline SVG icons (Image/Video/Gif), 16px viewBox, currentColor strokes
  styles.css (~890)   Single hand-written stylesheet, CSS variables, no framework
  assets/logo.png     Footer logo (also About-panel trigger)
  codecs/{mozjpeg,webp,avif,oxipng}/   Vendored Squoosh builds (.wasm + .js glue + .d.ts) — don't hand-edit
src-tauri/
  src/lib.rs (~890)   All Rust: commands, ffmpeg/gifsicle arg builders, job map, Finder-open handling, unit tests for GIF args
  src/main.rs         calls app_lib::run()
  tauri.conf.json     Window 560x680 (min 480x400), titleBarStyle Overlay, externalBin [ffmpeg, gifsicle], fileAssociations, csp null
  capabilities/default.json  core + dialog + shell(execute/spawn/kill) perms
  binaries/           ffmpeg-<triple>, gifsicle-<triple> sidecars (aarch64 mac + linux present only)
  icons/              app icons; icon.psd / icon.png at repo root are sources
scripts/download-ffmpeg.sh, build-gifsicle.sh   (run both via `yarn setup`)
squoosh-integration-report.md   Original feasibility study for embedding Squoosh codecs
dist/                Vite build output
```

## Commands
```bash
yarn install
yarn setup          # downloads static ffmpeg + builds gifsicle 1.95 from source into src-tauri/binaries (needs rustc + cc/make)
yarn tauri:dev      # full app (Vite on :1420 strictPort + Rust)
yarn tauri:build    # release bundle
yarn dev            # frontend only (Tauri APIs will fail in a plain browser)
yarn build          # tsc && vite build
cargo test --manifest-path src-tauri/Cargo.toml   # GIF arg / frame-keep unit tests
```
Sidecars must exist for the host target triple or Tauri build/dev fails.

## Architecture & data flow
- **Image**: JS calls Rust `read_file_bytes(path)` → `Blob` → `<img>` → `<canvas>.getImageData` → WASM `encode()` → Rust `write_image_bytes(desiredPath, data)`. Quality 0–100 maps directly for jpeg/webp/avif; for PNG (OxiPNG) it maps to effort level `round(q/100*6)`. Encoder option presets copy Squoosh defaults (mozjpeg progressive, webp method 4, avif speed 6). Codecs are lazy-imported singletons. Bytes cross IPC as `number[]` (slow for huge files — known weakness).
- **Video**: JS `invoke("convert_file", {jobId, fileIndex, inputPath, outputPath, quality})`. Rust spawns the `ffmpeg` sidecar (libx264 high, preset slow, `-tune animation`, CRF = 18 + (1−q)*22, AAC 64k, metadata stripped, `+faststart`, even-dimension scale), parses stderr for `Duration`/`time=` and emits Tauri events `conversion:progress | conversion:done | conversion:error`. Frontend wraps each job in a Promise stored in `pendingJobs` ref keyed by job id and resolved by those events. Files are processed **sequentially**.
- **GIF**: `optimize_gif` (gifsicle only) or `convert_video_to_gif` (ffmpeg `fps=10` palettegen/paletteuse to a temp GIF in `$TMPDIR`, then gifsicle). Frame dedupe/drop uses per-frame hashes + gifsicle frame selection (`compute_keep`). Always strips comments/names/extensions.
- **Cancel**: `cancel_job` removes child from shared `JobMap` (Arc<Mutex<HashMap>>) and kills it; frontend tracks `cancelledJobs` so a cancel resets the file to `pending` rather than `error`.
- **Finder open**: Rust `RunEvent::Opened` → emits `files:opened` AND buffers in `PendingOpenFiles`; frontend drains via `take_pending_open_files` on mount (handles cold launch race). `inferJobType()` auto-picks job type from extension.
- **Other commands**: `get_file_size`, `reveal_in_finder` (`open -R`), `show_about_panel` (objc2 NSApplication, macOS only; no-op elsewhere).
- Output-path preview + collision check re-runs only when the *pending set* changes (keyed string) — avoids re-scanning on each progress tick. Keep that optimisation.

## State model (App.tsx)
`FileEntry {id, path, name, status: pending|converting|done|error, progress 0–1, outputPath, error, originalSize, compressedSize, qualityUsed, formatUsed}`. Settings kept across job-type switches: outputDir, quality, suffix, gifOptions, format. `changeJobType()` clears queue/errors only. No state library — plain `useState`/`useRef`.

## Conventions
- TypeScript strict, `noUnusedLocals/Parameters` on → `tsc` fails on dead code.
- **No semicolons, double quotes** in TS/TSX; 2-space indent; Rust standard fmt.
- Comments use `// ── Section ───` banner style; explain *why*.
- No UI library, no CSS-in-JS, no Tailwind. Class naming is BEM-ish (`block`, `block-element`, `block--modifier`).
- British spelling in UI copy ("Optimise", "colours").
- Accessibility basics present: `:focus-visible` ring, `aria-pressed` on format tags, `aria-describedby` on inputs.

## Known gaps / gotchas
- Only macOS arm64 (+ linux arm64) sidecars exist; no x86_64 mac or Windows binaries. `reveal_in_finder` is macOS-only (`open -R`).
- `Cargo.toml` version (0.1.0) differs from package.json (0.2.0); tauri.conf `version` points to `../package.json` (authoritative).
- Bundle icon list in tauri.conf references `32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.icns`, `icon.png` — all present.
- CSP is disabled (`null`); shell permissions are broad (`allow-execute/spawn/kill`) — tighten before wider distribution.
- Image decode relies on the webview (WKWebView) — BMP/TIFF support depends on the OS; error is surfaced as "Failed to decode image".
- Image IPC uses `number[]` arrays; large files will be slow/memory heavy. Consider ArrayBuffer/`tauri::ipc::Response`.
- Vite `build.target` is `safari13` on mac (WKWebView) — avoid very new JS features or adjust.
- Files with identical paths are de-duped on add; "convert again" clones an entry.
- No tests on the frontend; Rust tests cover GIF arg building and frame keep logic only.
- Sidecar binaries and codecs are large — `.gitignore` only lists `.claude/settings.local.json` (project isn't in git, so decide ignore rules before `git init`: `node_modules`, `dist`, `src-tauri/target`, `src-tauri/binaries`).

## Design system (see styles.css `:root`)
Light-only, clean "system utility" look: white bg, grey surfaces, **magenta/pink accent `#d63384`**. Cards with 1px borders, uppercase 12px section titles, pill status tags, 13px base type, system font stack, tiny 2px custom range slider, sticky footer 57px, 28px overlay title bar with 76px left inset for macOS traffic lights. Full tokens are in `styles.css`; replicate them when adding UI.
