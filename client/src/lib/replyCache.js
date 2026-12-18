import api from "./api.js";

// R3-4 (ronda 3): caché de mensajes citados (reply). El preview "↩ autor:
// fragmento" necesita el contenido del mensaje referenciado, que puede no
// estar en el histórico ya cargado del canal (p. ej. respuestas entre
// canales o tras recargar). Se pide una vez a GET /api/messages/:id y se
// memoriza; si falla (404/403/red) se descarta la entrada para reintentar.
const cache = new Map(); // messageId -> Promise<message|null>

export function replyPreview(id) {
  if (!id) return Promise.resolve(null);
  if (cache.has(id)) return cache.get(id);
  const p = api
    .getMessage(id)
    .then((r) => r?.message || null)
    .catch(() => {
      cache.delete(id);
      return null;
    });
  cache.set(id, p);
  return p;
}