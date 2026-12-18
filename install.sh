#!/usr/bin/env bash
#
# Disclone — instalador de UN SOLO CLICK (producción)
# ====================================================
# Deja la aplicación corriendo como servicio de USUARIO de systemd:
#   · instala dependencias y compila el cliente,
#   · genera secretos (JWT + clave de cifrado en reposo) en server/.env si no existen,
#   · genera un certificado TLS auto-firmado si no existe,
#   · crea, habilita y arranca el servicio "disclone".
# El servicio se relanza solo si cae (Restart=always) y, con linger activado,
# arranca también tras reinicios sin necesidad de iniciar sesión.
#
# Uso:  ./install.sh        (desde la raíz del repo clonado)
# Es re-ejecutable: conserva server/.env, certificados y data/ entre ejecuciones.
#
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_NAME="disclone"
UNIT_DIR="${HOME}/.config/systemd/user"
UNIT_FILE="${UNIT_DIR}/${SERVICE_NAME}.service"
ENV_FILE="${REPO_DIR}/server/.env"
CERT_DIR="${REPO_DIR}/server/certs"

step() { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
info() { printf '    %s\n' "$1"; }
fail() { printf '\n\033[1;31mERROR: %s\033[0m\n' "$1" >&2; exit 1; }

# ------------------------------------------------------------------ 0 · guardas
if [ "$(id -u)" = "0" ]; then
  fail "no ejecutes install.sh con sudo/root: el servicio se instala para el usuario actual. Ejecútalo como usuario normal (ej. ./install.sh)."
fi

# ---------------------------------------------------------------- 1 · requisitos
step "1/7 · Requisitos"
command -v node >/dev/null 2>&1 || fail "Node.js no está en el PATH (se necesita >= 20): https://nodejs.org"
command -v npm  >/dev/null 2>&1 || fail "npm no está en el PATH."
command -v openssl >/dev/null 2>&1 || fail "openssl no está instalado (se usa para secretos y certificados TLS)."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || fail "Node.js $(node -v) detectado; esta app necesita >= 20."
NODE_BIN="$(command -v node)"
info "Node $(node -v) · npm $(npm -v) · openssl OK"

# ------------------------------------------------------------- 2 · dependencias
step "2/7 · Dependencias (npm ci)"
cd "$REPO_DIR"
# PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1: los navegadores de Playwright (~400 MB)
# solo hacen falta para la batería de tests, no para producción.
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --no-audit --no-fund \
  || fail "npm ci — ¿está el package-lock.json sincronizado? Prueba: npm install"
info "Dependencias de server/ y client/ instaladas."

# ------------------------------------------------------------------ 3 · build
step "3/7 · Compilando el cliente (producción)"
npm run build || fail "npm run build (mira la salida de Vite de arriba)"
info "client/dist listo ($(du -sh "${REPO_DIR}/client/dist" | cut -f1))."

# ------------------------------------------------------------------ 4 · secretos
step "4/7 · Secretos de la aplicación (server/.env)"
if [ -f "$ENV_FILE" ]; then
  info "server/.env ya existe — se conservan tus secretos y configuración."
else
  ( umask 077; cat > "$ENV_FILE" <<EOF
# Disclone — configuración de servidor.
# Generado automáticamente por install.sh el $(date '+%F %T').
# Edítalo y reinicia el servicio:  systemctl --user restart ${SERVICE_NAME}

# Secretos JWT (firma de access/refresh token) — ALEATORIOS, no los compartas.
JWT_ACCESS_SECRET=$(openssl rand -hex 48)
JWT_REFRESH_SECRET=$(openssl rand -hex 48)

# Clave DEDICADA al cifrado en reposo de los mensajes (independiente del JWT).
CHANNEL_KEY_SECRET=$(openssl rand -hex 48)

# Puerto HTTPS de la aplicación.
PORT=4000

# TLS: 1 = activo (certificado en server/certs/), 0 = desactivar.
TLS_ENABLED=1

# Opcionales (descomenta y ajusta si hace falta):
# DB_PATH=../data/app.db                # ruta de la base de datos SQLite
# CLIENT_ORIGIN=http://localhost:5173   # origen del cliente en desarrollo
EOF
)
  info "Creado server/.env con 3 secretos aleatorios (permisos 600)."
fi

# --------------------------------------------------------- 5 · certificado TLS
step "5/7 · Certificado TLS auto-firmado"
mkdir -p "$CERT_DIR"
if [ -f "$CERT_DIR/cert.pem" ] && [ -f "$CERT_DIR/key.pem" ]; then
  info "Ya existen certificados en server/certs/ — se reutilizan."
else
  SAN="DNS:localhost,IP:127.0.0.1"
  for ip in $(hostname -I 2>/dev/null || true); do
    if echo "$ip" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'; then SAN="${SAN},IP:${ip}"; fi
  done
  ( umask 077; openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
      -keyout "$CERT_DIR/key.pem" -out "$CERT_DIR/cert.pem" \
      -subj "/CN=disclone" -addext "subjectAltName=${SAN}" ) >/dev/null 2>&1 \
    || fail "generando el certificado auto-firmado con openssl"
  info "Certificado generado (SAN: ${SAN}). El navegador pedirá aceptarlo la 1ª vez."
fi

# ---------------------------------------------------- 6 · servicio systemd usuario
step "6/7 · Servicio systemd de usuario (${SERVICE_NAME})"
# El bus de systemd de usuario debe existir (sesión con systemd, p. ej. SSH).
# 'degraded' es aceptable: solo nos importa que daemon-reload responda.
if ! systemctl --user daemon-reload 2>/dev/null; then
  if loginctl enable-linger "$USER" 2>/dev/null \
     || { command -v sudo >/dev/null 2>&1 && sudo -n loginctl enable-linger "$USER" 2>/dev/null; }; then
    info "Manager de systemd de usuario activado (linger)."
  else
    fail "no hay bus de systemd de usuario. Inicia sesión con systemd (p. ej. por SSH) o ejecuta: sudo loginctl enable-linger $USER"
  fi
fi
mkdir -p "$UNIT_DIR"
sed -e "s|@REPO_DIR@|${REPO_DIR}|g" -e "s|@NODE_BIN@|${NODE_BIN}|g" \
    -e "s|@SERVICE_NAME@|${SERVICE_NAME}|g" \
    "${REPO_DIR}/deploy/${SERVICE_NAME}.service.template" > "$UNIT_FILE"
systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME" >/dev/null 2>&1 \
  || { systemctl --user status "$SERVICE_NAME" --no-pager --lines=15 || true; \
       fail "arrancando el servicio — revisa: journalctl --user -u ${SERVICE_NAME} -n 50"; }
info "Servicio habilitado (arranca con el usuario) y puesto en marcha."

# -------------------------------------------------- 7 · linger + verificación final
step "7/7 · Persistencia tras reinicios (linger) y verificación"
if loginctl show-user "$USER" 2>/dev/null | grep -q "Linger=yes"; then
  info "Linger ya activo: el servicio arrancará tras reinicios SIN necesidad de iniciar sesión."
else
  if loginctl enable-linger "$USER" 2>/dev/null; then
    info "Linger activado para ${USER}."
  elif command -v sudo >/dev/null 2>&1 && sudo -n loginctl enable-linger "$USER" 2>/dev/null; then
    info "Linger activado para ${USER} (vía sudo)."
  else
    info "AVISO: no se pudo activar linger automáticamente (necesita polkit/sudo)."
    info "       Ejecútalo UNA vez a mano:  sudo loginctl enable-linger ${USER}"
  fi
fi

sleep 2
systemctl --user is-active --quiet "$SERVICE_NAME" \
  || { systemctl --user status "$SERVICE_NAME" --no-pager --lines=20 || true; \
       fail "el servicio no está activo — revisa: journalctl --user -u ${SERVICE_NAME} -n 50"; }

PORT_VAL="$(grep -E '^PORT=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2)"
PORT_VAL="${PORT_VAL:-4000}"
LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"

printf '\n\033[1;32m  🎉 Disclone instalado y corriendo como servicio «%s»\033[0m\n\n' "$SERVICE_NAME"
printf '     Local : https://localhost:%s\n' "$PORT_VAL"
[ -n "$LAN_IP" ] && printf '     LAN   : https://%s:%s\n' "$LAN_IP" "$PORT_VAL"
printf '     (certificado auto-firmado: el navegador pedirá aceptarlo 1 vez)\n'
printf '     Logs  : journalctl --user -u %s -f\n' "$SERVICE_NAME"
printf '     Guía  : %s/GUIA-INSTALACION.md\n' "$REPO_DIR"
printf '\n'