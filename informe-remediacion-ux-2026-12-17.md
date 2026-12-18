# Informe de Remediación — Ronda UX/UI (2026-12-17)
**Fecha:** 2026-12-17 · **Origen:** bugs reportados por el usuario + mejoras de interfaz · **Estado:** ✅ **5/5 resueltos e implementados, verificados en navegador real**

Cada corrección se diagnosticó primero con un script reproducible en **Chromium/Playwright real** (`server/test-ux-repro.mjs`, iteraciones v1→v7) y se verifies con la nueva suite permanente **`server/test-ux.mjs`** (`npm run test:ux`, **16/16 OK**) más la verificación de no-regresión completa (API 73/73, navegador 27/27, E2E/socket/voz/amigos OK). El informe original del pentest NO se modificó.

## Resumen ejecutivo

| # | Hallazgo / petición | Estado | Corrección | Prueba |
|---|---------------------|--------|------------|--------|
| UX-1 | Mensajes **duplicados** en servidores (el emisor los ve 2 veces) | ✅ **Corregido** | `store.js` (`appendMessageUnique`) | UX-1 (A y B, store+DOM) |
| UX-2 | **MD rotos**: al pulsar Enter no se enviaba nunca el mensaje | ✅ **Corregido** | `e2e.js` (base64url + deriveBits X25519) + `store.js` (`syncDeviceKey`, meta DM siempre fresca) | UX-3 (ida y vuelta, texto claro exacto) |
| UX-3 | Placeholder del MD mostraba **tu propio** username | ✅ **Corregido** | `MessageInput.jsx` (username del peer / nombre del grupo) | UX-3 |
| UX-4 | Falta **pantalla completa** para vídeo/pantalla compartida | ✅ **Implementado** | `VideoStage.jsx` (botón ⛶ + doble clic por tile) + `app.css` | UX-4 |
| UX-5 | Interfaz **no redimensionable** (el cuadro de mensajes se satura) | ✅ **Implementado** | `AppLayout.jsx` (splitters arrastrables + persistencia) + `app.css` | UX-2 (arrastrar + recarga) |

---

## Correcciones en detalle

### UX-1 🟠 Mensajes duplicados en servidores
**Antes:** `sendMessage`/`sendFiles` (store.js) añadían al historial la respuesta HTTP del POST **sin comprobar** si el evento socket `message:new` (que sí deduplica por id) ya la había añadido. Como el echo del emisor suele llegar **antes** que la respuesta HTTP, el emisor veía su mensaje **dos veces** hasta recargar.
**Ahora:** helper `appendMessageUnique(set, get, channelId, msg)` — si ya existe un mensaje con el mismo `id` en el canal, no se añade. Se usa en `sendMessage` y `sendFiles`; el handler `message:new` mantenía ya su propia comprobación.
**Verificación (UX-1):** A envía `DEDUP_<ts>` en #general con teclado real → A lo ve **1 sola vez** (store y DOM) y B lo recibe **1 sola vez** tras 3 s (ventana en la que compiten socket y HTTP).

### UX-2 🔴 Mensajes directos (MD) totalmente rotos — triple causa raíz
El síntoma original era engañoso: al pulsar Enter (incluso con teclado real) **no se disparaba ningún POST**, sin toast visible ni error en consola. La instrumentación (`window.__disclone` + hooks sobre las acciones del store) destapó una cadena de **tres** bugs:

1. **`b64decode` rechazaba claves base64url.** El servidor genera claves de respaldo con libsodium (`sodium.to_base64` → base64url **sin padding**, con `-`/`_`); `atob` a secas lanzaba `InvalidCharacterError: The string to be decoded is not correctly encoded` → `encryptDm` moría **antes** del fetch (de ahí el "silencio": ni POST ni toast porque la excepción se tragaba antes de cualquier feedback). Los usuarios registrados **vía API** (sin `publicKey` del cliente) tienen siempre esta clave en la DB.
   **Fix:** `b64decode` normaliza base64url→base64 y completa el padding antes de `atob` (acepta ambos formatos, con y sin `=`).
2. **`deriveBits` con el algoritmo equivocado en Chromium 160.** `crypto.subtle.deriveBits({name:"ECDH"}, claveX25519, 256)` lanza `InvalidAccessError: key.algorithm does not match that of operation` en Chromium ≥133 (verificado empíricamente en el navegador embebido: `{name:"X25519"}` sí funciona; `{name:"ECDH"}` no).
   **Fix:** `deriveBitsCompat` prueba `{name:"ECDH"}` y reintenta con `{name:"X25519"}` solo ante `InvalidAccessError`/`NotSupportedError` (compatible con todos los motores).
3. **La clave del navegador nunca se sincronizaba con la del servidor.** `ensureDeviceKey()` genera un par X25519 en el navegador, pero **solo `register()` lo subía**; `login()`/`bootstrap()` no lo hacían. Con una clave distinta en la DB (la libsodium generada al registrarse por API), cada peer calculaba el secreto ECDH con una clave pública que **no correspondía** a la privada del otro → secretos distintos → `🔒 [no se pudo descifrar]` en todos los MD (aunque el cifrado "funcionara").
   **Fix:** nueva acción `syncDeviceKey(knownUser)` en el store — en cada `login()` y en cada arranque con sesión restaurada compara la clave del dispositivo con la que tiene el servidor (`GET /users/me`) y si difiere la actualiza (`PUT /users/me/key`, endpoint ya existente y validado). Además, `selectChannel` **refresca siempre el meta de los canales DM** (clave del peer siempre fresca; una clave cacheada podía quedar obsoleta si el peer rotaba clave o entraba desde otro dispositivo).

**Verificación (UX-3):** A abre el MD con B y escribe `SECRETO_<ts>` con teclado real + Enter → A lo ve 1 vez en claro; **B lo recibe DESCIFRADO** (texto claro exacto, 1 vez); B responde `RESPUESTA_<ts>` → A lo recibe descifrado (1 vez). Prueba de extremo a extremo en dos navegadores reales.

### UX-3 🟡 Placeholder del MD saludaba al usuario equivocado
**Antes:** `Mensaje a @${user?.username}` — el input de un MD con Bruno decía "Mensaje a @tú".
**Ahora:** en DM 1:1 muestra el username del **peer** (`channelMeta.members` excluyendo al usuario actual; cae a "usuario" si aún no cargó), y en grupos el **nombre del grupo**.
**Verificación (UX-3):** placeholder === `Mensaje a @uxb_<ts>` (y no contiene el username propio).

### UX-4 🟡 Pantalla completa para vídeo / pantalla compartida
**Antes:** los tiles de vídeo no tenían ninguna forma de verse a pantalla completa.
**Ahora (`VideoStage.jsx` + `app.css`):**
- Botón **⛶** por tile (visible al hover; siempre visible en pantalla completa) y **doble clic** sobre el tile como atajo.
- `requestFullscreen()` sobre el **propio tile** (no sobre el `<video>`): la etiqueta y los controles siguen visibles y el `<audio>` dedicado sigue sonando.
- En pantalla completa el vídeo usa `object-fit: contain` (**sin recorte**): la pantalla compartida se ve entera; al salir (botón 🗙 o Esc en navegadores con UI de fullscreen) vuelve al layout de rejilla.
- Estado `fullscreenchange` sincronizado con clase `.fullscreen` (el botón cambia a 🗙).
**Verificación (UX-4):** A enciende la cámara → B ve el tile en vivo → clic en ⛶ → `document.fullscreenElement` es el tile → se sale con 🗙. (En headless, Esc no se procesa como en un navegador con UI — el fallback 🗙 queda probado; en navegador real Esc funciona de forma nativa.) El mismo componente/paths aplica a los tiles 🖥️ de pantalla compartida.

### UX-5 🟡 Interfaz redimensionable (el cuadro de mensajes se satura)
**Antes:** sidebar (240 px) y lista de miembros (240 px) con ancho **fijo**; a ventanas concretas el chat se comprimía y el input de mensajes se saturaba.
**Ahora (`AppLayout.jsx` + `app.css`):**
- **Splitters arrastrables** (pointer events, `setPointerCapture`) entre la sidebar y el chat, y entre el chat y la lista de miembros; cursor `col-resize` y feedback visual al hover.
- Rangos sensatos **180–480 px** por panel; el chat absorbe el espacio restante (`min-width: 0`).
- Anchuras **persistidas en localStorage** (`disclone:ui:sidebarW`, `disclone:ui:memberW`) — sobreviven a recargas y sesiones nuevas; se validan al restaurar (rango numérico).
**Verificación (UX-2):** arrastre real con ratón virtual → sidebar 240→328 px; 2º splitter → miembros 240→328 px; valores en localStorage; **tras recargar la página** los anchos persisten (328/328 px).

---

## Herramientas y no-regresión

- **Nueva suite permanente:** `server/test-ux.mjs` (`npm run test:ux`) — 16 asserts en 2 navegadores reales (login por UI, teclado real, ratón virtual): dedup A/B, splitters+persistencia+recarga, MD E2E ida/yuelta con texto claro exacto, placeholder, pantalla completa, y **cero `pageerror`** en toda la sesión.
- **Hook de depuración:** `window.__disclone = useStore` (store.js) — inspección del estado del store desde pruebas/consola; inofensivo en producción y usado por la suite (`waitServerLoaded`, comprobación de voz).
- **Diagnóstico:** `server/test-ux-repro.mjs` (iteraciones v1–v7) — el v5 (hooks sobre `sendMessage`/`sendFiles`) reveló el `InvalidCharacterError` de `atob`; el v7 descartó el join de voz post-reload.
- **Baseline completo tras los cambios (servidor reiniciado):** API **73/73** · E2E ✓ · socket ✓ · voz ✓ · amigos ✓ · navegador **27/27** (incluye "se sirve el build nuevo" y cero 401/errores JS) · UX **16/16**. `npm audit` 0/0 (sin cambios de dependencias).

## Trade-offs y notas

- **Clave E2E por usuario (no por dispositivo):** el esquema actual guarda UNA clave pública por usuario; `syncDeviceKey` deja siempre la del **último dispositivo que inicia sesión**. Con dos dispositivos a la vez, el MD entre ambos dependerá de cuál clave esté en la DB (limitación de diseño preexistente — un sistema multi-dispositivo real requeriría claves por dispositivo + sobre sellos por destinatario, como Discord/Signal).
- **Mensajes E2E ya almacenados** con claves viejas (la libsodium del servidor) no recoverables desde el navegador: el descifrado de históricos antiguos puede mostrar `🔒 [no se pudo descifrar]`; los mensajes nuevos cifran con claves sincronizadas.
- **Clic en el mismo canal de voz = salir de él** (toggle tipo Discord): el helper de la suite es idempotente para no toggle-arse a sí mismo; comportamiento de app correcto, verificado en UX-4 (la voz sobrevive a la navegación entre vistas; solo un reload la corta).
- El servidor **no** se modificó en esta ronda (todo cliente); no requiere migración.