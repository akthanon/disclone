import React, { useEffect, useRef, useState } from "react";
import useStore from "../../store/store.js";
import { useVoice } from "./VoiceConnectBar.jsx";
import useT from "../../lib/useT.js";

function VideoTile({ stream, label, muted, speaking, isScreen, showVideo, playAudio }) {
  const ref = useRef(null);
  const audioRef = useRef(null);
  const tileRef = useRef(null);
  const t = useT();
  const [isFs, setIsFs] = useState(false);
  // ⚠️ El <video> se monta DESPUÉS (cuando hasVideo pasa a true). El efecto
  // debe depender también de hasVideo, si no NUNCA se re-ejecuta tras el
  // montaje y srcObject queda sin asignar → tile en negro para siempre.
  const hasVideo =
    showVideo &&
    stream &&
    stream.getVideoTracks().length > 0 &&
    stream.getVideoTracks().some((t) => t.readyState === "live" && !t.muted);
  useEffect(() => {
    if (ref.current && stream && hasVideo && ref.current.srcObject !== stream) {
      ref.current.srcObject = stream;
      ref.current.play().catch(() => {});
    }
  }, [stream, hasVideo]);

  // 🔊 Audio remoto en un <audio> DEDICADO. Antes el audio no se oía: los
  // <video> iban muteados (o se mudeaban los de pantalla) y no había ningún
  // elemento reproduciendo las pistas de audio del peer (micrófono y audio
  // de la pantalla compartida viajan en el mismo MediaStream remoto).
  // srcObject es una referencia VIVA: las pistas que lleguen después
  // (renegociación al compartir pantalla) se suman solas.
  useEffect(() => {
    if (audioRef.current && stream && audioRef.current.srcObject !== stream) {
      audioRef.current.srcObject = stream;
      audioRef.current.play().catch(() => {});
    }
  }, [stream]);

  // Solo intentamos pintar vídeo si el peer declara tener cámara/pantalla
  // activas (mediaStates) Y el track está vivo — evita tiles en negro.

  // ⛶ Pantalla completa por tile: el usuario pidió poder ver a plena pantalla
  // la pantalla compartida o el vídeo del otro. Se pide fullscreen sobre el
  // PROPIO tile (no sobre el <video>), así la etiqueta y los controles se
  // mantienen visibles y el <audio> dedicado sigue sonando.
  useEffect(() => {
    const onChange = () => setIsFs(document.fullscreenElement === tileRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  function toggleFullscreen() {
    const el = tileRef.current;
    if (!el) return;
    if (document.fullscreenElement === el) {
      document.exitFullscreen().catch(() => {});
    } else if (el.requestFullscreen) {
      el.requestFullscreen().catch(() => {});
    }
  }

  return (
    <div
      ref={tileRef}
      className={`video-tile ${speaking ? "speaking" : ""} ${isScreen ? "screen" : ""} ${isFs ? "fullscreen" : ""}`}
      onDoubleClick={toggleFullscreen}
      title={t("Doble clic o ⛶ para pantalla completa")}
    >
      {hasVideo ? (
        // SIEMPRE muteado: el sonido lo pone el <audio> de abajo (si no,
        // se duplicaría el audio cuando el stream lleva pistas de vídeo y
        // de audio a la vez).
        <video ref={ref} autoPlay playsInline muted />
      ) : (
        <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 48, color: "var(--text-muted)", background: "var(--bg-dark)" }}>
          👤
        </div>
      )}
      {playAudio && <audio ref={audioRef} autoPlay playsInline style={{ display: "none" }} />}
      {hasVideo && (
        <button
          className="fs-btn"
          title={isFs ? t("Salir de pantalla completa (Esc)") : t("Pantalla completa")}
          onClick={(e) => { e.stopPropagation(); toggleFullscreen(); }}
        >
          {isFs ? "🗙" : "⛶"}
        </button>
      )}
      <div className="label">
        {muted && <span className="mic-off">🔇</span>}
        {isScreen && <span>🖥️</span>}
        <span>{label}</span>
      </div>
    </div>
  );
}

export default function VideoStage() {
  const snap = useVoice();
  const user = useStore((s) => s.user);
  const currentServerId = useStore((s) => s.currentServerId);
  const members = useStore((s) => (currentServerId ? s.members[currentServerId] : null));
  const t = useT();

  function nameFor(userId) {
    const uid = String(userId);
    if (user?.id != null && Number(userId) === Number(user.id)) return t("Tú");
    // 1) Nombre real que llegó con los eventos de voz (siempre disponible:
    //    el servidor manda {username} en voice:peers / peer-joined / state)
    if (snap.userNames?.[uid]) return snap.userNames[uid];
    // 2) Lista de miembros del servidor (respeta nickname), comparando como
    //    string — antes `x.userId === userId` fallaba (number vs string del
    //    key del objeto) y salía "Usuario 43" en vez del nombre real.
    const m = members?.find((x) => String(x.userId) === uid);
    return m?.nickname || m?.user?.username || t("userFallback", { id: userId });
  }

  const tiles = [];

  // local: prioridad a lo que se está compartiendo ahora (pantalla > cámara),
  // para que el compartidor vea su propia pantalla en el tile.
  const localStream =
    snap.screenOn && snap.screenStream
      ? snap.screenStream
      : snap.camOn && snap.cameraStream
        ? snap.cameraStream
        : snap.localStream;
  tiles.push({
    key: "local",
    stream: localStream,
    label: t("Tú"),
    muted: !snap.micOn,
    speaking: snap.speaking.includes("me"),
    isScreen: snap.screenOn,
    showVideo: snap.camOn || snap.screenOn,
    playAudio: false, // el audio local NO se reproduce (eco)
  });

  // remotes
  for (const [uid, stream] of Object.entries(snap.remoteStreams || {})) {
    const ms = snap.mediaStates[uid] || {};
    tiles.push({
      key: uid,
      stream,
      label: nameFor(uid),
      muted: ms.mic === false,
      speaking: false,
      isScreen: ms.screen === true,
      showVideo: ms.screen === true || ms.cam === true,
      playAudio: true, // micrófono + audio de pantalla del peer
    });
  }

  if (tiles.length === 0) return null;

  return (
    <div className="video-stage">
      {tiles.map((t) => (
        <VideoTile key={t.key} {...t} />
      ))}
    </div>
  );
}