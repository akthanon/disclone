import { Server } from "socket.io";
import { db } from "./db.js";
import { verifyAccessToken } from "./middleware/auth.js";
import { config } from "./config.js";
import { computePermissions } from "./lib/membership.js";
import { hasPermission, PERM } from "./lib/permissions.js";

// userId -> Set<socketId>
const onlineUsers = new Map();
// socketId -> { userId, voiceChannel }
const socketMeta = new Map();
// channelId -> Map(userId -> {mic,cam,screen}) — so whoever joins a channel
// immediately sees who has camera/screen active.
const voiceMedia = new Map();

// Pentest #2: membership control for Socket.IO events (before, the server
// accepted ANY subscription/relay from an authenticated client: it subscribed
// to other people's channels and received their messages).
// Server channel → being a member of the server AND having VIEW_CHANNEL
// (R2-1: a deny overwrite hides the channel in realtime too); DM → being a
// member of the channel.
export function canAccessChannel(channelId, userId) {
  const ch = db.prepare("SELECT id, server_id FROM channels WHERE id = ?").get(channelId);
  if (!ch) return false;
  if (ch.server_id === null) {
    return !!db
      .prepare("SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?")
      .get(ch.id, userId);
  }
  if (
    !db
      .prepare("SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?")
      .get(ch.server_id, userId)
  )
    return false;
  const perms = computePermissions(ch.server_id, userId, ch.id);
  return hasPermission(perms, PERM.VIEW_CHANNEL);
}

// R2-1 (round 2): when a channel's overwrites change, sockets already joined
// to the `channel:<id>` room would keep receiving message:new even if they
// lost VIEW_CHANNEL (the room was joined while access STILL existed). This
// function evicts every socket from channel rooms it can no longer see. It's
// called after PUT/DELETE of overwrites. The cost is bounded with a cache per
// (channel, user) to avoid repeated queries per socket.
export function enforceChannelAccess(io) {
  if (!io) return;
  const cache = new Map(); // `${channelId}:${userId}` -> bool
  for (const socket of io.sockets.sockets.values()) {
    const userId = socket.userId;
    if (!userId) continue;
    for (const room of [...socket.rooms]) {
      if (!room.startsWith("channel:")) continue;
      const channelId = Number(room.slice("channel:".length));
      if (!Number.isInteger(channelId)) continue;
      const key = `${channelId}:${userId}`;
      let ok = cache.get(key);
      if (ok === undefined) {
        ok = canAccessChannel(channelId, userId);
        cache.set(key, ok);
      }
      if (!ok) socket.leave(room);
    }
  }
}

// Minimal public user data for the voice UI (real names).
function userInfo(uid) {
  const r = db.prepare("SELECT id, username, avatar_url FROM users WHERE id = ?").get(uid);
  return r
    ? { id: r.id, username: r.username, avatarUrl: r.avatar_url }
    : { id: uid, username: `Usuario${uid}` };
}

export function isUserOnline(userId) {
  return onlineUsers.has(userId);
}

export function getOnlineUserIds() {
  return Array.from(onlineUsers.keys());
}

function broadcastPresence(io) {
  io.emit("presence:update", { online: getOnlineUserIds() });
}

export function initSocket(httpServer) {
  const io = new Server(httpServer, {
    cors: { origin: config.clientOrigin, credentials: true },
  });

  // ---- handshake auth ----
  io.use((socket, next) => {
    const token =
      socket.handshake.auth?.token ||
      (socket.handshake.headers.authorization || "").replace("Bearer ", "");
    if (!token) return next(new Error("unauthorized"));
    try {
      const payload = verifyAccessToken(token);
      // Pentest #9: same revocation check as requireAuth — a socket left
      // connected after the user's logout gets kicked out.
      const row = db.prepare("SELECT id, token_version FROM users WHERE id = ?").get(payload.sub);
      if (!row) return next(new Error("unauthorized"));
      if ((payload.tv ?? -1) !== (row.token_version ?? 0)) return next(new Error("unauthorized"));
      socket.userId = payload.sub;
      next();
    } catch {
      next(new Error("unauthorized"));
    }
  });

  io.on("connection", (socket) => {
    const userId = socket.userId;
    socketMeta.set(socket.id, { userId, voiceChannel: null });

    // track online
    if (!onlineUsers.has(userId)) onlineUsers.set(userId, new Set());
    onlineUsers.get(userId).add(socket.id);
    socket.join(`user:${userId}`);
    db.prepare("UPDATE users SET status='online', last_seen=? WHERE id=?").run(Date.now(), userId);
    broadcastPresence(io);

    // ---- typing indicators ----
    socket.on("typing", ({ channelId, isTyping }) => {
      // Pentest #2: only relayed to users with access to the channel.
      if (!channelId || !canAccessChannel(channelId, userId)) return;
      socket.to(`channel:${channelId}`).emit("typing", {
        channelId,
        userId,
        isTyping: !!isTyping,
      });
    });

    // ---- channel subscription (rooms) ----
    socket.on("channel:subscribe", (channelIds = []) => {
      // Pentest #2: any channel by id used to be joinable. Only channels the
      // user has access to (member) may be joined are allowed now.
      if (!Array.isArray(channelIds)) return;
      for (const id of channelIds) {
        if (canAccessChannel(id, userId)) socket.join(`channel:${id}`);
      }
    });
    socket.on("channel:unsubscribe", (channelIds = []) => {
      for (const id of channelIds) socket.leave(`channel:${id}`);
    });

    // ---- message broadcasts (triggered by REST handlers) ----
    // These are emitted server-side via emitToChannel(); nothing to do here.

    // ---- presence status change ----
    // R2-12 (round 2): values were stored WITHOUT validation — any string
    // slipped into users.status (breaking the presence UI) and custom_status
    // accepted arbitrarily long strings. Whitelist of statuses + max length;
    // invalid ones are silently ignored.
    const VALID_PRESENCE = new Set(["online", "idle", "dnd", "invisible", "offline"]);
    socket.on("presence:set", ({ status, customStatus } = {}) => {
      const sets = [];
      const vals = [];
      if (status !== undefined && VALID_PRESENCE.has(status)) {
        sets.push("status=?");
        vals.push(status);
      }
      if (customStatus !== undefined && typeof customStatus === "string" && customStatus.length <= 128) {
        sets.push("custom_status=?");
        vals.push(customStatus);
      }
      if (!sets.length) return; // all invalid: ignore without error
      vals.push(userId);
      db.prepare(`UPDATE users SET ${sets.join(",")} WHERE id=?`).run(...vals);
      const row = db.prepare("SELECT status, custom_status FROM users WHERE id = ?").get(userId);
      io.emit("user:updated", { userId, status: row.status, customStatus: row.custom_status });
    });

    // ================= VOICE / VIDEO =================
    socket.on("voice:join", ({ channelId }) => {
      // Pentest #2: validate channel membership before entering the voice
      // room (nonexistent channel or from another server → no effect).
      if (!channelId || !canAccessChannel(channelId, userId)) return;
      const room = `voice:${channelId}`;
      // U-2 (2026-12-18): voice channel switch — notify the PREVIOUS channel.
      // Before, leaveVoice() was silent here: people in the old channel still
      // saw you connected and YOUR client kept you in its roster → you
      // appeared in TWO voice channels at once. The peer-left is emitted
      // while still in the old room so you receive it too and clean your own
      // roster (see also the voice:leave handler).
      const prevCh = socketMeta.get(socket.id)?.voiceChannel;
      if (prevCh && prevCh !== channelId) {
        voiceMedia.get(prevCh)?.delete(userId);
        io.to(`voice:${prevCh}`).emit("voice:peer-left", { userId, channelId: prevCh });
      }
      // leave previous voice channel if any
      leaveVoice(socket, io);
      socket.join(room);
      socketMeta.get(socket.id).voiceChannel = channelId;

      // tell existing members someone joined (with real name for the UI)
      socket.to(room).emit("voice:peer-joined", { userId, channelId, user: userInfo(userId) });
      // tell the joiner who is already here (they will initiate offers)
      const existing = new Set();
      for (const [sid, meta] of socketMeta) {
        if (meta.userId !== userId && meta.voiceChannel === channelId && io.sockets.sockets.get(sid)?.rooms?.has(room)) {
          existing.add(meta.userId);
        }
      }
      socket.emit("voice:peers", { channelId, peers: Array.from(existing).map(userInfo) });
      // broadcast current voice state (names + media: active camera/screen)
      io.to(room).emit("voice:state", { channelId, states: getVoiceStates(io, room) });
    });

    socket.on("voice:leave", ({ channelId }) => {
      // U-2 (2026-12-18): the authoritative channel is the one the server
      // has (the one the client sends could be stale). The peer-left is
      // emitted BEFORE leaving the room so you receive it too: without it,
      // your client kept you in that channel's roster and you kept
      // appearing in the sidebar in a channel you were no longer connected to.
      const prevCh = socketMeta.get(socket.id)?.voiceChannel || channelId;
      if (prevCh) {
        voiceMedia.get(prevCh)?.delete(userId);
        io.to(`voice:${prevCh}`).emit("voice:peer-left", { userId, channelId: prevCh });
      }
      leaveVoice(socket, io);
    });

    // WebRTC signaling relay (offer/answer/ice) targeted to a specific user
    socket.on("voice:signal", ({ to, data }) => {
      // Pentest #2: only relay signals between users who are in the SAME
      // voice channel right now (before, any authenticated socket could
      // inject offers/answers/ICE to any user).
      const myVoice = socketMeta.get(socket.id)?.voiceChannel;
      if (to == null || !myVoice) return;
      const theirVoice = Array.from(socketMeta.values()).some(
        (m) => m.userId === Number(to) && m.voiceChannel === myVoice
      );
      if (!theirVoice) return;
      io.to(`user:${to}`).emit("voice:signal", { from: userId, data });
    });

    // broadcast local media/state changes (mute, video, screen) within voice channel
    socket.on("voice:media-state", ({ channelId, media }) => {
      let m = voiceMedia.get(channelId);
      if (!m) { m = new Map(); voiceMedia.set(channelId, m); }
      m.set(userId, media || {});
      socket.to(`voice:${channelId}`).emit("voice:media-state", { userId, media });
    });

    socket.on("disconnect", () => {
      const meta = socketMeta.get(socket.id);
      if (meta?.voiceChannel) {
        voiceMedia.get(meta.voiceChannel)?.delete(userId);
        io.to(`voice:${meta.voiceChannel}`).emit("voice:peer-left", { userId, channelId: meta.voiceChannel });
      }
      const set = onlineUsers.get(userId);
      if (set) {
        set.delete(socket.id);
        if (set.size === 0) {
          onlineUsers.delete(userId);
          db.prepare("UPDATE users SET status='offline', last_seen=? WHERE id=?").run(Date.now(), userId);
          io.emit("presence:update", { online: getOnlineUserIds() });
          io.emit("user:updated", { userId, status: "offline" });
        }
      }
      socketMeta.delete(socket.id);
    });
  });

  return io;
}

function socketSocketsInRoom(io, room) {
  const set = new Set();
  // socket.io v4: io.in(room).fetchSockets() is async; keep a sync best-effort map
  for (const [sid, meta] of socketMeta) {
    // crude: rely on rooms tracking via adapter. Use internal rooms if available.
    if (io.sockets.sockets.get(sid)?.rooms?.has(room)) set.add(sid);
  }
  return set;
}

function getVoiceStates(io, room) {
  const states = [];
  for (const [sid, meta] of socketMeta) {
    if (meta.voiceChannel && io.sockets.sockets.get(sid)?.rooms?.has(room)) {
      const mediaMap = voiceMedia.get(meta.voiceChannel);
      states.push({
        userId: meta.userId,
        user: userInfo(meta.userId),
        media: mediaMap?.get(meta.userId) || null,
      });
    }
  }
  return states;
}

function leaveVoice(socket, io) {
  const meta = socketMeta.get(socket.id);
  if (meta?.voiceChannel) {
    socket.leave(`voice:${meta.voiceChannel}`);
    meta.voiceChannel = null;
  }
}

// ---- helpers used by REST routes to push events ----
export function emitToChannel(io, channelId, event, payload) {
  io.to(`channel:${channelId}`).emit(event, payload);
}

// Forces disconnection of all of a user's sockets (when the account is
// deleted). The "disconnect" handler takes care of cleanup: leaving voice
// channels (voice:peer-left to the others), presence removal and broadcast.
export function disconnectUserSockets(io, userId) {
  if (!io) return;
  for (const [sid, meta] of socketMeta) {
    if (meta.userId === userId) {
      const s = io.sockets.sockets.get(sid);
      if (s) {
        try { s.disconnect(true); } catch {}
      }
    }
  }
}

export { onlineUsers };