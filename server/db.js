import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");

// Pentest #15: la DB contiene hashes bcrypt, emails y ciphertexts. Los
// archivos se crean con 644 (cualquier usuario local los leía). Se fuerzan
// 600 en cada arranque (además del chmod puntual ya aplicado a los archivos actuales).
for (const suffix of ["", "-wal", "-shm"]) {
  try { fs.chmodSync(config.dbPath + suffix, 0o600); } catch { /* aún no existe */ }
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

// ---------- MIGRACIONES ----------
// rotated_at: marca refresh tokens ya rotados. Permite una ventana de gracia
// (ver routes/auth.js) para que dos pestañas que renuevan a la vez con el
// mismo token no se rechacen mutuamente con 401.
try {
  db.exec("ALTER TABLE refresh_tokens ADD COLUMN rotated_at INTEGER");
} catch {
  // la columna ya existe (BD creada con el schema nuevo)
}

// Pentest #9: token_version permite revocar TODOS los access tokens de un
// usuario (logout) sin esperar a que caduquen: el JWT firma esta versión y
// requireAuth la compara con la de la DB. Al hacer logout se incrementa y
// los tokens emitidos antes quedan invalidados de inmediato.
try {
  db.exec("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0");
} catch {
  // la columna ya existe
}

// R2-1 (ronda 2): overwrites de permisos POR CANAL — allow/deny explícitos
// para un rol o un miembro concreto, aplicados DESPUÉS de los permisos de rol
// (orden @everyone → roles asignados → miembro; deny gana dentro de cada
// capa). Antes los permisos solo se podían denegar con `false` en el mapa
// JSON de un rol (que ni siquiera se interpretaba) y no había forma de
// ocultar/restringir un canal concreto.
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

// R2-9 (ronda 2): baneos por servidor. Un usuario baneado no puede volver a
// entrar por invite con código válido (join/:code comprueba esta tabla).
db.exec(`
CREATE TABLE IF NOT EXISTS server_bans (
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason    TEXT NOT NULL DEFAULT '',
  banned_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, user_id)
);
`);

// R2-4 (ronda 2): fecha de alta en DMs/grupos — permite transferir la
// propiedad de un group_dm huérfano al miembro MÁS ANTIGUO al eliminar la
// cuenta de su owner (antes owner_id quedaba a NULL y el grupo era ingobernable).
try {
  db.exec("ALTER TABLE channel_members ADD COLUMN joined_at INTEGER");
} catch {
  // la columna ya existe
}

// R3-1 (ronda 3): claves E2E POR DISPOSITIVO. users.public_key sigue siendo
// la clave "principal" (compatibilidad con clientes antiguos y perfiles),
// pero cada sesión/dispositivo puede registrar su propia clave pública aquí.
// El cliente cifra los DMs contra TODAS las claves de dispositivo del
// destinatario (sellos v2, ver client/src/lib/e2e.js), de modo que un mensaje
// se puede descifrar desde cualquier dispositivo suyo, y rotar la clave en un
// dispositivo no rompe la recepción en los demás.
// device_id lo genera el cliente (disclone:deviceid en localStorage) y es
// estable entre sesiones del mismo navegador/dispositivo.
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
  // Pentest #18: Math.random() no es criptográficamente aleatorio; el
  // discriminador se genera con el CSPRNG de Node.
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