import React, { useState, useRef, useEffect } from "react";
import useStore from "../../store/store.js";
import api from "../../lib/api.js";
import { getSocket } from "../../lib/socket.js";
import { statusClass, formatTime } from "../common.jsx";
import { ensureDeviceKey, getDeviceId, keyFingerprint } from "../../lib/e2e.js";
import { soundsEnabled, setSoundsEnabled } from "../../lib/sounds.js";
import useT from "../../lib/useT.js";
import FriendsModal from "./FriendsModal.jsx";

export default function ModalHost() {
  const modal = useStore((s) => s.modal);
  const closeModal = useStore((s) => s.closeModal);
  if (!modal) return null;

  const common = { onClose: closeModal };
  switch (modal.type) {
    case "createServer": return <CreateServerModal {...common} />;
    case "joinServer": return <JoinServerModal {...common} />;
    case "serverMenu": return <ServerMenuModal {...common} server={modal.props.server} />;
    case "newGroupDm": return <NewGroupDmModal {...common} />;
    case "friends": return <FriendsModal {...common} />;
    case "profile": return <ProfileModal {...common} user={modal.props.user} />;
    case "settings": return <SettingsModal {...common} />;
    case "newChannel": return <NewChannelModal {...common} serverId={modal.props.serverId} initialType={modal.props.type} />;
    case "channelEdit": return <ChannelEditModal {...common} channel={modal.props.channel} />;
    case "deleteAccount": return <DeleteAccountModal {...common} />;
    case "pins": return <PinnedMessagesModal {...common} />;
    default: return null;
  }
}

function Shell({ onClose, children, className = "modal" }) {
  const boxRef = useRef(null);

  // A4 (QA 2026-12-18): los modales tenían role="dialog" + aria-modal pero el
  // <h2> no estaba referenciado → el lector de pantalla no anunciaba el título
  // del diálogo. Se asigna un id al primer encabezado y se enlaza vía
  // aria-labelledby (genérico: sirve para TODOS los modales).
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const h = box.querySelector("h1, h2, h3");
    if (!h) return;
    if (!h.id) h.id = `dlg-title-${Math.random().toString(36).slice(2, 9)}`;
    box.setAttribute("aria-labelledby", h.id);
  }, []);

  // R3-7 (ronda 3): los modales no gestionaban el foco — Tab escapaba al
  // contenido de fondo y Escape no cerraba nada. Ahora: el foco queda
  // TRAPPEADO dentro del modal (Tab/Shift+Tab ciclan internamente), Escape
  // cierra, y al cerrar el foco vuelve al elemento que lo tenía antes.
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const prevFocus = document.activeElement;
    const FOCUSABLE =
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const focusables = () =>
      Array.from(el.querySelectorAll(FOCUSABLE)).filter(
        (n) => n.offsetWidth > 0 || n.offsetHeight > 0 || n === document.activeElement
      );
    const first = focusables()[0];
    if (first) first.focus();
    else {
      el.setAttribute("tabindex", "-1");
      el.focus();
    }

    function onKeyDown(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const list = focusables();
      if (!list.length) return;
      const idx = list.indexOf(document.activeElement);
      if (e.shiftKey) {
        if (idx <= 0) {
          e.preventDefault();
          list[list.length - 1].focus();
        }
      } else if (idx === -1 || idx === list.length - 1) {
        e.preventDefault();
        list[0].focus();
      }
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      if (prevFocus && typeof prevFocus.focus === "function") {
        try {
          prevFocus.focus();
        } catch {}
      }
    };
  }, [onClose]);

  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={boxRef} className={className} role="dialog" aria-modal="true">
        {children}
      </div>
    </div>
  );
}

/* ---------------- Crear servidor ---------------- */
function CreateServerModal({ onClose }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const { createServer, setToast } = useStore();
  const t = useT();

  async function submit() {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await createServer(name.trim());
      onClose();
    } catch (e) {
      setToast(e.message || t("Error al crear"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell onClose={onClose}>
      <h2>{t("Crear un servidor")}</h2>
      <label htmlFor="cs-name">{t("Nombre del servidor")}</label>
      <input id="cs-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus onKeyDown={(e) => e.key === "Enter" && submit()} />
      <div className="actions">
        <button className="btn cancel" onClick={onClose}>{t("Cancelar")}</button>
        <button className="btn confirm" disabled={busy || !name.trim()} onClick={submit}>{t("Crear")}</button>
      </div>
    </Shell>
  );
}

/* ---------------- Unirse por invite ---------------- */
function JoinServerModal({ onClose }) {
  // Si venimos de un enlace /join/CODE, el código queda prellenado
  const [code, setCode] = useState(() => {
    try { return sessionStorage.getItem("disclone:pendingJoin") || ""; } catch { return ""; }
  });
  const [busy, setBusy] = useState(false);
  const { joinServer, setToast } = useStore();
  const t = useT();

  async function submit() {
    if (!code.trim() || busy) return;
    setBusy(true);
    try {
      await joinServer(code.trim());
      try { sessionStorage.removeItem("disclone:pendingJoin"); } catch {}
      onClose();
    } catch (e) {
      setToast(e.message || t("Invite inválido"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell onClose={onClose}>
      <h2>{t("Únete a un servidor")}</h2>
      <label htmlFor="js-code">{t("Código de invite")}</label>
      <input id="js-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder={t("Ej. DLIMnj6Z")} autoFocus onKeyDown={(e) => e.key === "Enter" && submit()} style={{ textTransform: "none" }} />
      <div style={{ color: "var(--text-muted)", fontSize: 12, margin: "6px 0 12px" }}>
        {t("joinHelp1")}<b>{t("menú del servidor → Invite")}</b>{t("joinHelp2")}<b>{t(" no es el nombre de usuario")}</b>{t("joinHelp3")}
      </div>
      <div className="actions">
        <button className="btn cancel" onClick={onClose}>{t("Cancelar")}</button>
        <button className="btn confirm" disabled={busy || !code.trim()} onClick={submit}>{t("Unirse")}</button>
      </div>
    </Shell>
  );
}

/* ---------------- Menú de servidor ---------------- */
function ServerMenuModal({ onClose, server }) {
  const { createChannel, setToast, deleteServer, user } = useStore();
  const t = useT();
  const [tab, setTab] = useState("invite");
  const [invite, setInvite] = useState(null);
  const [chName, setChName] = useState("");
  const [chType, setChType] = useState("text");
  // U-9 (ronda 4): "eliminar servidor" en los ajustes del servidor, con la
  // misma confirmación en 2 pasos que borrar canal (🗑️ → "Sí, eliminar").
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  // El backend exige MANAGE_SERVER (bit 10 del bitmask PERM); el owner siempre
  // lo tiene (ADMINISTRATOR). Mostramos la opción al owner o a quien tenga
  // ese permiso explícito.
  let canDeleteServer = false;
  try {
    if (user && server.ownerId != null && Number(server.ownerId) === Number(user.id)) canDeleteServer = true;
    else canDeleteServer = (BigInt(useStore.getState().serverDetail?.permissions || "0") & (1n << 10n)) > 0n;
  } catch {}

  async function makeInvite() {
    try {
      const { code } = await api.post(`/servers/${server.id}/invite`, {});
      setInvite(code);
      navigator.clipboard?.writeText(`${location.origin}/join/${code}`).catch(() => {});
      setToast(t("Invite copiado al portapapeles"));
    } catch (e) {
      setToast(e.message || t("Error"));
    }
  }

  async function addChannel() {
    if (!chName.trim()) return;
    try {
      await createChannel(server.id, { name: chName.trim(), type: chType });
      setChName("");
      setToast(t("Canal creado"));
    } catch (e) {
      setToast(e.message || t("Error"));
    }
  }

  // U-9: borra el servidor (cascade en el backend) y navega a un MD restante.
  async function removeServer() {
    if (busy) return;
    setBusy(true);
    try {
      await deleteServer(server.id);
      setToast(t("Servidor eliminado"));
      onClose();
    } catch (e) {
      setToast(e.message || t("Error al eliminar"));
      setBusy(false);
      setConfirmDelete(false);
    }
  }

  return (
    <Shell onClose={onClose}>
      <h2>{server.name}</h2>
      <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
        <button className={`btn ${tab === "invite" ? "confirm" : "cancel"}`} onClick={() => setTab("invite")}>{t("Invite")}</button>
        <button className={`btn ${tab === "channel" ? "confirm" : "cancel"}`} onClick={() => setTab("channel")}>{t("Canal")}</button>
        <button className={`btn ${tab === "server" ? "confirm" : "cancel"}`} onClick={() => setTab("server")}>{t("Servidor")}</button>
      </div>

      {tab === "invite" && (
        <div>
          <p style={{ color: "var(--text-muted)", fontSize: 14 }}>
            {t("Comparte el enlace (o solo el código) y la persona entra directa — la app se une automáticamente al abrirlo.")}
          </p>
          <button className="btn confirm" style={{ width: "100%", marginTop: 12 }} onClick={makeInvite}>{t("Crear invite")}</button>
          {invite && (
            <div style={{ marginTop: 12 }}>
              <div style={{ background: "var(--bg-darkest)", padding: 12, borderRadius: 6, textAlign: "center" }}>
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("Código (8 caracteres)")}</div>
                <div style={{ fontSize: 26, fontWeight: 800, letterSpacing: 3, margin: "4px 0 8px" }}>{invite}</div>
                <div style={{ fontSize: 12, color: "var(--text-muted)", wordBreak: "break-all" }}>
                  {location.origin}/join/{invite}
                </div>
              </div>
              <button
                className="btn confirm"
                style={{ width: "100%", marginTop: 8 }}
                onClick={() => {
                  navigator.clipboard?.writeText(`${location.origin}/join/${invite}`).catch(() => {});
                  setToast(t("Enlace copiado"));
                }}
              >
                {t("📋 Copiar enlace")}
              </button>
            </div>
          )}
        </div>
      )}

      {tab === "channel" && (
        <div>
          <label htmlFor="sm-chtype">{t("Tipo")}</label>
          <select id="sm-chtype" value={chType} onChange={(e) => setChType(e.target.value)}>
            <option value="text">{t("Texto")}</option>
            <option value="voice">{t("Voz")}</option>
          </select>
          <label htmlFor="sm-chname">{t("Nombre del canal")}</label>
          <input id="sm-chname" value={chName} onChange={(e) => setChName(e.target.value)} placeholder={t("nuevo-canal")} onKeyDown={(e) => e.key === "Enter" && addChannel()} />
          <button className="btn confirm" style={{ width: "100%", marginTop: 16 }} onClick={addChannel}>{t("Crear canal")}</button>
        </div>
      )}

      {tab === "server" && (
        <div>
          <p style={{ color: "var(--text-muted)", fontSize: 14 }}>
            {t("serverSettingsPre")}<strong>{server.name}</strong>.
          </p>
          {canDeleteServer ? (
            !confirmDelete ? (
              <button className="btn danger" style={{ width: "100%", marginTop: 12 }} onClick={() => setConfirmDelete(true)}>
                {t("🗑️ Eliminar servidor")}
              </button>
            ) : (
              <>
                <p style={{ color: "var(--text-muted)", fontSize: 14, marginTop: 12 }}>
                  {t("deleteServerDesc", { name: server.name })}
                </p>
                <div className="actions" style={{ marginTop: 12 }}>
                  <button className="btn cancel" onClick={() => setConfirmDelete(false)} disabled={busy}>{t("Cancelar")}</button>
                  <button className="btn danger" disabled={busy} onClick={removeServer}>
                    {busy ? t("Eliminando…") : t("yesDelete", { name: server.name })}
                  </button>
                </div>
              </>
            )
          ) : (
            <p style={{ color: "var(--text-muted)", fontSize: 14, marginTop: 12 }}>
              {t("Solo el dueño del servidor (o quien tenga MANAGE_SERVER) puede eliminarlo.")}
            </p>
          )}
        </div>
      )}
    </Shell>
  );
}

/* ---------------- Nuevo MD de grupo ---------------- */
function NewGroupDmModal({ onClose }) {
  const { openGroupDm, user } = useStore();
  const t = useT();
  const [selected, setSelected] = useState([]);
  const [name, setName] = useState("");
  const [q, setQ] = useState("");
  const [searchResults, setSearchResults] = useState([]);
  const searchTimer = useRef(null);

  // candidatos conocidos: miembros de mis servidores + pares de mis MDs
  const candidates = {};
  const state = useStore.getState();
  for (const list of Object.values(state.members || {})) {
    for (const m of list) {
      if (m.userId !== user.id && m.user) candidates[m.userId] = m.user;
    }
  }
  for (const meta of Object.values(state.channelMeta || {})) {
    for (const m of meta.members || []) {
      if (m.id !== user.id) candidates[m.id] = m;
    }
  }
  // fusiona los resultados de búsqueda (cualquier usuario de la app)
  for (const u of searchResults) {
    if (!candidates[u.id]) candidates[u.id] = u;
  }
  const list = Object.values(candidates);

  useEffect(() => {
    clearTimeout(searchTimer.current);
    const query = q.trim();
    if (query.length < 2) {
      setSearchResults([]);
      return;
    }
    searchTimer.current = setTimeout(async () => {
      try {
        const { users } = await api.searchUsers(query);
        setSearchResults(users || []);
      } catch {
        setSearchResults([]);
      }
    }, 300);
    return () => clearTimeout(searchTimer.current);
  }, [q]);

  function toggle(id) {
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  }

  async function submit() {
    if (selected.length === 0) return;
    await openGroupDm(selected, name.trim() || t("Grupo"));
    onClose();
  }

  return (
    <Shell onClose={onClose}>
      <h2>{t("Nuevo grupo")}</h2>
      <label htmlFor="gd-name">{t("Nombre del grupo (opcional)")}</label>
      <input id="gd-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={t("Mi grupo")} />
      <label htmlFor="gd-search">{t("Buscar personas")}</label>
      <input id="gd-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Escribe un nombre de usuario…")} />
      <label style={{ marginTop: 8 }}>{t("selectMembers", { n: selected.length })}</label>
      <div style={{ maxHeight: 240, overflowY: "auto", border: "1px solid var(--divider)", borderRadius: 4 }}>
        {list.length === 0 && <div style={{ padding: 12, color: "var(--text-muted)", fontSize: 14 }}>{t("Escribe arriba para buscar a cualquier usuario, o únete a un servidor primero.")}</div>}
        {list.map((u) => (
          <div key={u.id} className="member-row" onClick={() => toggle(u.id)} style={selected.includes(u.id) ? { background: "var(--bg-active)" } : {}}>
            <input type="checkbox" readOnly checked={selected.includes(u.id)} style={{ width: "auto", marginRight: 8 }} />
            <div className="avatar" style={{ width: 28, height: 28, fontSize: 12 }}>
              {u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : u.username[0].toUpperCase()}
            </div>
            <span>{u.username}</span>
          </div>
        ))}
      </div>
      <div className="actions">
        <button className="btn cancel" onClick={onClose}>{t("Cancelar")}</button>
        <button className="btn confirm" disabled={selected.length === 0} onClick={submit}>{t("createN", { n: selected.length })}</button>
      </div>
    </Shell>
  );
}

/* ---------------- Perfil ---------------- */
function ProfileModal({ onClose, user }) {
  const me = useStore((s) => s.user);
  const { openDm, setToast } = useStore();
  const t = useT();
  const [busy, setBusy] = useState(false);
  if (!user) return null;
  const isMe = me && user.id === me.id;

  async function addFriend() {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api.sendFriendRequest({ userId: user.id });
      setToast(r.autoAccepted
        ? t("friendsAlreadyFriendsWith", { name: r.friend.username })
        : t("friendsReqSentTo", { name: r.to.username }));
    } catch (e) {
      setToast(e.message || t("Error"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell onClose={onClose}>
      <div style={{ textAlign: "center" }}>
        <div className="avatar" style={{ width: 80, height: 80, fontSize: 32, margin: "0 auto 12px", background: "var(--brand)" }}>
          {user.avatarUrl ? <img src={user.avatarUrl} alt="" /> : user.username[0].toUpperCase()}
        </div>
        <h2 style={{ marginBottom: 4 }}>{user.username}</h2>
        <div style={{ color: "var(--text-muted)" }}>{user.tag || `#${user.discriminator}`}</div>
        {user.customStatus && <div style={{ marginTop: 8 }}>💬 {user.customStatus}</div>}
        {user.bio && <div style={{ marginTop: 12, color: "var(--text-normal)", fontSize: 14 }}>{user.bio}</div>}
        <div style={{ marginTop: 8, fontSize: 12, color: "var(--text-muted)" }}>
          {t("Estado: ")}<span className={`status-dot ${statusClass(user.status)}`} style={{ position: "static", display: "inline-block", verticalAlign: "middle" }} /> {user.status}
        </div>
      </div>
      <div className="actions" style={{ justifyContent: "center" }}>
        <button className="btn cancel" onClick={onClose}>{t("Cerrar")}</button>
        {!isMe && (
          <button className="btn confirm" disabled={busy} onClick={addFriend}>
            {busy ? "…" : t("+ Añadir amigo")}
          </button>
        )}
        {!isMe && (
          <button className="btn confirm" onClick={() => { openDm(user.id); onClose(); }}>{t("Enviar mensaje")}</button>
        )}
      </div>
    </Shell>
  );
}

/* ---------------- Configuración ---------------- */
const STATUS_OPTS = [
  ["online", "En línea"],
  ["idle", "Ausente"],
  ["dnd", "No molestar"],
  ["invisible", "Invisible"],
];

// R3-8 (ronda 3): secciones de Notificaciones (U-1: efectos de sonido) y
// Seguridad (clave E2E del dispositivo). El botón "Cerrar" ya NO lleva la
// clase `active` (se pintaba como pestaña seleccionada con opacity 0.5).
function NotificationsSection() {
  const [enabled, setEnabled] = useState(() => soundsEnabled());
  const t = useT();
  return (
    <>
      <h3>{t("Notificaciones")}</h3>
      <div className="field setting-row">
        <div>
          <label htmlFor="set-sounds">{t("Efectos de sonido")}</label>
          <div style={{ color: "var(--text-muted)", fontSize: 12, marginTop: 2 }}>
            {t("Sonidos al enviar/recibir mensajes, menciones y entrada/salida de canales de voz (estilo Discord, generados localmente).")}
          </div>
        </div>
        <input
          id="set-sounds"
          type="checkbox"
          checked={enabled}
          onChange={(e) => {
            setEnabled(e.target.checked);
            setSoundsEnabled(e.target.checked);
          }}
          aria-label={t("Activar efectos de sonido")}
        />
      </div>
      <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
        {t("La preferencia se guarda en este dispositivo.")}
      </div>
    </>
  );
}

// U-10 (ronda 4): selector de idioma. El valor por defecto se detecta del
// navegador (navigator.language) en lib/i18n.js; aquí el usuario puede
// cambiarlo y la UI entera se re-renderiza al instante (store.lang + useT).
function LanguageSection() {
  const lang = useStore((s) => s.lang);
  const setLang = useStore((s) => s.setLang);
  const t = useT();
  return (
    <>
      <h3>{t("Idioma")}</h3>
      <div className="field">
        <label htmlFor="set-lang">{t("Idioma")}</label>
        <select id="set-lang" value={lang} onChange={(e) => setLang(e.target.value)}>
          <option value="es">Español</option>
          <option value="en">English</option>
        </select>
      </div>
      <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
        {t("Elige el idioma de la interfaz.")}
        <br />
        {t("El idioma por defecto es el del navegador; tu elección se guarda en este dispositivo.")}
      </div>
    </>
  );
}

function SecuritySection() {
  const [info, setInfo] = useState(null);
  const t = useT();
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const pub = await ensureDeviceKey();
        const fp = pub ? await keyFingerprint(pub) : null;
        if (alive) setInfo({ pub, fp, deviceId: getDeviceId() });
      } catch {
        if (alive) setInfo({ pub: null });
      }
    })();
    return () => {
      alive = false;
    };
  }, []);
  return (
    <>
      <h3>{t("Seguridad")}</h3>
      <div className="field">
        <label>{t("Cifrado de extremo a extremo (MD)")}</label>
        <div style={{ color: "var(--text-muted)", fontSize: 13, lineHeight: 1.5 }}>
          {t("Los mensajes directos se cifran en este navegador con X25519; la clave privada nunca sale del dispositivo. Cada dispositivo registra SU clave (Configuración → claves por dispositivo), así que cambiar de navegador no borra el historial de tus MD.")}
        </div>
      </div>
      {info?.fp && (
        <div className="field">
          <label>{t("Huella de tu clave pública (para verificación manual)")}</label>
          <div className="key-fingerprint">{info.fp}</div>
          <div style={{ color: "var(--text-muted)", fontSize: 11, marginTop: 4, wordBreak: "break-all" }}>
            {t("deviceIdLabel", { id: info.deviceId })}
          </div>
        </div>
      )}
      {!info && <div style={{ color: "var(--text-muted)", fontSize: 13 }}>{t("Cargando…")}</div>}
    </>
  );
}

function SettingsModal({ onClose }) {
  const me = useStore((s) => s.user);
  const { setToast, openModal } = useStore();
  const t = useT();
  const [tab, setTab] = useState("perfil");
  const [username, setUsername] = useState(me?.username || "");
  const [bio, setBio] = useState(me?.bio || "");
  const [customStatus, setCustomStatus] = useState(me?.customStatus || "");
  const [status, setStatus] = useState(me?.status || "online");
  const [saving, setSaving] = useState(false);
  const fileRef = useRef(null);

  async function save() {
    if (saving) return;
    setSaving(true);
    try {
      const { user } = await api.updateMe({ username, bio, customStatus, status });
      useStore.setState({ user });
      const s = getSocket();
      if (s) s.emit("presence:set", { status, customStatus });
      setToast(t("Perfil guardado"));
    } catch (e) {
      setToast(e.message || t("Error al guardar"));
    } finally {
      setSaving(false);
    }
  }

  async function onAvatar(e) {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const { avatarUrl } = await api.uploadAvatar(f);
      useStore.setState({ user: { ...useStore.getState().user, avatarUrl } });
      setToast(t("Avatar actualizado"));
    } catch (err) {
      setToast(err.message || t("Error"));
    }
  }

  return (
    <Shell onClose={onClose} className="modal settings">
      <div className="tabs">
        <button className={tab === "perfil" ? "active" : ""} onClick={() => setTab("perfil")}>{t("Mi perfil")}</button>
        <button className={tab === "notificaciones" ? "active" : ""} onClick={() => setTab("notificaciones")}>{t("Notificaciones")}</button>
        <button className={tab === "seguridad" ? "active" : ""} onClick={() => setTab("seguridad")}>{t("Seguridad")}</button>
        <button className={tab === "idioma" ? "active" : ""} onClick={() => setTab("idioma")}>{t("Idioma")}</button>
        <button className="tab-close" onClick={onClose} title={t("Cerrar configuración")}>{t("✕ Cerrar")}</button>
      </div>
      <div className="content">
        {tab === "perfil" && (
          <>
            <h3>{t("Mi perfil")}</h3>

            <div className="avatar-upload">
              <div className="avatar-preview" onClick={() => fileRef.current?.click()}>
                {me?.avatarUrl ? <img src={me.avatarUrl} alt="" /> : me?.username?.[0]?.toUpperCase()}
              </div>
              <input ref={fileRef} type="file" accept="image/*" hidden onChange={onAvatar} />
              <div style={{ color: "var(--text-muted)", fontSize: 13 }}>{t("Haz clic en el avatar para cambiarlo")}</div>
            </div>

            <div className="field">
              <label htmlFor="set-username">{t("Nombre de usuario")}</label>
              <input id="set-username" value={username} onChange={(e) => setUsername(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="set-status">{t("Estado")}</label>
              <select id="set-status" value={status} onChange={(e) => setStatus(e.target.value)}>
                {STATUS_OPTS.map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="set-customstatus">{t("Estado personalizado")}</label>
              <input id="set-customstatus" value={customStatus} onChange={(e) => setCustomStatus(e.target.value)} placeholder={t("Lo que andas haciendo…")} />
            </div>
            <div className="field">
              <label htmlFor="set-bio">{t("Biografía (About me)")}</label>
              <textarea id="set-bio" value={bio} onChange={(e) => setBio(e.target.value)} rows={3} />
            </div>

            <div style={{ marginTop: 24, borderTop: "1px solid var(--divider)", paddingTop: 16 }}>
              <h3 style={{ color: "var(--red)", marginBottom: 8 }}>{t("Zona de peligro")}</h3>
              <button className="btn danger" style={{ width: "100%" }} onClick={() => openModal("deleteAccount")}>
                {t("🗑️ Eliminar mi cuenta")}
              </button>
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 6 }}>
                {t("Borra tus mensajes, avatar y todos tus datos. Es permanente.")}
              </div>
            </div>

            <div className="actions">
              <button className="btn cancel" onClick={onClose}>{t("Cancelar")}</button>
              <button className="btn confirm" disabled={saving} onClick={save}>{saving ? t("Guardando…") : t("Guardar cambios")}</button>
            </div>
          </>
        )}
        {tab === "notificaciones" && <NotificationsSection />}
        {tab === "seguridad" && <SecuritySection />}
        {tab === "idioma" && <LanguageSection />}
      </div>
    </Shell>
  );
}

/* ---------------- Crear canal (barra lateral) ---------------- */
function NewChannelModal({ onClose, serverId, initialType = "text" }) {
  const { createChannel, setToast } = useStore();
  const t = useT();
  const [name, setName] = useState("");
  const [type, setType] = useState(initialType === "voice" ? "voice" : "text");
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await createChannel(serverId, { name: name.trim(), type });
      setToast(t("Canal creado"));
      onClose();
    } catch (e) {
      setToast(e.message || t("Error al crear el canal"));
      setBusy(false);
    }
  }

  return (
    <Shell onClose={onClose}>
      <h2>{t("Crear canal")}</h2>
      <label htmlFor="nc-type">{t("Tipo de canal")}</label>
      <select id="nc-type" value={type} onChange={(e) => setType(e.target.value)}>
        <option value="text">{t("Texto")}</option>
        <option value="voice">{t("Voz")}</option>
      </select>
      <label htmlFor="nc-name">{t("Nombre del canal")}</label>
      <input
        id="nc-name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={t("canal-nuevo")}
        autoFocus
        onKeyDown={(e) => e.key === "Enter" && submit()}
      />
      <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 6 }}>
        {t("Los espacios se convierten en guiones y los caracteres especiales se ignoran (estilo Discord).")}
      </div>
      <div className="actions">
        <button className="btn cancel" onClick={onClose}>{t("Cancelar")}</button>
        <button className="btn confirm" disabled={!name.trim() || busy} onClick={submit}>
          {busy ? t("Creando…") : t("Crear canal")}
        </button>
      </div>
    </Shell>
  );
}

/* ---------------- Editar / borrar canal o grupo ---------------- */
function ChannelEditModal({ onClose, channel }) {
  const { renameChannel, deleteChannel, setToast } = useStore();
  const t = useT();
  const [name, setName] = useState(channel?.name || "");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const isGroup = channel?.type === "group_dm";
  const label = isGroup ? t("grupo") : t("canal");

  async function save() {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await renameChannel(channel.id, { name: name.trim() });
      setToast(isGroup ? t("Grupo renombrado") : t("Canal renombrado"));
      onClose();
    } catch (e) {
      setToast(e.message || t("Error al renombrar"));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (busy) return;
    setBusy(true);
    try {
      await deleteChannel(channel.id);
      setToast(isGroup ? t("Grupo eliminado") : t("Canal eliminado"));
      onClose();
    } catch (e) {
      setToast(e.message || t("Error al eliminar"));
      setBusy(false);
      setConfirmDelete(false);
    }
  }

  if (!channel) return null;
  return (
    <Shell onClose={onClose}>
      <h2>{confirmDelete ? t("deleteLabel", { x: label }) : t("editLabel", { x: label })}</h2>
      {!confirmDelete ? (
        <>
          <label htmlFor="ce-name">{t("Nombre")}</label>
          <input id="ce-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus onKeyDown={(e) => e.key === "Enter" && save()} />
          <div className="actions">
            <button className="btn cancel" onClick={onClose}>{t("Cerrar")}</button>
            <button className="btn danger" onClick={() => setConfirmDelete(true)}>{t("🗑️ Eliminar")}</button>
            <button className="btn confirm" disabled={!name.trim() || busy} onClick={save}>
              {busy ? t("Guardando…") : t("Guardar")}
            </button>
          </div>
        </>
      ) : (
        <>
          <p style={{ color: "var(--text-muted)", fontSize: 14 }}>
            {isGroup
              ? t("delDescGroup")
              : t("delDescChannel", { name: channel.name })}
          </p>
          <div className="actions">
            <button className="btn cancel" onClick={() => setConfirmDelete(false)} disabled={busy}>{t("Cancelar")}</button>
            <button className="btn danger" disabled={busy} onClick={remove}>
              {busy ? t("Eliminando…") : t("yesDelete", { name: label })}
            </button>
          </div>
        </>
      )}
    </Shell>
  );
}

/* ---------------- Eliminar cuenta ---------------- */
function DeleteAccountModal({ onClose }) {
  const { deleteAccount } = useStore();
  const t = useT();
  const [password, setPassword] = useState("");
  const [confirmText, setConfirmText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  async function submit() {
    if (busy) return;
    setErr(null);
    if (!password) return setErr(t("deleteTypePassword"));
    if (confirmText.trim().toUpperCase() !== "ELIMINAR") return setErr(t("deleteTypeWord"));
    setBusy(true);
    try {
      await deleteAccount(password);
      // El store queda limpio: la app muestra la pantalla de login
    } catch (e) {
      setErr(e.message || t("No se pudo eliminar la cuenta"));
      setBusy(false);
    }
  }

  return (
    <Shell onClose={onClose}>
      <h2 style={{ color: "var(--red)" }}>{t("Eliminar cuenta")}</h2>
      <p style={{ color: "var(--text-muted)", fontSize: 14 }}>
        {t("Esto es PERMANENTE y no se puede deshacer: se borran tus mensajes, tu avatar, la propiedad de tus servidores (se transfiere o elimina) y todos tus datos.")}
      </p>
      <label htmlFor="da-pass">{t("Tu contraseña")}</label>
      <input id="da-pass" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
      <label style={{ marginTop: 8 }} htmlFor="da-confirm">
        {t("deletePre")}<b>ELIMINAR</b>{t("deletePost")}
      </label>
      <input id="da-confirm" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder="ELIMINAR" onKeyDown={(e) => e.key === "Enter" && submit()} />
      {err && <div style={{ color: "var(--red)", fontSize: 13, marginTop: 8 }}>{err}</div>}
      <div className="actions">
        <button className="btn cancel" onClick={onClose} disabled={busy}>{t("Volver")}</button>
        {/* P2-11 (QA 2026-12-18): el botón era SIEMPRE clicable (la API
            validaba, pero el clic inútil llegaba al servidor). Ahora se
            habilita solo con contraseña + «ELIMINAR» escrito. */}
        <button
          className="btn danger"
          disabled={busy || !password || confirmText.trim().toUpperCase() !== "ELIMINAR"}
          onClick={submit}
        >
          {busy ? t("Eliminando…") : t("Eliminar mi cuenta definitivamente")}
        </button>
      </div>
    </Shell>
  );
}

/* ---------------- Mensajes fijados (B1 QA 2026-12-18) ---------------- */
// El endpoint GET /channels/:id/pins existía desde el principio pero la UI
// nunca lo usaba: ahora hay panel 📌 en la cabecera del chat con listado,
// salto al mensaje y unpin. La caché `pins` del store se sincroniza en vivo
// vía message:update (pin/unpin desde cualquier cliente).
function PinnedMessagesModal({ onClose }) {
  const currentChannelId = useStore((s) => s.currentChannelId);
  const pins = useStore((s) => (currentChannelId ? s.pins[currentChannelId] : null));
  const { loadPins, pinMessage, jumpToMessage } = useStore();
  const t = useT();
  const [busyId, setBusyId] = useState(null);

  // Refresca al abrir (la caché puede estar vacía si se fijó en otra pestaña).
  useEffect(() => {
    if (currentChannelId != null) loadPins(currentChannelId);
  }, [currentChannelId, loadPins]);

  const list = pins || [];

  async function unpin(id) {
    setBusyId(id);
    try {
      await pinMessage(id); // toggle → des-fija
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Shell onClose={onClose}>
      <h2>{t("Mensajes fijados")}</h2>
      {list.length === 0 ? (
        <p style={{ color: "var(--text-muted)", fontSize: 14 }}>
          {t("No hay mensajes fijados. Pasa el ratón sobre un mensaje y pulsa 📌 para fijarlo.")}
        </p>
      ) : (
        <div className="pins-list" style={{ maxHeight: "50vh", overflowY: "auto" }}>
          {list.map((m) => (
            <div key={m.id} className="pin-item">
              <div className="pin-item-head">
                <strong>{m.author?.username || t("Usuario")}</strong>
                <span className="timestamp" style={{ color: "var(--text-muted)", fontSize: 12 }}>
                  {formatTime(m.createdAt)}
                </span>
              </div>
              <div className="pin-item-body">
                {m.content || t("📎 archivo adjunto")}
              </div>
              <div className="actions" style={{ marginTop: 6 }}>
                <button
                  className="btn cancel"
                  onClick={() => {
                    onClose();
                    jumpToMessage(m.channelId, m.id);
                  }}
                >
                  {t("Ir al mensaje")}
                </button>
                <button
                  className="btn confirm"
                  disabled={busyId === m.id}
                  onClick={() => unpin(m.id)}
                >
                  {t("Quitar de fijados")}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="actions">
        <button className="btn cancel" onClick={onClose}>{t("Cerrar")}</button>
      </div>
    </Shell>
  );
}