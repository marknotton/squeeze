#!/usr/bin/env bash
# Build gifsicle from source and place it as a Tauri sidecar.
# gifsicle (https://github.com/kohler/gifsicle) is a tiny C program with no
# external deps, so building from source is more portable than hunting for a
# prebuilt static binary per platform. Requires a C toolchain (cc + make).
# Run: bash scripts/build-gifsicle.sh

set -euo pipefail

VERSION="1.95"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BINARIES_DIR="$SCRIPT_DIR/../src-tauri/binaries"

# Detect target triple from Rust toolchain (matches the sidecar naming Tauri expects)
TARGET=$(rustc -vV 2>/dev/null | grep "^host:" | awk '{print $2}')
if [ -z "$TARGET" ]; then
  echo "Error: could not detect Rust host target. Is rustc installed?" >&2
  exit 1
fi

DEST="$BINARIES_DIR/gifsicle-$TARGET"

if [ -f "$DEST" ] && [ -x "$DEST" ]; then
  echo "gifsicle sidecar already present at: $DEST"
  exit 0
fi

mkdir -p "$BINARIES_DIR"

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

# Use the lcdf.org distribution tarball — it ships a generated ./configure, so
# no autotools (autoreconf) are needed, only a C compiler and make.
URL="https://www.lcdf.org/gifsicle/gifsicle-$VERSION.tar.gz"
echo "Downloading gifsicle $VERSION source…"
curl -fL --progress-bar "$URL" -o "$TMP_DIR/gifsicle.tar.gz"
tar -xzf "$TMP_DIR/gifsicle.tar.gz" -C "$TMP_DIR"

SRC_DIR="$TMP_DIR/gifsicle-$VERSION"
echo "Building…"
( cd "$SRC_DIR" && ./configure >/dev/null && make -j"$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)" >/dev/null )

cp "$SRC_DIR/src/gifsicle" "$DEST"
chmod +x "$DEST"
echo "gifsicle sidecar installed: $DEST"
echo "Build target: $TARGET"
