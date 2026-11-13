import { invoke } from "@tauri-apps/api/core"
import type { MozJpegModule } from "./codecs/mozjpeg/mozjpeg_enc"
import type { WebPModule } from "./codecs/webp/webp_enc"
import type { AvifModule } from "./codecs/avif/avif_enc"
import { resizeImageData } from "./resize"
import { targetSize, type Resolution } from "./resolution"

export type ImageFormat = "jpeg" | "webp" | "avif" | "png"

export const FORMAT_EXT: Record<ImageFormat, string> = {
  jpeg: "jpg",
  webp: "webp",
  avif: "avif",
  png:  "png",
}


export interface CompressResult {
  path: string
  inputSize: number
  outputSize: number
  width: number
  height: number
}

// ── Lazy singleton encoder modules ────────────────────────────────────────────

let mozjpegMod: MozJpegModule | null = null
let webpMod: WebPModule | null = null
let avifMod: AvifModule | null = null
let oxipngReady = false
let oxipngOptimise: ((data: Uint8ClampedArray, w: number, h: number, level: number, interlace: boolean) => Uint8Array) | null = null

async function getMozJpeg(): Promise<MozJpegModule> {
  if (!mozjpegMod) {
    const { default: factory } = await import("./codecs/mozjpeg/mozjpeg_enc.js")
    mozjpegMod = await factory({ noInitialRun: true })
  }
  return mozjpegMod
}

async function getWebP(): Promise<WebPModule> {
  if (!webpMod) {
    const { default: factory } = await import("./codecs/webp/webp_enc.js")
    webpMod = await factory({ noInitialRun: true })
  }
  return webpMod
}

async function getAvif(): Promise<AvifModule> {
  if (!avifMod) {
    const { default: factory } = await import("./codecs/avif/avif_enc.js")
    avifMod = await factory({ noInitialRun: true })
  }
  return avifMod
}

async function getOxiPNG(): Promise<(data: Uint8ClampedArray, w: number, h: number, level: number, interlace: boolean) => Uint8Array> {
  if (!oxipngReady) {
    const mod = await import("./codecs/oxipng/squoosh_oxipng.js")
    await mod.default()
    oxipngOptimise = mod.optimise
    oxipngReady = true
  }
  return oxipngOptimise!
}

// ── Image decode via browser canvas ──────────────────────────────────────────

async function decodeToImageData(bytes: number[]): Promise<ImageData> {
  const blob = new Blob([new Uint8Array(bytes)])
  const blobUrl = URL.createObjectURL(blob)

  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(blobUrl)
      const canvas = document.createElement("canvas")
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      const ctx = canvas.getContext("2d")
      if (!ctx) { reject(new Error("Could not get 2D canvas context")); return }
      ctx.drawImage(img, 0, 0)
      resolve(ctx.getImageData(0, 0, canvas.width, canvas.height))
    }
    img.onerror = () => {
      URL.revokeObjectURL(blobUrl)
      reject(new Error("Failed to decode image — format may not be supported"))
    }
    img.src = blobUrl
  })
}

// ── Encode options (Squoosh defaults) ────────────────────────────────────────

function mozjpegOpts(quality: number) {
  return {
    quality,
    baseline: false,
    arithmetic: false,
    progressive: true,
    optimize_coding: true,
    smoothing: 0,
    color_space: 3,
    quant_table: 3,
    trellis_multipass: false,
    trellis_opt_zero: false,
    trellis_opt_table: false,
    trellis_loops: 1,
    auto_subsample: true,
    chroma_subsample: 2,
    separate_chroma_quality: false,
    chroma_quality: quality,
  } as const
}

function webpOpts(quality: number) {
  return {
    quality,
    target_size: 0,
    target_PSNR: 0,
    method: 4,
    sns_strength: 50,
    filter_strength: 60,
    filter_sharpness: 0,
    filter_type: 1,
    partitions: 0,
    segments: 4,
    pass: 1,
    show_compressed: 0,
    preprocessing: 0,
    autofilter: 0,
    partition_limit: 0,
    alpha_compression: 1,
    alpha_filtering: 1,
    alpha_quality: 100,
    lossless: 0,
    exact: 0,
    image_hint: 0,
    emulate_jpeg_size: 0,
    thread_level: 0,
    low_memory: 0,
    near_lossless: 100,
    use_delta_palette: 0,
    use_sharp_yuv: 0,
  } as const
}

function avifOpts(quality: number) {
  return {
    quality,
    qualityAlpha: -1,
    denoiseLevel: 0,
    tileRowsLog2: 0,
    tileColsLog2: 0,
    speed: 6,
    subsample: 1,
    chromaDeltaQ: false,
    sharpness: 0,
    tune: 0,
    enableSharpYUV: false,
  } as const
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Compress an image file to the given format and write it to `desiredPath`
 * (already fully resolved by the caller — same shape as the video/gif pipelines).
 * Returns the actual output path plus input/output byte sizes.
 *
 * quality meaning per format:
 *   jpeg / webp / avif → 0–100 (higher = better)
 *   png (OxiPNG)       → 0–6 effort level (higher = more compression)
 *
 * `resolution` resizes (up or down) before encoding, keeping the aspect ratio.
 */
export async function compressImage(
  filePath: string,
  desiredPath: string,
  format: ImageFormat,
  quality: number,
  resolution: Resolution = { mode: "original" },
): Promise<CompressResult> {
  const bytes = await invoke<number[]>("read_file_bytes", { path: filePath })
  const inputSize = bytes.length
  const decoded = await decodeToImageData(bytes)
  const size = targetSize(decoded.width, decoded.height, resolution)
  const imageData = resizeImageData(decoded, size.width, size.height)

  let encoded: Uint8Array | null = null

  if (format === "jpeg") {
    const mod = await getMozJpeg()
    encoded = mod.encode(imageData.data, imageData.width, imageData.height, mozjpegOpts(quality))
  } else if (format === "webp") {
    const mod = await getWebP()
    encoded = mod.encode(imageData.data, imageData.width, imageData.height, webpOpts(quality))
  } else if (format === "avif") {
    const mod = await getAvif()
    encoded = mod.encode(imageData.data, imageData.width, imageData.height, avifOpts(quality))
  } else {
    // OxiPNG — map global quality 0–100 → effort level 0–6
    const level = Math.round((quality / 100) * 6)
    const optimise = await getOxiPNG()
    encoded = optimise(imageData.data, imageData.width, imageData.height, level, false)
  }

  if (!encoded) throw new Error(`${format.toUpperCase()} encoding returned null — the image may be too large or malformed`)

  const outputSize = encoded.length

  const path = await invoke<string>("write_image_bytes", {
    desiredPath,
    data: Array.from(encoded),
  })

  return { path, inputSize, outputSize, width: imageData.width, height: imageData.height }
}
