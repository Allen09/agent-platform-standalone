#!/usr/bin/env bash
# ============================================================================
# Agent Platform - stop the platform (port 3000 by default)
# Finds listeners by port, then falls back to process-name matching.
# PostgreSQL is a system service and is intentionally left running.
# ============================================================================
set -euo pipefail
cd "$(dirname "$0")"

if [ -f deploy.conf ]; then
  # shellcheck disable=SC1091
  source <(sed -e 's/\r$//' -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' \
    -e 's/^[[:space:]]*export[[:space:]]*//' deploy.conf)
fi
PLATFORM_PORT="${PLATFORM_PORT:-3000}"
ROOT_DIR="$(pwd)"

pids_on_port() { # $1 = port
  if command -v lsof >/dev/null 2>&1; then
    lsof -ti TCP:"$1" -sTCP:LISTEN 2>/dev/null || true
  elif command -v ss >/dev/null 2>&1; then
    ss -ltnpH "sport = :$1" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u || true
  elif command -v fuser >/dev/null 2>&1; then
    fuser "$1/tcp" 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' || true
  fi
}

stop_target() { # $1 = name, $2 = port, $3 = pattern
  local name="$1" port="$2" pattern="$3" pids
  pids="$(pids_on_port "$port" | tr '\n' ' ')"
  if [ -z "$pids" ]; then
    # fallback: match processes rooted in this deployment
    pids="$(pgrep -f "$pattern" 2>/dev/null | tr '\n' ' ' || true)"
  fi
  if [ -z "$pids" ]; then
    echo "  $name: not running."
    return 0
  fi
  echo "  $name: stopping PID $pids ..."
  # shellcheck disable=SC2086
  kill $pids 2>/dev/null || true
  sleep 2
  pids="$(for p in $pids; do kill -0 "$p" 2>/dev/null && echo "$p"; done | tr '\n' ' ')"
  if [ -n "$pids" ]; then
    echo "  $name: forcing PID $pids ..."
    # shellcheck disable=SC2086
    kill -9 $pids 2>/dev/null || true
  fi
  echo "  $name: stopped."
}

echo "Stopping Agent Platform ..."
stop_target "Platform (:$PLATFORM_PORT)" "$PLATFORM_PORT" "$ROOT_DIR/app/scripts/start-standalone.mjs"
echo "Done. The remote PostgreSQL server is not affected."
