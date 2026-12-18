# Informe de remediación QA — Disclone

**Fecha:** 18-dic-2026 · **Alcance:** todos los hallazgos de `/home/debian/informe_qa_disclone.md` (informe QA del 18-dic-2026) — bugs B1–B11, accesibilidad A1–A5 y propuestas P2-10..13. Las ideas de producto P3 (14–17) quedan aplazadas con justificación (§6).
**Servicio:** https://10.0.218.5:4000 (TLS autofirmado) · **Build final:** `index-BKxakmHB.js`
**Veredicto:** ✅ **los 21 ítems del alcance están corregidos y verificados en navegador real** (181+ checks, 0 fallos, 0 pageerrors). Incluye además el bug de DM-tras-reload reportado por usuario ese mismo día (§4).

> Los informes de los evaluadores (`informe_qa_disclone.md`, `informe-pentest-2026-12-17.md`) **no se han editado**: este documento es independiente.

---

## 1. Tabla resumen

| # | Hallazgo (QA) | Severidad | Estado | Verificación |
|---|---|---|---|---|
| B1 | Pin: crash JS + función invisible | 🔴 Alta | ✅ Corregido | 7 checks browser |
| B2 | Sin rate limiting en login | 🟠 Media | ✅ Corregido | API (429 al 6.º fallo) |
| B3 | IDOR: no-miembro creaba invites | 🟠 Media | ✅ Corregido | API 403 mensaje exacto |
| B4 | Límite upload inconsistente (25 MB vs 5 MB real) | 🟠 Media | ✅ Corregido | API en vivo (6 MB/26 MB) |
| B5 | Join-link pierde intención tras registro | 🟠 Media | ✅ Corregido | Browser E2E (registro→join) |
| B6 | Duplicación EN en modal de unión | 🟠 Media | ✅ Corregido | Browser (texto renderizado) |
| B7 | Jerga Zod filtrada + errores ES en UI EN | 🟠 Media | ✅ Corregido | API + browser EN |
| B8 | Contraseña de solo espacios aceptada | 🟠 Media | ✅ Corregido | API 400 |
| B9 | Códigos invite de 7 u 8 chars, ambiguos | 🟠 Media | ✅ Corregido | API (12 códigos) |
| B10 | `<html lang="es">` fijo | 🟡 Baja | ✅ Corregido | Browser (es→en) |
| B11 | `/uploads/*` inexistentes → 200 | 🟡 Baja | ✅ Corregido | API 404 JSON |
| A1 | Labels sin asociar programáticamente | ♿ | ✅ Corregido | Browser + código |
| A2 | Sin landmarks semánticos | ♿ | ✅ Corregido | Browser (5 landmarks) |
| A3 | Sin `aria-live` | ♿ | ✅ Corregido | Browser |
| A4 | Modales sin `aria-labelledby` | ♿ | ✅ Corregido | Browser (genérico) |
| A5 | Sin skip-link | ♿ | ✅ Corregido | Browser (focus visible) |
| P2-10 | Drawer móvil no se abre al tocar servidor | UX | ✅ Corregido | Browser 390×844 |
| P2-11 | Botón eliminar cuenta siempre clicable | UX | ✅ Corregido | Browser (3 estados) |
| P2-12 | Sin indicador E2E en cabecera del DM | UX | ✅ Corregido | Browser (🔐 badge) |
| P2-13 | Controles de voz sin aria-label | ♿/UX | ✅ Corregido | Browser (4 botones) |
| DM | Bug DM-tras-reload (reportado por usuario) | 🔴 Alta | ✅ Corregido | 6/6 (verify-dm-fix2) |

---

## 2. Correcciones de bugs

### B1 — Pin de mensajes (el bug de severidad alta) 🔴
**Problema:** al fijar, el servidor emitía `message:update` con payload **parcial** (`{id, channelId, pinned}`) mientras el handler del cliente destructura `{message}` → `TypeError` y la UI no se enteraba. Además no había indicador de fijado ni panel de fijados (el endpoint `GET /channels/:id/pins` existía sin usarse).

**Corrección (raíz + UI completa):**
- **Servidor** (`server/routes/messages.js:303-332`): el endpoint de pin vuelve a leer la fila actualizada y emite el mensaje **COMPLETO** (`{message: serializeMessage(row, req.user.id)}`) — mismo formato que la edición. El endpoint sigue siendo toggle.
- **Cliente** (`client/src/store/store.js`):
  - Guarda defensiva en `message:update` (`if (!message || message.id == null || message.channelId == null) return;`) — un payload incompleto ya no puede lanzar TypeError.
  - Estado `pins` (channelId→lista), `loadPins()` (precarga al seleccionar canal), `jumpToMessage()` (cambia de canal si hace falta, scroll al anclaje `#msg-{id}` y resaltado breve).
  - `patchMessage()` **descifra** los `message:update` de canales E2E: antes, fijar/editar un mensaje de DM pisaba el histórico con ciphertext.
  - La caché de fijados se sincroniza en vivo vía `message:update` (pin/unpin desde cualquier cliente).
- **UI:** indicador `📌 Mensaje fijado` en los mensajes fijados (`Message.jsx`, `PinnedFlag`); botón 📌 con contador en la cabecera del chat (`ChatArea.jsx`); modal **«Mensajes fijados»** nuevo (`PinnedMessagesModal` en `ModalHost.jsx`) con listado, «Ir al mensaje» y «Quitar de fijados». Los pins de DM se muestran **descifrados** en el panel.

**Verificación (browser real):** pin → aparece 📌 y contador=1; panel lista el mensaje; «Ir al mensaje» salta al anclaje; unpin desde el panel lo quita; **pin en vivo desde otro cliente llega sin recarga** (ejercita el payload completo — el escenario exacto del crash); pin de DM visible en claro en el panel. **7/7 ✅**

### B2 — Rate limiting del login 🟠
**Corrección** (`server/routes/auth.js`): `loginFailLimiter` — **5 intentos fallidos/minuto por IP+email** (`skipSuccessfulRequests: true`, ventana 60 s). Los logins correctos no cuentan; el `authLimiter` global (50/15 min) se mantiene como red de seguridad.

**Verificación:** 6.º intento fallido → **429** `"Demasiados intentos fallidos, espera un minuto"`. **2/2 ✅**
*Nota de comportamiento:* con ventana fija, un login **correcto** dentro del mismo minuto tras 5 fallos también recibe 429 (comportamiento estándar de express-rate-limit; el usuario espera ≤60 s). Documentado, no es un defecto.

### B3 — IDOR en creación de invites 🟠
**Corrección:** `userCan` (`server/lib/membership.js`) exige ahora membresía real (el owner queda exento) — la causa raíz era que `computePermissions` aplicaba el baseline `CREATE_INVITE` a no miembros. La ruta `POST /servers/:id/invite` (`servers.js:243`) comprueba `isMember` **primero**, para que el no-miembro reciba el mensaje claro en vez del genérico de permiso.

**Verificación:** no-miembro → **403** `"Sin acceso: no eres miembro de este servidor"`. **1/1 ✅**

### B4 — Límite de upload inconsistente 🟠
**Corrección** (`server/lib/upload.js`): `multerErrorHandlerFor(sizeLabel)` genera el error con el límite **real** de cada multer: avatar → «5 MB» (límite real 5 MB), mensajes → «25 MB» (límite real 25 MB). Cableado en `index.js` (avatar con `multerErrorHandlerFor("5 MB")`).

**Verificación en vivo:** avatar 6 MB → 400 «…límite de **5 MB**»; adjunto 6 MB en mensaje → **aceptado**; adjunto 26 MB → 400 «…límite de **25 MB**». **3/3 ✅**

### B5 — Join-link pierde la intención tras el registro 🟠
**Estado al iniciar la ronda:** la captura del código en sessionStorage (`/join/CODE` → `disclone:pendingJoin`) y el auto-join **ya existían**, pero la verificación E2E destapó el hueco real: **`register()` nunca llamaba a `maybeAutoJoin()`** (solo `login()`), así que quien se registraba desde un invite-link entraba a la app sin unirse.

**Corrección** (`client/src/store/store.js`, `register()`): añade `syncDeviceKey()` + `maybeAutoJoin()` tras autenticar, espejando `login()`.

**Verificación E2E (browser):** contexto nuevo sin sesión → `/join/CODE` captura el código → registro desde la propia página → **el usuario aparece en miembros del servidor y la UI selecciona el servidor**. **4/4 ✅**

### B6 — Duplicación EN en el modal de unión 🟠
**Estado al iniciar la ronda:** se daba por corregido, pero la verificación del **texto renderizado** destapó que `joinHelp3` EN seguía siendo `" not the username nor the server name."` — concatenado tras el fragmento EN « it's not the username» volvía a duplicarse.

**Corrección** (`client/src/lib/i18n.js`): `joinHelp3` EN → `" nor the server name."` (refleja la estructura ES «…ni el nombre del servidor.»).

**Verificación (browser, UI EN):** el modal renderiza «It's 8 characters — it's not the username nor the server name.» — **1×** «not the username», sin duplicación. **1/1 ✅**

### B7 — Errores de validación técnicos 🟠
**Corrección en dos capas:**
- **Servidor:** los esquemas Zod de auth llevan mensajes de negocio en español; `registerError()` (`auth.js:46`) traduce cualquier jerga técnica residual («Expected…», «Too small…») a «Datos inválidos: revisa el formulario».
- **Cliente (UI EN):** mapa `SERVER_ERRORS_EN` (~100 cadenas de error de negocio) + `tServerError()` en `i18n.js` (lee `LANG_KEY`); se aplica centralmente en la ruta de error de `api.js request()`. Lo desconocido se deja tal cual (español legible antes que blanco o jerga).

**Verificación:** registro inválido → 400 «Datos inválidos: revisa el formulario» (sin jerga Zod); **UI en EN + contraseña errónea → «Invalid credentials»**. **2/2 ✅**

### B8 — Contraseña de solo espacios 🟠
**Corrección** (`auth.js:30`): refine `/\S/` → «La contraseña no puede contener solo espacios». 8 espacios ya no se aceptan. **1/1 ✅** (400 con mensaje exacto).

### B9 — Códigos de invite 🟠
**Corrección** (`servers.js:231-253`): alfabeto sin ambiguos (`ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz`, sin 0/O/1/l/I), generación con **muestreo por rechazo** (sin sesgo módulo) y bucle anti-colisión. **Siempre 8 caracteres.**

**Verificación:** 12 códigos consecutivos → todos matchean `/^[A-HJ-NP-Za-km-z]{8}$/` (sin ambiguos). **1/1 ✅**

### B10 — `<html lang>` fijo 🟡
**Corrección** (`store.js`): `setLang()` sincroniza `document.documentElement.lang`, y `bootstrap()` lo fija al arrancar (index.html traía `lang="es"` estático).

**Verificación:** `lang="es"` → tras `setLang("en")` el atributo es `en`. **1/1 ✅**

### B11 — `/uploads/*` inexistentes 🟡
**Corrección:** el 404 JSON para assets inexistentes ya estaba en el código (QA midió un proceso obsoleto). **Verificación en vivo:** `/uploads/algo-inexistente.png` → **404 `application/json`**. **1/1 ✅**

---

## 3. Accesibilidad (A1–A5) y UX móvil (P2)

| # | Corrección | Ficheros |
|---|---|---|
| A1 | `htmlFor`/`id` en TODOS los labels: login/registro, settings (usuario, estado, estado personalizado, bio, sonido, idioma), crear servidor/canal, join, nuevo grupo, eliminar cuenta | `AuthPage.jsx`, `ModalHost.jsx` |
| A2 | Landmarks: `nav.server-rail`, `nav.channel-sidebar`, `main#main-content`, `header.chat-header`, `aside.member-list` (todos con `aria-label` traducido) | `AppLayout.jsx`, `ServerRail.jsx`, `ChatArea.jsx`, `MemberList.jsx` |
| A3 | `aria-live="polite"`: lista de mensajes (`role="log"`), typing indicator, toasts (`role="status"`), error de auth (`role="alert"`) | `MessageList.jsx`, `ChatArea.jsx`, `Toast.jsx`, `AuthPage.jsx` |
| A4 | `Shell` (común a TODOS los modales) asigna id al primer encabezado y pone `aria-labelledby` en el `[role=dialog]` | `ModalHost.jsx` |
| A5 | Skip-link «Saltar al contenido» → `#main-content`, visible al recibir foco | `AppLayout.jsx`, `app.css` |
| P2-10 | En ≤767 px, tocar un icono del rail abre el drawer de canales automáticamente (después de `selectServer`, que cierra drawers) | `ServerRail.jsx` |
| P2-11 | «Eliminar mi cuenta» deshabilitado hasta contraseña + «ELIMINAR» escrito | `ModalHost.jsx` |
| P2-12 | Badge 🔐 «Cifrado de extremo a extremo» en la cabecera de DMs 1:1 (solo candado en móvil) | `ChatArea.jsx`, `app.css` |
| P2-13 | Controles de voz con `aria-label` (+ `aria-pressed` en toggles) y grupo con nombre accesible | `VoiceConnectBar.jsx` |

**Verificación browser (capturas en `evidence-remediacion-qa/`):** A1 labels asociadas · A2 los 5 landmarks · A3 role=log/aria-live/role=status · A4 dialog→`<h2>` · A5 skip-link visible al focus (`left: 8px`) · P2-10 drawer abierto tras tap (390×844) · P2-11 los 3 estados del botón · P2-12 badge presente · P2-13 4 botones con aria. **Todos ✅**

---

## 4. Bug DM-tras-reload (reportado por usuario, mismo día) 🔴

**Problema:** tras recargar, el emisor veía su propio mensaje DM como ciphertext («🔒 [no se pudo descifrar]»).
**Causa:** los sellos E2E v2 solo incluían la clave pública del **peer**; al recargar, la clave del emisor ya no estaba cacheada y el descifrado fallaba.
**Corrección:** auto-sello del emisor en el cable (≥2 sellos) + fallback de clave del peer en `decryptDmMessage` (para mensajes históricos de 1 sello).
**Verificación** (`verify-dm-fix2.mjs`, mismo contexto que el envío): mensaje nuevo con 2 sellos; emisor lo ve en claro tras recargar; mensaje en formato **ANTIGUO** (1 sello, como los pre-fix) también se recupera; el receptor ve todo en claro antes y después de SU recarga. **6/6 ✅, 0 pageerrors.**

---

## 5. Regresión — todas las suites contra el build final

| Suite | Resultado |
|---|---|
| `verify-qa.mjs` (B/A/P2 en API+browser) | **28 ✅ / 0 ❌** |
| `verify-qa-extra.mjs` (B4/B5/B6) | **8 ✅ / 0 ❌** |
| `npm test` (API: auth/e2e/socket/voice/friends) | **todas OK** (73+12+… checks) |
| `test:browser` (2 usuarios, 9 fases) | **27 ✅ / 0 ❌** |
| `test:ux` | **16 ✅ / 0 ❌** |
| `verify-r3.mjs` (ronda 3) | **59 ✅ / 0 ❌** |
| `verify-r4.mjs` (ronda 4) | **27 ✅ / 0 ❌** |
| `verify-dm-fix2.mjs` (fix DM) | **6 ✅ / 0 ❌** |

**Total: 181+ checks, 0 fallos, 0 pageerrors.** Lo verificado-correcto por QA (JWT+refresh, E2E en reposo, tiempo real <2 s, XSS escapado, límite 4000, CSP, eliminación de cuenta con revocación, móvil 390 px, ban/unban, transferencia de propiedad) sigue verde en las suites de regresión.

**Notas de proceso:**
- Se hicieron **2 rebuilds** (no uno): el segundo incorporó los fixes de **B5** y **B6** que la verificación E2E destapó sobre supuestos «ya corregidos» — evidencia de que verificar manda sobre asumir.
- `verify-r3.mjs` (script propio de la ronda 3, no del evaluador) se adaptó en S10 al nuevo comportamiento P2-10 (el drawer ya viene abierto tras tocar el icono del servidor).
- El informe QA y el de pentest quedaron **intactos** (solo lectura).

---

## 6. P3 aplazadas (14–17) — justificación

Son **ideas de producto**, no defectos (la clasificación del propio informe QA las sitúa en «P3 — Ideas de producto»). La app es usable y completa sin ellas; cada una requiere diseño propio:

| # | Idea | Motivo del aplazamiento |
|---|---|---|
| 14 | Búsqueda de mensajes | Feature grande: índice (FTS), permisos por canal, UI de resultados. Backlog con diseño pendiente. |
| 15 | Push / badge de no leídos | Requiere infraestructura push (service workers + permisos); el CSS `rail-badge` ya existe como base. |
| 16 | Editor de roles con permisos granulares | La API ya soporta roles/permisos; falta UI de edición (drag/checkboxes de permisos). |
| 17 | Confirmación al salir + preview de invite | Pulido UX menor; el preview necesita endpoint de metadatos de invite público. |

Se registran como backlog para una ronda de producto futura.

---

## 7. Evidencia

Capturas y resultados JSON en `evidence-remediacion-qa/`:
`qa-a1-auth-labels.png` · `qa-b1-pins-panel.png` · `qa-b5-join-link.png` · `qa-b7-en-error.png` · `qa-p2-10-mobile-drawer.png` · `qa-p2-12-e2e-badge.png` · `qa-p2-13-voice-controls.png` · `results-qa-verify.json` (28/0) · `results-qa-extra.json` (8/0) · capturas del fix DM (`dm-fix2-*.png`, `results-dm-fix2.json`).

Scripts reproducibles: `/tmp/opencode/qa-verify/verify-qa.mjs`, `/tmp/opencode/qa-verify/verify-qa-extra.mjs`, `/tmp/opencode/r3/verify-r3.mjs`, `verify-r4.mjs`, `verify-dm-fix2.mjs`.

*Informe generado el 18-dic-2026 tras rebuild final + reinicio del servidor + batería completa de verificación en Chromium real.*