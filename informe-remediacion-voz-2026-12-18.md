# Informe de remediación — Bugs de voz reportados por usuario

**Fecha:** 18-dic-2026 · **Alcance:** 2 bugs de voz reportados por el usuario ese día:
1. **U-2a** — «añade efecto de sonido para cuando el usuario recién se une a la llamada».
2. **U-2b** — «en las llamadas si cambio de chat de voz el usuario sale en ambas [canales] aunque solo esté conectado en una» (captura: `deon` listado dos veces en la sidebar).

**Build final:** `index-DnDs7BJA.js` · **Servicio:** https://10.0.218.5:4000
**Veredicto:** ✅ **ambos corregidos y verificados con 2 usuarios reales en Chromium** (22/22 checks, 0 pageerrors) + regresión completa de las 8 suites existentes (todas en verde).

> Informe independiente: los informes previos (QA, pentest, remediación QA) no se han editado.

---

## 1. Causa raíz

### U-2b — aparecer en DOS canales de voz

El roster de la sidebar (`voiceRoster` en el store, `channelId → [userIds]`) se poblaba así: al entrar en un canal, el evento `voice:peers` (solo para el entrante) guardaba `roster = [...peers, yo]`; los demás se enteraban de cada alta (`voice:peer-joined`) y baja (`voice:peer-left`).

El servidor tenía **dos huecos** que rompían la baja propia:

1. **`voice:leave`** (server/socket.js): llamaba a `leaveVoice()` —que hace `socket.leave()` de la sala— **antes** de emitir `voice:peer-left` con `io.to(voice:<canal>)`. Como el socket ya había salido de la sala, **el itself nunca recibía su propio peer-left**: los demás sí se le quitaban del roster, pero **su propio cliente se quedaba con su `userId` en el roster del canal** → seguía apareciendo en la sidebar en un canal al que ya no estaba conectado.
2. **`voice:join`** (cambio de canal directo, sin `voice:leave` previo): llamaba a `leaveVoice()` **en silencio** — no emitía peer-left al canal viejo para nadie.

Al cambiar de canal (flujo real de la UI: `toggleVoice` → `voiceManager.leave()` + `voiceManager.join(nuevo)`), el canal viejo conservaba al usuario en SU roster para siempre (hasta recargar). Por eso «deon» aparecía en dos canales a la vez.

### U-2a — sonido al unirse a la llamada

Los efectos existían desde U-1 (`sounds.js`: acordes `join` 440→550→660 Hz y `leave` 660→440 Hz, generados con WebAudio, con toggle en Settings) y sonaban **solo para peers remotos** (`voice:peer-joined` → `playSound("join")` con guarda de sí mismo). **Quien entraba a la llamada no oía nada** — de ahí la petición.

---

## 2. Correcciones

| Fichero | Cambio |
|---|---|
| `server/socket.js` (`voice:leave`) | El peer-left se emite **antes** de salir de la sala (y con el canal autoritativo del servidor vía `socketMeta`, no el que manda el cliente) → **quien sale también lo recibe** y su cliente limpia su roster. Limpia `voiceMedia` del canal viejo. |
| `server/socket.js` (`voice:join`) | Al moverse entre canales distintos: emite `voice:peer-left` al canal **anterior** (siendo aún miembro, para que el propio mudante también lo reciba) + limpieza de `voiceMedia`. Cubre cualquier ruta de cambio sin `voice:leave` explícito. |
| `client/src/store/store.js` | Guarda en el sonido de salida: `if (userId !== get().user?.id) playSound("leave")` — como ahora el propio mudante/saliente recibe su peer-left, **su propia salida no debe sonar** como «alguien se fue». |
| `client/src/lib/voice.js` | `playSound("join")` en `join()` → **feedback sonoro propio al unirse a la llamada** (U-2a). Respeta el ajuste de sonidos de Settings y suena de inmediato al clicar (antes de esperar al micrófono). |

**Comportamiento resultante (estilo Discord):**
- Entrar a una llamada (propia) → acorde «join». 🔊
- Otro usuario entra en TU canal → oyes su acorde «join» (ya existía; verificado).
- Cambiar de canal de voz → oyes tu «join» del canal nuevo; **nadie** oye tu «leave» propio; el resto del canal viejo oye tu «leave».
- Salir de la llamada → silencio propio (ni join ni leave); el resto oye tu «leave».
- La sidebar muestra al usuario **solo en el canal en el que está conectado de verdad**, en su cliente y en el de los demás, en vivo.

---

## 3. Verificación (`verify-voice.mjs`, 22/22 ✅)

Dos usuarios reales (A y B) en Chromium con dispositivos de audio falsos, y un **spy de AudioContext** (`addInitScript`) que registra la frecuencia programada de cada oscilador y el estado del contexto — prueba de que los sonidos se programan de verdad y son **audibles** (ctx en estado `running`):

| Fase | Checks |
|---|---|
| F1 · A entra en V1 | sonido «join» **propio** (1× acorde 440→550→660) · AudioContext `running` |
| F2 · B entra en V1 | sonido «join» **remoto** en A (2× acordes: propio + B) · sonido propio en B · rosters en vivo A↔B |
| F3 · A cambia V1→V2 (**U-2b**) | roster de V1 en A deja de incluirle · A solo en roster de V2 · B deja de ver a A en V1 · **DOM: A aparece 1× en su sidebar (antes 2×)** · B no muestra a A · tonos exactos: A oye SOLO su «join» (cero «leave» propio — guarda OK) · B oye EXACTAMENTE el «leave» de A |
| F4 · A sale del todo (**U-2b**) | roster de V2 limpio en su propia sidebar · DOM 0× · **cero sonidos propios** al salir · B queda en V1 con roster `[B]` sin huérfanos |
| Transversal | cero pageerrors en ambas páginas |

**Evidencia:** `evidence-voice-fix/` — `voice-1-A-ve-a-B-en-V1.png` · `voice-2-B-ve-a-A-en-V1.png` · `voice-3-A-solo-en-V2.png` (la corrección de U-2b: A solo en su canal) · `voice-4-B-solo.png` · `results-voice-verify.json`.

---

## 4. Regresión — todas las suites contra el build final

| Suite | Resultado |
|---|---|
| `verify-voice.mjs` (nueva, U-2a/U-2b) | **22 ✅ / 0 ❌** |
| `npm test` (API: auth/e2e/socket/voice/friends) | **todas OK** (73 + 12 + amigos) |
| `test:browser` (2 usuarios, 9 fases) | **27 ✅ / 0 ❌** |
| `test:ux` | **16 ✅ / 0 ❌** |
| `verify-r3.mjs` (ronda 3) | **59 ✅ / 0 ❌** |
| `verify-r4.mjs` (ronda 4 —incl. U-7 llamadas) | **27 ✅ / 0 ❌** |
| `verify-dm-fix2.mjs` (fix DM) | **6 ✅ / 0 ❌** |
| `verify-qa.mjs` / `verify-qa-extra.mjs` (QA B/A/P2) | **28 ✅ / 8 ✅** |

**Total: 213+ checks, 0 fallos, 0 pageerrors.**

**Nota de proceso (transparencia):** en la primera pasada, `verify-r3.mjs` S9 («persistencia de vista») falló 1 check por una **race del propio script de prueba** bajo carga de las suites anteriores: el poll cogía el primer estado `!authLoading`, que puede anteceder a la restauración asíncrona de la vista (`loadInitial` → `selectChannel`). La app restaura la vista correctamente (el check de localStorage pasaba). El poll se corrigió para esperar la restauración real (`c === canalGuardado`); R3 volvió a 59/0. **Cambio solo del script de verificación — la aplicación no se tocó por esto.**

---

*Informe generado el 18-dic-2026 tras rebuild (`index-DnDs7BJA.js`) + reinicio del servidor + verificación con 2 usuarios reales y regresión completa.*

---

## 5. Actualización U-2c — sonido de DESCONEXIÓN (18-dic-2026, misma tarde)

**Petición del usuario:** «que cuando se termine la llamada también haya un sonido de desconexión, ya que si no hay nadie en la llamada no suena; solo existe sonido de llamada terminada cuando hay gente».

**Causa:** el acorde «leave» («llamada terminada») solo lo disparaba el `voice:peer-left` **remoto** (store.js) → solo se oía cuando había MÁS gente en el canal. Quien colgaba (estando solo o no) no oía nada en su propio cliente.

**Fix (3 ficheros):**

| Fichero | Cambio |
|---|---|
| `client/src/lib/voice.js` | `leave({ sound })`: con `sound:true` reproduce el acorde «leave» **propio** al colgar (solo si realmente estaba en llamada) |
| `client/src/components/ChannelSidebar.jsx` | Volver a clicar el canal conectado → `leave({ sound: true })` |
| `client/src/components/voice/VoiceConnectBar.jsx` | Botón ✕ → `leave({ sound: true })` |

El **cambio de canal NO** activa el sonido (sigue sonando solo el «join» del canal nuevo — U-2 verificado). Las limpiezas del sistema (logout, canal/servidor borrado, `deleteAccount`) siguen silenciosas: no pasan `sound:true`.

**Build:** `index-DQjNAQyA.js` · **Verificación:** `verify-voice.mjs` ampliado a **26/26 ✅**:
- F4: colgar clicando el canal → exactamente el acorde «leave» propio.
- F5 (nueva): reentrar + botón ✕ → exactamente «join»+«leave», sin sonidos extra, roster limpio (sin regresión U-2b).

**Regresión completa re-ejecutada contra este build: 8 suites, 0 fallos** (API 73+10+4+12 · browser 27 · UX 16 · R3 59 · R4 27 · DM 6 · QA 28+8).

**Además (misma tarde):** el proyecto quedó **preparado para GitHub** y **migrado a servicio systemd**: `install.sh` (instalación de un solo click: dependencias + build + secretos + certificado TLS + servicio + linger), `uninstall.sh`, `deploy/disclone.service.template`, `GUIA-INSTALACION.md` (renombrada `INSTALL.md` en la versión en inglés), `.gitignore` y repo git inicializado (rama `main`). La app corre ahora como `systemctl --user disclone` con `Restart=always` y `Linger=yes`: **sobrevive a reinicios sin sesión** y se auto-recupera ante caídas (verificado con `kill -9`: relanzado en <7 s, HTTP 200; `verify-voice` 26/26 re-ejecutado contra el despliegue como servicio).