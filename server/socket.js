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
// channelId -> Map(userId -> {mic,cam,screen}) — para que quien se une a un
// canal vea de inmediato quién tiene cámara/pantalla activas.
const voiceMedia = new Map();

// Pentest #2: control de pertenencia para los eventos de Socket.IO (antes el
// servidor aceptaba CUALQUIER suscripción/retransmisión de un cliente
// autenticado: subscribía a canales ajenos y recepcionaba sus mensajes).
// Canal de servidor → ser miembro del servidor Y tener VIEW_CHANNEL (R2-1:
// un overwrite con deny oculta el canal también en tiempo real); DM → ser
// miembro del canal.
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

// R2-1 (ronda 2): cuando cambian los overwrites de un canal, los sockets que
// ya estén unidos a la sala `channel:<id>` seguirían recepcionando message:new
// aunque hubieran perdido VIEW_CHANNEL (la sala se unió cuando TODAVÍA había
// acceso). Esta función expulsa a todo socket de las salas de canal que ya no
// pueda ver. Se llama tras PUT/DELETE de overwrites. El coste se acota con un
// cache por (canal, usuario) para no repetir consultas por socket.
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

// Datos públicos mínimos de un usuario para la UI de voz (nombres reales).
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
      // Pentest #9: mismo check de revocación que requireAuth — un socket
      // conectado tras el logout del usuario queda fuera.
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
      // Pentest #2: solo se retransmite a quien tenga acceso al canal.
      if (!channelId || !canAccessChannel(channelId, userId)) return;
      socket.to(`channel:${channelId}`).emit("typing", {
        channelId,
        userId,
        isTyping: !!isTyping,
      });
    });

    // ---- channel subscription (rooms) ----
    socket.on("channel:subscribe", (channelIds = []) => {
      // Pentest #2: antes se unía a cualquier canal por id. Solo se permite
      // unirse a canales a los que el usuario tiene acceso (miembro).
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
    // R2-12 (ronda 2): los valores se guardaban SIN validar — cualquier
    // cadena se colaba en users.status (rompiendo la UI de presence) y
    // custom_status aceptaba strings arbitrariamente largos. Whitelist de
    // estados + longitud máx.; los inválidos se ignoran en silencio.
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
      if (!sets.length) return; // todo inválido: ignorar sin error
      vals.push(userId);
      db.prepare(`UPDATE users SET ${sets.join(",")} WHERE id=?`).run(...vals);
      const row = db.prepare("SELECT status, custom_status FROM users WHERE id = ?").get(userId);
      io.emit("user:updated", { userId, status: row.status, customStatus: row.custom_status });
    });

    // ================= VOICE / VIDEO =================
    socket.on("voice:join", ({ channelId }) => {
      // Pentest #2: validar pertenencia al canal antes de entrar en la sala
      // de voz (canal inexistente o de otro servidor → sin efecto).
      if (!channelId || !canAccessChannel(channelId, userId)) return;
      const room = `voice:${channelId}`;
      // U-2 (2026-12-18): cambio de canal de voz — avisar al canal ANTERIOR.
      // Antes leaveVoice() era silencioso aquí: la gente del canal viejo te
      // seguía viendo conectado y TU cliente te mantenía en su roster →
      // aparecías en DOS canales de voz a la vez. El peer-left se emite
      // estando aún en la sala vieja para que tú también lo recibas y
      // limpies tu propio roster (ver también el handler voice:leave).
      const prevCh = socketMeta.get(socket.id)?.voiceChannel;
      if (prevCh && prevCh !== channelId) {
        voiceMedia.get(prevCh)?.delete(userId);
        io.to(`voice:${prevCh}`).emit("voice:peer-left", { userId, channelId: prevCh });
      }
      // leave previous voice channel if any
      leaveVoice(socket, io);
      socket.join(room);
      socketMeta.get(socket.id).voiceChannel = channelId;

      // tell existing members someone joined (con nombre real para la UI)
      socket.to(room).emit("voice:peer-joined", { userId, channelId, user: userInfo(userId) });
      // tell the joiner who is already here (they will initiate offers)
      const existing = new Set();
      for (const [sid, meta] of socketMeta) {
        if (meta.userId !== userId && meta.voiceChannel === channelId && io.sockets.sockets.get(sid)?.rooms?.has(room)) {
          existing.add(meta.userId);
        }
      }
      socket.emit("voice:peers", { channelId, peers: Array.from(existing).map(userInfo) });
      // broadcast current voice state (nombres + media: cámara/pantalla activas)
      io.to(room).emit("voice:state", { channelId, states: getVoiceStates(io, room) });
    });

    socket.on("voice:leave", ({ channelId }) => {
      // U-2 (2026-12-18): el canal autoritativo es el que tiene el servidor
      // (el que manda el cliente podría estar desfasado). El peer-left se
      // emite ANTES de salir de la sala para que tú también lo recibas: sin
      // él, tu cliente te mantenía en el roster de ese canal y seguías
      // apareciendo en la sidebar en un canal al que ya no estabas conectado.
      const prevCh = socketMeta.get(socket.id)?.voiceChannel || channelId;
      if (prevCh) {
        voiceMedia.get(prevCh)?.delete(userId);
        io.to(`voice:${prevCh}`).emit("voice:peer-left", { userId, channelId: prevCh });
      }
      leaveVoice(socket, io);
    });

    // WebRTC signaling relay (offer/answer/ice) targeted to a specific user
    socket.on("voice:signal", ({ to, data }) => {
      // Pentest #2: solo retransmitir señales entre usuarios que estén en el
      // MISMO canal de voz ahora mismo (antes cualquier socket autenticado
      // podía inyectar offers/answers/ICE a cualquier usuario).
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

// Fuerza la desconexión de todos los sockets de un usuario (al eliminar la
// cuenta). El handler "disconnect" se encarga del cleanup: salida de canales
// de voz (voice:peer-left a los demás), borrado de presence y broadcast.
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