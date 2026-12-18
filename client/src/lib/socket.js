import { io } from "socket.io-client";
import { getTokens } from "./api.js";

let socket = null;

export function getSocket() {
  return socket;
}

function buildSocket(tokenOverride) {
  return io("/", {
    path: "/socket.io",
    // auth como FUNCIÓN que RECIBE Y LLAMA el callback: socket.io-client
    // hace `this.auth((data) => sendConnectPacket(data))` en cada handshake
    // (conexión inicial y cada reintento). Antes se pasaba un objeto fijo:
    // si el token caducaba, TODOS los reintentos fallaban con
    // "unauthorized" y el signaling de voz/pantalla moría en silencio.
    // OJO: la función DEBE llamar al cb — si solo devuelve el objeto, el
    // connect packet nunca se envía y el socket se queda colgado.
    auth: tokenOverride
      ? { token: tokenOverride }
      : (cb) => cb({ token: getTokens().access }),
    transports: ["websocket", "polling"],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    reconnectionAttempts: Infinity,
  });
}

export function connectSocket() {
  if (socket) return socket;
  socket = buildSocket(null);
  socket.on("connect_error", (err) => {
    // No es fatal: el socket reintenta solo (y el auth fn trae token nuevo).
    console.warn("[socket] connect_error:", err?.message);
  });
  return socket;
}

export function disconnectSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
}

// Re-authenticate the socket with a fresh token (after refresh).
export function reconnectSocketWithToken(token) {
  disconnectSocket();
  socket = buildSocket(token);
  return socket;
}

export default { getSocket, connectSocket, disconnectSocket, reconnectSocketWithToken };