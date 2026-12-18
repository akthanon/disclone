import React from "react";
import useStore from "../../store/store.js";
import useT from "../../lib/useT.js";
import { translate } from "../../lib/i18n.js";
import MessageList from "./MessageList.jsx";
import MessageInput from "./MessageInput.jsx";

export default function ChatArea() {
  const currentChannel = useStore((s) => s.currentChannel);
  const currentChannelId = useStore((s) => s.currentChannelId);
  const typing = useStore((s) => s.typing);
  const members = useStore((s) => s.members);
  const currentServerId = useStore((s) => s.currentServerId);
  const channelMeta = useStore((s) => s.channelMeta);
  const user = useStore((s) => s.user);
  // B1 (QA 2026-12-18): contador de fijados del canal actual (badge del 📌).
  const pins = useStore((s) => (currentChannelId ? s.pins[currentChannelId] : null));
  const pinCount = (pins || []).length;
  // R3-3 (ronda 3): botones de drawers móviles (☰ sidebar / 👥 miembros),
  // ocultos en escritorio vía CSS (.mobile-only). ⚠️ Hooks SIEMPRE antes
  // del early-return de abajo (Rules of Hooks).
  const toggleMobileSidebar = useStore((s) => s.toggleMobileSidebar);
  const toggleMobileMembers = useStore((s) => s.toggleMobileMembers);
  const t = useT();

  if (!currentChannel || !currentChannelId) {
    return (
      <div className="empty-state">
        <div style={{ fontSize: 48 }}>💬</div>
        <div>{t("Selecciona un canal o conversa por MD para empezar")}</div>
      </div>
    );
  }

  const isDm = currentChannel.type === "dm" || currentChannel.type === "group_dm";
  const title = isDm ? dmTitle(currentChannel) : currentChannel.name;

  // typing indicator
  const typingHere = Object.entries(typing[currentChannelId] || {})
    .filter(([uid]) => uid !== user.id)
    .map(([uid]) => uid);
  const typingNames = typingHere
    .map((uid) => {
      // ⚠️ `uid` viene de Object.entries → SIEMPRE es string, aunque el id
      // del servidor sea numérico. Comparar con === fallaba en silencio y el
      // indicador nunca resolvía el nombre (ni en DM ni en servidor).
      if (isDm) {
        // R3-5a (ronda 3): en DMs NO hay `members[serverId]` (no existe
        // servidor), así que el indicador siempre se descartaba y el texto
        // "X está escribiendo…" nunca aparecía en MD. Se resuelve el nombre
        // desde el meta del canal (members de GET /channels/:id).
        const meta = channelMeta[currentChannelId];
        const m = meta?.members?.find((x) => String(x.id) === String(uid));
        return m?.username;
      }
      if (currentServerId && members[currentServerId]) {
        const m = members[currentServerId].find((x) => String(x.userId) === String(uid));
        return m?.nickname || m?.user?.username;
      }
      return null;
    })
    .filter(Boolean);

  return (
    <>
      {/* A2 (QA 2026-12-18): landmark <header> para la cabecera del chat. */}
      <header className="chat-header">
        <button
          className="mobile-only icon-btn mobile-menu-btn"
          aria-label={t("Abrir barra de canales")}
          onClick={toggleMobileSidebar}
        >
          ☰
        </button>
        {!isDm && <span className="hash">#</span>}
        <span className="header-title">{title}</span>
        {currentChannel.topic && <span className="topic">{currentChannel.topic}</span>}
        <span className="spacer" />
        {/* P2-12 (QA 2026-12-18): indicador explícito de cifrado E2E en DMs
            1:1 — antes solo se mencionaba en la pantalla de login. */}
        {isDm && currentChannel.type === "dm" && (
          <span className="e2e-badge" title={t("Cifrado de extremo a extremo")}>
            🔐 <span className="e2e-badge-text">{t("Cifrado de extremo a extremo")}</span>
          </span>
        )}
        {/* B1 (QA 2026-12-18): panel de mensajes fijados (GET /channels/:id/pins). */}
        <button
          className="icon-btn pin-btn"
          aria-label={t("Mensajes fijados del canal")}
          title={t("Mensajes fijados del canal")}
          onClick={() => useStore.getState().openModal("pins")}
        >
          📌
          {pinCount > 0 && <span className="pin-count">{pinCount > 9 ? "9+" : pinCount}</span>}
        </button>
        {!isDm && (
          <button
            className="mobile-only icon-btn"
            aria-label={t("Ver miembros del servidor")}
            onClick={toggleMobileMembers}
          >
            👥
          </button>
        )}
      </header>

      <MessageList />

      {/* A3 (QA 2026-12-18): el indicador de escritura se anuncia a lectores
          de pantalla (aria-live polite, sin interrumpir). */}
      <div className="typing-indicator" aria-live="polite">
        {typingNames.length > 0 && (
          <strong>
            {typingNames.length === 1
              ? t("typing_one", { names: typingNames.join(", ") })
              : t("typing_many", { names: typingNames.join(", ") })}
          </strong>
        )}
      </div>

      <MessageInput />
    </>
  );
}

function dmTitle(channel) {
  const lang = useStore.getState().lang; // U-10: re-render ocurre vía useT()
  if (channel.type === "group_dm") return channel.name || translate(lang, "Grupo");
  // for 1:1 DM, try to find the other member from cached meta
  // U-4: si el meta aún no está en caché, usar los members que trae el propio
  // canal (GET /api/channels los incluye) → el nombre real desde el 1er render.
  const meta = useStore.getState().channelMeta[channel.id] || channel;
  const me = useStore.getState().user?.id;
  const other = meta?.members?.find((m) => m.id !== me);
  return other?.username || translate(lang, "Mensaje directo");
}