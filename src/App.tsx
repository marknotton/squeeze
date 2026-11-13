import { useCallback, useEffect, useRef, useState } from "react"
import { open } from "@tauri-apps/plugin-dialog"
import { listen } from "@tauri-apps/api/event"
import { invoke } from "@tauri-apps/api/core"
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { getVersion } from "@tauri-apps/api/app"
import logo from "./assets/logo.png"
import { compressImage, FORMAT_EXT, type ImageFormat } from "./imageProcessor"
import { ImageIcon, VideoIcon, GifIcon } from "./icons"
import { DEFAULT_RESOLUTION, resolutionLabel, resolutionSlug, toResolution, type ResolutionSettings } from "./resolution"
import { ResolutionFields } from "./ResolutionFields"

// ── Job types ─────────────────────────────────────────────────────────────────

type JobType = "image" | "video" | "video-to-gif"

interface JobTypeConfig {
  id: JobType
  title: string
  description: string
  exts: Set<string>
  dialogName: string
  dropHint: string
}

const IMAGE_JOB_EXTS = new Set(["jpg", "jpeg", "png", "webp", "avif", "bmp", "tiff", "tif"])
const VIDEO_JOB_EXTS = new Set([
  "mp4", "mkv", "avi", "mov", "webm", "flv", "wmv", "m4v",
  "3gp", "ogv", "ts", "mts", "m2ts", "vob", "rmvb", "rm",
])
const VIDEO_TO_GIF_EXTS = new Set([...VIDEO_JOB_EXTS, "gif"])

const JOB_TYPES: Record<JobType, JobTypeConfig> = {
  image: {
    id: "image",
    title: "Image Compression & Convert",
    description: "Compress and convert JPG, PNG, WebP and more.",
    exts: IMAGE_JOB_EXTS,
    dialogName: "Image Files",
    dropHint: "Image files (JPG, PNG, WebP, AVIF, BMP, TIFF)",
  },
  video: {
    id: "video",
    title: "Video Compression & Convert",
    description: "Re-encode video files to a smaller MP4.",
    exts: VIDEO_JOB_EXTS,
    dialogName: "Video Files",
    dropHint: "Video files (MP4, MOV, MKV, WebM…)",
  },
  "video-to-gif": {
    id: "video-to-gif",
    title: "Video to GIF",
    description: "Turn a video into an animated GIF, or re-optimise an existing one.",
    exts: VIDEO_TO_GIF_EXTS,
    dialogName: "Video or GIF Files",
    dropHint: "Video files, or an existing GIF to re-optimise",
  },
}

// ── Types ─────────────────────────────────────────────────────────────────────

interface FileEntry {
  id: string
  path: string
  name: string
  status: "pending" | "converting" | "done" | "error"
  progress: number
  outputPath?: string
  error?: string
  originalSize?: number
  compressedSize?: number
  qualityUsed?: number
  formatUsed?: ImageFormat  // image job type only — captured at conversion time
  sizeUsed?: string         // e.g. "720p", "50%" or "1920×1080"; unset when kept original
}

interface ProgressPayload { job_id: string; file_index: number; progress: number; current_time: number }
interface DonePayload    { job_id: string; file_index: number; output_path: string }
interface ErrorPayload   { job_id: string; file_index: number; error: string }
interface ErrorLogEntry  { id: string; time: string; filename: string; message: string }
interface OutputPreview  { path: string; willOverwrite: boolean }

// ── Helpers ───────────────────────────────────────────────────────────────────

let idCounter = 0
function makeId() { return `job-${++idCounter}-${Math.random().toString(36).slice(2, 8)}` }
function fileName(path: string) { return path.split(/[/\\]/).pop() ?? path }
function stemName(name: string) { const dot = name.lastIndexOf("."); return dot > 0 ? name.slice(0, dot) : name }
function fileExt(name: string)  { const dot = name.lastIndexOf("."); return dot > 0 ? name.slice(dot + 1) : "" }

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

/** The extension a job type's output will have (image depends on the chosen format). */
function targetExtFor(jobType: JobType, format: ImageFormat): string {
  if (jobType === "image") return FORMAT_EXT[format]
  if (jobType === "video-to-gif") return "gif"
  return "mp4"
}

/** Single shared output-path builder — suffix always applied. */
function buildOutputPath(file: FileEntry, outputDir: string, suffix: string, jobType: JobType, format: ImageFormat): string {
  return `${outputDir}/${stemName(file.name)}${suffix}.${targetExtFor(jobType, format)}`
}

/** "original → target" — collapses to a single tag when they're the same (e.g. re-optimising a GIF). */
function extTag(originalExt: string, targetExt: string): string {
  const o = originalExt.toUpperCase()
  const t = targetExt.toUpperCase()
  return o === t ? o : `${o} → ${t}`
}

/** Best-guess job type for a file opened via Finder before one has been chosen yet. */
function inferJobType(ext: string): JobType | null {
  if (ext === "gif") return "video-to-gif"
  if (IMAGE_JOB_EXTS.has(ext)) return "image"
  if (VIDEO_JOB_EXTS.has(ext)) return "video"
  return null
}

function TypeIcon({ jobType, isGifSource, className }: { jobType: JobType; isGifSource?: boolean; className?: string }) {
  if (jobType === "video") return <VideoIcon className={className} />
  if (jobType === "image") return <ImageIcon className={className} />
  if (isGifSource) return <GifIcon className={className} />
  return (
    <span className="qitem-icon-group" title="Video → GIF">
      <VideoIcon className={className} /><span className="qitem-icon-arrow">→</span><GifIcon className={className} />
    </span>
  )
}

// ── GIF optimisation settings (one set, applied to the whole queue) ─────────

interface GifSettings {
  coalesce: boolean        // unoptimize → full-frame animation
  optimizeLevel: number    // 1–3 (2 = transparency, preserves static background)
  lossyEnabled: boolean
  lossy: number            // default 15
  colorsEnabled: boolean
  colors: number           // 2–256
  dither: boolean
  singleColormap: boolean  // one global colour table for all frames
  dedupe: boolean          // drop consecutive duplicate frames
  dropEvery: number        // 0 = none, else remove every 2nd/3rd/4th frame
  resizeW: string
  resizeH: string
  scale: string            // percentage
}

const DEFAULT_GIF_SETTINGS: GifSettings = {
  coalesce: false, optimizeLevel: 2, lossyEnabled: true, lossy: 15,
  colorsEnabled: false, colors: 256, dither: false, singleColormap: false,
  dedupe: false, dropEvery: 0, resizeW: "", resizeH: "", scale: "",
}

/** Translate UI settings into the payload expected by the `optimize_gif`/`convert_video_to_gif` commands. */
function buildGifOptions(s: GifSettings) {
  const w = parseInt(s.resizeW, 10)
  const h = parseInt(s.resizeH, 10)
  const sc = parseFloat(s.scale)
  return {
    coalesce: s.coalesce,
    optimizeLevel: s.optimizeLevel,
    lossy: s.lossyEnabled ? s.lossy : null,
    colors: s.colorsEnabled ? s.colors : null,
    dither: s.dither,
    singleColormap: s.singleColormap,
    dedupe: s.dedupe,
    dropEvery: s.dropEvery >= 2 ? s.dropEvery : null,
    resizeWidth: Number.isFinite(w) && w > 0 ? w : null,
    resizeHeight: Number.isFinite(h) && h > 0 ? h : null,
    scale: Number.isFinite(sc) && sc > 0 ? sc : null,
  }
}

/** The GIF options fields — the "Video to GIF" job type's centralised options. */
function GifOptionsFields({ options, onChange, disabled }: {
  options: GifSettings
  onChange: (patch: Partial<GifSettings>) => void
  disabled?: boolean
}) {
  return (
    <div className="gif-options">
      {/* Mode: optimise level / coalesce */}
      <div className="gif-row">
        <label className="gif-check">
          <input type="checkbox" checked={options.coalesce} disabled={disabled}
            onChange={(e) => onChange({ coalesce: e.target.checked })} />
          Coalesce (unoptimise to full frames)
        </label>
        {!options.coalesce && (
          <label className="gif-inline">
            Optimise
            <select value={options.optimizeLevel} disabled={disabled}
              onChange={(e) => onChange({ optimizeLevel: Number(e.target.value) })}>
              <option value={1}>Level 1 — diff frames</option>
              <option value={2}>Level 2 — + transparency</option>
              <option value={3}>Level 3 — best</option>
            </select>
          </label>
        )}
      </div>

      {/* Lossy compression */}
      <div className="gif-row">
        <label className="gif-check">
          <input type="checkbox" checked={options.lossyEnabled} disabled={disabled}
            onChange={(e) => onChange({ lossyEnabled: e.target.checked })} />
          Lossy LZW
        </label>
        <input type="range" min={0} max={200} step={1} disabled={disabled || !options.lossyEnabled}
          value={options.lossy}
          onChange={(e) => onChange({ lossy: Number(e.target.value) })} />
        <span className="gif-num">{options.lossy}</span>
      </div>

      {/* Colour reduction */}
      <div className="gif-row">
        <label className="gif-check">
          <input type="checkbox" checked={options.colorsEnabled} disabled={disabled}
            onChange={(e) => onChange({ colorsEnabled: e.target.checked })} />
          Reduce colours
        </label>
        <input type="number" min={2} max={256} disabled={disabled || !options.colorsEnabled}
          value={options.colors} className="gif-input"
          onChange={(e) => onChange({ colors: Number(e.target.value) })} />
        <label className="gif-check">
          <input type="checkbox" checked={options.dither} disabled={disabled || !options.colorsEnabled}
            onChange={(e) => onChange({ dither: e.target.checked })} />
          Dither
        </label>
      </div>
      <div className="gif-row">
        <label className="gif-check">
          <input type="checkbox" checked={options.singleColormap} disabled={disabled}
            onChange={(e) => onChange({ singleColormap: e.target.checked })} />
          Single colour table for all frames
        </label>
      </div>

      {/* Frame dropping */}
      <div className="gif-row">
        <label className="gif-check">
          <input type="checkbox" checked={options.dedupe} disabled={disabled}
            onChange={(e) => onChange({ dedupe: e.target.checked })} />
          Remove duplicate frames
        </label>
        <label className="gif-inline">
          Drop frames
          <select value={options.dropEvery} disabled={disabled}
            onChange={(e) => onChange({ dropEvery: Number(e.target.value) })}>
            <option value={0}>None</option>
            <option value={2}>Every 2nd</option>
            <option value={3}>Every 3rd</option>
            <option value={4}>Every 4th</option>
          </select>
        </label>
      </div>

      {/* Resize */}
      <div className="gif-row">
        <span className="gif-inline">Resize</span>
        <input type="number" min={1} placeholder="W" className="gif-input" disabled={disabled} value={options.resizeW}
          onChange={(e) => onChange({ resizeW: e.target.value })} />
        <span>×</span>
        <input type="number" min={1} placeholder="H" className="gif-input" disabled={disabled} value={options.resizeH}
          onChange={(e) => onChange({ resizeH: e.target.value })} />
        <span className="gif-inline">or scale</span>
        <input type="number" min={1} placeholder="%" className="gif-input" disabled={disabled} value={options.scale}
          onChange={(e) => onChange({ scale: e.target.value })} />
        <span>%</span>
      </div>
    </div>
  )
}

/** The very first thing the user sees — nothing else renders until a job type is chosen. */
function JobTypePicker({ onSelect }: { onSelect: (t: JobType) => void }) {
  return (
    <div className="card job-type-card">
      <div className="card-header">
        <span className="card-title">Choose a job type</span>
      </div>
      <div className="card-body">
        <div className="job-type-grid" role="group" aria-label="Job type">
          {Object.values(JOB_TYPES).map((cfg) => (
            <div
              key={cfg.id}
              className="job-type-option"
              onClick={() => onSelect(cfg.id)}
            >
              <span className="job-type-option-icon"><TypeIcon jobType={cfg.id} className="job-icon--lg" /></span>
              <span className="job-type-option-text">
                <span className="job-type-option-title">{cfg.title}</span>
                <span className="job-type-option-desc">{cfg.description}</span>
              </span>
              <button
                type="button"
                className="btn btn--primary job-type-start-btn"
                onClick={(e) => { e.stopPropagation(); onSelect(cfg.id) }}
              >
                Start
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

// ── Component ─────────────────────────────────────────────────────────────────

export default function App() {
  const [jobType, setJobType]                 = useState<JobType | null>(null)
  const [files, setFiles]                     = useState<FileEntry[]>([])
  const [outputDir, setOutputDir]             = useState<string>("")
  const [converting, setConverting]           = useState(false)
  const [cancelRequested, setCancelRequested] = useState(false)
  const [errorLog, setErrorLog]               = useState<ErrorLogEntry[]>([])
  const [globalQuality, setGlobalQuality]     = useState(75)
  const [format, setFormat]                   = useState<ImageFormat>("jpeg")
  // null = not edited by hand yet, so the suffix follows the chosen size.
  const [customSuffix, setCustomSuffix]       = useState<string | null>(null)
  const [gifOptions, setGifOptions]           = useState<GifSettings>(DEFAULT_GIF_SETTINGS)
  const [resolution, setResolution]           = useState<ResolutionSettings>(DEFAULT_RESOLUTION)
  const [outputPreview, setOutputPreview]     = useState<Map<string, OutputPreview>>(new Map())
  const [overwriteConfirm, setOverwriteConfirm] = useState<number | null>(null)
  const [version, setVersion]                 = useState("")

  // ── Suggested suffix ────────────────────────────────────────────────────────
  // "-compressed" becomes "-480p-compressed" / "-50pct-compressed" while a size
  // is set, until the user types their own suffix. GIF jobs have no Size option.
  const sizeSlug = jobType === "video-to-gif" ? "" : resolutionSlug(toResolution(resolution))
  const suffix = customSuffix ?? `${sizeSlug}-compressed`

  const pendingJobs = useRef<Map<string, (ok: boolean) => void>>(new Map())
  const cancelledJobs = useRef<Set<string>>(new Set())
  const cancelRef     = useRef(false)
  const jobNames      = useRef<Map<string, string>>(new Map())

  // ── App version (from tauri.conf.json → package.json) ───────────────────────

  useEffect(() => { getVersion().then(setVersion).catch(() => {}) }, [])

  // ── Video conversion event listeners ───────────────────────────────────────

  useEffect(() => {
    const unlisteners: Array<() => void> = []

    listen<ProgressPayload>("conversion:progress", (e) => {
      const { job_id, progress } = e.payload
      setFiles((prev) => prev.map((f) => f.id === job_id ? { ...f, progress } : f))
    }).then((fn) => unlisteners.push(fn))

    listen<DonePayload>("conversion:done", async (e) => {
      const { job_id, output_path } = e.payload
      const compressedSize = await invoke<number>("get_file_size", { path: output_path }).catch(() => 0)
      setFiles((prev) => prev.map((f) =>
        f.id === job_id ? { ...f, status: "done", progress: 1, outputPath: output_path, compressedSize } : f
      ))
      pendingJobs.current.get(job_id)?.(true)
      pendingJobs.current.delete(job_id)
    }).then((fn) => unlisteners.push(fn))

    listen<ErrorPayload>("conversion:error", (e) => {
      const { job_id, error } = e.payload
      const wasCancelled = cancelledJobs.current.has(job_id)
      cancelledJobs.current.delete(job_id)
      setFiles((prev) => prev.map((f) =>
        f.id === job_id
          ? wasCancelled
            ? { ...f, status: "pending", progress: 0 }
            : { ...f, status: "error", error }
          : f
      ))
      if (!wasCancelled) {
        const filename = jobNames.current.get(job_id) ?? "Unknown file"
        setErrorLog((prev) => [...prev, {
          id: makeId(),
          time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
          filename,
          message: error,
        }])
      }
      jobNames.current.delete(job_id)
      pendingJobs.current.get(job_id)?.(false)
      pendingJobs.current.delete(job_id)
    }).then((fn) => unlisteners.push(fn))

    return () => unlisteners.forEach((fn) => fn())
  }, [])

  // ── File helpers ────────────────────────────────────────────────────────────

  const addPaths = useCallback((paths: string[], overrideJobType?: JobType) => {
    const activeType = overrideJobType ?? jobType
    if (!activeType) return
    const exts = JOB_TYPES[activeType].exts
    const newEntries: FileEntry[] = []
    for (const p of paths) {
      const ext = p.split(".").pop()?.toLowerCase() ?? ""
      if (!exts.has(ext)) continue
      newEntries.push({ id: makeId(), path: p, name: fileName(p), status: "pending", progress: 0 })
    }
    if (newEntries.length > 0) {
      setFiles((prev) => {
        const existing = new Set(prev.map((f) => f.path))
        return [...prev, ...newEntries.filter((e) => !existing.has(e.path))]
      })
      setOutputDir((cur) => {
        if (cur) return cur
        const dir = newEntries[0].path.split(/[/\\]/).slice(0, -1).join("/")
        return dir || cur
      })
    }
  }, [jobType])

  // ── Drag-and-drop file events ───────────────────────────────────────────────

  useEffect(() => {
    let unlisten: (() => void) | undefined
    getCurrentWebviewWindow()
      .onDragDropEvent((e) => {
        if (e.payload.type === "drop") {
          addPaths((e.payload as { type: "drop"; paths: string[] }).paths)
        }
      })
      .then((fn) => { unlisten = fn })
    return () => unlisten?.()
  }, [addPaths])

  // ── Files opened via Finder ("Open With Squeeze" / double-click) ────────────
  // No job type may be chosen yet (e.g. a cold launch straight from Finder), so
  // infer one from the first file's extension and jump straight past the picker.

  const openFromFinder = useCallback((paths: string[]) => {
    if (paths.length === 0) return
    const inferred = jobType ?? inferJobType(fileExt(paths[0]).toLowerCase())
    if (!inferred) return
    if (!jobType) setJobType(inferred)
    addPaths(paths, inferred)
  }, [jobType, addPaths])

  useEffect(() => {
    invoke<string[]>("take_pending_open_files").then(openFromFinder).catch(() => {})

    let unlisten: (() => void) | undefined
    listen<string[]>("files:opened", (e) => openFromFinder(e.payload))
      .then((fn) => { unlisten = fn })
    return () => unlisten?.()
  }, [openFromFinder])

  // ── Anticipated output path + collision scan ────────────────────────────────
  // Keyed on the pending set's identity rather than `files` itself, so this
  // doesn't re-scan the filesystem on every progress-percent tick.
  const pendingFiles = files.filter((f) => f.status === "pending")
  const pendingKey = pendingFiles.map((f) => `${f.id}:${f.path}`).join("|")

  useEffect(() => {
    if (!jobType || !outputDir || pendingFiles.length === 0) { setOutputPreview(new Map()); return }
    let cancelled = false

    Promise.all(pendingFiles.map(async (f) => {
      const path = buildOutputPath(f, outputDir, suffix, jobType, format)
      const willOverwrite = path === f.path
        || await invoke<number>("get_file_size", { path }).then(() => true).catch(() => false)
      return [f.id, { path, willOverwrite }] as const
    })).then((entries) => {
      if (!cancelled) setOutputPreview(new Map(entries))
    })

    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingKey, outputDir, suffix, jobType, format])

  async function pickFiles() {
    if (!jobType) return
    const cfg = JOB_TYPES[jobType]
    const result = await open({
      multiple: true,
      filters: [{ name: cfg.dialogName, extensions: Array.from(cfg.exts) }],
    })
    if (!result) return
    addPaths(Array.isArray(result) ? result : [result])
  }

  async function pickOutputDir() {
    const result = await open({ directory: true, multiple: false })
    if (result && typeof result === "string") setOutputDir(result)
  }

  function removeFile(id: string) { setFiles((prev) => prev.filter((f) => f.id !== id)) }
  function clearAll() { setFiles([]) }

  /** Back to the picker — clears the queue/errors for this session, but keeps
   *  output dir / quality / resolution / suffix / GIF options since those are preferences, not job state. */
  function changeJobType() {
    setJobType(null)
    setFiles([])
    setErrorLog([])
    setOutputPreview(new Map())
    setOverwriteConfirm(null)
  }

  function convertAgain(file: FileEntry) {
    const clone: FileEntry = { id: makeId(), path: file.path, name: file.name, status: "pending", progress: 0 }
    setFiles((prev) => [...prev, clone])
  }

  // ── Conversion ──────────────────────────────────────────────────────────────

  /** Squeeze button entry point — gates on the overwrite-confirmation modal first. */
  function requestConversion() {
    if (!canConvert) return
    const overwriteCount = pendingFiles.filter((f) => outputPreview.get(f.id)?.willOverwrite).length
    if (overwriteCount > 0) {
      setOverwriteConfirm(overwriteCount)
    } else {
      runConversion()
    }
  }

  function confirmOverwriteAndRun() {
    setOverwriteConfirm(null)
    runConversion()
  }

  async function runConversion() {
    if (!jobType || !outputDir || files.length === 0 || converting) return
    setConverting(true)
    setCancelRequested(false)
    cancelRef.current = false
    cancelledJobs.current.clear()

    const pending = files.filter((f) => f.status === "pending")
    // Captured once so every file in this run gets the same size, even if the
    // controls are touched mid-batch.
    const targetResolution = toResolution(resolution)
    const targetLabel = resolutionLabel(targetResolution) ?? undefined

    for (const file of pending) {
      if (cancelRef.current) break

      const outputPath = buildOutputPath(file, outputDir, suffix, jobType, format)

      if (jobType === "image") {
        // ── Image: handled entirely in JS/WASM ─────────────────────────────
        setFiles((prev) => prev.map((f) => f.id === file.id ? { ...f, status: "converting", progress: 0, qualityUsed: globalQuality, formatUsed: format } : f))
        try {
          const result = await compressImage(file.path, outputPath, format, globalQuality, targetResolution)
          // Images report the real output size; it's more useful than "50%".
          const sizeUsed = targetLabel ? `${result.width}×${result.height}` : undefined
          setFiles((prev) => prev.map((f) =>
            f.id === file.id
              ? { ...f, status: "done", progress: 1, outputPath: result.path, originalSize: result.inputSize, compressedSize: result.outputSize, sizeUsed }
              : f
          ))
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err)
          setFiles((prev) => prev.map((f) =>
            f.id === file.id ? { ...f, status: "error", error: msg } : f
          ))
          setErrorLog((prev) => [...prev, {
            id: makeId(),
            time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
            filename: file.name,
            message: msg,
          }])
        }

      } else if (jobType === "video-to-gif") {
        // ── Video to GIF: existing GIFs go straight through gifsicle; videos go via ffmpeg first ──
        const originalSize = await invoke<number>("get_file_size", { path: file.path }).catch(() => 0)
        setFiles((prev) => prev.map((f) =>
          f.id === file.id ? { ...f, status: "converting", progress: 0, originalSize } : f
        ))
        jobNames.current.set(file.id, file.name)
        const options = buildGifOptions(gifOptions)
        const command = fileExt(file.name).toLowerCase() === "gif" ? "optimize_gif" : "convert_video_to_gif"
        try {
          await new Promise<void>((resolve, reject) => {
            pendingJobs.current.set(file.id, (ok) => { ok ? resolve() : reject(new Error("optimization failed")) })
            invoke(command, { jobId: file.id, fileIndex: files.indexOf(file), inputPath: file.path, outputPath, options })
              .catch((err: unknown) => {
                setFiles((prev) => prev.map((f) => f.id === file.id ? { ...f, status: "error", error: String(err) } : f))
                pendingJobs.current.delete(file.id)
                reject(err)
              })
          })
        } catch { /* continue to next file */ }

      } else {
        // ── Video: handled by Rust/FFmpeg sidecar ──────────────────────────
        const originalSize = await invoke<number>("get_file_size", { path: file.path }).catch(() => 0)
        setFiles((prev) => prev.map((f) =>
          f.id === file.id ? { ...f, status: "converting", progress: 0, originalSize, qualityUsed: globalQuality, sizeUsed: targetLabel } : f
        ))
        jobNames.current.set(file.id, file.name)
        try {
          await new Promise<void>((resolve, reject) => {
            pendingJobs.current.set(file.id, (ok) => { ok ? resolve() : reject(new Error("conversion failed")) })
            invoke("convert_file", { jobId: file.id, fileIndex: files.indexOf(file), inputPath: file.path, outputPath, quality: globalQuality, resolution: targetResolution })
              .catch((err: unknown) => {
                setFiles((prev) => prev.map((f) => f.id === file.id ? { ...f, status: "error", error: String(err) } : f))
                pendingJobs.current.delete(file.id)
                reject(err)
              })
          })
        } catch { /* continue to next file */ }
      }
    }

    setConverting(false)
    setCancelRequested(false)
    cancelRef.current = false
  }

  async function cancelConversion() {
    cancelRef.current = true
    setCancelRequested(true)
    const active = files.find((f) => f.status === "converting")
    if (active) {
      cancelledJobs.current.add(active.id)
      try { await invoke("cancel_job", { jobId: active.id }) } catch { /* best effort */ }
    }
  }

  // ── Derived state ───────────────────────────────────────────────────────────

  const doneCount    = files.filter((f) => f.status === "done").length
  const pendingCount = pendingFiles.length
  const errorCount   = files.filter((f) => f.status === "error").length
  const canConvert   = !converting && outputDir.length > 0 && pendingCount > 0

  // ── Render ──────────────────────────────────────────────────────────────────

  return (
    <div className="app">

      {/* ── App bar ─────────────────────────────────────────── */}
      <header className="appbar" data-tauri-drag-region onMouseDown={(e) => { if (e.button === 0) getCurrentWindow().startDragging() }}>
        <div className="appbar-spacer" />
      </header>

      <div className="scroll-zone">
      <div className="main-content">

        {jobType === null ? (
          <JobTypePicker onSelect={setJobType} />
        ) : (
          <>
            {/* ── Job type banner ──────────────────────────────── */}
            <div className="job-type-banner">
              <button type="button" className="btn btn--ghost change-type-btn" onClick={changeJobType} disabled={converting}>
                ‹ Change job type
              </button>
              <span className="job-type-banner-title">{JOB_TYPES[jobType].title}</span>
            </div>

            {/* ── Top row: Input + Output ──────────────────────── */}
            <div className="top-row">

              {/* Input Files */}
              <div className="card">
                <div className="card-header">
                  <span className="card-title">Input Files</span>
                </div>
                <div className="card-body">
                  <div
                    className={`dropzone${converting ? " dropzone--disabled" : ""}`}
                    onClick={converting ? undefined : pickFiles}
                    onDragOver={(e) => e.preventDefault()}
                  >
                    <span className="dropzone-label">
                      Drop files here or <span className="link">browse</span>
                    </span>
                    <span className="dropzone-hint">{JOB_TYPES[jobType].dropHint}</span>
                  </div>
                  <button className="btn btn--secondary" style={{ width: "100%" }} onClick={pickFiles} disabled={converting}>
                    Browse Files…
                  </button>
                </div>
              </div>

              {/* Output Directory */}
              <div className="card">
                <div className="card-header">
                  <span className="card-title">Output Directory</span>
                </div>
                <div className="card-body">
                  <div className="field">
                    <div className="field-row">
                      <div
                        className={`field-input${!outputDir ? " field-input--placeholder" : ""}`}
                        title={outputDir || "No directory selected"}
                      >
                        {outputDir || "No directory selected"}
                      </div>
                      <button className="btn btn--secondary" onClick={pickOutputDir} disabled={converting}>
                        Browse
                      </button>
                    </div>
                  </div>
                </div>
              </div>

            </div>

            {/* ── Options (centralised, per job type) ──────────── */}
            <div className="card options-card">
              <div className="card-header">
                <span className="card-title">Options</span>
              </div>
              <div className="options-bar">
                {jobType === "image" && (
                  <div className="options-field">
                    <span className="options-field-label">Format</span>
                    <div className="format-tags">
                      {(["jpeg", "webp", "avif", "png"] as ImageFormat[]).map((f) => (
                        <button
                          key={f}
                          type="button"
                          className={`format-tag${format === f ? " format-tag--active" : ""}`}
                          aria-pressed={format === f}
                          disabled={converting}
                          onClick={() => setFormat(f)}
                        >
                          {f.toUpperCase()}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {jobType !== "video-to-gif" && (
                  <div className="options-group">
                    <div className="options-field">
                      <span className="options-field-label">Quality</span>
                      <input
                        type="range"
                        className="quality-slider"
                        min={0}
                        max={100}
                        step={1}
                        value={globalQuality}
                        disabled={converting}
                        aria-describedby="quality-desc"
                        style={{ "--quality-pct": `${globalQuality}%` } as React.CSSProperties}
                        onChange={(e) => setGlobalQuality(Number(e.target.value))}
                      />
                      <span className="quality-value">{globalQuality}</span>
                    </div>
                    <span id="quality-desc" className="options-field-desc">
                      {jobType === "image"
                        ? "Higher values preserve more detail but produce larger files."
                        : "Lower compresses more; higher preserves more detail."}
                    </span>
                  </div>
                )}

                {jobType !== "video-to-gif" && (
                  <ResolutionFields value={resolution} disabled={converting}
                    onChange={(patch) => setResolution((prev) => ({ ...prev, ...patch }))} />
                )}

                {jobType === "video-to-gif" && (
                  <GifOptionsFields options={gifOptions} disabled={converting}
                    onChange={(patch) => setGifOptions((prev) => ({ ...prev, ...patch }))} />
                )}

                <div className="options-group">
                  <div className="options-field">
                    <span className="options-field-label">Suffix</span>
                    <input
                      type="text"
                      className="options-suffix-input"
                      value={suffix}
                      disabled={converting}
                      placeholder="(none)"
                      aria-describedby="suffix-desc"
                      onChange={(e) => setCustomSuffix(e.target.value)}
                    />
                  </div>
                  <span id="suffix-desc" className="options-field-desc">
                    Appended to every output filename, e.g. "photo{suffix}.{targetExtFor(jobType, format)}"
                  </span>
                </div>
              </div>
            </div>

            {/* ── Conversion Queue ─────────────────────────────── */}
            <div className="card queue-card">
              <div className="card-header">
                <span className="card-title">Queue</span>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  {doneCount > 0    && <span className="badge badge--done">{doneCount} done</span>}
                  {errorCount > 0   && <span className="badge badge--error">{errorCount} failed</span>}
                  {pendingCount > 0 && <span className="badge badge--pending">{pendingCount} pending</span>}
                  {converting       && <span className="badge badge--converting"><span className="spinner" /> Processing</span>}
                </div>
              </div>

              {files.length === 0 ? (
                <div className="queue-empty">
                  <span className="queue-empty-title">No files added yet</span>
                  <span>Add files above to get started</span>
                </div>
              ) : (
                <>
                  <ul className="queue-list">
                    {files.map((f) => {
                      const isDone = f.status === "done"
                      const preview = outputPreview.get(f.id)
                      const originalExt = fileExt(f.name)
                      const isGifSource = jobType === "video-to-gif" && originalExt.toLowerCase() === "gif"
                      const targetExt = isDone && f.formatUsed ? FORMAT_EXT[f.formatUsed] : targetExtFor(jobType, format)

                      return (
                        <li key={f.id} className={`qitem${isDone ? " qitem--done" : ""}`}>

                          {/* ── Row 1: icon + name + tag + × ─────────── */}
                          <div className="qitem-row">
                            <span className="qitem-icon"><TypeIcon jobType={jobType} isGifSource={isGifSource} /></span>
                            <span className="qitem-name" title={f.path}>{stemName(f.name)}</span>
                            <span className="qitem-ext">{extTag(originalExt, targetExt)}</span>

                            {/* Overwrite warning */}
                            {!isDone && preview?.willOverwrite && (
                              <span className="status-tag status-tag--warning" title={`Will overwrite: ${preview.path}`}>Overwrite</span>
                            )}

                            {/* Status tag — non-done items (done puts it in the footer) */}
                            {!isDone && (
                              <div className="qitem-status">
                                {f.status === "pending"    && <span className="status-tag status-tag--pending">Pending</span>}
                                {f.status === "converting" && jobType === "video"        && <span className="status-tag status-tag--converting"><span className="spinner" />{Math.round(f.progress * 100)}%</span>}
                                {f.status === "converting" && jobType === "image"        && <span className="status-tag status-tag--converting"><span className="spinner" />Compressing</span>}
                                {f.status === "converting" && jobType === "video-to-gif" && <span className="status-tag status-tag--converting"><span className="spinner" />{isGifSource ? "Optimising" : "Converting to GIF"}</span>}
                                {f.status === "error"                                    && <span className="status-tag status-tag--error">Error</span>}
                              </div>
                            )}

                            <div className="qitem-actions">
                              {!converting && f.status !== "converting" && (
                                <button className="btn btn--icon btn--icon-danger" onClick={() => removeFile(f.id)} title="Remove">×</button>
                              )}
                            </div>
                          </div>

                          {/* ── Row 2: full path (real once done, anticipated while pending) ── */}
                          {isDone && (
                            <div className="qitem-path-row">
                              <span className="qitem-path" title={f.path}>{f.path}</span>
                            </div>
                          )}
                          {!isDone && f.status !== "error" && preview && (
                            <div className="qitem-path-row">
                              <span className="qitem-path" title={preview.path}>{preview.path}</span>
                            </div>
                          )}

                          {/* ── Video progress bar ────────────────────── */}
                          {f.status === "converting" && jobType === "video" && (
                            <div className="qitem-progress">
                              <div className="progress-track">
                                <div className="progress-fill" style={{ width: `${Math.round(f.progress * 100)}%` }} />
                              </div>
                            </div>
                          )}

                          {/* ── Error message ─────────────────────────── */}
                          {f.status === "error" && f.error && (
                            <div className="qitem-error">{f.error.slice(0, 140)}</div>
                          )}

                          {/* ── Done footer — flush full-width ────────── */}
                          {isDone && (
                            <div className="qitem-footer">
                              <span className="status-tag status-tag--done">Completed</span>

                              {f.originalSize != null && f.compressedSize != null && (() => {
                                const diff    = f.originalSize - f.compressedSize
                                const pct     = Math.round((diff / f.originalSize) * 100)
                                const smaller = f.compressedSize < f.originalSize
                                return (
                                  <>
                                    <span className="qitem-footer-sizes">
                                      <span>{fmtBytes(f.originalSize)}</span>
                                      <span className="sz-arrow">→</span>
                                      <span>{fmtBytes(f.compressedSize)}</span>
                                    </span>
                                    <span className={`sz-pct-tag ${smaller ? "sz-pct-tag--smaller" : "sz-pct-tag--bigger"}`}>
                                      {smaller ? `−${pct}%` : `+${Math.abs(pct)}%`}
                                    </span>
                                  </>
                                )
                              })()}

                              {f.qualityUsed != null && (
                                <span className="quality-used-tag" title="Quality">{f.qualityUsed}%</span>
                              )}

                              {f.sizeUsed && (
                                <span className="quality-used-tag" title="Output size">{f.sizeUsed}</span>
                              )}

                              <div className="qitem-footer-spacer" />

                              <div className="qitem-footer-actions">
                                {f.outputPath && (
                                  <button className="finder-link" onClick={() => invoke("reveal_in_finder", { path: f.outputPath })}>
                                    Show in Finder
                                  </button>
                                )}
                                {!converting && (
                                  <button className="btn btn--icon" onClick={() => convertAgain(f)} title="Convert again">↺</button>
                                )}
                              </div>
                            </div>
                          )}

                        </li>
                      )
                    })}
                  </ul>

                  {/* Overall progress — video job type only (has real per-file % progress) */}
                  {converting && jobType === "video" && (
                    <div className="overall">
                      <div className="overall-label">
                        <span>Overall progress</span>
                        <span>{files.filter((f) => f.status === "done" || f.status === "error").length} / {files.length} files</span>
                      </div>
                      <div className="progress-track progress-track--overall">
                        <div
                          className="progress-fill"
                          style={{ width: `${Math.round((files.filter((f) => f.status === "done" || f.status === "error").length / files.length) * 100)}%` }}
                        />
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* ── Error Log ────────────────────────────────────── */}
            {errorLog.length > 0 && (
              <div className="card error-log-card">
                <div className="card-header">
                  <span className="card-title" style={{ color: "var(--error)" }}>Error Log</span>
                  <button className="btn btn--ghost" style={{ padding: "2px 8px", fontSize: 11 }} onClick={() => setErrorLog([])}>
                    Clear
                  </button>
                </div>
                <ul className="error-log-list">
                  {errorLog.map((entry) => (
                    <li key={entry.id} className="error-log-entry">
                      <div className="error-log-meta">
                        <span className="error-log-file">{entry.filename}</span>
                        <span className="error-log-time">{entry.time}</span>
                      </div>
                      <pre className="error-log-msg">{entry.message}</pre>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}

      </div>

      </div>

      {/* ── Footer ─────────────────────────────────────────────── */}
      <div className="footer-sticky">
        <div className="footer-left">
          <button className="footer-logo-btn" onClick={() => invoke("show_about_panel")} title="About Squeeze">
            <img src={logo} className="footer-logo" alt="Squeeze" />
          </button>
          {jobType !== null && (
            <button className="btn btn--ghost" onClick={clearAll} disabled={converting || files.length === 0}>
              Clear Queue
            </button>
          )}
        </div>
        <div className="footer-right">
          {version && <span className="appbar-version">v{version}</span>}
          {jobType !== null && (
            converting ? (
              <button className="btn btn--danger-ghost" onClick={cancelConversion} disabled={cancelRequested}>
                {cancelRequested ? "Cancelling…" : "Cancel"}
              </button>
            ) : (
              <button className="btn btn--primary" onClick={requestConversion} disabled={!canConvert}>
                {pendingCount > 0 ? `Squeeze ${pendingCount} File${pendingCount !== 1 ? "s" : ""}` : "Squeeze"}
              </button>
            )
          )}
        </div>
      </div>

      {/* ── Overwrite confirmation modal ─────────────────────────── */}
      {overwriteConfirm !== null && (
        <div className="modal-backdrop" onClick={() => setOverwriteConfirm(null)}>
          <div className="card modal-panel" onClick={(e) => e.stopPropagation()}>
            <div className="card-header">
              <span className="card-title">Confirm Overwrite</span>
            </div>
            <div className="card-body modal-body">
              <p>
                {overwriteConfirm} file{overwriteConfirm !== 1 ? "s" : ""} will overwrite an existing file. Continue?
              </p>
              <div className="modal-actions">
                <button className="btn btn--secondary" onClick={() => setOverwriteConfirm(null)}>Cancel</button>
                <button className="btn btn--primary" onClick={confirmOverwriteAndRun}>
                  Overwrite {overwriteConfirm} File{overwriteConfirm !== 1 ? "s" : ""}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

    </div>
  )
}
