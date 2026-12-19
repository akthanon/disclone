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
  // ⚠️ The <video> is mounted LATER (when hasVideo becomes true). The effect
  // must also depend on hasVideo, otherwise it NEVER re-runs after the
  // mount and srcObject stays unassigned → black tile forever.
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

  // 🔊 Remote audio in a DEDICATED <audio>. Before the audio was not heard:
  // the <video>s were muted (or the screen ones got muted) and there was no
  // element playing the peer's audio tracks (microphone and audio
  // of the shared screen travel in the same remote MediaStream).
  // srcObject is a LIVE reference: tracks that arrive later
  // (renegotiation when sharing screen) are added on their own.
  useEffect(() => {
    if (audioRef.current && stream && audioRef.current.srcObject !== stream) {
      audioRef.current.srcObject = stream;
      audioRef.current.play().catch(() => {});
    }
  }, [stream]);

  // We only try to paint video if the peer declares to have camera/screen
  // active (mediaStates) AND the track is live — avoids black tiles.

  // ⛶ Fullscreen per tile: the user asked to be able to view the shared
  // screen or the other person's video at full screen. Fullscreen is requested
  // on the tile ITSELF (not on the <video>), so the label and the controls
  // stay visible and the dedicated <audio> keeps playing.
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
        // ALWAYS muted: the sound is handled by the <audio> below (otherwise
        // the audio would be duplicated when the stream carries video and
        // audio tracks at the same time).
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
    // 1) Real name that arrived with the voice events (always available:
    //    the server sends {username} in voice:peers / peer-joined / state)
    if (snap.userNames?.[uid]) return snap.userNames[uid];
    // 2) Server member list (respects nickname), comparing as
    //    string — before `x.userId === userId` failed (number vs string from
    //    the object key) and it showed "Usuario 43" instead of the real name.
    const m = members?.find((x) => String(x.userId) === uid);
    return m?.nickname || m?.user?.username || t("userFallback", { id: userId });
  }

  const tiles = [];

  // local: priority to what is being shared right now (screen > camera),
  // so the sharer sees their own screen in the tile.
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
    playAudio: false, // local audio is NOT played (echo)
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
      playAudio: true, // peer's microphone + screen audio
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