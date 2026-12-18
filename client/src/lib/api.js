// Small fetch wrapper with automatic token refresh.
import { tServerError } from "./i18n.js";

const API = "/api";

// ⚠️ BUG CRÍTICO ARREGLADO: estas dos claves eran LA MISMA cadena (un
// carácter "…" corrupto las igualaba) → access y refresh se guardaban en el
// mismo slot y el refresh token pisaba al access token → TODAS las peticiones
// salían con token erróneo (ráfaga de 401), el socket moría (nadie salía en
// las llamadas) y la renovación proactiva nunca veía un JWT válido.
const TOKEN_KEY = "disclone:sess_m";
const REFRESH_KEY = "disclone:sess_r";
const USER_KEY = "disclone:user";
// Clave corrupta antigua (ambos tokens compartían este slot). El valor
// guardado era SIEMPRE el refresh token (setTokens lo escribía el último),
// así que lo migramos a la clave correcta: el usuario NO pierde la sesión.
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
          // Recuperación multi-pestaña: otra pestaña pudo rotar el token
          // entre medias. Reintenta UNA vez con el valor actual de
          // localStorage (si cambió, es más nuevo que el que usamos).
          const current = getTokens().refresh;
          if (current && current !== refresh) {
            const res2 = await doRefresh(current);
            if (res2.ok) data = await res2.json();
          }
        }
        if (!data) return null;
        setTokens(data);
        if (data.user) setStoredUser(data.user);
        // El socket usa `auth` como función que lee localStorage en CADA
        // handshake, así que el token nuevo se recoge solo. Si está caído
        // (p. ej. el handshake anterior falló por token caducado), fuerza
        // un reintento inmediato en vez de esperar al backoff.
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

// Renovación proactiva: úsala ANTES de disparar cargas en paralelo para
// evitar la ráfaga de 401 cuando el access token ya caducó.
export async function ensureFreshToken() {
  const { access } = getTokens();
  if (tokenExpiringSoon(access)) {
    await refreshAccessToken();
  }
}

// Decodifica el payload de un JWT (base64url CON padding correcto — sin él,
// atob lanza y tokenExpiringSoon devolvía false siempre → nunca había
// renovación proactiva y la consola se llenaba de 401).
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

// ¿El access token caduca en menos de 2 minutos? (renovación proactiva
// para evitar ráfagas de 401 en consola al recargar la app)
function tokenExpiringSoon(access) {
  if (!access) return false;
  const payload = decodeJwtPayload(access);
  return !!payload && typeof payload.exp === "number" && serverNowMs() / 1000 > payload.exp - 120;
}

// --- Corrección de skew de reloj -------------------------------------------
// Si el reloj del dispositivo va retrasado/adelantado, tokenExpiringSoon
// evalúa mal la expiración (nunca renueva a tiempo → ráfaga de 401).
// Usamos la cabecera `Date` de una respuesta del propio servidor para
// estimar el desfase y corregir todas las comparaciones de tiempo.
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

// Id del usuario en sesión (para lógica WebRTC, p. ej. polite/impolite).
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

  // Renovación proactiva si el token está a punto de caducar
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
      // Reintentar y volver a pasar por el MISMO parseo/manejo de errores
      // (antes se devolvía el Response sin parsear → datos undefined).
      res = await fetch(`${API}${path}`, { ...options, headers });
    }
  }

  const ct = res.headers.get("content-type") || "";
  const data = ct.includes("application/json") ? await res.json() : await res.text();
  if (!res.ok) {
    // B7 (QA 2026-12-18): los errores de negocio del servidor (español) se
    // traducen a EN cuando la UI está en inglés; lo desconocido se deja tal
    // cual (nunca se pierda el mensaje original).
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
  // R2-9 (ronda 2): el mapa de transferencias es opcional:
  // { servers: {serverId: nuevoOwnerId}, channels: {channelId: nuevoOwnerId} }
  // (grupos de los que soy owner). Sin él, los servidores propios se borran.
  deleteMe: (password, transfers) =>
    request("/users/me", { method: "DELETE", body: JSON.stringify(transfers ? { password, transfers } : { password }) }),
  // R3-1: deviceId identifica de forma estable a este dispositivo; el
  // servidor guarda la clave por (usuario, dispositivo) en user_device_keys.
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

  // ---- R2 (ronda 2): moderación, ciclo de vida, overwrites e invites ----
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
  // R3-4: mensaje suelto por id — la UI lo usa para previsualizar el mensaje
  // citado (reply) sin depender del histórico cargado en memoria.
  getMessage: (id) => request(`/messages/${id}`),
  sendMessage: (channelId, body) => request(`/channels/${channelId}/messages`, { method: "POST", body: JSON.stringify(body) }),
  // Varios archivos en UN solo mensaje (con caption opcional): como Discord.
  // Antes se mandaba un mensaje por archivo y el texto solo iba en el primero.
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

  // ---- amigos ----
  searchUsers: (q) => request(`/users/search?q=${encodeURIComponent(q)}`),
  friends: () => request("/friends"),
  sendFriendRequest: ({ username, userId } = {}) =>
    request("/friends", { method: "POST", body: JSON.stringify(username ? { username } : { userId }) }),
  acceptFriend: (userId) => request(`/friends/${userId}/accept`, { method: "POST" }),
  cancelRequest: (userId) => request(`/friends/${userId}/request`, { method: "DELETE" }),
  removeFriend: (userId) => request(`/friends/${userId}`, { method: "DELETE" }),
};

export default api;