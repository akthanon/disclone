# Informe de Remediación — Ronda 2 (Lógica de Negocio)
**Fecha:** 2026-12-17 · **Refiere a:** `informe-pentest-2026-12-17.md`, sección B (14 hallazgos R2-1…R2-14) · **Estado:** ✅ **13/14 remediados, 1 informativo documentado**

Cada hallazgo fue corregido en código y verificado con **pruebas de regresión específicas** (bloque «Regresiones ronda 2» en `server/test-api.mjs` y bloque R2 en `server/test-socket.mjs`) más la verificación completa en **navegador real (Chromium/Playwright headless)**. El informe original del pentest NO se modificó.

## Resumen ejecutivo

| # | Sev. | Hallazgo | Estado | Corrección | Prueba |
|---|------|----------|--------|------------|--------|
| R2-1 | 🟠 | Roles placebo: permisos solo suman, nunca restringen | ✅ **Corregido** | `db.js`, `lib/permissions.js`, `lib/membership.js`, `routes/channels.js`, `socket.js` | R2-1 (API + socket) |
| R2-2 | 🟠 | `replyTo` sin validar (500 FK, cross-canal, voz/categoría) | ✅ **Corregido** | `routes/messages.js` | R2-2 (API) |
| R2-3 | 🟠 | Group DM: 50 destinatarios sin consentimiento, sin aviso, sin salida | ✅ **Corregido** | `routes/channels.js` (amistad + leave/kick + `channel:added`) | R2-3/R2-4 (API + socket) |
| R2-4 | 🟡 | Borrado de cuenta deja group DMs huérfanos e irreversibles | ✅ **Corregido** | `routes/users.js` (`transfers` explícitos), `lib/cleanup.js` | R2-3/R2-4 + flujo de borrado (API) |
| R2-5 | 🟡 | `parentId` corruptible (cross-servidor, cross-tipo, FK rota→500) | ✅ **Corregido** | `routes/channels.js` (POST + PATCH) | R2-5 (API) |
| R2-6 | 🟡 | `enc:"e2e"` forzado por el cliente en canal de servidor | ✅ **Corregido** | `routes/messages.js` (`enc` derivado del tipo de canal) | R2-6 (API) |
| R2-7 | 🟡 | Adjuntos huérfanos: archivo sobrevive al borrado del mensaje | ✅ **Corregido**¹ | `routes/messages.js` + `lib/cleanup.js` (purga de huérfanos) | R2-7 (API) |
| R2-8 | 🟡 | Ownership heredada a «el más antiguo» sin control | ✅ **Corregido** | `routes/users.js`, `routes/servers.js` (transfer explícita), `joined_at` | R2-8/R2-9 (API) |
| R2-9 | 🔵 | Gaps de moderación y ciclo de vida (6 endpoints ausentes) | ✅ **Corregido** | `routes/servers.js`, `routes/channels.js`, `lib/cleanup.js`, cliente (UI moderación) | R2-9 (API) |
| R2-10 | 🔵 | Búsqueda con comodines SQL sin escapar (`%`, `_`) | ✅ **Corregido** | `routes/users.js` (`escapeLike` + `COLLATE NOCASE`) | R2-10 (API) |
| R2-11 | 🔵 | Amistad sin límite de solicitudes ni rate-limit propio | ✅ **Corregido** | `routes/friends.js` (`friendLimiter` + tope 30 + expiración 30 d) | R2-11 ×3 (API) |
| R2-12 | 🔵 | `presence:set` sin validar (estado arbitrario, 800 KB) | ✅ **Corregido** | `socket.js` (whitelist + longitud máx.) | R2-12 (socket) |
| R2-13 | 🔵 | Invites sin expiración, tope de usos ni revocación | ✅ **Corregido** | `routes/servers.js`, `routes/invites.js` (nuevo) | R2-13 (API) |
| R2-14 | ℹ️ | Menores observados (sin explotación directa) | 📄 **Documentado** | sin acción — discriminator ya usa `crypto.randomInt` (ver § Trade-offs) | — |

¹ con un trade-off documentado (§ Trade-offs: `/uploads` sigue sin auth).

---

## Correcciones en detalle

### R2-1 🟠 Sistema de permisos no expresivo — deny + overwrites por canal
**Antes:** el permiso efectivo era `@everyone OR roles` (solo OR). Un rol con `permissions: {}` no quitaba nada: no se podía silenciar/restringir a nadie; `MUTE_MEMBERS`/`BAN_MEMBERS` existían en el bitmask pero eran inertes.
**Ahora:**
- Esquema (`db.js`): tablas `channel_overwrites` (allow/deny como bitmask INTEGER, `UNIQUE(channel_id,target_type,target_id)`) y `server_bans`; columna `channel_members.joined_at`.
- `lib/membership.js`: `computePermissions(serverId, userId, channelId)` evalúa en capas `@everyone → roles (deny antes que allow) → overwrites de rol → overwrites de miembro (deny gana)`. El **owner retorna `ADMINISTRATOR_ALL`** (bypass deliberado, igual que Discord — ver Trade-offs).
- Aplicación: lectura de canales (`canReadChannelRow` exige `VIEW_CHANNEL`), envío de mensajes (`SEND_MESSAGES` **con los overwrites del canal**), historial, pins, reacciones. `GET /servers/:id` filtra los canales sin `VIEW_CHANNEL` (una categoría oculta oculta a sus hijos) y expone `isOwner`.
- API de overwrites: `PUT/DELETE /api/channels/:id/permissions/:targetId` (`MANAGE_ROLES`; allow/deny como arrays de **nombres**; allow+deny vacíos = borrar la fila; 400 con nombre de permiso desconocido o target inexistente).
- **Tiempo real:** `socket.js` comprueba `VIEW_CHANNEL` en `canAccessChannel` (subscribe/typing/voice:join) y se añadió `enforceChannelAccess(io)`: al cambiar overwrites, los sockets ya unidos a la sala del canal **son expulsados de la sala** si pierden acceso (si no, seguirían recepcionando `message:new`). El evento `channel:overwrites` hace que el cliente recargue la lista de canales.
**Verificación (R2-1):** miembro sin `MANAGE_ROLES` PUT → 403; owner niega `VIEW_CHANNEL` a m → el canal **desaparece** de `GET /servers/:id` y los mensajes dan 403 (para m) mientras el owner lee 200; permiso fantasma → 400; al borrar el overwrite → visible de nuevo. En socket: con b **sin desuscribirse**, tras el deny el relay se corta (el servidor lo expulsó de la sala) y al quitar el overwrite vuelve a recibir.

### R2-2 🟠 `replyTo` sin validar + mensajes en canales de voz
**Antes:** `replyTo` se insertaba tal cual → FK rota = **500**; replies cross-canal aceptados (hilos corruptos + fuga de existencia de mensajes); mensajes de texto aceptados en canales de voz.
**Ahora (`routes/messages.js`):** `replyTo` debe existir, **ser del mismo canal** y `deleted=0` → si no, **400** (nunca 500). `POST` mensaje en canal `voice`/`category` → **400** «Este canal no admite mensajes».
**Verificación (R2-2):** reply válido → 201; inexistente → 400 (antes 500); de otro canal → 400; a mensaje borrado (soft-delete) → 400; mensaje en voz/categoría → 400.

### R2-3 🟠 Group DM sin consentimiento, sin aviso y sin salida
**Antes:** hasta 50 destinatarios por ids numéricos, sin relación alguna; sin evento de aviso; sin forma de salir.
**Ahora (`routes/channels.js`):**
- `POST /channels/group-dm` exige **amistad aceptada con TODOS los destinatarios** → 403 si falta alguna (los DMs 1:1 NO la exigen, como Discord).
- Crear DM/grupo emite **`channel:added`** a todos los miembros (la UI lo muestra al instante).
- `DELETE /channels/:id/members/me` (leave): el último miembro **borra el canal**; si sale el owner, la propiedad pasa al miembro **más antiguo** (`ORDER BY COALESCE(joined_at,0), user_id`).
- `DELETE /channels/:id/members/:userId`: el owner del group DM puede quitar miembros.
**Verificación (R2-3/R2-4):** grupo sin amistad → 403; tras aceptar → 201; `channel:added` llega al miembro en <1 s (test socket); salir del DM transfiere owner (`newOwnerId`); último miembro → `deleted:true` + 404 posterior.

### R2-4 🟡 Group DMs huérfanos al borrar cuenta
**Antes:** `DELETE /users/me` ponía `owner_id=NULL` en todos los canales poseídos → el group DM sobrevivía **para siempre**, imposible de borrar (el check comparaba con NULL).
**Ahora (`routes/users.js`):** el borrado de cuenta acepta `transfers: { servers: {<serverId>: <userId>}, channels: {<channelId>: <userId>} }`, **validados antes de mutar** (400 si el heredero no es miembro/válido):
- Servidor propio **sin** transferencia → se **borra en cascada** (con archivos en disco, `lib/cleanup.js`): sin heredero automático.
- Group DM propio **sin** transferencia → se borra, o (si tiene otros miembros) pasa al miembro más antiguo; los 1:1 se eliminan.
**Verificación:** flujo completo del test de borrado de cuenta (servidor transferido sobrevive con mensajes; servidor huérfano se elimina en cascada; 0 filas huérfanas) + R2-3/R2-4.

### R2-5 🟡 Jerarquía de canales corruptible
**Antes:** `parentId` sin validar: canal de texto «dentro» de un DM, anidado en canal de otro servidor, o FK inexistente → **500**.
**Ahora (`routes/channels.js`):** en `POST` y `PATCH`, `parentId` debe existir, ser `type="category"`, **del mismo servidor** y no ser el propio canal → 400 en cualquier otro caso (incluido el caso que antes reventaba la FK).
**Verificación (R2-5):** bajo categoría del mismo servidor → 201; bajo canal de texto → 400; inexistente → 400; de otro servidor → 400; PATCH a sí mismo → 400; PATCH a categoría → 200; PATCH a `null` → 200 (desanidar).

### R2-6 🟡 El cliente elegía el modo criptográfico (`enc`)
**Antes:** el flag `enc` del cliente se guardaba tal cual: `enc:"e2e"` sobre texto plano en canal de servidor (falsa privacidad + UI ilegible).
**Ahora (`routes/messages.js`):** `enc` se **deriva del tipo de canal**: `dm`/`group_dm` honran `e2e`+nonce del cliente; los canales de servidor **fuerzan `"server"`** (el cifrado at-rest por canal de la ronda 1 se aplica siempre). El campo `enc` queda expuesto en `serializeMessage` para auditoría.
**Verificación (R2-6):** mensaje con `enc:"e2e"` en canal de servidor se devuelve como `enc:"server"`; en DM se honra `enc:"e2e"` con su nonce.

### R2-7 🟡 Adjuntos huérfanos
**Antes:** el borrado de mensaje era soft y **no liberaba el archivo**; su URL estática (sin auth) seguía sirviéndolo a cualquiera.
**Ahora:**
- `DELETE /messages/:id` borra las filas de `attachments` **y hace `unlink` de cada archivo** en disco.
- `lib/cleanup.js`: `deleteServerWithFiles`/`deleteChannelWithFiles` eliminan también los archivos del servidor/canal (usados en R2-4/R2-9).
- **Job de purga** `purgeOrphanUploads()`: al arrancar y cada 6 h, borra archivos en `/uploads/files` sin fila `attachments` referenciante y con mtime > 1 h (el margen evita borrar uploads en vuelo).
**Verificación (R2-7):** huérfano con mtime de hace 2 h → purgado; archivo reciente → conservado.
**Trade-off:** `/uploads` sigue sin requireAuth (ver § Trade-offs).

### R2-8 🟡 Herencia de ownership sin control
**Antes:** al borrar la cuenta, el servidor caía en «el miembro más antiguo» **sin pedirle nada** (y `joined_at` ni siquiera se rellenaba de forma fiable).
**Ahora:** la herencia automática **desaparece**: o se declara en `transfers.servers` al borrar la cuenta (R2-4), o el servidor se borra. La única herencia automática restante es el group DM sin transfer (al miembro más antiguo, porque no tiene sentido matar un grupo con miembros activos) — documentado. Se added `joined_at` en `channel_members`/`server_members` para ordenar de forma determinista.
**Verificación (R2-8/R2-9):** `joined_at` presente y > 0 en membresías nuevas; transferencia explícita owner→miembro (`POST /servers/:id/transfer`) → `ownerId` cambia y el viejo owner pierde el rol de owner; sin transfer, el servidor se borra.

### R2-9 🔵 Moderación y ciclo de vida — los 6 endpoints ausentes implementados
**Ahora (`routes/servers.js` + `routes/channels.js` + `lib/cleanup.js`):**
| Capacidad | Endpoint | Reglas |
|---|---|---|
| Kick | `DELETE /servers/:id/members/:userId` | `KICK_MEMBERS`; no sobre el owner; evento `member-kicked` |
| Ban | `POST /servers/:id/ban {userId, reason?}` | `BAN_MEMBERS`; no owner; tabla `server_bans`; **join por invite pasa el check → 403** |
| Unban | `DELETE /servers/:id/bans/:userId` | `BAN_MEMBERS`; el usuario puede resucitar por invite |
| Leave | `POST /servers/:id/leave` | miembro normal; owner con otros miembros → 400 (debe transferir o borrar) |
| Borrar servidor | `DELETE /servers/:id` | solo owner; cascade SQL + **archivos en disco** |
| Roles | `PATCH/DELETE /servers/:id/roles/:rid` | `MANAGE_ROLES`; `@everyone` no se borra; roles inválidos → 400 |
| Transferir | `POST /servers/:id/transfer {userId}` | solo owner; heir debe ser miembro; evento `server:ownership` |
**Cliente:** `MemberList.jsx` muestra 👢 (kick) y 🔨 (ban) al hover según bits `KICK`/`BAN` (BigInt); `api.js` con 14 métodos nuevos; store con handlers `channel:added/removed`, `server:deleted`, `server:ownership`, `member-kicked/banned`, `channel:overwrites`. Bundle reconstruido (`index-Dg9lW3EG.js`).
**Verificación (R2-9):** los 13 asserts del test cubren permisos (403 sin permiso), protección del owner (no auto-kick, no ban del owner, no borrar `@everyone`), ciclo completo kick→rejoin→ban→join 403→unban→rejoin→transfer→leave→delete→404.

### R2-10 🔵 Comodines SQL en búsqueda
**Antes:** `username LIKE %q%` sin escapar: `_` casaba con cualquier carácter y `%` con todo → búsqueda universal.
**Ahora (`routes/users.js`):** `escapeLike()` escapa `\`, `%` y `_`; la consulta usa `ESCAPE '\'` y `COLLATE NOCASE`.
**Verificación (R2-10):** `e1_<ts>_lit` se encuentra con la query `_<ts>_lit`; `e2_<ts>Zlit` (que el comodín `_` habría casado) NO aparece; `100%` solo devuelve usernames con `100%` literal.

### R2-11 🔵 Amistad sin límites
**Ahora (`routes/friends.js`):**
- `friendLimiter`: **20 solicitudes / 15 min por `IP:userId`** (clave compuesta: el rate-limit global por IP no basta y la IP sola castigaría a varios usuarios detrás de un NAT).
- **Tope de 30 pendientes salientes** (`MAX_OUTGOING_PENDING`) → 429 «Tienes demasiadas solicitudes pendientes».
- **Expiración perezosa**: las solicitudes pendientes de hace > 30 días se eliminan al listar/envidar.
**Verificación (R2-11 ×3):** 21ª solicitud → 429; con 30 pendings seedeados, la 31ª → 429 por tope; pendiente de 31 días desaparece de la lista.

### R2-12 🔵 `presence:set` sin validar
**Antes:** cualquier string se guardaba en `users.status` (UI de presencia rota) y `custom_status` aceptaba ~800 KB.
**Ahora (`socket.js`):** whitelist `online|idle|dnd|invisible|offline`; `customStatus` ≤ 128 caracteres; los campos inválidos se **ignoran en silencio** (no hay evento de error que explote el cliente); el broadcast `user:updated` solo sale si algo cambió.
**Verificación (R2-12):** `status:"banana"` + customStatus de 200 chars → ignorados (sigue `online`); `status:"dnd"` + `"r2 ok"` → aplicados (verificado vía `GET /users/me`).

### R2-13 🔵 Invites sin expiración, tope de usos ni revocación
**Ahora:**
- `POST /servers/:id/invite` acepta `maxUses` (1-1000; 0 = ilimitado) y `maxAgeSeconds` (1 s - 30 días); **TTL por defecto 7 días** (`INVITE_DEFAULT_TTL_MS`).
- `join/:code` devuelve **410** si expiró o agotó usos, y **403** si el usuario está baneado (R2-9).
- **Nuevo `routes/invites.js`:** `DELETE /api/invites/:code` — solo el creador o quien tenga `MANAGE_SERVER` en ese servidor → 200; ajeno → 403; tras revocar, join → 404.
**Verificación (R2-13):** invite con `maxAgeSeconds:1` + 1,4 s → join 410; invite por defecto expira en ~7 días; revocación por ajeno 403 / por creador 200 / join posterior 404.

### R2-14 ℹ️ Informativo — sin acción
Los menores del hallazgo (discriminator, formato de clave E2E…) ya fueron cubiertos en la ronda 1 (#13/#18). El discriminator se genera con `crypto.randomInt` (verificado en R1-13 de la ronda anterior). Se documenta como cierre informativo.

### Ítem 8 (deuda de la ronda 1) — migración del histórico legacy
La corrección #13 de la ronda 1 dejó «deuda de migración» (mensajes históricos cifrados con la clave global). Añadido `migrateLegacyMessages()` (`lib/cleanup.js`): **idempotente**, límite 5000 filas por pasada, se ejecuta al arrancar (re-cifra con `encryptForChannel` lo que solo descifra con la clave legacy). En el arranque con código R2 migró **34 mensajes reales**. Además, el 409 de registro ahora distingue `field: "username" | "email"` (mitiga la enumeración del trade-off #12 sin romper la UX).
**Verificación:** test Ítem8 (inserta mensaje legacy con `encryptLegacy` → `migrateLegacyMessages()` → descifra con clave por canal) + test 409 diferenciado.

---

## Trade-offs documentados

1. **`/uploads` servido sin autenticación.** Las etiquetas `<img>`/`<video>` del navegador **no envían el header `Authorization`**, así que exigir `requireAuth` rompería todas las imágenes del chat. Las URLs son adivinables (timestamp+random, sin firma). **Mitigaciones aplicadas:** el adjunto se borra del disco con el mensaje (R2-7), purga de huérfanos cada 6 h, y el contenido nunca es secreto por sí mismo (son archivos subidos por usuarios a canales que sus miembros ya podían ver). Aceptable para una app LAN de clon; en producción se serviría desde un bucket con URLs firmadas.
2. **Owner con bypass de permisos.** `computePermissions` devuelve `ADMINISTRATOR_ALL` para el owner (igual que Discord): un deny en `@everyone` no puede bloquear al owner. Deliberado: si el owner se bloqueara a sí mismo, el servidor sería irrecuperable por API.
3. **Rate-limiters en memoria.** Buckets por proceso: un reinicio los limpia (así lo aprovechan los tests) y con múltiples instancias cada una lleva las suyas. Adecuado para la arquitectura actual (instancia única en LAN); en multi-instancia iría a Redis.
4. **Herencia automática residual en group DMs.** Al borrar la cuenta sin `transfers.channels`, el group DM pasa al miembro más antiguo en vez de borrarse (un grupo con conversación activa pierde menos que un borrado); los servidores **no** tienen esta excepción (se borran).
5. **Entropía de códigos de invite.** `crypto.randomBytes(6)` → 48 bits, filtrados a ≤8 alfanuméricos. Con TTL por defecto (7 días), expiración configurable y revocación (R2-13), la ventana de exposición es limitada; para invites públicos de larga vida se recomienda `maxAgeSeconds`/`maxUses` explícitos.

---

## Verificación empírica (2026-12-17, sesión vespertina)

| Suite | Resultado | Cobertura nueva |
|---|---|---|
| `test-api.mjs` | ✅ **73 OK / 0 fallos** | +15 asserts R2 (overwrites, replyTo, parentId, enc, joined_at, group-dm/leave, moderación completa, escape LIKE, limiter/tope/expiración amistad, invites TTL/revocación, 409 field, purga, migración legacy) |
| `test-e2e.mjs` | ✅ OK | sin cambios (E2E de DM intacto tras R2-6) |
| `test-socket.mjs` | ✅ **10 OK / 0 fallos** | +3 (expulsión de sala en deny VIEW_CHANNEL con restauración, `channel:added` en group-dm, `presence:set` validado) |
| `test-voice.mjs` | ✅ 4 OK / 0 fallos | — |
| `test-friends.mjs` | ✅ 12 OK / 0 fallos | — |
| `test-browser.mjs` | ✅ **27 OK / 0 fallos** | Chromium/Playwright real: vídeo+pantalla en vivo, chat con imágenes, crear/renombrar/borrar canales en tiempo real, borrado de cuenta, 0 violaciones CSP, **0 errores 401** en toda la sesión, 0 errores JS |
| `npm audit` | ✅ 0 vulnerabilidades | server y client |

Servidor en ejecución con el código R2 en `https://10.0.218.5:4000` (migración legacy ejecutada sobre la DB real, purga de huérfanos activa). Todos los archivos modificados pasan `node --check`.

**Archivos tocados en esta ronda:** `server/db.js`, `server/lib/permissions.js`, `server/lib/membership.js`, `server/lib/crypto.js`, `server/lib/cleanup.js` (nuevo), `server/routes/{messages,channels,servers,users,friends,auth}.js`, `server/routes/invites.js` (nuevo), `server/socket.js`, `server/index.js`, `client/src/lib/api.js`, `client/src/store/store.js`, `client/src/components/MemberList.jsx`, `client/src/styles/app.css`, `server/test-api.mjs`, `server/test-socket.mjs`.