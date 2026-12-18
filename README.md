# Disclone — Clon de Discord

Aplicación web tipo Discord completa y segura: **mensajes, servidores, canales de voz/vídeo,
pantalla compartida, cifrado de punta a punta (E2E) en MDs, cifrado en reposo en el servidor,
roles y permisos, presencia, reacciones, adjuntos, invites, sistema de amigos con búsqueda
global y MDs grupales.**

Monorepo npm con dos workspaces:

```
discord-clone/
├── server/   # Backend Node.js (Express + Socket.IO + node:sqlite)
└── client/   # Frontend React (Vite + Zustand + Web Crypto + WebRTC)
```

---

## 📦 Instalación en un clic — producción como servicio del sistema

Un solo script instala dependencias, compila el cliente, genera secretos y
certificado TLS, y deja la app corriendo como **servicio systemd de usuario
que sobrevive a reinicios** y se relanza solo si cae:

```bash
git clone https://github.com/akthanon/discord-clone.git discord-clone
cd discord-clone
./install.sh
```

📖 Guía completa (gestión del servicio, configuración, actualizaciones,
desinstalación y troubleshooting): **[GUIA-INSTALACION.md](GUIA-INSTALACION.md)**

---

## 🚀 Puesta en marcha

> Requiere Node.js ≥ 20 (probado con Node 26). Si `node`/`npm` no están en el PATH,
> exporta antes la ruta de tu instalación.

```bash
# 1. Instalar dependencias (desde la raíz del monorepo)
npm install

# 2a. Modo desarrollo (HMR): servidor en :4000 + cliente Vite en :5173
npm run dev

# 2b. Modo producción: compilar el cliente y servir TODO desde :4000
npm run build
npm start
# → abre https://localhost:4000
```

El servidor escucha en `https://localhost:4000` (TLS) y, si existe `client/dist`,
sirve también la SPA compilada (con *fallback* a `index.html` para rutas de cliente).

### 🔒 HTTPS / contexto seguro (importante)

El navegador **solo expone Web Crypto (`crypto.subtle`), cámara, micrófono y pantalla
compartida en "contextos seguros"**: `https://…` o `http://localhost` / `127.0.0.1`.
Si entras por una IP de red en HTTP plano (p. ej. `http://10.0.218.5:4000`), `crypto.subtle`
es `undefined` y el cifrado E2E y los medios fallan.

Por eso el servidor sirve **HTTPS** con un certificado autofirmado
(`server/certs/cert.pem` + `key.pem`, SANs: `localhost`, `127.0.0.1`, IPs de la LAN y Tailscale).

- Al entrar desde otro dispositivo verás un aviso de certificado **autofirmado**:
  pulsa *Avanzado → Continuar/Aceptar* una sola vez. Después todo funciona
  (E2E, cámara, micrófono, pantalla compartida).
- Para volver a HTTP plano (solo útil en `localhost`): pon `TLS_ENABLED=0` en `server/.env`.
- Para regenerar el certificado (ajusta las IPs/SANs a tu red):

```bash
cd server && mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout certs/key.pem -out certs/cert.pem -days 825 \
  -subj "/CN=disclone.local/O=Disclone Dev" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:<TU-IP-LAN>"
```

- **Certificado real y sin avisos (opcional, con Tailscale):** emite un certificado
  Let's Encrypt para el nombre MagicDNS de la máquina y úsalo en vez del autofirmado:

```bash
sudo tailscale set --operator=$USER   # una sola vez (evita usar sudo después)
tailscale cert --cert-file server/certs/ts-cert.pem \
               --key-file server/certs/ts-key.pem <maquina>.<tailnet>.ts.net
# y arranca el servidor apuntando a esos archivos:
TLS_CERT=server/certs/ts-cert.pem TLS_KEY=server/certs/ts-key.pem npm start
# → abre https://<maquina>.<tailnet>.ts.net:4000  (certificado fiable, sin avisos)
```

---

## 🧪 Pruebas

Cuatro suites automáticas que ejecutan contra un servidor en marcha (`npm start`) por **HTTPS**:

```bash
node server/test-api.mjs      # 12 pruebas REST: auth, servidores, invites, mensajes, permisos…
node server/test-e2e.mjs      # cifrado E2E real (X25519 ECDH + AES-256-GCM) de punta a punta
node server/test-socket.mjs   # tiempo real: presencia + retransmisión de message:new
node server/test-friends.mjs  # sistema de amigos + regresión replyTo:null (bug del 400)
```

Como el servidor usa TLS con certificado autofirmado, las pruebas necesitan confiar en él.
La forma cómoda es vía npm (fija `NODE_EXTRA_CA_CERTS` automáticamente, con el servidor arriba):

```bash
npm test
```

Si las ejecutas a mano, exporta antes el certificado:

```bash
NODE_EXTRA_CA_CERTS=server/certs/cert.pem node server/test-api.mjs
```

---

## 🔐 Modelo de cifrado

| Superficie | Método | Quién puede leerlo |
|---|---|---|
| **MDs 1:1** | **E2E real**: clave X25519 por dispositivo (nunca sale del navegador) → ECDH → secreto compartido usado como clave AES-256-GCM | Solo los dos participantes. El servidor solo almacena ciphertext. |
| **Canales de servidor y MDs grupales** | **Cifrado en reposo** XSalsa20-Poly1305 con clave derivada en el servidor | El servidor (cifrado at-rest), legible por los miembros del canal. |
| **Transporte** | HTTPS/WSS en producción | — |

- Cada usuario tiene un **keypair X25519**; la clave pública se registra en el servidor
  (`users.public_key`), la privada vive en `localStorage`.
- En el registro el cliente genera su clave y la envía (`publicKey`); también puede
  rotarse con `PUT /api/users/me/key`.
- En el navegador se usa **Web Crypto** (`crypto.subtle`); en el servidor **libsodium**
  (cargado vía `createRequire` para evitar el bug ESM de `libsodium-wrappers@0.7.16`).

---

## 🏗️ Arquitectura

### Backend (`server/`)
- **`index.js`** — Express + Socket.IO, seguridad (helmet, cors, rate-limit), rutas,
  estáticos (`/uploads`) y SPA.
- **`db.js`** — esquema completo con `node:sqlite` (`DatabaseSync`): users, refresh_tokens,
  servers, roles, server_members, channels, channel_members, messages, attachments,
  reactions, invites, read_states.
- **`lib/crypto.js`** — libsodium: cifrado en reposo por canal + utilidades.
- **`lib/permissions.js` / `lib/membership.js`** — permisos como *bitmask* BigInt y
  cálculo de efectivos (owner ⇒ ADMIN, unión de roles).
- **`lib/upload.js`** — multer (avatares y adjuntos).
- **`middleware/auth.js`** — JWT access (15 m) + refresh rotativo (30 d, hasheado sha256).
- **`routes/`** — `auth`, `users`, `servers`, `channels`, `messages`.
- **`socket.js`** — presencia, salas de canal, *signalling* WebRTC y estados de voz/vídeo.

### Frontend (`client/`)
- **`src/lib/api.js`** — cliente fetch con *refresh* automático de token.
- **`src/lib/e2e.js`** — E2E con Web Crypto (X25519 + AES-GCM).
- **`src/lib/socket.js`** — singleton Socket.IO autenticado.
- **`src/lib/voice.js`** — `VoiceManager`: malla WebRTC (voz/vídeo/pantalla) con
  renegociación y detección de voz local.
- **`src/store/store.js`** — estado global (Zustand): auth, servidores, canales, mensajes
  (con descifrado E2E), presencia, voz y UI.
- **`src/components/`** — UI estilo Discord: rail de servidores, sidebar de canales, chat,
  lista de miembros, escenario de vídeo, paneles y modales.

---

## 🔌 API (resumen)

| Método | Ruta | Descripción |
|---|---|---|
| POST | `/api/auth/register` | Registro (acepta `publicKey` E2E) |
| POST | `/api/auth/login` | Inicio de sesión |
| POST | `/api/auth/refresh` | Refresca access token |
| GET/PATCH | `/api/users/me` | Perfil |
| PUT | `/api/users/me/key` | Rotar clave E2E |
| POST | `/api/users/me/avatar` | Subir avatar |
| GET/POST | `/api/servers` | Listar / crear servidores |
| GET | `/api/servers/:id` | Detalle + canales + roles + permisos |
| GET | `/api/servers/:id/members` | Miembros |
| POST | `/api/servers/:id/invite` | Crear invite |
| POST | `/api/servers/join/:code` | Unirse por invite |
| GET/POST | `/api/channels` | MDs / metadata |
| POST | `/api/channels/dm` · `/group-dm` | Abrir MD 1:1 / grupo |
| POST | `/api/servers/:id/channels` | Crear canal |
| GET/POST | `/api/channels/:id/messages` | Listar / enviar (multipart adjuntos) |
| PATCH/DELETE | `/api/messages/:id` | Editar / borrar |
| POST | `/api/messages/:id/react` · `/pin` | Reaccionar / fijar |
| GET | `/api/users/search?q=` | Búsqueda global de usuarios (con estado de amistad) |
| GET | `/api/friends` | Amigos + solicitudes entrantes/salientes |
| POST | `/api/friends` | Enviar solicitud (`{username}` o `{userId}`); mutua = auto-acepta |
| POST | `/api/friends/:userId/accept` | Aceptar solicitud |
| DELETE | `/api/friends/:userId/request` | Rechazar / cancelar solicitud |
| DELETE | `/api/friends/:userId` | Eliminar amigo |

### Eventos Socket.IO
- cliente→servidor: `typing`, `channel:subscribe/unsubscribe`, `presence:set`,
  `voice:join/leave/signal/media-state`
- servidor→cliente: `message:new/update/delete/reaction`, `presence:update`, `user:updated`,
  `voice:peers`, `voice:peer-joined/left`, `voice:state`, `voice:media-state`, `typing`,
  `friend:request`, `friend:accepted`, `friend:request-canceled`

Auth de socket vía `handshake.auth.token`.

---

## ⚙️ Configuración (`server/.env`)

```
PORT=4000
CLIENT_ORIGIN=http://localhost:5173
JWT_ACCESS_SECRET=***
JWT_REFRESH_SECRET=***
DB_PATH=../data/app.db
CLIENT_DIST=../client/dist
```

> ⚠️ Cambia los secretos en producción.

---

## 📝 Notas técnicas

- Se usa **`node:sqlite`** (módulo nativo) en vez de `better-sqlite3` porque el build
  nativo de este último falla en Node 26. La API es casi idéntica.
- `lastInsertRowid` de `node:sqlite` puede venir como `BigInt`; se envuelve en `Number()`.
- La señalización WebRTC es *full-mesh* con `RTCPeerConnection` nativo (sin dependencias
  externas), con STUN de Google por defecto (configurable en `lib/voice.js`).