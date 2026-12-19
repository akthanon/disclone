import { db } from "../db.js";
import { unlinkUploadFile } from "./upload.js";
import { config } from "../config.js";
import fs from "node:fs";
import path from "node:path";
import { encryptForChannel, decryptWithChannelKey, decryptWithLegacy } from "./crypto.js";

// R2-9 / R2-7 (round 2): complete deletion of servers and channels, also
// cleaning up the FILES on disk. The DB's FK CASCADE deletes the rows
// (server → channels → messages → attachments/reactions/read_states, roles,
// server_members, invites, server_bans, channel_overwrites via channel), but
// nobody deletes the files in /uploads/files → orphans still servable by
// URL. Referenced URLs are collected first and each file is unlinked.

export function deleteServerWithFiles(serverId) {
  const attRows = db
    .prepare(
      `SELECT a.url FROM attachments a
       JOIN messages m ON m.id = a.message_id
       JOIN channels c ON c.id = m.channel_id
       WHERE c.server_id = ?`
    )
    .all(serverId);
  for (const r of attRows) unlinkUploadFile(r.url);
  db.prepare("DELETE FROM servers WHERE id = ?").run(serverId);
}

export function deleteChannelWithFiles(channelId) {
  const attRows = db
    .prepare(
      `SELECT a.url FROM attachments a
       JOIN messages m ON m.id = a.message_id
       WHERE m.channel_id = ?`
    )
    .all(channelId);
  for (const r of attRows) unlinkUploadFile(r.url);
  db.prepare("DELETE FROM messages WHERE channel_id = ?").run(channelId);
  db.prepare("DELETE FROM channels WHERE id = ?").run(channelId);
}

// ---------- R2-7 (round 2): purge of orphan files in /uploads ----------
// A file becomes orphaned when nobody references it (neither attachments.url
// nor users.avatar_url): e.g. an upload whose message was never finished
// being created, or rows deleted by migrations/manual edits. Only files with
// mtime > 1 hour are deleted: an in-flight upload (multer already wrote the
// file, the row does not exist yet) has a recent mtime and is saved from the race.
export function purgeOrphanUploads() {
  const referenced = new Set();
  for (const r of db.prepare("SELECT url FROM attachments").all()) referenced.add(r.url);
  for (const r of db.prepare("SELECT avatar_url FROM users WHERE avatar_url IS NOT NULL").all())
    referenced.add(r.avatar_url);
  const cutoff = Date.now() - 60 * 60 * 1000; // 1 hora
  let removed = 0;
  for (const sub of ["files", "avatars"]) {
    const dir = path.join(config.uploadDir, sub);
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const url = `/uploads/${sub}/${name}`;
      if (referenced.has(url)) continue;
      const fp = path.join(dir, name);
      try {
        const st = fs.statSync(fp);
        if (!st.isFile()) continue;
        if (st.mtimeMs > cutoff) continue; // in-flight upload: don't touch
        fs.unlinkSync(fp);
        removed++;
      } catch {
        // disappeared between the readdir and the unlink: ignore
      }
    }
  }
  return removed;
}

// ---------- Item 8 (round 2 plan): migrate LEGACY history to per-channel key ----------
// Old messages were encrypted with a single global key (legacyMasterKey,
// derived from the JWT secret). decryptFromChannel still opens them via
// fallback, but the goal is to be able to remove that key. This job re-encrypts
// (same plaintext) with encryptForChannel the 'server' messages that ONLY open
// with the legacy key. Ones unreadable with both keys are left intact. Keeps
// the encryptLegacy export (used by test-api.mjs). Returns how many it migrated.
export function migrateLegacyMessages(limit = 5000) {
  const rows = db
    .prepare("SELECT id, channel_id, content FROM messages WHERE enc = 'server' AND content IS NOT NULL AND content != '' LIMIT ?")
    .all(limit);
  let migrated = 0;
  const upd = db.prepare("UPDATE messages SET content = ? WHERE id = ?");
  for (const r of rows) {
    let plain;
    try {
      decryptWithChannelKey(r.channel_id, r.content);
      continue; // already has the per-channel key: nothing to do
    } catch {
      // doesn't open with the current key → legacy?
    }
    try {
      plain = decryptWithLegacy(r.content);
    } catch {
      continue; // unreadable with both: leave it as is
    }
    upd.run(encryptForChannel(r.channel_id, plain), r.id);
    migrated++;
  }
  return migrated;
}