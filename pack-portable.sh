#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WIN_OFFLINE=0
BUNDLE_DRIVERS=0
CUSTOM_OUT=""

for arg in "$@"; do
  case "$arg" in
    --win-offline|--all-in-one)
      WIN_OFFLINE=1
      ;;
    --bundle-drivers)
      BUNDLE_DRIVERS=1
      ;;
    *)
      CUSTOM_OUT="$arg"
      ;;
  esac
done

if [[ -n "$CUSTOM_OUT" ]]; then
  OUT_ZIP="$CUSTOM_OUT"
elif [[ "$WIN_OFFLINE" -eq 1 ]]; then
  OUT_ZIP="$HOME/Desktop/virtual-mic-panel-win-offline.zip"
else
  OUT_ZIP="$HOME/Desktop/virtual-mic-panel-portable.zip"
fi

TMP_STAGE="$(mktemp -d)"
trap 'rm -rf "$TMP_STAGE"' EXIT

PKG_DIR="$TMP_STAGE/virtual-mic-panel"
mkdir -p "$PKG_DIR/public" "$PKG_DIR/desktop" "$PKG_DIR/assets"

FILES=(
  "README.md"
  "LICENSE"
  ".gitignore"
  "server.ts"
  "audio-out.swift"
  "audio-out-win.cs"
  "start.sh"
  "stop.sh"
  "restart.sh"
  "start.ps1"
  "stop.ps1"
  "start.bat"
  "pack-portable.sh"
  "build-client.sh"
  "desktop/macos-app.swift"
  "public/index.html.tmpl"
)

for f in "${FILES[@]}"; do
  cp "$DIR/$f" "$PKG_DIR/$f"
done

if [[ -d "$DIR/assets" ]]; then
  cp "$DIR/assets/"* "$PKG_DIR/assets/" 2>/dev/null || true
fi

chmod +x "$PKG_DIR/start.sh" "$PKG_DIR/stop.sh" "$PKG_DIR/restart.sh" "$PKG_DIR/pack-portable.sh"

if [[ "$WIN_OFFLINE" -eq 1 ]]; then
  CACHE_DIR="$HOME/.cache/virtual-mic-panel-win-bundle"
  mkdir -p "$CACHE_DIR" "$PKG_DIR/bin" "$PKG_DIR/drivers/vb-cable"

  echo "[pack-portable] 准备 Windows 免安装离线整包依赖 (缓存目录: $CACHE_DIR) ..."

  # 1) Bun Windows x64
  if [[ ! -f "$CACHE_DIR/bun.exe" ]]; then
    echo "  -> 下载 bun-windows-x64.zip ..."
    curl -fL --retry 3 -o "$CACHE_DIR/bun-win.zip" \
      "https://github.com/oven-sh/bun/releases/latest/download/bun-windows-x64.zip"
    unzip -qo "$CACHE_DIR/bun-win.zip" -d "$CACHE_DIR/bun-unz"
    cp "$(find "$CACHE_DIR/bun-unz" -name "bun.exe" | head -n 1)" "$CACHE_DIR/bun.exe"
    rm -rf "$CACHE_DIR/bun-unz" "$CACHE_DIR/bun-win.zip"
  fi
  cp "$CACHE_DIR/bun.exe" "$PKG_DIR/bin/bun.exe"

  # 2) FFmpeg + FFprobe Windows x64
  if [[ ! -f "$CACHE_DIR/ffmpeg.exe" || ! -f "$CACHE_DIR/ffprobe.exe" ]]; then
    echo "  -> 下载 ffmpeg-release-essentials.zip ..."
    curl -fL --retry 3 -o "$CACHE_DIR/ffmpeg-win.zip" \
      "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
    unzip -qo "$CACHE_DIR/ffmpeg-win.zip" -d "$CACHE_DIR/ff-unz"
    cp "$(find "$CACHE_DIR/ff-unz" -name "ffmpeg.exe" | head -n 1)" "$CACHE_DIR/ffmpeg.exe"
    cp "$(find "$CACHE_DIR/ff-unz" -name "ffprobe.exe" | head -n 1)" "$CACHE_DIR/ffprobe.exe"
    rm -rf "$CACHE_DIR/ff-unz" "$CACHE_DIR/ffmpeg-win.zip"
  fi
  cp "$CACHE_DIR/ffmpeg.exe" "$PKG_DIR/bin/ffmpeg.exe"
  cp "$CACHE_DIR/ffprobe.exe" "$PKG_DIR/bin/ffprobe.exe"

  # 3) Optional VB-CABLE Driver Pack (only when explicitly requested via --bundle-drivers for personal local use)
  if [[ "$BUNDLE_DRIVERS" -eq 1 ]]; then
    mkdir -p "$PKG_DIR/drivers/vb-cable"
    if [[ ! -f "$CACHE_DIR/vb-cable/VBCABLE_Setup_x64.exe" ]]; then
      echo "  -> [本地自用模式] 下载 VBCABLE_Driver_Pack45.zip (来源: www.vb-cable.com) ..."
      mkdir -p "$CACHE_DIR/vb-cable"
      curl -fL --retry 3 -o "$CACHE_DIR/vbcable.zip" \
        "https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack45.zip"
      unzip -qo "$CACHE_DIR/vbcable.zip" -d "$CACHE_DIR/vb-cable"
      rm -f "$CACHE_DIR/vbcable.zip"
    fi
    cp -R "$CACHE_DIR/vb-cable/"* "$PKG_DIR/drivers/vb-cable/"
  fi
fi

rm -f "$OUT_ZIP"
(
  cd "$TMP_STAGE"
  COPYFILE_DISABLE=1 zip -rq -X "$OUT_ZIP" "virtual-mic-panel"
)

echo "[virtual-mic-panel] 已生成分发包: $OUT_ZIP"
if [[ "$WIN_OFFLINE" -eq 1 ]]; then
  echo "  (Windows 离线整包模式: 已内置 bin/bun.exe + bin/ffmpeg.exe + bin/ffprobe.exe)"
else
  echo "  (轻量源码包模式: 已自动剔除本机 panel.pid / panel.log / macOS audio-out 二进制 / .DS_Store)"
fi
