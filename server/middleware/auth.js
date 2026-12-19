import jwt from "jsonwebtoken";
import { config } from "../config.js";
import { db, rowToUser } from "../db.js";

export function signAccessToken(user) {
  // Pentest #9: the `tv` claim (token version) allows revoking sessions.
  // Logout increments users.token_version and every JWT signed with an
  // older version becomes invalid immediately (without waiting the 15 min).
  return jwt.sign(
    { sub: user.id, username: user.username, tv: user.tokenVersion ?? 0 },
    config.jwt.accessSecret,
    { expiresIn: config.jwt.accessTtl }
  );
}

export function verifyAccessToken(token) {
  return jwt.verify(token, config.jwt.accessSecret);
}

// Express middleware: requires a valid Bearer access token.
export function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "No autenticado" });
  try {
    const payload = verifyAccessToken(token);
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(payload.sub);
    if (!row) return res.status(401).json({ error: "Usuario no encontrado" });
    // Pentest #9: revoked session (logout) → the token's tv must match
    // the current version. Old tokens (without the tv claim) are rejected.
    if ((payload.tv ?? -1) !== (row.token_version ?? 0))
      return res.status(401).json({ error: "Sesión revocada, vuelve a iniciar sesión" });
    req.user = rowToUser(row);
    next();
  } catch {
    return res.status(401).json({ error: "Token inválido o expirado" });
  }
}