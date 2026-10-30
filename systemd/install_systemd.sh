#!/usr/bin/env bash
# ============================================================================
# Optional: install a systemd service so the platform starts on boot and is
# managed by systemctl (Linux / openEuler, remote database).
#
# The platform talks to LLM providers directly (LLM_MODE=auto); there is no
# LiteLLM gateway service.
#
# PREREQUISITE: complete first-time setup first:
#   cp deploy.conf.example deploy.conf && vi deploy.conf
#   ./1_init_database.sh
#   ./2_start_platform.sh  # once, to install deps + build (then Ctrl+C)
#
# Usage:
#   sudo ./systemd/install_systemd.sh
#   sudo RUN_USER=myuser ./systemd/install_systemd.sh
#
# Manage:
#   systemctl status agent-platform
#   journalctl -u agent-platform -f
# Remove:
#   sudo ./systemd/uninstall_systemd.sh
# ============================================================================
set -euo pipefail
cd "$(dirname "$0")/.."

INSTALL_DIR="$(pwd)"
RUN_USER="${RUN_USER:-${SUDO_USER:-$(id -un)}}"
RUN_GROUP="$(id -gn "$RUN_USER")"
SRC_DIR="$INSTALL_DIR/systemd"
DST_DIR="/etc/systemd/system"

echo "Installing systemd unit"
echo "  install dir : $INSTALL_DIR"
echo "  run user    : $RUN_USER ($RUN_GROUP)"
echo

# Preflight checks so the service doesn't fail on first boot
for need in \
  "app/.next/standalone/server.js|Platform not built. Run ./2_start_platform.sh once first." \
  "app/.env|app/.env missing. Run ./1_init_database.sh."; do
  file="${need%%|*}"; msg="${need#*|}"
  [ -e "$INSTALL_DIR/$file" ] || { echo "[ERROR] $msg"; exit 1; }
done

# Absolute node path (nvm installs Node outside the systemd PATH)
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  for c in "$HOME/.nvm/versions/node"/*/bin/node /usr/local/bin/node /usr/bin/node; do
    [ -x "$c" ] && { NODE_BIN="$c"; break; }
  done
fi
# If run under sudo, also check the invoking user's nvm
if [ -z "$NODE_BIN" ] && [ -n "${SUDO_USER:-}" ]; then
  UHOME="$(getent passwd "$SUDO_USER" | cut -d: -f6)"
  for c in "$UHOME/.nvm/versions/node"/*/bin/node; do
    [ -x "$c" ] && { NODE_BIN="$c"; break; }
  done
fi
[ -n "$NODE_BIN" ] || { echo "[ERROR] Could not locate a node binary for the platform unit."; exit 1; }
# Resolve symlinks (nvm current etc.) to a concrete binary
NODE_REAL="$(readlink -f "$NODE_BIN" 2>/dev/null || echo "$NODE_BIN")"
[ -x "$NODE_REAL" ] || NODE_REAL="$NODE_BIN"
echo "  node binary : $NODE_REAL"

if [ "$(id -u)" -ne 0 ]; then
  echo "[ERROR] Run with sudo: sudo ./systemd/install_systemd.sh"; exit 1
fi

install_unit() { # $1 = unit name
  sed -e "s#__INSTALL_DIR__#$INSTALL_DIR#g" \
      -e "s#__RUN_USER__#$RUN_USER#g" \
      -e "s#__RUN_GROUP__#$RUN_GROUP#g" \
      -e "s#__NODE_BIN__#$NODE_REAL#g" \
      "$SRC_DIR/$1" > "$DST_DIR/$1"
  echo "  installed $DST_DIR/$1"
}

install_unit agent-platform.service

systemctl daemon-reload
systemctl enable --now agent-platform.service

echo
echo "Done. Service enabled and started:"
echo "  systemctl status agent-platform"
echo "  journalctl -u agent-platform -f"
