#!/usr/bin/env bash
#
# Disclone — uninstaller for the user-level systemd service.
# Usage: ./uninstall.sh
# Keeps your data (data/), configuration (server/.env) and certificates.
#
set -euo pipefail

SERVICE_NAME="disclone"
UNIT_FILE="${HOME}/.config/systemd/user/${SERVICE_NAME}.service"

echo "==> Stopping and disabling the service…"
systemctl --user disable --now "$SERVICE_NAME" 2>/dev/null || true
rm -f "$UNIT_FILE"
systemctl --user daemon-reload 2>/dev/null || true

echo "==> Done. The service no longer exists."
echo "    Your data is preserved in:  data/  ·  server/.env  ·  server/certs/"
echo "    To also remove linger (optional):  sudo loginctl disable-linger $USER"
echo "    To reinstall later:  ./install.sh"