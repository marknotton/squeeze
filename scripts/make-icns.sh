#!/usr/bin/env bash
# Rebuild src-tauri/icons/icon.icns from a 1024px PNG using Apple's own tools
# (sips + iconutil), so every size macOS asks for decodes correctly.
# Run on a Mac: bash scripts/make-icns.sh [source.png]

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$ROOT/src-tauri/icons/icon-1024.png}"
OUT="$ROOT/src-tauri/icons/icon.icns"

WORK_DIR=$(mktemp -d)
trap 'rm -rf "$WORK_DIR"' EXIT
SET="$WORK_DIR/icon.iconset"
mkdir -p "$SET"

for SIZE in 16 32 128 256 512; do
  sips -s format png -z "$SIZE" "$SIZE" "$SRC" --out "$SET/icon_${SIZE}x${SIZE}.png" >/dev/null
  DOUBLE=$((SIZE * 2))
  sips -s format png -z "$DOUBLE" "$DOUBLE" "$SRC" --out "$SET/icon_${SIZE}x${SIZE}@2x.png" >/dev/null
done

iconutil -c icns "$SET" -o "$OUT"
echo "Wrote $OUT ($(du -h "$OUT" | cut -f1))"
