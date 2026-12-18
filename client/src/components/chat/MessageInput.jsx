import React, { useRef, useState, useEffect } from "react";
import useStore from "../../store/store.js";
import { getSocket } from "../../lib/socket.js";
import useT from "../../lib/useT.js";

const EMOJIS = ["😀","😂","🥲","😍","🤩","😎","🤔","😴","😭","😤","👍","👎","👏","🙌","🔥","✨","🎉","❤️","💜","💯","🚀","👀","🙏","💪"];

// DEBE coincidir con la whitelist del servidor (server/lib/upload.js):
// validar aquí da feedback inmediato; el servidor vuelve a validarlo siempre.
const ALLOWED_MIMES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp",
  "video/mp4", "video/webm", "video/quicktime",
  "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/ogg",
  "audio/webm", "audio/mp4", "audio/aac",
  "application/pdf",
  "text/plain", "text/markdown", "text/csv",
  "application/zip",
]);
const MAX_FILES = 10;
const MAX_SIZE = 25 * 1024 * 1024; // 25 MB, igual que el servidor
const ACCEPT = [...ALLOWED_MIMES].join(",");

export default function MessageInput() {
  const currentChannel = useStore((s) => s.currentChannel);
  const currentChannelId = useStore((s) => s.currentChannelId);
  const replyTo = useStore((s) => s.replyTo);
  const user = useStore((s) => s.user);
  const channelMeta = useStore((s) => (currentChannelId ? s.channelMeta[currentChannelId] : null));
  const { sendMessage, sendFiles, setReplyTo, setToast } = useStore();
  const t = useT();

  const [text, setText] = useState("");
  const [files, setFiles] = useState([]); // [{ file, previewUrl }]
  const [showEmoji, setShowEmoji] = useState(false);
  const [sending, setSending] = useState(false);
  const taRef = useRef(null);
  const fileRef = useRef(null);
  const typingTimer = useRef(null);
  const isTypingRef = useRef(false);
  const filesRef = useRef(files);
  filesRef.current = files;

  // clear compose state when switching channels
  useEffect(() => {
    setText("");
    setFiles((prev) => {
      prev.forEach((x) => x.previewUrl && URL.revokeObjectURL(x.previewUrl));
      return [];
    });
    setShowEmoji(false);
  }, [currentChannelId]);

  // cleanup de object URLs al desmontar
  useEffect(() => () => {
    filesRef.current.forEach((x) => x.previewUrl && URL.revokeObjectURL(x.previewUrl));
  }, []);

  function autoGrow() {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
  }

  function emitTyping() {
    const s = getSocket();
    if (!s || !currentChannelId) return;
    if (!isTypingRef.current) {
      isTypingRef.current = true;
      s.emit("typing", { channelId: currentChannelId, isTyping: true });
    }
    clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => {
      isTypingRef.current = false;
      s.emit("typing", { channelId: currentChannelId, isTyping: false });
    }, 1500);
  }

  function onChange(e) {
    setText(e.target.value);
    autoGrow();
    if (e.target.value) emitTyping();
  }

  function onPickFiles(e) {
    const picked = Array.from(e.target.files || []);
    e.target.value = "";
    const rejected = [];
    const accepted = [];
    for (const f of picked) {
      if (!ALLOWED_MIMES.has(f.type)) { rejected.push(f.name); continue; }
      if (f.size > MAX_SIZE) { rejected.push(t("fileTooBig", { name: f.name })); continue; }
      accepted.push({
        file: f,
        previewUrl: f.type.startsWith("image/") ? URL.createObjectURL(f) : null,
      });
    }
    if (rejected.length) {
      setToast(t("filesRejected", { list: rejected.join(", ") }));
    }
    if (accepted.length) {
      setFiles((prev) => {
        const next = [...prev, ...accepted];
        // límite estilo Discord: máx. 10 archivos (libera las previews descartadas)
        while (next.length > MAX_FILES) {
          const removed = next.pop();
          if (removed.previewUrl) URL.revokeObjectURL(removed.previewUrl);
        }
        return next;
      });
    }
  }

  function removeFile(idx) {
    setFiles((prev) => {
      const target = prev[idx];
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((_, i) => i !== idx);
    });
  }

  async function submit() {
    if (sending) return;
    const content = text.trim();
    if (!content && files.length === 0) return;
    setSending(true);
    try {
      if (files.length > 0) {
        // TODOS los archivos + el caption en UN solo mensaje (como Discord).
        // Antes: un mensaje por archivo y el texto solo iba con el primero.
        await sendFiles(files.map((x) => x.file), content);
        files.forEach((x) => x.previewUrl && URL.revokeObjectURL(x.previewUrl));
      } else {
        await sendMessage(content, replyTo?.id || null);
      }
      setText("");
      setFiles([]);
      setReplyTo(null);
      setShowEmoji(false);
      if (taRef.current) taRef.current.style.height = "auto";
      // stop typing indicator
      const s = getSocket();
      if (s) {
        isTypingRef.current = false;
        clearTimeout(typingTimer.current);
        s.emit("typing", { channelId: currentChannelId, isTyping: false });
      }
    } catch (e) {
      setToast(e.message || t("sendFailed"));
    } finally {
      setSending(false);
    }
  }

  function onKeyDown(e) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  if (!currentChannel || !currentChannelId) return null;
  const isDm = currentChannel.type === "dm" || currentChannel.type === "group_dm";
  // ⚠️ Antes el placeholder de MD mostraba TU propio username (user?.username)
  // en vez del del destinatario. En grupo se muestra el nombre del grupo.
  const peer = channelMeta?.members?.find((m) => m.id !== user?.id);
  const placeholder = isDm
    ? currentChannel.type === "dm"
      ? t("phDm", { name: peer?.username || t("usuario") })
      : t("phGroup", { name: currentChannel.name || t("Grupo") })
    : t("phChannel", { name: currentChannel.name });

  return (
    <div className="input-wrap input-container">
      {replyTo && (
        <div className="reply-bar">
          <span>{t("replyingTo_pre")}<strong>{replyTo.author?.username || t("mensaje")} </strong>#{replyTo.id}</span>
          <button onClick={() => setReplyTo(null)} title={t("Cancelar")}>✕</button>
        </div>
      )}

      {files.length > 0 && (
        <div className="pending-files">
          {files.map((x, i) => (
            <span key={i} className="pf">
              {x.previewUrl ? (
                <img src={x.previewUrl} alt="" style={{ width: 40, height: 40, objectFit: "cover", borderRadius: 4 }} />
              ) : (
                <span>📎</span>
              )}
              <span style={{ maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{x.file.name}</span>
              <span style={{ color: "var(--text-muted)" }}>({Math.max(1, Math.round(x.file.size / 1024))} KB)</span>
              <button onClick={() => removeFile(i)} title={t("Quitar")} style={{ marginLeft: 4 }}>✕</button>
            </span>
          ))}
        </div>
      )}

      <div className="input-box">
        <button className="attach-btn" title={t("Adjuntar archivo")} onClick={() => fileRef.current?.click()}>➕</button>
        <input ref={fileRef} type="file" multiple hidden accept={ACCEPT} onChange={onPickFiles} />

        <textarea
          ref={taRef}
          rows={1}
          value={text}
          onChange={onChange}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
        />

        <button className="emoji-btn" title={t("Emoji")} onClick={() => setShowEmoji((v) => !v)}>😀</button>
        <button
          className="attach-btn"
          title={t("Enviar")}
          onClick={submit}
          style={{ color: text.trim() || files.length ? "var(--brand)" : "var(--text-muted)" }}
        >
          ➤
        </button>
      </div>

      {showEmoji && (
        <div className="emoji-picker">
          <div className="emoji-grid">
            {EMOJIS.map((e) => (
              <button key={e} onClick={() => { setText((prev) => prev + e); setShowEmoji(false); taRef.current?.focus(); }}>
                {e}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}