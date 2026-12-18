#!/usr/bin/env bash
#
# Disclone — desinstalador del servicio systemd de usuario.
# Uso: ./uninstall.sh
# Conserva los datos (data/), la configuración (server/.env) y los certificados.
#
set -euo pipefail

SERVICE_NAME="disclone"
UNIT_FILE="${HOME}/.config/systemd/user/${SERVICE_NAME}.service"

echo "==> Deteniendo y deshabilitando el servicio…"
systemctl --user disable --now "$SERVICE_NAME" 2>/dev/null || true
rm -f "$UNIT_FILE"
systemctl --user daemon-reload 2>/dev/null || true

echo "==> Listo. El servicio ya no existe."
echo "    Los datos se conservan en:  data/  ·  server/.env  ·  server/certs/"
echo "    Para quitar también el linger (opcional):  sudo loginctl disable-linger $USER"
echo "    Para reinstalar en el futuro:  ./install.sh"