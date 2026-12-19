import { Router } from "express";
import { z } from "zod";
import { db, now, rowToUser } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import {
  addMember,
  computePermissions,
  isMember,
  listServerMembers,
  serializeMember,
  userCan,
  canReadChannelRow,
} from "../lib/membership.js";
import { ADMINISTRATOR_ALL, DEFAULT_ROLE_PERMISSIONS } from "../lib/permissions.js";
import { randomToken } from "../lib/crypto.js";
import { deleteServerWithFiles } from "../lib/cleanup.js";
import crypto from "node:crypto";

const router = Router();

function serializeServer(server, userId) {
  return {
    id: server.id,
    name: server.name,
    iconUrl: server.icon_url,
    ownerId: server.owner_id,
    createdAt: server.created_at,
    memberCount: db
      .prepare("SELECT COUNT(*) c FROM server_members WHERE server_id = ?")
      .get(server.id).c,
  };
}

// GET /api/servers  (servers the user is a member of / owns)
router.get("/", requireAuth, (req, res) => {
  const rows = db
    .prepare(
      `SELECT s.* FROM servers s
       JOIN server_members m ON m.server_id = s.id
       WHERE m.user_id = ?
       UNION
       SELECT * FROM servers WHERE owner_id = ?`
    )
    .all(req.user.id, req.user.id);
  res.json({ servers: rows.map((s) => serializeServer(s, req.user.id)) });
});

// POST /api/servers
const CreateSchema = z.object({ name: z.string().min(1).max(100) });
router.post("/", requireAuth, (req, res) => {
  const parsed = CreateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Nombre requerido" });
  const t = now();
  const info = db
    .prepare("INSERT INTO servers (name, owner_id, created_at) VALUES (?,?,?)")
    .run(parsed.data.name, req.user.id, t);
  const serverId = Number(info.lastInsertRowid);

  // create default roles: @everyone + admin + member
  const everyone = db
    .prepare("INSERT INTO roles (server_id, name, color, position, permissions) VALUES (?,?,?,?,?)")
    .run(serverId, "@everyone", "#99AAB5", 0, JSON.stringify(DEFAULT_ROLE_PERMISSIONS));
  const adminRole = db
    .prepare("INSERT INTO roles (server_id, name, color, position, permissions) VALUES (?,?,?,?,?)")
    .run(serverId, "Admin", "#E74C3C", 2, JSON.stringify({ ...DEFAULT_ROLE_PERMISSIONS, MANAGE_SERVER: true, MANAGE_CHANNELS: true, MANAGE_ROLES: true, MANAGE_MESSAGES: true, KICK: true, BAN: true }));
  const memberRole = db
    .prepare("INSERT INTO roles (server_id, name, color, position, permissions) VALUES (?,?,?,?,?)")
    .run(serverId, "Miembro", "#2ECC71", 1, JSON.stringify(DEFAULT_ROLE_PERMISSIONS));

  // add owner as member with admin role
  addMember(serverId, req.user.id, null, [Number(adminRole.lastInsertRowid)]);

  // default text + voice channels
  db.prepare("INSERT INTO channels (server_id, name, type, position, created_at) VALUES (?,?,?,0,?)")
    .run(serverId, "general", "text", t);
  db.prepare("INSERT INTO channels (server_id, name, type, position, created_at) VALUES (?,?,?,1,?)")
    .run(serverId, "General", "voice", t);

  const server = db.prepare("SELECT * FROM servers WHERE id = ?").get(serverId);
  res.status(201).json({ server: serializeServer(server, req.user.id) });
});

// GET /api/servers/:id
router.get("/:id", requireAuth, (req, res) => {
  const server = db.prepare("SELECT * FROM servers WHERE id = ?").get(req.params.id);
  if (!server) return res.status(404).json({ error: "Servidor no encontrado" });
  // Pentest #4 (IDOR): before, any authenticated user could read any
  // server (channels, roles with permissions, members) by enumerating ids.
  // Only members can see the detail (whoever joins via invite is already a
  // member by the time the client requests the detail).
  if (!isMember(server.id, req.user.id))
    return res.status(403).json({ error: "Sin acceso: no eres miembro de este servidor" });
  const allChannels = db
    .prepare("SELECT * FROM channels WHERE server_id = ? ORDER BY position ASC, id ASC")
    .all(server.id);
  // R2-1 (round 2): before, ALL channels were returned without checking
  // permissions: a deny VIEW_CHANNEL overwrite hid nothing in the UI (the
  // channel data still traveled to the client). Now it is filtered by real
  // read access and a hidden category ALSO hides its children (the UI would
  // not know where to hang them).
  const canView = new Map();
  for (const ch of allChannels) canView.set(ch.id, canReadChannelRow(ch, req.user.id));
  const channels = allChannels.filter((ch) => {
    if (!canView.get(ch.id)) return false;
    if (ch.parent_id != null && !canView.get(ch.parent_id)) return false;
    return true;
  });
  const roles = db.prepare("SELECT * FROM roles WHERE server_id = ? ORDER BY position ASC").all(server.id);
  res.json({
    server: serializeServer(server, req.user.id),
    channels,
    roles,
    permissions: computePermissions(server.id, req.user.id).toString(),
    isOwner: server.owner_id === req.user.id,
  });
});

// GET /api/servers/:id/members
router.get("/:id/members", requireAuth, (req, res) => {
  if (!db.prepare("SELECT * FROM servers WHERE id = ?").get(req.params.id))
    return res.status(404).json({ error: "Servidor no encontrado" });
  // Pentest #4 (IDOR): the member list is also members-only.
  if (!isMember(Number(req.params.id), req.user.id))
    return res.status(403).json({ error: "Sin acceso: no eres miembro de este servidor" });
  res.json({ members: listServerMembers(req.params.id) });
});

function getIo(req) {
  try { return req.app.get("io"); } catch { return null; }
}

// POST /api/servers/:id/members  (add member directly — "1 click" from Friends)
// Requires MANAGE_SERVER (the owner has ADMINISTRATOR ⇒ can always do it).
const AddMemberSchema = z.object({ userId: z.number().int().positive() });
router.post("/:id/members", requireAuth, (req, res) => {
  const parsed = AddMemberSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "userId requerido" });
  const server = db.prepare("SELECT * FROM servers WHERE id = ?").get(req.params.id);
  if (!server) return res.status(404).json({ error: "Servidor no encontrado" });
  if (!userCan(server.id, req.user.id, "MANAGE_SERVER"))
    return res.status(403).json({ error: "Sin permiso para añadir miembros a este servidor" });
  const target = db.prepare("SELECT * FROM users WHERE id = ?").get(parsed.data.userId);
  if (!target) return res.status(404).json({ error: "Usuario no encontrado" });

  const existing = db
    .prepare("SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?")
    .get(server.id, target.id);
  if (existing)
    return res.json({ member: serializeMember(server.id, target.id), alreadyMember: true });

  addMember(server.id, target.id);
  // Real-time notice: the server appears in the sidebar without reloading
  const io = getIo(req);
  if (io) {
    io.to(`user:${target.id}`).emit("server:added", {
      server: serializeServer(server, target.id),
      addedBy: req.user.username,
    });
  }
  res.status(201).json({ member: serializeMember(server.id, target.id), alreadyMember: false });
});

// POST /api/servers/:id/roles
const RoleSchema = z.object({ name: z.string().min(1).max(100), color: z.string().optional(), permissions: z.record(z.boolean()).optional() });
router.post("/:id/roles", requireAuth, (req, res) => {
  if (!userCan(req.params.id, req.user.id, "MANAGE_ROLES"))
    return res.status(403).json({ error: "Sin permiso MANAGE_ROLES" });
  const parsed = RoleSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos" });
  const info = db
    .prepare("INSERT INTO roles (server_id, name, color, position, permissions) VALUES (?,?,?,?,?)")
    .run(req.params.id, parsed.data.name, parsed.data.color || "#99AAB5", 1, JSON.stringify(parsed.data.permissions || DEFAULT_ROLE_PERMISSIONS));
  res.status(201).json({ role: db.prepare("SELECT * FROM roles WHERE id = ?").get(Number(info.lastInsertRowid)) });
});

// PATCH /api/servers/:id/members/:userId  (assign roles / nickname)
const MemberSchema = z.object({ nickname: z.string().max(32).nullable().optional(), roles: z.array(z.number()).optional() });
router.patch("/:id/members/:userId", requireAuth, (req, res) => {
  const parsed = MemberSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos" });
  const serverId = Number(req.params.id);
  const targetId = Number(req.params.userId);
  const isSelf = targetId === req.user.id;
  const member = db
    .prepare("SELECT * FROM server_members WHERE server_id = ? AND user_id = ?")
    .get(req.params.id, req.params.userId);
  if (!member) return res.status(404).json({ error: "Miembro no encontrado" });

  // Pentest #1 (CRITICAL, privilege escalation): the "you can edit yourself"
  // exception was meant for the nickname but also let `roles` through, so
  // ANY member could self-assign the Admin role (and the body accepted role
  // ids that did not even exist in the server). Now: assigning roles ALWAYS
  // requires MANAGE_ROLES and each role must exist in this server.
  // Self-edit is limited to the nickname.
  if (parsed.data.roles !== undefined) {
    if (!userCan(serverId, req.user.id, "MANAGE_ROLES"))
      return res.status(403).json({ error: "Sin permiso MANAGE_ROLES" });
    const validRoleIds = new Set(
      db.prepare("SELECT id FROM roles WHERE server_id = ?").all(serverId).map((r) => r.id)
    );
    if (!parsed.data.roles.every((id) => validRoleIds.has(id)))
      return res.status(400).json({ error: "Uno de los roles no pertenece a este servidor" });
  }
  // Nickname of SOMEONE ELSE: a management operation (MANAGE_ROLES).
  if (parsed.data.nickname !== undefined && !isSelf && !userCan(serverId, req.user.id, "MANAGE_ROLES"))
    return res.status(403).json({ error: "Sin permiso para editar el nickname de otros miembros" });

  if (parsed.data.nickname !== undefined)
    db.prepare("UPDATE server_members SET nickname = ? WHERE server_id = ? AND user_id = ?")
      .run(parsed.data.nickname, req.params.id, req.params.userId);
  if (parsed.data.roles !== undefined)
    db.prepare("UPDATE server_members SET roles = ? WHERE server_id = ? AND user_id = ?")
      .run(JSON.stringify(parsed.data.roles), req.params.id, req.params.userId);
  res.json({ member: serializeMember(req.params.id, req.params.userId) });
});

// POST /api/servers/:id/invite  { maxUses?, maxAgeSeconds? }
// R2-13 (round 2): invites were ETERNAL and UNLIMITED — a leaked code
// (screenshot, public link) worked forever. Now all expire after 7 days
// by default and accept optional limits.
// maxAgeSeconds minimum 1s (also makes expiration testable).
const InviteSchema = z.object({
  maxUses: z.number().int().min(1).max(1000).optional(),
  maxAgeSeconds: z.number().int().min(1).max(60 * 60 * 24 * 30).optional(),
});
const INVITE_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// B9 (QA 2026-12-18): the UI says «It is 8 characters» but the old generator
// (randomToken base64url + replacing '-'/'_' + slice) produced 7-character
// codes in ~16% of cases. Now: ALWAYS 8 characters from an unambiguous
// alphabet (no 0/O/1/l/I) and without collisions with existing codes.
const INVITE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz"; // no 0, O, 1, l, I
function genInviteCode() {
  const limit = 256 - (256 % INVITE_ALPHABET.length); // rejection: no modulo bias
  let out = "";
  while (out.length < 8) {
    for (const b of crypto.randomBytes(16)) {
      if (out.length >= 8) break;
      if (b < limit) out += INVITE_ALPHABET[b % INVITE_ALPHABET.length];
    }
  }
  return out;
}
router.post("/:id/invite", requireAuth, (req, res) => {
  // B3 (QA 2026-12-18): explicit membership FIRST — userCan already requires
  // it, but this way the non-member gets the CLEAR message instead of the
  // generic permission one (which would be the result of the baseline permission evaluation).
  if (!isMember(req.params.id, req.user.id))
    return res.status(403).json({ error: "Sin acceso: no eres miembro de este servidor" });
  if (!userCan(req.params.id, req.user.id, "CREATE_INVITE"))
    return res.status(403).json({ error: "Sin permiso para crear invites" });
  const parsed = InviteSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos (maxUses, maxAgeSeconds)" });
  let code = genInviteCode();
  while (db.prepare("SELECT 1 FROM invites WHERE code = ?").get(code)) code = genInviteCode();
  const ttlMs = parsed.data.maxAgeSeconds != null ? parsed.data.maxAgeSeconds * 1000 : INVITE_DEFAULT_TTL_MS;
  const expiresAt = now() + ttlMs;
  db.prepare(
    "INSERT INTO invites (code, server_id, creator_id, created_at, max_uses, expires_at) VALUES (?,?,?,?,?,?)"
  ).run(code, req.params.id, req.user.id, now(), parsed.data.maxUses || 0, expiresAt);
  res.status(201).json({ code, expiresAt, maxUses: parsed.data.maxUses || 0 });
});

// POST /api/servers/join/:code  (join via invite)
router.post("/join/:code", requireAuth, (req, res) => {
  const code = String(req.params.code || "").trim();
  // Case-insensitive: codes are random and the user may type them with
  // upper/lowercase different from the generated ones.
  const invite = db.prepare("SELECT * FROM invites WHERE code = ? COLLATE NOCASE").get(code);
  if (!invite)
    return res
      .status(404)
      .json({ error: "Invite no encontrado. Pide al dueño del servidor un código de 8 caracteres (menú del servidor → Invite); no es el nombre de usuario." });
  if (invite.expires_at && invite.expires_at < now())
    return res.status(410).json({ error: "Invite expirado" });
  if (invite.max_uses > 0 && invite.uses >= invite.max_uses)
    return res.status(410).json({ error: "Invite agotado" });
  // R2-9 (round 2): a BANNED user could re-enter with a valid
  // invite — the ban was purely cosmetic. Now the server_bans table is
  // checked before adding as a member.
  const ban = db
    .prepare("SELECT 1 FROM server_bans WHERE server_id = ? AND user_id = ?")
    .get(invite.server_id, req.user.id);
  if (ban) return res.status(403).json({ error: "Estás baneado de este servidor" });
  addMember(invite.server_id, req.user.id);
  db.prepare("UPDATE invites SET uses = uses + 1 WHERE code = ?").run(invite.code);
  const server = db.prepare("SELECT * FROM servers WHERE id = ?").get(invite.server_id);
  res.json({ server: serializeServer(server, req.user.id) });
});

// ---------- R2-9 (round 2): server moderation and lifecycle ----------
// Missing: kick, ban/unban, leaving a server, deleting
// the server (without cleaning up the files on disk!), editing/deleting roles
// and transferring ownership. The owner cannot be kicked/banned; deleting
// the last member removes the server with its attachments.

function broadcastServerEvent(req, serverId, event, payload) {
  const io = getIo(req);
  if (!io || serverId == null) return;
  const rows = db.prepare("SELECT user_id FROM server_members WHERE server_id = ?").all(serverId);
  for (const r of rows) io.to(`user:${r.user_id}`).emit(event, payload);
}

function getServerOr404(req, res) {
  const server = db.prepare("SELECT * FROM servers WHERE id = ?").get(req.params.id);
  if (!server) {
    res.status(404).json({ error: "Servidor no encontrado" });
    return null;
  }
  return server;
}

// DELETE /api/servers/:id/members/:userId  (kick — KICK)
router.delete("/:id/members/:userId", requireAuth, (req, res) => {
  const server = getServerOr404(req, res);
  if (!server) return;
  if (!userCan(server.id, req.user.id, "KICK"))
    return res.status(403).json({ error: "Sin permiso KICK" });
  const targetId = Number(req.params.userId);
  if (!Number.isInteger(targetId) || targetId <= 0) return res.status(400).json({ error: "userId inválido" });
  if (targetId === server.owner_id)
    return res.status(400).json({ error: "No puedes expulsar al owner (transfiere la propiedad o borra el servidor)" });
  if (targetId === req.user.id)
    return res.status(400).json({ error: "No puedes expulsarte a ti mismo (usa salir)" });
  const member = db
    .prepare("SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?")
    .get(server.id, targetId);
  if (!member) return res.status(404).json({ error: "Miembro no encontrado" });
  db.prepare("DELETE FROM server_members WHERE server_id = ? AND user_id = ?").run(server.id, targetId);
  broadcastServerEvent(req, server.id, "member-kicked", { serverId: server.id, userId: targetId });
  res.json({ ok: true, serverId: server.id, userId: targetId });
});

// POST /api/servers/:id/ban  { userId, reason? }  (BAN)
const BanSchema = z.object({
  userId: z.number().int().positive(),
  reason: z.string().max(300).optional(),
});
router.post("/:id/ban", requireAuth, (req, res) => {
  const server = getServerOr404(req, res);
  if (!server) return;
  if (!userCan(server.id, req.user.id, "BAN"))
    return res.status(403).json({ error: "Sin permiso BAN" });
  const parsed = BanSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "userId requerido" });
  const targetId = parsed.data.userId;
  if (targetId === server.owner_id)
    return res.status(400).json({ error: "No puedes banear al owner" });
  if (!db.prepare("SELECT 1 FROM users WHERE id = ?").get(targetId))
    return res.status(404).json({ error: "Usuario no encontrado" });
  db.prepare("DELETE FROM server_members WHERE server_id = ? AND user_id = ?").run(server.id, targetId);
  db.prepare("INSERT OR REPLACE INTO server_bans (server_id, user_id, reason, banned_at) VALUES (?,?,?,?)")
    .run(server.id, targetId, parsed.data.reason || "", now());
  broadcastServerEvent(req, server.id, "member-banned", { serverId: server.id, userId: targetId });
  res.json({ ok: true, serverId: server.id, userId: targetId });
});

// DELETE /api/servers/:id/bans/:userId  (lift ban — BAN)
router.delete("/:id/bans/:userId", requireAuth, (req, res) => {
  const server = getServerOr404(req, res);
  if (!server) return;
  if (!userCan(server.id, req.user.id, "BAN"))
    return res.status(403).json({ error: "Sin permiso BAN" });
  const targetId = Number(req.params.userId);
  const info = db.prepare("DELETE FROM server_bans WHERE server_id = ? AND user_id = ?").run(server.id, targetId);
  if (!info.changes) return res.status(404).json({ error: "El usuario no está baneado" });
  res.json({ ok: true, serverId: server.id, userId: targetId });
});

// POST /api/servers/:id/leave
// Owner with other members → 400 (transfers or deletes). Owner as last member
// → the server is deleted (with its files). Normal member → leaves.
router.post("/:id/leave", requireAuth, (req, res) => {
  const server = getServerOr404(req, res);
  if (!server) return;
  const io = getIo(req);
  if (server.owner_id === req.user.id) {
    const others = db
      .prepare("SELECT COUNT(*) c FROM server_members WHERE server_id = ? AND user_id != ?")
      .get(server.id, req.user.id).c;
    if (others > 0)
      return res.status(400).json({
        error: "Eres el owner: transfiere la propiedad o borra el servidor antes de salir",
      });
    const memberIds = db
      .prepare("SELECT user_id FROM server_members WHERE server_id = ?")
      .all(server.id)
      .map((r) => r.user_id);
    deleteServerWithFiles(server.id);
    if (io) for (const uid of memberIds) io.to(`user:${uid}`).emit("server:deleted", { serverId: server.id });
    return res.json({ ok: true, deleted: true, serverId: server.id });
  }
  const member = db
    .prepare("SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?")
    .get(server.id, req.user.id);
  if (!member) return res.status(404).json({ error: "No eres miembro de este servidor" });
  db.prepare("DELETE FROM server_members WHERE server_id = ? AND user_id = ?").run(server.id, req.user.id);
  broadcastServerEvent(req, server.id, "member-kicked", { serverId: server.id, userId: req.user.id });
  res.json({ ok: true, deleted: false, serverId: server.id });
});

// DELETE /api/servers/:id  (MANAGE_SERVER) — deletes the server, channels, roles,
// members, invites, bans and the attachments on disk (before, this endpoint
// did not exist: servers were eternal).
router.delete("/:id", requireAuth, (req, res) => {
  const server = getServerOr404(req, res);
  if (!server) return;
  if (!userCan(server.id, req.user.id, "MANAGE_SERVER"))
    return res.status(403).json({ error: "Sin permiso MANAGE_SERVER" });
  const memberIds = db
    .prepare("SELECT user_id FROM server_members WHERE server_id = ?")
    .all(server.id)
    .map((r) => r.user_id);
  deleteServerWithFiles(server.id);
  const io = getIo(req);
  if (io) for (const uid of memberIds) io.to(`user:${uid}`).emit("server:deleted", { serverId: server.id });
  res.json({ ok: true, serverId: server.id });
});

// PATCH /api/servers/:id/roles/:rid  (edit role — MANAGE_ROLES)
const RolePatchSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  color: z.string().max(32).optional(),
  position: z.number().int().min(0).optional(),
  permissions: z.record(z.boolean()).optional(),
});
router.patch("/:id/roles/:rid", requireAuth, (req, res) => {
  const server = getServerOr404(req, res);
  if (!server) return;
  if (!userCan(server.id, req.user.id, "MANAGE_ROLES"))
    return res.status(403).json({ error: "Sin permiso MANAGE_ROLES" });
  const rid = Number(req.params.rid);
  const role = db.prepare("SELECT * FROM roles WHERE id = ? AND server_id = ?").get(rid, server.id);
  if (!role) return res.status(404).json({ error: "Rol no encontrado" });
  const parsed = RolePatchSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos" });
  const sets = [];
  const vals = [];
  if (parsed.data.name !== undefined) { sets.push("name = ?"); vals.push(parsed.data.name); }
  if (parsed.data.color !== undefined) { sets.push("color = ?"); vals.push(parsed.data.color); }
  if (parsed.data.position !== undefined) { sets.push("position = ?"); vals.push(parsed.data.position); }
  if (parsed.data.permissions !== undefined) { sets.push("permissions = ?"); vals.push(JSON.stringify(parsed.data.permissions)); }
  if (sets.length) {
    vals.push(rid);
    db.prepare(`UPDATE roles SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
  }
  res.json({ role: db.prepare("SELECT * FROM roles WHERE id = ?").get(rid) });
});

// DELETE /api/servers/:id/roles/:rid  (delete role — MANAGE_ROLES; not @everyone)
router.delete("/:id/roles/:rid", requireAuth, (req, res) => {
  const server = getServerOr404(req, res);
  if (!server) return;
  if (!userCan(server.id, req.user.id, "MANAGE_ROLES"))
    return res.status(403).json({ error: "Sin permiso MANAGE_ROLES" });
  const rid = Number(req.params.rid);
  const role = db.prepare("SELECT * FROM roles WHERE id = ? AND server_id = ?").get(rid, server.id);
  if (!role) return res.status(404).json({ error: "Rol no encontrado" });
  if (role.name === "@everyone")
    return res.status(400).json({ error: "El rol @everyone no se puede borrar" });
  // remove the role from the members JSON (server_members.roles)
  const members = db.prepare("SELECT user_id, roles FROM server_members WHERE server_id = ?").all(server.id);
  const upd = db.prepare("UPDATE server_members SET roles = ? WHERE server_id = ? AND user_id = ?");
  for (const m of members) {
    let ids = [];
    try { ids = JSON.parse(m.roles || "[]"); } catch { ids = []; }
    if (Array.isArray(ids) && ids.includes(rid))
      upd.run(JSON.stringify(ids.filter((x) => x !== rid)), server.id, m.user_id);
  }
  // clean up overwrites pointing to this role (channel-scoped)
  db.prepare(
    `DELETE FROM channel_overwrites WHERE target_type = 'role' AND target_id = ?
     AND channel_id IN (SELECT id FROM channels WHERE server_id = ?)`
  ).run(rid, server.id);
  db.prepare("DELETE FROM roles WHERE id = ?").run(rid);
  res.json({ ok: true, serverId: server.id, roleId: rid });
});

// POST /api/servers/:id/transfer  { userId }  (owner only)
router.post("/:id/transfer", requireAuth, (req, res) => {
  const server = getServerOr404(req, res);
  if (!server) return;
  if (server.owner_id !== req.user.id)
    return res.status(403).json({ error: "Solo el owner puede transferir la propiedad" });
  const targetId = Number(req.body?.userId);
  if (!Number.isInteger(targetId) || targetId <= 0) return res.status(400).json({ error: "userId requerido" });
  if (targetId === req.user.id) return res.status(400).json({ error: "Ya eres el owner" });
  if (!db.prepare("SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?").get(server.id, targetId))
    return res.status(400).json({ error: "El destino debe ser miembro del servidor" });
  db.prepare("UPDATE servers SET owner_id = ? WHERE id = ?").run(targetId, server.id);
  broadcastServerEvent(req, server.id, "server:ownership", {
    serverId: server.id,
    ownerId: targetId,
    previousOwnerId: req.user.id,
  });
  res.json({ ok: true, serverId: server.id, ownerId: targetId });
});

export default router;