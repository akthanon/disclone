import dotenv from "dotenv";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, ".env") });

// TLS (HTTPS) — required by browsers for Web Crypto (crypto.subtle), camera,
// microphone and screen share when the app is reached by IP/LAN name (not localhost).
const tlsCert = process.env.TLS_CERT || path.join(__dirname, "certs", "cert.pem");
const tlsKey = process.env.TLS_KEY || path.join(__dirname, "certs", "key.pem");
const tlsEnabled = process.env.TLS_ENABLED !== "0" && fs.existsSync(tlsCert) && fs.existsSync(tlsKey);

export const config = {
  port: parseInt(process.env.PORT || "4000", 10),
  clientOrigin: process.env.CLIENT_ORIGIN || "http://localhost:5173",
  dbPath: path.resolve(__dirname, process.env.DB_PATH || "../data/app.db"),
  jwt: {
    accessSecret: process.env.JWT_ACCESS_SECRET || "dev_access_secret",
    refreshSecret: process.env.JWT_REFRESH_SECRET || "dev_refresh_secret",
    accessTtl: "15m",
    refreshTtl: "30d",
  },
  // Pentest #13: clave DEDICADA para el cifrado en reposo de mensajes,
  // independiente del secreto JWT (antes se derivaba de él: rotar el JWT
  // ilegible todo el histórico, y filtrarlo descifraba todos los canales).
  channelKeySecret: process.env.CHANNEL_KEY_SECRET || "dev_channel_key_secret",
  uploadDir: path.join(__dirname, "uploads"),
  clientDist: path.resolve(__dirname, process.env.CLIENT_DIST || "../client/dist"),
  tls: {
    enabled: tlsEnabled,
    cert: tlsCert,
    key: tlsKey,
  },
};