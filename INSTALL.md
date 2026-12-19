# 📖 Installation guide — Disclone as a system service

**One-click** production install: the app runs as a **user-level systemd
service**, **restarts itself if it crashes**, and **survives reboots** (even
without a login session, thanks to *linger*).

---

## 1. Requirements

| Requirement | Notes |
|---|---|
| Linux with **user systemd** | Debian/Ubuntu and derivatives (tested on Debian with systemd 252+) |
| **Node.js ≥ 20** | Tested with Node 26. Check with `node -v` |
| **npm** | Comes with Node.js |
| **openssl** | Used to generate secrets and the self-signed TLS certificate |
| ~300 MB free | Dependencies + build |

No root needed to install or manage the service (port 4000 > 1024).

---

## 2. One-click install

```bash
git clone https://github.com/akthanon/disclone.git disclone
cd disclone
./install.sh
```

That's it. The script is **idempotent**: running it again (e.g. after
`git pull`) keeps your configuration, secrets and data intact.

### What `install.sh` does, step by step

1. **Checks requirements** (Node ≥ 20, npm, openssl).
2. **`npm ci`** — installs `server/` and `client/` dependencies from
   `package-lock.json` (reproducible). Skips the Playwright browser download
   (~400 MB) because it's only needed for tests.
3. **`npm run build`** — compiles the React client (Vite) into `client/dist/`.
4. **`server/.env`** — if it doesn't exist, generates it with 3 random secrets
   (2× JWT + 1 at-rest message-encryption key) with permissions `600`.
   **If it already exists, it is left untouched.**
5. **Self-signed TLS certificate** — if none exists in `server/certs/`,
   generates an 825-day one with SANs for `localhost`, `127.0.0.1` and the
   current LAN IPs.
6. **systemd service** — installs the unit at
   `~/.config/systemd/user/disclone.service`, enables it and starts it
   (`enable --now`).
7. **Linger** — runs `loginctl enable-linger` so the service starts after
   reboots without an active login session (if polkit blocks it, it tells you
   the exact command to run once with `sudo`).
8. **Verifies** the service is active and prints the access URLs.

---

## 3. First access

- **Local:** <https://localhost:4000>
- **LAN:** `https://<MACHINE-IP>:4000` (printed by the installer)

The certificate is **self-signed**: the first time, the browser will show a
security warning → *Advanced* → *Proceed anyway*.
That's normal and expected for self-signed TLS on LAN/localhost.

> 💡 TLS is required (not just convenient): browsers only expose
> `crypto.subtle` (E2E encryption), camera, microphone and screen sharing in
> a secure context — `localhost` or HTTPS.

---

## 4. Managing the service

```bash
systemctl --user status disclone      # status
systemctl --user restart disclone     # restart (e.g. after editing server/.env)
systemctl --user stop disclone        # stop
systemctl --user start disclone       # start
journalctl --user -u disclone -f      # live logs
journalctl --user -u disclone -n 100  # last 100 lines
```

The service **restarts itself** on crashes (`Restart=always`, retry after 3 s)
and starts automatically at login / after reboots (with linger).

---

## 5. Reboot survival (linger)

```bash
loginctl show-user $USER | grep Linger   # must say Linger=yes
sudo loginctl enable-linger $USER        # enable it (once, with sudo if asked)
sudo loginctl disable-linger $USER       # disable it (optional)
```

With `Linger=yes` the user *manager* of systemd starts with the system, so
`disclone` starts after a reboot **even if nobody logs in**.

---

## 6. Configuration (`server/.env`)

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4000` | HTTPS port |
| `TLS_ENABLED` | `1` | `0` disables TLS (not recommended: breaks E2E/camera/mic over an IP) |
| `JWT_ACCESS_SECRET` | random | Signs access tokens (15 min) |
| `JWT_REFRESH_SECRET` | random | Signs refresh tokens (30 days) |
| `CHANNEL_KEY_SECRET` | random | Key for **at-rest** message encryption (independent of JWT) |
| `DB_PATH` | `../data/app.db` | SQLite database |
| `CLIENT_ORIGIN` | — | Client origin in development |
| `TLS_CERT` / `TLS_KEY` | `server/certs/*` | Custom certificates (e.g. from your domain) |

After changing `server/.env`: `systemctl --user restart disclone`.

⚠️ **Secrets must not be changed once there is data**: rotating
`CHANNEL_KEY_SECRET` would make the at-rest encrypted messages unreadable;
rotating the JWTs closes all sessions.

---

## 7. Updating the app

```bash
cd disclone
git pull
./install.sh        # reinstalls deps, rebuilds and restarts the service; keeps .env and data
```

---

## 8. Uninstall

```bash
./uninstall.sh      # removes the service; keeps data/, .env and certificates
```

---

## 9. Development & testing (optional)

```bash
npm run dev                 # server :4000 + Vite client with HMR on :5173
npm test                    # API/E2E/socket/voice/friends suite (requires the app on :4000)
npm run test:browser        # E2E tests with 2 users (Playwright)
npm run test:ux             # UX/accessibility tests (Playwright)
```

The browser tests need the Playwright browsers (the production installer
skips them on purpose):

```bash
npx playwright install chromium
```

---

## 10. Troubleshooting

| Symptom | Fix |
|---|---|
| `EADDRINUSE` in the logs | The port is already in use: `ss -ltnp \| grep 4000` and change `PORT` in `server/.env` → `systemctl --user restart disclone` |
| Service doesn't start after a reboot | Linger missing: `loginctl show-user $USER` → if it's `no`, run `sudo loginctl enable-linger $USER` |
| `systemctl --user` fails ("Failed to connect to bus") | Do it from a systemd session (SSH includes `pam_systemd`); in containers without systemd use `npm start` + an external supervisor |
| Browser certificate warning | Expected (self-signed): accept it once, or issue your own certificate and put it in `server/certs/` (or use `TLS_CERT`/`TLS_KEY`) |
| Service logs | `journalctl --user -u disclone -f` |
| Data/backup | Everything lives in `data/` (SQLite) and `server/uploads/` (attachments and avatars) |

---

*Installer tested end-to-end on 2026-12-18 (Node 26 / npm 11 / Debian with systemd).*