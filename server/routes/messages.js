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

// Rate limit specific to the messages POST (multipart with attachments):
// prevents disk spam (30 messages/min; the global apiLimiter is 600).
// Keyed by (IP + user): per-account anti-spam protection is kept, and a
// shared NAT / repeated suite runs do not exhaust the global bucket
// (req.user already exists: the limiter goes after requireAuth).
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
  // R2-1 (round 2): now also requires VIEW_CHANNEL on server channels
  // (a deny overwrite hides the channel; before, being a member was enough).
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
    // Pentest #5: the `author` of each message exposed everyone's email
    // (rowToUser includes it). rowToPublic omits email/createdAt and
    // keeps what the UI paints (avatar, tag, status, bio, publicKey).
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
  // R2-1 (round 2): reading history requires READ_HISTORY — a role with
  // that permission set to `false` (or a deny overwrite) blocks reading
  // without preventing reacting/pinning if ADD_REACTIONS/MANAGE_MESSAGES stay active.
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
  // R3-1 (round 3): in E2E DMs the content travels as a JSON of v2 seals
  // (one ciphertext per recipient device key), much larger than plain
  // text. The 4000-character cap is still enforced for plain text, but it
  // is validated AFTER parsing depending on `enc` (see further down);
  // here E2E ciphertext up to 64 KB is accepted.
  content: z.string().max(65536).default(""),
  // nullish: the client sends replyTo: null when there is no quoted reply
  replyTo: z.number().int().positive().nullish(),
  enc: z.enum(["server", "e2e"]).nullish(),
  nonce: z.string().nullish(),
});
router.post("/channels/:id/messages", requireAuth, msgUploadLimiter, uploadFiles.array("files", 10), (req, res) => {
  const channel = getChannelOr404(req.params.id, res);
  if (!channel) return;
  if (!canReadChannel(channel, req.user.id)) return res.status(403).json({ error: "Sin acceso" });
  // R2-2 (round 2): only text/DM channels accept messages — before, one
  // could post in voice or category channels (incoherent data).
  if (channel.type === "voice" || channel.type === "category")
    return res.status(400).json({ error: "Este canal no admite mensajes" });
  // R2-1: SEND_MESSAGES is evaluated WITH this channel's overwrites.
  if (channel.server_id !== null && !userCan(channel.server_id, req.user.id, "SEND_MESSAGES", channel.id))
    return res.status(403).json({ error: "Sin permiso SEND_MESSAGES" });

  const parsed = SendSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos" });
  const { content, replyTo, enc, nonce } = parsed.data;
  // R3-1: the classic 4000-character cap is kept for PLAIN TEXT;
  // E2E ciphertext (v2 seals) can be larger and is allowed up to 64 KB.
  if (enc !== "e2e" && content.length > 4000)
    return res.status(400).json({ error: "Mensaje demasiado largo (máximo 4000 caracteres)" });
  // ⚠️ req.files is [] (truthy) when there are no attachments: the old
  // check let completely empty messages through. The LENGTH must be checked.
  // Trim is also done: "   " (only spaces) is not a valid message either.
  const trimmed = String(content || "").trim();
  if (!trimmed && !(req.files && req.files.length)) return res.status(400).json({ error: "Mensaje vacío" });

  // R2-2 (round 2): replyTo must exist, be in the SAME channel and not be
  // deleted (before, any id was stored: quotes hung off messages from
  // ANOTHER channel or already removed, and the UI rendered broken references).
  if (replyTo != null) {
    const target = db.prepare("SELECT channel_id, deleted FROM messages WHERE id = ?").get(replyTo);
    if (!target || target.channel_id !== channel.id || target.deleted)
      return res.status(400).json({ error: "replyTo inválido" });
  }

  let storedContent = content;
  let storedEnc = "server";
  let storedNonce = null;

  // R2-6 (round 2): the client's `enc` flag is IGNORED on server
  // channels — they are always encrypted at-rest with the channel key ('server').
  // Before, a malicious or buggy client could store 'e2e' in a server
  // channel (ciphertext the rest of the members could not decrypt) or
  // degrade a DM to 'server'. In DMs/group DMs 'e2e' is honored with nonce.
  const isDmChannel = channel.server_id === null;
  // R3-11 (round 3): on server channels `enc:"e2e"` is NO LONGER ignored
  // silently — R2-6 itself let it pass and a buggy client stored
  // 'e2e' ciphertext undecipherable for the rest (the pentest found msg
  // 226 like that). Now it is rejected with 400: the error is visible and
  // the data is not corrupted. (The real client only sends enc:"e2e" in DMs.)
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

// R3-4 (round 3): fetch ONE message by id — the UI uses it to preview
// the quoted message ("↩ author: snippet") without depending on having
// the full history loaded. Same access rules as the channel history
// (membership + VIEW_CHANNEL + READ_HISTORY). 404 if it does not exist or is deleted.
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
  // Pentest #3 (BOLA class): the author must still be able to read the
  // channel (e.g. if they were removed from the server between writing and editing).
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
  // Pentest #3 (BOLA class): without access to the channel, neither the
  // author nor anyone can delete the message (even with management permissions on the server).
  if (!channel || !canReadChannel(channel, req.user.id))
    return res.status(403).json({ error: "Sin acceso al canal del mensaje" });
  const isAuthor = msg.author_id === req.user.id;
  const canManage = channel.server_id !== null && userCan(channel.server_id, req.user.id, "MANAGE_MESSAGES");
  if (!isAuthor && !canManage) return res.status(403).json({ error: "Sin permiso" });
  db.prepare("UPDATE messages SET deleted = 1 WHERE id = ?").run(msg.id);
  // R2-7 (round 2): the attachments of the deleted message ALSO disappear
  // (row + file on disk). Before the message was hidden (deleted=1) but
  // the file kept being served publicly at /uploads/files/... for up to 7
  // days of cache, and the row stayed orphaned forever.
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
  // Pentest #3: reacting requires being able to READ the message's channel
  // (before, anyone could react to messages in other people's DMs) and,
  // on servers, having ADD_REACTIONS (by default all members have it).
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
  // Pentest #3: pinning/unpinning required being a member of the channel
  // AND (on servers) MANAGE_MESSAGES or being the author. In DMs any
  // member can pin (equivalent to Discord's default behavior).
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
  // Reflects the change in real time to whoever has the channel open.
  // B1 (QA 2026-12-18): before, a PARTIAL payload was emitted
  // {id, channelId, pinned} while the client handler
  // (`message:update` → destructures `{message}`) and the edit one expect
  // the COMPLETE message → `p.channelId` threw TypeError and the UI never
  // learned about the pin. Now it is unified: same format as edit.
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
  // Pentest #3: it read pins from ANY channel (including DMs) without
  // access control. Now it applies the same gate as history.
  const channel = getChannelOr404(req.params.id, res);
  if (!channel) return;
  if (!canReadChannel(channel, req.user.id)) return res.status(403).json({ error: "Sin acceso" });
  // R2-1: pins are history → same gate as GET messages.
  if (channel.server_id !== null && !userCan(channel.server_id, req.user.id, "READ_HISTORY", channel.id))
    return res.status(403).json({ error: "Sin permiso READ_HISTORY" });
  const rows = db.prepare("SELECT * FROM messages WHERE channel_id=? AND pinned=1 AND deleted=0 ORDER BY id DESC").all(channel.id);
  res.json({ messages: rows.map((r) => serializeMessage(r, req.user.id)) });
});

export default router;