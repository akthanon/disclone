// End-to-end encryption for Direct Messages using the Web Crypto API.
// - Each device keeps an X25519 key pair (private key never leaves the browser).
// - For a DM, both peers derive the same shared secret via ECDH and use it as an
//   AES-256-GCM key. The server only ever stores ciphertext, so it cannot read DMs.

const PRIV_KEY = "disclone:privkey"; // JWK of the X25519 private key
const PUB_KEY = "disclone:pubkey"; // raw base64 of the X25519 public key
// R3-1 (round 3): STABLE identifier of the device/browser. It is registered
// on the server along with the public key (PUT /users/me/key {deviceId}) in
// the user_device_keys table, so the same user can have several keys (one
// per device) and rotating one does NOT break reception on the others.
const DEVICE_ID = "disclone:deviceid";

// Returns (and creates if needed) this device's stable id: 32 random hex
// chars. Persists across sessions of the same browser.
export function getDeviceId() {
  let id = null;
  try { id = localStorage.getItem(DEVICE_ID); } catch {}
  if (!id || !/^[A-Za-z0-9._-]{1,128}$/.test(id)) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    try { localStorage.setItem(DEVICE_ID, id); } catch {}
  }
  return id;
}

function b64encode(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
function b64decode(b64) {
  // ⚠️ Accepts canonical base64 AND base64url (with/without padding). The
  // server generates backup keys with libsodium (sodium.to_base64 → base64url
  // WITHOUT padding, with "-" and "_"); plain atob threw InvalidCharacterError
  // and 1:1 DMs could never be encrypted from the browser.
  let s = String(b64).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4 !== 0) s += "=";
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

let cachedPriv = null;
let cachedPub = null;

// Generate (or load) the device key pair. Returns the public key (base64 raw).
export async function ensureDeviceKey() {
  if (cachedPub) return cachedPub;
  const storedPriv = localStorage.getItem(PRIV_KEY);
  const storedPub = localStorage.getItem(PUB_KEY);
  if (storedPriv && storedPub) {
    cachedPub = storedPub;
    // Also restores the private key in cache (before it stayed null and the
    // JWK was re-imported on every encrypt/decrypt).
    try {
      cachedPriv = await crypto.subtle.importKey("jwk", JSON.parse(storedPriv), { name: "X25519" }, true, ["deriveBits"]);
    } catch {
      cachedPriv = null; // importMyPrivateKey() will recover it or propagate the error
    }
    return cachedPub;
  }
  const kp = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  const privJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  const pubRaw = await crypto.subtle.exportKey("raw", kp.publicKey);
  const pubB64 = b64encode(pubRaw);
  localStorage.setItem(PRIV_KEY, JSON.stringify(privJwk));
  localStorage.setItem(PUB_KEY, pubB64);
  cachedPriv = kp.privateKey;
  cachedPub = pubB64;
  return cachedPub;
}

async function importMyPrivateKey() {
  if (cachedPriv) return cachedPriv;
  const stored = localStorage.getItem(PRIV_KEY);
  if (!stored) throw new Error("No hay clave privada del dispositivo");
  const jwk = JSON.parse(stored);
  cachedPriv = await crypto.subtle.importKey("jwk", jwk, { name: "X25519" }, true, ["deriveBits"]);
  return cachedPriv;
}

async function importPeerPublicKey(peerPubB64) {
  const raw = b64decode(peerPubB64);
  return crypto.subtle.importKey("raw", raw, { name: "X25519" }, false, []);
}

// Derive the AES-GCM key for a DM with a peer (via ECDH).
async function deriveDmKey(peerPubB64) {
  const myPriv = await importMyPrivateKey();
  return deriveKeyFromPrivAndPub(myPriv, peerPubB64);
}

// Derives the AES-GCM key from (my private key, the sender's public key).
// X25519 is symmetric: X25519(myPriv, theirPub) === X25519(theirPriv, myPub).
async function deriveKeyFromPrivAndPub(myPriv, peerPubB64) {
  const peerPub = await importPeerPublicKey(peerPubB64);
  // ⚠️ ECDH/X25519 compatibility across browsers:
  //  - Chromium ≥133 requires the operation to use the curve name
  //    ({name:"X25519"}); with {name:"ECDH"} it throws InvalidAccessError
  //    "key.algorithm does not match that of operation" → DMs didn't encrypt.
  //  - Other engines (and older Chromium) use {name:"ECDH"}.
  // Strategy: try ECDH and, if it fails on the algorithm, retry with X25519.
  const secret = await deriveBitsCompat(myPriv, peerPub);
  // The X25519 shared secret is 32 high-entropy bytes -> use directly as AES-256 key.
  return crypto.subtle.importKey("raw", secret, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function deriveBitsCompat(myPriv, peerPub) {
  const attempts = [
    { name: "ECDH", public: peerPub },
    { name: "X25519", public: peerPub },
  ];
  let lastErr;
  for (const alg of attempts) {
    try {
      return await crypto.subtle.deriveBits(alg, myPriv, 256);
    } catch (e) {
      lastErr = e;
      // It only makes sense to retry with another name if the engine rejected
      // the algorithm (not a data error, e.g. invalid key).
      if (e && e.name !== "InvalidAccessError" && e.name !== "NotSupportedError") throw e;
    }
  }
  throw lastErr;
}

// Encrypt plaintext for a DM. Returns { ciphertext, iv } both base64.
export async function encryptDm(plaintext, peerPubB64) {
  const key = await deriveDmKey(peerPubB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(plaintext);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
  return { ciphertext: b64encode(ct), iv: b64encode(iv) };
}

// Decrypt a DM message.
export async function decryptDm(ciphertextB64, ivB64, peerPubB64) {
  const key = await deriveDmKey(peerPubB64);
  const iv = b64decode(ivB64);
  const ct = b64decode(ciphertextB64);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return new TextDecoder().decode(pt);
}

// ---------- R3-1 (round 3): v2 format with PER-DEVICE SEALS ----------
// The pentest found that rotating the profile key (or signing in from another
// device) left old DMs undecryptable: text was encrypted against ONE single
// key (the profile's at that moment). Now the sender encrypts the text
// against ALL of the recipient's known device keys and stores a JSON of
// seals:
//   [ { k: <recipient device key>, s: <sender public key>,
//       ct: <AES-GCM ciphertext b64>, iv: <nonce b64> }, ... ]
// The receiver derives the secret with (their private key, seal.s) — X25519 is
// symmetric — and tries to decrypt seal by seal. This way:
//  - each of the recipient's devices can decrypt what was meant for it;
//  - rotating a key on one device doesn't break the others;
//  - the message stays unreadable to the server.
export async function encryptDmV2(plaintext, peerPubKeys) {
  const myPub = await ensureDeviceKey();
  const myPriv = await importMyPrivateKey();
  const data = new TextEncoder().encode(plaintext);
  const seals = [];
  for (const k of peerPubKeys || []) {
    if (!k) continue;
    const key = await deriveKeyFromPrivAndPub(myPriv, k);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
    seals.push({ k, s: myPub, ct: b64encode(ct), iv: b64encode(iv) });
  }
  if (!seals.length) throw new Error("encryptDmV2: el destinatario no tiene claves públicas");
  return JSON.stringify(seals);
}

// Decrypts a DM message in either of the two formats:
//  - v2 (JSON of seals, starts with "["): tries each seal with (myPriv, s).
//  - v1 (legacy single ciphertext): tries all of the sender's known keys
//    until one matches (backward compatibility).
export async function decryptDmMessage(contentB64, nonceB64, peerKeys = []) {
  const trimmed = String(contentB64 || "").trim();
  if (trimmed.startsWith("[")) {
    let seals = null;
    try { seals = JSON.parse(trimmed); } catch { seals = null; }
    if (Array.isArray(seals) && seals.length) {
      const myPriv = await importMyPrivateKey();
      let lastErr = null;
      for (const seal of seals) {
        if (!seal || !seal.s || !seal.ct || !seal.iv) continue;
        // Candidate keys: first seal.s (standard case — the receiver
        // decrypts with their private key + the sender's public key). Then,
        // FALLBACK with the conversation's known keys (peerKeys): it lets the
        // SENDER decrypt their own messages from the history, which were
        // encrypted with ECDH(their private, recipient's key) and that
        // recipient key is in peerKeys. Without this (user bug 2026-12-18)
        // the sender saw "🔒 [no se pudo descifrar]" on their own messages
        // right after reloading the page.
        const candidates = [seal.s];
        for (const k of peerKeys || []) {
          if (k && k !== seal.s && !candidates.includes(k)) candidates.push(k);
        }
        for (const cand of candidates) {
          try {
            const key = await deriveKeyFromPrivAndPub(myPriv, cand);
            const pt = await crypto.subtle.decrypt(
              { name: "AES-GCM", iv: b64decode(seal.iv) },
              key,
              b64decode(seal.ct)
            );
            return new TextDecoder().decode(pt);
          } catch (e) {
            lastErr = e; // seal from another device or another key: continue
          }
        }
      }
      throw lastErr || new Error("sellos v2 sin clave utilizable");
    }
  }
  // v1: single ciphertext + the nonce stored in the message
  let lastErr = new Error("v1: sin claves del emisor para probar");
  for (const k of peerKeys || []) {
    if (!k) continue;
    try {
      return await decryptDm(trimmed, nonceB64, k);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

export function getDevicePublicKey() {
  return localStorage.getItem(PUB_KEY);
}

// R3-8 (round 3): visual fingerprint of a public key (first 16 hex chars of
// SHA-256, grouped 4 by 4). Shown in Settings → Security so the user can
// verify keys manually.
export async function keyFingerprint(pubB64) {
  const bytes = b64decode(pubB64);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
  return hex.slice(0, 16).replace(/(.{4})/g, "$1 ").trim().toUpperCase();
}

// Deletes the device key (in memory and localStorage). Used when
// DELETING the account: a new session on the same device must start
// from scratch (the old key no longer belongs to anyone).
export function resetDeviceKeyCache() {
  cachedPriv = null;
  cachedPub = null;
  try {
    localStorage.removeItem(PRIV_KEY);
    localStorage.removeItem(PUB_KEY);
  } catch {}
}