import { create } from "zustand";
import api, { getTokens, setTokens, clearTokens, setStoredUser, getStoredUser, ensureFreshToken, refreshAccessToken } from "../lib/api.js";
import { connectSocket, getSocket, disconnectSocket, reconnectSocketWithToken } from "../lib/socket.js";
import { ensureDeviceKey, encryptDmV2, decryptDmMessage, resetDeviceKeyCache, getDeviceId } from "../lib/e2e.js";
import { playSound } from "../lib/sounds.js";
import voiceManager from "../lib/voice.js";
import { detectLang, persistLang, translate } from "../lib/i18n.js";

// cache of DM peer public keys: channelId -> [publicKeyB64, ...]
// R3-1 (ronda 3): ya no es UNA clave sino el conjunto de claves conocidas de
// los miembros del DM (una por dispositivo + la principal del perfil). Los
// sellos v2 se cifran contra TODAS; el descifrado v1 histórico prueba todas.
const dmPeerKeys = {};
// R3-1: timestamp del último fetch de meta por canal DM — permite re-coger
// claves nuevas si el peer registró otro dispositivo hace un momento.
const dmMetaTs = {};
const DM_META_TTL_MS = 30_000;

// R3-10 (ronda 3): persistir la última vista (servidor+canal, o DM) para que
// al recargar la app el usuario vuelva DONDE estaba, en vez de saltar siempre
// al primer servidor/canal (la UI "reiniciaba" la vista en cada carga).
const VIEW_KEY = "disclone:ui:view";
function saveView(view) {
  try { localStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch {}
}
function readView() {
  try { return JSON.parse(localStorage.getItem(VIEW_KEY) || "null"); } catch { return null; }
}

// Reúne todas las claves públicas conocidas de la lista de miembros de un DM
// (R3-1). `excludeUserId` permite quedárse solo las del peer (al cifrar).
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

// Inverso de collectPeerKeys: SOLO las claves del usuario indicado (las
// mías). Bug usuario 2026-12-18: los MD se sellaban sólo contra las claves
// del destinatario → al recargar, el emisor no podía descifrar sus propios
// mensajes ("🔒 [no se pudo descifrar]"). Al enviar, además de las claves
// del peer se sella UNA COPIA contra mis propias claves públicas, de modo
// que mis mensajes del historial quedan legibles para mí en cualquier
// dispositivo (ECDH(miPriv, miPub) es reproducible sólo con mi clave).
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

// Añade un mensaje al historial de un canal EVITANDO duplicados. El emisor
// recibe su propio `message:new` por socket, que puede llegar ANTES de la
// respuesta HTTP del POST → sin esta comprobación el mensaje aparecía DOS
// veces hasta recargar la página (bug reportado por el usuario, UX 2026-12).
function appendMessageUnique(set, get, channelId, msg) {
  const msgs = get().messages;
  const list = msgs[channelId] || [];
  const i = list.findIndex((m) => m.id === msg.id);
  if (i >= 0) {
    // R3-1 (ronda 3): el eco v2 del emisor llega por socket ANTES de la
    // respuesta HTTP y NO es descifrable por el propio emisor (el sello se
    // cifra contra las claves del DESTINATARIO; ECDH(A_priv, A_pub) ≠ el
    // secreto del DM). El socket añade entonces el marcador "🔒"; cuando la
    // respuesta HTTP trae la versión en claro, la REEMPLAZA en vez de
    // descartarla como duplicada.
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
  // R3-1: claves del canal (todas las de los miembros, por dispositivo).
  let peerKeys = dmPeerKeys[channel?.id] || [];
  if (!peerKeys.length && members) {
    peerKeys = collectPeerKeys(members);
    if (peerKeys.length && channel?.id) dmPeerKeys[channel.id] = peerKeys;
  }
  // v2 (sellos JSON): el descifrado usa la clave pública del EMISOR incrustada
  // en cada sello → funciona aunque las claves cacheadas estén obsoletas.
  const isV2 = String(msg.content).trim().startsWith("[");
  // v1 histórico: necesita la nonce (iv) y al menos una clave del emisor.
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
  // U-10 (ronda 4): i18n. El idioma por defecto se detecta del navegador
  // (navigator.language); la elección del usuario se persiste y la UI entera
  // se re-renderiza al cambiarla (los componentes usan el hook useT()).
  lang: detectLang(),
  setLang: (l) => {
    const lang = l === "en" ? "en" : "es";
    persistLang(lang);
    set({ lang });
    // B10 (QA 2026-12-18): el atributo lang del <html> era SIEMPRE «es»
    // (index.html estático) → los lectores de pantalla leían la UI inglesa
    // con voz española. Se sincroniza en cada cambio de idioma (y en el
    // arranque, vía bootstrap()).
    try { document.documentElement.lang = lang; } catch {}
  },
  // R3-3 (ronda 3): drawers móviles (<768px). La barra lateral y la lista de
  // miembros se superponen al chat en vez de comprimirlo (antes el layout
  // desbordaba horizontalmente: 562px de contenido en un viewport de 390px).
  mobileSidebarOpen: false,
  mobileMembersOpen: false,
  toggleMobileSidebar: () => set((s) => ({ mobileSidebarOpen: !s.mobileSidebarOpen, mobileMembersOpen: false })),
  toggleMobileMembers: () => set((s) => ({ mobileMembersOpen: !s.mobileMembersOpen, mobileSidebarOpen: false })),
  closeMobileDrawers: () => set({ mobileSidebarOpen: false, mobileMembersOpen: false }),
  // R3-9 (ronda 3): solicitudes de amistad ENTRANTES pendientes — alimenta el
  // badge de la barra lateral (icono 👥) para no enterarse solo abriendo Amigos.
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
  // B1 (QA 2026-12-18): caché de mensajes fijados por canal (GET
  // /channels/:id/pins + sincronización vía message:update). Antes el
  // endpoint existía pero la UI nunca lo usaba ni marcaba 📌 los mensajes.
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
    // B10 (QA 2026-12-18): sincronizar <html lang> con el idioma activo ya
    // en el arranque (index.html lleva lang="es" estático).
    try { document.documentElement.lang = get().lang; } catch {}
    // Captura invites tipo /join/CODE abiertos en otra pestaña/dispositivo:
    // tras identificar al usuario se une automáticamente al servidor.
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
    // Migración de la clave corrupta antigua: access y refresh compartían el
    // mismo slot de localStorage y el refresh token pisó al access. Tras el
    // fix, el valor legacy se mueve a la clave de refresh — pero el access
    // quedó vacío. Si hay refresh + usuario guardado SIN access, intentamos
    // renovarlo aquí para que el usuario NO pierda la sesión al actualizar.
    if (!access && stored && getTokens().refresh) {
      try { access = await refreshAccessToken(); } catch {}
    }
    if (access && stored) {
      set({ user: stored, authLoading: false });
      // Renovación SIEMPRE al arrancar (antes solo si tokenExpiringSoon lo
      // detectaba, y con el reloj del dispositivo desincronizado la
      // comprobación fallaba en silencio → ráfaga de 401 en la carga
      // inicial). Un refresh por arranque es barato y la ventana de gracia
      // multi-pestaña evita rotaciones en paralelo.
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
        // Sesión existente restaurada: asegura que la DB tenga la clave E2E
        // del navegador (no la generada por el servidor al registrarse).
        get().syncDeviceKey(user);
      } catch (e) {
        if (e?.status === 401) {
          // El refresh también falló: la sesión caducó de verdad.
          // Limpia el estado y vuelve a la pantalla de login.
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

  // Si hay un invite pendiente (/join/CODE), únete sin pedir nada más.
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
    // B5 (QA 2026-12-18): el registro TAMBIÉN debe honrar un /join/CODE
    // pendiente — antes solo login() llamaba a maybeAutoJoin(), así que el
    // usuario que se registraba desde un invite-link entraba a la app SIN
    // unirse al servidor (el código sí se capturaba en sessionStorage).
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
    // Deja al servidor con la clave E2E real de este dispositivo (ver
    // syncDeviceKey): sin esto los MD nunca podían descifrarse.
    await get().syncDeviceKey(data.user);
    await get().maybeAutoJoin();
    return data.user;
  },

  afterAuth() {
    const socket = connectSocket();
    get().loadInitial();
    get().wireSocket(socket);
    // R3-9: el badge de solicitudes entrantes arranca sincronizado.
    get().refreshPendingRequests();
  },

  // Sincroniza la clave pública E2E del dispositivo con el servidor.
  // ⚠️ Bug UX 2026-12: ensureDeviceKey() genera un par X25519 en el navegador
  // pero SOLO register() lo subía al servidor. Un usuario con una clave
  // distinta en la DB (p.ej. registrada por API, donde el servidor genera una
  // clave libsodium en base64url) cifraba sus MD con una clave que el peer no
  // podía emparejar: los secretos ECDH difieren → "🔒 [no se pudo descifrar]"
  // en TODOS los MD. Ahora cada login/arranque autenticado deja al servidor
  // con la clave REAL de este dispositivo.
  async syncDeviceKey(knownUser) {
    try {
      const pub = await ensureDeviceKey();
      if (!pub) return;
      // R3-1 (ronda 3): se envía SIEMPRE con el deviceId de este dispositivo
      // (antes solo se subía si difería de users.public_key). El servidor hace
      // upsert en user_device_keys: cada dispositivo registra/renueva SU clave
      // y rotar una no rompe la recepción en las demás. El parámetro
      // knownUser se conserva por compatibilidad de firma.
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

  // ================= ELIMINAR CUENTA =================
  // Borra la cuenta del servidor (exige contraseña) y limpia TODO el estado
  // local: voz, socket, tokens, claves E2E del dispositivo y datos cacheados.
  async deleteAccount(password) {
    await api.deleteMe(password);
    // 1) Salir de voz y cortar el socket (el servidor ya desconectó los sockets)
    try { voiceManager.leave(); } catch {}
    disconnectSocket();
    // 2) Tokens, usuario y claves E2E de este dispositivo
    clearTokens();
    resetDeviceKeyCache();
    // 3) Estado completo → la app vuelve a la pantalla de login en limpio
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
      // defensivo: nunca dejar undefined en el estado (rompe los .map de la UI)
      const servers = srv?.servers || [];
      const channels = dms?.channels || [];
      set({ servers, dmChannels: channels });
      // R3-10 (ronda 3): restaurar la ÚLTIMA vista (servidor+canal o DM) en
      // vez de autoseleccionar siempre el primero. Si no hay vista guardada o
      // ya no existe (canal/servidor borrado), cae al comportamiento anterior.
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
    get().loadPins(channelId); // B1 (QA): precarga fijados del canal (no bloquea)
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
      // En DMs el meta aporta las claves públicas de los miembros para ECDH
      // (R3-1: una por dispositivo). Se refresca SIEMPRE — una clave en caché
      // puede quedar obsoleta (el peer rotó clave o entró desde otro
      // dispositivo) y romper el descifrado.
      const isDmChannel = channel?.type === "dm" || channel?.type === "group_dm";
      if (!meta || !meta.channel || isDmChannel) {
        try {
          const ch = await api.getChannel(channelId);
          meta = { channel: ch.channel, members: ch.members || [] };
          dmMetaTs[channelId] = Date.now(); // la contabilidad de frescura vive en UN solo sitio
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

  // U-9 (ronda 4): el dueño puede eliminar el servidor entero. El backend
  // (DELETE /servers/:id) exige MANAGE_SERVER/owner, borra en cascade
  // (canales, mensajes, miembros, roles) y emite server:deleted a todos —
  // el handler del socket ya limpia el estado local de todos los clientes.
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
      // idempotente: el broadcast channel:create puede llegarnos también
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
    // Estaba en un canal de voz que se ha borrado → fuera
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
  // R3-1 (ronda 3): todas las claves públicas del destinatario de un DM (una
  // por dispositivo + la principal del perfil). Si el meta del canal no está
  // en caché, se pide (GET /channels/:id trae members con publicKeys).
  // Además, si el meta tiene MÁS de DM_META_TTL_MS, se re-fetcha: el peer
  // puede haber registrado un dispositivo nuevo entretanto y sellar sólo con
  // claves viejas dejaría a ese dispositivo sin poder descifrar.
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
      // Sin claves (meta vacío o fetch fallido bajo carga) → reintento FORZADO
      // antes de degradar el DM a texto plano: un fallo transitorio de red no
      // debe dejar un mensaje sin cifrar en un canal que debería ser E2E.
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

  // R3-4 (ronda 3): descifra el contenido de un mensaje para poder previsualizar
  // un reply (los DMs E2E llegan cifrados; sin esto la cita mostraría el
  // ciphertext en vez del texto). Si no hay clave utilizable, se degrada a un
  // marcador legible en vez de pintar base64.
  async previewMessage(msg) {
    if (!msg || msg.enc !== "e2e" || !msg.content) return msg;
    // ⚠️ BUG ronda-3: los mensajes del histórico ya llegan DESCIFRADO (con el
    // marcador `decrypted`), pero `enc` seguía siendo "e2e" → se re-descifraba
    // el texto claro, la ruta v1 fallaba y el preview mostraba "🔒 mensaje
    // cifrado" en vez del texto real. Si ya está descifrado, se usa tal cual.
    if (msg.decrypted) return msg;
    // Salvaguarda adicional: el ciphertext v2 empieza por "[" y el v1 es
    // base64 puro. Cualquier otra cosa ya es texto claro → no re-descifrar.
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
    // E2E for 1:1 DMs — R3-1: sellos v2, UNO POR CLAVE DE DISPOSITIVO del
    // peer (antes se cifraba contra la única clave del perfil: rotar clave o
    // cambiar de dispositivo dejaba los MD indescifrables).
    if (channel?.type === "dm") {
      const keys = await get().getDmRecipientKeys(channelId);
      if (keys.length) {
        // Bug usuario 2026-12-18: sellar TAMBIÉN contra mis propias claves
        // (auto-sello) para poder leer mis mensajes del historial tras
        // recargar — antes sólo iban para el destinatario.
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
    playSound("send"); // U-1: confirmación sonora del envío
  },

  // Envía 1..N archivos como UN solo mensaje (caption opcional), como Discord.
  // Antes: un mensaje por archivo y el texto solo se adjuntaba al primero.
  // En MD 1:1 el caption se cifra E2E igual que sendMessage.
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
      // R3-1: mismo formato v2 (sellos por dispositivo) que sendMessage.
      // Bug usuario 2026-12-18: auto-sello contra mis claves para poder
      // releer mis mensajes del historial tras recargar.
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
    // Si acabamos de cifrar, la respuesta trae ciphertext: mostramos el texto
    const shown = enc === "e2e" ? { ...message, content: text, decrypted: true } : message;
    appendMessageUnique(set, get, channelId, shown);
    return shown;
  },

  // Compatibilidad: sendFile(un solo archivo) → sendFiles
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
    // B1 (QA 2026-12-18): reflejo inmediato del nuevo estado en el histórico
    // y en la caché de fijados (el message:update del socket —ahora con el
    // payload COMPLETO {message:{…}}— lo reconfirmará para todos).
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

  // B1 (QA 2026-12-18): carga los fijados de un canal (panel 📌).
  async loadPins(channelId) {
    try {
      const { messages } = await api.pins(channelId);
      let list = messages || [];
      // Los pins de DM llegan cifrados en reposo → se descifran con el
      // contexto del canal (igual que el histórico en selectChannel).
      const meta = get().channelMeta[channelId];
      const ch =
        meta?.channel ||
        get().dmChannels.find((c) => c.id === channelId) ||
        (get().serverDetail?.channels || []).find((c) => c.id === channelId);
      if (ch) list = await Promise.all(list.map((m) => decryptMessage(m, ch, meta?.members)));
      set({ pins: { ...get().pins, [channelId]: list } });
    } catch {}
  },

  // B1: salta a un mensaje fijado desde el panel (cambia de canal si hace
  // falta, hace scroll hasta él y lo ilumina un instante).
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

    // ---- CRUD de canales en tiempo real (lo emite el servidor a todos los
    // miembros cuando alguien crea/renombra/borra un canal) ----
    socket.on("channel:create", ({ channel }) => {
      const detail = get().serverDetail;
      if (!detail || !channel || channel.serverId !== detail.server.id) return;
      // idempotente: quien lo creó ya lo añadió localmente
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
      // Estaba en un canal de voz que acaban de borrar → se desconecta
      if (get().voiceChannelId === channelId) {
        try { voiceManager.leave(); } catch {}
        set({ voiceChannelId: null });
      }
    });

    // ---- R2 (ronda 2): ciclo de vida en tiempo real ----
    // channel:added — DM/group-dm nuevo que me incluyen: aparece al instante
    // sin recargar (el servidor solo lo emite a sus miembros).
    socket.on("channel:added", ({ channel }) => {
      if (!channel || channel.serverId !== null) return;
      if (get().dmChannels.find((c) => c.id === channel.id)) return;
      set({ dmChannels: [...get().dmChannels, channel] });
    });

    // channel:removed — salí del DM/grupo o me quitaron de él.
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

    // server:deleted — el servidor ya no existe (lo borró alguien).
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

    // server:ownership — transfirieron la propiedad (refresco el detalle).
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

    // member-kicked / member-banned — alguien salió del servidor (o lo
    // expulsaron/banearon): quito su fila de la lista de miembros local.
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

    // channel:overwrites — cambiaron permisos de un canal: recargo el detalle
    // para re-filtrar canales ocultos por deny VIEW_CHANNEL.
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
      // U-1: sonido al recibir mensaje ajeno (mención → tono distinto).
      // El emisor recibe su propio message:new; su sonido es "send" al enviar.
      if (decrypted.contentType !== "system" && decrypted.authorId !== get().user?.id) {
        const myName = get().user?.username;
        const mentioned = !!myName && String(decrypted.content || "").includes(`@${myName}`);
        playSound(mentioned ? "mention" : "receive");
      }
    });

    socket.on("message:update", ({ message }) => {
      // B1 (QA 2026-12-18): guarda defensiva — un payload sin `message`
      // completo (p. ej. el formato parcial viejo del pin) ya no puede
      // lanzar TypeError al leer p.channelId.
      if (!message || message.id == null || message.channelId == null) return;
      patchMessage(set, get, message.channelId, message);
      // B1: mantiene sincronizada la caché de fijados (pin/unpin en vivo).
      // async: los pins de DM son E2E y se guardan ya descifrados.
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
      // joiner learns existing peers (ahora vienen como {id,username,…});
      // el roster se guarda con ids numéricos.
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
      // U-2 (2026-12-18): tu propia salida ya no suena — desde el fix U-2 el
      // servidor te manda TU peer-left (para limpiar tu roster) y no debe
      // sonar el efecto de "alguien se ha ido" cuando eres tú.
      if (userId !== get().user?.id) playSound("leave"); // U-1
      window.dispatchEvent(new CustomEvent("voice:peer-left", { detail: { userId, channelId } }));
    });
    socket.on("voice:signal", ({ from, data }) => {
      window.dispatchEvent(new CustomEvent("voice:signal", { detail: { from, data } }));
    });
    socket.on("voice:media-state", ({ userId, media }) => {
      window.dispatchEvent(new CustomEvent("voice:media-state", { detail: { userId, media } }));
    });
    // Estado inicial del canal (nombres + cámara/pantalla de cada uno)
    socket.on("voice:state", (payload) => {
      window.dispatchEvent(new CustomEvent("voice:state", { detail: payload }));
    });

    // ---- servidores: te añadieron directamente (1 clic desde Amigos) ----
    socket.on("server:added", ({ server, addedBy }) => {
      if (server && !get().servers.find((s) => s.id === server.id)) {
        set({ servers: [...get().servers, server] });
        get().setToast(translate(get().lang, "addedToSrvToast", {
          by: addedBy || translate(get().lang, "someone"),
          name: server.name,
        }));
      }
    });

    // ---- amigos (notificaciones en tiempo real) ----
    socket.on("friend:request", ({ from }) => {
      get().setToast(translate(get().lang, "friendReqToast", {
        by: from?.username || translate(get().lang, "someone"),
      }));
      // R3-9: el badge del icono 👥 crece al instante, sin abrir Amigos.
      set({ pendingFriendRequests: get().pendingFriendRequests + 1 });
    });
    socket.on("friend:accepted", ({ by }) => {
      get().setToast(translate(get().lang, "friendAccToast", {
        by: by?.username || translate(get().lang, "someone"),
      }));
      // R3-5/R3-9: la amistad nueva crea el DM (channel:added llega aparte);
      // resincronizamos el badge de pendientes.
      get().refreshPendingRequests();
    });
    socket.on("friend:request-canceled", () => {
      get().refreshPendingRequests();
    });
  },
}));

// Hook de depuración/pruebas: permite inspeccionar el estado del store desde
// las pruebas de navegador (Playwright) y la consola. Inofensivo en producción.
if (typeof window !== "undefined") window.__disclone = useStore;

async function patchMessage(set, get, channelId, message) {
  const msgs = get().messages;
  if (!msgs[channelId]) return;
  let m = message;
  // B1 (QA 2026-12-18): fijar/editar un mensaje E2E de DM emitía
  // message:update con el contenido CIFRADO en reposo; el patch pisaba el
  // histórico y el mensaje pasaba a verse como ciphertext. Si el canal es un
  // DM, se descifra antes de parchear (decryptMessage es no-op fuera de DM).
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