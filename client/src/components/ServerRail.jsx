import React from "react";
import useStore from "../store/store.js";
import useT from "../lib/useT.js";

// R3-7 (ronda 3): los items del rail eran <div> clicable SIN rol ni foco de
// teclado (inaccesibles para usuarios de teclado / lectores de pantalla).
// role="button" + tabIndex + Enter/Espacio los hace operativos.
function pressKey(e, fn) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fn();
  }
}

export default function ServerRail() {
  const servers = useStore((s) => s.servers);
  const currentServerId = useStore((s) => s.currentServerId);
  // R3-9 (ronda 3): badge con las solicitudes de amistad entrantes pendientes.
  const pendingFriendRequests = useStore((s) => s.pendingFriendRequests);
  const { selectServer, openModal } = useStore();
  const t = useT();

  function goHome() {
    useStore.setState({ currentServerId: null, serverDetail: null });
    // select first DM if any
    const { dmChannels, selectChannel } = useStore.getState();
    if (dmChannels.length) selectChannel(dmChannels[0].id);
    openMobileDrawerIfNarrow();
  }

  // P2-10 (QA 2026-12-18): en móvil, tocar un icono del rail debe abrir el
  // drawer de canales automáticamente (antes exigía pulsar ☰ además). Se
  // hace DESPUÉS de selectServer porque selectChannel cierra los drawers.
  function openMobileDrawerIfNarrow() {
    try {
      if (window.innerWidth < 768) {
        useStore.setState({ mobileSidebarOpen: true, mobileMembersOpen: false });
      }
    } catch {}
  }

  // A2 (QA 2026-12-18): landmark <nav> con nombre accesible.
  return (
    <nav className="server-rail" aria-label={t("navServersAria")}>
      {/* Home / DMs button */}
      <div
        role="button"
        tabIndex={0}
        aria-label={t("Mensajes directos")}
        className={`rail-item ${!currentServerId ? "active" : ""}`}
        title={t("Mensajes directos")}
        onClick={goHome}
        onKeyDown={(e) => pressKey(e, goHome)}
      >
        {!currentServerId && <span className="pill" />}
        🏠
      </div>

      <div className="rail-divider" />

      {/* Amigos (acceso directo al modal de amigos/solicitudes/búsqueda) */}
      <div
        role="button"
        tabIndex={0}
        aria-label={
          pendingFriendRequests > 0
            ? t(pendingFriendRequests === 1 ? "rail.badge1" : "rail.badgeN", { n: pendingFriendRequests })
            : t("Amigos: buscar y añadir")
        }
        className="rail-item"
        title={t("Amigos: buscar y añadir")}
        onClick={() => openModal("friends")}
        onKeyDown={(e) => pressKey(e, () => openModal("friends"))}
      >
        👥
        {pendingFriendRequests > 0 && (
          <span className="rail-badge">
            {pendingFriendRequests > 9 ? "9+" : pendingFriendRequests}
          </span>
        )}
      </div>

      <div className="rail-divider" />

      {servers.map((s) => (
        <div
          key={s.id}
          role="button"
          tabIndex={0}
          aria-label={t("rail.server", { name: s.name })}
          className={`rail-item ${currentServerId === s.id ? "active" : ""}`}
          title={s.name}
          onClick={async () => {
            await selectServer(s.id);
            openMobileDrawerIfNarrow(); // P2-10
          }}
          onKeyDown={(e) => pressKey(e, async () => {
            await selectServer(s.id);
            openMobileDrawerIfNarrow(); // P2-10
          })}
        >
          {currentServerId === s.id && <span className="pill" />}
          {s.iconUrl ? <img src={s.iconUrl} alt="" /> : s.name.slice(0, 2).toUpperCase()}
        </div>
      ))}

      <div className="rail-divider" />

      <div
        role="button"
        tabIndex={0}
        aria-label={t("Unirte a un servidor")}
        className="rail-add"
        title={t("Unirte a un servidor")}
        onClick={() => openModal("joinServer")}
        onKeyDown={(e) => pressKey(e, () => openModal("joinServer"))}
      >
        {/* Ronda 4 (U-8): iconos intercambados — 🏢 = unirse a uno existente,
            + = crear uno nuevo (leía mejor al revés que como estaba). */}
        🏢
      </div>
      <div
        role="button"
        tabIndex={0}
        aria-label={t("Crear servidor")}
        className="rail-add"
        style={{ fontSize: 18 }}
        title={t("Crear servidor")}
        onClick={() => openModal("createServer")}
        onKeyDown={(e) => pressKey(e, () => openModal("createServer"))}
      >
        +
      </div>
    </nav>
  );
}