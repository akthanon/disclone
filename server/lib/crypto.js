import { createRequire } from "node:module";
import crypto from "node:crypto";
import { config } from "../config.js";

// Load the CommonJS build to avoid a broken ESM export in libsodium-wrappers.
const require = createRequire(import.meta.url);
const sodium = require("libsodium-wrappers");

let ready = false;
export async function initCrypto() {
  if (!ready) {
    await sodium.ready;
    ready = true;
  }
  return sodium;
}

// ---------- KEYPAIRS (per user, for E2E DMs) ----------
export function generateKeyPair() {
  const kp = sodium.crypto_box_keypair();
  return {
    publicKey: sodium.to_base64(kp.publicKey),
    privateKey: sodium.to_base64(kp.privateKey),
  };
}

// ---------- SEALED BOX (E2E, server cannot read) ----------
// Used for Direct Messages. Only the recipient (who holds the private key)
// can open it. The server stores opaque ciphertext.
export function sealForRecipient(plaintext, recipientPublicKeyB64) {
  const recipientPk = sodium.from_base64(recipientPublicKeyB64);
  const sealed = sodium.crypto_box_seal(
    sodium.from_string(plaintext),
    recipientPk
  );
  return sodium.to_base64(sealed);
}

// Pentest #13: existía aquí openSealed(ciphertext, privateKey) que pasaba
// `null` como public key del remitente a crypto_box_seal_open (siempre
// fallaba). Era código muerto (nadie lo llamaba); se elimina. La variante
// correcta y en uso es openSealedWithSender().
export function openSealedWithSender(ciphertextB64, senderPublicKeyB64, recipientPrivateKeyB64) {
  const ct = sodium.from_base64(ciphertextB64);
  const pk = sodium.from_base64(senderPublicKeyB64);
  const sk = sodium.from_base64(recipientPrivateKeyB64);
  const opened = sodium.crypto_box_seal_open(ct, pk, sk);
  return sodium.to_string(opened);
}

// ---------- AT-REST CHANNEL ENCRYPTION (server-managed key) ----------
// Protects message content stored in the DB. Uses XSalsa20-Poly1305.
//
// Pentest #13: ANTES existía una única clave global derivada del secreto JWT
// (sha256("discord-clone-channel-key-v1:"+JWT_ACCESS_SECRET)) usada para
// TODOS los canales: filtrar el JWT descifraba todo el histórico y rotarlo
// lo dejaba ilegible. Ahora cada canal tiene su propia clave derivada por
// HKDF-SHA256 del secreto DEDICADO channelKeySecret (config/.env), con el
// channelId como info (dominio separado por canal). El descifrado acepta
// también la clave global legacy para los mensajes históricos.

function channelKey(channelId) {
  // HKDF → 32 bytes. El channelId entra como `info`, así la clave de un canal
  // no sirve para abrir ciphertexts de otro (aunque compartan nonce).
  return Buffer.from(
    crypto.hkdfSync("sha256", config.channelKeySecret, Buffer.alloc(0), Buffer.from(`disclone-channel-v2:${channelId}`), 32)
  );
}

// Clave legacy (v1): una sola clave global derivada del secreto JWT. Solo se
// usa al DESCIFRAR mensajes históricos ya guardados con el esquema anterior.
function legacyMasterKey() {
  return crypto
    .createHash("sha256")
    .update("discord-clone-channel-key-v1:" + process.env.JWT_ACCESS_SECRET)
    .digest(); // 32 bytes
}

function secretboxOpen(payloadB64, key) {
  const buf = Buffer.from(sodium.from_base64(payloadB64));
  const nonce = buf.subarray(0, 24);
  const ct = buf.subarray(24);
  return sodium.to_string(sodium.crypto_secretbox_open_easy(ct, nonce, key));
}

export function encryptForChannel(channelId, plaintext) {
  const key = channelKey(channelId);
  const nonce = crypto.randomBytes(24); // XSalsa20 nonce = 24 bytes
  const ct = sodium.crypto_secretbox_easy(
    sodium.from_string(plaintext),
    nonce,
    key
  );
  // store nonce + ciphertext together
  return sodium.to_base64(Buffer.concat([nonce, Buffer.from(ct)]));
}

// Solo para pruebas/migración: cifra con la clave global legacy (v1).
export function encryptLegacy(channelId, plaintext) {
  const nonce = crypto.randomBytes(24);
  const ct = sodium.crypto_secretbox_easy(
    sodium.from_string(plaintext),
    nonce,
    legacyMasterKey()
  );
  return sodium.to_base64(Buffer.concat([nonce, Buffer.from(ct)]));
}

export function decryptFromChannel(channelId, payloadB64) {
  // 1) clave actual del canal; 2) fallback a la clave global legacy para el
  // histórico cifrado antes de la migración (si la legacy también falla, se
  // propaga el error y la UI muestra "[mensaje ilegible]").
  try {
    return secretboxOpen(payloadB64, channelKey(channelId));
  } catch {
    return secretboxOpen(payloadB64, legacyMasterKey());
  }
}

// R2-ítem8 (ronda 2, plan sección D): primitivas SIN fallback, usadas por el
// job de migración del histórico legacy (lib/cleanup.js →
// migrateLegacyMessages) para detectar qué mensajes siguen cifrados con la
// clave global v1 y re-cifrarlos con la clave por canal.
export function decryptWithChannelKey(channelId, payloadB64) {
  return secretboxOpen(payloadB64, channelKey(channelId));
}

export function decryptWithLegacy(payloadB64) {
  return secretboxOpen(payloadB64, legacyMasterKey());
}

// ---------- PASSWORD / TOKEN HASHING ----------
export function randomToken(bytes = 48) {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function sha256(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

// Pentest #18: valida que una cadena sea una clave pública X25519 en base64
// canónico de 32 bytes exactos (lo que generan libsodium y Web Crypto).
export function isX25519PubB64(v) {
  if (typeof v !== "string" || !/^[A-Za-z0-9+/]{43}={0,1}$/.test(v)) return false;
  try {
    return Buffer.from(v, "base64").length === 32;
  } catch {
    return false;
  }
}