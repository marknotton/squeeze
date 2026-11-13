// ── Lanczos3 image resampling ─────────────────────────────────────────────────
// Canvas `drawImage` scaling in WKWebView is bilinear-ish and gets soft/aliased
// on big downscales, so resize the decoded pixels ourselves before encoding.
// Separable two-pass filter (horizontal then vertical) on premultiplied alpha,
// so transparent edges don't pick up dark fringes. Same kernel Squoosh uses.

const LOBES = 3

function sinc(x: number): number {
  if (x === 0) return 1
  const px = Math.PI * x
  return Math.sin(px) / px
}

function lanczos(x: number): number {
  return x > -LOBES && x < LOBES ? sinc(x) * sinc(x / LOBES) : 0
}

/** Precomputed contributions for one axis: for each output pixel, a run of
 *  source indices starting at `start[i]` with `count[i]` normalised weights. */
interface AxisWeights { start: Int32Array; count: Int32Array; weights: Float32Array; stride: number }

function axisWeights(srcSize: number, dstSize: number): AxisWeights {
  const scale = dstSize / srcSize
  // When shrinking, widen the kernel so every source pixel contributes (anti-aliasing).
  const support = scale < 1 ? LOBES / scale : LOBES
  const filterScale = scale < 1 ? scale : 1
  const stride = Math.ceil(support * 2) + 3

  const start = new Int32Array(dstSize)
  const count = new Int32Array(dstSize)
  const weights = new Float32Array(dstSize * stride)

  for (let i = 0; i < dstSize; i++) {
    const centre = (i + 0.5) / scale
    const lo = Math.max(0, Math.floor(centre - support))
    const hi = Math.min(srcSize - 1, Math.ceil(centre + support))
    let total = 0
    let n = 0
    for (let j = lo; j <= hi && n < stride; j++, n++) {
      const w = lanczos((j + 0.5 - centre) * filterScale)
      weights[i * stride + n] = w
      total += w
    }
    if (total !== 0) for (let k = 0; k < n; k++) weights[i * stride + k] /= total
    start[i] = lo
    count[i] = n
  }
  return { start, count, weights, stride }
}

/** Resize RGBA ImageData to `dstW`×`dstH` with Lanczos3. Returns the input untouched if the size is unchanged. */
export function resizeImageData(src: ImageData, dstW: number, dstH: number): ImageData {
  const srcW = src.width
  const srcH = src.height
  if (srcW === dstW && srcH === dstH) return src

  const s = src.data

  // Horizontal pass: srcW×srcH → dstW×srcH. Premultiplies alpha as it reads,
  // so the filter doesn't bleed colour out of fully transparent pixels.
  const hw = axisWeights(srcW, dstW)
  const mid = new Float32Array(dstW * srcH * 4)
  for (let y = 0; y < srcH; y++) {
    const rowIn = y * srcW * 4
    const rowOut = y * dstW * 4
    for (let x = 0; x < dstW; x++) {
      let r = 0, g = 0, b = 0, a = 0
      const base = x * hw.stride
      let p = rowIn + hw.start[x] * 4
      for (let k = 0; k < hw.count[x]; k++, p += 4) {
        const w = hw.weights[base + k]
        const wa = w * s[p + 3] / 255
        r += s[p] * wa; g += s[p + 1] * wa; b += s[p + 2] * wa; a += s[p + 3] * w
      }
      const o = rowOut + x * 4
      mid[o] = r; mid[o + 1] = g; mid[o + 2] = b; mid[o + 3] = a
    }
  }

  // Vertical pass: dstW×srcH → dstW×dstH, then un-premultiply and clamp to bytes.
  const vw = axisWeights(srcH, dstH)
  const out = new Uint8ClampedArray(dstW * dstH * 4)
  const rowStride = dstW * 4
  for (let y = 0; y < dstH; y++) {
    const base = y * vw.stride
    const first = vw.start[y]
    const n = vw.count[y]
    for (let x = 0; x < dstW; x++) {
      let r = 0, g = 0, b = 0, a = 0
      let p = first * rowStride + x * 4
      for (let k = 0; k < n; k++, p += rowStride) {
        const w = vw.weights[base + k]
        r += mid[p] * w; g += mid[p + 1] * w; b += mid[p + 2] * w; a += mid[p + 3] * w
      }
      const o = (y * dstW + x) * 4
      if (a <= 0) {
        out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 0
      } else {
        const alpha = Math.min(255, a)
        const inv = 255 / alpha
        out[o] = r * inv; out[o + 1] = g * inv; out[o + 2] = b * inv; out[o + 3] = alpha
      }
    }
  }

  return new ImageData(out, dstW, dstH)
}
