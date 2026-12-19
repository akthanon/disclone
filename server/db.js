import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");

// Pentest #15: the DB contains bcrypt hashes, emails and ciphertexts. The
// files were created with 644 (any local user could read them). They are
// forced to 600 on every startup (in addition to the one-off chmod already applied to the current files).
for (const suffix of ["", "-wal", "-shm"]) {
  try { fs.chmodSync(config.dbPath + suffix, 0o600); } catch { /* does not exist yet */ }
}

// ---------- SCHEMA ----------
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  discriminator TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  avatar_url    TEXT,
  bio           TEXT DEFAULT '',
  public_key    TEXT NOT NULL,          -- libsodium crypto_box public key (base64)
  status        TEXT DEFAULT 'online',  -- online|idle|dnd|invisible|offline
  custom_status TEXT DEFAULT '',
  token_version INTEGER NOT NULL DEFAULT 0, -- revocación de access tokens (pentest #9)
  created_at    INTEGER NOT NULL,
  last_seen     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  token     TEXT PRIMARY KEY,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS servers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  icon_url   TEXT,
  owner_id   INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS roles (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id  INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  color      TEXT DEFAULT '#99AAB5',
  position   INTEGER DEFAULT 0,
  permissions TEXT NOT NULL DEFAULT '{}'   -- JSON permission map
);

CREATE TABLE IF NOT EXISTS server_members (
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  nickname  TEXT,
  roles     TEXT NOT NULL DEFAULT '[]',     -- JSON array of role ids
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, user_id)
);

CREATE TABLE IF NOT EXISTS channels (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id  INTEGER REFERENCES servers(id) ON DELETE CASCADE,  -- NULL => DM
  name       TEXT NOT NULL,
  type       TEXT NOT NULL DEFAULT 'text',  -- text|voice|category|dm|group_dm
  topic      TEXT DEFAULT '',
  position   INTEGER DEFAULT 0,
  parent_id  INTEGER REFERENCES channels(id) ON DELETE SET NULL,
  owner_id   INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_members (   -- for DM / group DM membership
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (channel_id, user_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id  INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  author_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,  -- NULL = system/webhook
  content     TEXT NOT NULL DEFAULT '',   -- ciphertext (base64) or '' for embeds
  enc         TEXT NOT NULL DEFAULT 'server',  -- 'server' (at-rest) | 'e2e' (client ciphertext)
  nonce       TEXT,                        -- base64 nonce for e2e messages
  content_type TEXT DEFAULT 'text',        -- text|system
  reply_to    INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  pinned      INTEGER DEFAULT 0,
  edited_at   INTEGER,
  deleted     INTEGER DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, id);

CREATE TABLE IF NOT EXISTS attachments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  url        TEXT NOT NULL,
  filename   TEXT NOT NULL,
  size       INTEGER NOT NULL,
  mime       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reactions (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji      TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS invites (
  code       TEXT PRIMARY KEY,
  server_id  INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  creator_id INTEGER NOT NULL REFERENCES users(id),
  channel_id INTEGER REFERENCES channels(id) ON DELETE SET NULL,
  max_uses   INTEGER DEFAULT 0,          -- 0 = unlimited
  uses       INTEGER DEFAULT 0,
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS read_states (
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_message_id INTEGER DEFAULT 0,
  PRIMARY KEY (channel_id, user_id)
);

CREATE TABLE IF NOT EXISTS friendships (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,   -- quien envió la solicitud
  friend_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,   -- destinatario
  status       TEXT NOT NULL DEFAULT 'pending',  -- pending | accepted
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  UNIQUE (user_id, friend_id)
);
CREATE INDEX IF NOT EXISTS idx_friendships_user ON friendships(user_id, friend_id);
CREATE INDEX IF NOT EXISTS idx_friendships_friend ON friendships(friend_id, status);
`);

// ---------- MIGRATIONS ----------
// rotated_at: marks already-rotated refresh tokens. It allows a grace window
// (see routes/auth.js) so that two tabs renewing at the same time with the
// same token don't reject each other with 401.
try {
  db.exec("ALTER TABLE refresh_tokens ADD COLUMN rotated_at INTEGER");
} catch {
  // the column already exists (DB created with the new schema)
}

// Pentest #9: token_version allows revoking ALL of a user's access tokens
// (logout) without waiting for them to expire: the JWT signs this version and
// requireAuth compares it against the one in the DB. On logout it is incremented
// and tokens issued before are invalidated immediately.
try {
  db.exec("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0");
} catch {
  // the column already exists
}

// R2-1 (round 2): per-channel permission overwrites — explicit allow/deny
// for a specific role or member, applied AFTER role permissions
// (order @everyone → assigned roles → member; deny wins within each
// layer). Previously permissions could only be denied with `false` in a
// role's JSON map (which wasn't even interpreted) and there was no way to
// hide/restrict a specific channel.
db.exec(`
CREATE TABLE IF NOT EXISTS channel_overwrites (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id  INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('role','member')),
  target_id   INTEGER NOT NULL,
  allow       INTEGER NOT NULL DEFAULT 0,   -- bitmask de permisos concedidos
  deny        INTEGER NOT NULL DEFAULT 0,   -- bitmask de permisos denegados
  UNIQUE (channel_id, target_type, target_id)
);
CREATE INDEX IF NOT EXISTS idx_overwrites_channel ON channel_overwrites(channel_id);
`);

// R2-9 (round 2): per-server bans. A banned user cannot re-enter
// via invite with a valid code (join/:code checks this table).
db.exec(`
CREATE TABLE IF NOT EXISTS server_bans (
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason    TEXT NOT NULL DEFAULT '',
  banned_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, user_id)
);
`);

// R2-4 (round 2): join date in DMs/groups — allows transferring ownership
// of an orphaned group_dm to the OLDEST member when deleting the
// owner's account (previously owner_id was left as NULL and the group was ungovernable).
try {
  db.exec("ALTER TABLE channel_members ADD COLUMN joined_at INTEGER");
} catch {
  // the column already exists
}

// R3-1 (round 3): per-device E2E keys. users.public_key is still the
// "main" key (compatibility with old clients and profiles),
// but each session/device can register its own public key here.
// The client encrypts DMs against ALL of the recipient's device keys
// (v2 seals, see client/src/lib/e2e.js), so a message
// can be decrypted from any of their devices, and rotating the key on one
// device doesn't break reception on the others.
// device_id is generated by the client (disclone:deviceid in localStorage) and is
// stable across sessions of the same browser/device.
db.exec(`
CREATE TABLE IF NOT EXISTS user_device_keys (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id  TEXT NOT NULL,
  public_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_device_keys_user ON user_device_keys(user_id);
`);

// ---------- HELPERS ----------
export const now = () => Date.now();

export function genDiscriminator() {
  // Pentest #18: Math.random() is not cryptographically random; the
  // discriminator is generated with Node's CSPRNG.
  return String(crypto.randomInt(1000, 10000));
}

export function rowToUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    discriminator: row.discriminator,
    email: row.email,
    avatarUrl: row.avatar_url,
    bio: row.bio,
    publicKey: row.public_key,
    status: row.status,
    customStatus: row.custom_status,
    createdAt: row.created_at,
    lastSeen: row.last_seen,
    tokenVersion: row.token_version ?? 0,
    tag: `${row.username}#${row.discriminator}`,
  };
}

export default db;