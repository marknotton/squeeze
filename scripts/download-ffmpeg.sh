#!/usr/bin/env bash
# Download a static FFmpeg binary and place it as a Tauri sidecar.
# Run: bash scripts/download-ffmpeg.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BINARIES_DIR="$SCRIPT_DIR/../src-tauri/binaries"

# Detect target triple from Rust toolchain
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

mkdir -p "$BINARIES_DIR"

ARCH=$(uname -m)
OS=$(uname -s)

echo "Detected: OS=$OS ARCH=$ARCH TARGET=$TARGET"
echo "Downloading static FFmpeg binary…"

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

if [ "$OS" = "Linux" ]; then
  if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then
    URL="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linuxarm64-gpl.tar.xz"
    INNER_PATH="ffmpeg-master-latest-linuxarm64-gpl/bin/ffmpeg"
  else
    URL="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz"
    INNER_PATH="ffmpeg-master-latest-linux64-gpl/bin/ffmpeg"
  fi

  ARCHIVE="$TMP_DIR/ffmpeg.tar.xz"
  curl -fL --progress-bar "$URL" -o "$ARCHIVE"
  tar -xJf "$ARCHIVE" -C "$TMP_DIR" "$INNER_PATH"
  cp "$TMP_DIR/$INNER_PATH" "$DEST"

elif [ "$OS" = "Darwin" ]; then
  # Static macOS builds, tried in order. martin-riedl.de has native arm64 and
  # x86_64 builds; evermeet.cx (Intel only) is kept as a last resort.
  if [ "$ARCH" = "arm64" ]; then
    URLS=("https://ffmpeg.martin-riedl.de/redirect/latest/macos/arm64/release/ffmpeg.zip")
  else
    URLS=("https://ffmpeg.martin-riedl.de/redirect/latest/macos/amd64/release/ffmpeg.zip")
  fi
  URLS+=("https://evermeet.cx/ffmpeg/getrelease/ffmpeg/zip")

  ARCHIVE="$TMP_DIR/ffmpeg.zip"
  FOUND=""
  for URL in "${URLS[@]}"; do
    echo "Trying $URL"
    if curl -fL --progress-bar "$URL" -o "$ARCHIVE"; then
      mkdir -p "$TMP_DIR/unzipped"
      unzip -qo "$ARCHIVE" -d "$TMP_DIR/unzipped"
      FOUND=$(find "$TMP_DIR/unzipped" -type f -name ffmpeg | head -n 1)
      [ -n "$FOUND" ] && break
    fi
  done
  if [ -z "$FOUND" ]; then
    echo "Error: couldn't download FFmpeg from any source." >&2
    exit 1
  fi
  cp "$FOUND" "$DEST"

  # An Intel-only binary still runs on Apple Silicon, but only with Rosetta.
  if [ "$ARCH" = "arm64" ] && ! lipo -archs "$DEST" 2>/dev/null | grep -q arm64; then
    echo "Warning: FFmpeg is not a native arm64 build ($(lipo -archs "$DEST")). It will need Rosetta." >&2
  fi
else
  echo "Unsupported OS: $OS" >&2
  exit 1
fi

chmod +x "$DEST"
echo "FFmpeg sidecar installed: $DEST"
echo "Build target: $TARGET"
