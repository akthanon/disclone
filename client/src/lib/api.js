// Small fetch wrapper with automatic token refresh.
import { tServerError } from "./i18n.js";

const API = "/api";

// ⚠️ CRITICAL BUG FIXED: these two keys were the SAME string (a corrupt
// "…" character made them equal) → access and refresh were stored in the
// same slot and the refresh token overwrote the access token → ALL requests
// went out with the wrong token (burst of 401s), the socket died (nobody
// appeared in calls) and proactive refresh never saw a valid JWT.
const TOKEN_KEY = "disclone:sess_m";
const REFRESH_KEY = "disclone:sess_r";
const USER_KEY = "disclone:user";
// Old corrupt key (both tokens shared this slot). The stored value was
// ALWAYS the refresh token (setTokens wrote it last), so we migrate it to
// the correct key: the user does NOT lose their session.
const LEGACY_KEY = "disclone:\u2026oken";
try {
  const legacy = localStorage.getItem(LEGACY_KEY);
  if (legacy && !localStorage.getItem(REFRESH_KEY)) {
    localStorage.setItem(REFRESH_KEY, legacy);
  }
  if (legacy) localStorage.removeItem(LEGACY_KEY);
} catch {}

export function getTokens() {
  try {
    return {
      access: localStorage.getItem(TOKEN_KEY),
      refresh: localStorage.getItem(REFRESH_KEY),
    };
  } catch {
    return { access: null, refresh: null };
  }
}

export function setTokens({ accessToken, refreshToken }) {
  if (accessToken) localStorage.setItem(TOKEN_KEY, accessToken);
  if (refreshToken) localStorage.setItem(REFRESH_KEY, refreshToken);
}

export function clearTokens() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(REFRESH_KEY);
  localStorage.removeItem(USER_KEY);
}

export function getStoredUser() {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
export function setStoredUser(user) {
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

let refreshPromise = null;
export async function refreshAccessToken() {
  const { refresh } = getTokens();
  if (!refresh) return null;
  if (!refreshPromise) {
    refreshPromise = (async () => {
      try {
        const doRefresh = (token) =>
          fetch(`${API}/auth/refresh`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refreshToken: token }),
          });
        let res = await doRefresh(refresh);
        measureClockSkew(res);
        let data = res.ok ? await res.json() : null;
        if (!data) {
          // Multi-tab recovery: another tab may have rotated the token
          // in the meantime. Retry ONCE with the current value from
          // localStorage (if it changed, it's newer than the one we're using).
          const current = getTokens().refresh;
          if (current && current !== refresh) {
            const res2 = await doRefresh(current);
            if (res2.ok) data = await res2.json();
          }
        }
        if (!data) return null;
        setTokens(data);
        if (data.user) setStoredUser(data.user);
        // The socket uses `auth` as a function that reads localStorage on EVERY
        // handshake, so the new token is picked up automatically. If it is down
        // (e.g. the previous handshake failed due to an expired token), force
        // an immediate retry instead of waiting for the backoff.
        import("./socket.js")
          .then((m) => {
            const s = m.getSocket();
            if (s && !s.connected) {
              try { s.disconnect(); s.connect(); } catch {}
            }
          })
          .catch(() => {});
        return data.accessToken;
      } catch {
        return null;
      } finally {
        refreshPromise = null;
      }
    })();
  }
  return refreshPromise;
}

// Proactive refresh: use it BEFORE firing parallel loads to avoid the
// 401 burst when the access token has already expired.
export async function ensureFreshToken() {
  const { access } = getTokens();
  if (tokenExpiringSoon(access)) {
    await refreshAccessToken();
  }
}

// Decodes a JWT payload (base64url WITH correct padding — without it,
// atob throws and tokenExpiringSoon always returned false → there was
// never proactive refresh and the console filled up with 401s).
function decodeJwtPayload(token) {
  try {
    const seg = String(token || "").split(".")[1];
    if (!seg) return null;
    const b64 = seg.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 2 ? "==" : b64.length % 4 === 3 ? "=" : "";
    return JSON.parse(atob(b64 + pad));
  } catch {
    return null;
  }
}

// Does the access token expire in less than 2 minutes? (proactive refresh
// to avoid 401 bursts in the console when reloading the app)
function tokenExpiringSoon(access) {
  if (!access) return false;
  const payload = decodeJwtPayload(access);
  return !!payload && typeof payload.exp === "number" && serverNowMs() / 1000 > payload.exp - 120;
}

// --- Clock skew correction -------------------------------------------
// If the device clock runs slow/fast, tokenExpiringSoon evaluates
// expiration incorrectly (never renews in time → 401 burst).
// We use the `Date` header from a response from the server itself to
// estimate the offset and correct all time comparisons.
let clockSkewMs = 0; // serverTime - localTime
let skewMeasured = false;
function measureClockSkew(res) {
  if (skewMeasured) return;
  const d = res?.headers?.get?.("Date");
  if (!d) return;
  const serverMs = Date.parse(d);
  if (!Number.isNaN(serverMs)) {
    clockSkewMs = serverMs - Date.now();
    skewMeasured = true;
  }
}
function serverNowMs() {
  return Date.now() + clockSkewMs;
}

// Id of the signed-in user (for WebRTC logic, e.g. polite/impolite).
export function getMyId() {
  const u = getStoredUser();
  if (u?.id != null) return u.id;
  const { access } = getTokens();
  if (!access) return null;
  const p = decodeJwtPayload(access);
  return p?.sub ?? null;
}

async function request(path, options = {}, retry = true) {
  const { access } = getTokens();
  const headers = { ...(options.headers || {}) };
  if (!(options.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }
  if (access) headers["Authorization"] = `Bearer ${access}`;

  // Proactive refresh if the token is about to expire
  if (retry && tokenExpiringSoon(access)) {
    const fresh = await refreshAccessToken();
    if (fresh) headers["Authorization"] = `Bearer ${fresh}`;
  }

  let res = await fetch(`${API}${path}`, { ...options, headers });
  measureClockSkew(res);

  if (res.status === 401 && retry) {
    const newAccess = await refreshAccessToken();
    if (newAccess) {
      headers["Authorization"] = `Bearer ${newAccess}`;
      // Retry and go through the SAME parsing/error handling again
      // (before, the Response was returned unparsed → undefined data).
      res = await fetch(`${API}${path}`, { ...options, headers });
    }
  }

  const ct = res.headers.get("content-type") || "";
  const data = ct.includes("application/json") ? await res.json() : await res.text();
  if (!res.ok) {
    // B7 (QA 2026-12-18): the server's business errors (Spanish) are
    // translated to EN when the UI is in English; unknown ones are left
    // as-is (never lose the original message).
    const raw = data && typeof data === "object" ? data.error : null;
    const err = new Error(tServerError(raw) || `Error ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  get: (path) => request(path),
  post: (path, body) =>
    request(path, {
      method: "POST",
      body: body instanceof FormData ? body : JSON.stringify(body || {}),
    }),
  patch: (path, body) => request(path, { method: "PATCH", body: JSON.stringify(body || {}) }),
  put: (path, body) => request(path, { method: "PUT", body: JSON.stringify(body || {}) }),
  del: (path) => request(path, { method: "DELETE" }),

  // convenience
  register: (body) => request("/auth/register", { method: "POST", body: JSON.stringify(body) }),
  login: (body) => request("/auth/login", { method: "POST", body: JSON.stringify(body) }),
  logout: () => request("/auth/logout", { method: "POST", body: JSON.stringify({ refreshToken: getTokens().refresh }) }),
  me: () => request("/users/me"),
  updateMe: (body) => request("/users/me", { method: "PATCH", body: JSON.stringify(body) }),
  // R2-9 (round 2): the transfers map is optional:
  // { servers: {serverId: newOwnerId}, channels: {channelId: newOwnerId} }
  // (groups I own). Without it, my own servers are deleted.
  deleteMe: (password, transfers) =>
    request("/users/me", { method: "DELETE", body: JSON.stringify(transfers ? { password, transfers } : { password }) }),
  // R3-1: deviceId stably identifies this device; the server stores the
  // key per (user, device) in user_device_keys.
  setKey: (publicKey, deviceId) =>
    request("/users/me/key", {
      method: "PUT",
      body: JSON.stringify(deviceId ? { publicKey, deviceId } : { publicKey }),
    }),
  uploadAvatar: (file) => {
    const fd = new FormData();
    fd.append("avatar", file);
    return request("/users/me/avatar", { method: "POST", body: fd });
  },

  servers: () => request("/servers"),
  createServer: (name) => request("/servers", { method: "POST", body: JSON.stringify({ name }) }),
  getServer: (id) => request(`/servers/${id}`),
  serverMembers: (id) => request(`/servers/${id}/members`),
  addMember: (serverId, userId) => request(`/servers/${serverId}/members`, { method: "POST", body: JSON.stringify({ userId }) }),
  createInvite: (id) => request(`/servers/${id}/invite`, { method: "POST" }),
  joinByCode: (code) => request(`/servers/join/${code}`, { method: "POST" }),
  createChannel: (serverId, body) => request(`/channels/server/${serverId}`, { method: "POST", body: JSON.stringify(body) }),
  renameChannel: (id, body) => request(`/channels/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteChannel: (id) => request(`/channels/${id}`, { method: "DELETE" }),

  // ---- R2 (round 2): moderation, lifecycle, overwrites and invites ----
  kickMember: (serverId, userId) => request(`/servers/${serverId}/members/${userId}`, { method: "DELETE" }),
  banMember: (serverId, userId, reason) =>
    request(`/servers/${serverId}/ban`, { method: "POST", body: JSON.stringify({ userId, reason }) }),
  unbanMember: (serverId, userId) => request(`/servers/${serverId}/bans/${userId}`, { method: "DELETE" }),
  leaveServer: (serverId) => request(`/servers/${serverId}/leave`, { method: "POST" }),
  deleteServer: (serverId) => request(`/servers/${serverId}`, { method: "DELETE" }),
  transferServer: (serverId, userId) => request(`/servers/${serverId}/transfer`, { method: "POST", body: JSON.stringify({ userId }) }),
  updateRole: (serverId, roleId, body) => request(`/servers/${serverId}/roles/${roleId}`, { method: "PATCH", body: JSON.stringify(body || {}) }),
  deleteRole: (serverId, roleId) => request(`/servers/${serverId}/roles/${roleId}`, { method: "DELETE" }),
  setChannelOverwrites: (channelId, targetId, body) =>
    request(`/channels/${channelId}/permissions/${targetId}`, { method: "PUT", body: JSON.stringify(body || {}) }),
  deleteChannelOverwrite: (channelId, targetId, targetType) =>
    request(`/channels/${channelId}/permissions/${targetId}?targetType=${encodeURIComponent(targetType)}`, { method: "DELETE" }),
  revokeInvite: (code) => request(`/invites/${encodeURIComponent(code)}`, { method: "DELETE" }),
  leaveChannel: (channelId) => request(`/channels/${channelId}/members/me`, { method: "DELETE" }),
  removeChannelMember: (channelId, userId) => request(`/channels/${channelId}/members/${userId}`, { method: "DELETE" }),

  dmChannels: () => request("/channels"),
  openDm: (recipientId) => request("/channels/dm", { method: "POST", body: JSON.stringify({ recipientId }) }),
  openGroupDm: (recipientIds, name) => request("/channels/group-dm", { method: "POST", body: JSON.stringify({ recipientIds, name }) }),
  getChannel: (id) => request(`/channels/${id}`),

  messages: (channelId, params = "") => request(`/channels/${channelId}/messages${params}`),
  // R3-4: single message by id — the UI uses it to preview the quoted
  // message (reply) without depending on the history loaded in memory.
  getMessage: (id) => request(`/messages/${id}`),
  sendMessage: (channelId, body) => request(`/channels/${channelId}/messages`, { method: "POST", body: JSON.stringify(body) }),
  // Multiple files in ONE single message (with optional caption): like Discord.
  // Before, one message was sent per file and the text only went in the first one.
  sendFiles: (channelId, files, content = "") => {
    const fd = new FormData();
    fd.append("content", content);
    for (const f of files) fd.append("files", f);
    return request(`/channels/${channelId}/messages`, { method: "POST", body: fd });
  },
  editMessage: (id, content) => request(`/messages/${id}`, { method: "PATCH", body: JSON.stringify({ content }) }),
  deleteMessage: (id) => request(`/messages/${id}`, { method: "DELETE" }),
  react: (id, emoji) => request(`/messages/${id}/react`, { method: "POST", body: JSON.stringify({ emoji }) }),
  pin: (id) => request(`/messages/${id}/pin`, { method: "POST" }),
  pins: (channelId) => request(`/channels/${channelId}/pins`),

  // ---- friends ----
  searchUsers: (q) => request(`/users/search?q=${encodeURIComponent(q)}`),
  friends: () => request("/friends"),
  sendFriendRequest: ({ username, userId } = {}) =>
    request("/friends", { method: "POST", body: JSON.stringify(username ? { username } : { userId }) }),
  acceptFriend: (userId) => request(`/friends/${userId}/accept`, { method: "POST" }),
  cancelRequest: (userId) => request(`/friends/${userId}/request`, { method: "DELETE" }),
  removeFriend: (userId) => request(`/friends/${userId}`, { method: "DELETE" }),
};

export default api;