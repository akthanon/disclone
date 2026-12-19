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
// Pentest #6: `app.set("trust proxy", 1)` was REMOVED. The server listens
// directly (no reverse proxy in front), and trusting the first hop allowed
// spoofing X-Forwarded-For to dodge per-IP rate limits (each request with a
// different IP). Without trust proxy, req.ip is the real TCP IP.
app.disable("x-powered-by");
app.use(
  helmet({
    // Hardened CSP: the same-origin served SPA needs no inline scripts.
    // style-src 'unsafe-inline' because React applies inline styles (style={{}}).
    // connect-src 'self' covers the same-origin socket.io (wss) and API fetches.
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

// Origin allowlist instead of `origin: true` (reflecting any Origin with
// credentials was too permissive). Allowed: same-origin (no Origin header),
// the configured CLIENT_ORIGIN, localhost/127.0.0.1 on any port (Vite dev)
// and LAN private IPs (10.x, 192.168.x, 172.16-31.x) — so the app keeps
// working from other devices.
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
  // Keyed by (IP + target email) instead of IP only:
  // - Per-ACCOUNT brute-force protection stays intact: 50 attempts/15min
  //   against the same email from the same IP (with bcrypt cost-12 that's
  //   already >10s of CPU per attempt; 50 attempts exhaust the target
  //   before being practical).
  // - Prevents a shared NAT (many legitimate users behind one IP) or the
  //   test suite itself (unique emails per run) from exhausting the global
  //   bucket and blocking other people's registrations/logins.
  keyGenerator: (req) => `${req.ip}:${String(req.body?.email || "").toLowerCase()}`,
  message: { error: "Demasiados intentos, intenta más tarde" },
});

// Generous global limit for the API (flood protection without disturbing
// normal use or the E2E tests).
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiadas peticiones, espera un momento" },
});

// Limit for endpoints accepting uploads (multipart): avoids disk spam.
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
// Avatar upload: own rate-limit + translating multer errors to 400.
// B4 (QA 2026-12-18): the avatar has a 5 MB limit → its error must say so.
app.use("/api/users/me/avatar", uploadLimiter, makeAvatarRouter(uploadAvatar, multerErrorHandlerFor("5 MB")));
app.use("/api/servers", apiLimiter, serverRoutes);
app.use("/api/channels", apiLimiter, channelRoutes);
app.use("/api/friends", apiLimiter, friendRoutes);
// R2-13: invite revocation (DELETE /api/invites/:code).
app.use("/api/invites", apiLimiter, inviteRoutes);
// Messages: the multipart POST (with attachments) carries its own rate-limit.
app.use("/api", apiLimiter, messageRoutes);

// ---------- Static client SPA (production) ----------
// Serves the built React app (client/dist) if it exists, with SPA fallback so
// client-side routes resolve to index.html. In dev, Vite serves the client.
if (fs.existsSync(path.join(config.clientDist, "index.html"))) {
  app.use(express.static(config.clientDist, { index: false }));
  app.get(/^(?!\/api|\/uploads|\/socket\.io).*/, (req, res) => {
    // The shell (index.html) is never cached: guarantees that after a
    // rebuild the browser fetches the new hashed JS/CSS bundle.
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(config.clientDist, "index.html"));
  });
}

// 404 + error handlers
app.use((req, res) => res.status(404).json({ error: "No encontrado" }));
// Translates multer errors (type/size) and errors with status 400 to 400.
// Registered as an error handler (4 args): only invoked when something calls
// next(err), skipping the normal middleware.
app.use(multerErrorHandler);
app.use((err, req, res, next) => {
  console.error(err);
  const status = err.status || err.statusCode || 500;
  // Don't leak 5xx internals to the client (pentesting: stack traces, routes).
  if (status >= 500) return res.status(500).json({ error: "Error del servidor" });
  res.status(status).json({ error: err.message || "Error" });
});

// ---------- Boot ----------
async function main() {
  await initCrypto();
  const io = initSocket(server);
  app.set("io", io);

  // R2-item8: migrate history encrypted with the legacy global key to the
  // per-channel key (idempotent: already-migrated ones are detected and skipped).
  try {
    const n = migrateLegacyMessages();
    if (n > 0) console.log(`🔁 Migración legacy: ${n} mensaje(s) re-cifrados con clave por canal`);
  } catch (e) {
    console.error("Migración legacy falló (no bloquea el arranque):", e.message);
  }

  // R2-7: periodic purge of orphan files in /uploads (on boot + every 6h).
  // Only deletes files older than 1 hour (never in-flight uploads).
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

  // R3-2 (round 3): presence reconciliation AT BOOT. At this point no
  // socket is connected (onlineUsers is empty), but users.status can stay
  // 'online'/'idle'/'dnd' from the previous run: the UI showed everyone
  // with a green dot even though nobody was inside. 'offline' is forced on
  // boot; each user recovers their real status on connect
  // (socket.js: connection → status='online').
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