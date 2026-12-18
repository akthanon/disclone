import { db, now } from "../db.js";
import { ADMINISTRATOR_ALL, permMapToBigInt, permMapToDenied, PERM, DEFAULT_ROLE_PERMISSIONS, hasPermission } from "./permissions.js";

export function isMember(serverId, userId) {
  return !!db
    .prepare("SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?")
    .get(serverId, userId);
}

export function getMemberRow(serverId, userId) {
  return db
    .prepare("SELECT * FROM server_members WHERE server_id = ? AND user_id = ?")
    .get(serverId, userId);
}

export function getRoleIds(serverId, userId) {
  const member = getMemberRow(serverId, userId);
  if (!member) return [];
  try {
    return JSON.parse(member.roles || "[]");
  } catch {
    return [];
  }
}

export function getServerRoles(serverId) {
  return db.prepare("SELECT * FROM roles WHERE server_id = ? ORDER BY position ASC").all(serverId);
}

// Compute the effective permission bitmask for a user in a server.
// Owner => ADMIN. Otherwise: @everyone + los roles ASIGNADOS al miembro
// (antes se sumaban los permisos de TODOS los roles del servidor, así que
// cualquier miembro heredaraba MANAGE_SERVER/MANAGE_CHANNELS del rol Admin).
//
// R2-1 (ronda 2):
//  - un permiso con `false` explícito en el mapa de un rol es un DENY que
//    gana a los grants (baseline incluido);
//  - si se pasa `channelId`, se aplican además los channel overwrites
//    (tabla channel_overwrites: allow/deny por rol o por miembro) en el orden
//    @everyone → roles asignados → miembro. El owner siempre obtiene
//    ADMINISTRATOR_ALL (los overwrites no le afectan, igual que en Discord).
export function computePermissions(serverId, userId, channelId = null) {
  const server = db.prepare("SELECT * FROM servers WHERE id = ?").get(serverId);
  if (!server) return 0n;
  if (server.owner_id === userId) return ADMINISTRATOR_ALL;

  const roleIds = new Set(getRoleIds(serverId, userId));
  const roles = getServerRoles(serverId);
  const everyoneRoleIds = new Set(roles.filter((r) => r.name === "@everyone").map((r) => r.id));
  let granted = 0n;
  let denied = 0n;
  for (const role of roles) {
    // @everyone aplica a todos; el resto solo si está asignado al miembro.
    if (role.name !== "@everyone" && !roleIds.has(role.id)) continue;
    const map = safeParse(role.permissions);
    granted |= permMapToBigInt(map);
    denied |= permMapToDenied(map);
  }
  // Always grant baseline so members can see/type by default
  granted |= permMapToBigInt(DEFAULT_ROLE_PERMISSIONS);
  let value = granted & ~denied; // el deny explícito de un rol gana al grant

  if (channelId != null) value = applyChannelOverwrites(channelId, value, userId, roleIds, everyoneRoleIds);
  return value;
}

// R2-1: aplica los overwrites de un canal sobre el bitmask base. Capas en
// orden @everyone → roles del usuario → overwrite directo del usuario; dentro
// de cada capa el deny se aplica primero y el allow después (igual que Discord:
// una capa posterior pisa a la anterior).
function applyChannelOverwrites(channelId, base, userId, roleIds, everyoneRoleIds) {
  const rows = db.prepare("SELECT * FROM channel_overwrites WHERE channel_id = ?").all(channelId);
  if (!rows.length) return base;
  let evAllow = 0n, evDeny = 0n; // @everyone
  let rAllow = 0n, rDeny = 0n;   // roles asignados al usuario
  let mAllow = 0n, mDeny = 0n;   // overwrite directo del usuario
  for (const r of rows) {
    const allow = BigInt(r.allow || 0);
    const deny = BigInt(r.deny || 0);
    if (r.target_type === "member") {
      if (r.target_id === userId) { mAllow |= allow; mDeny |= deny; }
    } else if (everyoneRoleIds.has(r.target_id)) {
      evAllow |= allow; evDeny |= deny;
    } else if (roleIds.has(r.target_id)) {
      rAllow |= allow; rDeny |= deny;
    }
  }
  let v = base;
  v = (v & ~evDeny) | evAllow;
  v = (v & ~rDeny) | rAllow;
  v = (v & ~mDeny) | mAllow;
  return v;
}

function safeParse(s) {
  try { return JSON.parse(s || "{}"); } catch { return {}; }
}

// R2-1: `channelId` opcional → tiene en cuenta los overwrites de ESE canal
// (p. ej. userCan(srv, u, "SEND_MESSAGES", canal) con SEND_MESSAGES denegado
// solo en ese canal devuelve false).
export function userCan(serverId, userId, permName, channelId = null) {
  // B3 (QA 2026-12-18): IDOR — computePermissions aplicaba el baseline
  // (CREATE_INVITE incluido) a CUALQUIER usuario, aun sin membresía, así que
  // un no-miembro podía crear invites de cualquier servidor (201) mientras
  // GET/miembros/canales devolvían 403. Ahora: sin membresía no hay
  // permisos. El owner siempre los conserva (aunque no figurara en
  // server_members); los flujos normales (unirse por invite, transferir)
  // ya crean/mantienen la membresía antes de comprobar permisos.
  const serverRow = db.prepare("SELECT owner_id FROM servers WHERE id = ?").get(serverId);
  if (!serverRow) return false;
  if (serverRow.owner_id !== userId && !isMember(serverId, userId)) return false;
  const granted = computePermissions(serverId, userId, channelId);
  return hasPermission(granted, PERM[permName]);
}

// R2-1: acceso de LECTURA a un canal:
//  - DM/group DM → ser miembro del canal (channel_members).
//  - canal de servidor → ser miembro del servidor Y tener VIEW_CHANNEL
//    (un overwrite con deny VIEW_CHANNEL oculta el canal a los afectados).
export function canReadChannelRow(channel, userId) {
  if (!channel) return false;
  if (channel.server_id === null) {
    return !!db
      .prepare("SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?")
      .get(channel.id, userId);
  }
  if (
    !db
      .prepare("SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?")
      .get(channel.server_id, userId)
  )
    return false;
  const perms = computePermissions(channel.server_id, userId, channel.id);
  return hasPermission(perms, PERM.VIEW_CHANNEL);
}

export function getDisplayName(serverId, userId) {
  const member = getMemberRow(serverId, userId);
  if (member && member.nickname) return member.nickname;
  const row = db.prepare("SELECT username FROM users WHERE id = ?").get(userId);
  return row ? row.username : `Usuario${userId}`;
}

// Serialize a member for API responses.
export function serializeMember(serverId, userId) {
  const member = getMemberRow(serverId, userId);
  const userRow = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
  if (!member || !userRow) return null;
  return {
    userId,
    nickname: member.nickname,
    roles: safeParse(member.roles),
    joinedAt: member.joined_at,
    user: rowToPublic(userRow),
  };
}

export function rowToPublic(row) {
  // R3-1: además de la clave principal (users.public_key, compatibilidad),
  // se exponen TODAS las claves registradas por dispositivo en
  // user_device_keys. El cliente las usa para cifrar DMs contra cada
  // dispositivo del destinatario (sellos v2 en client/src/lib/e2e.js).
  const deviceKeys = db
    .prepare("SELECT public_key FROM user_device_keys WHERE user_id = ?")
    .all(row.id)
    .map((r) => r.public_key);
  const publicKeys = [row.public_key];
  for (const k of deviceKeys) if (!publicKeys.includes(k)) publicKeys.push(k);
  return {
    id: row.id,
    username: row.username,
    discriminator: row.discriminator,
    avatarUrl: row.avatar_url,
    // La public key NO es PII (es pública) y el cliente la necesita del
    // listado de miembros de un DM para cifrar E2E (ver lib/e2e.js).
    publicKey: row.public_key,
    publicKeys,
    status: row.status,
    customStatus: row.custom_status,
    tag: `${row.username}#${row.discriminator}`,
    bio: row.bio,
    lastSeen: row.last_seen,
  };
}

export function listServerMembers(serverId) {
  const rows = db
    .prepare("SELECT user_id FROM server_members WHERE server_id = ?")
    .all(serverId);
  return rows.map((r) => serializeMember(serverId, r.user_id)).filter(Boolean);
}

export function addMember(serverId, userId, nickname = null, roleIds = []) {
  db.prepare(
    "INSERT OR IGNORE INTO server_members (server_id, user_id, nickname, roles, joined_at) VALUES (?,?,?,?,?)"
  ).run(serverId, userId, nickname, JSON.stringify(roleIds), now());
}