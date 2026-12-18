# Informe de Remediación — Ronda 4 (2026-12-18)

**Fecha:** 2026-12-18 · **Origen:** 7 incidencias reportadas por el usuario tras la verificación de la ronda 3 (U-4…U-10, ver `tareas-ronda4.md`) · **Estado:** ✅ **7/7 resueltos e implementados, verificados en navegador real**

Se implementaron **sin pausar la remediación R3 en curso** (que quedó cerrada en `informe-remediacion-ronda3-2026-12-17.md`). Cada punto se verificó con un script dedicado en **Chromium/Playwright real**: `/tmp/opencode/r3/verify-r4.mjs` → **27 comprobaciones, 0 fallos, 0 errores JS** (`/tmp/r4-verify-run2.log`, evidencia en `evidence-remediacion-r4/`: 9 capturas + `results.json`). No-regresión confirmada con la batería R3 (58/58, run10) + `npm test` + `npm run test:browser` (27/27) + `npm run test:ux` (16/16), todas en verde **tras** los cambios de esta ronda.

## Resumen ejecutivo

| # | Petición del usuario | Estado | Corrección (ficheros) | Prueba en navegador |
|---|----------------------|--------|-----------------------|---------------------|
| U-4 | Los MD muestran "MD" en vez del nombre al cargar la página | ✅ **Corregido** | Backend: `GET /api/channels` incluye `members` de cada DM (`server/routes/channels.js:80,133`). Cliente: la sidebar usa `meta?.members \|\| c.members` (`ChannelSidebar.jsx:163`) y la cabecera del chat cae al propio canal si aún no hay meta (`ChatArea.jsx` `dmTitle`) | Carga **fresca** (reload completo): DM 1:1 muestra el username real, el grupo su nombre, ningún "MD"; abrir el DM → cabecera con el nombre |
| U-5 | Pestañas del modal Amigos pegadas, "no parecen pestañas" | ✅ **Corregido** | Clase `friends-tabs` con separación, hover y activo distinguible (`FriendsModal.jsx:211`, `styles/app.css:353-365`) | 3 pestañas con hueco ≥4 px, sin solaparse; activa con fondo/color distintos |
| U-6 | Icono de crear canales se renderiza como cuadrado | ✅ **Corregido** | `＋` (U+FF0B) → `+` ASCII en los dos botones de crear canal (`ChannelSidebar.jsx:61,84`) | Los 2 botones usan `+` (codePoint 0x2B); **cero U+FF0B** en todo el DOM |
| U-7 | Se podían estar en 2 llamadas de voz a la vez | ✅ **Corregido** | `toggleVoice` (`ChannelSidebar.jsx:251-273`): al entrar en un canal de voz, `voiceManager.leave()` termina la llamada anterior **antes** de unirse a la nueva | A y B en "General" ("2 personas"); A entra en un 2º canal → B pasa a "Solo tú" (la llamada anterior terminó de verdad, no solo UI) y A queda con **una sola** voice-bar |
| U-8 | Iconos crear/unirse servidor "se entienden mejor al revés" | ✅ **Corregido** | Rail: `🏢` = unirse (aria "Unirte a un servidor") **antes** de `+` = crear (aria "Crear servidor") (`ServerRail.jsx:96-116`) | Orden/aria correctos; 🏢 abre "Únete a un servidor", `+` abre "Crear un servidor" |
| U-9 | Falta opción "Eliminar servidor" | ✅ **Implementado** | Menú del servidor → pestaña "Servidor" → zona de peligro: **solo owner** ve "🗑️ Eliminar servidor" con confirmación "Sí, eliminar \<nombre\>"; los no-owner ven texto explicativo. Backend DELETE /api/servers/:id (MANAGE_SERVER, cascade, evento `server:deleted`) ya existía (`server/routes/servers.js:381`) | No-owner: sin botón + explicación. Owner: confirmación visible → servidor fuera del rail → `GET /api/servers/:id` → **404** |
| U-10 | Idioma: opciones + detector del idioma de la PC/navegador | ✅ **Implementado** | i18n completa `client/src/lib/i18n.js` (es/en) + hook `useT.js`; detección: preferencia guardada → `navigator.language` (es* → es, resto → en) → es; selector en **Configuración → Idioma**; persistencia `localStorage["disclone:ui:lang"]`. **Todas** las vistas/cadenas pasan por `translate()` (AuthPage, rail, sidebar, chat, miembros, amigos, 12 modales, voz, ajustes, toasts del store) | Contexto **en-US sin preferencia** → login en inglés; **es-ES** → español; cambiar a English re-renderiza al instante (gear → "Settings"); persiste tras recarga; volver a Español también instantáneo |

## Notas de diseño

- **U-10 sin regresión del español:** las claves de las plantillas **son el texto en español original** (`translate` hace fallback a la clave), así que la salida ES es **byte-idéntica** a la anterior — probado con run9/run10 (58/58 tras el refactor) y con 3 chequeadores de integridad i18n (`check-keys.mjs` 245 claves sin faltas, `check-runtime.mjs` ES idéntico / EN traducido, `check-en-coverage.mjs` 75/75 plantillas con EN).
- **U-4:** el bug reportado era la lista de la sidebar en carga fresca; de paso se endureció la cabecera del chat (antes solo resolvía el nombre desde `channelMeta`, que se rellena al abrir el canal).
- **U-7:** la terminación de la llamada anterior es real (socket + manager), verificada desde el **otro** usuario: el peer pasa a "Solo tú" en ≤10 s.
- **U-9:** el backend ya existía (pentest R2); la ronda 4 añadió la UI (pestaña "Servidor" del menú, zona de peligro con confirmación escrita).

## Evidencia

- Script: `/tmp/opencode/r3/verify-r4.mjs` (3 usuarios API + 2 páginas navegadas + 2 contextos de idioma sin preferencia).
- Runs: run1 expuso 1 fallo **del propio script** (el seed de idioma pisaba la prueba de persistencia de U-10 al recargar) → seed hecho condicional (solo si `localStorage` vacío) → **run2: 27 OK · 0 fallos · 0 pageerrors** (`/tmp/r4-verify-run1.log`, `/tmp/r4-verify-run2.log`).
- Capturas: `evidence-remediacion-r4/r4-u4-dm-names.png`, `r4-u5-friends-tabs.png`, `r4-u6-plus-icons.png`, `r4-u7-one-call.png`, `r4-u8-rail-icons.png`, `r4-u9-nonowner.png`, `r4-u9-confirm.png`, `r4-u10-login-en.png`, `r4-u10-settings-en.png` + `results.json`.
- No-regresión posterior a U-9/U-10: verify-r3 run10 **58/58**, `npm test` OK, `test:browser` **27/27**, `test:ux` **16/16**.
- Build: `client/dist/assets/index-BFCZoyxg.js` (309,61 kB) — `test:browser` confirma que se sirve.

## Estado de las listas de tareas

- `tareas-ronda4.md`: U-4…U-10 marcadas `[x]`.
- `tareas-usuario-r3.md`: U-1…U-3 marcadas `[x]` (ver informe de la ronda 3).
- `informe-pentest-2026-12-17.md`: **sin tocar** (informe original del pentester).