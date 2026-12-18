import multer, { MulterError } from "multer";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { config } from "../config.js";

fs.mkdirSync(path.join(config.uploadDir, "avatars"), { recursive: true });
fs.mkdirSync(path.join(config.uploadDir, "files"), { recursive: true });

// Pentest #8: mapa MIME → extensión canónica. La extensión del archivo
// guardado SIEMPRE sale de aquí (nunca del filename del cliente), de modo
// que un .html declarado como image/png se guarda como .png y se sirve como
// image/png. Los MIME no listados se guardan sin extensión (nunca .html/.svg).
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
    // Pentest #8: ANTES se preservaba la extensión del filename del cliente
    // (cualquier extensión pasaba /^[.a-z0-9]+$/), así que un archivo
    // declarado image/png se guardaba como .html y se servía same-origin con
    // Content-Type text/html. Ahora la extensión la FUERZA el mapa MIME →
    // extensión; la extensión del cliente se descarta siempre.
    cb(null, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${EXT_BY_MIME[file.mimetype] || ""}`);
  },
});

const allowed = /^image\/(png|jpeg|gif|webp)$/;

// Tipos permitidos para adjuntos de mensajes. Deliberadamente cerrado (sin
// image/svg+xml ni text/html): un SVG/HTML subido se sirve same-origin y
// permitirlos abriría la puerta a XSS almacenado vía /uploads.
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
  limits: { fileSize: 25 * 1024 * 1024, files: 10 }, // 25MB por archivo, 10 archivos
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

// Convierte una URL pública de subido ("/uploads/files/x.png") en ruta local
// y borra el archivo. Usado al eliminar canales/cuentas/mensajes para no
// dejar huérfanos en disco. Path-traversal imposible: regex + basename.
export function unlinkUploadFile(url) {
  try {
    const m = /^\/uploads\/(avatars|files)\/([^/?#]+)$/.exec(String(url || ""));
    if (!m) return;
    fs.unlinkSync(path.join(config.uploadDir, m[1], path.basename(m[2])));
  } catch {
    // ya no existe o ruta rara: ignorar
  }
}

// Middleware de errores: traduce los errores de multer (y los fileFilter con
// status 400) a respuestas 400 legibles en vez de un 500 genérico.
// B4 (QA 2026-12-18): el mensaje de tamaño estaba FIJO en «25 MB» pero hay
// dos límites distintos (avatar 5 MB, adjuntos 25 MB) → un avatar de 5 MB
// recibía «Un archivo supera el límite de 25 MB». Ahora el mensaje se
// genera por instancia con su límite real (multerErrorHandlerFor).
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

// Handler por defecto (adjuntos de mensajes: 25 MB). El avatar usa
// multerErrorHandlerFor("5 MB") en index.js.
export const multerErrorHandler = multerErrorHandlerFor("25 MB");