import { Router } from "express";
import { z } from "zod";
import { db, now } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { userCan, isMember, rowToPublic, canReadChannelRow } from "../lib/membership.js";
import { PERM } from "../lib/permissions.js";
import { deleteChannelWithFiles } from "../lib/cleanup.js";
import { enforceChannelAccess } from "../socket.js";

const router = Router();

function getIo(req) {
  try { return req.app.get("io"); } catch { return null; }
}

// Normalizes a channel name to the Discord style: lowercase, spaces →
// dashes, no weird characters. Returns "" if it ends up empty (invalid).
function sanitizeChannelName(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}\-_.]/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "")
    .slice(0, 100);
}

// R3-12 (round 3): DUPLICATE channel names within the same server
// (case-insensitive; the pentest found two "#general") made the UI
// ambiguous and impossible to navigate. Uniqueness is required PER
// channel type: a text "general" and a voice "General" can coexist
// (exactly what a new server creates), but not two channels of the SAME
// type with the same name (comparison is case-insensitive via COLLATE NOCASE).
function channelNameTaken(serverId, type, name, exceptChannelId = null) {
  const base =
    "SELECT id FROM channels WHERE server_id = ? AND type = ? AND name = ? COLLATE NOCASE";
  const rows =
    exceptChannelId == null
      ? db.prepare(base).all(serverId, type, name)
      : db.prepare(`${base} AND id != ?`).all(serverId, type, name, exceptChannelId);
  return rows.length > 0;
}

// Notifies ALL members of a server about a change in their channels
// (create/edit/delete). Emitted to each member's user:<id> rooms.
function broadcastChannelEvent(req, serverId, event, payload) {
  const io = getIo(req);
  if (!io || serverId == null) return;
  const rows = db
    .prepare("SELECT user_id FROM server_members WHERE server_id = ?")
    .all(serverId);
  for (const r of rows) io.to(`user:${r.user_id}`).emit(event, payload);
}

// R2-3 (round 2): friendship accepted in either direction. Used to
// require that ALL recipients of a group-dm be friends with the creator.
function areFriends(a, b) {
  return !!db
    .prepare(
      `SELECT 1 FROM friendships WHERE status='accepted'
       AND ((user_id=? AND friend_id=?) OR (user_id=? AND friend_id=?))`
    )
    .get(a, b, b, a);
}

// Emits an event to the user:<id> rooms of all members of a channel
// (DM/group). Used for channel:added / channel:removed.
function emitToChannelMembers(io, channelId, event, payload) {
  if (!io) return;
  const rows = db.prepare("SELECT user_id FROM channel_members WHERE channel_id = ?").all(channelId);
  for (const r of rows) io.to(`user:${r.user_id}`).emit(event, payload);
}

// Round 4 (U-4): public members of a DM/group channel (username, avatar
// and public keys). The GET /api/channels list and the channel:added
// event include them so the sidebar shows the conversation NAME from
// the first render. Before, the label was only resolved via channelMeta
// (filled in when OPENING the channel) → DMs showed as "MD" until entered.
export function dmChannelMembers(channelId) {
  return db
    .prepare("SELECT user_id FROM channel_members WHERE channel_id = ?")
    .all(channelId)
    .map((r) => {
      const u = db.prepare("SELECT * FROM users WHERE id = ?").get(r.user_id);
      return u ? rowToPublic(u) : null;
    })
    .filter(Boolean);
}

// R2-5 (round 2): validates a channel's parentId. Returns an error
// message or null. Rules: the category must exist, be type='category',
// belong to the SAME server, not be the channel itself, not already have
// a parent category (no chains), and a category cannot have a parent.
function validateParentChannel(serverId, channelId, newType, parentId) {
  if (parentId === channelId) return "Un canal no puede ser su propia categoría";
  const parent = db.prepare("SELECT * FROM channels WHERE id = ?").get(parentId);
  if (!parent || parent.type !== "category" || parent.server_id !== serverId)
    return "Categoría padre no encontrada en este servidor";
  if (parent.parent_id != null) return "Las categorías no pueden tener categoría padre";
  if (newType === "category") return "Una categoría no puede tener padre";
  return null;
}

// R2-1: converts permission names to a bitmask; null if any is unknown.
function permNamesToMask(names) {
  let mask = 0n;
  for (const n of names || []) {
    if (PERM[n] === undefined) return null;
    mask |= PERM[n];
  }
  return mask;
}

// Exported: friends.js reuses it (R3-5) to notify about the created DM
// when a friendship is accepted, with the same format as POST /channels/dm.
export function serializeChannel(c, userId) {
  return {
    id: c.id,
    serverId: c.server_id,
    name: c.name,
    type: c.type,
    topic: c.topic,
    position: c.position,
    parentId: c.parent_id,
    ownerId: c.owner_id,
    createdAt: c.created_at,
  };
}

// U-4 (round 4): DM/group channel with its members (for the label in the rail).
export function serializeChannelWithMembers(c, userId) {
  return { ...serializeChannel(c, userId), members: dmChannelMembers(c.id) };
}

// GET /api/channels/:id  (metadata + members for DMs)
router.get("/:id", requireAuth, (req, res) => {
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(req.params.id);
  if (!channel) return res.status(404).json({ error: "Canal no encontrado" });
  // Pentest #4 (same IDOR class): server channels require being a member
  // of the server; R2-1 additionally adds VIEW_CHANNEL (a deny overwrite
  // also hides metadata reading of THAT channel).
  if (!canReadChannelRow(channel, req.user.id))
    return res.status(403).json({ error: "Sin acceso" });
  let members = [];
  if (channel.server_id === null) {
    members = db
      .prepare("SELECT user_id FROM channel_members WHERE channel_id = ?")
      .all(channel.id)
      .map((r) => {
        const u = db.prepare("SELECT * FROM users WHERE id = ?").get(r.user_id);
        // Pentest #5: rowToPublic (no email); keeps publicKey because the
        // client uses it to encrypt E2E with the DM peer.
        return u ? rowToPublic(u) : null;
      })
      .filter(Boolean);
  }
  res.json({ channel: serializeChannel(channel, req.user.id), members });
});

// POST /api/servers/:serverId/channels
const ChannelSchema = z.object({
  name: z.string().min(1).max(100),
  type: z.enum(["text", "voice", "category"]).default("text"),
  topic: z.string().max(500).optional(),
  parentId: z.number().int().positive().optional(),
});
router.post("/server/:serverId", requireAuth, (req, res) => {
  const { serverId } = req.params;
  if (!userCan(serverId, req.user.id, "MANAGE_CHANNELS"))
    return res.status(403).json({ error: "Sin permiso MANAGE_CHANNELS" });
  const parsed = ChannelSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos" });
  const name = sanitizeChannelName(parsed.data.name);
  if (!name || name.length < 2) return res.status(400).json({ error: "Nombre de canal inválido (usa letras, números, - o _)" });
  // R3-12: no duplicate names of the same type in the server (409).
  if (channelNameTaken(Number(serverId), parsed.data.type, name))
    return res.status(409).json({ error: "Ya existe un canal con ese nombre en este servidor" });
  // R2-5 (round 2): parentId was only validated as a number: it could point
  // to a nonexistent channel, a channel from ANOTHER server, a channel that
  // is not a category, or to itself in PATCH → UI with channels hanging off
  // nothing. Now a real category from the same server is required.
  if (parsed.data.parentId != null) {
    const pErr = validateParentChannel(Number(serverId), null, parsed.data.type, parsed.data.parentId);
    if (pErr) return res.status(400).json({ error: pErr });
  }
  // the new channel is placed at the end of the server
  const maxPos = db
    .prepare("SELECT COALESCE(MAX(position), -1) p FROM channels WHERE server_id = ?")
    .get(serverId).p;
  const info = db
    .prepare("INSERT INTO channels (server_id, name, type, topic, parent_id, position, created_at) VALUES (?,?,?,?,?,?,?)")
    .run(serverId, name, parsed.data.type, parsed.data.topic || "", parsed.data.parentId || null, maxPos + 1, now());
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(Number(info.lastInsertRowid));
  const payload = { channel: serializeChannel(channel, req.user.id) };
  broadcastChannelEvent(req, Number(serverId), "channel:create", payload);
  res.status(201).json(payload);
});

// PATCH /api/channels/:id  (rename / topic / position / category)
const PatchSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  topic: z.string().max(500).optional(),
  position: z.number().int().min(0).optional(),
  parentId: z.number().int().positive().nullable().optional(),
});
router.patch("/:id", requireAuth, (req, res) => {
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(req.params.id);
  if (!channel) return res.status(404).json({ error: "Canal no encontrado" });
  if (channel.server_id !== null) {
    if (!userCan(channel.server_id, req.user.id, "MANAGE_CHANNELS"))
      return res.status(403).json({ error: "Sin permiso" });
  } else if (channel.owner_id !== req.user.id) {
    // DM/group: only its owner can edit it (group rename)
    return res.status(403).json({ error: "Sin permiso" });
  }
  const parsed = PatchSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos" });
  const { name, topic, position, parentId } = parsed.data;
  // R2-5: same validation as on creation (existing category, from the same
  // server, no self-parent, categories without parent).
  if (parentId !== undefined && parentId !== null) {
    const pErr = validateParentChannel(channel.server_id, channel.id, channel.type, parentId);
    if (pErr) return res.status(400).json({ error: pErr });
  }
  if (name !== undefined) {
    const clean = sanitizeChannelName(name);
    if (!clean || clean.length < 2) return res.status(400).json({ error: "Nombre de canal inválido" });
    // R3-12: uniqueness is also required when renaming (excluding the channel itself).
    if (
      channel.server_id !== null &&
      channelNameTaken(channel.server_id, channel.type, clean, channel.id)
    )
      return res.status(409).json({ error: "Ya existe un canal con ese nombre en este servidor" });
    db.prepare("UPDATE channels SET name = ? WHERE id = ?").run(clean, channel.id);
  }
  if (topic !== undefined) db.prepare("UPDATE channels SET topic = ? WHERE id = ?").run(topic, channel.id);
  if (position !== undefined) db.prepare("UPDATE channels SET position = ? WHERE id = ?").run(position, channel.id);
  if (parentId !== undefined) db.prepare("UPDATE channels SET parent_id = ? WHERE id = ?").run(parentId, channel.id);
  const updated = db.prepare("SELECT * FROM channels WHERE id = ?").get(channel.id);
  const payload = { channel: serializeChannel(updated, req.user.id) };
  broadcastChannelEvent(req, channel.server_id, "channel:update", payload);
  res.json(payload);
});

// DELETE /api/channels/:id
router.delete("/:id", requireAuth, (req, res) => {
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(req.params.id);
  if (!channel) return res.status(404).json({ error: "Canal no encontrado" });
  if (channel.server_id !== null) {
    if (!userCan(channel.server_id, req.user.id, "MANAGE_CHANNELS"))
      return res.status(403).json({ error: "Sin permiso" });
  } else if (channel.owner_id !== req.user.id) {
    return res.status(403).json({ error: "Sin permiso" });
  }

  // Full cleanup: attachments on disk + messages + the channel (the DB's
  // CASCADE deletes attachments/reactions/read_states/channel_members/overwrites
  // when the channel is deleted).
  deleteChannelWithFiles(channel.id);

  // Real-time notice: every member's UI updates the list and, if someone
  // was in a voice channel being deleted, the voice bar disconnects
  // (the client store calls voiceManager.leave()).
  const payload = { channelId: channel.id, serverId: channel.server_id, type: channel.type };
  broadcastChannelEvent(req, channel.server_id, "channel:delete", payload);
  res.json({ ok: true, channelId: channel.id });
});

// POST /api/channels/dm  { recipientId }  -> create or fetch 1:1 DM
const DmSchema = z.object({ recipientId: z.number().int().positive() });
router.post("/dm", requireAuth, (req, res) => {
  const parsed = DmSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "recipientId requerido" });
  const recipientId = parsed.data.recipientId;
  if (recipientId === req.user.id) return res.status(400).json({ error: "No puedes MD contigo mismo" });
  if (!db.prepare("SELECT 1 FROM users WHERE id = ?").get(recipientId))
    return res.status(404).json({ error: "Usuario no encontrado" });
  // find existing DM between the two
  const existing = db
    .prepare(
      `SELECT c.* FROM channels c
       JOIN channel_members a ON a.channel_id = c.id AND a.user_id = ?
       JOIN channel_members b ON b.channel_id = c.id AND b.user_id = ?
       WHERE c.type = 'dm'`
    )
    .get(req.user.id, recipientId);
  if (existing) return res.json({ channel: serializeChannelWithMembers(existing, req.user.id) });

  const t = now();
  const info = db
    .prepare("INSERT INTO channels (name, type, created_at, owner_id) VALUES (?, 'dm', ?, ?)")
    .run(`dm-${req.user.id}-${recipientId}`, t, req.user.id);
  const channelId = Number(info.lastInsertRowid);
  // R2-4: joined_at allows sorting by seniority (group transfer).
  const stmt = db.prepare("INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?,?,?)");
  stmt.run(channelId, req.user.id, t);
  stmt.run(channelId, recipientId, t);
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(channelId);
  const payload = { channel: serializeChannelWithMembers(channel, req.user.id) };
  // R2-3: the recipient (on another device) learns INSTANTLY that a new
  // DM exists — before they only saw it on reload (no event was received).
  emitToChannelMembers(getIo(req), channelId, "channel:added", payload);
  res.status(201).json(payload);
});

// POST /api/channels/group-dm  { recipientIds: [] , name? }
const GroupDmSchema = z.object({
  recipientIds: z.array(z.number().int().positive()).min(1).max(50),
  name: z.string().max(100).optional(),
});
router.post("/group-dm", requireAuth, (req, res) => {
  const parsed = GroupDmSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "recipientIds requerido" });
  const recipientIds = Array.from(new Set(parsed.data.recipientIds)).filter((id) => id !== req.user.id);
  const name = parsed.data.name;
  if (recipientIds.length === 0) return res.status(400).json({ error: "Selecciona al menos un miembro" });
  // validate that all exist
  for (const id of recipientIds) {
    if (!db.prepare("SELECT 1 FROM users WHERE id = ?").get(id))
      return res.status(404).json({ error: `Usuario ${id} no encontrado` });
  }
  // R2-3 (round 2): a group-dm required being a member of… nothing: any
  // authenticated user could put ANY stranger into a group (they would
  // receive its messages/notifications without consent). Now all
  // recipients must be an ACCEPTED friendship of the creator.
  for (const id of recipientIds) {
    if (!areFriends(req.user.id, id))
      return res.status(403).json({ error: `No tienes amistad aceptada con el usuario ${id}` });
  }
  const ids = [req.user.id, ...recipientIds];
  const t = now();
  const info = db
    .prepare("INSERT INTO channels (name, type, created_at, owner_id) VALUES (?, 'group_dm', ?, ?)")
    .run(name || "Grupo", t, req.user.id);
  const channelId = Number(info.lastInsertRowid);
  const stmt = db.prepare("INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?,?,?)");
  for (const uid of ids) stmt.run(channelId, uid, t);
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(channelId);
  const payload = { channel: serializeChannelWithMembers(channel, req.user.id) };
  // R2-3: each member (on their other devices) receives the group instantly.
  emitToChannelMembers(getIo(req), channelId, "channel:added", payload);
  res.status(201).json(payload);
});

// GET /api/channels  (all DM channels for the user)
router.get("/", requireAuth, (req, res) => {
  const rows = db
    .prepare(
      `SELECT c.* FROM channels c
       JOIN channel_members m ON m.channel_id = c.id
       WHERE m.user_id = ? AND c.server_id IS NULL`
    )
    .all(req.user.id);
  // U-4 (round 4): each DM includes its members → the rail shows the
  // person/group name from the first render (without waiting to open it).
  res.json({ channels: rows.map((c) => serializeChannelWithMembers(c, req.user.id)) });
});

// ---------- R2-4 (round 2): leaving a DM / group-dm ----------
// DELETE /api/channels/:id/members/me
// Before, a DM/group only disappeared if its owner deleted the account;
// there was no way to "leave" a conversation. Rules:
//  - server channels… NO (dm/group_dm); those are managed
//    by server membership;
//  - if you end up as the ONLY member deleting → the channel is removed
//    (with its files on disk);
//  - if the owner leaves and members remain → ownership passes to the
//    OLDEST member (before, owner_id stayed with someone outside the group).
router.delete("/:id/members/me", requireAuth, (req, res) => {
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(req.params.id);
  if (!channel) return res.status(404).json({ error: "Canal no encontrado" });
  if (channel.server_id !== null)
    return res.status(400).json({ error: "Los canales de servidor no se abandonan por este endpoint" });
  const mine = db
    .prepare("SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?")
    .get(channel.id, req.user.id);
  if (!mine) return res.status(404).json({ error: "No eres miembro de este canal" });

  const io = getIo(req);
  const remaining = db
    .prepare("SELECT user_id FROM channel_members WHERE channel_id = ? AND user_id != ?")
    .all(channel.id, req.user.id);

  if (remaining.length === 0) {
    // Last member → the channel disappears completely.
    if (io)
      emitToChannelMembers(io, channel.id, "channel:removed", {
        channelId: channel.id,
        serverId: null,
        type: channel.type,
      });
    deleteChannelWithFiles(channel.id);
    return res.json({ ok: true, deleted: true, channelId: channel.id });
  }

  db.prepare("DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?").run(channel.id, req.user.id);

  // Ownership transfer if the owner leaves (dm and group_dm).
  let newOwnerId = null;
  if (channel.owner_id === req.user.id) {
    const heir = db
      .prepare(
        `SELECT user_id FROM channel_members WHERE channel_id = ?
         ORDER BY COALESCE(joined_at, 0) ASC, user_id ASC LIMIT 1`
      )
      .get(channel.id);
    if (heir) {
      db.prepare("UPDATE channels SET owner_id = ? WHERE id = ?").run(heir.user_id, channel.id);
      newOwnerId = heir.user_id;
    }
  }

  if (io)
    emitToChannelMembers(io, channel.id, "channel:removed", {
      channelId: channel.id,
      serverId: null,
      type: channel.type,
    });
  res.json({ ok: true, deleted: false, channelId: channel.id, newOwnerId });
});

// ---------- R2-4: remove a member from a group-dm ----------
// DELETE /api/channels/:id/members/:userId  (group owner only)
router.delete("/:id/members/:userId", requireAuth, (req, res) => {
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(req.params.id);
  if (!channel) return res.status(404).json({ error: "Canal no encontrado" });
  if (channel.type !== "group_dm")
    return res.status(400).json({ error: "Solo los grupos admiten quitar miembros" });
  if (channel.owner_id !== req.user.id)
    return res.status(403).json({ error: "Solo el owner del grupo puede quitar miembros" });
  const targetId = Number(req.params.userId);
  if (!Number.isInteger(targetId) || targetId <= 0) return res.status(400).json({ error: "userId inválido" });
  // The owner CANNOT remove themselves with this (that is "leaving").
  if (targetId === req.user.id)
    return res.status(400).json({ error: "No puedes quitarte a ti mismo (usa salir del grupo)" });
  const inGroup = db
    .prepare("SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?")
    .get(channel.id, targetId);
  if (!inGroup) return res.status(404).json({ error: "El usuario no está en el grupo" });

  db.prepare("DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?").run(channel.id, targetId);
  const io = getIo(req);
  if (io)
    io.to(`user:${targetId}`).emit("channel:removed", {
      channelId: channel.id,
      serverId: null,
      type: "group_dm",
    });
  res.json({ ok: true, channelId: channel.id, removedUserId: targetId });
});

// ---------- R2-1 (round 2): per-channel permission overwrites ----------
// PUT /api/channels/:id/permissions/:targetId  { targetType, allow[], deny[] }
// DELETE /api/channels/:id/permissions/:targetId?targetType=role|member
// allow/deny are ARRAYS OF PERMISSION NAMES (VIEW_CHANNEL, SEND_MESSAGES…).
// Empty allow+deny ⇒ deletes the overwrite (falls back to role permissions).
const OverwriteSchema = z.object({
  targetType: z.enum(["role", "member"]),
  allow: z.array(z.string()).max(30).optional(),
  deny: z.array(z.string()).max(30).optional(),
});

function overwriteContext(req, res) {
  // Returns { channel, serverId } or null if the error was already sent.
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(req.params.id);
  if (!channel) {
    res.status(404).json({ error: "Canal no encontrado" });
    return null;
  }
  if (channel.server_id === null) {
    res.status(400).json({ error: "Los DMs no tienen overwrites de permisos" });
    return null;
  }
  if (!userCan(channel.server_id, req.user.id, "MANAGE_ROLES")) {
    res.status(403).json({ error: "Sin permiso MANAGE_ROLES" });
    return null;
  }
  return { channel };
}

router.put("/:id/permissions/:targetId", requireAuth, (req, res) => {
  const ctx = overwriteContext(req, res);
  if (!ctx) return;
  const { channel } = ctx;
  const parsed = OverwriteSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos (targetType, allow[], deny[])" });
  const targetId = Number(req.params.targetId);
  if (!Number.isInteger(targetId) || targetId <= 0) return res.status(400).json({ error: "targetId inválido" });
  const { targetType, allow, deny } = parsed.data;
  if (targetType === "role") {
    if (!db.prepare("SELECT 1 FROM roles WHERE id = ? AND server_id = ?").get(targetId, channel.server_id))
      return res.status(400).json({ error: "El rol no existe en este servidor" });
  } else if (!isMember(channel.server_id, targetId)) {
    return res.status(400).json({ error: "El usuario no es miembro del servidor" });
  }
  const allowMask = permNamesToMask(allow);
  const denyMask = permNamesToMask(deny);
  if (allowMask === null || denyMask === null)
    return res.status(400).json({ error: "Nombre de permiso desconocido" });

  if (allowMask === 0n && denyMask === 0n) {
    db.prepare("DELETE FROM channel_overwrites WHERE channel_id = ? AND target_type = ? AND target_id = ?")
      .run(channel.id, targetType, targetId);
  } else {
    db.prepare(
      `INSERT INTO channel_overwrites (channel_id, target_type, target_id, allow, deny) VALUES (?,?,?,?,?)
       ON CONFLICT (channel_id, target_type, target_id)
       DO UPDATE SET allow = excluded.allow, deny = excluded.deny`
    ).run(channel.id, targetType, targetId, Number(allowMask), Number(denyMask));
  }
  broadcastChannelEvent(req, channel.server_id, "channel:overwrites", {
    channelId: channel.id,
    serverId: channel.server_id,
  });
  // R2-1: evict from the socket rooms those who LOST access
  // (otherwise they would keep receiving message:new in real time).
  enforceChannelAccess(getIo(req));
  res.json({ ok: true, channelId: channel.id, targetType, targetId });
});

router.delete("/:id/permissions/:targetId", requireAuth, (req, res) => {
  const ctx = overwriteContext(req, res);
  if (!ctx) return;
  const { channel } = ctx;
  const targetType = req.query.targetType === "member" ? "member" : req.query.targetType === "role" ? "role" : null;
  if (!targetType) return res.status(400).json({ error: "Falta targetType (role|member)" });
  const targetId = Number(req.params.targetId);
  if (!Number.isInteger(targetId) || targetId <= 0) return res.status(400).json({ error: "targetId inválido" });
  db.prepare("DELETE FROM channel_overwrites WHERE channel_id = ? AND target_type = ? AND target_id = ?")
    .run(channel.id, targetType, targetId);
  broadcastChannelEvent(req, channel.server_id, "channel:overwrites", {
    channelId: channel.id,
    serverId: channel.server_id,
  });
  enforceChannelAccess(getIo(req));
  res.json({ ok: true, channelId: channel.id, targetType, targetId });
});

export default router;