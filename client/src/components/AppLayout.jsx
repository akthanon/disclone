import React, { useEffect, useRef, useState } from "react";
import useStore from "../store/store.js";
import useT from "../lib/useT.js";
import ServerRail from "./ServerRail.jsx";
import ChannelSidebar from "./ChannelSidebar.jsx";
import ChatArea from "./chat/ChatArea.jsx";
import MemberList from "./MemberList.jsx";
import VoiceConnectBar from "./voice/VoiceConnectBar.jsx";
import VideoStage from "./voice/VideoStage.jsx";
import UserPanel from "./UserPanel.jsx";

// ---------- Redimensionado de paneles (UX 2026-12) ----------
// La interfaz se "saturaba" a tamaños de ventana concretos: sidebar y lista
// de miembros tenían ancho FIJO y el chat se comprimía. Ahora ambos paneles
// son arrastrables (splitter), con mínimos/máximos sensatos y la anchura se
// PERSISTE en localStorage (sobrevive a recargas y sesiones nuevas).

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const RAIL_W = 72; // .server-rail es de ancho fijo (CSS)
const SPLITTER_W = 5;

function usePersistedWidth(key, def, lo, hi) {
  const [w, setW] = useState(() => {
    try {
      const v = Number(localStorage.getItem(key));
      return Number.isFinite(v) && v >= lo && v <= hi ? v : def;
    } catch {
      return def;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, String(w));
    } catch {}
  }, [key, w]);
  return [w, setW];
}

function Splitter({ onDrag }) {
  const ref = useRef(null);
  const t = useT();
  function onPointerDown(e) {
    e.preventDefault();
    const el = ref.current;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {}
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    const move = (ev) => onDrag(ev.clientX);
    const up = () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }
  return <div ref={ref} className="splitter" onPointerDown={onPointerDown} title={t("Arrastra para redimensionar")} />;
}

export default function AppLayout() {
  const currentServerId = useStore((s) => s.currentServerId);
  const serverDetail = useStore((s) => s.serverDetail);
  const voiceChannelId = useStore((s) => s.voiceChannelId);
  const currentChannel = useStore((s) => s.currentChannel);
  const t = useT();
  // R3-3 (ronda 3): drawers móviles — la sidebar y los miembros se abren
  // como capas superpuestas (☰ / 👥 en la cabecera del chat).
  const mobileSidebarOpen = useStore((s) => s.mobileSidebarOpen);
  const mobileMembersOpen = useStore((s) => s.mobileMembersOpen);
  const closeMobileDrawers = useStore((s) => s.closeMobileDrawers);

  // U-2 (tareas usuario): el ancho POR DEFECTO de la barra lateral sube de
  // 240 a 320 px: en llamadas el texto del canal de voz ("General" /
  // "Solo tú.") quedaba recortado con 240. Los anchos guardados por el
  // usuario se respetan (y el voice-bar además se adapta a anchos estrechos
  // vía container query, así que el texto cabe SIEMPRE).
  const [sidebarW, setSidebarW] = usePersistedWidth("disclone:ui:sidebarW", 320, 180, 480);
  const [memberW, setMemberW] = usePersistedWidth("disclone:ui:memberW", 240, 180, 480);

  const isServer = !!currentServerId && !!serverDetail;
  const isDm = !currentServerId;
  const anyDrawerOpen = mobileSidebarOpen || mobileMembersOpen;

  return (
    <div
      className="app"
      style={{ "--sidebar-w": sidebarW + "px", "--member-w": memberW + "px" }}
    >
      {/* A5 (QA 2026-12-18): skip-link «saltar al contenido» — visible al
          recibir foco con Tab (CSS .skip-link). */}
      <a className="skip-link" href="#main-content">{t("Saltar al contenido")}</a>

      <ServerRail />

      {/* A2 (QA 2026-12-18): landmarks semánticos — antes toda la app era
          <div>: sin <nav>/<main>/<aside> un lector de pantalla no podía
          navegar por regiones. */}
      <nav className={`channel-sidebar ${mobileSidebarOpen ? "open" : ""}`} aria-label={t("navChannelsAria")}>
        <ChannelSidebar />
        {voiceChannelId && <VoiceConnectBar />}
        <UserPanel />
      </nav>

      <Splitter onDrag={(x) => setSidebarW(clamp(x - RAIL_W - SPLITTER_W, 180, 480))} />

      <main className="chat-area" id="main-content">
        {voiceChannelId && <VideoStage />}
        <ChatArea />
      </main>

      {isServer && (
        <>
          <Splitter onDrag={(x) => setMemberW(clamp(window.innerWidth - x - SPLITTER_W, 180, 480))} />
          <MemberList className={mobileMembersOpen ? "open" : ""} />
        </>
      )}

      {/* R3-3: fondo oscurecido tras los drawers móviles; toca para cerrar */}
      {anyDrawerOpen && <div className="drawer-backdrop" onClick={closeMobileDrawers} aria-hidden="true" />}
    </div>
  );
}