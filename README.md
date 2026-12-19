# Disclone — Discord Clone

A complete, security-hardened Discord-style web app: **messages, servers, voice/video
channels, screen sharing, end-to-end (E2E) encryption for DMs, at-rest encryption on the
server, roles & permissions, presence, reactions, attachments, invites, a friends system
with global user search and group DMs.**

npm monorepo with two workspaces:

```
discord-clone/
├── server/   # Node.js backend (Express + Socket.IO + node:sqlite)
└── client/   # React frontend (Vite + Zustand + Web Crypto + WebRTC)
```

---

## 📦 One-click install — production as a system service

A single script installs dependencies, builds the client, generates secrets and a TLS
certificate, and leaves the app running as a **user systemd service that survives
reboots** and restarts itself if it ever crashes:

```bash
git clone https://github.com/akthanon/disclone.git disclone
cd discord-clone
./install.sh
```

📖 Full guide (service management, configuration, updates, uninstall and troubleshooting):
**[INSTALL.md](INSTALL.md)**

---

## 🚀 Getting started

> Requires Node.js ≥ 20 (tested with Node 26). If `node`/`npm` are not in your PATH,
> export the path to your installation first.

```bash
# 1. Install dependencies (from the monorepo root)
npm install

# 2a. Development mode (HMR): server on :4000 + Vite client on :5173
npm run dev

# 2b. Production mode: build the client and serve EVERYTHING from :4000
npm run build
npm start
# → open https://localhost:4000
```

The server listens on `https://localhost:4000` (TLS) and, if `client/dist` exists, also
serves the compiled SPA (with an `index.html` *fallback* for client-side routes).

### 🔒 HTTPS / secure context (important)

Browsers **only expose Web Crypto (`crypto.subtle`), camera, microphone and screen
sharing in "secure contexts"**: `https://…` or `http://localhost` / `127.0.0.1`.
If you open the app over plain HTTP on a network IP (e.g. `http://10.0.218.5:4000`),
`crypto.subtle` is `undefined` and E2E encryption and media fail.

That is why the server serves **HTTPS** with a self-signed certificate
(`server/certs/cert.pem` + `key.pem`; SANs: `localhost`, `127.0.0.1`, LAN IPs and Tailscale).

- When opening the app from another device you will see a **self-signed certificate**
  warning: hit *Advanced → Continue/Accept* once. After that everything works
  (E2E, camera, microphone, screen sharing).
- To go back to plain HTTP (only useful on `localhost`): set `TLS_ENABLED=0` in `server/.env`.
- To regenerate the certificate (adjust IPs/SANs to your network):

```bash
cd server && mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout certs/key.pem -out certs/cert.pem -days 825 \
  -subj "/CN=disclone.local/O=Disclone Dev" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:<YOUR-LAN-IP>"
```

- **A real, warning-free certificate (optional, with Tailscale):** issue a Let's Encrypt
  certificate for the machine's MagicDNS name and use it instead of the self-signed one:

```bash
sudo tailscale set --operator=$USER   # once (avoids using sudo afterwards)
tailscale cert --cert-file server/certs/ts-cert.pem \
               --key-file server/certs/ts-key.pem <machine>.<tailnet>.ts.net
# and start the server pointing at those files:
TLS_CERT=server/certs/ts-cert.pem TLS_KEY=server/certs/ts-key.pem npm start
# → open https://<machine>.<tailnet>.ts.net:4000  (trusted certificate, no warnings)
```

---

## 🧪 Tests

Automatic suites that run against a live server (`npm start`) over **HTTPS**:

```bash
node server/test-api.mjs      # 12 REST tests: auth, servers, invites, messages, permissions…
node server/test-e2e.mjs      # real end-to-end E2E encryption (X25519 ECDH + AES-256-GCM)
node server/test-socket.mjs   # realtime: presence + message:new relay
node server/test-friends.mjs  # friends system + replyTo:null regression (the 400 bug)
```

Because the server uses TLS with a self-signed certificate, the tests need to trust it.
The convenient way is via npm (it pins `NODE_EXTRA_CA_CERTS` automatically, server running):

```bash
npm test
```

If you run them manually, export the certificate first:

```bash
NODE_EXTRA_CA_CERTS=server/certs/cert.pem node server/test-api.mjs
```

Browser/UX suites (Playwright, 2 simulated users):

```bash
npm run test:browser   # end-to-end UI flows
npm run test:ux        # UX & accessibility checks
```

---

## 🔐 Encryption model

| Surface | Method | Who can read it |
|---|---|---|
| **1:1 DMs** | **True E2E**: per-device X25519 key (never leaves the browser) → ECDH → shared secret used as AES-256-GCM key | Only the two participants. The server only stores ciphertext. |
| **Server channels & group DMs** | **At-rest encryption** XSalsa20-Poly1305 with a server-derived key | The server (encrypted at rest), readable by channel members. |
| **Transport** | HTTPS/WSS in production | — |

- Every user has an **X25519 keypair**; the public key is registered on the server
  (`users.public_key`), the private key lives in `localStorage`.
- At registration the client generates its key and sends it (`publicKey`); it can also
  be rotated via `PUT /api/users/me/key`.
- The browser uses **Web Crypto** (`crypto.subtle`); the server uses **libsodium**
  (loaded via `createRequire` to work around the ESM bug in `libsodium-wrappers@0.7.16`).

---

## 🏗️ Architecture

### Backend (`server/`)
- **`index.js`** — Express + Socket.IO, security (helmet, cors, rate-limit), routes,
  static files (`/uploads`) and SPA.
- **`db.js`** — full schema with `node:sqlite` (`DatabaseSync`): users, refresh_tokens,
  servers, roles, server_members, channels, channel_members, messages, attachments,
  reactions, invites, read_states.
- **`lib/crypto.js`** — libsodium: per-channel at-rest encryption + utilities.
- **`lib/permissions.js` / `lib/membership.js`** — permissions as BigInt *bitmask* and
  effective-permission resolution (owner ⇒ ADMIN, role union).
- **`lib/upload.js`** — multer (avatars and attachments).
- **`middleware/auth.js`** — JWT access (15 m) + rotating refresh (30 d, sha256-hashed).
- **`routes/`** — `auth`, `users`, `servers`, `channels`, `messages`, `friends`, `invites`.
- **`socket.js`** — presence, channel rooms, WebRTC *signalling* and voice/video states.

### Frontend (`client/`)
- **`src/lib/api.js`** — fetch client with automatic token *refresh*.
- **`src/lib/e2e.js`** — E2E with Web Crypto (X25519 + AES-GCM).
- **`src/lib/socket.js`** — authenticated Socket.IO singleton.
- **`src/lib/voice.js`** — `VoiceManager`: WebRTC mesh (voice/video/screen) with
  renegotiation and local speaking detection.
- **`src/store/store.js`** — global state (Zustand): auth, servers, channels, messages
  (with E2E decryption), presence, voice and UI.
- **`src/components/`** — Discord-style UI: server rail, channel sidebar, chat,
  member list, video stage, panels and modals.

---

## 🔌 API (summary)

| Method | Route | Description |
|---|---|---|
| POST | `/api/auth/register` | Register (accepts E2E `publicKey`) |
| POST | `/api/auth/login` | Log in |
| POST | `/api/auth/refresh` | Refresh access token |
| GET/PATCH | `/api/users/me` | Profile |
| PUT | `/api/users/me/key` | Rotate E2E key |
| POST | `/api/users/me/avatar` | Upload avatar |
| GET/POST | `/api/servers` | List / create servers |
| GET | `/api/servers/:id` | Detail + channels + roles + permissions |
| GET | `/api/servers/:id/members` | Members |
| POST | `/api/servers/:id/invite` | Create invite |
| POST | `/api/servers/join/:code` | Join via invite |
| GET/POST | `/api/channels` | DMs / metadata |
| POST | `/api/channels/dm` · `/group-dm` | Open 1:1 / group DM |
| POST | `/api/servers/:id/channels` | Create channel |
| GET/POST | `/api/channels/:id/messages` | List / send (multipart attachments) |
| PATCH/DELETE | `/api/messages/:id` | Edit / delete |
| POST | `/api/messages/:id/react` · `/pin` | React / pin |
| GET | `/api/users/search?q=` | Global user search (with friendship state) |
| GET | `/api/friends` | Friends + incoming/outgoing requests |
| POST | `/api/friends` | Send request (`{username}` or `{userId}`); mutual = auto-accept |
| POST | `/api/friends/:userId/accept` | Accept request |
| DELETE | `/api/friends/:userId/request` | Decline / cancel request |
| DELETE | `/api/friends/:userId` | Remove friend |

### Socket.IO events
- client→server: `typing`, `channel:subscribe/unsubscribe`, `presence:set`,
  `voice:join/leave/signal/media-state`
- server→client: `message:new/update/delete/reaction`, `presence:update`, `user:updated`,
  `voice:peers`, `voice:peer-joined/left`, `voice:state`, `voice:media-state`, `typing`,
  `friend:request`, `friend:accepted`, `friend:request-canceled`

Socket auth via `handshake.auth.token`.

---

## ⚙️ Configuration (`server/.env`)

```
PORT=4000
CLIENT_ORIGIN=http://localhost:5173
JWT_ACCESS_SECRET=<random>
JWT_REFRESH_SECRET=<random>
CHANNEL_KEY_SECRET=<random>
DB_PATH=../data/app.db
CLIENT_DIST=../client/dist
```

> ⚠️ Change the secrets in production. `install.sh` generates them automatically.

---

## 📚 Historical QA & security reports (Spanish)

This project went through iterative security/QA rounds; the original reports and their
evidence are kept as historical records (in Spanish):

- `informe-pentest-2026-12-17.md` — penetration test (13 findings + fixes).
- `informe-remediacion-*.md` — remediation reports per round (R2, R3, R4, UX, QA, voice).
- `evidence-*/` — screenshots and JSON results of each verification run.
- `tareas-*.md` — task lists per round.

---

## 📝 Technical notes

- Uses **`node:sqlite`** (native module) instead of `better-sqlite3` because the latter's
  native build fails on Node 26. The API is nearly identical.
- `lastInsertRowid` from `node:sqlite` may come back as `BigInt`; it is wrapped in `Number()`.
- WebRTC signalling is *full-mesh* with native `RTCPeerConnection` (no external
  dependencies), with Google STUN by default (configurable in `lib/voice.js`).