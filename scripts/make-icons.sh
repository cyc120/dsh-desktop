#!/usr/bin/env bash
# Generate the DeepSeek whale icon set from assets/icon.svg
# (official blue whale, fill #4D6BFE, shipped in the dsh repo as website/public/favicon.svg).
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p assets/icon.iconset

# 1) Rasterize the SVG with Electron's Chromium (transparent, whale fills the
#    canvas; qlmanage renders SVGs at their intrinsic size, which leaves a
#    tiny whale in the top-left corner of a white tile).
npx electron scripts/render-icon.cjs
SRC="assets/icon-master.png"
[ -f "$SRC" ] || { echo "electron failed to render assets/icon.svg" >&2; exit 1; }

# 2) Build the macOS iconset (all 10 required sizes).
declare -a SIZES=(16 32 128 256 512)
for s in "${SIZES[@]}"; do
  sips -z $s $s "$SRC" --out "assets/icon.iconset/icon_${s}x${s}.png" >/dev/null
  d=$((s*2))
  sips -z $d $d "$SRC" --out "assets/icon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done

# 3) Compile the .icns and a 512px .png for the dock/window icon.
iconutil -c icns assets/icon.iconset -o assets/icon.icns
sips -z 512 512 "$SRC" --out assets/icon.png >/dev/null

echo "OK: assets/icon.icns + assets/icon.png"
