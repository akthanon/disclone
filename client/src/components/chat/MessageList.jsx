import React, { useEffect, useRef } from "react";
import useStore from "../../store/store.js";
import useT from "../../lib/useT.js";
import Message from "./Message.jsx";

export default function MessageList() {
  const currentChannelId = useStore((s) => s.currentChannelId);
  const currentChannel = useStore((s) => s.currentChannel);
  const messages = useStore((s) => (currentChannelId ? s.messages[currentChannelId] : null));
  const bottomRef = useRef(null);
  const scrollRef = useRef(null);
  const t = useT();

  useEffect(() => {
    // scroll to bottom on channel change or new messages
    if (bottomRef.current) {
      bottomRef.current.scrollIntoView({ behavior: "auto" });
    }
  }, [currentChannelId, (messages || []).length]);

  if (!messages) return null;

  if (messages.length === 0) {
    const isDm = currentChannel?.type === "dm" || currentChannel?.type === "group_dm";
    return (
      <div className="messages" role="log" aria-live="polite" aria-label={t("messagesRegionAria")}>
        <div className="welcome-channel">
          <div className="big-hash">{isDm ? "👋" : "#"}</div>
          <h2>{isDm ? t("Estás al inicio del historial") : t("welcomeChannel", { name: currentChannel?.name })}</h2>
          <p>
            {isDm
              ? t("Este es el principio del mensaje directo. 🔐 Los MDs 1:1 están cifrados de punta a punta.")
              : t("channelStart", { name: currentChannel?.name })}
          </p>
        </div>
      </div>
    );
  }

  return (
    // A3 (QA 2026-12-18): role="log" + aria-live="polite" → los mensajes
    // nuevos se anuncian a lectores de pantalla sin interrumpir la lectura.
    <div className="messages" role="log" aria-live="polite" aria-label={t("messagesRegionAria")} ref={scrollRef}>
      <div className="messages-spacer" />
      {messages.map((m, i) => {
        const prev = messages[i - 1];
        const grouped =
          prev &&
          prev.authorId === m.authorId &&
          m.contentType !== "system" &&
          m.createdAt - prev.createdAt < 5 * 60 * 1000 &&
          !m.replyTo;
        // B1: id estable para «saltar al mensaje» desde el panel de fijados.
        return <Message key={m.id} message={m} grouped={grouped} domId={`msg-${m.id}`} />;
      })}
      <div ref={bottomRef} />
    </div>
  );
}