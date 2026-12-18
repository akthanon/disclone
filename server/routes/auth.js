import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import rateLimit from "express-rate-limit";
import { db, now, genDiscriminator, rowToUser } from "../db.js";
import { signAccessToken, verifyAccessToken } from "../middleware/auth.js";
import { generateKeyPair, randomToken, sha256, isX25519PubB64 } from "../lib/crypto.js";
import { disconnectUserSockets } from "../socket.js";
import { config } from "../config.js";

const router = Router();

// B7 (QA 2026-12-18): mensajes de validación de NEGOCIO en español — antes se
// devolvía `error.issues[0].message` tal cual y jerga técnica en inglés
// ("Too small: expected string to have >=2 characters", "Invalid input…")
// llegaba a la UI mezclada con los errores en español.
const RegisterSchema = z.object({
  username: z
    .string()
    .min(2, "El nombre de usuario debe tener al menos 2 caracteres")
    .max(32, "El nombre de usuario no puede superar 32 caracteres")
    .regex(/^[a-zA-Z0-9_.]+$/, "El nombre de usuario solo admite letras, números, _ o ."),
  email: z.string().email("El email no tiene un formato válido"),
  // B8 (QA 2026-12-18): "        " (8 espacios) se aceptaba como contraseña.
  // Ahora se exige al menos un carácter que no sea espacio.
  password: z
    .string()
    .min(8, "La contraseña debe tener al menos 8 caracteres")
    .max(128, "La contraseña no puede superar 128 caracteres")
    .refine((v) => /\S/.test(v), { message: "La contraseña no puede contener solo espacios" }),
  // Client-generated X25519 public key (base64) for E2E DMs. Pentest #18:
  // se valida el formato (antes se aceptaba cualquier cadena no vacía).
  publicKey: z.string().refine(isX25519PubB64, {
    message: "publicKey debe ser una clave X25519 en base64 canónico (32 bytes)",
  }).optional(),
});

const LoginSchema = z.object({
  email: z.string().email("El email no tiene un formato válido"),
  password: z.string().min(1, "Falta la contraseña"),
});

// B7: red de seguridad — si algún issue sobrevive sin mensaje propio (p. ej.
// un campo nuevo), se degrada a un mensaje de negocio en español en vez de
// dejar escapar la jerga de Zod en inglés.
function registerError(parsed) {
  const issue = parsed.error?.issues?.[0];
  const msg = issue?.message || "";
  const looksTechnical =
    !msg || /^(Invalid|Too |At least|Expected|String|Number|Boolean|Array|Object)/i.test(msg);
  return looksTechnical ? "Datos inválidos: revisa el formulario" : msg;
}

// B2 (QA 2026-12-18): 12 intentos fallidos consecutivos respondían todos 401
// sin ningún bloqueo → fuerza bruta de contraseñas viable. Ahora: máx. 5
// intentos FALLIDOS por minuto por (IP + email). Los logins correctos NO
// cuentan (skipSuccessfulRequests), así que el uso normal ni las suites de
// prueba (logins correctos, emails únicos) se ven afectadas. El authLimiter
// global (50/15min por IP+email en index.js) sigue como red de seguridad.
const loginFailLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${req.ip}:${String(req.body?.email || "").toLowerCase()}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiados intentos fallidos, espera un minuto" },
});

// Pentest #7: hash bcrypt de marcador (coste 12, igual que las contraseñas
// reales). Cuando el email NO existe se ejecuta bcrypt.compare contra él para
// que el tiempo de respuesta sea ~constante: sin esto, un email inexistente
// respondía en ~3 ms vs ~220 ms de uno existente (enumeración por timing).
const DUMMY_HASH = bcrypt.hashSync("disclone-timing-dummy-password", 12);

function createRefreshToken(userId) {
  const token = randomToken();
  const expires = now() + 30 * 24 * 60 * 60 * 1000;
  db.prepare("INSERT INTO refresh_tokens (token, user_id, expires_at) VALUES (?,?,?)").run(
    sha256(token),
    userId,
    expires
  );
  return { token, expires };
}

function issueTokens(user) {
  const access = signAccessToken(user);
  const { token: refresh } = createRefreshToken(user.id);
  return { accessToken: access, refreshToken: refresh };
}

// POST /api/auth/register
router.post("/register", async (req, res) => {
  const parsed = RegisterSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: registerError(parsed) });
  const { username, email, password } = parsed.data;

  // R2 (ítem 8, plan ronda 2): 409s SEPARADOS — un mensaje genérico no deja
  // a la UI resaltar qué campo está duplicado (username vs email).
  const byUsername = db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").get(username);
  if (byUsername) return res.status(409).json({ error: "Ese nombre de usuario ya existe", field: "username" });
  const byEmail = db.prepare("SELECT id FROM users WHERE email = ? COLLATE NOCASE").get(email);
  if (byEmail) return res.status(409).json({ error: "Ese email ya está registrado", field: "email" });

  const hash = await bcrypt.hash(password, 12);
  // Prefer the client-generated X25519 public key (enables true E2E DMs).
  const publicKey = parsed.data.publicKey || generateKeyPair().publicKey;
  const discriminator = genDiscriminator();
  const t = now();

  const info = db
    .prepare(
      `INSERT INTO users (username, discriminator, email, password_hash, public_key, created_at, last_seen)
       VALUES (?,?,?,?,?,?,?)`
    )
    .run(username, discriminator, email, hash, publicKey, t, t);

  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(Number(info.lastInsertRowid));
  const user = rowToUser(row);
  const tokens = issueTokens(user);

  // Auto-create a "Home/DM" default state is handled client-side.
  res.status(201).json({ user, ...tokens });
});

// POST /api/auth/login
router.post("/login", loginFailLimiter, async (req, res) => {
  const parsed = LoginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos" });
  const { email, password } = parsed.data;

  const row = db.prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE").get(email);
  // Pentest #7: con email inexistente el handler respondía en ~3 ms (sin
  // bcrypt) frente a ~220 ms con email existente → enumeración por timing.
  // Ahora SIEMPRE se ejecuta un bcrypt.compare del mismo coste (dummy si no
  // hay fila), igualando el tiempo de respuesta en ambos casos.
  const ok = row
    ? await bcrypt.compare(password, row.password_hash)
    : (await bcrypt.compare(password, DUMMY_HASH), false);
  if (!row || !ok) return res.status(401).json({ error: "Credenciales incorrectas" });

  db.prepare("UPDATE users SET last_seen = ?, status = 'online' WHERE id = ?").run(now(), row.id);
  const user = rowToUser(row);
  const tokens = issueTokens(user);
  res.json({ user, ...tokens });
});

// POST /api/auth/refresh  (rotate refresh token, con ventana de gracia)
const REFRESH_GRACE_MS = 60_000; // si el token se rotó hace <60s, se acepta reutilizarlo
const CLEANUP_AFTER_MS = 7 * 24 * 3600 * 1000; // tokens rotados/huérfanos se purgan a los 7 días

router.post("/refresh", (req, res) => {
  const { refreshToken } = req.body || {};
  if (!refreshToken) return res.status(400).json({ error: "Falta refresh token" });
  const hashed = sha256(refreshToken);
  const stored = db.prepare("SELECT * FROM refresh_tokens WHERE token = ?").get(hashed);
  if (!stored || stored.expires_at < now()) {
    return res.status(401).json({ error: "Refresh token inválido" });
  }
  // Gracia anti-carrera: si el token ya fue rotado hace poco (ej. dos pestañas
  // renovando a la vez con el mismo token), se permite emitir otro par.
  // Si la rotación es antigua, es reutilización rancia → rechazar.
  if (stored.rotated_at && now() - stored.rotated_at > REFRESH_GRACE_MS) {
    return res.status(401).json({ error: "Refresh token inválido" });
  }
  // rotate: marca el viejo como rotado (se purga después, no inmediatamente)
  db.prepare("UPDATE refresh_tokens SET rotated_at = ? WHERE token = ?").run(now(), hashed);
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(stored.user_id);
  if (!row) return res.status(401).json({ error: "Usuario no encontrado" });
  const user = rowToUser(row);
  const tokens = issueTokens(user);

  // limpieza perezosa: expirados o rotados hace más de 7 días
  const t = now();
  db.prepare(
    "DELETE FROM refresh_tokens WHERE expires_at < ? OR (rotated_at IS NOT NULL AND rotated_at < ?)"
  ).run(t, t - CLEANUP_AFTER_MS);

  res.json({ user, ...tokens });
});

// POST /api/auth/logout  { refreshToken }
router.post("/logout", (req, res) => {
  const { refreshToken } = req.body || {};
  if (refreshToken) {
    db.prepare("DELETE FROM refresh_tokens WHERE token = ?").run(sha256(refreshToken));
  }
  // Pentest #9: antes el logout solo borraba el refresh token; el access
  // token seguía siendo válido 15 minutos más (un token copiado sobrevivía
  // al logout). Si la petición trae un Bearer válido, se incrementa
  // users.token_version y todo JWT emitido antes deja de funcionar ya.
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (token) {
    try {
      const payload = verifyAccessToken(token);
      db.prepare(
        "UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = ?"
      ).run(payload.sub);
      // Corta además las sesiones Socket.IO vivas del usuario (handshake
      // y requireAuth ya rechazan cualquier token de versión anterior).
      const io = req.app.get("io");
      if (io) disconnectUserSockets(io, payload.sub);
    } catch {
      // token caducado/inválido: no hay nada que revocar aquí (el refresh
      // anterior, si se envió, ya se ha borrado arriba).
    }
  }
  res.json({ ok: true });
});

export default router;