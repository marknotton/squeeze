#!/usr/bin/env bash
# Build a slim, static FFmpeg for macOS with only what Squeeze uses, and place
# it as a Tauri sidecar. The prebuilt static FFmpeg builds are ~75 MB, so
# building our own keeps the app small.
#
# What Squeeze needs from FFmpeg (see src-tauri/src/lib.rs):
#   - read common video files (decoders + demuxers below)
#   - encode MP4: libx264 + native AAC, mp4 muxer with faststart
#   - encode GIF: fps, split, palettegen, paletteuse filters + gif encoder
#   - scale (incl. lanczos), pixel format and audio resample filters
#   - testsrc2/sine via lavfi, only so CI can smoke-test the binary
#
# Needs: Xcode command line tools (cc, make), pkg-config, curl.
# Run: bash scripts/build-ffmpeg.sh   (takes a few minutes)

set -euo pipefail

FFMPEG_VERSION="7.1.1"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BINARIES_DIR="$SCRIPT_DIR/../src-tauri/binaries"

TARGET=$(rustc -vV 2>/dev/null | grep "^host:" | awk '{print $2}')
if [ -z "$TARGET" ]; then
  echo "Error: could not detect Rust host target. Is rustc installed?" >&2
  exit 1
fi

DEST="$BINARIES_DIR/ffmpeg-$TARGET"
if [ -f "$DEST" ] && [ -x "$DEST" ]; then
  echo "FFmpeg sidecar already present at: $DEST"
  exit 0
fi

if ! command -v pkg-config >/dev/null 2>&1; then
  echo "Error: pkg-config is required (brew install pkgconf)." >&2
  exit 1
fi

mkdir -p "$BINARIES_DIR"
WORK_DIR=$(mktemp -d)
trap 'rm -rf "$WORK_DIR"' EXIT
PREFIX="$WORK_DIR/prefix"
JOBS=$(sysctl -n hw.ncpu 2>/dev/null || nproc)
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}"

# ── x264 (static) ───────────────────────────────────────────────────────────
echo "Building x264…"
curl -fL --progress-bar "https://code.videolan.org/videolan/x264/-/archive/stable/x264-stable.tar.bz2" -o "$WORK_DIR/x264.tar.bz2"
tar -xjf "$WORK_DIR/x264.tar.bz2" -C "$WORK_DIR"
(
  cd "$WORK_DIR/x264-stable"
  ./configure --prefix="$PREFIX" --enable-static --enable-pic --disable-cli \
    --disable-opencl --disable-lavf --disable-swscale --disable-ffms \
    --disable-gpac --disable-lsmash --bit-depth=8
  make -j"$JOBS"
  make install
)

# ── FFmpeg ──────────────────────────────────────────────────────────────────
echo "Building FFmpeg ${FFMPEG_VERSION}…"
curl -fL --progress-bar "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz" -o "$WORK_DIR/ffmpeg.tar.xz"
tar -xJf "$WORK_DIR/ffmpeg.tar.xz" -C "$WORK_DIR"

join() { local IFS=","; echo "$*"; }

DECODERS=(
  h264 hevc vp8 vp9 mpeg4 msmpeg4v1 msmpeg4v2 msmpeg4v3 mpeg1video mpeg2video
  h263 flv wmv1 wmv2 wmv3 vc1 theora prores mjpeg dnxhd rv10 rv20 rv30 rv40
  svq1 svq3 gif png wrapped_avframe
  aac aac_latm mp1 mp2 mp3 mp3float ac3 eac3 opus vorbis flac alac wmav1 wmav2
  wmapro cook dca amrnb amrwb "pcm*" "adpcm*"
)
DEMUXERS=(
  mov matroska avi flv asf mpegts mpegps ogg rm h264 hevc m4v gif mp3 aac wav
)
PARSERS=(
  h264 hevc mpeg4video mpegvideo vp8 vp9 vc1 h263 mjpeg
  aac aac_latm ac3 mpegaudio opus vorbis flac dca
)
BSFS=(
  h264_mp4toannexb hevc_mp4toannexb aac_adtstoasc extract_extradata
  vp9_superframe_split null
)
FILTERS=(
  scale format fps split palettegen paletteuse null
  aresample aformat anull buffer buffersink abuffer abuffersink
  testsrc2 sine
)

(
  cd "$WORK_DIR/ffmpeg-$FFMPEG_VERSION"
  PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig" ./configure \
    --prefix="$PREFIX" \
    --pkg-config-flags="--static" \
    --extra-cflags="-I$PREFIX/include" \
    --extra-ldflags="-L$PREFIX/lib" \
    --enable-gpl --enable-libx264 --enable-zlib \
    --enable-small --disable-debug --disable-doc \
    --disable-autodetect --disable-network \
    --disable-ffplay --disable-ffprobe \
    --disable-everything \
    --enable-decoder="$(join "${DECODERS[@]}")" \
    --enable-encoder=libx264,aac,gif \
    --enable-demuxer="$(join "${DEMUXERS[@]}")" \
    --enable-muxer=mp4,mov,gif \
    --enable-parser="$(join "${PARSERS[@]}")" \
    --enable-bsf="$(join "${BSFS[@]}")" \
    --enable-filter="$(join "${FILTERS[@]}")" \
    --enable-protocol=file,pipe \
    --enable-indev=lavfi
  make -j"$JOBS"
  cp ffmpeg "$DEST"
)

strip "$DEST" 2>/dev/null || true
chmod +x "$DEST"
echo "FFmpeg sidecar installed: $DEST ($(du -h "$DEST" | cut -f1))"
