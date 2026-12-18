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

// Normaliza un nombre de canal al estilo Discord: minúsculas, espacios →
// guiones, sin caracteres raros. Devuelve "" si queda vacío (inválido).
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

// R3-12 (ronda 3): nombres de canal DUPLICADOS dentro del mismo servidor
// (case-insensitive; el pentest encontró dos "#general") hacían la UI
// ambigua e imposible de recorrer. Se exige unicidad POR TIPO de canal:
// un "general" de texto y un "General" de voz pueden convivir (exactamente
// lo que crea un servidor nuevo), pero no dos canales del MISMO tipo con
// el mismo nombre (la comparación es case-insensitive vía COLLATE NOCASE).
function channelNameTaken(serverId, type, name, exceptChannelId = null) {
  const base =
    "SELECT id FROM channels WHERE server_id = ? AND type = ? AND name = ? COLLATE NOCASE";
  const rows =
    exceptChannelId == null
      ? db.prepare(base).all(serverId, type, name)
      : db.prepare(`${base} AND id != ?`).all(serverId, type, name, exceptChannelId);
  return rows.length > 0;
}

// Avisa a TODOS los miembros de un servidor de un cambio en sus canales
// (crear/editar/borrar). Se emite a las salas user:<id> de cada miembro.
function broadcastChannelEvent(req, serverId, event, payload) {
  const io = getIo(req);
  if (!io || serverId == null) return;
  const rows = db
    .prepare("SELECT user_id FROM server_members WHERE server_id = ?")
    .all(serverId);
  for (const r of rows) io.to(`user:${r.user_id}`).emit(event, payload);
}

// R2-3 (ronda 2): amistad aceptada en cualquier dirección. Se usa para
// exigir que TODOS los destinatarios de un group-dm sean amigos del creador.
function areFriends(a, b) {
  return !!db
    .prepare(
      `SELECT 1 FROM friendships WHERE status='accepted'
       AND ((user_id=? AND friend_id=?) OR (user_id=? AND friend_id=?))`
    )
    .get(a, b, b, a);
}

// Emite un evento a las salas user:<id> de todos los miembros de un canal
// (DM/grupo). Usado para channel:added / channel:removed.
function emitToChannelMembers(io, channelId, event, payload) {
  if (!io) return;
  const rows = db.prepare("SELECT user_id FROM channel_members WHERE channel_id = ?").all(channelId);
  for (const r of rows) io.to(`user:${r.user_id}`).emit(event, payload);
}

// Ronda 4 (U-4): miembros públicos de un canal DM/grupo (username, avatar y
// claves públicas). La lista GET /api/channels y el evento channel:added los
// incluyen para que la barra lateral muestre el NOMBRE de la conversación
// desde el primer render. Antes el label solo se resolvía con channelMeta
// (que se rellena al ABRIR el canal) → los DM salían como "MD" hasta entrar.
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

// R2-5 (ronda 2): valida el parentId de un canal. Devuelve mensaje de error
// o null. Reglas: la categoría debe existir, ser type='category', pertenecer
// al MISMO servidor, no ser el propio canal, no tener ella ya una categoría
// padre (nada de cadenas), y una categoría no puede tener padre.
function validateParentChannel(serverId, channelId, newType, parentId) {
  if (parentId === channelId) return "Un canal no puede ser su propia categoría";
  const parent = db.prepare("SELECT * FROM channels WHERE id = ?").get(parentId);
  if (!parent || parent.type !== "category" || parent.server_id !== serverId)
    return "Categoría padre no encontrada en este servidor";
  if (parent.parent_id != null) return "Las categorías no pueden tener categoría padre";
  if (newType === "category") return "Una categoría no puede tener padre";
  return null;
}

// R2-1: convierte nombres de permiso a bitmask; null si alguno es desconocido.
function permNamesToMask(names) {
  let mask = 0n;
  for (const n of names || []) {
    if (PERM[n] === undefined) return null;
    mask |= PERM[n];
  }
  return mask;
}

// Exportada: friends.js la reutiliza (R3-5) para notificar el DM creado al
// aceptarse una amistad con el mismo formato que POST /channels/dm.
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

// U-4 (ronda 4): canal DM/grupo con sus miembros (para el label en el rail).
export function serializeChannelWithMembers(c, userId) {
  return { ...serializeChannel(c, userId), members: dmChannelMembers(c.id) };
}

// GET /api/channels/:id  (metadata + members for DMs)
router.get("/:id", requireAuth, (req, res) => {
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(req.params.id);
  if (!channel) return res.status(404).json({ error: "Canal no encontrado" });
  // Pentest #4 (misma clase IDOR): los canales de servidor exigen ser miembro
  // del servidor; R2-1 añade además VIEW_CHANNEL (un overwrite con deny
  // oculta también la lectura de metadatos de ESE canal).
  if (!canReadChannelRow(channel, req.user.id))
    return res.status(403).json({ error: "Sin acceso" });
  let members = [];
  if (channel.server_id === null) {
    members = db
      .prepare("SELECT user_id FROM channel_members WHERE channel_id = ?")
      .all(channel.id)
      .map((r) => {
        const u = db.prepare("SELECT * FROM users WHERE id = ?").get(r.user_id);
        // Pentest #5: rowToPublic (sin email); conserva publicKey porque el
        // cliente la usa para cifrar E2E con el peer del DM.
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
  // R3-12: sin nombres duplicados del mismo tipo en el servidor (409).
  if (channelNameTaken(Number(serverId), parsed.data.type, name))
    return res.status(409).json({ error: "Ya existe un canal con ese nombre en este servidor" });
  // R2-5 (ronda 2): el parentId se validaba como número y nada más: se podía
  // apuntar a un canal inexistente, a un canal de OTRO servidor, a un canal
  // que no es categoría o a sí mismos en PATCH → UI con canales colgando de
  // nada. Ahora se exige categoría real del mismo servidor.
  if (parsed.data.parentId != null) {
    const pErr = validateParentChannel(Number(serverId), null, parsed.data.type, parsed.data.parentId);
    if (pErr) return res.status(400).json({ error: pErr });
  }
  // el canal nuevo se coloca al final del servidor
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

// PATCH /api/channels/:id  (renombrar / tema / posición / categoría)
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
    // MD/grupo: solo su dueño puede editarlo (renombre de grupo)
    return res.status(403).json({ error: "Sin permiso" });
  }
  const parsed = PatchSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos" });
  const { name, topic, position, parentId } = parsed.data;
  // R2-5: misma validación que en la creación (categoría existente, del mismo
  // servidor, sinauto-parent, categorías sin padre).
  if (parentId !== undefined && parentId !== null) {
    const pErr = validateParentChannel(channel.server_id, channel.id, channel.type, parentId);
    if (pErr) return res.status(400).json({ error: pErr });
  }
  if (name !== undefined) {
    const clean = sanitizeChannelName(name);
    if (!clean || clean.length < 2) return res.status(400).json({ error: "Nombre de canal inválido" });
    // R3-12: al renombrar también se exige unicidad (excluyendo el propio canal).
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

  // Limpieza completa: adjuntos en disco + mensajes + el canal (el CASCADE de
  // la DB borra attachments/reactions/read_states/channel_members/overwrites
  // al borrar el canal).
  deleteChannelWithFiles(channel.id);

  // Aviso en tiempo real: la UI de todos los miembros actualiza la lista y,
  // si alguien estaba en un canal de voz que se borra, la barra de voz se
  // desconecta (el store del cliente hace voiceManager.leave()).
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
  // R2-4: joined_at permite ordenar por antigüedad (transferencia de grupos).
  const stmt = db.prepare("INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?,?,?)");
  stmt.run(channelId, req.user.id, t);
  stmt.run(channelId, recipientId, t);
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(channelId);
  const payload = { channel: serializeChannelWithMembers(channel, req.user.id) };
  // R2-3: el destinatario (con otro dispositivo) se entera AL INSTANTE de que
  // existe un DM nuevo — antes solo lo veía al recargar (no recibía evento).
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
  // valida que todos existen
  for (const id of recipientIds) {
    if (!db.prepare("SELECT 1 FROM users WHERE id = ?").get(id))
      return res.status(404).json({ error: `Usuario ${id} no encontrado` });
  }
  // R2-3 (ronda 2): un group-dm exigía ser miembro… de nada: cualquier usuario
  // autenticado podía meter a CUALQUIER desconocido en un grupo (recibirían
  // sus mensajes/notificaciones sin consentimiento). Ahora todos los
  // destinatarios deben ser amistad ACEPTADA del creador.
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
  // R2-3: cada miembro (en sus otros dispositivos) recibe el grupo al instante.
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
  // U-4 (ronda 4): cada DM incluye sus members → el rail muestra el nombre
  // de la persona/grupo desde el primer render (sin esperar a abrirlo).
  res.json({ channels: rows.map((c) => serializeChannelWithMembers(c, req.user.id)) });
});

// ---------- R2-4 (ronda 2): salir de un DM / group-dm ----------
// DELETE /api/channels/:id/members/me
// Antes un DM/grupo solo desaparecía si su owner borraba la cuenta; no había
// forma de "salir" de una conversación. Reglas:
//  - solo canales de servidor… NO (dm/group_dm); los de servidor se gestionan
//    por pertenencia al servidor;
//  - si quedas como ÚNICO miembro borrando → el canal se elimina (con sus
//    archivos en disco);
//  - si el owner sale y quedan miembros → la propiedad pasa al miembro MÁS
//    ANTIGUO (antes owner_id se quedaba con alguien fuera del grupo).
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
    // Último miembro → el canal desaparece por completo.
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

  // Transferencia de ownership si el owner sale (dm y group_dm).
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

// ---------- R2-4: quitar un miembro de un group-dm ----------
// DELETE /api/channels/:id/members/:userId  (solo el owner del grupo)
router.delete("/:id/members/:userId", requireAuth, (req, res) => {
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(req.params.id);
  if (!channel) return res.status(404).json({ error: "Canal no encontrado" });
  if (channel.type !== "group_dm")
    return res.status(400).json({ error: "Solo los grupos admiten quitar miembros" });
  if (channel.owner_id !== req.user.id)
    return res.status(403).json({ error: "Solo el owner del grupo puede quitar miembros" });
  const targetId = Number(req.params.userId);
  if (!Number.isInteger(targetId) || targetId <= 0) return res.status(400).json({ error: "userId inválido" });
  // El owner NO puede quitarse a sí mismo con esto (eso es "salir").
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

// ---------- R2-1 (ronda 2): overwrites de permisos POR CANAL ----------
// PUT /api/channels/:id/permissions/:targetId  { targetType, allow[], deny[] }
// DELETE /api/channels/:id/permissions/:targetId?targetType=role|member
// allow/deny son ARRAYS DE NOMBRES de permiso (VIEW_CHANNEL, SEND_MESSAGES…).
// allow+deny vacíos ⇒ borra el overwrite (vuelve a los permisos de rol).
const OverwriteSchema = z.object({
  targetType: z.enum(["role", "member"]),
  allow: z.array(z.string()).max(30).optional(),
  deny: z.array(z.string()).max(30).optional(),
});

function overwriteContext(req, res) {
  // Devuelve { channel, serverId } o null si ya respondió el error.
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
  // R2-1: expulsar de las salas de sockets a quienes hayan PERDIDO acceso
  // (si no, seguirían recepcionando message:new en tiempo real).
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