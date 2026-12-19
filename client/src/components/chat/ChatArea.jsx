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
  // B1 (QA 2026-12-18): pinned-message counter for the current channel (📌 badge).
  const pins = useStore((s) => (currentChannelId ? s.pins[currentChannelId] : null));
  const pinCount = (pins || []).length;
  // R3-3 (round 3): mobile drawer buttons (☰ sidebar / 👥 members),
  // hidden on desktop via CSS (.mobile-only). ⚠️ Hooks ALWAYS before
  // the early-return below (Rules of Hooks).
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
      // ⚠️ `uid` comes from Object.entries → it is ALWAYS a string, even if
      // the server id is numeric. Comparing with === failed silently and the
      // indicator never resolved the name (neither in DM nor in server).
      if (isDm) {
        // R3-5a (round 3): in DMs there is NO `members[serverId]` (no server
        // exists), so the indicator was always discarded and the text
        // "X está escribiendo…" never appeared in DM. The name is resolved
        // from the channel meta (members of GET /channels/:id).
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
      {/* A2 (QA 2026-12-18): <header> landmark for the chat header. */}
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
        {/* P2-12 (QA 2026-12-18): explicit E2E encryption indicator in 1:1
            DMs — before it was only mentioned on the login screen. */}
        {isDm && currentChannel.type === "dm" && (
          <span className="e2e-badge" title={t("Cifrado de extremo a extremo")}>
            🔐 <span className="e2e-badge-text">{t("Cifrado de extremo a extremo")}</span>
          </span>
        )}
        {/* B1 (QA 2026-12-18): pinned messages panel (GET /channels/:id/pins). */}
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

      {/* A3 (QA 2026-12-18): the typing indicator is announced to screen
          readers (aria-live polite, without interrupting). */}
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
  const lang = useStore.getState().lang; // U-10: re-render happens via useT()
  if (channel.type === "group_dm") return channel.name || translate(lang, "Grupo");
  // for 1:1 DM, try to find the other member from cached meta
  // U-4: if the meta is not cached yet, use the members that the channel
  // itself brings (GET /api/channels includes them) → the real name from the
  // 1st render.
  const meta = useStore.getState().channelMeta[channel.id] || channel;
  const me = useStore.getState().user?.id;
  const other = meta?.members?.find((m) => m.id !== me);
  return other?.username || translate(lang, "Mensaje directo");
}