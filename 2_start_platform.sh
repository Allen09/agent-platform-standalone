#!/usr/bin/env bash
# ============================================================================
# Agent Platform - build & start the Next.js platform (Linux / openEuler)
# Database is REMOTE; this host runs the platform only.
#   - .env is rendered by 1_init_database.sh (root .env copied into app/.env)
#   - enables pnpm via corepack, installs dependencies
#   - builds the standalone bundle once, then starts it (default 0.0.0.0:3000)
# Stop with Ctrl+C, or use the systemd unit for background/auto-start.
# ============================================================================
set -euo pipefail
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 # disable corepack download prompt
cd "$(dirname "$0")"

if [ -f deploy.conf ]; then
  # shellcheck disable=SC1090
  source <(sed -e 's/\r$//' -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' \
    -e 's/^[[:space:]]*export[[:space:]]*//' deploy.conf)
fi
HOST="${PLATFORM_HOST:-0.0.0.0}"
PORT="${PLATFORM_PORT:-3000}"

echo "============================================"
echo "  Agent Platform | start ($HOST:$PORT)"
echo "  notice package.json pnpm version and Node.js version 10.34.2 corepack cache clean"
echo "============================================"
echo

if [ ! -f .env ]; then
  echo "[ERROR] Runtime config missing. Run ./1_init_database.sh first."
  exit 1
fi
# Keep app/.env in sync with the rendered root .env
cp .env app/.env

# ---------------------------------------------------------------------------
# 1) Node / pnpm
# ---------------------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] node not found (Node.js 20+ required)."
  echo "        openEuler has no bundled new Node; install via nvm, for example:"
  echo "          curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash"
  echo "          source ~/.bashrc && nvm install 20 && nvm alias default 20"
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[ERROR] Node.js 20+ required, found $(node -v)."; exit 1
fi
echo "[1/3] Node $(node -v)."

if command -v corepack >/dev/null 2>&1; then
  corepack enable >/dev/null 2>&1 || true
  corepack prepare pnpm@latest --activate >/dev/null 2>&1 || true
fi
if ! command -v pnpm >/dev/null 2>&1; then
  npm -g install pnpm >/dev/null 2>&1 || { echo "[ERROR] pnpm unavailable (enable corepack or install pnpm)."; exit 1; }
fi
echo "    pnpm $(pnpm -v)."

# ---------------------------------------------------------------------------
# 2) Dependencies + build (only when standalone bundle is missing)
# ---------------------------------------------------------------------------
echo "[2/3] Ensuring dependencies ..."
( cd app && CI=true pnpm install )

##FORCE_BUILD=1 ./2_start_platform.sh
if [ "${FORCE_BUILD:-0}" = "1" ] || [ ! -f app/.next/standalone/server.js ]; then
  echo "    Building standalone bundle (first run, several minutes) ..."
  ( cd app && pnpm run build:standalone )
fi

if command -v ss >/dev/null 2>&1 && ss -ltnH "sport = :$PORT" 2>/dev/null | grep -q ":$PORT"; then
  echo "[ERROR] Port $PORT is already in use."
  ss -ltnp 2>/dev/null | grep ":$PORT" || true
  exit 1
fi

# ---------------------------------------------------------------------------
# 3) Start
# ---------------------------------------------------------------------------
echo "[3/3] Starting platform ..."
echo
echo "  Local:   http://localhost:$PORT"
echo "  LAN:     http://<this-host-ip>:$PORT"
echo "  Stop:    press Ctrl+C"
echo "  Login:   admin@platform.local / Admin@2026"
echo "============================================"
echo
export HOSTNAME="$HOST" PORT
cd app
nohup node scripts/start-standalone.mjs > standalone.log 2>&1 &
