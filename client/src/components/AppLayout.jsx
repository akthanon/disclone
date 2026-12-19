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

// ---------- Panel resizing (UX 2026-12) ----------
// The interface "got crowded" at specific window sizes: the sidebar and member
// list had FIXED width and the chat got squeezed. Now both panels
// are draggable (splitter), with sensible min/max values and the width is
// PERSISTED in localStorage (survives reloads and new sessions).

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const RAIL_W = 72; // .server-rail has a fixed width (CSS)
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
  // R3-3 (round 3): mobile drawers — the sidebar and members open
  // as overlay layers (☰ / 👥 in the chat header).
  const mobileSidebarOpen = useStore((s) => s.mobileSidebarOpen);
  const mobileMembersOpen = useStore((s) => s.mobileMembersOpen);
  const closeMobileDrawers = useStore((s) => s.closeMobileDrawers);

  // U-2 (user tasks): the DEFAULT width of the sidebar goes from
  // 240 to 320 px: in calls the voice channel text ("General" /
  // "Solo tú.") got cut off at 240. Widths saved by the
  // user are respected (and the voice-bar also adapts to narrow widths
  // via container query, so the text ALWAYS fits).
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
      {/* A5 (QA 2026-12-18): «skip to content» skip-link — visible when
          focused with Tab (CSS .skip-link). */}
      <a className="skip-link" href="#main-content">{t("Saltar al contenido")}</a>

      <ServerRail />

      {/* A2 (QA 2026-12-18): semantic landmarks — before the whole app was
          <div>: without <nav>/<main>/<aside> a screen reader could not
          navigate by regions. */}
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

      {/* R3-3: darkened backdrop behind the mobile drawers; tap to close */}
      {anyDrawerOpen && <div className="drawer-backdrop" onClick={closeMobileDrawers} aria-hidden="true" />}
    </div>
  );
}