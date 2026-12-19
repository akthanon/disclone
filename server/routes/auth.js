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

// B7 (QA 2026-12-18): BUSINESS validation messages in Spanish — previously
// `error.issues[0].message` was returned as-is and English technical jargon
// ("Too small: expected string to have >=2 characters", "Invalid input…")
// reached the UI mixed with the Spanish errors.
const RegisterSchema = z.object({
  username: z
    .string()
    .min(2, "El nombre de usuario debe tener al menos 2 caracteres")
    .max(32, "El nombre de usuario no puede superar 32 caracteres")
    .regex(/^[a-zA-Z0-9_.]+$/, "El nombre de usuario solo admite letras, números, _ o ."),
  email: z.string().email("El email no tiene un formato válido"),
  // B8 (QA 2026-12-18): "        " (8 spaces) was accepted as a password.
  // Now at least one non-space character is required.
  password: z
    .string()
    .min(8, "La contraseña debe tener al menos 8 caracteres")
    .max(128, "La contraseña no puede superar 128 caracteres")
    .refine((v) => /\S/.test(v), { message: "La contraseña no puede contener solo espacios" }),
  // Client-generated X25519 public key (base64) for E2E DMs. Pentest #18:
  // the format is validated (previously any non-empty string was accepted).
  publicKey: z.string().refine(isX25519PubB64, {
    message: "publicKey debe ser una clave X25519 en base64 canónico (32 bytes)",
  }).optional(),
});

const LoginSchema = z.object({
  email: z.string().email("El email no tiene un formato válido"),
  password: z.string().min(1, "Falta la contraseña"),
});

// B7: safety net — if an issue survives without its own message (e.g.
// a new field), it degrades to a Spanish business message instead of
// letting Zod's English jargon slip through.
function registerError(parsed) {
  const issue = parsed.error?.issues?.[0];
  const msg = issue?.message || "";
  const looksTechnical =
    !msg || /^(Invalid|Too |At least|Expected|String|Number|Boolean|Array|Object)/i.test(msg);
  return looksTechnical ? "Datos inválidos: revisa el formulario" : msg;
}

// B2 (QA 2026-12-18): 12 consecutive failed attempts all returned 401
// with no lockout → password brute force was feasible. Now: max. 5
// FAILED attempts per minute per (IP + email). Successful logins do NOT
// count (skipSuccessfulRequests), so normal use and the test suites
// (successful logins, unique emails) are unaffected. The global authLimiter
// (50/15min per IP+email in index.js) remains as a safety net.
const loginFailLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${req.ip}:${String(req.body?.email || "").toLowerCase()}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiados intentos fallidos, espera un minuto" },
});

// Pentest #7: bcrypt hash of a placeholder (cost 12, same as real
// passwords). When the email does NOT exist, bcrypt.compare is run against
// it so the response time is ~constant: without this, a nonexistent email
// responded in ~3 ms vs ~220 ms for an existing one (enumeration by timing).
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

  // R2 (item 8, round 2 plan): SEPARATE 409s — a generic message does not
  // let the UI highlight which field is duplicated (username vs email).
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
  // Pentest #7: with a nonexistent email the handler responded in ~3 ms (no
  // bcrypt) vs ~220 ms with an existing email → enumeration by timing.
  // Now a bcrypt.compare of the same cost is ALWAYS run (dummy if there is
  // no row), equalizing the response time in both cases.
  const ok = row
    ? await bcrypt.compare(password, row.password_hash)
    : (await bcrypt.compare(password, DUMMY_HASH), false);
  if (!row || !ok) return res.status(401).json({ error: "Credenciales incorrectas" });

  db.prepare("UPDATE users SET last_seen = ?, status = 'online' WHERE id = ?").run(now(), row.id);
  const user = rowToUser(row);
  const tokens = issueTokens(user);
  res.json({ user, ...tokens });
});

// POST /api/auth/refresh  (rotate refresh token, with grace window)
const REFRESH_GRACE_MS = 60_000; // if the token was rotated <60s ago, reusing it is accepted
const CLEANUP_AFTER_MS = 7 * 24 * 3600 * 1000; // rotated/orphaned tokens are purged after 7 days

router.post("/refresh", (req, res) => {
  const { refreshToken } = req.body || {};
  if (!refreshToken) return res.status(400).json({ error: "Falta refresh token" });
  const hashed = sha256(refreshToken);
  const stored = db.prepare("SELECT * FROM refresh_tokens WHERE token = ?").get(hashed);
  if (!stored || stored.expires_at < now()) {
    return res.status(401).json({ error: "Refresh token inválido" });
  }
  // Anti-race grace: if the token was already rotated recently (e.g. two tabs
  // refreshing at the same time with the same token), issuing another pair is
  // allowed. If the rotation is old, it is stale reuse → reject.
  if (stored.rotated_at && now() - stored.rotated_at > REFRESH_GRACE_MS) {
    return res.status(401).json({ error: "Refresh token inválido" });
  }
  // rotate: marks the old one as rotated (purged later, not immediately)
  db.prepare("UPDATE refresh_tokens SET rotated_at = ? WHERE token = ?").run(now(), hashed);
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(stored.user_id);
  if (!row) return res.status(401).json({ error: "Usuario no encontrado" });
  const user = rowToUser(row);
  const tokens = issueTokens(user);

  // lazy cleanup: expired or rotated more than 7 days ago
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
  // Pentest #9: previously logout only deleted the refresh token; the access
  // token stayed valid for 15 more minutes (a copied token survived the
  // logout). If the request carries a valid Bearer, users.token_version is
  // incremented and every JWT issued before it stops working immediately.
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (token) {
    try {
      const payload = verifyAccessToken(token);
      db.prepare(
        "UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = ?"
      ).run(payload.sub);
      // Also kills the user's live Socket.IO sessions (the handshake
      // and requireAuth already reject any token from an earlier version).
      const io = req.app.get("io");
      if (io) disconnectUserSockets(io, payload.sub);
    } catch {
      // expired/invalid token: there is nothing to revoke here (the previous
      // refresh, if it was sent, was already deleted above).
    }
  }
  res.json({ ok: true });
});

export default router;