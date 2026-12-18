import React, { useState, useEffect } from "react";
import useStore from "../../store/store.js";
import { Avatar, formatTime } from "../common.jsx";
import { replyPreview } from "../../lib/replyCache.js";
import useT from "../../lib/useT.js";

const QUICK_EMOJIS = ["👍", "❤️", "😂", "🎉", "😮", "😢", "🔥", "👀"];

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// R3-4 (ronda 3): previsualización del mensaje citado (reply). Antes se
// pintaba "↩️ Respondiendo a mensaje #398" (ID crudo). Ahora se resuelve el
// mensaje original —desde el histórico cargado o vía GET /api/messages/:id
// (con caché en lib/replyCache.js)— y se muestra "↩ autor: fragmento".
// Los mensajes E2E de DM se descifran vía store.previewMessage.
function ReplyPreview({ replyTo, channelId }) {
  const previewMessage = useStore((s) => s.previewMessage);
  const t = useT();
  const [ref, setRef] = useState(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      // 1) ¿está ya en el histórico cargado de este canal?
      const msgs = useStore.getState().messages[channelId] || [];
      const local = msgs.find((m) => m.id === replyTo);
      if (local) {
        const p = await previewMessage(local);
        if (alive) setRef(p);
        return;
      }
      // 2) pedirlo al servidor (caché incluida) y descifrar si es E2E
      const m = await replyPreview(replyTo);
      if (!alive) return;
      setRef(m ? await previewMessage(m) : null);
    })();
    return () => {
      alive = false;
    };
  }, [replyTo, channelId, previewMessage]);

  if (!ref) {
    // aún cargando / mensaje inexistente o sin acceso: degradación honesta
    return <div className="reply-ref">{t("replyLoading", { id: replyTo })}</div>;
  }
  const snippet = ref.content
    ? ref.content.length > 90
      ? ref.content.slice(0, 90) + "…"
      : ref.content
    : ref.attachments?.length
      ? t("📎 archivo adjunto")
      : t("(mensaje vacío)");
  return (
    <div className="reply-ref">
      ↩️ <strong>{ref.author?.username || t("Usuario")}</strong>: {snippet}
    </div>
  );
}

export default function Message({ message, grouped, domId }) {
  const user = useStore((s) => s.user);
  const dmChannels = useStore((s) => s.dmChannels);
  const serverDetail = useStore((s) => s.serverDetail);
  const { react, deleteMessage, editMessage, pinMessage, setReplyTo, openModal } = useStore();
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(message.content);
  const [showEmoji, setShowEmoji] = useState(false);
  // R3-6 (ronda 3): imágenes cuyo src falla ( MIME canónico pero contenido no
  // renderizable, p. ej. un HTML guardado como .png) ya NO desaparecen con
  // display:none — se degradan a tarjeta de archivo con nombre/tamaño/descarga.
  const [brokenImgs, setBrokenImgs] = useState(() => ({}));

  const isMe = message.authorId === user?.id;
  const author = message.author;

  // Pentest #3: el botón 📌 se mostraba a TODOS (y el servidor aceptaba el
  // pin de cualquier usuario autenticado). La UI refleja ahora la política
  // del servidor: puedes fijar si es tuyo, si es un DM, o si tienes
  // MANAGE_MESSAGES (bit 7) en el canal de servidor.
  const isDmChannel = dmChannels.some((c) => c.id === message.channelId);
  const isServerChannel = !!serverDetail?.channels?.some((c) => c.id === message.channelId);
  let canPin = isMe || isDmChannel;
  if (!canPin && isServerChannel) {
    try {
      canPin = (BigInt(serverDetail.permissions || "0") & (1n << 7n)) > 0n;
    } catch { canPin = false; }
  }

  async function handleEdit() {
    if (!editText.trim() || editText === message.content) {
      setEditing(false);
      return;
    }
    await editMessage(message.id, editText.trim());
    setEditing(false);
  }

  function renderAttachments() {
    if (!message.attachments || message.attachments.length === 0) return null;
    return (
      <div className="attachments">
        {message.attachments.map((a) => {
          // ⚠️ mime puede venir null/vacío en filas antiguas: sin la guarda,
          // a.mime.startsWith(...) lanzaba TypeError y el mensaje no renderizaba.
          const mime = String(a.mime || "");
          if (mime.startsWith("image/")) {
            // R3-6: si la imagen no se puede renderizar, tarjeta de archivo.
            if (brokenImgs[a.id]) return <FileCard key={a.id} a={a} />;
            return (
              <img
                key={a.id}
                src={a.url}
                alt={a.filename}
                loading="lazy"
                onClick={() => window.open(a.url, "_blank")}
                onError={() => setBrokenImgs((s) => ({ ...s, [a.id]: true }))}
              />
            );
          }
          if (mime.startsWith("video/")) {
            return <video key={a.id} src={a.url} controls playsInline preload="metadata" style={{ maxWidth: 420, maxHeight: 300, borderRadius: 8 }} />;
          }
          if (mime.startsWith("audio/")) {
            return <audio key={a.id} src={a.url} controls preload="metadata" style={{ maxWidth: 420 }} />;
          }
          return <FileCard key={a.id} a={a} />;
        })}
      </div>
    );
  }

  function renderReactions() {
    if (!message.reactions || message.reactions.length === 0) return null;
    return (
      <div className="reactions">
        {message.reactions.map((r) => {
          const mine = r.users.includes(user?.id);
          return (
            <button
              key={r.emoji}
              className={`reaction ${mine ? "mine" : ""}`}
              onClick={() => react(message.id, r.emoji)}
              title={t("reactions", { n: r.users.length })}
            >
              <span>{r.emoji}</span>
              <span className="count">{r.users.length}</span>
            </button>
          );
        })}
      </div>
    );
  }

  if (grouped) {
    return (
      <div className="message" id={domId}>
        <div style={{ width: 40, flexShrink: 0 }} />
        <div className="body">
          {editing ? (
            <EditBox value={editText} setValue={setEditText} onSave={handleEdit} onCancel={() => setEditing(false)} />
          ) : (
            <>
              {message.pinned && <PinnedFlag />}
              {message.content ? <div className="content">{message.content}</div> : null}
              {renderAttachments()}
              {renderReactions()}
            </>
          )}
          <HoverActions
            onReply={() => setReplyTo(message)}
            onEdit={isMe ? () => { setEditing(true); setEditText(message.content); } : null}
            onDelete={isMe ? () => deleteMessage(message.id) : null}
            onPin={canPin ? () => pinMessage(message.id) : null}
            onReact={() => setShowEmoji((v) => !v)}
            showEmoji={showEmoji}
            onPickEmoji={(e) => { react(message.id, e); setShowEmoji(false); }}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="message" id={domId}>
      <div className="avatar" onClick={() => author && openModal("profile", { user: author })}>
        {author?.avatarUrl ? <img src={author.avatarUrl} alt="" /> : (author?.username || "?")[0].toUpperCase()}
      </div>
      <div className="body">
        {message.replyTo && (
          <ReplyPreview replyTo={message.replyTo} channelId={message.channelId} />
        )}
        <div className="msg-header">
          <span className="author" onClick={() => author && openModal("profile", { user: author })}>
            {author?.username || t("Usuario")}
          </span>
          <span className="timestamp">{formatTime(message.createdAt)}</span>
        </div>
        {editing ? (
          <EditBox value={editText} setValue={setEditText} onSave={handleEdit} onCancel={() => setEditing(false)} />
        ) : (
          <>
            {message.pinned && <PinnedFlag />}
            {message.content || message.editedAt ? (
              <div className="content">
                {message.content}
                {message.editedAt && <span className="edited">{t("(editado)")}</span>}
              </div>
            ) : null}
            {renderAttachments()}
            {renderReactions()}
          </>
        )}
        <HoverActions
          onReply={() => setReplyTo(message)}
          onEdit={isMe ? () => { setEditing(true); setEditText(message.content); } : null}
          onDelete={isMe ? () => deleteMessage(message.id) : null}
          onPin={canPin ? () => pinMessage(message.id) : null}
          onReact={() => setShowEmoji((v) => !v)}
          showEmoji={showEmoji}
          onPickEmoji={(e) => { react(message.id, e); setShowEmoji(false); }}
        />
      </div>
    </div>
  );
}

// B1 (QA 2026-12-18): indicador de mensaje fijado — antes el pin solo se
// veía en el botón 📌 de las acciones hover; un mensaje fijado era indistinguible.
function PinnedFlag() {
  const t = useT();
  return (
    <div className="pinned-flag" title={t("Mensaje fijado")}>
      📌 <span>{t("Mensaje fijado")}</span>
    </div>
  );
}

// R3-6 (ronda 3): tarjeta de archivo — sustituto de los adjuntos no
// renderizables (imagen rota) y presentación de los demás tipos de archivo.
// Muestra nombre + tamaño + descarga explícita.
function FileCard({ a }) {
  const t = useT();
  const size = formatBytes(a.size);
  return (
    <a className="file" href={a.url} download={a.filename} target="_blank" rel="noreferrer" title={t("Descargar adjunto")}>
      📎 <span className="file-name">{a.filename}</span>
      {size && <span className="file-size">{size}</span>}
      <span className="file-dl">{t("⬇ descargar")}</span>
    </a>
  );
}

function EditBox({ value, setValue, onSave, onCancel }) {
  const t = useT();
  return (
    <div>
      <textarea
        autoFocus
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSave(); }
          if (e.key === "Escape") onCancel();
        }}
        style={{
          width: "100%", background: "var(--input-bg)", color: "var(--text-normal)",
          border: "1px solid var(--brand)", borderRadius: 4, padding: 8, resize: "none", minHeight: 60,
        }}
      />
      <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
        {t("escape para cancelar · enter para guardar")}
      </div>
    </div>
  );
}

function HoverActions({ onReply, onEdit, onDelete, onPin, onReact, showEmoji, onPickEmoji }) {
  const t = useT();
  return (
    <>
      <div className="hover-actions">
        <button title={t("Reaccionar")} onClick={onReact}>😀</button>
        <button title={t("Responder")} onClick={onReply}>↩️</button>
        {onPin && <button title={t("Fijar")} onClick={onPin}>📌</button>}
        {onEdit && <button title={t("Editar")} onClick={onEdit}>✏️</button>}
        {onDelete && <button title={t("Borrar")} onClick={onDelete}>🗑️</button>}
      </div>
      {showEmoji && (
        <div className="emoji-picker" style={{ position: "absolute", bottom: "100%", right: 40, width: 260, height: "auto" }}>
          <div className="emoji-grid" style={{ gridTemplateColumns: "repeat(8,1fr)" }}>
            {QUICK_EMOJIS.map((e) => (
              <button key={e} onClick={() => onPickEmoji(e)}>{e}</button>
            ))}
          </div>
        </div>
      )}
    </>
  );
}