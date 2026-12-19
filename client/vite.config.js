import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Proxy API, uploads and socket.io to the Node server so the client can use
// same-origin relative URLs (avoids CORS issues in dev).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // The Node server runs on HTTPS (self-signed cert) to provide a secure
      // context for Web Crypto / camera / microphone. `secure: false` accepts that cert.
      "/api": { target: "https://localhost:4000", changeOrigin: true, secure: false },
      "/uploads": { target: "https://localhost:4000", changeOrigin: true, secure: false },
      "/socket.io": { target: "https://localhost:4000", ws: true, changeOrigin: true, secure: false },
    },
  },
  optimizeDeps: {
    exclude: ["libsodium-wrappers"],
  },
});