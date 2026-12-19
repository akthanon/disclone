import { Router } from "express";
import { z } from "zod";
import rateLimit from "express-rate-limit";
import { db, now } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
// Pentest #5: friendship responses used rowToUser (with email).
import { rowToPublic } from "../lib/membership.js";
// R3-5: the new DM payload is serialized the same way as in POST /channels/dm.
import { serializeChannel, dmChannelMembers } from "./channels.js";

const router = Router();

function getIo(req) {
  return req.app.get("io");
}

// R2-11 (round 2): POST /friends had NO control at all: a client could
// queue infinite friendship requests (spam of notifications and pending
// rows). Rate-limit per (IP+user), cap on outgoing pendings, and lazy
// expiration after 30 days.
const friendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}:${req.user?.id ?? "?"}`,
  message: { error: "Demasiadas solicitudes, espera 15 minutos" },
});

const MAX_OUTGOING_PENDING = 30;
const PENDING_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Lazy expiration: deletes pendings older than 30 days when using the
// friends API (no background job).
function expireStalePending() {
  db.prepare("DELETE FROM friendships WHERE status='pending' AND created_at < ?").run(now() - PENDING_TTL_MS);
}

// Returns the friendship status (or null) between two users in either direction.
function friendshipBetween(a, b) {
  return (
    db.prepare("SELECT * FROM friendships WHERE user_id=? AND friend_id=?").get(a, b) ||
    db.prepare("SELECT * FROM friendships WHERE user_id=? AND friend_id=?").get(b, a) ||
    null
  );
}

// R3-5 (round 3): when a friendship becomes ACCEPTED, the 1:1 DM between
// both is created (or reused) and channel:added is emitted to BOTH users.
// Before only friend:accepted was emitted: the DM did not appear in
// anyone's sidebar until reloading the page, and the recipient got no
// real-time notice (the friends UI had to guess). Same pattern as POST /channels/dm.
function openDmAndNotify(io, userIdA, userIdB) {
  if (!io) return null;
  let channel = db
    .prepare(
      `SELECT c.* FROM channels c
       JOIN channel_members a ON a.channel_id = c.id AND a.user_id = ?
       JOIN channel_members b ON b.channel_id = c.id AND b.user_id = ?
       WHERE c.type = 'dm'`
    )
    .get(userIdA, userIdB);
  if (!channel) {
    const t = now();
    const info = db
      .prepare("INSERT INTO channels (name, type, created_at, owner_id) VALUES (?, 'dm', ?, ?)")
      .run(`dm-${userIdA}-${userIdB}`, t, userIdA);
    const channelId = Number(info.lastInsertRowid);
    const stmt = db.prepare("INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?,?,?)");
    stmt.run(channelId, userIdA, t);
    stmt.run(channelId, userIdB, t);
    channel = db.prepare("SELECT * FROM channels WHERE id = ?").get(channelId);
  }
  for (const uid of [userIdA, userIdB]) {
    // U-4 (round 4): the channel arrives WITH its members so the rail
    // shows the conversation name instantly (without opening the DM).
    io.to(`user:${uid}`).emit("channel:added", {
      channel: { ...serializeChannel(channel, uid), members: dmChannelMembers(channel.id) },
    });
  }
  return channel;
}

// ---------- FRIEND LIST + REQUESTS ----------
// GET /api/friends
router.get("/", requireAuth, (req, res) => {
  const me = req.user.id;
  expireStalePending();

  // Accepted friends (in either direction)
  const rows = db
    .prepare(
      `SELECT * FROM friendships
       WHERE status='accepted' AND (user_id=? OR friend_id=?)`
    )
    .all(me, me);
  const friends = rows.map((f) => {
    const otherId = f.user_id === me ? f.friend_id : f.user_id;
    const u = db.prepare("SELECT * FROM users WHERE id=?").get(otherId);
    return { user: rowToPublic(u), since: f.updated_at };
  });

  // Incoming requests (pending toward me)
  const incoming = db
    .prepare("SELECT * FROM friendships WHERE friend_id=? AND status='pending'")
    .all(me)
    .map((f) => ({
      id: f.id,
      from: rowToPublic(db.prepare("SELECT * FROM users WHERE id=?").get(f.user_id)),
      createdAt: f.created_at,
    }));

  // Outgoing requests (pending ones I sent)
  const outgoing = db
    .prepare("SELECT * FROM friendships WHERE user_id=? AND status='pending'")
    .all(me)
    .map((f) => ({
      id: f.id,
      to: rowToPublic(db.prepare("SELECT * FROM users WHERE id=?").get(f.friend_id)),
      createdAt: f.created_at,
    }));

  res.json({ friends, incoming, outgoing });
});

// ---------- SEND REQUEST ----------
// POST /api/friends  { username } | { userId }
const RequestSchema = z.object({
  username: z.string().min(2).max(32).optional(),
  userId: z.number().int().positive().optional(),
});
router.post("/", requireAuth, friendLimiter, (req, res) => {
  const parsed = RequestSchema.safeParse(req.body || {});
  if (!parsed.success || (!parsed.data.username && !parsed.data.userId))
    return res.status(400).json({ error: "Indica username o userId" });

  const me = req.user.id;
  let target = null;
  if (parsed.data.userId) {
    target = db.prepare("SELECT * FROM users WHERE id=?").get(parsed.data.userId);
  } else {
    target = db
      .prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE")
      .get(parsed.data.username);
  }
  if (!target) return res.status(404).json({ error: "Usuario no encontrado" });
  if (target.id === me) return res.status(400).json({ error: "No puedes agregarte a ti mismo" });

  const existing = friendshipBetween(me, target.id);
  if (existing) {
    if (existing.status === "accepted")
      return res.status(409).json({ error: "Ya son amigos" });
    // Pending request in the opposite direction → mutually accept automatically
    if (existing.user_id !== me) {
      db.prepare("UPDATE friendships SET status='accepted', updated_at=? WHERE id=?").run(now(), existing.id);
      const io = getIo(req);
      if (io) io.to(`user:${existing.user_id}`).emit("friend:accepted", { by: rowToPublic(req.user) });
      // R3-5: the 1:1 DM is born with the friendship and both are notified instantly.
      openDmAndNotify(getIo(req), me, target.id);
      return res.json({ ok: true, autoAccepted: true, friend: rowToPublic(target) });
    }
    return res.status(409).json({ error: "Ya tienes una solicitud pendiente con este usuario" });
  }

  // R2-11: lazy expiration + cap on OUTGOING pendings (before, infinite
  // requests to strangers could accumulate).
  expireStalePending();
  const outCount = db
    .prepare("SELECT COUNT(*) c FROM friendships WHERE user_id = ? AND status = 'pending'")
    .get(me).c;
  if (outCount >= MAX_OUTGOING_PENDING)
    return res.status(429).json({
      error: `Tienes demasiadas solicitudes pendientes (máximo ${MAX_OUTGOING_PENDING})`,
    });

  const t = now();
  db.prepare(
    "INSERT INTO friendships (user_id, friend_id, status, created_at, updated_at) VALUES (?,?, 'pending', ?, ?)"
  ).run(me, target.id, t, t);

  // Notify the recipient in real time
  const io = getIo(req);
  if (io) io.to(`user:${target.id}`).emit("friend:request", { from: rowToPublic(req.user) });

  res.status(201).json({ ok: true, to: rowToPublic(target) });
});

// ---------- ACCEPT REQUEST ----------
// POST /api/friends/:userId/accept   (:userId = who sent the request)
router.post("/:userId/accept", requireAuth, (req, res) => {
  const me = req.user.id;
  const otherId = Number(req.params.userId);
  const row = db
    .prepare("SELECT * FROM friendships WHERE user_id=? AND friend_id=? AND status='pending'")
    .get(otherId, me);
  if (!row) return res.status(404).json({ error: "Solicitud no encontrada" });

  db.prepare("UPDATE friendships SET status='accepted', updated_at=? WHERE id=?").run(now(), row.id);
  const io = getIo(req);
  if (io) io.to(`user:${otherId}`).emit("friend:accepted", { by: rowToPublic(req.user) });
  // R3-5: the 1:1 DM is born with the friendship and both are notified
  // instantly (channel:added), no reload needed.
  openDmAndNotify(io, me, otherId);
  res.json({ ok: true, friend: rowToPublic(db.prepare("SELECT * FROM users WHERE id=?").get(otherId)) });
});

// ---------- REJECT / CANCEL REQUEST ----------
// DELETE /api/friends/:userId/request  (I reject it if they sent it to me; I cancel it if I sent it)
router.delete("/:userId/request", requireAuth, (req, res) => {
  const me = req.user.id;
  const otherId = Number(req.params.userId);
  const row =
    db.prepare("SELECT * FROM friendships WHERE user_id=? AND friend_id=? AND status='pending'").get(otherId, me) ||
    db.prepare("SELECT * FROM friendships WHERE user_id=? AND friend_id=? AND status='pending'").get(me, otherId);
  if (!row) return res.status(404).json({ error: "Solicitud no encontrada" });

  db.prepare("DELETE FROM friendships WHERE id=?").run(row.id);
  const io = getIo(req);
  if (io && row.user_id !== me) {
    io.to(`user:${row.user_id}`).emit("friend:request-canceled", { by: req.user.id });
  }
  res.json({ ok: true });
});

// ---------- REMOVE FRIENDSHIP ----------
// DELETE /api/friends/:userId
router.delete("/:userId", requireAuth, (req, res) => {
  const me = req.user.id;
  const otherId = Number(req.params.userId);
  const info = db
    .prepare(
      "DELETE FROM friendships WHERE status='accepted' AND ((user_id=? AND friend_id=?) OR (user_id=? AND friend_id=?))"
    )
    .run(me, otherId, otherId, me);
  if (!info.changes) return res.status(404).json({ error: "No son amigos" });
  res.json({ ok: true });
});

export default router;