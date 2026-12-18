import React from "react";
import useStore from "../store/store.js";
import { statusClass } from "./common.jsx";
import voiceManager from "../lib/voice.js";
import useT from "../lib/useT.js";

export default function UserPanel() {
  const user = useStore((s) => s.user);
  const { openModal, logout } = useStore();
  const [micOn, setMicOn] = React.useState(true);
  const [deaf, setDeaf] = React.useState(false);
  const t = useT();

  if (!user) return null;

  async function toggleMic() {
    await voiceManager.toggleMic();
    setMicOn(voiceManager.micOn);
  }
  function toggleDeaf() {
    const next = !deaf;
    setDeaf(next);
    if (next && voiceManager.micOn) {
      voiceManager.toggleMic();
      setMicOn(false);
    }
  }

  return (
    <div className="user-panel">
      <div className="me" onClick={() => openModal("profile", { user })} style={{ cursor: "pointer" }}>
        <div className="avatar">
          {user.avatarUrl ? <img src={user.avatarUrl} alt="" /> : user.username[0].toUpperCase()}
          <span className={`status-dot ${statusClass(user.status)}`} />
        </div>
        <div className="info">
          <div className="name">{user.username}</div>
          <div className="status">{user.customStatus || `#${user.discriminator}`}</div>
        </div>
      </div>

      <button className="icon-btn" title={micOn ? t("Silenciar") : t("Activar micrófono")} onClick={toggleMic}>
        {micOn ? "🎤" : "🔇"}
      </button>
      <button className="icon-btn" title={t("Configuración")} onClick={() => openModal("settings")}>
        ⚙️
      </button>
      <button className="icon-btn" title={t("Cerrar sesión")} onClick={logout}>
        ⏻
      </button>
    </div>
  );
}