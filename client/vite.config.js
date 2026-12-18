import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Proxy API, uploads and socket.io to the Node server so the client can use
// same-origin relative URLs (avoids CORS issues in dev).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // El servidor Node corre en HTTPS (cert autofirmado) para dar contexto
      // seguro a Web Crypto / cámara / micrófono. `secure: false` acepta ese cert.
      "/api": { target: "https://localhost:4000", changeOrigin: true, secure: false },
      "/uploads": { target: "https://localhost:4000", changeOrigin: true, secure: false },
      "/socket.io": { target: "https://localhost:4000", ws: true, changeOrigin: true, secure: false },
    },
  },
  optimizeDeps: {
    exclude: ["libsodium-wrappers"],
  },
});