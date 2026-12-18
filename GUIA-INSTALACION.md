# 📖 Guía de instalación — Disclone como servicio del sistema

Instalación **de un solo click** en producción: la app queda corriendo como
**servicio de usuario de systemd**, se **relanza sola si cae** y **sobrevive a
reinicios** del servidor (incluso sin iniciar sesión, gracias al *linger*).

---

## 1. Requisitos

| Requisito | Notas |
|---|---|
| Linux con **systemd** de usuario | Debian/Ubuntu y derivados (probado en Debian con systemd 252+) |
| **Node.js ≥ 20** | Probado con Node 26. `node -v` para comprobarlo |
| **npm** | Viene con Node.js |
| **openssl** | Para generar secretos y el certificado TLS auto-firmado |
| ~300 MB libres | Dependencias + build |

No hace falta root para instalar ni para gestionar el servicio (puerto 4000 > 1024).

---

## 2. Instalación en un clic

```bash
git clone https://github.com/akthanon/discord-clone.git discord-clone
cd discord-clone
./install.sh
```

Eso es todo. El script es **idempotente**: si se vuelve a ejecutar (p. ej. tras
`git pull`), conserva la configuración, los secretos y los datos existentes.

### Qué hace `install.sh`, paso a paso

1. **Comprueba requisitos** (Node ≥ 20, npm, openssl).
2. **`npm ci`** — instala las dependencias de `server/` y `client/` desde el
   `package-lock.json` (reproducible). Salta la descarga de navegadores de
   Playwright (~400 MB) porque solo hacen falta para los tests.
3. **`npm run build`** — compila el cliente React (Vite) a `client/dist/`.
4. **`server/.env`** — si no existe, lo genera con 3 secretos aleatorios
   (2× JWT + 1 clave de cifrado en reposo de mensajes) y permisos `600`.
   **Si ya existe, no se toca.**
5. **Certificado TLS auto-firmado** — si no existe en `server/certs/`, genera
   uno de 825 días con SAN para `localhost`, `127.0.0.1` y las IPs LAN actuales.
6. **Servicio systemd** — instala la unidad en `~/.config/systemd/user/disclone.service`,
   la habilita (`enable`) y la arranca (`--now`).
7. **Linger** — activa `loginctl enable-linger` para que el servicio arranque
   tras reinicios sin sesión iniciada (si polkit lo impide, avisa y da el
   comando exacto a ejecutar una vez con `sudo`).
8. **Verifica** que el servicio está activo e imprime las URLs de acceso.

---

## 3. Primer acceso

- **Local:** <https://localhost:4000>
- **LAN:** `https://<IP-DE-LA-MAQUINA>:4000` (la imprime el instalador)

El certificado es **auto-firmado**: la 1ª vez, el navegador mostrará un aviso
de seguridad → *Configuración avanzada* → *Acceder de todas formas*.
Es normal y esperable con TLS auto-firmado en LAN/localhost.

> 💡 El TLS es necesario (además de cómodo): los navegadores solo exponen
> `crypto.subtle` (cifrado E2E), cámara, micrófono y pantalla compartida en
> contexto seguro — `localhost` o HTTPS.

---

## 4. Gestión del servicio

```bash
systemctl --user status disclone      # estado
systemctl --user restart disclone     # reiniciar (p. ej. tras editar server/.env)
systemctl --user stop disclone        # parar
systemctl --user start disclone       # arrancar
journalctl --user -u disclone -f      # logs en vivo
journalctl --user -u disclone -n 100  # últimas 100 líneas
```

El servicio se **relanza solo** ante caídas (`Restart=always`, reintento a los 3 s)
y arranca automáticamente al iniciar sesión / tras reinicios (con linger).

---

## 5. Supervivencia a reinicios (linger)

```bash
loginctl show-user $USER | grep Linger   # debe decir Linger=yes
sudo loginctl enable-linger $USER        # activarlo (una vez, con sudo si se pide)
sudo loginctl disable-linger $USER       # desactivarlo (opcional)
```

Con `Linger=yes` el *manager de usuario* de systemd se inicia con el sistema,
así que `disclone` arranca tras un reinicio **aunque nadie inicie sesión**.

---

## 6. Configuración (`server/.env`)

| Variable | Por defecto | Descripción |
|---|---|---|
| `PORT` | `4000` | Puerto HTTPS |
| `TLS_ENABLED` | `1` | `0` desactiva TLS (no recomendado: rompe E2E/cámara/mic por IP) |
| `JWT_ACCESS_SECRET` | aleatorio | Firma de access tokens (15 min) |
| `JWT_REFRESH_SECRET` | aleatorio | Firma de refresh tokens (30 días) |
| `CHANNEL_KEY_SECRET` | aleatorio | Clave del cifrado **en reposo** de mensajes (independiente del JWT) |
| `DB_PATH` | `../data/app.db` | Base de datos SQLite |
| `CLIENT_ORIGIN` | — | Origen del cliente en desarrollo |
| `TLS_CERT` / `TLS_KEY` | `server/certs/*` | Certificados personalizados (p. ej. de tu dominio) |

Tras cambiar `server/.env`: `systemctl --user restart disclone`.

⚠️ **Los secretos no se deben cambiar una vez hay datos**: rotar `CHANNEL_KEY_SECRET`
haría ilegibles los mensajes cifrados en reposo; rotar los JWT cierra las sesiones.

---

## 7. Actualizar la app

```bash
cd discord-clone
git pull
./install.sh        # reinstala deps, recompila y reinicia el servicio; conserva .env y datos
```

---

## 8. Desinstalar

```bash
./uninstall.sh      # elimina el servicio; conserva data/, .env y certificados
```

---

## 9. Desarrollo y pruebas (opcional)

```bash
npm run dev                 # servidor :4000 + cliente Vite con HMR en :5173
npm test                    # batería API/E2E/socket/voz/amigos (requiere la app en :4000)
npm run test:browser        # pruebas E2E con 2 usuarios (Playwright)
npm run test:ux             # pruebas de UX/accessibilidad (Playwright)
```

Los tests de navegador necesitan los navegadores de Playwright (el instalador
de producción los salta a propósito):

```bash
npx playwright install chromium
```

---

## 10. Solución de problemas

| Síntoma | Solución |
|---|---|
| `EADDRINUSE` en los logs | El puerto ya está en uso: `ss -ltnp \| grep 4000` y cambia `PORT` en `server/.env` → `systemctl --user restart disclone` |
| El servicio no arranca tras un reinicio | Falta linger: `loginctl show-user $USER` → si es `no`, `sudo loginctl enable-linger $USER` |
| `systemctl --user` falla ("Failed to connect to bus") | Hazlo desde una sesión con systemd (SSH incluye `pam_systemd`); en contenedores sin systemd usa `npm start` + un supervisor externo |
| Aviso de certificado en el navegador | Esperado (auto-firmado): acepta 1 vez o emite un certificado propio y ponlo en `server/certs/` (o usa `TLS_CERT`/`TLS_KEY`) |
| Logs del servicio | `journalctl --user -u disclone -f` |
| Datos/backup | Todo vive en `data/` (SQLite) y `server/uploads/` (adjuntos y avatares) |

---

*Instalador probado de extremo a extremo el 18-dic-2026 (Node 26 / npm 11 / Debian con systemd).*