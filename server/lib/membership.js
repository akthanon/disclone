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
// Owner => ADMIN. Otherwise: @everyone + the roles ASSIGNED to the member
// (before, permissions of ALL server roles were summed, so every member
// inherited MANAGE_SERVER/MANAGE_CHANNELS from the Admin role).
//
// R2-1 (round 2):
//  - a permission with an explicit `false` in a role's map is a DENY that
//    beats grants (baseline included);
//  - if `channelId` is passed, the channel overwrites are also applied
//    (channel_overwrites table: allow/deny per role or per member) in the order
//    @everyone → assigned roles → member. The owner always gets
//    ADMINISTRATOR_ALL (overwrites don't affect them, same as Discord).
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
    // @everyone applies to all; the rest only if assigned to the member.
    if (role.name !== "@everyone" && !roleIds.has(role.id)) continue;
    const map = safeParse(role.permissions);
    granted |= permMapToBigInt(map);
    denied |= permMapToDenied(map);
  }
  // Always grant baseline so members can see/type by default
  granted |= permMapToBigInt(DEFAULT_ROLE_PERMISSIONS);
  let value = granted & ~denied; // an explicit role deny wins over the grant

  if (channelId != null) value = applyChannelOverwrites(channelId, value, userId, roleIds, everyoneRoleIds);
  return value;
}

// R2-1: applies a channel's overwrites on top of the base bitmask. Layers in
// order @everyone → user's roles → user's direct overwrite; within each layer
// the deny is applied first and the allow after (same as Discord: a later
// layer overrides the previous one).
function applyChannelOverwrites(channelId, base, userId, roleIds, everyoneRoleIds) {
  const rows = db.prepare("SELECT * FROM channel_overwrites WHERE channel_id = ?").all(channelId);
  if (!rows.length) return base;
  let evAllow = 0n, evDeny = 0n; // @everyone
  let rAllow = 0n, rDeny = 0n;   // roles assigned to the user
  let mAllow = 0n, mDeny = 0n;   // user's direct overwrite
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

// R2-1: optional `channelId` → takes THAT channel's overwrites into account
// (e.g. userCan(srv, u, "SEND_MESSAGES", channel) with SEND_MESSAGES denied
// only in that channel returns false).
export function userCan(serverId, userId, permName, channelId = null) {
  // B3 (QA 2026-12-18): IDOR — computePermissions applied the baseline
  // (CREATE_INVITE included) to ANY user, even without membership, so a
  // non-member could create invites for any server (201) while
  // GET/members/channels returned 403. Now: without membership there are
  // no permissions. The owner always keeps them (even if not listed in
  // server_members); normal flows (join via invite, transfer)
  // already create/maintain membership before checking permissions.
  const serverRow = db.prepare("SELECT owner_id FROM servers WHERE id = ?").get(serverId);
  if (!serverRow) return false;
  if (serverRow.owner_id !== userId && !isMember(serverId, userId)) return false;
  const granted = computePermissions(serverId, userId, channelId);
  return hasPermission(granted, PERM[permName]);
}

// R2-1: READ access to a channel:
//  - DM/group DM → being a member of the channel (channel_members).
//  - server channel → being a member of the server AND having VIEW_CHANNEL
//    (an overwrite denying VIEW_CHANNEL hides the channel from those affected).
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
  // R3-1: in addition to the main key (users.public_key, for compatibility),
  // ALL keys registered per device are exposed from user_device_keys. The
  // client uses them to encrypt DMs against each of the recipient's devices
  // (v2 envelopes in client/src/lib/e2e.js).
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
    // The public key is NOT PII (it's public) and the client needs it from
    // a DM's member list to encrypt E2E (see lib/e2e.js).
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