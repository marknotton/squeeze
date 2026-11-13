// ── Output resolution ─────────────────────────────────────────────────────────
// Shared by the image (webview) and video (ffmpeg) pipelines. The Rust side
// mirrors these rules in `scale_filter` in src-tauri/src/lib.rs.

export type ResolutionMode = "original" | "height" | "percent"

/** What the UI holds: the active mode plus the last value used for each mode,
 *  so flipping between Height and Scale doesn't lose the other's value. */
export interface ResolutionSettings {
  mode: ResolutionMode
  height: number
  percent: number
}

/** What a single job is run with. Serialises straight to the Rust `Resolution` enum. */
export type Resolution =
  | { mode: "original" }
  | { mode: "height"; value: number }
  | { mode: "percent"; value: number }

export const HEIGHT_PRESETS = [480, 720, 1080, 1440, 2160]
export const PERCENT_PRESETS = [25, 50, 75, 100, 150, 200]

// Slider ranges. The number box accepts anything inside the clamp range, which
// is wider than the slider so odd sizes are still reachable by typing.
export const HEIGHT_SLIDER = { min: 144, max: 4320, step: 2 }
export const PERCENT_SLIDER = { min: 5, max: 400, step: 1 }
export const HEIGHT_CLAMP = { min: 16, max: 8640 }
export const PERCENT_CLAMP = { min: 1, max: 400 }

export const DEFAULT_RESOLUTION: ResolutionSettings = { mode: "original", height: 1080, percent: 50 }

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

/** Turn UI settings into the per-job value (clamped, so it's always safe to send). */
export function toResolution(s: ResolutionSettings): Resolution {
  if (s.mode === "height") return { mode: "height", value: Math.round(clamp(s.height, HEIGHT_CLAMP.min, HEIGHT_CLAMP.max)) }
  if (s.mode === "percent") {
    const value = clamp(s.percent, PERCENT_CLAMP.min, PERCENT_CLAMP.max)
    return value === 100 ? { mode: "original" } : { mode: "percent", value }
  }
  return { mode: "original" }
}

/** Short label for the done footer, e.g. "720p" or "50%". Null for original. */
export function resolutionLabel(r: Resolution): string | null {
  if (r.mode === "height") return `${r.value}p`
  if (r.mode === "percent") return `${r.value}%`
  return null
}

/** Filename-safe tag for the suggested suffix, e.g. "-720p" or "-50pct". Empty for original. */
export function resolutionSlug(r: Resolution): string {
  if (r.mode === "height") return `-${r.value}p`
  if (r.mode === "percent") return `-${String(r.value).replace(".", "_")}pct`
  return ""
}

/**
 * Output dimensions for an image. "Height" sets the shorter side (so a portrait
 * photo at 1080p becomes 1080 wide), matching how video resolutions are named.
 * Aspect ratio is preserved; images don't need the even-number rounding video does.
 */
export function targetSize(width: number, height: number, r: Resolution): { width: number; height: number } {
  if (r.mode === "original") return { width, height }
  const factor = r.mode === "height" ? r.value / Math.min(width, height) : r.value / 100
  return {
    width: Math.max(1, Math.round(width * factor)),
    height: Math.max(1, Math.round(height * factor)),
  }
}
