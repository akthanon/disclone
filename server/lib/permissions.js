// Discord-like permission bitmask system (subset).
export const Permissions = {
  // general
  VIEW_CHANNEL: 1n << 0n,
  SEND_MESSAGES: 1n << 1n,
  SEND_MESSAGES_IN_THREADS: 1n << 2n,
  EMBED_LINKS: 1n << 3n,
  ATTACH_FILES: 1n << 4n,
  READ_MESSAGE_HISTORY: 1n << 5n,
  MENTION_EVERYONE: 1n << 6n,
  USE_EXTERNAL_EMOJIS: 1n << 7n,
  CONNECT: 1n << 10n,
  SPEAK: 1n << 11n,
  VIDEO: 1n << 12n,
  USE_VAD: 1n << 13n,
  PRIORITY_SPEAKER: 1n << 14n,
  // server
  MANAGE_SERVER: 1n << 32n,
  MANAGE_ROLES: 1n << 28n,
  MANAGE_CHANNELS: 1n << 29n,
  KICK_MEMBERS: 1n << 1n + 32n, // placeholder, recomputed below
  BAN_MEMBERS: 1n << 3n + 32n,
  CREATE_INSTANT_INVITE: 1n << 0n + 32n,
  // text
  MANAGE_MESSAGES: 1n << 2n + 32n,
  MANAGE_NICKNAMES: 1n << 6n + 32n,
  // members
  NICKNAME: 1n << 24n,
  MUTE_MEMBERS: 1n << 25n,
  DEAFEN_MEMBERS: 1n << 26n,
  MOVE_MEMBERS: 1n << 27n,
};

// Administrator = all permissions
export const ADMINISTRATOR = -1n; // all bits set (BigInt all-ones via mask)

// Clean explicit permission set used by the app (avoid bit collisions above).
export const PERM = {
  VIEW_CHANNEL: 1n << 0n,
  SEND_MESSAGES: 1n << 1n,
  SEND_FILES: 1n << 2n,
  READ_HISTORY: 1n << 3n,
  ADD_REACTIONS: 1n << 4n,
  MENTION_EVERYONE: 1n << 5n,
  EMBED_LINKS: 1n << 6n,
  MANAGE_MESSAGES: 1n << 7n,
  MANAGE_CHANNELS: 1n << 8n,
  MANAGE_ROLES: 1n << 9n,
  MANAGE_SERVER: 1n << 10n,
  KICK: 1n << 11n,
  BAN: 1n << 12n,
  CREATE_INVITE: 1n << 13n,
  NICKNAME: 1n << 14n,
  CONNECT: 1n << 15n,
  SPEAK: 1n << 16n,
  VIDEO: 1n << 17n,
  MUTE_MEMBERS: 1n << 18n,
  DEAFEN_MEMBERS: 1n << 19n,
  MOVE_MEMBERS: 1n << 20n,
  PRIORITY_SPEAKER: 1n << 21n,
  CHANGE_STATUS: 1n << 22n,
};

export const ADMINISTRATOR_ALL = (() => {
  let v = 0n;
  for (const k of Object.keys(PERM)) v |= PERM[k];
  return v;
})();

export const DEFAULT_ROLE_PERMISSIONS = {
  VIEW_CHANNEL: true,
  SEND_MESSAGES: true,
  SEND_FILES: true,
  READ_HISTORY: true,
  ADD_REACTIONS: true,
  MENTION_EVERYONE: true,
  EMBED_LINKS: true,
  CONNECT: true,
  SPEAK: true,
  VIDEO: true,
  CHANGE_STATUS: true,
  // Como en Discord: cualquier miembro puede crear invites (clave para la
  // UX de "compartir enlace y ya").
  CREATE_INVITE: true,
};

// Convert a JSON permission map ({VIEW_CHANNEL:true,...}) to a BigInt bitmask.
export function permMapToBigInt(map) {
  let v = 0n;
  for (const [name, allowed] of Object.entries(map || {})) {
    if (allowed && PERM[name] !== undefined) v |= PERM[name];
  }
  return v;
}

// R2-1 (ronda 2): un permiso con valor `false` EXPLÍCITO en el mapa de un rol
// es un DENY que gana a los grants de otros roles y del baseline. Antes los
// `false` se ignoraban por completo (solo se sumaban los `true`), así que un
// rol "sin VIEW_CHANNEL" no ocultaba nada.
export function permMapToDenied(map) {
  let v = 0n;
  for (const [name, allowed] of Object.entries(map || {})) {
    if (allowed === false && PERM[name] !== undefined) v |= PERM[name];
  }
  return v;
}

export function bigIntToPermMap(value) {
  const out = {};
  for (const [name, bit] of Object.entries(PERM)) {
    out[name] = (value & bit) === bit;
  }
  return out;
}

export function hasPermission(granted, needed) {
  if (granted === ADMINISTRATOR_ALL) return true;
  return (granted & needed) === needed;
}

export function checkPermission(granted, needed) {
  return hasPermission(granted, needed);
}