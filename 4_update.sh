#!/usr/bin/env bash
# ============================================================================
# Agent Platform - one-command update (Linux / openEuler)
#
# Intended for VMs where the platform is already deployed and running.
# Handles both systemd-managed and foreground processes.
#
# Usage:
#   ./5_update.sh                   # default: detect migration changes, rebuild, restart
#   ./5_update.sh --skip-migration   # code-only update, skip migration scan
#   ./5_update.sh --skip-build       # only restart (dangerous - use when bundle is fresh)
#
# Safe: never touches node_modules/.env, does not DROP any data.
# ============================================================================
set -euo pipefail
cd "$(dirname "$0")"

SKIP_MIGRATION=0
SKIP_BUILD=0
for a in "$@"; do
  case "$a" in
    --skip-migration) SKIP_MIGRATION=1 ;;
    --skip-build)     SKIP_BUILD=1 ;;
    -h|--help)
      sed -n '2,20p' "$0"; exit 0 ;;
  esac
done

echo "============================================"
echo "  Agent Platform | update"
echo "============================================"
echo

if [ ! -f .env ]; then
  echo "[ERROR] .env missing. Run ./1_init_database.sh first."; exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] node not found."; exit 1
fi

USE_SYSTEMD=0
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet agent-platform.service 2>/dev/null; then
  USE_SYSTEMD=1
fi

# ---------------------------------------------------------------------------
# 1) Stop
# ---------------------------------------------------------------------------
echo "[1/5] Stopping platform ..."
if [ "$USE_SYSTEMD" = "1" ]; then
  sudo systemctl stop agent-platform.service
  echo "    systemd: agent-platform.service stopped."
else
  ./3_stop_services.sh
fi

# ---------------------------------------------------------------------------
# 2) Migrations
# ---------------------------------------------------------------------------
if [ "$SKIP_MIGRATION" != "1" ]; then
  echo "[2/5] Checking migrations ..."
  NEW_COUNT="$(ls app/migrations/*.sql 2>/dev/null | wc -l)"
  STAMP=".update.last_migration_count"
  OLD_COUNT="0"
  [ -f "$STAMP" ] && OLD_COUNT="$(cat "$STAMP")"

  if [ "$NEW_COUNT" -gt "$OLD_COUNT" ]; then
    echo "    New migrations ($OLD_COUNT -> $NEW_COUNT). Running ./1_init_database.sh --migrate-only ..."
    ./1_init_database.sh --migrate-only
    echo "$NEW_COUNT" > "$STAMP"
    echo "    migrations applied."
  elif [ "$NEW_COUNT" -lt "$OLD_COUNT" ]; then
    echo "    [WARN] Migration count DECREASED ($OLD_COUNT -> $NEW_COUNT)."
    echo "    Down migrations not automated - check manually."
    echo "$NEW_COUNT" > "$STAMP"
  else
    echo "    no new migrations ($NEW_COUNT)."
  fi
else
  echo "[2/5] Migration scan skipped."
fi

# ---------------------------------------------------------------------------
# 3) Dependencies
# ---------------------------------------------------------------------------
echo "[3/5] Ensuring dependencies ..."
( cd app && pnpm install )

# ---------------------------------------------------------------------------
# 4) Build
# ---------------------------------------------------------------------------
if [ "$SKIP_BUILD" != "1" ]; then
  echo "[4/5] Building standalone bundle ..."
  ( cd app && FORCE_BUILD=1 pnpm run build:standalone )
else
  echo "[4/5] Build skipped."
fi

# ---------------------------------------------------------------------------
# 5) Start
# ---------------------------------------------------------------------------
echo "[5/5] Starting platform ..."
if [ "$USE_SYSTEMD" = "1" ]; then
  sudo systemctl start agent-platform.service
  sleep 1
  if systemctl is-active --quiet agent-platform.service 2>/dev/null; then
    echo "    systemd: agent-platform.service started."
  else
    echo "    [ERROR] service failed. Check: sudo journalctl -u agent-platform -n 30"
    exit 1
  fi
else
  ./2_start_platform.sh
fi

echo
echo "============================================"
echo "  Update complete."
if [ "$USE_SYSTEMD" = "1" ]; then
  echo "  systemctl status agent-platform"
  echo "  journalctl -u agent-platform -f"
else
  echo "  tail -f app/standalone.log"
fi
echo "============================================"
