import React, { useEffect, useState } from "react";
import useStore from "../../store/store.js";
import voiceManager from "../../lib/voice.js";
import useT from "../../lib/useT.js";

// Subscribe to voice manager snapshots.
export function useVoice() {
  const [snap, setSnap] = useState(() => voiceManager.getSnapshot());
  useEffect(() => {
    const unsub = voiceManager.subscribe(setSnap);
    setSnap(voiceManager.getSnapshot());
    return unsub;
  }, []);
  return snap;
}

export default function VoiceConnectBar() {
  const snap = useVoice();
  const { setToast } = useStore();
  const serverDetail = useStore((s) => s.serverDetail);
  const [busy, setBusy] = useState(false);
  const t = useT();

  // Nombre real del canal de voz (en vez del id numérico)
  const chName = serverDetail?.channels?.find((c) => c.id === snap.channelId)?.name;
  const peerCount = (snap.peerIds || []).length;

  function disconnect() {
    // U-2c: desconexión propia → sonido de «llamada terminada» (aunque estés solo)
    voiceManager.leave({ sound: true });
    useStore.setState({ voiceChannelId: null, voiceRoster: {} });
  }

  async function toggle(fn) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      console.error(e);
      setToast(t("No se pudo activar"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="voice-bar">
      <div className="connected">
        <span className="v-icon">📶</span>
        <div className="v-info">
          <div className="v-channel">{chName ? `🔊 ${chName}` : t("Voz conectada")}</div>
          <div className="v-quality">
            {peerCount > 0 ? t("peopleCount", { n: peerCount + 1 }) : t("Solo tú")}
          </div>
        </div>
      </div>

      <div className="voice-controls" role="group" aria-label={t("Controles de llamada de voz")}>
        {/* P2-13 (QA 2026-12-18): los controles solo tenían title — ahora
            llevan aria-label (nombre accesible real) y aria-pressed para
            el estado de los toggles. */}
        <button
          title={snap.micOn ? t("Silenciar") : t("Activar micrófono")}
          aria-label={snap.micOn ? t("Silenciar") : t("Activar micrófono")}
          aria-pressed={!snap.micOn}
          className={snap.micOn ? "" : "active"}
          onClick={() => toggle(() => voiceManager.toggleMic())}
        >
          {snap.micOn ? "🎤" : "🔇"}
        </button>
        <button
          title={snap.camOn ? t("Apagar cámara") : t("Encender cámara")}
          aria-label={snap.camOn ? t("Apagar cámara") : t("Encender cámara")}
          aria-pressed={!snap.camOn}
          className={snap.camOn ? "active" : ""}
          onClick={() => toggle(() => voiceManager.toggleCam())}
        >
          {snap.camOn ? "🎥" : "🚫"}
        </button>
        <button
          title={snap.screenOn ? t("Dejar de compartir") : t("Compartir pantalla")}
          aria-label={snap.screenOn ? t("Dejar de compartir") : t("Compartir pantalla")}
          aria-pressed={!!snap.screenOn}
          className={snap.screenOn ? "active" : ""}
          onClick={() => toggle(() => voiceManager.toggleScreen())}
        >
          🖥️
        </button>
        <button
          className="danger"
          title={t("Desconectar")}
          aria-label={t("Desconectar de la llamada de voz")}
          onClick={disconnect}
        >
          ✕
        </button>
      </div>
    </div>
  );
}