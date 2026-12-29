#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-19876}"
PID_FILE="$DIR/panel.pid"

STOPPED=0

is_vmic_process() {
  local target_pid="$1"
  local cmd_line
  cmd_line="$(ps -p "$target_pid" -o command= 2>/dev/null || true)"
  if [[ "$cmd_line" == *"server.ts"* || "$cmd_line" == *"vmic-server"* || "$cmd_line" == *"VirtualMic"* || "$cmd_line" == *"virtual-mic"* ]]; then
    return 0
  fi
  return 1
}

if [[ -f "$PID_FILE" ]]; then
  PID="$(tr -d '[:space:]' < "$PID_FILE" || true)"
  if [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null && is_vmic_process "$PID"; then
    kill "$PID" 2>/dev/null || true
    for _ in $(seq 1 20); do
      if ! kill -0 "$PID" 2>/dev/null; then
        break
      fi
      sleep 0.15
    done
    if kill -0 "$PID" 2>/dev/null; then
      kill -9 "$PID" 2>/dev/null || true
    fi
    echo "[virtual-mic-panel] Stopped PID $PID"
    STOPPED=1
  fi
  rm -f "$PID_FILE"
fi

PORT_PIDS="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true)"
if [[ -n "$PORT_PIDS" ]]; then
  for P in $PORT_PIDS; do
    if ! is_vmic_process "$P"; then
      echo "[virtual-mic-panel] Skipping non-VirtualMic PID $P on port $PORT" >&2
      continue
    fi
    kill "$P" 2>/dev/null || true
    sleep 0.2
    if kill -0 "$P" 2>/dev/null; then
      kill -9 "$P" 2>/dev/null || true
    fi
    echo "[virtual-mic-panel] Stopped listener PID $P on port $PORT"
    STOPPED=1
  done
fi

if [[ "$STOPPED" -eq 0 ]]; then
  echo "[virtual-mic-panel] Not running"
fi
