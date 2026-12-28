#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-19876}"
PID_FILE="$DIR/panel.pid"

STOPPED=0

if [[ -f "$PID_FILE" ]]; then
  PID="$(tr -d '[:space:]' < "$PID_FILE" || true)"
  if [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null; then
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
