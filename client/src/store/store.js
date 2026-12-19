import { create } from "zustand";
import api, { getTokens, setTokens, clearTokens, setStoredUser, getStoredUser, ensureFreshToken, refreshAccessToken } from "../lib/api.js";
import { connectSocket, getSocket, disconnectSocket, reconnectSocketWithToken } from "../lib/socket.js";
import { ensureDeviceKey, encryptDmV2, decryptDmMessage, resetDeviceKeyCache, getDeviceId } from "../lib/e2e.js";
import { playSound } from "../lib/sounds.js";
import voiceManager from "../lib/voice.js";
import { detectLang, persistLang, translate } from "../lib/i18n.js";

// cache of DM peer public keys: channelId -> [publicKeyB64, ...]
// R3-1 (round 3): it is no longer ONE key but the set of known keys of the
// DM members (one per device + the profile's main one). The v2 seals are
// encrypted against ALL of them; the legacy v1 decryption tries all of them.
const dmPeerKeys = {};
// R3-1: timestamp of the last meta fetch per DM channel — allows re-picking
// up new keys if the peer registered another device a moment ago.
const dmMetaTs = {};
const DM_META_TTL_MS = 30_000;

// R3-10 (round 3): persist the last view (server+channel, or DM) so that on
// reload the user goes back WHERE they were, instead of always jumping to
// the first server/channel (the UI "reset" the view on every load).
const VIEW_KEY = "disclone:ui:view";
function saveView(view) {
  try { localStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch {}
}
function readView() {
  try { return JSON.parse(localStorage.getItem(VIEW_KEY) || "null"); } catch { return null; }
}

// Gathers all known public keys from the member list of a DM (R3-1).
// `excludeUserId` keeps only the peer's ones (when encrypting).
function collectPeerKeys(members, excludeUserId = null) {
  const keys = [];
  for (const m of members || []) {
    if (excludeUserId != null && m.id === excludeUserId) continue;
    const list = Array.isArray(m.publicKeys) && m.publicKeys.length
      ? m.publicKeys
      : m.publicKey
        ? [m.publicKey]
        : [];
    for (const k of list) if (k && !keys.includes(k)) keys.push(k);
  }
  return keys;
}

// Inverse of collectPeerKeys: ONLY the indicated user's keys (mine).
// User bug 2026-12-18: DMs were sealed only against the recipient's keys →
// on reload, the sender could not decrypt their own messages
// ("🔒 [no se pudo descifrar]"). When sending, in addition to the peer's
// keys ONE COPY is sealed against my own public keys, so my messages from
// the history stay readable for me on any device (ECDH(myPriv, myPub) is
// reproducible with my key alone).
function collectOwnKeys(members, userId) {
  const keys = [];
  for (const m of members || []) {
    if (userId == null || m.id !== userId) continue;
    const list = Array.isArray(m.publicKeys) && m.publicKeys.length
      ? m.publicKeys
      : m.publicKey
        ? [m.publicKey]
        : [];
    for (const k of list) if (k && !keys.includes(k)) keys.push(k);
  }
  return keys;
}

// Appends a message to a channel's history AVOIDING duplicates. The sender
// receives their own `message:new` over the socket, which may arrive BEFORE
// the POST's HTTP response → without this check the message appeared TWICE
// until reloading the page (bug reported by the user, UX 2026-12).
function appendMessageUnique(set, get, channelId, msg) {
  const msgs = get().messages;
  const list = msgs[channelId] || [];
  const i = list.findIndex((m) => m.id === msg.id);
  if (i >= 0) {
    // R3-1 (round 3): the sender's v2 echo arrives over the socket BEFORE
    // the HTTP response and is NOT decryptable by the sender themselves (the
    // seal is encrypted against the RECIPIENT's keys; ECDH(A_priv, A_pub) ≠
    // the DM's secret). The socket then adds the "🔒" placeholder; when the
    // HTTP response brings the plaintext version, it REPLACES it instead of
    // discarding it as a duplicate.
    const LOCKED = new Set(["🔒 [no se pudo descifrar]", "[cifrado: falta clave]"]);
    const existing = list[i];
    if (LOCKED.has(existing.content) && !LOCKED.has(msg.content)) {
      const next = list.slice();
      next[i] = msg;
      set({ messages: { ...msgs, [channelId]: next } });
    }
    return;
  }
  set({ messages: { ...msgs, [channelId]: [...list, msg] } });
}

async function decryptMessage(msg, channel, members) {
  if (msg.enc !== "e2e" || !msg.content) return msg;
  // R3-1: channel keys (all of the members', per device).
  let peerKeys = dmPeerKeys[channel?.id] || [];
  if (!peerKeys.length && members) {
    peerKeys = collectPeerKeys(members);
    if (peerKeys.length && channel?.id) dmPeerKeys[channel.id] = peerKeys;
  }
  // v2 (JSON seals): decryption uses the SENDER's public key embedded in
  // each seal → works even if the cached keys are stale.
  const isV2 = String(msg.content).trim().startsWith("[");
  // Legacy v1: needs the nonce (iv) and at least one of the sender's keys.
  if (!isV2 && (!peerKeys.length || !msg.nonce)) return { ...msg, content: "[cifrado: falta clave]" };
  try {
    const plain = await decryptDmMessage(msg.content, msg.nonce, peerKeys);
    return { ...msg, content: plain, decrypted: true };
  } catch {
    return { ...msg, content: "🔒 [no se pudo descifrar]" };
  }
}

export const useStore = create((set, get) => ({
  // ---- auth ----
  user: null,
  authLoading: true,
  onlineUsers: [],
  typing: {}, // channelId -> { userId: ts }
  // U-10 (round 4): i18n. The default language is detected from the browser
  // (navigator.language); the user's choice is persisted and the whole UI
  // re-renders when it changes (components use the useT() hook).
  lang: detectLang(),
  setLang: (l) => {
    const lang = l === "en" ? "en" : "es";
    persistLang(lang);
    set({ lang });
    // B10 (QA 2026-12-18): the <html> lang attribute was ALWAYS «es»
    // (static index.html) → screen readers read the English UI with a
    // Spanish voice. It is synchronized on every language change (and at
    // startup, via bootstrap()).
    try { document.documentElement.lang = lang; } catch {}
  },
  // R3-3 (round 3): mobile drawers (<768px). The sidebar and the member list
  // overlay the chat instead of compressing it (before the layout overflowed
  // horizontally: 562px of content in a 390px viewport).
  mobileSidebarOpen: false,
  mobileMembersOpen: false,
  toggleMobileSidebar: () => set((s) => ({ mobileSidebarOpen: !s.mobileSidebarOpen, mobileMembersOpen: false })),
  toggleMobileMembers: () => set((s) => ({ mobileMembersOpen: !s.mobileMembersOpen, mobileSidebarOpen: false })),
  closeMobileDrawers: () => set({ mobileSidebarOpen: false, mobileMembersOpen: false }),
  // R3-9 (round 3): pending INCOMING friend requests — feeds the sidebar
  // badge (👥 icon) so you don't have to open Friends to find out.
  pendingFriendRequests: 0,
  setPendingFriendRequests: (n) => set({ pendingFriendRequests: Math.max(0, Math.trunc(n) || 0) }),
  async refreshPendingRequests() {
    try {
      const r = await api.friends();
      set({ pendingFriendRequests: (r?.incoming || []).length });
    } catch {}
  },

  // ---- data ----
  servers: [],
  currentServerId: null,
  serverDetail: null, // { server, channels, roles, permissions }
  dmChannels: [],
  currentChannelId: null,
  currentChannel: null,
  messages: {}, // channelId -> [msg]
  members: {}, // serverId -> [member]
  channelMeta: {}, // channelId -> { channel, members }
  // B1 (QA 2026-12-18): per-channel pinned message cache (GET
  // /channels/:id/pins + sync via message:update). Before, the endpoint
  // existed but the UI never used it nor marked messages with 📌.
  pins: {}, // channelId -> [msg]

  // ---- voice ----
  voiceChannelId: null,
  voiceParticipants: {}, // userId -> { media: {mic,cam,screen}, streams: {} }
  voiceRoster: {}, // channelId -> [userId]
  localStream: null,
  speakingUsers: {},

  // ---- ui ----
  modal: null, // { type, props }
  toast: null,
  replyTo: null, // message being replied to
  setReplyTo: (m) => set({ replyTo: m }),

  setToast: (toast) => {
    set({ toast });
    if (toast) setTimeout(() => set({ toast: null }), 3000);
  },
  openModal: (type, props = {}) => set({ modal: { type, props } }),
  closeModal: () => set({ modal: null }),

  // ================= AUTH =================
  async bootstrap() {
    // B10 (QA 2026-12-18): sync <html lang> with the active language right
    // at startup (index.html ships with a static lang="es").
    try { document.documentElement.lang = get().lang; } catch {}
    // Captures /join/CODE invites opened in another tab/device: after
    // identifying the user, it joins the server automatically.
    try {
      const m = location.pathname.match(/^\/join\/([A-Za-z0-9_-]{3,32})\/?$/);
      if (m) sessionStorage.setItem("disclone:pendingJoin", m[1]);
    } catch {}

    // ensure device E2E key exists
    try {
      await ensureDeviceKey();
    } catch (e) {
      console.warn("E2E key init failed", e);
    }
    const stored = getStoredUser();
    let { access } = getTokens();
    // Migration of the old corrupt key: access and refresh shared the same
    // localStorage slot and the refresh token overwrote the access one. After
    // the fix, the legacy value moves to the refresh key — but the access
    // key was left empty. If there is a refresh + stored user WITHOUT access,
    // we try to renew it here so the user does NOT lose their session on
    // update.
    if (!access && stored && getTokens().refresh) {
      try { access = await refreshAccessToken(); } catch {}
    }
    if (access && stored) {
      set({ user: stored, authLoading: false });
      // Refresh ALWAYS at startup (before only if tokenExpiringSoon detected
      // it, and with the device clock out of sync the check failed silently
      // → burst of 401s on the initial load). One refresh per startup is
      // cheap and the multi-tab grace window avoids parallel rotations.
      if (getTokens().refresh) {
        await refreshAccessToken();
      } else {
        await ensureFreshToken();
      }
      get().afterAuth();
      // validate/refresh in background
      let sessionOk = true;
      try {
        const { user } = await api.me();
        set({ user });
        setStoredUser(user);
        // Existing session restored: makes sure the DB has the browser's E2E
        // key (not the one generated by the server at registration).
        get().syncDeviceKey(user);
      } catch (e) {
        if (e?.status === 401) {
          // The refresh failed too: the session really expired.
          // Clean the state and go back to the login screen.
          sessionOk = false;
          console.warn("Sesión caducada; volviendo al login");
          disconnectSocket();
          clearTokens();
          set({
            user: null, authLoading: false, servers: [], currentServerId: null,
            serverDetail: null, dmChannels: [], currentChannelId: null,
            currentChannel: null, messages: {}, members: {}, channelMeta: {},
            onlineUsers: [], typing: {},
          });
        }
      }
      if (sessionOk) await get().maybeAutoJoin();
    } else {
      set({ authLoading: false });
    }
  },

  // If there's a pending invite (/join/CODE), join without asking anything else.
  async maybeAutoJoin() {
    let code = null;
    try { code = sessionStorage.getItem("disclone:pendingJoin"); } catch {}
    if (!code) return;
    try { sessionStorage.removeItem("disclone:pendingJoin"); } catch {}
    try { history.replaceState(null, "", "/"); } catch {}
    try {
      const srv = await get().joinServer(code);
      get().setToast(translate(get().lang, "joinSrvToast", { name: srv.name }));
    } catch (e) {
      get().setToast(e.message || translate(get().lang, "invalidInviteToast"));
      get().openModal("joinServer");
    }
  },

  async register(email, username, password) {
    const publicKey = await ensureDeviceKey();
    const data = await api.register({ email, username, password, publicKey });
    setTokens(data);
    setStoredUser(data.user);
    set({ user: data.user });
    get().afterAuth();
    // B5 (QA 2026-12-18): registration must ALSO honor a pending /join/CODE —
    // before only login() called maybeAutoJoin(), so a user registering from
    // an invite-link entered the app WITHOUT joining the server (the code was
    // captured in sessionStorage, though).
    await get().syncDeviceKey(data.user);
    await get().maybeAutoJoin();
    return data.user;
  },

  async login(email, password) {
    const data = await api.login({ email, password });
    setTokens(data);
    setStoredUser(data.user);
    set({ user: data.user });
    get().afterAuth();
    // Leave the server with this device's real E2E key (see syncDeviceKey):
    // without this, DMs could never be decrypted.
    await get().syncDeviceKey(data.user);
    await get().maybeAutoJoin();
    return data.user;
  },

  afterAuth() {
    const socket = connectSocket();
    get().loadInitial();
    get().wireSocket(socket);
    // R3-9: the incoming requests badge starts in sync.
    get().refreshPendingRequests();
  },

  // Syncs the device's E2E public key with the server.
  // ⚠️ UX bug 2026-12: ensureDeviceKey() generates an X25519 pair in the
  // browser but ONLY register() uploaded it to the server. A user with a
  // different key in the DB (e.g. registered via API, where the server
  // generates a libsodium key in base64url) encrypted their DMs with a key
  // the peer could not match: the ECDH secrets differ → "🔒 [no se pudo
  // descifrar]" on ALL DMs. Now every login/authenticated startup leaves the
  // server with this device's REAL key.
  async syncDeviceKey(knownUser) {
    try {
      const pub = await ensureDeviceKey();
      if (!pub) return;
      // R3-1 (round 3): it is ALWAYS sent with this device's deviceId
      // (before it was only uploaded if it differed from users.public_key).
      // The server upserts into user_device_keys: each device registers/
      // renews ITS key and rotating one doesn't break reception on the
      // others. The knownUser parameter is kept for signature compatibility.
      await api.setKey(pub, getDeviceId());
    } catch (e) {
      console.warn("syncDeviceKey", e);
    }
  },

  async logout() {
    try { await api.logout(); } catch {}
    disconnectSocket();
    clearTokens();
    set({
      user: null, servers: [], currentServerId: null, serverDetail: null,
      dmChannels: [], currentChannelId: null, currentChannel: null,
      messages: {}, members: {}, channelMeta: {}, onlineUsers: [],
      voiceChannelId: null, voiceParticipants: {},
    });
  },

  // ================= DELETE ACCOUNT =================
  // Deletes the account from the server (requires password) and wipes ALL
  // local state: voice, socket, tokens, device E2E keys and cached data.
  async deleteAccount(password) {
    await api.deleteMe(password);
    // 1) Leave voice and cut the socket (the server already disconnected the sockets)
    try { voiceManager.leave(); } catch {}
    disconnectSocket();
    // 2) Tokens, user and E2E keys of this device
    clearTokens();
    resetDeviceKeyCache();
    // 3) Full state → the app returns to the login screen clean
    set({
      user: null, authLoading: false,
      servers: [], currentServerId: null, serverDetail: null,
      dmChannels: [], currentChannelId: null, currentChannel: null,
      messages: {}, members: {}, channelMeta: {}, onlineUsers: [], typing: {},
      voiceChannelId: null, voiceParticipants: {}, voiceRoster: {},
      modal: null, replyTo: null, toast: null,
    });
  },

  async loadInitial() {
    try {
      const [srv, dms] = await Promise.all([api.servers(), api.dmChannels()]);
      // defensive: never leave undefined in the state (breaks the UI's .map calls)
      const servers = srv?.servers || [];
      const channels = dms?.channels || [];
      set({ servers, dmChannels: channels });
      // R3-10 (round 3): restore the LAST view (server+channel or DM) instead
      // of always auto-selecting the first one. If there's no saved view or
      // it no longer exists (channel/server deleted), it falls back to the
      // old behavior.
      const saved = readView();
      let restored = false;
      if (saved && !get().currentServerId && !get().currentChannelId) {
        if (saved.channelId && channels.some((c) => c.id === saved.channelId)) {
          await get().selectChannel(saved.channelId);
          restored = true;
        } else if (saved.serverId && servers.some((s) => s.id === saved.serverId)) {
          await get().selectServer(saved.serverId);
          const detail = get().serverDetail;
          if (saved.channelId && detail?.channels?.some((c) => c.id === saved.channelId)) {
            await get().selectChannel(saved.channelId);
          }
          restored = true;
        }
      }
      if (!restored) {
        // auto-select first server or first DM
        if (servers.length && !get().currentServerId) {
          get().selectServer(servers[0].id);
        } else if (channels.length && !get().currentChannelId) {
          get().selectChannel(channels[0].id);
        }
      }
    } catch (e) {
      console.error("loadInitial", e);
    }
  },

  // ================= SERVERS / CHANNELS =================
  async selectServer(serverId) {
    set({ currentServerId: serverId, currentChannelId: null, currentChannel: null });
    saveView({ serverId, channelId: null }); // R3-10
    try {
      const [detail, members] = await Promise.all([
        api.getServer(serverId),
        api.serverMembers(serverId),
      ]);
      set({
        serverDetail: detail,
        members: { ...get().members, [serverId]: members.members },
      });
      // select first text channel
      const firstText = detail.channels.find((c) => c.type === "text");
      if (firstText) get().selectChannel(firstText.id);
    } catch (e) {
      console.error("selectServer", e);
    }
  },

  async selectChannel(channelId) {
    set({ currentChannelId: channelId, replyTo: null, mobileSidebarOpen: false, mobileMembersOpen: false });
    saveView({ serverId: get().currentServerId, channelId }); // R3-10
    get().loadPins(channelId); // B1 (QA): preload the channel's pins (doesn't block)
    try {
      // subscribe socket room
      const prev = get().currentChannel?.id;
      const socket = getSocket();
      if (socket) {
        if (prev && prev !== channelId) socket.emit("channel:unsubscribe", [prev]);
        socket.emit("channel:subscribe", [channelId]);
      }
      // load messages
      const { messages } = await api.messages(channelId);
      // if DM, fetch channel meta (members) for E2E peer key
      let meta = get().channelMeta[channelId];
      const channel =
        (get().serverDetail?.channels || []).find((c) => c.id === channelId) ||
        get().dmChannels.find((c) => c.id === channelId) ||
        meta?.channel;
      // In DMs the meta provides the members' public keys for ECDH
      // (R3-1: one per device). It is ALWAYS refreshed — a cached key can go
      // stale (the peer rotated a key or joined from another device) and
      // break decryption.
      const isDmChannel = channel?.type === "dm" || channel?.type === "group_dm";
      if (!meta || !meta.channel || isDmChannel) {
        try {
          const ch = await api.getChannel(channelId);
          meta = { channel: ch.channel, members: ch.members || [] };
          dmMetaTs[channelId] = Date.now(); // the freshness bookkeeping lives in ONE single place
          set({ channelMeta: { ...get().channelMeta, [channelId]: meta } });
          if (isDmChannel) {
            const keys = collectPeerKeys(ch.members, get().user?.id);
            if (keys.length) dmPeerKeys[channelId] = keys;
          }
        } catch {}
      }
      const ch = meta?.channel || channel;
      // decrypt e2e messages
      const decrypted = await Promise.all(messages.map((m) => decryptMessage(m, ch, meta?.members)));
      set({
        currentChannel: ch,
        messages: { ...get().messages, [channelId]: decrypted },
      });
    } catch (e) {
      console.error("selectChannel", e);
    }
  },

  async createServer(name) {
    const { server } = await api.createServer(name);
    set({ servers: [...get().servers, server] });
    get().selectServer(server.id);
    return server;
  },

  async joinServer(code) {
    const { server } = await api.joinByCode(code);
    if (!get().servers.find((s) => s.id === server.id)) {
      set({ servers: [...get().servers, server] });
    }
    get().selectServer(server.id);
    return server;
  },

  // U-9 (round 4): the owner can delete the whole server. The backend
  // (DELETE /servers/:id) requires MANAGE_SERVER/owner, deletes in cascade
  // (channels, messages, members, roles) and emits server:deleted to
  // everyone — the socket handler already cleans the local state of all
  // clients.
  async deleteServer(serverId) {
    await api.deleteServer(serverId);
    set({ servers: get().servers.filter((s) => s.id !== serverId) });
    const detail = get().serverDetail;
    if (detail && detail.server.id === serverId) {
      const rest = get().dmChannels;
      set({
        currentServerId: null, currentChannelId: null, currentChannel: null,
        serverDetail: null, voiceChannelId: null,
      });
      try { voiceManager.leave(); } catch {}
      if (rest.length) get().selectChannel(rest[0].id);
    }
  },

  async createChannel(serverId, body) {
    const { channel } = await api.createChannel(serverId, body);
    const detail = get().serverDetail;
    if (detail && detail.server.id === serverId) {
      // idempotent: the channel:create broadcast may also reach us
      if (!detail.channels.some((c) => c.id === channel.id)) {
        set({ serverDetail: { ...detail, channels: [...detail.channels, channel] } });
      }
    }
    return channel;
  },

  async renameChannel(channelId, body) {
    const { channel } = await api.renameChannel(channelId, body);
    const detail = get().serverDetail;
    if (detail && detail.channels.some((c) => c.id === channelId)) {
      set({
        serverDetail: {
          ...detail,
          channels: detail.channels.map((c) => (c.id === channelId ? { ...c, ...channel } : c)),
        },
      });
    }
    if (get().dmChannels.some((c) => c.id === channelId)) {
      set({ dmChannels: get().dmChannels.map((c) => (c.id === channelId ? { ...c, ...channel } : c)) });
    }
    if (get().currentChannelId === channelId && get().currentChannel) {
      set({ currentChannel: { ...get().currentChannel, ...channel } });
    }
    return channel;
  },

  async deleteChannel(channelId) {
    await api.deleteChannel(channelId);
    const detail = get().serverDetail;
    if (detail) {
      set({
        serverDetail: { ...detail, channels: detail.channels.filter((c) => c.id !== channelId) },
      });
    }
    set({ dmChannels: get().dmChannels.filter((c) => c.id !== channelId) });
    if (get().currentChannelId === channelId) {
      set({ currentChannelId: null, currentChannel: null });
    }
    // Was in a voice channel that got deleted → out
    if (get().voiceChannelId === channelId) {
      try { voiceManager.leave(); } catch {}
      set({ voiceChannelId: null });
    }
  },

  async openDm(recipientId) {
    const { channel } = await api.openDm(recipientId);
    if (!get().dmChannels.find((c) => c.id === channel.id)) {
      set({ dmChannels: [...get().dmChannels, channel] });
    }
    get().selectChannel(channel.id);
    return channel;
  },

  async openGroupDm(recipientIds, name) {
    const { channel } = await api.openGroupDm(recipientIds, name);
    if (!get().dmChannels.find((c) => c.id === channel.id)) {
      set({ dmChannels: [...get().dmChannels, channel] });
    }
    get().selectChannel(channel.id);
    return channel;
  },

  // ================= MESSAGES =================
  // R3-1 (round 3): all of a DM recipient's public keys (one per device +
  // the profile's main one). If the channel meta isn't cached, it's fetched
  // (GET /channels/:id brings members with publicKeys). Also, if the meta is
  // OLDER than DM_META_TTL_MS, it is re-fetched: the peer may have registered
  // a new device in the meantime and sealing only with old keys would leave
  // that device unable to decrypt.
  async getDmRecipientKeys(channelId) {
    let meta = get().channelMeta[channelId];
    const ts = dmMetaTs[channelId] || 0;
    const stale = Date.now() - ts > DM_META_TTL_MS;
    if (!meta?.members?.length || stale) {
      try {
        const ch = await api.getChannel(channelId);
        meta = { channel: ch.channel, members: ch.members || [] };
        dmMetaTs[channelId] = Date.now();
        set({ channelMeta: { ...get().channelMeta, [channelId]: meta } });
      } catch {}
    }
    let keys = collectPeerKeys(meta?.members, get().user?.id);
    if (!keys.length) {
      // No keys (empty meta or fetch failing under load) → FORCED retry
      // before degrading the DM to plaintext: a transient network failure
      // must not leave a message uncrypted in a channel that should be E2E.
      try {
        const ch = await api.getChannel(channelId);
        meta = { channel: ch.channel, members: ch.members || [] };
        dmMetaTs[channelId] = Date.now();
        set({ channelMeta: { ...get().channelMeta, [channelId]: meta } });
        keys = collectPeerKeys(meta?.members, get().user?.id);
      } catch {}
    }
    if (keys.length) dmPeerKeys[channelId] = keys;
    return keys;
  },

  // R3-4 (round 3): decrypts a message's content so a reply can be previewed
  // (E2E DMs arrive encrypted; without this the quote would show the
  // ciphertext instead of the text). If there's no usable key, it degrades
  // to a readable placeholder instead of painting base64.
  async previewMessage(msg) {
    if (!msg || msg.enc !== "e2e" || !msg.content) return msg;
    // ⚠️ Round-3 bug: history messages already arrive DECRYPTED (with the
    // `decrypted` marker), but `enc` was still "e2e" → the plaintext got
    // re-decrypted, the v1 path failed and the preview showed "🔒 mensaje
    // cifrado" instead of the real text. If it's already decrypted, it's
    // used as-is.
    if (msg.decrypted) return msg;
    // Additional safeguard: the v2 ciphertext starts with "[" and v1 is pure
    // base64. Anything else is already plaintext → don't re-decrypt.
    const c = String(msg.content).trim();
    if (!c.startsWith("[") && !/^[A-Za-z0-9+/=]+$/.test(c)) return msg;
    try {
      const keys = await get().getDmRecipientKeys(msg.channelId);
      const plain = await decryptDmMessage(msg.content, msg.nonce, keys);
      return { ...msg, content: plain, decrypted: true };
    } catch {
      return { ...msg, content: "🔒 mensaje cifrado" };
    }
  },

  async sendMessage(content, replyTo = null) {
    const channelId = get().currentChannelId;
    if (!channelId || !content.trim()) return;
    const channel = get().currentChannel;
    let body = { content: content.trim(), replyTo };
    // E2E for 1:1 DMs — R3-1: v2 seals, ONE PER DEVICE KEY of the peer
    // (before it was encrypted against the profile's single key: rotating a
    // key or switching devices left DMs undecryptable).
    if (channel?.type === "dm") {
      const keys = await get().getDmRecipientKeys(channelId);
      if (keys.length) {
        // User bug 2026-12-18: seal ALSO against my own keys (self-seal) to
        // be able to read my history messages after reloading — before they
        // only went to the recipient.
        const myKeys = collectOwnKeys(get().channelMeta[channelId]?.members, get().user?.id);
        const sealed = await encryptDmV2(content.trim(), [...keys, ...myKeys]);
        body = { content: sealed, nonce: "v2", enc: "e2e", replyTo };
      }
    }
    const { message } = await api.sendMessage(channelId, body);
    // if we just encrypted, the returned message has ciphertext; replace with plaintext for UI
    let shown = message;
    if (body.enc === "e2e") {
      shown = { ...message, content: content.trim(), decrypted: true };
    }
    appendMessageUnique(set, get, channelId, shown);
    playSound("send"); // U-1: sound confirmation of the send
  },

  // Sends 1..N files as ONE single message (optional caption), like Discord.
  // Before: one message per file and the text was only attached to the first.
  // In 1:1 DMs the caption is encrypted E2E just like sendMessage.
  async sendFiles(files, content = "") {
    const channelId = get().currentChannelId;
    if (!channelId) return;
    const list = (files || []).filter(Boolean);
    const text = content.trim();
    if (!list.length && !text) return;
    const channel = get().currentChannel;
    let storedText = text;
    let enc = null;
    let nonce = null;
    if (text && channel?.type === "dm") {
      // R3-1: same v2 format (per-device seals) as sendMessage.
      // User bug 2026-12-18: self-seal against my own keys to be able to
      // re-read my history messages after reloading.
      const keys = await get().getDmRecipientKeys(channelId);
      if (keys.length) {
        const myKeys = collectOwnKeys(get().channelMeta[channelId]?.members, get().user?.id);
        storedText = await encryptDmV2(text, [...keys, ...myKeys]);
        enc = "e2e";
        nonce = "v2";
      }
    }
    const fd = new FormData();
    fd.append("content", storedText);
    if (enc) {
      fd.append("enc", enc);
      fd.append("nonce", nonce);
    }
    for (const f of list) fd.append("files", f);
    const { message } = await api.post(`/channels/${channelId}/messages`, fd);
    // If we just encrypted, the response carries ciphertext: show the text
    const shown = enc === "e2e" ? { ...message, content: text, decrypted: true } : message;
    appendMessageUnique(set, get, channelId, shown);
    return shown;
  },

  // Compatibility: sendFile(one single file) → sendFiles
  async sendFile(file, content = "") {
    return get().sendFiles([file], content);
  },

  async editMessage(id, content) {
    const { message } = await api.editMessage(id, content);
    patchMessage(set, get, message.channelId, message);
  },

  async deleteMessage(id) {
    await api.deleteMessage(id);
    const channelId = get().currentChannelId;
    set({
      messages: {
        ...get().messages,
        [channelId]: (get().messages[channelId] || []).filter((m) => m.id !== id),
      },
    });
  },

  async react(messageId, emoji) {
    await api.react(messageId, emoji);
  },

  async pinMessage(id) {
    const r = await api.pin(id); // { pinned: bool } — toggle
    // B1 (QA 2026-12-18): immediate reflection of the new state in the
    // history and in the pins cache (the socket's message:update —now with
    // the COMPLETE payload {message:{…}}— will reconfirm it for everyone).
    const channelId = get().currentChannelId;
    const msgs = get().messages;
    const list = msgs[channelId] || [];
    const m = list.find((x) => x.id === id);
    if (!m) return;
    const updated = { ...m, pinned: !!r.pinned };
    set({ messages: { ...msgs, [channelId]: list.map((x) => (x.id === id ? updated : x)) } });
    const pins = get().pins;
    const pl = pins[channelId] || [];
    const exists = pl.some((x) => x.id === id);
    if (updated.pinned && !exists) set({ pins: { ...pins, [channelId]: [updated, ...pl] } });
    else if (!updated.pinned && exists)
      set({ pins: { ...pins, [channelId]: pl.filter((x) => x.id !== id) } });
  },

  // B1 (QA 2026-12-18): loads a channel's pins (📌 panel).
  async loadPins(channelId) {
    try {
      const { messages } = await api.pins(channelId);
      let list = messages || [];
      // DM pins arrive encrypted at rest → they are decrypted with the
      // channel context (same as the history in selectChannel).
      const meta = get().channelMeta[channelId];
      const ch =
        meta?.channel ||
        get().dmChannels.find((c) => c.id === channelId) ||
        (get().serverDetail?.channels || []).find((c) => c.id === channelId);
      if (ch) list = await Promise.all(list.map((m) => decryptMessage(m, ch, meta?.members)));
      set({ pins: { ...get().pins, [channelId]: list } });
    } catch {}
  },

  // B1: jumps to a pinned message from the panel (switches channel if
  // needed, scrolls to it and highlights it for a moment).
  async jumpToMessage(channelId, messageId) {
    if (get().currentChannelId !== channelId) await get().selectChannel(channelId);
    const el = document.getElementById(`msg-${messageId}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.add("flash-highlight");
      setTimeout(() => el.classList.remove("flash-highlight"), 1600);
    }
  },

  // ================= SOCKET WIRING =================
  wireSocket(socket) {
    if (!socket || socket.__wired) return;
    socket.__wired = true;

    const setRoster = (channelId, arr) =>
      set({ voiceRoster: { ...get().voiceRoster, [channelId]: arr } });
    const addToRoster = (channelId, userId) => {
      const cur = get().voiceRoster[channelId] || [];
      if (!cur.includes(userId)) setRoster(channelId, [...cur, userId]);
    };
    const removeFromRoster = (channelId, userId) => {
      const cur = get().voiceRoster[channelId] || [];
      setRoster(channelId, cur.filter((u) => u !== userId));
    };

    socket.on("connect", () => {
      // re-subscribe current channel
      const cid = get().currentChannelId;
      if (cid) socket.emit("channel:subscribe", [cid]);
    });

    socket.on("presence:update", ({ online }) => set({ onlineUsers: online }));

    socket.on("user:updated", ({ userId, status, customStatus }) => {
      // lightweight: could update member lists
    });

    socket.on("typing", ({ channelId, userId, isTyping }) => {
      const typing = { ...get().typing };
      typing[channelId] ||= {};
      if (isTyping) typing[channelId][userId] = Date.now();
      else delete typing[channelId][userId];
      set({ typing });
    });

    // ---- Real-time channel CRUD (emitted by the server to all members
    // when someone creates/renames/deletes a channel) ----
    socket.on("channel:create", ({ channel }) => {
      const detail = get().serverDetail;
      if (!detail || !channel || channel.serverId !== detail.server.id) return;
      // idempotent: whoever created it already added it locally
      if (detail.channels.some((c) => c.id === channel.id)) return;
      set({ serverDetail: { ...detail, channels: [...detail.channels, channel] } });
    });

    socket.on("channel:update", ({ channel }) => {
      if (!channel) return;
      const detail = get().serverDetail;
      if (detail && channel.serverId === detail.server.id) {
        set({
          serverDetail: {
            ...detail,
            channels: detail.channels.map((c) => (c.id === channel.id ? { ...c, ...channel } : c)),
          },
        });
      }
      if (get().dmChannels.some((c) => c.id === channel.id)) {
        set({ dmChannels: get().dmChannels.map((c) => (c.id === channel.id ? { ...c, ...channel } : c)) });
      }
      if (get().currentChannelId === channel.id && get().currentChannel) {
        set({ currentChannel: { ...get().currentChannel, ...channel } });
      }
    });

    socket.on("channel:delete", ({ channelId }) => {
      const detail = get().serverDetail;
      if (detail) {
        set({ serverDetail: { ...detail, channels: detail.channels.filter((c) => c.id !== channelId) } });
      }
      set({ dmChannels: get().dmChannels.filter((c) => c.id !== channelId) });
      if (get().currentChannelId === channelId) {
        set({ currentChannelId: null, currentChannel: null });
      }
      // Was in a voice channel that was just deleted → disconnect
      if (get().voiceChannelId === channelId) {
        try { voiceManager.leave(); } catch {}
        set({ voiceChannelId: null });
      }
    });

    // ---- R2 (round 2): real-time lifecycle ----
    // channel:added — new DM/group-dm that includes me: appears instantly
    // without reloading (the server only emits it to its members).
    socket.on("channel:added", ({ channel }) => {
      if (!channel || channel.serverId !== null) return;
      if (get().dmChannels.find((c) => c.id === channel.id)) return;
      set({ dmChannels: [...get().dmChannels, channel] });
    });

    // channel:removed — I left the DM/group or was removed from it.
    socket.on("channel:removed", ({ channelId }) => {
      if (!channelId) return;
      const detail = get().serverDetail;
      if (detail) {
        set({ serverDetail: { ...detail, channels: detail.channels.filter((c) => c.id !== channelId) } });
      }
      set({ dmChannels: get().dmChannels.filter((c) => c.id !== channelId) });
      const meta = { ...get().channelMeta };
      delete meta[channelId];
      set({ channelMeta: meta });
      if (get().currentChannelId === channelId) {
        set({ currentChannelId: null, currentChannel: null });
      }
      if (get().voiceChannelId === channelId) {
        try { voiceManager.leave(); } catch {}
        set({ voiceChannelId: null });
      }
    });

    // server:deleted — the server no longer exists (someone deleted it).
    socket.on("server:deleted", ({ serverId }) => {
      if (!serverId) return;
      set({ servers: get().servers.filter((s) => s.id !== serverId) });
      const detail = get().serverDetail;
      if (detail && detail.server.id === serverId) {
        const rest = get().dmChannels;
        set({
          currentServerId: null, currentChannelId: null, currentChannel: null,
          serverDetail: null,
          voiceChannelId: null,
        });
        try { voiceManager.leave(); } catch {}
        if (rest.length) get().selectChannel(rest[0].id);
      }
      if (get().currentServerId === serverId) {
        set({ currentServerId: null, currentChannelId: null, currentChannel: null, serverDetail: null });
      }
    });

    // server:ownership — ownership was transferred (I refresh the detail).
    socket.on("server:ownership", async ({ serverId, ownerId }) => {
      const detail = get().serverDetail;
      if (detail && detail.server.id === serverId) {
        set({ serverDetail: { ...detail, server: { ...detail.server, ownerId } } });
      }
      if (serverId === get().currentServerId) {
        try {
          const fresh = await api.getServer(serverId);
          if (fresh?.server) set({ serverDetail: fresh });
        } catch {}
      }
    });

    // member-kicked / member-banned — someone left the server (or was
    // kicked/banned): remove their row from the local member list.
    const removeMemberLocal = ({ serverId, userId }) => {
      if (!serverId || !userId) return;
      const all = get().members;
      const list = all[serverId];
      if (!list) return;
      set({ members: { ...all, [serverId]: list.filter((m) => m.userId !== userId) } });
      const detail = get().serverDetail;
      if (detail && detail.server.id === serverId && detail.server.ownerId === userId) {
        set({ serverDetail: { ...detail, isOwner: false } });
      }
    };
    socket.on("member-kicked", removeMemberLocal);
    socket.on("member-banned", removeMemberLocal);

    // channel:overwrites — a channel's permissions changed: reload the detail
    // to re-filter channels hidden by deny VIEW_CHANNEL.
    socket.on("channel:overwrites", async ({ channelId, serverId }) => {
      if (!serverId) return;
      const detail = get().serverDetail;
      if (detail && detail.server.id === serverId) {
        try {
          const fresh = await api.getServer(serverId);
          if (fresh?.server) set({ serverDetail: fresh });
        } catch {}
      }
    });

    socket.on("message:new", async ({ message }) => {
      const channelId = message.channelId;
      const channel = get().currentChannel;
      const meta = get().channelMeta[channelId];
      const decrypted = await decryptMessage(message, channel || meta?.channel, meta?.members);
      const msgs = get().messages;
      // avoid duplicates
      if ((msgs[channelId] || []).some((m) => m.id === decrypted.id)) return;
      set({ messages: { ...msgs, [channelId]: [...(msgs[channelId] || []), decrypted] } });
      // U-1: sound when receiving someone else's message (mention → different tone).
      // The sender receives their own message:new; their sound is "send" when sending.
      if (decrypted.contentType !== "system" && decrypted.authorId !== get().user?.id) {
        const myName = get().user?.username;
        const mentioned = !!myName && String(decrypted.content || "").includes(`@${myName}`);
        playSound(mentioned ? "mention" : "receive");
      }
    });

    socket.on("message:update", ({ message }) => {
      // B1 (QA 2026-12-18): defensive guard — a payload without a complete
      // `message` (e.g. the old partial pin format) can no longer throw a
      // TypeError when reading p.channelId.
      if (!message || message.id == null || message.channelId == null) return;
      patchMessage(set, get, message.channelId, message);
      // B1: keeps the pinned cache in sync (live pin/unpin).
      // async: DM pins are E2E and are stored already decrypted.
      (async () => {
        try {
          const meta = get().channelMeta[message.channelId];
          const ch =
            get().currentChannel?.id === message.channelId
              ? get().currentChannel
              : meta?.channel ||
                get().dmChannels.find((c) => c.id === message.channelId) ||
                (get().serverDetail?.channels || []).find((c) => c.id === message.channelId);
          const full = ch ? await decryptMessage(message, ch, meta?.members) : message;
          const pins = get().pins;
          const list = pins[message.channelId] || [];
          const exists = list.some((m) => m.id === message.id);
          if (full.pinned && !exists) {
            set({ pins: { ...pins, [message.channelId]: [full, ...list] } });
          } else if (!full.pinned && exists) {
            set({ pins: { ...pins, [message.channelId]: list.filter((m) => m.id !== message.id) } });
          }
        } catch {}
      })();
    });

    socket.on("message:delete", ({ id, channelId }) => {
      const msgs = get().messages;
      if (!msgs[channelId]) return;
      set({ messages: { ...msgs, [channelId]: msgs[channelId].filter((m) => m.id !== id) } });
    });

    socket.on("message:reaction", ({ messageId, channelId, reactions }) => {
      const msgs = get().messages;
      if (!msgs[channelId]) return;
      set({
        messages: {
          ...msgs,
          [channelId]: msgs[channelId].map((m) => (m.id === messageId ? { ...m, reactions } : m)),
        },
      });
    });

    // ---- voice ----
    socket.on("voice:peers", ({ channelId, peers }) => {
      // joiner learns existing peers (now they come as {id,username,…});
      // the roster is stored with numeric ids.
      const me = get().user?.id;
      const ids = (peers || []).map((p) => (typeof p === "object" ? p.id : p));
      const roster = Array.from(new Set([...ids, ...(me ? [me] : [])]));
      setRoster(channelId, roster);
      window.dispatchEvent(new CustomEvent("voice:peers", { detail: { channelId, peers } }));
    });
    socket.on("voice:peer-joined", ({ userId, channelId, user }) => {
      addToRoster(channelId, userId);
      if (userId !== get().user?.id) playSound("join"); // U-1
      window.dispatchEvent(new CustomEvent("voice:peer-joined", { detail: { userId, channelId, user } }));
    });
    socket.on("voice:peer-left", ({ userId, channelId }) => {
      removeFromRoster(channelId, userId);
      // U-2 (2026-12-18): your own exit no longer sounds — since the U-2 fix
      // the server sends YOU your own peer-left (to clean your roster) and
      // the "someone left" effect must not sound when it's you.
      if (userId !== get().user?.id) playSound("leave"); // U-1
      window.dispatchEvent(new CustomEvent("voice:peer-left", { detail: { userId, channelId } }));
    });
    socket.on("voice:signal", ({ from, data }) => {
      window.dispatchEvent(new CustomEvent("voice:signal", { detail: { from, data } }));
    });
    socket.on("voice:media-state", ({ userId, media }) => {
      window.dispatchEvent(new CustomEvent("voice:media-state", { detail: { userId, media } }));
    });
    // Initial state of the channel (each one's names + camera/screen)
    socket.on("voice:state", (payload) => {
      window.dispatchEvent(new CustomEvent("voice:state", { detail: payload }));
    });

    // ---- servers: you were added directly (1 click from Friends) ----
    socket.on("server:added", ({ server, addedBy }) => {
      if (server && !get().servers.find((s) => s.id === server.id)) {
        set({ servers: [...get().servers, server] });
        get().setToast(translate(get().lang, "addedToSrvToast", {
          by: addedBy || translate(get().lang, "someone"),
          name: server.name,
        }));
      }
    });

    // ---- friends (real-time notifications) ----
    socket.on("friend:request", ({ from }) => {
      get().setToast(translate(get().lang, "friendReqToast", {
        by: from?.username || translate(get().lang, "someone"),
      }));
      // R3-9: the 👥 icon badge grows instantly, without opening Friends.
      set({ pendingFriendRequests: get().pendingFriendRequests + 1 });
    });
    socket.on("friend:accepted", ({ by }) => {
      get().setToast(translate(get().lang, "friendAccToast", {
        by: by?.username || translate(get().lang, "someone"),
      }));
      // R3-5/R3-9: the new friendship creates the DM (channel:added arrives
      // separately); we re-sync the pending badge.
      get().refreshPendingRequests();
    });
    socket.on("friend:request-canceled", () => {
      get().refreshPendingRequests();
    });
  },
}));

// Debug/testing hook: lets you inspect the store state from browser tests
// (Playwright) and the console. Harmless in production.
if (typeof window !== "undefined") window.__disclone = useStore;

async function patchMessage(set, get, channelId, message) {
  const msgs = get().messages;
  if (!msgs[channelId]) return;
  let m = message;
  // B1 (QA 2026-12-18): pinning/editing an E2E DM message emitted
  // message:update with the content ENCRYPTED at rest; the patch overwrote
  // the history and the message started showing as ciphertext. If the channel
  // is a DM, it is decrypted before patching (decryptMessage is a no-op outside DMs).
  try {
    if (m.enc === "e2e" && m.content) {
      const meta = get().channelMeta[channelId];
      const ch =
        get().currentChannel?.id === channelId ? get().currentChannel : meta?.channel;
      if (ch) m = await decryptMessage(m, ch, meta?.members);
    }
  } catch {}
  set({
    messages: {
      ...msgs,
      [channelId]: msgs[channelId].map((x) => (x.id === m.id ? { ...x, ...m } : x)),
    },
  });
}

export default useStore;