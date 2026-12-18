import { db } from "../db.js";
import { unlinkUploadFile } from "./upload.js";
import { config } from "../config.js";
import fs from "node:fs";
import path from "node:path";
import { encryptForChannel, decryptWithChannelKey, decryptWithLegacy } from "./crypto.js";

// R2-9 / R2-7 (ronda 2): borrado completo de servidores y canales limpiando
// también los ARCHIVOS en disco. El FK CASCADE de la DB borra las filas
// (servidor → canales → mensajes → attachments/reactions/read_states, roles,
// server_members, invites, server_bans, channel_overwrites vía canal), pero
// los archivos de /uploads/files nobody los borra → huérfanos servibles por
// URL. Se recogen primero las URLs referenciadas y se unlinka cada archivo.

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

// ---------- R2-7 (ronda 2): purga de archivos huérfanos en /uploads ----------
// Un archivo queda huérfano cuando nadie lo referencia (attachments.url ni
// users.avatar_url): p. ej. un upload cuyo mensaje nunca se terminó de
// crear, o filas borradas por migraciones/manuales. Se borran SOLO los con
// mtime > 1 hora: un upload en vuelo (multer ya escribió el archivo, la fila
// aún no existe) tiene mtime reciente y se salva de la carrera.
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
        if (st.mtimeMs > cutoff) continue; // upload en vuelo: no tocar
        fs.unlinkSync(fp);
        removed++;
      } catch {
        // desapareció entre el readdir y el unlink: ignorar
      }
    }
  }
  return removed;
}

// ---------- Ítem 8 (plan ronda 2): migrar el histórico LEGACY a clave por canal ----------
// Los mensajes antiguos se cifraban con una clave global única (legacyMasterKey,
// derivada del secreto JWT). decryptFromChannel aún los abre por fallback, pero
// la deuda es poder eliminar esa clave. Este job re-cifra (mismo plaintext)
// con encryptForChannel los mensajes 'server' que SOLO se abren con la clave
// legacy. Los ilegibles con ambas claves se dejan intactos. Conserva el
// export encryptLegacy (lo usa test-api.mjs). Devuelve cuántos migró.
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
      continue; // ya tiene la clave por canal: nada que hacer
    } catch {
      // no abre con la clave actual → ¿legacy?
    }
    try {
      plain = decryptWithLegacy(r.content);
    } catch {
      continue; // ilegible con ambas: se deja como está
    }
    upd.run(encryptForChannel(r.channel_id, plain), r.id);
    migrated++;
  }
  return migrated;
}