import React from "react";
import useStore from "../store/store.js";
import { statusClass } from "./common.jsx";
import voiceManager from "../lib/voice.js";
import { translate } from "../lib/i18n.js";
import useT from "../lib/useT.js";

export default function ChannelSidebar() {
  const currentServerId = useStore((s) => s.currentServerId);
  const serverDetail = useStore((s) => s.serverDetail);
  const dmChannels = useStore((s) => s.dmChannels);
  const currentChannelId = useStore((s) => s.currentChannelId);
  const members = useStore((s) => s.members);
  const onlineUsers = useStore((s) => s.onlineUsers);
  const voiceChannelId = useStore((s) => s.voiceChannelId);
  const voiceRoster = useStore((s) => s.voiceRoster);
  const { selectChannel, selectServer, openModal, user } = useStore();
  const t = useT();

  const socket = null;

  if (currentServerId && serverDetail) {
    const { server, channels } = serverDetail;
    const textChannels = channels.filter((c) => c.type === "text");
    const voiceChannels = channels.filter((c) => c.type === "voice");
    const categories = channels.filter((c) => c.type === "category");
    const memberList = members[currentServerId] || [];
    // MANAGE_CHANNELS (bit 8) → mostrar controles de crear/editar/borrar
    let canManage = false;
    try {
      canManage = (BigInt(serverDetail.permissions || "0") & (1n << 8n)) > 0n;
    } catch {}

    return (
      <>
        <div
          role="button"
          tabIndex={0}
          aria-label={t("serverMenuAria", { name: server.name })}
          className="server-header"
          onClick={() => openModal("serverMenu", { server })}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openModal("serverMenu", { server });
            }
          }}
        >
          <span>{server.name}</span>
          <span>▾</span>
        </div>
        <div className="sidebar-scroll">
          <div className="channel-group-label" style={{ display: "flex", justifyContent: "space-between" }}>
            <span>{t("Canales de texto")}</span>
            {canManage && (
              <button
                className="group-add"
                title={t("Crear canal de texto")}
                onClick={() => openModal("newChannel", { serverId: currentServerId, type: "text" })}
              >
                +
              </button>
            )}
          </div>
          {textChannels.map((c) => (
            <ChannelRow
              key={c.id}
              channel={c}
              active={currentChannelId === c.id}
              onClick={() => selectChannel(c.id)}
              canManage={canManage}
              onManage={() => openModal("channelEdit", { channel: c })}
            />
          ))}

          <div className="channel-group-label" style={{ display: "flex", justifyContent: "space-between" }}>
            <span>{t("Canales de voz")}</span>
            {canManage && (
              <button
                className="group-add"
                title={t("Crear canal de voz")}
                onClick={() => openModal("newChannel", { serverId: currentServerId, type: "voice" })}
              >
                +
              </button>
            )}
          </div>
          {voiceChannels.map((c) => {
            const inThis = voiceChannelId === c.id;
            const roster = voiceRoster[c.id] || [];
            const here = memberList.filter((m) => roster.includes(m.userId));
            return (
              <div key={c.id}>
                <ChannelRow
                  channel={c}
                  voice
                  active={inThis}
                  onClick={() => toggleVoice(c.id)}
                  canManage={canManage}
                  onManage={() => openModal("channelEdit", { channel: c })}
                />
                {here.map((m) => (
                  <div key={m.userId} style={{ paddingLeft: 28, fontSize: 13, color: "var(--text-muted)", padding: "2px 8px 2px 28px" }}>
                    🔊 {m.user?.username}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </>
    );
  }

  // DM view
  return (
    <>
      <div className="server-header">
        <span>{t("Mensajes directos")}</span>
        <span style={{ display: "flex", gap: 4 }}>
          <button
            title={t("Amigos: buscar usuarios y añadir")}
            onClick={(e) => { e.stopPropagation(); openModal("friends"); }}
            style={headerBtnStyle}
          >
            👥
          </button>
          <button
            title={t("Nuevo grupo")}
            onClick={(e) => { e.stopPropagation(); openModal("newGroupDm"); }}
            style={headerBtnStyle}
          >
            ✚
          </button>
        </span>
      </div>
      <div className="sidebar-scroll">
        {/* Acceso directo a amigos (siempre visible arriba) */}
        <div
          role="button"
          tabIndex={0}
          aria-label={t("Abrir amigos")}
          className="dm-item"
          onClick={() => openModal("friends")}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openModal("friends");
            }
          }}
          style={{ borderBottom: "1px solid var(--divider)", marginBottom: 6, paddingBottom: 8 }}
        >
          <div className="dm-avatar" style={{ background: "var(--brand)" }}>👥</div>
          <span className="name" style={{ fontWeight: 600 }}>{t("Amigos")}</span>
        </div>
        {dmChannels.length === 0 && (
          <div style={{ padding: 16, color: "var(--text-muted)", fontSize: 13 }}>
            {t("sidebar.noChats1")}<b>👥 {t("Amigos")}</b>{t("sidebar.noChats2")}
          </div>
        )}
        {dmChannels.map((c) => {
          const meta = useStore.getState().channelMeta[c.id];
          // U-4 (ronda 4): además del meta en caché, usar los members que trae
          // el propio canal (GET /api/channels y channel:added los incluyen)
          // para mostrar el nombre desde el primer render, sin abrir el DM.
          const members = meta?.members || c.members;
          const other =
            c.type === "dm" && members?.length
              ? members.find((m) => m.id !== user.id)
              : null;
          const name =
            c.type === "dm"
              ? other?.username || t("MD")
              : c.name || t("Grupo");
          const online = other ? onlineUsers.includes(other.id) : false;
          return (
            <div
              key={c.id}
              role="button"
              tabIndex={0}
              aria-label={t("dmAria", { name })}
              className={`dm-item ${currentChannelId === c.id ? "active" : ""}`}
              onClick={() => selectChannel(c.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  selectChannel(c.id);
                }
              }}
            >
              <div className="dm-avatar">
                {other?.avatarUrl ? <img src={other.avatarUrl} alt="" /> : (name[0] || "#").toUpperCase()}
                {c.type === "dm" && <span className={`status-dot ${statusClass(online ? "online" : "offline")}`} />}
              </div>
              <span className="name">{name}</span>
              {/* Grupos: el dueño puede renombrarlos/borrarlos (como Discord) */}
              {c.type === "group_dm" && c.ownerId === user?.id && (
                <span className="chan-actions" onClick={(e) => e.stopPropagation()}>
                  <button title={t("Editar / borrar grupo")} onClick={() => openModal("channelEdit", { channel: c })}>✏️</button>
                </span>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

function ChannelRow({ channel, voice, active, onClick, canManage, onManage }) {
  // R3-7 (ronda 3): los canales eran <div> clicable sin rol ni foco de
  // teclado. role="button" + tabIndex + Enter/Espacio los hace operativos
  // con teclado y visibles para lectores de pantalla.
  const t = useT();
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={t(voice ? "chanAriaVoice" : "chanAriaText", { name: channel.name })}
      aria-pressed={active}
      className={`channel-item ${active ? "active" : ""}`}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
    >
      <span className={voice ? "voice-icon" : "hash"}>{voice ? "🔊" : "#"}</span>
      <span className="name">{channel.name}</span>
      {canManage && (
        <span className="chan-actions" onClick={(e) => e.stopPropagation()}>
          <button title={t("Editar / borrar canal")} onClick={onManage}>✏️</button>
        </span>
      )}
    </div>
  );
}

const headerBtnStyle = {
  background: "transparent",
  border: "none",
  color: "var(--text-muted)",
  cursor: "pointer",
  fontSize: 16,
  padding: "2px 6px",
  borderRadius: 4,
};

function toggleVoice(channelId) {
  const st = useStore.getState();
  if (st.voiceChannelId === channelId) {
    // U-2c: desconexión propia → sonido de «llamada terminada» (aunque estés solo)
    voiceManager.leave({ sound: true });
    useStore.setState({ voiceChannelId: null });
  } else {
    // Ronda 4 (U-7): una sola llamada a la vez. Antes se podía estar en DOS
    // canales de voz simultáneos (el manager guardaba un solo estado pero el
    // servidor te consideraba en ambos). Al unirse a un canal nuevo, el
    // anterior se termina primero.
    if (voiceManager.channelId) {
      voiceManager.leave();
      useStore.setState({ voiceChannelId: null });
    }
    voiceManager
      .join(channelId)
      .then(() => useStore.setState({ voiceChannelId: channelId }))
      .catch((e) => {
        console.error("voice join failed", e);
        useStore.getState().setToast(translate(st.lang, "No se pudo acceder al micrófono"));
      });
  }
}