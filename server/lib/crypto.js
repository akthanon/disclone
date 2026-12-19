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

// Pentest #13: openSealed(ciphertext, privateKey) used to live here, passing
// `null` as the sender's public key to crypto_box_seal_open (it always
// failed). It was dead code (nobody called it); removed. The correct,
// in-use variant is openSealedWithSender().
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
// Pentest #13: there USED to be a single global key derived from the JWT
// secret (sha256("discord-clone-channel-key-v1:"+JWT_ACCESS_SECRET)) used for
// ALL channels: leaking the JWT decrypted the entire history and rotating it
// made it unreadable. Now each channel has its own key derived via
// HKDF-SHA256 from the DEDICATED channelKeySecret (config/.env), with the
// channelId as info (domain separated per channel). Decryption also accepts
// the legacy global key for historical messages.

function channelKey(channelId) {
  // HKDF → 32 bytes. The channelId goes in as `info`, so one channel's key
  // can't open another channel's ciphertexts (even if they share a nonce).
  return Buffer.from(
    crypto.hkdfSync("sha256", config.channelKeySecret, Buffer.alloc(0), Buffer.from(`disclone-channel-v2:${channelId}`), 32)
  );
}

// Legacy key (v1): a single global key derived from the JWT secret. Only used
// when DECRYPTING historical messages already stored with the old scheme.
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

// Only for tests/migration: encrypts with the legacy global key (v1).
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
  // 1) the channel's current key; 2) fallback to the legacy global key for
  // history encrypted before the migration (if the legacy one also fails,
  // the error propagates and the UI shows "[mensaje ilegible]").
  try {
    return secretboxOpen(payloadB64, channelKey(channelId));
  } catch {
    return secretboxOpen(payloadB64, legacyMasterKey());
  }
}

// R2-item8 (round 2, plan section D): primitives WITHOUT fallback, used by
// the legacy history migration job (lib/cleanup.js →
// migrateLegacyMessages) to detect which messages are still encrypted with
// the v1 global key and re-encrypt them with the per-channel key.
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

// Pentest #18: validates that a string is a canonical base64 X25519 public
// key of exactly 32 bytes (what libsodium and Web Crypto generate).
export function isX25519PubB64(v) {
  if (typeof v !== "string" || !/^[A-Za-z0-9+/]{43}={0,1}$/.test(v)) return false;
  try {
    return Buffer.from(v, "base64").length === 32;
  } catch {
    return false;
  }
}