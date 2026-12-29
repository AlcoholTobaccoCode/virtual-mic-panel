#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="/opt/homebrew/bin:${HOME}/.bun/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
export PORT="${PORT:-19876}"

FOREGROUND=0
OPEN_BROWSER=0
SHOW_LAN=0

for arg in "$@"; do
  case "$arg" in
    --fg|--foreground)
      FOREGROUND=1
      ;;
    --open)
      OPEN_BROWSER=1
      ;;
    --lan)
      SHOW_LAN=1
      export VMIC_LAN=1
      ;;
  esac
done

BIN="$DIR/audio-out"
SRC="$DIR/audio-out.swift"
PID_FILE="$DIR/panel.pid"
LOG_FILE="$DIR/panel.log"
URL="http://127.0.0.1:$PORT"

if [[ ! -x "$BIN" || "$SRC" -nt "$BIN" ]]; then
  echo "[virtual-mic-panel] Compiling audio-out..."
  /usr/bin/swiftc -O "$SRC" -o "$BIN" -framework CoreAudio -framework AudioToolbox -framework Foundation
fi

BUN_BIN="$(command -v bun || true)"
if [[ -z "$BUN_BIN" && -x "${HOME}/.bun/bin/bun" ]]; then
  BUN_BIN="${HOME}/.bun/bin/bun"
fi
if [[ -z "$BUN_BIN" ]]; then
  echo "[virtual-mic-panel] Error: bun not found. Install via: curl -fsSL https://bun.sh/install | bash" >&2
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "[virtual-mic-panel] Warning: ffmpeg not found in PATH. Install via: brew install ffmpeg" >&2
fi

print_lan_urls() {
  local lan_urls
  lan_urls="$(curl -sSf "$URL/api/doctor" 2>/dev/null | grep -oE 'http://[0-9.]+:[0-9]+/\?token=[A-Za-z0-9_-]+' || true)"
  if [[ -n "$lan_urls" ]]; then
    while IFS= read -r lurl; do
      [[ -n "$lurl" ]] && echo "[virtual-mic-panel] LAN Remote URL (带鉴权令牌): $lurl"
    done <<< "$lan_urls"
  fi
}

if [[ "$FOREGROUND" -eq 1 ]]; then
  echo "[virtual-mic-panel] Starting in foreground at $URL"
  if [[ "$OPEN_BROWSER" -eq 1 ]]; then
    (sleep 1 && open "$URL") >/dev/null 2>&1 &
  fi
  cd "$DIR"
  exec "$BUN_BIN" run "$DIR/server.ts"
fi

if [[ -f "$PID_FILE" ]]; then
  OLD_PID="$(tr -d '[:space:]' < "$PID_FILE" || true)"
  if [[ -n "$OLD_PID" ]] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "[virtual-mic-panel] Already running (PID $OLD_PID) at $URL"
    if [[ "$OPEN_BROWSER" -eq 1 ]]; then
      open "$URL" >/dev/null 2>&1 || true
    fi
    exit 0
  fi
  rm -f "$PID_FILE"
fi

cd "$DIR"
nohup "$BUN_BIN" run "$DIR/server.ts" </dev/null >> "$LOG_FILE" 2>&1 &
NEW_PID=$!
echo "$NEW_PID" > "$PID_FILE"

for _ in $(seq 1 20); do
  if curl -sSf "$URL/api/status" >/dev/null 2>&1; then
    echo "[virtual-mic-panel] Started daemon (PID $NEW_PID) at $URL"
    if [[ "$SHOW_LAN" -eq 1 ]]; then
      print_lan_urls
    fi
    if [[ "$OPEN_BROWSER" -eq 1 ]]; then
      open "$URL" >/dev/null 2>&1 || true
    fi
    exit 0
  fi
  if ! kill -0 "$NEW_PID" 2>/dev/null; then
    echo "[virtual-mic-panel] Failed to start; check $LOG_FILE" >&2
    exit 1
  fi
  sleep 0.25
done

echo "[virtual-mic-panel] Started (PID $NEW_PID), waiting for readiness; check $LOG_FILE"
