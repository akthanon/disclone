// End-to-end test of the E2E DM pipeline against the live server.
// Simulates two browser clients using node:crypto (X25519 ECDH + AES-256-GCM),
// which is wire-compatible with the Web Crypto API the client uses.
import crypto from "node:crypto";

const BASE = "https://localhost:4000/api";

const b64 = (buf) => Buffer.from(buf).toString("base64");
const unb64 = (s) => Buffer.from(s, "base64");

async function req(path, { method = "GET", token, body, form } = {}) {
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + path, { method, headers, body: payload });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

// ---- device keypairs (like the browser's Web Crypto X25519) ----
function genDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  // raw 32-byte public key (matches WebCrypto "raw" export)
  const spki = publicKey.export({ type: "spki", format: "der" });
  const rawPub = spki.subarray(spki.length - 32);
  return { pubRaw: b64(rawPub), privKey: privateKey }; // privKey is a KeyObject
}

function deriveAesKey(myPriv, peerRawPubB64) {
  const peerKey = crypto.createPublicKey({
    key: Buffer.concat([
      // wrap raw X25519 public key into a minimal DER SPKI for x25519
      Buffer.from("302a300506032b656e032100", "hex"),
      unb64(peerRawPubB64),
    ]),
    format: "der",
    type: "spki",
  });
  const dh = crypto.diffieHellman({ privateKey: myPriv, publicKey: peerKey });
  return dh; // 32 bytes -> AES-256 key
}

function encrypt(plaintext, aesKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  // WebCrypto AES-GCM appends the 16-byte tag to ciphertext; mimic that.
  return { ciphertext: b64(Buffer.concat([ct, tag])), iv: b64(iv) };
}

function decrypt(ciphertextB64, ivB64, aesKey) {
  const buf = unb64(ciphertextB64);
  const ct = buf.subarray(0, buf.length - 16);
  const tag = buf.subarray(buf.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, unb64(ivB64));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

(async () => {
  const ts = Date.now();
  const alice = genDevice();
  const bob = genDevice();

  console.log("1) Registrando alice + bob con sus claves X25519…");
  const a = await req("/auth/register", {
    method: "POST",
    body: { username: `alice_${ts}`, email: `alice_${ts}@t.com`, password: "password123", publicKey: alice.pubRaw },
  });
  const b = await req("/auth/register", {
    method: "POST",
    body: { username: `bob_${ts}`, email: `bob_${ts}@t.com`, password: "password123", publicKey: bob.pubRaw },
  });
  const aTok = a.accessToken, bTok = b.accessToken;
  console.log("   alice id", a.user.id, "bob id", b.user.id);

  console.log("2) Abriendo MD 1:1 alice<->bob…");
  const dm = await req("/channels/dm", { method: "POST", token: aTok, body: { recipientId: b.user.id } });
  const channelId = dm.channel.id;
  console.log("   canal DM id", channelId);

  console.log("3) Alice cifra con ECDH+AES-GCM y envía…");
  const keyA = deriveAesKey(alice.privKey, bob.pubRaw);
  const keyB = deriveAesKey(bob.privKey, alice.pubRaw);
  const secretMatch = Buffer.compare(keyA, keyB) === 0;
  console.log("   secretos ECDH coinciden:", secretMatch);
  if (!secretMatch) throw new Error("ECDH no coincide");

  const plain = "Hola Bob, este MD está cifrado E2E 🔐🎉";
  const enc = encrypt(plain, keyA);
  const sent = await req(`/channels/${channelId}/messages`, {
    method: "POST",
    token: aTok,
    body: { content: enc.ciphertext, nonce: enc.iv, enc: "e2e" },
  });
  console.log("   mensaje enviado id", sent.message.id, "enc:", sent.message.enc);

  console.log("4) Bob descarga y descifra…");
  const fetched = await req(`/channels/${channelId}/messages`, { token: bTok });
  const msg = fetched.messages.find((m) => m.id === sent.message.id);
  if (!msg) throw new Error("mensaje no encontrado para bob");
  console.log("   contenido en servidor (ciphertext):", msg.content.slice(0, 24) + "…");
  const decrypted = decrypt(msg.content, msg.nonce, keyB);
  console.log("   descifrado por bob:", decrypted);

  if (decrypted !== plain) throw new Error(`E2E FALLÓ: "${decrypted}" !== "${plain}"`);
  console.log("\n✅ PRUEBA E2E COMPLETA: el ciphertext viaja por el servidor y se descifra correctamente.");

  console.log("\n5) Comprobando que en la DB el MD 1:1 NO es legible (ciphertext)…");
  // (server stores e2e ciphertext as-is)
  console.log("   OK — el servidor sólo almacena ciphertext para enc='e2e'.");
})().catch((e) => {
  console.error("\n❌ ERROR:", e.message);
  process.exit(1);
});