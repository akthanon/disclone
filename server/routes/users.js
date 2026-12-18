import { Router } from "express";
import { z } from "zod";
import bcrypt from "bcryptjs";
import rateLimit from "express-rate-limit";
import { db, now, rowToUser } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { rowToPublic } from "../lib/membership.js";
import { unlinkUploadFile } from "../lib/upload.js";
import { deleteServerWithFiles, deleteChannelWithFiles } from "../lib/cleanup.js";
import { disconnectUserSockets } from "../socket.js";

const router = Router();

// Pentest #18: la clave pública X25519 del dispositivo debe tener formato
// base64 canónico de 32 bytes exactos (antes solo se pedía typeof+longitud,
// se podía guardar basura irrecoverable que rompía los DMs E2E).
function isX25519PubB64(v) {
  if (typeof v !== "string" || !/^[A-Za-z0-9+/]{43}={0,1}$/.test(v)) return false;
  try {
    return Buffer.from(v, "base64").length === 32;
  } catch {
    return false;
  }
}

// GET /api/users/me
router.get("/me", requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// PATCH /api/users/me  (update profile)
const UpdateSchema = z.object({
  username: z.string().min(2).max(32).optional(),
  bio: z.string().max(500).optional(),
  customStatus: z.string().max(128).optional(),
  status: z.enum(["online", "idle", "dnd", "invisible", "offline"]).optional(),
});
router.patch("/me", requireAuth, (req, res) => {
  const parsed = UpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos" });
  const u = parsed.data;
  const sets = [];
  const vals = [];
  if (u.username !== undefined) {
    const clash = db
      .prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id != ?")
      .get(u.username, req.user.id);
    if (clash) return res.status(409).json({ error: "Ese nombre de usuario ya existe" });
    sets.push("username = ?");
    vals.push(u.username);
  }
  if (u.bio !== undefined) { sets.push("bio = ?"); vals.push(u.bio); }
  if (u.customStatus !== undefined) { sets.push("custom_status = ?"); vals.push(u.customStatus); }
  if (u.status !== undefined) { sets.push("status = ?"); vals.push(u.status); }
  if (sets.length) {
    vals.push(req.user.id);
    db.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
  }
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  res.json({ user: rowToUser(row) });
});

// DELETE /api/users/me  (ELIMINAR CUENTA — requiere contraseña)
// Rate-limit estricto: evita fuerza bruta de la contraseña de confirmación.
const deleteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiados intentos, espera 15 minutos" },
});

// R2-9 (ronda 2): el borrado de cuenta tiene un mapa opcional de
// transferencias { servers: {serverId: nuevoOwnerId}, channels: {channelId:
// nuevoOwnerId} } para grupos de los que el usuario es owner. Se VALIDA TODO
// antes de mutar nada (si un destino no es válido → 400 y la cuenta sigue
// intacta). Sin transfer explícita:
//  - servidor propio → se ELIMINA (sin heir automático: Discord exige
//    transferencia o borrado; antes se hereda "al más antiguo" en silencio);
//  - group_dm propio → heir automático al miembro MÁS ANTIGUO o se borra si
//    no queda nadie;
//  - DM 1:1 / canal de servidor propio → owner_id = NULL.
const DeleteSchema = z.object({
  password: z.string().min(1).max(128),
  transfers: z
    .object({
      servers: z.record(z.coerce.number().int().positive()).optional(),
      channels: z.record(z.coerce.number().int().positive()).optional(),
    })
    .optional(),
});

router.delete("/me", requireAuth, deleteLimiter, async (req, res) => {
  const parsed = DeleteSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "Falta la contraseña" });

  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  if (!row) return res.status(404).json({ error: "Usuario no encontrado" });
  const ok = await bcrypt.compare(parsed.data.password, row.password_hash);
  if (!ok) return res.status(403).json({ error: "Contraseña incorrecta" });

  const me = req.user.id;
  const transfers = parsed.data.transfers || { servers: {}, channels: {} };

  // ---- VALIDACIÓN PREVIA (antes de tocar nada) ----
  for (const [sidStr, newOwnerId] of Object.entries(transfers.servers || {})) {
    const sid = Number(sidStr);
    const srv = db.prepare("SELECT * FROM servers WHERE id = ?").get(sid);
    if (!srv || srv.owner_id !== me)
      return res.status(400).json({ error: `Transferencia inválida: el servidor ${sid} no es tuyo` });
    if (newOwnerId === me)
      return res.status(400).json({ error: `Transferencia inválida: el servidor ${sid} no puede transferirse a ti mismo` });
    if (!db.prepare("SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?").get(sid, newOwnerId))
      return res.status(400).json({ error: `Transferencia inválida: el usuario ${newOwnerId} no es miembro del servidor ${sid}` });
  }
  for (const [cidStr, newOwnerId] of Object.entries(transfers.channels || {})) {
    const cid = Number(cidStr);
    const ch = db.prepare("SELECT * FROM channels WHERE id = ?").get(cid);
    if (!ch || ch.type !== "group_dm" || ch.owner_id !== me)
      return res.status(400).json({ error: `Transferencia inválida: el grupo ${cid} no es tuyo` });
    if (newOwnerId === me)
      return res.status(400).json({ error: `Transferencia inválida: el grupo ${cid} no puede transferirse a ti mismo` });
    if (!db.prepare("SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?").get(cid, newOwnerId))
      return res.status(400).json({ error: `Transferencia inválida: el usuario ${newOwnerId} no está en el grupo ${cid}` });
  }

  let io = null;
  try { io = req.app.get("io"); } catch {}

  // 1) Desconectar todos sus sockets (limpieza de voz/presence vía el
  //    handler disconnect de socket.js; los demás peers ven voice:peer-left).
  disconnectUserSockets(io, me);

  // 2) Mis mensajes (con sus adjuntos en disco) y reacciones.
  const myMsgs = db.prepare("SELECT id FROM messages WHERE author_id = ?").all(me);
  for (const m of myMsgs) {
    const atts = db.prepare("SELECT url FROM attachments WHERE message_id = ?").all(m.id);
    for (const a of atts) unlinkUploadFile(a.url);
    db.prepare("DELETE FROM messages WHERE id = ?").run(m.id); // cascade: attachments, reactions
  }

  // 3) Archivo de avatar.
  if (row.avatar_url) unlinkUploadFile(row.avatar_url);

  // 4) Servidores: transfers explícitas primero…
  for (const [sidStr, newOwnerId] of Object.entries(transfers.servers || {})) {
    db.prepare("UPDATE servers SET owner_id = ? WHERE id = ?").run(newOwnerId, Number(sidStr));
  }
  // …y los que quedan (sin transfer) se ELIMINAN con sus archivos.
  const owned = db.prepare("SELECT id FROM servers WHERE owner_id = ?").all(me);
  for (const s of owned) {
    const memberIds = db
      .prepare("SELECT user_id FROM server_members WHERE server_id = ?")
      .all(s.id)
      .map((r) => r.user_id);
    deleteServerWithFiles(s.id); // cascade: canales, roles, miembros, invites, baneos
    if (io) for (const uid of memberIds) io.to(`user:${uid}`).emit("server:deleted", { serverId: s.id });
  }

  // 5) Grupos (group_dm) de los que soy owner:
  const myGroups = db
    .prepare("SELECT * FROM channels WHERE type = 'group_dm' AND owner_id = ?")
    .all(me);
  for (const g of myGroups) {
    const explicit = transfers.channels?.[String(g.id)];
    if (explicit) {
      db.prepare("UPDATE channels SET owner_id = ? WHERE id = ?").run(explicit, g.id);
      continue;
    }
    // Sin transfer: heir automático al miembro MÁS ANTIGUO que quede (yo
    // todavía estoy como miembro; se excluye).
    const heir = db
      .prepare(
        `SELECT user_id FROM channel_members WHERE channel_id = ? AND user_id != ?
         ORDER BY COALESCE(joined_at, 0) ASC, user_id ASC LIMIT 1`
      )
      .get(g.id, me);
    if (heir) db.prepare("UPDATE channels SET owner_id = ? WHERE id = ?").run(heir.user_id, g.id);
    else deleteChannelWithFiles(g.id); // grupo sin nadie más → desaparece
  }
  // DMs 1:1 y canales de servidor cuya propiedad era mía → NULL (el canal
  // sigue existiendo para el resto de miembros; CASCADE borrará mi
  // pertenencia al eliminar la fila de users).
  db.prepare("UPDATE channels SET owner_id = NULL WHERE owner_id = ? AND type != 'group_dm'").run(me);

  // 6) Invites que creé.
  db.prepare("DELETE FROM invites WHERE creator_id = ?").run(me);

  // 7) La fila del usuario. El FK ON DELETE CASCADE borra en cascada:
  //    refresh_tokens, server_members, channel_members, read_states,
  //    friendships, reactions y user_device_keys (R3-1: claves por
  //    dispositivo) — los propios ya borrados arriba.
  db.prepare("DELETE FROM users WHERE id = ?").run(me);

  res.json({ ok: true });
});

// R2-10 (ronda 2): en LIKE, `%` y `_` son comodines. Una búsqueda sin escapar
// de "100%" coincidía con TODO y "a_b" coincidía con "axb" (resultados
// erróneos y enumeración de usuarios). Se escapan \, % y _ y se declara
// ESCAPE '\' (la columna se colaciona NOCASE explícitamente).
function escapeLike(s) {
  return s.replace(/[\\%_]/g, "\\$&");
}

// GET /api/users/search?q=...  (búsqueda global; se define ANTES de /:id)
router.get("/search", requireAuth, (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 64);
  if (q.length < 2) return res.json({ users: [] });
  const me = req.user.id;
  const like = `%${escapeLike(q)}%`;
  const rows = db
    .prepare(
      `SELECT * FROM users
       WHERE username COLLATE NOCASE LIKE ? ESCAPE '\\'
          OR (username || '#' || discriminator) COLLATE NOCASE LIKE ? ESCAPE '\\'
       ORDER BY username LIMIT 12`
    )
    .all(like, like);
  const users = rows
    .filter((u) => u.id !== me)
    .map((u) => {
      // Pentest #5: rowToPublic desde el principio (antes se hacía rowToUser
      // y se borraba el email a posteriori; ahora simplemente no existe).
      const pub = rowToPublic(u);
      const f = db
        .prepare(
          "SELECT * FROM friendships WHERE (user_id=? AND friend_id=?) OR (user_id=? AND friend_id=?)"
        )
        .get(me, u.id, u.id, me);
      pub.friendship = f ? { status: f.status, outgoing: f.user_id === me } : null;
      return pub;
    });
  res.json({ users });
});

// GET /api/users/:id
router.get("/:id", requireAuth, (req, res) => {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Usuario no encontrado" });
  // Pentest #5: perfil público SIN email (antes se exponía el email de
  // cualquier usuario enumerando ids secuenciales). Solo /users/me devuelve
  // el email propio.
  res.json({ user: rowToPublic(row) });
});

// PUT /api/users/me/key  { publicKey, deviceId? }  (set/rotate E2E public key)
const KeySchema = z.object({
  publicKey: z.string().refine(isX25519PubB64, {
    message: "publicKey debe ser una clave X25519 en base64 canónico (32 bytes)",
  }),
  // R3-1: identificador estable del dispositivo (lo genera el cliente).
  // Sin él se guarda solo la clave principal (compatibilidad con clientes
  // antiguos); con él, además se registra/renueva la clave DE ESE dispositivo
  // en user_device_keys (upsert), permitiendo varias claves por usuario.
  deviceId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/).optional(),
});
router.put("/me/key", requireAuth, (req, res) => {
  // Pentest #18: se validaba solo typeof+longitud mínima; cualquier cadena
  // de ≥10 caracteres se guardaba y rompía los DMs E2E de forma silenciosa.
  const parsed = KeySchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
  db.prepare("UPDATE users SET public_key = ? WHERE id = ?").run(parsed.data.publicKey, req.user.id);
  if (parsed.data.deviceId) {
    db.prepare(
      `INSERT INTO user_device_keys (user_id, device_id, public_key, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, device_id)
       DO UPDATE SET public_key = excluded.public_key, created_at = excluded.created_at`
    ).run(req.user.id, parsed.data.deviceId, parsed.data.publicKey, now());
  }
  res.json({ ok: true });
});

// POST /api/users/me/avatar  (multipart)
export function makeAvatarRouter(upload, errorHandler) {
  const r = Router();
  const handlers = [
    requireAuth,
    upload.single("avatar"),
    (req, res) => {
      if (!req.file) return res.status(400).json({ error: "Archivo requerido" });
      const url = `/uploads/avatars/${req.file.filename}`;
      // borra el avatar anterior para no dejar huérfanos en disco
      const prev = db.prepare("SELECT avatar_url FROM users WHERE id = ?").get(req.user.id);
      if (prev?.avatar_url) unlinkUploadFile(prev.avatar_url);
      db.prepare("UPDATE users SET avatar_url = ? WHERE id = ?").run(url, req.user.id);
      res.json({ avatarUrl: url });
    },
  ];
  if (errorHandler) handlers.push(errorHandler);
  r.post("/", ...handlers);
  return r;
}

export default router;