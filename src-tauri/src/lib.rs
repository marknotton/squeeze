use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use regex::Regex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt;

// ── Shared job state ──────────────────────────────────────────────────────────

type JobMap = Arc<Mutex<HashMap<String, tauri_plugin_shell::process::CommandChild>>>;

/// File paths from a macOS "Open With Squeeze" / double-click launch, buffered
/// until the frontend has mounted and can claim them via `take_pending_open_files`.
type PendingOpenFiles = Arc<Mutex<Vec<String>>>;

// ── Event payloads ────────────────────────────────────────────────────────────

#[derive(Clone, Serialize)]
struct ProgressPayload {
    job_id: String,
    file_index: usize,
    progress: f64,
    current_time: f64,
}

#[derive(Clone, Serialize)]
struct DonePayload {
    job_id: String,
    file_index: usize,
    output_path: String,
}

#[derive(Clone, Serialize)]
struct ErrorPayload {
    job_id: String,
    file_index: usize,
    error: String,
}

// ── FFmpeg argument builder ───────────────────────────────────────────────────

/// Map a 0–100 quality value to an H.264 CRF (Constant Rate Factor).
///   quality 100 → CRF 18  (excellent, large file)
///   quality  75 → CRF 24  (good — matches the previous hard-coded default)
///   quality   0 → CRF 40  (poor, small file)
fn quality_to_crf(quality: u8) -> u32 {
    let q = quality.min(100) as f64 / 100.0;
    (18.0 + (1.0 - q) * 22.0).round() as u32
}

// ── Output resolution ─────────────────────────────────────────────────────────

/// Target output size for video jobs, chosen next to the quality slider.
/// Arrives from the frontend as `{ mode: "height", value: 720 }` etc.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
enum Resolution {
    /// Keep the source dimensions (only rounded down to even for yuv420p).
    Original,
    /// Set the *shorter* side to `value` px ("720p"), so portrait clips get
    /// 720×1280 rather than 405×720. Larger than the source upscales.
    Height { value: u32 },
    /// Scale both sides by `value` percent (50 halves, 200 doubles).
    Percent { value: f64 },
}

/// Smallest/largest values accepted from the UI. Anything outside is clamped
/// rather than rejected so a stray typed value can't fail a whole batch.
const MIN_HEIGHT: u32 = 16;
const MAX_HEIGHT: u32 = 8640;
const MIN_PERCENT: f64 = 1.0;
const MAX_PERCENT: f64 = 400.0;

/// Build the ffmpeg `scale` filter for a resolution choice.
/// Aspect ratio is always preserved and both sides stay even, which libx264
/// needs for yuv420p. Lanczos keeps detail when downscaling and limits
/// blockiness when upscaling.
fn scale_filter(resolution: &Resolution) -> String {
    match resolution {
        Resolution::Original => "scale=trunc(iw/2)*2:trunc(ih/2)*2".into(),
        Resolution::Height { value } => {
            // Round the requested side to even; `-2` derives the other side
            // from the aspect ratio and rounds it to even too.
            let h = ((*value).clamp(MIN_HEIGHT, MAX_HEIGHT) / 2) * 2;
            format!("scale='if(gte(iw,ih),-2,{h})':'if(gte(iw,ih),{h},-2)':flags=lanczos")
        }
        Resolution::Percent { value } => {
            let p = if value.is_finite() { (*value).clamp(MIN_PERCENT, MAX_PERCENT) } else { 100.0 };
            if (p - 100.0).abs() < f64::EPSILON {
                return scale_filter(&Resolution::Original);
            }
            let f = format!("{:.4}", p / 100.0);
            format!("scale='max(2,trunc(iw*{f}/2)*2)':'max(2,trunc(ih*{f}/2)*2)':flags=lanczos")
        }
    }
}

/// Build the FFmpeg arguments for Squeeze's MP4 converter.
fn build_args(input: &str, output: &str, quality: u8, resolution: &Resolution) -> Vec<String> {
    let crf = quality_to_crf(quality);
    vec![
        "-i".into(),
        input.into(),
        // Video: H.264 high profile, quality-driven CRF, animation tune
        "-c:v".into(),
        "libx264".into(),
        "-profile:v".into(),
        "high".into(),
        "-preset".into(),
        "slow".into(),
        "-crf".into(),
        crf.to_string(),
        "-tune".into(),
        "animation".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-vf".into(),
        scale_filter(resolution),
        // Audio: AAC 64 kbps — sufficient for screen recording/voice content
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        "64k".into(),
        "-ar".into(),
        "44100".into(),
        // Strip all input metadata (EXIF-equivalent tags, creation time, etc.)
        "-map_metadata".into(),
        "-1".into(),
        "-map_chapters".into(),
        "-1".into(),
        // Container
        "-f".into(),
        "mp4".into(),
        "-movflags".into(),
        "+faststart".into(),
        // Overwrite output
        "-y".into(),
        output.into(),
    ]
}

// ── Gifsicle argument builder ─────────────────────────────────────────────────

/// GIF optimisation/resize options coming from the frontend.
/// All fields are optional toggles; absent/false means "leave as-is".
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct GifOptions {
    /// Coalesce (unoptimize) into full-frame animations instead of optimising.
    #[serde(default)]
    coalesce: bool,
    /// Optimisation level 1–3 (2 = use transparency, preserving static bg). Ignored when coalescing.
    #[serde(default = "default_optimize_level")]
    optimize_level: u8,
    /// Lossy LZW compression amount (gifsicle default 20, our UI default 15). None = off.
    #[serde(default)]
    lossy: Option<u32>,
    /// Reduce to at most N colours per output (2–256). None = keep.
    #[serde(default)]
    colors: Option<u32>,
    /// Dither when reducing colours.
    #[serde(default)]
    dither: bool,
    /// Force a single global colour table shared by every frame.
    #[serde(default)]
    single_colormap: bool,
    /// Drop consecutive duplicate frames.
    #[serde(default)]
    dedupe: bool,
    /// Drop every Nth frame (2, 3 or 4). None/0/1 = keep all.
    #[serde(default)]
    drop_every: Option<u32>,
    /// Resize target width in px. Pairs with resize_height; `_` (aspect) when the other is set alone.
    #[serde(default)]
    resize_width: Option<u32>,
    /// Resize target height in px.
    #[serde(default)]
    resize_height: Option<u32>,
    /// Percentage scale, e.g. 50.0 halves, 200.0 doubles. Applied via --scale.
    #[serde(default)]
    scale: Option<f64>,
}

fn default_optimize_level() -> u8 { 2 }

/// Build the transform arguments (everything except the input file, frame
/// selection and `-o output`). These all precede the input on gifsicle's CLI.
fn build_gif_args(opts: &GifOptions) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();

    // Strip metadata: comments, frame names and application extensions.
    args.push("--no-comments".into());
    args.push("--no-names".into());
    args.push("--no-extensions".into());

    // Optimise (store diffs / use transparency) OR coalesce back to full frames.
    if opts.coalesce {
        args.push("--unoptimize".into());
    } else {
        let level = opts.optimize_level.clamp(1, 3);
        args.push(format!("--optimize={level}"));
    }

    // Lossy LZW compression.
    if let Some(l) = opts.lossy {
        args.push(format!("--lossy={l}"));
    }

    // Colour reduction. --colors builds one global colour table shared by every
    // frame, which is also how we honour `single_colormap` (max 256 colours).
    // ponytail: gifsicle has no standalone "one colormap" flag — --colors is it.
    if let Some(c) = opts.colors {
        args.push("--colors".into());
        args.push(c.clamp(2, 256).to_string());
        if opts.dither {
            args.push("--dither".into());
        }
    } else if opts.single_colormap {
        args.push("--colors".into());
        args.push("256".into());
    }

    // Resize. Both dims → exact; one dim → aspect-preserving via that axis.
    match (opts.resize_width, opts.resize_height) {
        (Some(w), Some(h)) => { args.push("--resize".into()); args.push(format!("{w}x{h}")); }
        (Some(w), None)    => { args.push("--resize-width".into()); args.push(w.to_string()); }
        (None, Some(h))    => { args.push("--resize-height".into()); args.push(h.to_string()); }
        (None, None)       => {}
    }

    // Percentage scale (independent of resize; supports up- and down-scaling).
    if let Some(s) = opts.scale {
        if s > 0.0 {
            args.push("--scale".into());
            args.push(format!("{:.4}", s / 100.0));
        }
    }

    args
}

/// Given per-frame content hashes, decide which frames to keep.
/// `dedupe` drops a frame identical to the last kept one; `drop_every` drops
/// every Nth frame (index N-1, 2N-1, …). Pure so it can be unit-tested.
fn compute_keep(hashes: &[u64], dedupe: bool, drop_every: Option<u32>) -> Vec<bool> {
    let mut keep = vec![true; hashes.len()];

    if dedupe {
        let mut last: Option<u64> = None;
        for (i, &h) in hashes.iter().enumerate() {
            if Some(h) == last {
                keep[i] = false;
            } else {
                last = Some(h);
            }
        }
    }

    if let Some(n) = drop_every {
        if n >= 2 {
            for i in 0..keep.len() {
                if (i as u32) % n == n - 1 {
                    keep[i] = false;
                }
            }
        }
    }

    keep
}

/// Parse the frame count from `gifsicle --info` output (first line: "* file N images").
fn parse_frame_count(info: &str) -> Option<usize> {
    let re = Regex::new(r"(\d+)\s+images?").ok()?;
    let caps = re.captures(info)?;
    caps[1].parse().ok()
}

// ── Progress line parsers ─────────────────────────────────────────────────────

fn parse_duration(text: &str) -> Option<f64> {
    // "Duration: HH:MM:SS.cc"
    let re = Regex::new(r"Duration:\s*(\d+):(\d+):(\d+\.\d+)").ok()?;
    let caps = re.captures(text)?;
    let h: f64 = caps[1].parse().ok()?;
    let m: f64 = caps[2].parse().ok()?;
    let s: f64 = caps[3].parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + s)
}

fn parse_progress_time(text: &str) -> Option<f64> {
    // "time=HH:MM:SS.SS" (FFmpeg progress line)
    let re = Regex::new(r"time=(\d+):(\d+):(\d+\.\d+)").ok()?;
    let caps = re.captures(text)?;
    let h: f64 = caps[1].parse().ok()?;
    let m: f64 = caps[2].parse().ok()?;
    let s: f64 = caps[3].parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + s)
}

// ── Tauri commands ────────────────────────────────────────────────────────────

/// Start converting a single video file asynchronously.
///
/// Emits events:
///   "conversion:progress"  — { job_id, file_index, progress (0..1), current_time }
///   "conversion:done"      — { job_id, file_index, output_path }
///   "conversion:error"     — { job_id, file_index, error }
#[tauri::command]
async fn convert_file(
    app: AppHandle,
    job_map: State<'_, JobMap>,
    job_id: String,
    file_index: usize,
    input_path: String,
    output_path: String,
    quality: u8,
    resolution: Option<Resolution>,
) -> Result<(), String> {
    let resolution = resolution.unwrap_or(Resolution::Original);
    let args = build_args(&input_path, &output_path, quality, &resolution);

    let (mut rx, child) = app
        .shell()
        .sidecar("ffmpeg")
        .map_err(|e| format!("sidecar error: {e}"))?
        .args(args)
        .spawn()
        .map_err(|e| format!("spawn error: {e}"))?;

    {
        let mut map = job_map.lock().unwrap();
        map.insert(job_id.clone(), child);
    }

    // Clone everything needed by the background task
    let app_ev = app.clone();
    let jid = job_id.clone();
    let out = output_path.clone();
    let jmap = (*job_map).clone();

    tauri::async_runtime::spawn(async move {
        let mut duration: Option<f64> = None;
        let mut stderr_tail = String::new(); // keep last ~2 KB for error messages

        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stderr(bytes) => {
                    let chunk = String::from_utf8_lossy(&bytes).to_string();

                    // Keep a rolling tail for error reporting
                    stderr_tail.push_str(&chunk);
                    if stderr_tail.len() > 2048 {
                        stderr_tail = stderr_tail[stderr_tail.len() - 2048..].to_string();
                    }

                    // Split on CR/LF to handle FFmpeg's \r progress updates
                    for line in chunk.split(|c: char| c == '\r' || c == '\n') {
                        if line.is_empty() {
                            continue;
                        }

                        // Capture duration from the info header
                        if duration.is_none() {
                            if let Some(d) = parse_duration(line) {
                                duration = Some(d);
                            }
                        }

                        // Emit progress events
                        if let Some(current) = parse_progress_time(line) {
                            let progress = duration.map_or(0.0, |d| {
                                if d > 0.0 {
                                    (current / d).min(1.0)
                                } else {
                                    0.0
                                }
                            });
                            let _ = app_ev.emit(
                                "conversion:progress",
                                ProgressPayload {
                                    job_id: jid.clone(),
                                    file_index,
                                    progress,
                                    current_time: current,
                                },
                            );
                        }
                    }
                }

                CommandEvent::Terminated(status) => {
                    // Remove from job map
                    jmap.lock().unwrap().remove(&jid);

                    if status.code == Some(0) {
                        // Emit 100% progress before done
                        let _ = app_ev.emit(
                            "conversion:progress",
                            ProgressPayload {
                                job_id: jid.clone(),
                                file_index,
                                progress: 1.0,
                                current_time: duration.unwrap_or(0.0),
                            },
                        );
                        let _ = app_ev.emit(
                            "conversion:done",
                            DonePayload {
                                job_id: jid.clone(),
                                file_index,
                                output_path: out.clone(),
                            },
                        );
                    } else {
                        let msg = format!(
                            "FFmpeg exited with code {:?}.\n{}",
                            status.code,
                            stderr_tail
                                .lines()
                                .rev()
                                .take(5)
                                .collect::<Vec<_>>()
                                .iter()
                                .rev()
                                .cloned()
                                .collect::<Vec<_>>()
                                .join("\n")
                        );
                        let _ = app_ev.emit(
                            "conversion:error",
                            ErrorPayload {
                                job_id: jid.clone(),
                                file_index,
                                error: msg,
                            },
                        );
                    }
                    break;
                }

                // Stdout is not used by FFmpeg for progress
                _ => {}
            }
        }
    });

    Ok(())
}

// ── Gifsicle sidecar helpers ──────────────────────────────────────────────────

/// Run gifsicle to completion, collecting stdout. Used for the quick
/// `--info` (frame count) and `--explode` (frame extraction) passes.
async fn run_gifsicle_capture(app: &AppHandle, args: Vec<String>) -> Result<String, String> {
    let (mut rx, _child) = app
        .shell()
        .sidecar("gifsicle")
        .map_err(|e| format!("sidecar error: {e}"))?
        .args(args)
        .spawn()
        .map_err(|e| format!("spawn error: {e}"))?;

    let mut stdout = String::new();
    let mut stderr = String::new();
    let mut code: Option<i32> = None;
    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(b) => stdout.push_str(&String::from_utf8_lossy(&b)),
            CommandEvent::Stderr(b) => stderr.push_str(&String::from_utf8_lossy(&b)),
            CommandEvent::Terminated(s) => { code = s.code; break; }
            _ => {}
        }
    }
    if code == Some(0) {
        Ok(stdout)
    } else {
        Err(format!("gifsicle exited with {code:?}: {stderr}"))
    }
}

/// Explode a GIF into full (unoptimised) per-frame files in a temp dir and
/// return their content hashes in frame order. Cleans up the temp dir after.
async fn frame_hashes(app: &AppHandle, input: &str, job_id: &str) -> Result<Vec<u64>, String> {
    use std::hash::{Hash, Hasher};

    let dir = std::env::temp_dir().join(format!("squeeze-gif-{job_id}"));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let base = dir.join("f");

    // --unoptimize so each exploded frame is a complete image → correct comparison.
    let res = run_gifsicle_capture(
        app,
        vec![
            "--unoptimize".into(),
            "--explode".into(),
            input.into(),
            "-o".into(),
            base.to_string_lossy().into_owned(),
        ],
    )
    .await;

    let hashes = (|| -> Result<Vec<u64>, String> {
        res?;
        // Collect exploded frames and sort by the numeric suffix gifsicle appends.
        let mut entries: Vec<(u64, std::path::PathBuf)> = std::fs::read_dir(&dir)
            .map_err(|e| e.to_string())?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter_map(|p| {
                let idx: u64 = p.extension()?.to_str()?.parse().ok()?;
                Some((idx, p))
            })
            .collect();
        entries.sort_by_key(|(idx, _)| *idx);

        let mut out = Vec::with_capacity(entries.len());
        for (_, p) in &entries {
            let bytes = std::fs::read(p).map_err(|e| e.to_string())?;
            let mut h = std::collections::hash_map::DefaultHasher::new();
            bytes.hash(&mut h);
            out.push(h.finish());
        }
        Ok(out)
    })();

    let _ = std::fs::remove_dir_all(&dir);
    hashes
}

/// Core gifsicle pass: applies `options` to `input_path`, writing `output_path`.
/// Awaits gifsicle to completion and returns its result directly — shared by
/// `optimize_gif` (native GIF jobs) and `convert_video_to_gif` (the gifsicle
/// pass that follows ffmpeg's palette-based frame extraction).
async fn gifsicle_optimize_sync(
    app: &AppHandle,
    job_map: &JobMap,
    job_id: &str,
    input_path: String,
    output_path: String,
    options: &GifOptions,
) -> Result<(), String> {
    // Frame dropping needs a frame count (and, for dedupe, per-frame hashes).
    let mut selection: Vec<String> = Vec::new();
    if options.dedupe || options.drop_every.map_or(false, |n| n >= 2) {
        let info = run_gifsicle_capture(app, vec!["--info".into(), input_path.clone()]).await?;
        let count = parse_frame_count(&info).unwrap_or(0);
        if count > 1 {
            let hashes = if options.dedupe {
                frame_hashes(app, &input_path, job_id).await?
            } else {
                vec![0u64; count] // no dedupe → hashes unused
            };
            let keep = compute_keep(&hashes, options.dedupe, options.drop_every);
            // Only add an explicit selection when it actually drops something
            // (and never drops everything).
            if keep.iter().any(|&k| !k) && keep.iter().any(|&k| k) {
                for (i, &k) in keep.iter().enumerate() {
                    if k { selection.push(format!("#{i}")); }
                }
            }
        }
    }

    // Assemble: [transform opts] input [frame selection] -o output
    let mut args = build_gif_args(options);
    args.push(input_path);
    args.extend(selection);
    args.push("-o".into());
    args.push(output_path);

    let (mut rx, child) = app
        .shell()
        .sidecar("gifsicle")
        .map_err(|e| format!("sidecar error: {e}"))?
        .args(args)
        .spawn()
        .map_err(|e| format!("spawn error: {e}"))?;

    { job_map.lock().unwrap().insert(job_id.to_string(), child); }

    let mut stderr_tail = String::new();
    let mut code: Option<i32> = None;
    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stderr(bytes) => {
                stderr_tail.push_str(&String::from_utf8_lossy(&bytes));
                if stderr_tail.len() > 2048 {
                    stderr_tail = stderr_tail[stderr_tail.len() - 2048..].to_string();
                }
            }
            CommandEvent::Terminated(status) => { code = status.code; break; }
            _ => {}
        }
    }
    job_map.lock().unwrap().remove(job_id);

    if code == Some(0) {
        Ok(())
    } else {
        Err(format!("gifsicle exited with code {code:?}.\n{}", stderr_tail.trim()))
    }
}

/// Optimise and/or resize a GIF with gifsicle. Reuses the same
/// "conversion:done" / "conversion:error" events as the video pipeline so the
/// frontend job-tracking is identical.
#[tauri::command]
async fn optimize_gif(
    app: AppHandle,
    job_map: State<'_, JobMap>,
    job_id: String,
    file_index: usize,
    input_path: String,
    output_path: String,
    options: GifOptions,
) -> Result<(), String> {
    let app_ev = app.clone();
    let jmap = (*job_map).clone();
    let jid = job_id.clone();
    let out = output_path.clone();

    tauri::async_runtime::spawn(async move {
        let result = gifsicle_optimize_sync(&app_ev, &jmap, &jid, input_path, out.clone(), &options).await;
        match result {
            Ok(()) => {
                let _ = app_ev.emit("conversion:done", DonePayload { job_id: jid, file_index, output_path: out });
            }
            Err(error) => {
                let _ = app_ev.emit("conversion:error", ErrorPayload { job_id: jid, file_index, error });
            }
        }
    });

    Ok(())
}

/// Convert a video into an animated GIF: ffmpeg extracts a palette-optimised
/// intermediate GIF, then the same gifsicle pass used for native GIF jobs
/// applies the user's GIF options to it. The intermediate file is removed
/// once both stages finish (success or failure).
#[tauri::command]
async fn convert_video_to_gif(
    app: AppHandle,
    job_map: State<'_, JobMap>,
    job_id: String,
    file_index: usize,
    input_path: String,
    output_path: String,
    options: GifOptions,
) -> Result<(), String> {
    let intermediate = std::env::temp_dir().join(format!("squeeze-v2g-{job_id}.gif"));
    let intermediate_str = intermediate.to_string_lossy().into_owned();

    let app_ev = app.clone();
    let jmap = (*job_map).clone();
    let jid = job_id.clone();
    let out = output_path.clone();

    tauri::async_runtime::spawn(async move {
        let ffmpeg_result = (async {
            let ffmpeg_args = vec![
                "-i".to_string(), input_path,
                "-vf".to_string(), "fps=10,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse".to_string(),
                "-y".to_string(), intermediate_str.clone(),
            ];

            let (mut rx, child) = app_ev
                .shell()
                .sidecar("ffmpeg")
                .map_err(|e| format!("sidecar error: {e}"))?
                .args(ffmpeg_args)
                .spawn()
                .map_err(|e| format!("spawn error: {e}"))?;

            { jmap.lock().unwrap().insert(jid.clone(), child); }

            let mut stderr_tail = String::new();
            let mut code: Option<i32> = None;
            while let Some(event) = rx.recv().await {
                match event {
                    CommandEvent::Stderr(bytes) => {
                        stderr_tail.push_str(&String::from_utf8_lossy(&bytes));
                        if stderr_tail.len() > 2048 {
                            stderr_tail = stderr_tail[stderr_tail.len() - 2048..].to_string();
                        }
                    }
                    CommandEvent::Terminated(status) => { code = status.code; break; }
                    _ => {}
                }
            }
            jmap.lock().unwrap().remove(&jid);

            if code == Some(0) {
                Ok(())
            } else {
                Err(format!("FFmpeg (GIF extraction) exited with code {code:?}.\n{}", stderr_tail.trim()))
            }
        })
        .await;

        let result = match ffmpeg_result {
            Ok(()) => gifsicle_optimize_sync(&app_ev, &jmap, &jid, intermediate_str.clone(), out.clone(), &options).await,
            Err(error) => Err(error),
        };

        let _ = std::fs::remove_file(&intermediate);

        match result {
            Ok(()) => {
                let _ = app_ev.emit("conversion:done", DonePayload { job_id: jid, file_index, output_path: out });
            }
            Err(error) => {
                let _ = app_ev.emit("conversion:error", ErrorPayload { job_id: jid, file_index, error });
            }
        }
    });

    Ok(())
}

/// Read a file and return its bytes. Used by the image processor to decode
/// images via a blob URL, avoiding the need for the asset protocol.
#[tauri::command]
fn read_file_bytes(path: String) -> Result<Vec<u8>, String> {
    std::fs::read(&path).map_err(|e| e.to_string())
}

/// Write raw bytes to a file at the given path, overwriting if it already
/// exists. The frontend resolves collisions (via a confirmation prompt)
/// before calling this, so it always writes exactly where it's told.
#[tauri::command]
fn write_image_bytes(desired_path: String, data: Vec<u8>) -> Result<String, String> {
    std::fs::write(&desired_path, &data).map_err(|e| e.to_string())?;
    Ok(desired_path)
}

/// Drain and return any file paths queued by a macOS "Open With Squeeze" launch
/// that arrived before the frontend was ready to listen for the `files:opened` event.
#[tauri::command]
fn take_pending_open_files(state: State<'_, PendingOpenFiles>) -> Vec<String> {
    std::mem::take(&mut *state.lock().unwrap())
}

/// Return the size of a file in bytes. Used by the frontend for size reduction metrics.
#[tauri::command]
fn get_file_size(path: String) -> Result<u64, String> {
    std::fs::metadata(&path)
        .map(|m| m.len())
        .map_err(|e| e.to_string())
}

/// Reveal a file in Finder (macOS).
#[tauri::command]
async fn reveal_in_finder(app: AppHandle, path: String) -> Result<(), String> {
    app.shell()
        .command("open")
        .args(["-R", &path])
        .spawn()
        .map_err(|e| format!("reveal error: {e}"))?;
    Ok(())
}

/// Show the native macOS "About Squeeze" panel, so it's reachable from a
/// button in the UI in addition to the default app menu item.
#[cfg(target_os = "macos")]
#[tauri::command]
fn show_about_panel(app: AppHandle) -> Result<(), String> {
    app.run_on_main_thread(|| {
        use objc2::MainThreadMarker;
        use objc2_app_kit::NSApplication;

        let mtm = unsafe { MainThreadMarker::new_unchecked() };
        NSApplication::sharedApplication(mtm).orderFrontStandardAboutPanel(None);
    })
    .map_err(|e| e.to_string())
}

/// No-op on non-macOS targets — there's no equivalent native panel to show.
#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn show_about_panel() {}

/// Cancel a running conversion by job ID.
#[tauri::command]
async fn cancel_job(
    job_map: State<'_, JobMap>,
    job_id: String,
) -> Result<(), String> {
    let child = {
        let mut map = job_map.lock().unwrap();
        map.remove(&job_id)
    };
    if let Some(child) = child {
        child.kill().map_err(|e| format!("kill error: {e}"))?;
    }
    Ok(())
}

// ── App entry point ───────────────────────────────────────────────────────────

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let job_map: JobMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_open_files: PendingOpenFiles = Arc::new(Mutex::new(Vec::new()));

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .manage(job_map)
        .manage(pending_open_files)
        .invoke_handler(tauri::generate_handler![convert_file, optimize_gif, convert_video_to_gif, cancel_job, reveal_in_finder, write_image_bytes, read_file_bytes, get_file_size, take_pending_open_files, show_about_panel])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        // Fires when the file was opened via Finder's "Open With Squeeze" or a
        // double-click on a supported file (macOS delivers these as file:// URLs).
        if let RunEvent::Opened { urls } = event {
            let paths: Vec<String> = urls
                .into_iter()
                .filter_map(|url| url.to_file_path().ok())
                .map(|path| path.to_string_lossy().into_owned())
                .collect();
            if !paths.is_empty() {
                let _ = app_handle.emit("files:opened", paths.clone());
                let state = app_handle.state::<PendingOpenFiles>();
                state.lock().unwrap().extend(paths);
            }
        }
    });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn opts() -> GifOptions {
        GifOptions {
            coalesce: false,
            optimize_level: 2,
            lossy: None,
            colors: None,
            dither: false,
            single_colormap: false,
            dedupe: false,
            drop_every: None,
            resize_width: None,
            resize_height: None,
            scale: None,
        }
    }

    // Every GIF command strips metadata first, so expected arg lists share this prefix.
    fn expect(rest: &[&str]) -> Vec<String> {
        ["--no-comments", "--no-names", "--no-extensions"]
            .iter()
            .chain(rest.iter())
            .map(|s| s.to_string())
            .collect()
    }

    #[test]
    fn strips_metadata_and_optimises_with_transparency() {
        // Always strips comments/names/extensions; -O2 preserves static background.
        assert_eq!(build_gif_args(&opts()), expect(&["--optimize=2"]));
    }

    #[test]
    fn lossy_colors_dither() {
        let mut o = opts();
        o.lossy = Some(15);
        o.colors = Some(64);
        o.dither = true;
        assert_eq!(
            build_gif_args(&o),
            expect(&["--optimize=2", "--lossy=15", "--colors", "64", "--dither"])
        );
    }

    #[test]
    fn single_colormap_forces_global_table() {
        let mut o = opts();
        o.single_colormap = true;
        assert_eq!(build_gif_args(&o), expect(&["--optimize=2", "--colors", "256"]));
    }

    #[test]
    fn coalesce_replaces_optimize() {
        let mut o = opts();
        o.coalesce = true;
        assert_eq!(build_gif_args(&o), expect(&["--unoptimize"]));
    }

    #[test]
    fn resize_and_scale() {
        let mut o = opts();
        o.resize_width = Some(320);
        assert_eq!(build_gif_args(&o), expect(&["--optimize=2", "--resize-width", "320"]));

        let mut o = opts();
        o.resize_width = Some(320);
        o.resize_height = Some(240);
        assert_eq!(build_gif_args(&o), expect(&["--optimize=2", "--resize", "320x240"]));

        let mut o = opts();
        o.scale = Some(50.0); // 50% → factor 0.5, supports up- and down-scaling
        assert_eq!(build_gif_args(&o), expect(&["--optimize=2", "--scale", "0.5000"]));
    }

    #[test]
    fn keep_drops_every_second_frame() {
        // 6 frames, remove every 2nd → keep 0,2,4.
        let keep = compute_keep(&[0; 6], false, Some(2));
        assert_eq!(keep, vec![true, false, true, false, true, false]);
    }

    #[test]
    fn keep_drops_every_third_frame() {
        let keep = compute_keep(&[0; 6], false, Some(3));
        assert_eq!(keep, vec![true, true, false, true, true, false]);
    }

    #[test]
    fn keep_dedupes_consecutive_duplicates() {
        // a a b b b a → keep first of each run: keep 0, drop 1, keep 2, drop 3,4, keep 5.
        let keep = compute_keep(&[1, 1, 2, 2, 2, 1], true, None);
        assert_eq!(keep, vec![true, false, true, false, false, true]);
    }

    // ── Video resolution ──────────────────────────────────────────────────────

    fn vf(args: &[String]) -> &str {
        let i = args.iter().position(|a| a == "-vf").expect("-vf present");
        &args[i + 1]
    }

    #[test]
    fn original_keeps_even_source_size() {
        let args = build_args("in.mov", "out.mp4", 75, &Resolution::Original);
        assert_eq!(vf(&args), "scale=trunc(iw/2)*2:trunc(ih/2)*2");
    }

    #[test]
    fn height_targets_shorter_side() {
        assert_eq!(
            scale_filter(&Resolution::Height { value: 720 }),
            "scale='if(gte(iw,ih),-2,720)':'if(gte(iw,ih),720,-2)':flags=lanczos"
        );
        // Odd values round down to even; out-of-range values clamp.
        assert!(scale_filter(&Resolution::Height { value: 721 }).contains(",720)"));
        assert!(scale_filter(&Resolution::Height { value: 1 }).contains(",16)"));
        assert!(scale_filter(&Resolution::Height { value: 99_999 }).contains(",8640)"));
    }

    #[test]
    fn percent_scales_both_sides() {
        assert_eq!(
            scale_filter(&Resolution::Percent { value: 50.0 }),
            "scale='max(2,trunc(iw*0.5000/2)*2)':'max(2,trunc(ih*0.5000/2)*2)':flags=lanczos"
        );
        assert!(scale_filter(&Resolution::Percent { value: 200.0 }).contains("iw*2.0000"));
        assert!(scale_filter(&Resolution::Percent { value: 1000.0 }).contains("iw*4.0000"));
        // 100% is the same as original.
        assert_eq!(
            scale_filter(&Resolution::Percent { value: 100.0 }),
            scale_filter(&Resolution::Original)
        );
    }

    #[test]
    fn resolution_deserialises_from_frontend_shape() {
        let r: Resolution = serde_json::from_str(r#"{"mode":"height","value":1080}"#).unwrap();
        assert_eq!(r, Resolution::Height { value: 1080 });
        let r: Resolution = serde_json::from_str(r#"{"mode":"percent","value":25}"#).unwrap();
        assert_eq!(r, Resolution::Percent { value: 25.0 });
        let r: Resolution = serde_json::from_str(r#"{"mode":"original"}"#).unwrap();
        assert_eq!(r, Resolution::Original);
    }

    #[test]
    fn frame_count_parsed_from_info() {
        assert_eq!(parse_frame_count("* anim.gif 12 images\n  logical screen 100x100"), Some(12));
        assert_eq!(parse_frame_count("* still.gif 1 image"), Some(1));
    }
}
