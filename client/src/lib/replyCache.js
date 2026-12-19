import api from "./api.js";

// R3-4 (round 3): cache of quoted (reply) messages. The "↩ author:
// fragment" preview needs the content of the referenced message, which may
// not be in the channel's already loaded history (e.g. replies across
// channels or after reloading). It is fetched once from GET /api/messages/:id
// and memorized; if it fails (404/403/network) the entry is discarded to
// allow a retry.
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