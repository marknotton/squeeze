export interface MozJpegEncodeOptions {
  quality: number
  baseline: boolean
  arithmetic: boolean
  progressive: boolean
  optimize_coding: boolean
  smoothing: number
  color_space: number  // 1=GRAYSCALE, 2=RGB, 3=YCbCr
  quant_table: number
  trellis_multipass: boolean
  trellis_opt_zero: boolean
  trellis_opt_table: boolean
  trellis_loops: number
  auto_subsample: boolean
  chroma_subsample: number
  separate_chroma_quality: boolean
  chroma_quality: number
}

export interface MozJpegModule {
  encode(data: Uint8ClampedArray, width: number, height: number, options: MozJpegEncodeOptions): Uint8Array | null
}

declare const moduleFactory: (opts?: { noInitialRun?: boolean }) => Promise<MozJpegModule>
export default moduleFactory
