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

// Pentest #18: the device's X25519 public key must have the canonical
// base64 format of exactly 32 bytes (before only typeof+length were checked;
// unrecoverable garbage could be stored, breaking E2E DMs).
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

// DELETE /api/users/me  (DELETE ACCOUNT — requires password)
// Strict rate limit: prevents brute force of the confirmation password.
const deleteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiados intentos, espera 15 minutos" },
});

// R2-9 (round 2): account deletion has an optional map of
// transfers { servers: {serverId: newOwnerId}, channels: {channelId:
// newOwnerId} } for groups the user owns. EVERYTHING is VALIDATED
// before mutating anything (if a destination is invalid → 400 and the account stays
// intact). Without an explicit transfer:
//  - own server → it is DELETED (no automatic heir: Discord requires
//    transfer or deletion; before it was inherited "by the oldest" silently);
//  - own group_dm → automatic heir to the OLDEST member or deleted if
//    no one remains;
//  - own 1:1 DM / server channel → owner_id = NULL.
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

  // ---- PRE-VALIDATION (before touching anything) ----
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

  // 1) Disconnect all their sockets (voice/presence cleanup via socket.js's
  //    disconnect handler; the other peers see voice:peer-left).
  disconnectUserSockets(io, me);

  // 2) My messages (with their attachments on disk) and reactions.
  const myMsgs = db.prepare("SELECT id FROM messages WHERE author_id = ?").all(me);
  for (const m of myMsgs) {
    const atts = db.prepare("SELECT url FROM attachments WHERE message_id = ?").all(m.id);
    for (const a of atts) unlinkUploadFile(a.url);
    db.prepare("DELETE FROM messages WHERE id = ?").run(m.id); // cascade: attachments, reactions
  }

  // 3) Avatar file.
  if (row.avatar_url) unlinkUploadFile(row.avatar_url);

  // 4) Servers: explicit transfers first…
  for (const [sidStr, newOwnerId] of Object.entries(transfers.servers || {})) {
    db.prepare("UPDATE servers SET owner_id = ? WHERE id = ?").run(newOwnerId, Number(sidStr));
  }
  // …and the ones left (no transfer) are DELETED with their files.
  const owned = db.prepare("SELECT id FROM servers WHERE owner_id = ?").all(me);
  for (const s of owned) {
    const memberIds = db
      .prepare("SELECT user_id FROM server_members WHERE server_id = ?")
      .all(s.id)
      .map((r) => r.user_id);
    deleteServerWithFiles(s.id); // cascade: channels, roles, members, invites, bans
    if (io) for (const uid of memberIds) io.to(`user:${uid}`).emit("server:deleted", { serverId: s.id });
  }

  // 5) Groups (group_dm) I own:
  const myGroups = db
    .prepare("SELECT * FROM channels WHERE type = 'group_dm' AND owner_id = ?")
    .all(me);
  for (const g of myGroups) {
    const explicit = transfers.channels?.[String(g.id)];
    if (explicit) {
      db.prepare("UPDATE channels SET owner_id = ? WHERE id = ?").run(explicit, g.id);
      continue;
    }
    // No transfer: automatic heir to the OLDEST member remaining (I am
    // still a member; excluded).
    const heir = db
      .prepare(
        `SELECT user_id FROM channel_members WHERE channel_id = ? AND user_id != ?
         ORDER BY COALESCE(joined_at, 0) ASC, user_id ASC LIMIT 1`
      )
      .get(g.id, me);
    if (heir) db.prepare("UPDATE channels SET owner_id = ? WHERE id = ?").run(heir.user_id, g.id);
    else deleteChannelWithFiles(g.id); // group with no one else → disappears
  }
  // 1:1 DMs and server channels whose ownership was mine → NULL (the channel
  // keeps existing for the rest of the members; CASCADE will delete my
  // membership when the users row is removed).
  db.prepare("UPDATE channels SET owner_id = NULL WHERE owner_id = ? AND type != 'group_dm'").run(me);

  // 6) Invites I created.
  db.prepare("DELETE FROM invites WHERE creator_id = ?").run(me);

  // 7) The user row. The FK ON DELETE CASCADE deletes in cascade:
  //    refresh_tokens, server_members, channel_members, read_states,
  //    friendships, reactions and user_device_keys (R3-1: per-
  //    device keys) — the user's own were already deleted above.
  db.prepare("DELETE FROM users WHERE id = ?").run(me);

  res.json({ ok: true });
});

// R2-10 (round 2): in LIKE, `%` and `_` are wildcards. A search without
// escaping "100%" matched EVERYTHING and "a_b" matched "axb" (wrong
// results and user enumeration). \, % and _ are escaped and
// ESCAPE '\' is declared (the column is collated NOCASE explicitly).
function escapeLike(s) {
  return s.replace(/[\\%_]/g, "\\$&");
}

// GET /api/users/search?q=...  (global search; defined BEFORE /:id)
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
      // Pentest #5: rowToPublic from the start (before, rowToUser was used
      // and the email was removed afterwards; now it simply does not exist).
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
  // Pentest #5: public profile WITHOUT email (before, any user's email was
  // exposed by enumerating sequential ids). Only /users/me returns
  // the user's own email.
  res.json({ user: rowToPublic(row) });
});

// PUT /api/users/me/key  { publicKey, deviceId? }  (set/rotate E2E public key)
const KeySchema = z.object({
  publicKey: z.string().refine(isX25519PubB64, {
    message: "publicKey debe ser una clave X25519 en base64 canónico (32 bytes)",
  }),
  // R3-1: stable device identifier (generated by the client).
  // Without it only the main key is stored (compatibility with old
  // clients); with it, the key OF THAT DEVICE is also registered/renewed
  // in user_device_keys (upsert), allowing several keys per user.
  deviceId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/).optional(),
});
router.put("/me/key", requireAuth, (req, res) => {
  // Pentest #18: only typeof+minimum length were validated; any string
  // of ≥10 characters was stored and silently broke E2E DMs.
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
      // deletes the previous avatar to avoid orphans on disk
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