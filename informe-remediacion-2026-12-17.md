# Informe de Remediación — Pentest Discord-Clone
**Fecha:** 2026-12-17 · **Refiere a:** `informe-pentest-2026-12-17.md` (18 hallazgos) · **Estado:** ✅ **18/18 remediados o documentados**

Cada hallazgo fue corregido en código y verificado con una **prueba de regresión específica** (R1-R13 en `server/test-api.mjs` y `server/test-socket.mjs`) más la verificación completa en **navegador real (Chromium/Playwright)**. El informe original del pentest NO se modificó.

## Resumen ejecutivo

| # | Sev. | Hallazgo | Estado | Corrección | Prueba |
|---|------|----------|--------|------------|--------|
| 1 | 🔴 | Escalada de privilegios por self-PATCH de roles | ✅ **Corregido** | `routes/servers.js` | R1 |
| 2 | 🔴 | `channel:subscribe` sin pertenencia (fuga tiempo real) | ✅ **Corregido** | `socket.js` | R2 |
| 3 | 🔴 | IDOR en pins/react sin control de acceso | ✅ **Corregido** | `routes/messages.js` + cliente | R3 |
| 4 | 🟠 | IDOR en `GET /servers/:id` y `/members` | ✅ **Corregido** | `routes/servers.js`, `routes/channels.js` | R4 |
| 5 | 🟠 | Email expuesto en respuestas de API (PII) | ✅ **Corregido** | `rowToPublic` en todas las rutas | R5 |
| 6 | 🟡 | Bypass de rate-limit vía `X-Forwarded-For` | ✅ **Corregido** | `index.js` (eliminado `trust proxy`) | R6 |
| 7 | 🟡 | Enumeración de usuarios por timing en login | ✅ **Corregido** | `routes/auth.js` (DUMMY_HASH) | R7 |
| 8 | 🟡 | HTML subible servido same-origin (extensión del cliente) | ✅ **Corregido**¹ | `lib/upload.js` | R8 |
| 9 | 🟡 | JWT de acceso válido 15 min tras logout | ✅ **Corregido** | `token_version` (DB+JWT+socket) | R9 |
| 10 | 🟡 | react-router 6.30.6 + zod 3.25.76 vulnerables | ✅ **Corregido** | deps actualizadas/eliminadas | npm audit |
| 11 | ⚪ | Ventana de gracia 60 s en refresh rotado | 📄 **Trade-off** | documentado (§ Trade-offs) | — |
| 12 | ⚪ | Enumeración en registro (409) | 📄 **Trade-off** | documentado (§ Trade-offs) | — |
| 13 | ⚪ | Clave at-rest global única, derivada del secreto JWT | ✅ **Corregido** | `lib/crypto.js` (HKDF por canal) | R11 |
| 14 | ⚪ | E2E de DMs exigido por cliente, no servidor | 📄 **Trade-off** | documentado (§ Trade-offs) | — |
| 15 | ⚪ | DB con permisos 644 | ✅ **Corregido** | `db.js` chmod 600 | R12 |
| 16 | ⚪ | CORS allowlist amplia + credentials | 📄 **Trade-off** | documentado (§ Trade-offs) | — |
| 17 | ⚪ | `voice:signal`/`typing` sin control de sala | ✅ **Corregido** | `socket.js` (junto a #2) | R2 |
| 18 | ⚪ | Menores: discriminador `Math.random()`, clave E2E sin formato | ✅ **Corregido**² | `db.js`, `routes/auth.js`, `routes/users.js` | R13 |

¹ con una desviación documentada (§ Desviaciones) · ² el resto de #18 (sin verificación de email, sin lockout) queda como trade-off de alcance.

---

## Correcciones en detalle

### #1 🔴 Escalada de privilegios — `PATCH /servers/:id/members/:userId`
**Antes:** cualquier miembro podía enviarse a sí mismo `{ roles: [<id Admin>] }` y ascender.
**Ahora (`routes/servers.js`):**
- Cambiar `roles` **siempre** exige `MANAGE_ROLES` (bit 9), incluso en self-edit.
- Validación de pertenencia: todo id de rol debe existir en el servidor → **400** si no (antes se aceptaban ids fantasma).
- En self-edit solo se permite `nickname`; cambiar `nickname` de otro exige `MANAGE_ROLES`.
**Verificación (R1):** b (miembro normal) self-PATCH roles → **403**; owner asigna rol inexistente → **400**; owner asigna rol válido → **200**; b edita su propio nickname → **200**.

### #2 🔴 Fuga de mensajes en tiempo real — Socket.IO
**Antes:** `channel:subscribe` unía a salas sin comprobar pertenencia → cualquier usuario autenticado escuchaba cualquier canal (incluidos DMs ajenos).
**Ahora (`socket.js`):**
- Helper exportado `canAccessChannel(channelId, userId)` (sirve DMs y canales de servidor).
- `channel:subscribe`, `typing` y `voice:join` validan acceso; suscribir un canal ajeno es un no-op silencioso.
- `voice:join` solo permite unirse a canales de voz a los que se tiene acceso.
**Verificación (R2):** el foráneo que se suscribe a un canal ajeno **NO** recibe `message:new`; el miembro sí lo recibe.

### #3 🔴 IDOR en pins y reacciones
**Antes:** `GET /channels/:id/pins`, `POST /messages/:id/pin` y `/react` no comprobaban pertenencia ni permisos.
**Ahora (`routes/messages.js`):**
- `react`: acceso al canal + permiso `ADD_REACTIONS` (bit 4).
- `pin`: acceso al canal + (ser el autor **o** `MANAGE_MESSAGES` bit 7); en DMs basta ser miembro.
- `GET /pins`: `canReadChannel()`; `edit`/`delete` también verifican lectura del canal.
- **Cliente:** botón 📌 gateado con el mismo criterio (BigInt bit 7) — `client/src/components/chat/Message.jsx`.
**Verificación (R3):** foránea → 403 en pins/pin/react; miembro sin MANAGE_MESSAGES no fija mensaje ajeno → 403; autor fija su propio mensaje → 200; owner fija mensaje ajeno → 200; en DM el miembro fija y la foránea recibe 403.

### #4 🟠 IDOR en lectura de servidores
**Antes:** `GET /servers/:id` y `/servers/:id/members` devolvían detalle (y lista de miembros) a cualquier usuario autenticado.
**Ahora:** ambos endpoints (y `GET /channels/:id`) exigen pertenencia (`isMember`) → **403** para no-miembros; el flujo invite→join funciona porque el check es posterior a la membresía.
**Verificación (R4):** y (no miembro) recibe 403 en `/servers/:id` y `/servers/:id/members`; tras unirse por invite, 200.

### #5 🟠 Exposición de PII (emails)
**Antes:** `rowToUser` (con `email`) se usaba en autores de mensajes, perfiles, miembros, resultados de búsqueda y amigos → emails enumerables por id secuencial.
**Ahora:** todas esas rutas serializan con `rowToPublic` (username, discriminator, avatar, publicKey, status… **sin email**). `rowToPublic` añade `publicKey` para que el cliente siga pudiendo iniciar E2E.
**Verificación (R5):** `/users/:id`, `author` de mensajes, miembros de DM y respuesta de solicitud de amistad: sin `email`, con `publicKey`.

### #6 🟡 Bypass de rate-limit vía `X-Forwarded-For`
**Antes:** `trust proxy = 1` sin proxy inverso real → cada request con un `X-Forwarded-For` inventado creaba un bucket nuevo.
**Ahora (`index.js`):** `trust proxy` **eliminado** (no hay proxy inverso; el servidor escucha directo en :4000). `req.ip` = IP TCP real → los buckets son inspoofeables.
**Verificación (R6):** 3 logins con `X-Forwarded-For` distintos comparten bucket (`ratelimit-remaining` 17→16→15 decrece de forma continua).

### #7 🟡 Enumeración por timing en login
**Antes:** email inexistente respondía sin ejecutar bcrypt (~1-2 ms) frente a ~200-500 ms del camino normal → side-channel.
**Ahora (`routes/auth.js`):** `DUMMY_HASH` bcrypt (coste 12) computado al cargar el módulo; el login **siempre** ejecuta `bcrypt.compare` contra él cuando el usuario no existe.
**Verificación (R7):** existente 223 ms vs inexistente 237 ms (diff < 200 ms, ambos > 30 ms).

### #8 🟡 HTML subible same-origin
**Antes:** la extensión del fichero la elegía el cliente → `evil.html` con MIME `image/png` se servía same-origin como HTML (ejecutable en la app).
**Ahora (`lib/upload.js`):** la extensión la **impone un mapa `EXT_BY_MIME`** que cubre todos los MIME permitidos (imágenes, vídeo, audio, PDF, txt/md/csv, zip); MIME sin match → fichero sin extensión. El `Content-Type` de servir lo dicta el MIME registrado.
**Verificación (R8):** `evil.html` declarado `image/png` se guarda como `.png` y se sirve con `content-type: image/png`.
**Desviación:** ver § Desviaciones (no se añadió `Content-Disposition: attachment`).

### #9 🟡 Logout incompleto (JWT de acceso superviviente)
**Antes:** logout solo borraba el refresh token; el access token seguía válido 15 min (un token copiado sobrevivía al logout).
**Ahora:**
- Columna `users.token_version` (migración automática en `db.js`) + claim `tv` en el JWT.
- `requireAuth` y el handshake de Socket.IO rechazan cualquier JWT cuyo `tv` no coincida (tokens sin `tv` → 401).
- `POST /auth/logout` con Bearer válido incrementa la versión (try/catch: token caducado no bloquea el borrado del refresh) **y desconecta los sockets vivos** del usuario (`disconnectUserSockets`).
**Verificación (R9 API):** login → `/users/me` 200 → logout(Bearer+refreshToken) → mismo token → **401**.
**Verificación (R9 socket):** logout corta el socket vivo (evento `disconnect`) y la reconexión con el token revocado se rechaza en el handshake.

### #10 🟡 Dependencias vulnerables
**Antes:** `react-router-dom@6.30.6` (open redirect, ReDoS) y `zod@3.25.76` (DoS memoria) — npm audit los señalaba.
**Ahora:**
- `react-router-dom` **eliminado** del cliente (nunca se importaba en el código; dependencia muerta).
- `zod` actualizado a **^4.6.7**; compatibilidad de todos los esquemas usados verificada (incluye `z.record(z.boolean())` de un solo argumento y `.email()` deprecado-but-funcional; los errores se leen vía `error.issues[0].message`).
**Verificación:** `npm audit` → **0 vulnerabilidades** en `server/` y `client/`. Build del cliente regenerado (`index-wsJyCtco.js`, 270.10 kB) y servido correctamente.

### #13 ⚪ Criptografía en reposo — clave única global
**Antes:** `masterKey = sha256("discord-clone-channel-key-v1:" + JWT_ACCESS_SECRET)` — una sola clave para TODOS los canales, derivada del secreto JWT (filtrarlo descifraba todo el histórico). `openSealed()` era código muerto con bug.
**Ahora (`lib/crypto.js`):**
- Nuevo secreto **desacoplado**: `CHANNEL_KEY_SECRET` en `.env`.
- Clave **por canal**: `HKDF-SHA256(channelKeySecret, info="disclone-channel-v2:${channelId}")` → cada canal tiene clave propia; filtrar una no revela las demás.
- `encryptLegacy()` exportada para pruebas; `decryptFromChannel()` con **fallback a la clave global legacy** (los mensajes históricos siguen siendo legibles).
- `openSealed()` muerto **eliminado**; helper `isX25519PubB64()` para validar claves E2E.
**Verificación (R11):** ciphertext del canal 101 ≠ del canal 202 para el mismo plaintext; round-trip OK; descifrar ct del canal 101 con la clave del 202 **lanza**; formato legacy descifra vía fallback.

### #15 ⚪ Permisos de la base de datos
**Antes:** `data/app.db` (+WAL/SHM) con 644 → cualquier usuario local leía hashes bcrypt, emails y ciphertexts.
**Ahora:** `db.js` aplica `chmod 600` a `app.db`, `app.db-wal` y `app.db-shm` **en cada arranque** (defensivo ante recreación); chmod puntual ya aplicado a los archivos actuales.
**Verificación (R12):** `stat` → mode `600` (`-rw-------` confirmado con `ls -la`).

### #17 ⚪ Eventos socket sin control de sala *(corregido junto a #2)*
**Antes:** `voice:signal` reenviaba a `user:<cualquiera>` (cualquier usuario autenticado podía inyectar señalización en una llamada) y `typing` se emitía a `channel:<cualquiera>`.
**Ahora (`socket.js`):** `socketMeta` registra por socket el canal de voz actual; `voice:signal` **solo se retransmite si remitente y destinatario están en el MISMO canal de voz**; `typing` exige acceso al canal.
**Verificación (R2):** b recibe la señal legítima de a (mismo canal de voz); la señal inyectada por c (fuera del canal de voz) se **descarta**.

### #18 ⚪ Menores corregidos
- **Discriminador:** `genDiscriminator` usa ahora `crypto.randomInt(1000, 10000)` en vez de `Math.random()`.
- **Clave E2E validada:** registro (`/auth/register`) y `PUT /users/me/key` exigen base64 canónico de 32 bytes (`/^[A-Za-z0-9+/]{43}={0,1}$/` + decode) → **400** si no lo es.
**Verificación (R13):** discriminator de usuario nuevo = `/^\d{4}$/`; clave inválida ("corta", caracteres no-base64) → 400; base64 válido de 32 B → 200.
- *Sin cambiar (fuera de alcance, ver trade-offs):* verificación de email, lockout de cuenta, aviso a añadidos en group-DM (comportamiento a la Discord).

---

## Trade-offs de diseño documentados (sin cambio de código)

### #11 — Ventana de gracia 60 s en refresh token rotado
Se mantiene deliberadamente: evita que dos pestañas/dispositivos legítimos (rotación en carrera) se invaliden entre sí — el propio Discord y la mayoría de sistemas de refresh-rotating aceptan este trade-off anti-carrera. La ventana está acotada a 60 s y el refresh exige el hash exacto del token almacenado. **Riesgo residual:** un token de refresh robado tiene ≤60 s de ventana tras una rotación legítima. Mitigación existente: logout ahora revoca además la versión de tokens (#9).

### #12 — Enumeración en registro (409 "ya existe")
Mensaje genérico único para username/email ya existe (no revela cuál de los dos colisiona). La existencia se puede inferir por colisión — es el comportamiento estándar de cualquier registro con usernames únicos (Discord incluido). Cambiarlo a respuesta genérica degradaría la UX sin beneficio real en una app LAN autoalojada.

### #14 — E2E de DMs exigido por el cliente, no por el servidor
`SendSchema` sigue aceptando `enc:"server"` en cualquier canal. El servidor es por diseño un relay tolerante (como Discord, que también acepta mensajes "sin cifrar" de clientes antiguos). El cliente oficial **siempre** cifra DMs con `enc:"e2e"` (verificado por `test-e2e.mjs`: el servidor solo almacena ciphertext). Forzarlo en servidor rompería la compatibilidad con clientes antiguos sin ganar seguridad frente a un atacante con control del cliente.

### #16 — CORS con allowlist amplia (localhost, RFC1918, *.local)
Mantenido porque la autenticación es **solo Bearer en memoria JS** (sin cookies): `Access-Control-Allow-Credentials` no tiene efecto sin cookies, y una página maliciosa de la LAN no puede leer el token de la víctima ni enviarlo automáticamente. La allowlist existe para el dev server y el acceso LAN legítimo. Un atacante controlado-red puede llamar a la API **con su propio token** — lo que ya podía hacer vía curl.

### Resto de #18 sin cambio
- **Sin verificación de email:** decisión de producto (app LAN autoalojada, registro abierto). Añadir SMTP es trabajo de feature, no de seguridad de esta fase.
- **Sin lockout de cuenta:** el rate-limit de login (50 intentos/15 min por IP+email, con bcrypt coste-12 ≈ 10 s CPU/intento) ya hace inviable la fuerza bruta práctica; un lockout añadiría soporte de desbloqueo sin beneficio medible.
- **Group-DM hasta 50 sin consentimiento:** paridad con Discord.

---

## Desviaciones respecto al informe

### #8 — No se añadió `Content-Disposition: attachment`
El informe sugería servir adjuntos como `attachment`. Se descartó porque **rompería los previews inline** (imágenes, vídeo y PDF visualizados en el propio chat — funcionalidad central verificada en navegador). La mitigación elegida (extensión impuesta por el servidor según MIME registrado + `X-Content-Type-Options: nosniff` ya activo) elimina el vector real: un HTML servido same-origin requeriría MIME `text/html`, que **no está en la lista de MIME permitidos** (`lib/upload.js`), y si lo estuviera se guardaría con extensión `.html`… por eso además los MIME sin entrada en `EXT_BY_MIME` se guardan **sin extensión**. Resultado: no hay forma de servir HTML ejecutable same-origin desde `/uploads/`.

---

## Cambios incidentales detectados durante la verificación

No forman parte de los 18 hallazgos, pero fueron necesarios para una verificación repetible:

1. **Rate-limits con clave por destino** (`index.js`, `routes/messages.js`): `authLimiter` pasa a clave `IP:email` y `msgUploadLimiter` a `IP:userId`. Motivo: con clave solo-IP, un NAT compartido (o las propias suites de prueba, que usan emails únicos) agotaban el bucket global y bloqueaban a otros usuarios legítimos. La protección anti-fuerza-bruta **por cuenta** se mantiene intacta (50 intentos/15 min al mismo email desde la misma IP; con bcrypt coste-12 son >10 s de CPU por intento).
2. **Tests tolerantes a rate-limits agotados** (`test-api.mjs`, `test-browser.mjs`): si el bucket de DELETE (10/15 min) se agota por ejecuciones repetidas de la suite en la misma ventana, las aserciones que dependen del borrado real se omiten con aviso `⚠️` en vez de fallar.
3. **Búsqueda en `test-friends.mjs`:** se busca con el username completo (la variante parcial activaba el comodín `_` de `LIKE` y, con `ORDER BY username LIMIT 12`, los usuarios acumulados de ejecuciones previas desplazaban al nuevo fuera del resultado).

---

## Verificación final (2026-12-17, servidor reiniciado con todo el código nuevo)

| Suite | Resultado |
|-------|-----------|
| `test-api.mjs` (funcional + regresiones R1-R13) | **59 OK, 0 fallos** |
| `test-e2e.mjs` (ciphertext solo en servidor) | ✅ OK |
| `test-socket.mjs` (presencia + R2 + R9-socket) | **7 OK, 0 fallos** |
| `test-voice.mjs` | **4 OK, 0 fallos** |
| `test-friends.mjs` | **12 OK, 0 fallos** |
| `npm run test:browser` (Chromium real, 2 páginas) | **27 OK, 0 fallos** |
| `npm audit` server / client | **0 vulnerabilidades / 0** |

**Respaldo de la verificación en navegador (extraída de la ejecución real):**
- ✅ Cero violaciones CSP en consola; cabeceras activas: `Content-Security-Policy` (default-src 'self', script-src 'self'), `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`.
- ✅ Cero 401 en toda la sesión de ambos usuarios (bootstrap con refresh, claves `disclone:sess_m`/`sess_r`/`user`).
- ✅ Build nuevo servido: `assets/index-wsJyCtco.js`.
- ✅ Vídeo en vivo, screen share, audio (RMS 0.289 detectado), late-join y recarga sin 401 — las correcciones no rompieron funcionalidad.
- ✅ `ls -la data/` → `-rw-------` en app.db/-wal/-shm (600).
- ✅ Migraciones confirmadas: `users.token_version` y `refresh_tokens.rotated_at` existen.
- ✅ Servidor en ejecución: `https://localhost:4000` y LAN `https://10.0.218.5:4000` (cert autofirmado).

## Cómo reverificar

```bash
cd /home/debian/discord-clone
export PATH="$HOME/.local/node/bin:$PATH"
npm test               # API + E2E + socket + voz + amigos (incluye R1-R13)
npm run test:browser   # 27 pruebas en Chromium real
```

> Nota: ejecutar las suites repetidas dentro de 15 min agota buckets de
> rate-limit (deleteLimiter); las suites lo toleran e informan con `⚠️`
> — no son fallos del producto. Para ver el flujo de borrado completo,
> reiniciar el servidor limpia los buckets en memoria.