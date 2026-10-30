#!/usr/bin/env bash
# Stop, disable and remove the agent-platform systemd unit. Does not touch data or files.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then echo "[ERROR] Run with sudo: sudo ./uninstall_systemd.sh"; exit 1; fi
systemctl disable --now agent-platform.service >/dev/null 2>&1 || true
rm -f "/etc/systemd/system/agent-platform.service"
echo "removed agent-platform.service"
systemctl daemon-reload
echo "Done. Data and the deployment folder are untouched."
