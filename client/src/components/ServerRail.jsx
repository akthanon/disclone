import React from "react";
import useStore from "../store/store.js";
import useT from "../lib/useT.js";

// R3-7 (round 3): rail items were clickable <div>s WITHOUT a role or keyboard
// focus (inaccessible for keyboard users / screen readers).
// role="button" + tabIndex + Enter/Space make them operable.
function pressKey(e, fn) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fn();
  }
}

export default function ServerRail() {
  const servers = useStore((s) => s.servers);
  const currentServerId = useStore((s) => s.currentServerId);
  // R3-9 (round 3): badge with the pending incoming friend requests.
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

  // P2-10 (QA 2026-12-18): on mobile, tapping a rail icon must open the
  // channel drawer automatically (before it required pressing ☰ as well). It
  // is done AFTER selectServer because selectChannel closes the drawers.
  function openMobileDrawerIfNarrow() {
    try {
      if (window.innerWidth < 768) {
        useStore.setState({ mobileSidebarOpen: true, mobileMembersOpen: false });
      }
    } catch {}
  }

  // A2 (QA 2026-12-18): <nav> landmark with accessible name.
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

      {/* Friends (shortcut to the friends/requests/search modal) */}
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
        {/* Round 4 (U-8): icons swapped — 🏢 = join an existing one,
            + = create a new one (it read better the other way than before). */}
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