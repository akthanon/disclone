import multer, { MulterError } from "multer";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { config } from "../config.js";

fs.mkdirSync(path.join(config.uploadDir, "avatars"), { recursive: true });
fs.mkdirSync(path.join(config.uploadDir, "files"), { recursive: true });

// Pentest #8: MIME → canonical extension map. The saved file's extension
// ALWAYS comes from here (never from the client's filename), so an .html
// declared as image/png is saved as .png and served as image/png. MIME types
// not listed are saved without an extension (never .html/.svg).
const EXT_BY_MIME = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "application/zip": ".zip",
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const isAvatar = file.fieldname === "avatar";
    cb(null, path.join(config.uploadDir, isAvatar ? "avatars" : "files"));
  },
  filename: (req, file, cb) => {
    // Pentest #8: the client's filename extension used to be preserved
    // (any extension passed /^[.a-z0-9]+$/), so a file declared image/png
    // was saved as .html and served same-origin with Content-Type
    // text/html. Now the MIME → extension map FORCES the extension; the
    // client's extension is always discarded.
    cb(null, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${EXT_BY_MIME[file.mimetype] || ""}`);
  },
});

const allowed = /^image\/(png|jpeg|gif|webp)$/;

// Allowed types for message attachments. Deliberately closed (no
// image/svg+xml or text/html): an uploaded SVG/HTML is served same-origin and
// allowing them would open the door to stored XSS via /uploads.
const ALLOWED_FILE_MIMES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp",
  "video/mp4", "video/webm", "video/quicktime",
  "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/ogg",
  "audio/webm", "audio/mp4", "audio/aac",
  "application/pdf",
  "text/plain", "text/markdown", "text/csv",
  "application/zip",
]);

export const uploadAvatar = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    if (allowed.test(file.mimetype)) return cb(null, true);
    const e = new Error("Solo imágenes PNG/JPEG/GIF/WebP");
    e.status = 400;
    cb(e, false);
  },
});

export const uploadFiles = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024, files: 10 }, // 25MB per file, 10 files
  fileFilter: (req, file, cb) => {
    const mime = String(file.mimetype || "").toLowerCase();
    if (!ALLOWED_FILE_MIMES.has(mime)) {
      const e = new Error("Tipo de archivo no permitido (imágenes, vídeo, audio, PDF, texto o ZIP)");
      e.status = 400;
      return cb(e, false);
    }
    cb(null, true);
  },
});

// Converts a public upload URL ("/uploads/files/x.png") to a local path
// and deletes the file. Used when deleting channels/accounts/messages to
// avoid leaving orphans on disk. Path-traversal impossible: regex + basename.
export function unlinkUploadFile(url) {
  try {
    const m = /^\/uploads\/(avatars|files)\/([^/?#]+)$/.exec(String(url || ""));
    if (!m) return;
    fs.unlinkSync(path.join(config.uploadDir, m[1], path.basename(m[2])));
  } catch {
    // doesn't exist anymore or odd path: ignore
  }
}

// Error middleware: translates multer errors (and fileFilter errors with
// status 400) into readable 400 responses instead of a generic 500.
// B4 (QA 2026-12-18): the size message was HARDCODED to «25 MB» but there
// are two different limits (avatar 5 MB, attachments 25 MB) → a 5 MB avatar
// got «Un archivo supera el límite de 25 MB». Now the message is generated
// per instance with its real limit (multerErrorHandlerFor).
export function multerErrorHandlerFor(sizeLabel) {
  return function boundMulterErrorHandler(err, req, res, next) {
    if (err instanceof MulterError) {
      const messages = {
        LIMIT_FILE_SIZE: `Un archivo supera el límite de ${sizeLabel}`,
        LIMIT_FILE_COUNT: "Demasiados archivos (máximo 10)",
        LIMIT_UNEXPECTED_FILE: "Campo de archivo inesperado",
        LIMIT_TOTALFileSize: "El total subido supera el límite",
      };
      return res.status(400).json({ error: messages[err.code] || `Error al subir archivos (${err.code})` });
    }
    if (err && err.status === 400 && err.message) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  };
}

// Default handler (message attachments: 25 MB). The avatar uses
// multerErrorHandlerFor("5 MB") in index.js.
export const multerErrorHandler = multerErrorHandlerFor("25 MB");