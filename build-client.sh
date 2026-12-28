#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="/opt/homebrew/bin:${HOME}/.bun/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"

BUILD_MAC=1
BUILD_WIN=1
BUNDLE_DRIVERS=0
OUT_DIR="$HOME/Desktop/VirtualMic-Clients"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mac-only)
      BUILD_MAC=1
      BUILD_WIN=0
      shift
      ;;
    --win-only)
      BUILD_MAC=0
      BUILD_WIN=1
      shift
      ;;
    --bundle-drivers)
      BUNDLE_DRIVERS=1
      shift
      ;;
    --skip-drivers)
      BUNDLE_DRIVERS=0
      shift
      ;;
    --out)
      OUT_DIR="$2"
      shift 2
      ;;
    *)
      OUT_DIR="$1"
      shift
      ;;
  esac
done

CACHE_ROOT="$HOME/.cache/virtual-mic-panel-client"
mkdir -p "$CACHE_ROOT/mac-arm64" "$CACHE_ROOT/win-x64" "$CACHE_ROOT/drivers" "$OUT_DIR"

fetch_npmmirror_binary() {
  local pkg_name="$1"
  local bin_filename="$2"
  local dest_path="$3"

  if [[ -f "$dest_path" ]]; then
    return 0
  fi

  echo "  -> 从国内镜像拉取内置组件 $pkg_name ($bin_filename) ..."
  local meta_url="https://registry.npmmirror.com/${pkg_name}/latest"
  local tarball_url
  tarball_url="$(curl -fsSL "$meta_url" | bun -e 'const j = JSON.parse(await new Response(Bun.stdin.stream()).text()); process.stdout.write(j.dist.tarball);')"

  local tmp_extract
  tmp_extract="$(mktemp -d)"
  curl -fL --retry 3 -o "$tmp_extract/pkg.tgz" "$tarball_url"
  tar -xzf "$tmp_extract/pkg.tgz" -C "$tmp_extract"
  cp "$tmp_extract/package/$bin_filename" "$dest_path"
  chmod +x "$dest_path" 2>/dev/null || true
  rm -rf "$tmp_extract"
}

# ==============================================================================
# 1. Build macOS Standalone Native Desktop Client (Virtual Mic.app)
# ==============================================================================
if [[ "$BUILD_MAC" -eq 1 ]]; then
  echo "=== [1/2] 构建 macOS 零外部依赖原生客户端 (Virtual Mic.app) ==="
  MAC_APP="$OUT_DIR/Virtual Mic.app"
  rm -rf "$MAC_APP"
  mkdir -p \
    "$MAC_APP/Contents/MacOS" \
    "$MAC_APP/Contents/Resources/bin" \
    "$MAC_APP/Contents/Resources/public" \
    "$MAC_APP/Contents/Resources/assets" \
    "$MAC_APP/Contents/Resources/drivers"

  cat > "$MAC_APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDisplayName</key>
  <string>Virtual Mic</string>
  <key>CFBundleExecutable</key>
  <string>VirtualMic</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>io.duqings.virtual-mic</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Virtual Mic</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.2.0</string>
  <key>CFBundleVersion</key>
  <string>120</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

  echo "  -> 编译原生 WKWebView 桌面壳 (VirtualMic) ..."
  /usr/bin/swiftc -O "$DIR/desktop/macos-app.swift" \
    -o "$MAC_APP/Contents/MacOS/VirtualMic" \
    -framework Cocoa -framework WebKit

  echo "  -> 编译原生 CoreAudio 双路推流引擎 (audio-out) ..."
  /usr/bin/swiftc -O "$DIR/audio-out.swift" \
    -o "$MAC_APP/Contents/Resources/bin/audio-out" \
    -framework CoreAudio -framework AudioToolbox -framework Foundation

  echo "  -> 编译独立单文件服务端引擎 (vmic-server，免装 Bun) ..."
  bun build --compile "$DIR/server.ts" \
    --outfile "$MAC_APP/Contents/Resources/bin/vmic-server" >/dev/null

  fetch_npmmirror_binary "@ffmpeg-installer/darwin-arm64" "ffmpeg" "$CACHE_ROOT/mac-arm64/ffmpeg"
  fetch_npmmirror_binary "@ffprobe-installer/darwin-arm64" "ffprobe" "$CACHE_ROOT/mac-arm64/ffprobe"
  cp "$CACHE_ROOT/mac-arm64/ffmpeg" "$MAC_APP/Contents/Resources/bin/ffmpeg"
  cp "$CACHE_ROOT/mac-arm64/ffprobe" "$MAC_APP/Contents/Resources/bin/ffprobe"
  chmod +x "$MAC_APP/Contents/Resources/bin/ffmpeg" "$MAC_APP/Contents/Resources/bin/ffprobe"

  cp "$DIR/public/index.html.tmpl" "$MAC_APP/Contents/Resources/public/index.html.tmpl"
  if [[ -d "$DIR/assets" ]]; then
    cp "$DIR/assets/AppIcon.icns" "$MAC_APP/Contents/Resources/AppIcon.icns"
    cp "$DIR/assets/"*.png "$DIR/assets/"*.ico "$MAC_APP/Contents/Resources/assets/" 2>/dev/null || true
  fi

  if [[ "$BUNDLE_DRIVERS" -eq 1 ]]; then
    BH_PKG="$CACHE_ROOT/drivers/BlackHole2ch.pkg"
    if [[ ! -f "$BH_PKG" ]]; then
      echo "  -> [本地自用模式] 下载 BlackHole 2ch 官方驱动安装包 ..."
      curl -fL --retry 3 -o "$BH_PKG" "https://existential.audio/downloads/BlackHole2ch-0.6.1.pkg"
    fi
    cp "$BH_PKG" "$MAC_APP/Contents/Resources/drivers/BlackHole2ch.pkg"
  fi

  codesign --force --deep --sign - "$MAC_APP" >/dev/null 2>&1 || true
  touch "$MAC_APP"

  MAC_ZIP="$OUT_DIR/VirtualMic-macOS-arm64.zip"
  rm -f "$MAC_ZIP"
  ditto -c -k --sequesterRsrc --keepParent "$MAC_APP" "$MAC_ZIP"
  echo "  ✓ macOS 客户端已生成:"
  echo "    - 应用包: $MAC_APP"
  echo "    - 分发包: $MAC_ZIP"
fi

# ==============================================================================
# 2. Build Windows x64 Standalone Native Desktop Client (VirtualMic.exe)
# ==============================================================================
if [[ "$BUILD_WIN" -eq 1 ]]; then
  echo "=== [2/2] 构建 Windows x64 零外部依赖独立客户端 (VirtualMic.exe) ==="
  WIN_STAGE="$(mktemp -d)"
  WIN_DIR="$WIN_STAGE/VirtualMic-Windows-x64"
  mkdir -p "$WIN_DIR/bin" "$WIN_DIR/public" "$WIN_DIR/assets" "$WIN_DIR/drivers/vb-cable"

  echo "  -> 交叉编译 Windows 无黑框 GUI 客户端主程序 (VirtualMic.exe，免装 Bun) ..."
  bun build --compile \
    --target=bun-windows-x64 \
    --windows-hide-console \
    "$DIR/server.ts" \
    --outfile "$WIN_DIR/VirtualMic.exe" >/dev/null

  if [[ ! -f "$CACHE_ROOT/win-x64/ffmpeg-b6.exe" ]]; then
    echo "  -> 从国内镜像拉取内置组件 FFmpeg 6.0 (ffmpeg.exe) ..."
    curl -fL --retry 3 -o "$CACHE_ROOT/win-x64/ffmpeg-b6.exe" \
      "https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.0/ffmpeg-win32-x64"
  fi
  if [[ ! -f "$CACHE_ROOT/win-x64/ffprobe-b6.exe" ]]; then
    echo "  -> 从国内镜像拉取内置组件 FFprobe 6.0 (ffprobe.exe) ..."
    curl -fL --retry 3 -o "$CACHE_ROOT/win-x64/ffprobe-b6.exe" \
      "https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.0/ffprobe-win32-x64"
  fi
  cp "$CACHE_ROOT/win-x64/ffmpeg-b6.exe" "$WIN_DIR/bin/ffmpeg.exe"
  cp "$CACHE_ROOT/win-x64/ffprobe-b6.exe" "$WIN_DIR/bin/ffprobe.exe"
  cp "$DIR/audio-out-win.cs" "$WIN_DIR/bin/audio-out-win.cs"
  cp "$DIR/public/index.html.tmpl" "$WIN_DIR/public/index.html.tmpl"
  if [[ -d "$DIR/assets" ]]; then
    cp "$DIR/assets/"*.ico "$DIR/assets/"*.png "$WIN_DIR/assets/" 2>/dev/null || true
  fi

  if [[ "$BUNDLE_DRIVERS" -eq 1 ]]; then
    VB_DIR="$CACHE_ROOT/drivers/vb-cable"
    if [[ ! -f "$VB_DIR/VBCABLE_Setup_x64.exe" ]]; then
      echo "  -> [本地自用模式] 下载 VB-CABLE 官方虚拟声卡驱动包 ..."
      mkdir -p "$VB_DIR"
      curl -fL --retry 3 -o "$CACHE_ROOT/drivers/vbcable.zip" \
        "https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack45.zip"
      unzip -qo "$CACHE_ROOT/drivers/vbcable.zip" -d "$VB_DIR"
      rm -f "$CACHE_ROOT/drivers/vbcable.zip"
    fi
    cp -R "$VB_DIR/"* "$WIN_DIR/drivers/vb-cable/"
  fi

  bun -e '
const fs = require("fs");
const bundled = process.argv[2] === "1";
const guide = [
  "Virtual Mic · Windows 免环境独立桌面客户端",
  "==========================================",
  "",
  "本客户端已内置独立引擎、ffmpeg.exe、ffprobe.exe 及 WinMM 原生推流器，无需安装 Bun / Node / Python / FFmpeg。",
  "",
  "【使用步骤】",
  "1. 直接双击 VirtualMic.exe 启动独立桌面窗口（无黑框）；",
  bundled
    ? "2. 若首次使用尚未安装虚拟声卡，点击界面顶部的「⚡ 一键安装内置声卡驱动」完成安装后点「刷新」（VB-CABLE 来源: www.vb-cable.com，Donationware）；"
    : "2. 若尚未安装虚拟声卡，请从官方 www.vb-cable.com 下载安装 VB-CABLE（或执行 winget install --id VB-Audio.Cable -e），完成后点顶部「刷新」；",
  "3. 声卡配对：本客户端顶部声卡选「CABLE Input」，被测软件/浏览器麦克风选「CABLE Output」；",
  "4. 关闭后台服务：点击界面右上角「⏻ 退出」按钮即可。",
  ""
].join("\r\n");
fs.writeFileSync(process.argv[1], "\uFEFF" + guide, "utf8");
' "$WIN_DIR/README-Windows.txt" "$BUNDLE_DRIVERS"

  WIN_ZIP="$OUT_DIR/VirtualMic-Windows-x64.zip"
  rm -f "$WIN_ZIP"
  (
    cd "$WIN_STAGE"
    COPYFILE_DISABLE=1 zip -rq -X "$WIN_ZIP" "VirtualMic-Windows-x64"
  )
  rm -rf "$WIN_STAGE"
  echo "  ✓ Windows 客户端已生成:"
  echo "    - 分发包: $WIN_ZIP"
fi

echo "=== 全部客户端构建完成！输出目录: $OUT_DIR ==="
