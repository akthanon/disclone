# Informe de Remediación — Ronda 3 (2026-12-17/18)

**Fecha:** 2026-12-17 → 2026-12-18 · **Origen:** pentest ronda 3 (R3-1…R3-12) + tareas del usuario U-1…U-3 · **Estado:** ✅ **15/15 resueltos, verificados en navegador real (Chromium/Playwright), sin regresiones**

Cada hallazgo se reprodujo primero con un script reproducible, se corrigió en código y se volvió a verificar en **navegador real** con la suite permanente `/tmp/opencode/r3/verify-r3.mjs` (**58 comprobaciones, 0 fallos, 0 errores JS**), más la batería completa (`npm test`, `npm run test:browser`, `npm run test:ux`). El informe del pentest (`informe-pentest-2026-12-17.md`) **no se modificó**: esta remediación vive en ficheros separados.

## Resumen ejecutivo

| # | Severidad | Hallazgo | Estado | Corrección (ficheros) | Prueba |
|---|-----------|----------|--------|-----------------------|--------|
| R3-1 | 🟠 ALTA | Clave E2E del perfil sobrescrita en cada login desde contexto nuevo → historial de MDs irrecuperable | ✅ **Corregido** | Claves **por dispositivo**: tabla `user_device_keys` (`server/db.js`), `PUT /users/me/key` con `deviceId` (`server/routes/users.js`), cliente firma 1 sello por dispositivo del receptor (`client/src/lib/e2e.js`, `store.js`) | S1: 2 sellos viajan, dispositivo viejo descifra, 2ª clave visible |
| R3-2 | 🟡 MEDIA | Punto de estado incoherente (verde sobre miembro en "Desconectados") | ✅ **Corregido** | Fuente única = presencia en vivo (`MemberList.jsx`, `store.js`) | S3: verde conectado → gris al desconectar |
| R3-3 | 🟡 MEDIA | Layout móvil roto: desbordamiento 562 px > 390 px; sin breakpoints | ✅ **Corregido** | Breakpoints <768 px + drawers ☰/👥 con backdrop (`AppLayout.jsx`, `app.css`, `store.js` R3-3) | S10: scrollW=390 ≤ 390 en home y servidor; drawers abren/cierran |
| R3-4 | 🟡 MEDIA | Reply sin preview: mostraba "↩️ Respondiendo a mensaje #398" (ID crudo) | ✅ **Corregido** | Preview "↩ autor: snippet…" en canal y MD E2E (`Message.jsx`, caché de mensajes) | S4: preview exacto en A y B, sin ID crudo |
| R3-5 | 🟡 MEDIA | Tiempo real incompleto en MDs: typing invisible; DM de amistad sin push | ✅ **Corregido** | (a) typing resuelto desde `channelMeta.members` (`ChatArea.jsx`); (b) evento `friend:accepted`→DM al peer (`store.js`, servidor) | S5: "A está escribiendo…" en MD; S2: DM aparece al instante sin recargar |
| R3-6 | 🔵 BAJA | Adjunto no renderizable desaparecía sin sustituto (`onError`→`display:none`) | ✅ **Corregido** | Fallback a tarjeta 📎 con nombre/tamaño/descarga (`Message.jsx`) | S6: .txt → tarjeta; PNG inválido → tarjeta (0 imgs rotas) |
| R3-7 | 🔵 BAJA | A11y teclado: sin focus-trap, Escape no cerraba amigos, 12 elementos no focusables | ✅ **Corregido** | Focus-trap + Escape en todos los modales (`ModalHost.jsx`, `FriendsModal.jsx`); `role=button`+`tabIndex`+Enter/Espacio en rail/canales/miembros | S7: Tab×12 dentro del modal; canal operable con teclado; rail=3 canales=3 miembros=3 focusables |
| R3-8 | 🔵 BAJA | Ajustes mínimo + botón Cerrar con clase `active` (artefacto visual) | ✅ **Corregido** | 3+ secciones (Mi perfil / Notificaciones / Seguridad) + clase `active` eliminada del Cerrar (`ModalHost.jsx`) | S8: secciones visibles; Cerrar sin `active` |
| R3-9 | 🔵 BAJA | Sin badge de solicitudes de amistad pendientes en el rail | ✅ **Corregido** | Badge con contador en el item 👥 del rail (`ServerRail.jsx`, `store.js`) | S2: badge "1" → se limpia al aceptar |
| R3-10 | ℹ️ INFO | Autoselección del primer servidor al login (Home nunca visible) | ✅ **Corregido** | Vista persistida y restaurada (`disclone:ui:view`, `store.js` `loadInitial`) | S9: tras recarga sigue en el DM (no autoselecciona servidor) |
| R3-11 | ℹ️ INFO | `enc:"e2e"` forzado en canal de servidor → "[cifrado: falta clave]" para todos | ✅ **Corregido** | El servidor **rechaza** `enc:"e2e"` en canales de servidor (400) (`server/routes/channels.js`) | S11: 400; límite plaintext >4000 intacto (400) |
| R3-12 | ℹ️ INFO | Canales duplicados "general" en la misma barra lateral | ✅ **Corregido** | Nombre único por servidor **por tipo**, case-insensitive → 409 (`server/routes/channels.js`) | S11: "general"→409, "GENERAL" (voz)→409, único→201 |
| U-1 | tarea | Sonidos por acciones (estilo Discord), con on/off | ✅ **Implementado** | WebAudio local (sin dependencias): send=2/receive=2/mention=3/join=3/leave=2 osc; toggle + persistencia `disclone:ui:sounds` (`client/src/lib/sounds.js`, `UserPanel.jsx`, ajustes) | S8/S12: osciladores contados en navegador real; on/off persiste |
| U-2 | tarea | Panel de canales más ancho por defecto (texto de voz recortado) | ✅ **Implementado** | Sidebar default 240→**320 px** (persistida `disclone:ui:sidebarW`) + voice-bar con container-query (envuelve, no recorta) | S12: 320 px por defecto; "🔊 General / Solo tú" sin recortes; a 200 px envuelve |
| U-3 | tarea | Eliminar grupos (group DM) | ✅ **Implementado** | "Editar grupo" solo para owner, con confirmación; DELETE en cascade (canal+mensajes+adjuntos) reutiliza DELETE /api/channels/:id | S13: owner ve ✏️, no-owner no; eliminado → fuera de UI y 404 |

## Detalle de las correcciones clave

### R3-1 (ALTA) — Claves E2E por dispositivo, fin de la rotación silenciosa
**Causa:** `syncDeviceKey()` sobrescribía la `publicKey` del perfil con la clave del navegador en cada login; localStorage es por perfil de navegador → cada dispositivo nuevo invalidaba todo el historial.
**Fix:**
- Servidor: tabla `user_device_keys (user_id, device_id, public_key, …)` (db.js:221); `PUT /api/users/me/key` acepta `deviceId` y hace **upsert** por dispositivo (users.js:247+); el borrado de cuenta limpia también esa tabla.
- Cliente: cada dispositivo firma **un sello por cada clave del destinatario** (formato v2: `[{k, s, ct, iv}]`, `lib/e2e.js`); el receptor descifra con cualquiera de sus claves → un dispositivo nuevo **no invalida** a los anteriores.
- **Fix del eco (descubierto al verificar):** el eco del emisor llega por socket *antes* que la respuesta HTTP y no es descifrable por el propio emisor (el sello va cifrado a las claves del *destinatario*) → aparecía "🔒" para el emisor. `appendMessageUnique` (store.js:50) ahora **reemplaza** el marcador 🔒 cuando la respuesta HTTP trae la versión en claro, en vez de descartarla como duplicada.

### R3-3 — Base responsiva
Breakpoints <768 px: rail colapsable, sidebar/miembros como **drawers** (☰ canales, 👥 miembros) con backdrop que cierra; chat a ancho completo. Verificado en viewport 390×844 real: `scrollWidth === 390` (antes 562) en Home y en servidor.

### R3-7 — Accesibilidad de teclado
Todos los modales (Shell de `ModalHost.jsx` + `FriendsModal`) llevan `role="dialog"`, `aria-modal`, focus-trap (Tab×12 permanece dentro) y Escape cierra. Rail, canales y miembros son `role="button"` + `tabIndex=0` + Enter/Espacio.

### R3-11 / R3-12 — Endurecimiento del servidor
- `POST /channels/server/:id` con `enc:"e2e"` en canal de servidor → **400** (el E2E solo aplica a DM/group-dm).
- Nombre de canal único por servidor **y por tipo** (texto/voz), case-insensitive → **409** en duplicados; 201 en nombres nuevos.

## Verificación en navegador real (evidencia)

**Suite permanente R3:** `/tmp/opencode/r3/verify-r3.mjs` — 3 usuarios (A/B/C) en Chromium headless con 3 páginas simultáneas, mic/cámara fake para voz, 13 secciones (S1…S13):

| Run | Momento | Resultado |
|-----|---------|-----------|
| run8 | fin de la implementación R3+U1…U3 | **58 OK · 0 fallos · 0 pageerrors** (`/tmp/r3-verify-run8.log`) |
| run9 | tras el refactor i18n (U-10) — prueba de no-regresión del español | **58 OK · 0 fallos · 0 pageerrors** (`/tmp/r3-verify-run9.log`) |
| run10 | tras U-9/U-10 + fix de cabecera DM (ronda 4) | **58 OK · 0 fallos · 0 pageerrors** (`/tmp/r3-verify-run10.log`) |

**Batería completa (tras U-9/U-10, 2026-12-18):**
- `npm test` (API + E2E + socket + voz + amigos): **OK** (suite de amigos 12/12).
- `npm run test:browser`: **27 OK · 0 fallos** (incl. "cero 401 en toda la sesión", "cero errores JS", CSP limpia, se sirve el build nuevo).
- `npm run test:ux`: **16 OK · 0 fallos** (incl. cero pageerrors en A y B).

**Evidencia visual:** `evidence-remediacion-r3/` — 19 capturas + `results.json` (una por hallazgo: multidispositivo E2E, punto gris, drawers móviles, reply preview, typing MD, DM tiempo real, file-card, ajustes ×3, badge, vista restaurada, voz 320/200 px, eliminar grupo).

## Garantías de no-regresión

- **ES byte-idéntico** tras el refactor i18n (U-10): run9/run10 = 58/58, mismas cadenas que run8.
- Los scripts de test del repo (`test-browser.mjs`, `test-ux.mjs`, `verify-r3.mjs`) siembran `disclone:ui:lang="es"` **solo si está vacío**, por compatibilidad con la prueba de persistencia de idioma.
- Bundle actual: `client/dist/assets/index-BFCZoyxg.js` (309,61 kB) — contiene R3 + U-1…U-10; `test:browser` confirma que se sirve.
- Rate limits intactos (authLimiter 50/15 min, apiLimiter 600/min, uploadLimiter 30/min).

## Tareas de lista pendientes relacionadas

- `tareas-usuario-r3.md`: U-1, U-2, U-3 marcadas `[x]`.
- `tareas-ronda4.md`: U-4…U-10 marcadas `[x]` (verificación de la ronda 4 en `informe-remediacion-ronda4-2026-12-18.md`).