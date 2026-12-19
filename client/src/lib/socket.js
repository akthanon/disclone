import { io } from "socket.io-client";
import { getTokens } from "./api.js";

let socket = null;

export function getSocket() {
  return socket;
}

function buildSocket(tokenOverride) {
  return io("/", {
    path: "/socket.io",
    // auth as a FUNCTION that RECEIVES AND CALLS the callback: socket.io-client
    // does `this.auth((data) => sendConnectPacket(data))` on every handshake
    // (initial connection and every retry). Before, a fixed object was passed:
    // if the token expired, ALL retries failed with "unauthorized" and the
    // voice/screen-share signaling died silently.
    // NOTE: the function MUST call the cb — if it only returns the object, the
    // connect packet is never sent and the socket hangs.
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
    // Not fatal: the socket retries on its own (and the auth fn brings a fresh token).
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