#!/usr/bin/env bash
#
# Disclone — one-click installer (production)
# ============================================
# Leaves the application running as a user-level systemd service:
#   · installs dependencies and builds the client,
#   · generates secrets (JWT + at-rest encryption key) in server/.env if missing,
#   · generates a self-signed TLS certificate if missing,
#   · creates, enables and starts the "disclone" service.
# The service restarts itself if it crashes (Restart=always) and, with linger
# enabled, also starts after reboots without needing a login.
#
# Usage:  ./install.sh        (from the root of the cloned repo)
# Idempotent: keeps server/.env, certificates and data/ between runs.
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

# ------------------------------------------------------------------ 0 · guards
if [ "$(id -u)" = "0" ]; then
  fail "do not run install.sh with sudo/root: the service is installed for the current user. Run it as a normal user (e.g. ./install.sh)."
fi

# ---------------------------------------------------------------- 1 · requirements
step "1/7 · Requirements"
command -v node >/dev/null 2>&1 || fail "Node.js is not in the PATH (>= 20 required): https://nodejs.org"
command -v npm  >/dev/null 2>&1 || fail "npm is not in the PATH."
command -v openssl >/dev/null 2>&1 || fail "openssl is not installed (used for secrets and the TLS certificate)."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || fail "Node.js $(node -v) detected; this app needs >= 20."
NODE_BIN="$(command -v node)"
info "Node $(node -v) · npm $(npm -v) · openssl OK"

# ------------------------------------------------------------- 2 · dependencies
step "2/7 · Dependencies (npm ci)"
cd "$REPO_DIR"
# PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1: the Playwright browsers (~400 MB) are
# only needed for the test suite, not for production.
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --no-audit --no-fund \
  || fail "npm ci — is package-lock.json in sync? Try: npm install"
info "Dependencies for server/ and client/ installed."

# ------------------------------------------------------------------ 3 · build
step "3/7 · Building the client (production)"
npm run build || fail "npm run build (check the Vite output above)"
info "client/dist ready ($(du -sh "${REPO_DIR}/client/dist" | cut -f1))."

# ------------------------------------------------------------------ 4 · secrets
step "4/7 · Application secrets (server/.env)"
if [ -f "$ENV_FILE" ]; then
  info "server/.env already exists — keeping your secrets and configuration."
else
  ( umask 077; cat > "$ENV_FILE" <<EOF
# Disclone — server configuration.
# Generated automatically by install.sh on $(date '+%F %T').
# Edit it and restart the service:  systemctl --user restart ${SERVICE_NAME}

# JWT secrets (sign access/refresh tokens) — RANDOM, do not share them.
JWT_ACCESS_SECRET=$(openssl rand -hex 48)
JWT_REFRESH_SECRET=$(openssl rand -hex 48)

# Dedicated key for at-rest encryption of messages (independent of JWT).
CHANNEL_KEY_SECRET=$(openssl rand -hex 48)

# HTTPS port of the application.
PORT=4000

# TLS: 1 = enabled (certificate in server/certs/), 0 = disabled.
TLS_ENABLED=1

# Optional (uncomment and adjust if needed):
# DB_PATH=../data/app.db                # path to the SQLite database
# CLIENT_ORIGIN=http://localhost:5173   # client origin in development
EOF
)
  info "Created server/.env with 3 random secrets (permissions 600)."
fi

# --------------------------------------------------------- 5 · TLS certificate
step "5/7 · Self-signed TLS certificate"
mkdir -p "$CERT_DIR"
if [ -f "$CERT_DIR/cert.pem" ] && [ -f "$CERT_DIR/key.pem" ]; then
  info "Certificates already exist in server/certs/ — reusing them."
else
  SAN="DNS:localhost,IP:127.0.0.1"
  for ip in $(hostname -I 2>/dev/null || true); do
    if echo "$ip" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'; then SAN="${SAN},IP:${ip}"; fi
  done
  ( umask 077; openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
      -keyout "$CERT_DIR/key.pem" -out "$CERT_DIR/cert.pem" \
      -subj "/CN=disclone" -addext "subjectAltName=${SAN}" ) >/dev/null 2>&1 \
    || fail "generating the self-signed certificate with openssl"
  info "Certificate generated (SAN: ${SAN}). The browser will ask to accept it the first time."
fi

# ---------------------------------------------------- 6 · user systemd service
step "6/7 · User systemd service (${SERVICE_NAME})"
# The user systemd bus must exist (a systemd session, e.g. SSH).
# 'degraded' is acceptable: all that matters is that daemon-reload responds.
if ! systemctl --user daemon-reload 2>/dev/null; then
  if loginctl enable-linger "$USER" 2>/dev/null \
     || { command -v sudo >/dev/null 2>&1 && sudo -n loginctl enable-linger "$USER" 2>/dev/null; }; then
    info "User systemd manager enabled (linger)."
  else
    fail "no user systemd bus available. Log in with systemd (e.g. via SSH) or run: sudo loginctl enable-linger $USER"
  fi
fi
mkdir -p "$UNIT_DIR"
sed -e "s|@REPO_DIR@|${REPO_DIR}|g" -e "s|@NODE_BIN@|${NODE_BIN}|g" \
    -e "s|@SERVICE_NAME@|${SERVICE_NAME}|g" \
    "${REPO_DIR}/deploy/${SERVICE_NAME}.service.template" > "$UNIT_FILE"
systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME" >/dev/null 2>&1 \
  || { systemctl --user status "$SERVICE_NAME" --no-pager --lines=15 || true; \
       fail "starting the service — check: journalctl --user -u ${SERVICE_NAME} -n 50"; }
info "Service enabled (starts with the user) and running."

# -------------------------------------------------- 7 · linger + final check
step "7/7 · Reboot persistence (linger) and final verification"
if loginctl show-user "$USER" 2>/dev/null | grep -q "Linger=yes"; then
  info "Linger already active: the service will start after reboots WITHOUT needing a login."
else
  if loginctl enable-linger "$USER" 2>/dev/null; then
    info "Linger enabled for ${USER}."
  elif command -v sudo >/dev/null 2>&1 && sudo -n loginctl enable-linger "$USER" 2>/dev/null; then
    info "Linger enabled for ${USER} (via sudo)."
  else
    info "WARNING: could not enable linger automatically (needs polkit/sudo)."
    info "         Run this ONCE manually:  sudo loginctl enable-linger ${USER}"
  fi
fi

sleep 2
systemctl --user is-active --quiet "$SERVICE_NAME" \
  || { systemctl --user status "$SERVICE_NAME" --no-pager --lines=20 || true; \
       fail "the service is not active — check: journalctl --user -u ${SERVICE_NAME} -n 50"; }

PORT_VAL="$(grep -E '^PORT=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2)"
PORT_VAL="${PORT_VAL:-4000}"
LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"

printf '\n\033[1;32m  🎉 Disclone installed and running as the «%s» service\033[0m\n\n' "$SERVICE_NAME"
printf '     Local : https://localhost:%s\n' "$PORT_VAL"
[ -n "$LAN_IP" ] && printf '     LAN   : https://%s:%s\n' "$LAN_IP" "$PORT_VAL"
printf '     (self-signed certificate: the browser will ask to accept it once)\n'
printf '     Logs  : journalctl --user -u %s -f\n' "$SERVICE_NAME"
printf '     Guide : %s/INSTALL.md\n' "$REPO_DIR"
printf '\n'