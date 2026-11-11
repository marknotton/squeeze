export interface AvifEncodeOptions {
  quality: number
  qualityAlpha: number
  denoiseLevel: number
  tileRowsLog2: number
  tileColsLog2: number
  speed: number
  subsample: number
  chromaDeltaQ: boolean
  sharpness: number
  tune: number  // 0=auto, 1=psnr, 2=ssim
  enableSharpYUV: boolean
}

export interface AvifModule {
  encode(data: Uint8ClampedArray, width: number, height: number, options: AvifEncodeOptions): Uint8Array | null
}

declare const moduleFactory: (opts?: { noInitialRun?: boolean }) => Promise<AvifModule>
export default moduleFactory
