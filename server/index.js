import express from "express";
import http from "node:http";
import https from "node:https";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import cookieParser from "cookie-parser";
import path from "node:path";
import fs from "node:fs";

import { config } from "./config.js";
import { db } from "./db.js";
import { initCrypto } from "./lib/crypto.js";
import { initSocket } from "./socket.js";
import { uploadAvatar } from "./lib/upload.js";

import authRoutes from "./routes/auth.js";
import userRoutes, { makeAvatarRouter } from "./routes/users.js";
import serverRoutes from "./routes/servers.js";
import channelRoutes from "./routes/channels.js";
import messageRoutes from "./routes/messages.js";
import friendRoutes from "./routes/friends.js";
import inviteRoutes from "./routes/invites.js";
import { multerErrorHandler, multerErrorHandlerFor } from "./lib/upload.js";
import { purgeOrphanUploads, migrateLegacyMessages } from "./lib/cleanup.js";

const app = express();
const server = config.tls.enabled
  ? https.createServer(
      {
        cert: fs.readFileSync(config.tls.cert),
        key: fs.readFileSync(config.tls.key),
      },
      app
    )
  : http.createServer(app);

// ---------- Security ----------
// Pentest #6: se ELIMINÓ `app.set("trust proxy", 1)`. El servidor escucha
// directamente (sin proxy inverso delante), y trusting el primer hop permitía
// spoofear X-Forwarded-For para esquivar los rate limits por IP (cada
// petición con una IP distinta). Sin trust proxy, req.ip es la IP TCP real.
app.disable("x-powered-by");
app.use(
  helmet({
    // CSP endurecida: la SPA servida same-origin no necesita inline scripts.
    // style-src 'unsafe-inline' porque React aplica estilos inline (style={{}}).
    // connect-src 'self' cubre el socket.io same-origin (wss) y las fetch API.
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:"],
        mediaSrc: ["'self'", "blob:"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", "data:"],
        objectSrc: ["'none'"],
        frameAncestors: ["'self'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: "same-site" },
  })
);

// Allowlist de orígenes en vez de `origin: true` (reflejar cualquier Origin
// con credentials era demasiado permisivo). Se permiten: same-origin (sin
// header Origin), el CLIENT_ORIGIN configurado, localhost/127.0.0.1 en
// cualquier puerto (dev de Vite) e IPs privadas de la LAN (10.x, 192.168.x,
// 172.16-31.x) — así la app sigue funcionando desde otros dispositivos.
const PRIVATE_HOST_RE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
function corsOriginAllowed(origin) {
  if (!origin) return true; // same-origin / curl / apps nativas
  if (origin === config.clientOrigin) return true;
  try {
    const u = new URL(origin);
    return (
      u.hostname === "localhost" ||
      u.hostname === "127.0.0.1" ||
      u.hostname === "[::1]" ||
      PRIVATE_HOST_RE.test(u.hostname) ||
      u.hostname.endsWith(".local")
    );
  } catch {
    return false;
  }
}
app.use(
  cors({
    origin: (origin, cb) => cb(null, corsOriginAllowed(origin)),
    credentials: true,
  })
);
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

// Rate limiting on auth endpoints
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 50,
  standardHeaders: true,
  legacyHeaders: false,
  // Clave por (IP + email objetivo) en vez de solo IP:
  // - La proteción anti-fuerza-bruta POR CUENTA se mantiene intacta: 50
  //   intentos/15min contra un mismo email desde una misma IP (con bcrypt
  //   coste-12 eso ya son >10s de CPU por intento; 50 intentos agotan el
  //   objetivo antes de ser prácticos).
  // - Evita que un NAT compartido (muchos usuarios legítimos tras una IP) o
  //   la propia suite de pruebas (emails únicos por ejecución) agoten el
  //   bucket global y bloqueen registros/logins ajenos.
  keyGenerator: (req) => `${req.ip}:${String(req.body?.email || "").toLowerCase()}`,
  message: { error: "Demasiados intentos, intenta más tarde" },
});

// Límite generoso global para la API (flood protection sin molestar al uso
// normal ni a las pruebas E2E).
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiadas peticiones, espera un momento" },
});

// Límite para endpoints que aceptan uploads (multipart): evita spam de disco.
const uploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiadas subidas, espera un momento" },
});

// ---------- Static uploads ----------
app.use(
  "/uploads",
  express.static(config.uploadDir, {
    maxAge: "7d",
    setHeaders: (res) => res.setHeader("X-Content-Type-Options", "nosniff"),
  })
);

// ---------- API routes ----------
app.get("/api/health", (req, res) => res.json({ ok: true, ts: Date.now() }));
app.use("/api/auth", authLimiter, authRoutes);
app.use("/api/users", apiLimiter, userRoutes);
// Upload de avatar: rate-limit propio + traducción de errores multer a 400.
// B4 (QA 2026-12-18): el avatar tiene límite de 5 MB → su error debe decirlo.
app.use("/api/users/me/avatar", uploadLimiter, makeAvatarRouter(uploadAvatar, multerErrorHandlerFor("5 MB")));
app.use("/api/servers", apiLimiter, serverRoutes);
app.use("/api/channels", apiLimiter, channelRoutes);
app.use("/api/friends", apiLimiter, friendRoutes);
// R2-13: revocación de invites (DELETE /api/invites/:code).
app.use("/api/invites", apiLimiter, inviteRoutes);
// Mensajes: el POST multipart (con adjuntos) lleva su propio rate-limit.
app.use("/api", apiLimiter, messageRoutes);

// ---------- Static client SPA (production) ----------
// Serves the built React app (client/dist) if it exists, with SPA fallback so
// client-side routes resolve to index.html. In dev, Vite serves the client.
if (fs.existsSync(path.join(config.clientDist, "index.html"))) {
  app.use(express.static(config.clientDist, { index: false }));
  app.get(/^(?!\/api|\/uploads|\/socket\.io).*/, (req, res) => {
    // El shell (index.html) nunca se cachea: garantiza que tras un rebuild
    // el navegador pida el bundle JS/CSS nuevo (nombres con hash).
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(config.clientDist, "index.html"));
  });
}

// 404 + error handlers
app.use((req, res) => res.status(404).json({ error: "No encontrado" }));
// Traduce errores de multer (tipo/tamaño) y errores con status 400 a 400.
// Registrado como error-handler (4 args): solo se invoca cuando algo hace
// next(err), saltándose el middleware normal.
app.use(multerErrorHandler);
app.use((err, req, res, next) => {
  console.error(err);
  const status = err.status || err.statusCode || 500;
  // No filtrar internals de 5xx al cliente (pentesting: stack traces, rutas).
  if (status >= 500) return res.status(500).json({ error: "Error del servidor" });
  res.status(status).json({ error: err.message || "Error" });
});

// ---------- Boot ----------
async function main() {
  await initCrypto();
  const io = initSocket(server);
  app.set("io", io);

  // R2-ítem8: migrar el histórico cifrado con la clave global legacy a la
  // clave por canal (idempotente: los ya migrados se detectan y se saltan).
  try {
    const n = migrateLegacyMessages();
    if (n > 0) console.log(`🔁 Migración legacy: ${n} mensaje(s) re-cifrados con clave por canal`);
  } catch (e) {
    console.error("Migración legacy falló (no bloquea el arranque):", e.message);
  }

  // R2-7: purga periódica de archivos huérfanos en /uploads (arranque + cada
  // 6h). Solo borra archivos con más de 1 hora (nunca uploads en vuelo).
  const purge = () => {
    try {
      const n = purgeOrphanUploads();
      if (n > 0) console.log(`🧹 Purga de huérfanos: ${n} archivo(s) borrado(s) de /uploads`);
    } catch (e) {
      console.error("Purga de huérfanos falló:", e.message);
    }
  };
  purge();
  setInterval(purge, 6 * 60 * 60 * 1000).unref();

  // R3-2 (ronda 3): reconciliación de presencia AL ARRANCAR. En este punto
  // no hay ningún socket conectado (onlineUsers está vacío), pero
  // users.status puede quedar 'online'/'idle'/'dnd' de la ejecución anterior:
  // la UI mostraba a todo el mundo con puntito verde aunque no hubiese nadie
  // dentro. Se fuerza 'offline' en el arranque; cada usuario recupera su
  // estado real al conectar (socket.js: connection → status='online').
  try {
    const r = db.prepare("UPDATE users SET status='offline' WHERE status != 'offline'").run();
    if (r.changes > 0) console.log(`🌙 Presencia: ${r.changes} usuario(s) marcados offline al arrancar`);
  } catch (e) {
    console.error("Reconciliación de presencia falló (no bloquea el arranque):", e.message);
  }

  server.listen(config.port, () => {
    const proto = config.tls.enabled ? "https" : "http";
    console.log(`🟣 Servidor Discord-Clone en ${proto}://localhost:${config.port}`);
    if (config.tls.enabled) {
      console.log(`   🔒 TLS activo (contexto seguro: Web Crypto, cámara, mic, pantalla)`);
    } else {
      console.log(`   ⚠️  HTTP sin TLS: crypto.subtle/cámara solo funcionan en localhost.`);
    }
    console.log(`   DB: ${config.dbPath}`);
  });
}

main().catch((e) => {
  console.error("Fallo al arrancar:", e);
  process.exit(1);
});