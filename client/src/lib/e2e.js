// End-to-end encryption for Direct Messages using the Web Crypto API.
// - Each device keeps an X25519 key pair (private key never leaves the browser).
// - For a DM, both peers derive the same shared secret via ECDH and use it as an
//   AES-256-GCM key. The server only ever stores ciphertext, so it cannot read DMs.

const PRIV_KEY = "disclone:privkey"; // JWK of the X25519 private key
const PUB_KEY = "disclone:pubkey"; // raw base64 of the X25519 public key
// R3-1 (ronda 3): identificador ESTABLE del dispositivo/navegador. Se registra
// en el servidor junto con la clave pública (PUT /users/me/key {deviceId}) en
// la tabla user_device_keys, de modo que un mismo usuario puede tener varias
// claves (una por dispositivo) y rotar una NO rompe la recepción en las demás.
const DEVICE_ID = "disclone:deviceid";

// Devuelve (y si hace falta crea) el id estable de este dispositivo: 32 chars
// hex aleatorios. Persiste entre sesiones del mismo navegador.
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
  // ⚠️ Acepta base64 canónico Y base64url (con/sin padding). El servidor
  // genera claves de respaldo con libsodium (sodium.to_base64 → base64url
  // SIN padding, con "-" y "_"); atob a secas lanzaba InvalidCharacterError
  // y los MD 1:1 no podían cifrarse nunca desde el navegador.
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
    // Restaura también la clave privada en caché (antes quedaba null y se
    // re-importaba el JWK en cada cifrado/descifrado).
    try {
      cachedPriv = await crypto.subtle.importKey("jwk", JSON.parse(storedPriv), { name: "X25519" }, true, ["deriveBits"]);
    } catch {
      cachedPriv = null; // importMyPrivateKey() la recuperará o propagará el error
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

// Deriva la clave AES-GCM a partir de (mi clave privada, la pública del emisor).
// X25519 es simétrico: X25519(miPriv, suPub) === X25519(suPriv, miPub).
async function deriveKeyFromPrivAndPub(myPriv, peerPubB64) {
  const peerPub = await importPeerPublicKey(peerPubB64);
  // ⚠️ Compatibilidad ECDH/X25519 entre navegadores:
  //  - Chromium ≥133 exige que la operación use el nombre de la curva
  //    ({name:"X25519"}); con {name:"ECDH"} lanza InvalidAccessError
  //    "key.algorithm does not match that of operation" → los MD no cifraban.
  //  - Otros motores (y Chromium antiguos) usan {name:"ECDH"}.
  // Estrategia: probamos ECDH y, si falla por algoritmo, reintentamos X25519.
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
      // Solo tiene sentido reintentar con otro nombre si el motor rechazó
      // el algoritmo (no un error de datos, p.ej. clave inválida).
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

// ---------- R3-1 (ronda 3): formato v2 con SELLOS por dispositivo ----------
// El pentest encontró que rotar la clave del perfil (o entrar desde otro
// dispositivo) dejaba los MD antiguos sin poder descifrarse: se cifraba contra
// UNA única clave (la del perfil en ese momento). Ahora el emisor cifra el
// texto contra TODAS las claves de dispositivo conocidas del destinatario y
// guarda un JSON de sellos:
//   [ { k: <clave del dispositivo destinatario>, s: <clave pública del emisor>,
//       ct: <AES-GCM ciphertext b64>, iv: <nonce b64> }, ... ]
// El receptor deriva el secreto con (su private key, seal.s) — X25519 es
// simétrico — e intenta descifrar sello a sello. Así:
//  - cada dispositivo del destinatario puede descifrar lo que le tocara;
//  - rotar clave en un dispositivo no rompe los demás;
//  - el mensaje sigue siendo ilegible para el servidor.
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

// Descifra un mensaje de DM en cualquiera de los dos formatos:
//  - v2 (JSON de sellos, empieza por "["): intenta cada sello con (miPriv, s).
//  - v1 (ciphertext único histórico): prueba todas las claves conocidas del
//    emisor hasta que una empareje (compatibilidad hacia atrás).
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
        // Claves candidatas: primero seal.s (caso estándar — el receptor
        // descifra con su private key + la pública del emisor). Después,
        // FALLBACK con las claves conocidas de la conversación (peerKeys):
        // permite al EMISOR descifrar sus propios mensajes del historial,
        // que se cifraron con ECDH(su private, clave del receptor) y esa
        // clave del receptor está en peerKeys. Sin esto (bug usuario
        // 2026-12-18) el emisor veía "🔒 [no se pudo descifrar]" en sus
        // propios mensajes nada más recargar la página.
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
            lastErr = e; // sello de otro dispositivo u otra clave: seguimos
          }
        }
      }
      throw lastErr || new Error("sellos v2 sin clave utilizable");
    }
  }
  // v1: ciphertext único + la nonce guardada en el mensaje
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

// R3-8 (ronda 3): huella visual de una clave pública (primeros 16 hex de
// SHA-256, agrupados de 4 en 4). Se muestra en Configuración → Seguridad
// para que el usuario pueda verificar claves de forma manual.
export async function keyFingerprint(pubB64) {
  const bytes = b64decode(pubB64);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
  return hex.slice(0, 16).replace(/(.{4})/g, "$1 ").trim().toUpperCase();
}

// Borra la clave del dispositivo ( memoria y localStorage ). Se usa al
// ELIMINAR la cuenta: una sesión nueva en el mismo dispositivo debe partir
// de cero (la clave vieja ya no pertenece a nadie).
export function resetDeviceKeyCache() {
  cachedPriv = null;
  cachedPub = null;
  try {
    localStorage.removeItem(PRIV_KEY);
    localStorage.removeItem(PUB_KEY);
  } catch {}
}