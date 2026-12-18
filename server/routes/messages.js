import { Router } from "express";
import { z } from "zod";
import rateLimit from "express-rate-limit";
import { db, now } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { encryptForChannel, decryptFromChannel } from "../lib/crypto.js";
import { userCan, rowToPublic, canReadChannelRow } from "../lib/membership.js";
import { PERM } from "../lib/permissions.js";
import { uploadFiles, unlinkUploadFile } from "../lib/upload.js";

const router = Router();

// Rate-limit específico del POST de mensajes (multipart con adjuntos):
// evita spam de disco (30 mensajes/min; el global apiLimiter es 600).
// Clave por (IP + usuario): la protección anti-spam por cuenta se mantiene
// y un NAT compartido / ejecuciones repetidas de la suite no agotan el
// bucket global (req.user ya existe: el limiter va tras requireAuth).
const msgUploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}:${req.user?.id ?? "anon"}`,
  message: { error: "Demasiados mensajes, espera un momento" },
});

function getIo(req) {
  return req.app.get("io");
}

function getChannelOr404(id, res) {
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(id);
  if (!channel) { res.status(404).json({ error: "Canal no encontrado" }); return null; }
  return channel;
}

function canReadChannel(channel, userId, isAdminReq) {
  // R2-1 (ronda 2): ahora también exige VIEW_CHANNEL en canales de servidor
  // (un overwrite con deny oculta el canal; antes bastaba ser miembro).
  return canReadChannelRow(channel, userId);
}

function serializeMessage(row, userId) {
  let content = row.content;
  if (row.enc === "server" && row.content) {
    try { content = decryptFromChannel(row.channel_id, row.content); }
    catch { content = "[mensaje ilegible]"; }
  }
  const attachments = db
    .prepare("SELECT id, url, filename, size, mime FROM attachments WHERE message_id = ?")
    .all(row.id);
  const reactions = db
    .prepare("SELECT user_id, emoji FROM reactions WHERE message_id = ?")
    .all(row.id);
  // group reactions by emoji
  const reactionMap = {};
  for (const r of reactions) {
    (reactionMap[r.emoji] ||= { emoji: r.emoji, users: [] }).users.push(r.user_id);
  }
  const author = row.author_id ? db.prepare("SELECT * FROM users WHERE id=?").get(row.author_id) : null;
  return {
    id: row.id,
    channelId: row.channel_id,
    authorId: row.author_id,
    // Pentest #5: el `author` de cada mensaje exponía el email de todos los
    // mundo (rowToUser lo incluye). rowToPublic omite email/createdAt y
    // mantiene lo que pinta la UI (avatar, tag, status, bio, publicKey).
    author: author ? rowToPublic(author) : null,
    content,
    enc: row.enc,
    nonce: row.nonce,
    contentType: row.content_type,
    replyTo: row.reply_to,
    pinned: !!row.pinned,
    editedAt: row.edited_at,
    createdAt: row.created_at,
    attachments,
    reactions: Object.values(reactionMap),
  };
}

// GET /api/channels/:id/messages?before=&after=&limit=
router.get("/channels/:id/messages", requireAuth, (req, res) => {
  const channel = getChannelOr404(req.params.id, res);
  if (!channel) return;
  if (!canReadChannel(channel, req.user.id)) return res.status(403).json({ error: "Sin acceso" });
  // R2-1 (ronda 2): leer el histórico exige READ_HISTORY — un rol con ese
  // permiso en `false` (o un overwrite con deny) bloquea la lectura sin
  // impedir reaccionar/fijar si ADD_REACTIONS/MANAGE_MESSAGES siguen activos.
  if (channel.server_id !== null && !userCan(channel.server_id, req.user.id, "READ_HISTORY", channel.id))
    return res.status(403).json({ error: "Sin permiso READ_HISTORY" });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
  let sql = "SELECT * FROM messages WHERE channel_id = ? AND deleted = 0";
  const params = [channel.id];
  if (req.query.before && Number.isInteger(Number(req.query.before))) { sql += " AND id < ?"; params.push(Number(req.query.before)); }
  if (req.query.after && Number.isInteger(Number(req.query.after))) { sql += " AND id > ?"; params.push(Number(req.query.after)); }
  sql += " ORDER BY id DESC LIMIT ?";
  params.push(limit);
  const rows = db.prepare(sql).all(...params).reverse();
  res.json({ messages: rows.map((r) => serializeMessage(r, req.user.id)) });
});

// POST /api/channels/:id/messages  (multipart optional: field "files")
const SendSchema = z.object({
  // R3-1 (ronda 3): en DMs E2E el contenido viaja como JSON de sellos v2
  // (un ciphertext por clave de dispositivo del destinatario), mucho más
  // grande que el texto plano. El tope de 4000 caracteres se sigue exigiendo
  // para texto plano, pero se valida DESPUÉS del parseo según `enc` (ver más
  // abajo); aquí se admite ciphertext E2E hasta 64 KB.
  content: z.string().max(65536).default(""),
  // nullish: el cliente envía replyTo: null cuando no hay respuesta citada
  replyTo: z.number().int().positive().nullish(),
  enc: z.enum(["server", "e2e"]).nullish(),
  nonce: z.string().nullish(),
});
router.post("/channels/:id/messages", requireAuth, msgUploadLimiter, uploadFiles.array("files", 10), (req, res) => {
  const channel = getChannelOr404(req.params.id, res);
  if (!channel) return;
  if (!canReadChannel(channel, req.user.id)) return res.status(403).json({ error: "Sin acceso" });
  // R2-2 (ronda 2): solo los canales de texto/DM admiten mensajes — antes se
  // podía publicar en canales de voz o de categoría (datos incoherentes).
  if (channel.type === "voice" || channel.type === "category")
    return res.status(400).json({ error: "Este canal no admite mensajes" });
  // R2-1: SEND_MESSAGES se evalúa CON los overwrites de este canal.
  if (channel.server_id !== null && !userCan(channel.server_id, req.user.id, "SEND_MESSAGES", channel.id))
    return res.status(403).json({ error: "Sin permiso SEND_MESSAGES" });

  const parsed = SendSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos" });
  const { content, replyTo, enc, nonce } = parsed.data;
  // R3-1: el tope clásico de 4000 caracteres se mantiene para TEXTO PLANO;
  // el ciphertext E2E (sellos v2) puede ser mayor y se permite hasta 64 KB.
  if (enc !== "e2e" && content.length > 4000)
    return res.status(400).json({ error: "Mensaje demasiado largo (máximo 4000 caracteres)" });
  // ⚠️ req.files es [] (truthy) cuando no hay adjuntos: el check antiguo
  // dejaba pasar mensajes totalmente vacíos. Debe comprobarse la LONGITUD.
  // Además se hace trim: "   " (solo espacios) tampoco es un mensaje válido.
  const trimmed = String(content || "").trim();
  if (!trimmed && !(req.files && req.files.length)) return res.status(400).json({ error: "Mensaje vacío" });

  // R2-2 (ronda 2): replyTo debe existir, estar en el MISMO canal y no estar
  // borrado (antes se guardaba cualquier id: citas colgaban de mensajes de
  // OTRO canal o ya eliminados, y la UI renderizaba references rotas).
  if (replyTo != null) {
    const target = db.prepare("SELECT channel_id, deleted FROM messages WHERE id = ?").get(replyTo);
    if (!target || target.channel_id !== channel.id || target.deleted)
      return res.status(400).json({ error: "replyTo inválido" });
  }

  let storedContent = content;
  let storedEnc = "server";
  let storedNonce = null;

  // R2-6 (ronda 2): el flag `enc` del cliente se IGNORA en canales de
  // servidor — siempre se cifran at-rest con la clave del canal ('server').
  // Antes un cliente malicioso o con bug podía guardar 'e2e' en un canal de
  // servidor (ciphertext que el resto de miembros no podía descifrar) o
  // degradar un DM a 'server'. En DMs/group DMs se honra 'e2e' con nonce.
  const isDmChannel = channel.server_id === null;
  // R3-11 (ronda 3): en canales de servidor `enc:"e2e"` ya NO se ignora en
  // silencio — el propio R2-6 lo dejaba pasar y un cliente con bug guardaba
  // ciphertext 'e2e' indecifrable para el resto (el pentest encontró el msg
  // 226 así). Ahora se rechaza con 400: el error es visible y el dato no se
  // corrompe. (El cliente real solo manda enc:"e2e" en DMs.)
  if (!isDmChannel && enc === "e2e")
    return res.status(400).json({ error: "Los canales de servidor no admiten enc='e2e'" });
  if (isDmChannel && enc === "e2e" && nonce) {
    // client already encrypted (DM E2E). Store ciphertext as-is.
    storedContent = content;
    storedEnc = "e2e";
    storedNonce = nonce;
  } else if (trimmed) {
    // server-side at-rest encryption
    storedContent = encryptForChannel(channel.id, trimmed);
    storedEnc = "server";
  }

  const t = now();
  const info = db
    .prepare(
      `INSERT INTO messages (channel_id, author_id, content, enc, nonce, reply_to, created_at)
       VALUES (?,?,?,?,?,?,?)`
    )
    .run(channel.id, req.user.id, storedContent, storedEnc, storedNonce, replyTo || null, t);
  const messageId = Number(info.lastInsertRowid);

  // attachments (if uploaded via multipart field "files")
  if (req.files && req.files.length) {
    const stmt = db.prepare("INSERT INTO attachments (message_id, url, filename, size, mime) VALUES (?,?,?,?,?)");
    for (const f of req.files) {
      stmt.run(messageId, `/uploads/files/${f.filename}`, f.originalname, f.size, f.mimetype);
    }
  }

  const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(messageId);
  const payload = serializeMessage(row, req.user.id);
  const io = getIo(req);
  if (io) io.to(`channel:${channel.id}`).emit("message:new", { message: payload });
  res.status(201).json({ message: payload });
});

// R3-4 (ronda 3): obtener UN mensaje por id — la UI lo usa para previsualizar
// el mensaje citado ("↩ author: snippet") sin depender de tener el histórico
// completo cargado. Mismas reglas de acceso que el histórico del canal
// (membresía + VIEW_CHANNEL + READ_HISTORY). 404 si no existe o está borrado.
router.get("/messages/:id", requireAuth, (req, res) => {
  const msg = db.prepare("SELECT * FROM messages WHERE id = ?").get(req.params.id);
  if (!msg || msg.deleted) return res.status(404).json({ error: "Mensaje no encontrado" });
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(msg.channel_id);
  if (!channel) return res.status(404).json({ error: "Canal no encontrado" });
  if (!canReadChannel(channel, req.user.id)) return res.status(403).json({ error: "Sin acceso" });
  if (channel.server_id !== null && !userCan(channel.server_id, req.user.id, "READ_HISTORY", channel.id))
    return res.status(403).json({ error: "Sin permiso READ_HISTORY" });
  res.json({ message: serializeMessage(msg, req.user.id) });
});

// PATCH /api/messages/:id  (edit)
router.patch("/messages/:id", requireAuth, (req, res) => {
  const msg = db.prepare("SELECT * FROM messages WHERE id = ?").get(req.params.id);
  if (!msg || msg.deleted) return res.status(404).json({ error: "Mensaje no encontrado" });
  if (msg.author_id !== req.user.id) return res.status(403).json({ error: "No es tuyo" });
  // Pentest #3 (clase BOLA): el autor debe seguir pudiendo leer el canal
  // (p. ej. si fue expulsado del servidor entre escribir y editar).
  const chEdit = db.prepare("SELECT * FROM channels WHERE id = ?").get(msg.channel_id);
  if (!chEdit || !canReadChannel(chEdit, req.user.id))
    return res.status(403).json({ error: "Sin acceso al canal del mensaje" });
  const { content } = req.body || {};
  if (typeof content !== "string" || content.length > 4000) return res.status(400).json({ error: "content requerido" });
  const channel = chEdit;
  let stored = content, enc = msg.enc, nonce = msg.nonce;
  if (enc === "server") {
    stored = encryptForChannel(msg.channel_id, content);
  }
  db.prepare("UPDATE messages SET content=?, enc=?, nonce=?, edited_at=? WHERE id=?")
    .run(stored, enc, nonce, now(), msg.id);
  const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(msg.id);
  const payload = serializeMessage(row, req.user.id);
  const io = getIo(req);
  if (io) io.to(`channel:${msg.channel_id}`).emit("message:update", { message: payload });
  res.json({ message: payload });
});

// DELETE /api/messages/:id
router.delete("/messages/:id", requireAuth, (req, res) => {
  const msg = db.prepare("SELECT * FROM messages WHERE id = ?").get(req.params.id);
  if (!msg) return res.status(404).json({ error: "Mensaje no encontrado" });
  const channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(msg.channel_id);
  // Pentest #3 (clase BOLA): sin acceso al canal, ni el autor ni nadie puede
  // borrar el mensaje (aunque tuviera permisos de gestión en el servidor).
  if (!channel || !canReadChannel(channel, req.user.id))
    return res.status(403).json({ error: "Sin acceso al canal del mensaje" });
  const isAuthor = msg.author_id === req.user.id;
  const canManage = channel.server_id !== null && userCan(channel.server_id, req.user.id, "MANAGE_MESSAGES");
  if (!isAuthor && !canManage) return res.status(403).json({ error: "Sin permiso" });
  db.prepare("UPDATE messages SET deleted = 1 WHERE id = ?").run(msg.id);
  // R2-7 (ronda 2): los adjuntos del mensaje borrado desaparecen TAMBIÉN
  // (fila + archivo en disco). Antes el mensaje se ocultaba (deleted=1) pero
  // el archivo seguía servido públicamente en /uploads/files/... hasta 7 días
  // de caché, y la fila quedaba huérfana para siempre.
  const atts = db.prepare("SELECT url FROM attachments WHERE message_id = ?").all(msg.id);
  for (const at of atts) unlinkUploadFile(at.url);
  if (atts.length) db.prepare("DELETE FROM attachments WHERE message_id = ?").run(msg.id);
  const io = getIo(req);
  if (io) io.to(`channel:${msg.channel_id}`).emit("message:delete", { id: msg.id, channelId: msg.channel_id });
  res.json({ ok: true, id: msg.id });
});

// POST /api/messages/:id/react  { emoji }
const ReactSchema = z.object({ emoji: z.string().min(1).max(64) });
router.post("/messages/:id/react", requireAuth, (req, res) => {
  const msg = db.prepare("SELECT * FROM messages WHERE id = ?").get(req.params.id);
  if (!msg) return res.status(404).json({ error: "Mensaje no encontrado" });
  // Pentest #3: reaccionar exige poder LEER el canal del mensaje (antes
  // cualquiera reaccionaba a mensajes de DMs ajenos) y, en servidores,
  // tener ADD_REACTIONS (por defecto todos los miembros lo tienen).
  const chForReact = db.prepare("SELECT * FROM channels WHERE id = ?").get(msg.channel_id);
  if (!chForReact || !canReadChannel(chForReact, req.user.id))
    return res.status(403).json({ error: "Sin acceso al canal del mensaje" });
  if (chForReact.server_id !== null && !userCan(chForReact.server_id, req.user.id, "ADD_REACTIONS"))
    return res.status(403).json({ error: "Sin permiso ADD_REACTIONS" });
  const parsed = ReactSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "emoji requerido" });
  const emoji = parsed.data.emoji;
  const existing = db
    .prepare("SELECT 1 FROM reactions WHERE message_id=? AND user_id=? AND emoji=?")
    .get(msg.id, req.user.id, emoji);
  if (existing) {
    db.prepare("DELETE FROM reactions WHERE message_id=? AND user_id=? AND emoji=?").run(msg.id, req.user.id, emoji);
  } else {
    db.prepare("INSERT INTO reactions (message_id, user_id, emoji) VALUES (?,?,?)").run(msg.id, req.user.id, emoji);
  }
  const io = getIo(req);
  if (io) {
    const reactions = db.prepare("SELECT user_id, emoji FROM reactions WHERE message_id = ?").all(msg.id);
    const reactionMap = {};
    for (const r of reactions) (reactionMap[r.emoji] ||= { emoji: r.emoji, users: [] }).users.push(r.user_id);
    io.to(`channel:${msg.channel_id}`).emit("message:reaction", { messageId: msg.id, channelId: msg.channel_id, reactions: Object.values(reactionMap) });
  }
  res.json({ ok: true });
});

// POST /api/messages/:id/pin  (toggle)
router.post("/messages/:id/pin", requireAuth, (req, res) => {
  const msg = db.prepare("SELECT * FROM messages WHERE id = ?").get(req.params.id);
  if (!msg) return res.status(404).json({ error: "Mensaje no encontrado" });
  // Pentest #3: fijar/desfijar exigía ser miembro del canal Y (en servidores)
  // MANAGE_MESSAGES o ser el autor. En DMs cualquier miembro puede fijar
  // (equivalente al comportamiento por defecto de Discord).
  const chForPin = db.prepare("SELECT * FROM channels WHERE id = ?").get(msg.channel_id);
  if (!chForPin || !canReadChannel(chForPin, req.user.id))
    return res.status(403).json({ error: "Sin acceso al canal del mensaje" });
  if (chForPin.server_id !== null) {
    const isAuthor = msg.author_id === req.user.id;
    const canManage = userCan(chForPin.server_id, req.user.id, "MANAGE_MESSAGES");
    if (!isAuthor && !canManage)
      return res.status(403).json({ error: "Sin permiso MANAGE_MESSAGES para fijar mensajes ajenos" });
  }
  db.prepare("UPDATE messages SET pinned = ? WHERE id = ?").run(msg.pinned ? 0 : 1, msg.id);
  // Refleja el cambio en tiempo real a quien tenga el canal abierto.
  // B1 (QA 2026-12-18): antes se emitía un payload PARCIAL
  // {id, channelId, pinned} mientras que el handler del cliente
  // (`message:update` → destructura `{message}`) y el de edición esperan
  // el mensaje COMPLETO → `p.channelId` lanzaba TypeError y la UI no se
  // enteraba del pin. Ahora se unifica: mismo formato que el edit.
  const io = getIo(req);
  if (io) {
    const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(msg.id);
    const payload = serializeMessage(row, req.user.id);
    io.to(`channel:${msg.channel_id}`).emit("message:update", { message: payload });
  }
  res.json({ pinned: !msg.pinned });
});

// GET /api/channels/:id/pins
router.get("/channels/:id/pins", requireAuth, (req, res) => {
  // Pentest #3: leía los pins de CUALQUIER canal (incluidos DMs) sin
  // control de acceso. Ahora aplica el mismo gate que el histórico.
  const channel = getChannelOr404(req.params.id, res);
  if (!channel) return;
  if (!canReadChannel(channel, req.user.id)) return res.status(403).json({ error: "Sin acceso" });
  // R2-1: los pins son histórico → mismo gate que GET messages.
  if (channel.server_id !== null && !userCan(channel.server_id, req.user.id, "READ_HISTORY", channel.id))
    return res.status(403).json({ error: "Sin permiso READ_HISTORY" });
  const rows = db.prepare("SELECT * FROM messages WHERE channel_id=? AND pinned=1 AND deleted=0 ORDER BY id DESC").all(channel.id);
  res.json({ messages: rows.map((r) => serializeMessage(r, req.user.id)) });
});

export default router;