import React, { useState, useEffect, useRef } from "react";
import useStore from "../../store/store.js";
import api from "../../lib/api.js";
import { statusClass } from "../common.jsx";
import useT from "../../lib/useT.js";

/**
 * Discord-style "Amigos" modal:
 *  - Search users by name and send/accept requests
 *  - View friends with a "Mensaje" button (opens a direct DM, E2E encrypted if applicable)
 *  - Manage incoming/outgoing requests
 */
export default function FriendsModal({ onClose }) {
  const me = useStore((s) => s.user);
  const onlineUsers = useStore((s) => s.onlineUsers);
  const myServers = useStore((s) => s.servers);
  const { openDm, setToast } = useStore();
  const t = useT();

  const [tab, setTab] = useState("amigos"); // amigos | solicitudes | buscar
  const [data, setData] = useState({ friends: [], incoming: [], outgoing: [] });
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");
  const [results, setResults] = useState(null);
  const [adding, setAdding] = useState({}); // userId -> true while sending
  const [pickerFor, setPickerFor] = useState(null); // userId -> "add to server" selector
  const searchTimer = useRef(null);

  async function refresh() {
    try {
      const d = await api.friends();
      setData({ friends: d.friends || [], incoming: d.incoming || [], outgoing: d.outgoing || [] });
      // R3-9: the rail badge (👥 icon) stays in sync with the real list.
      useStore.getState().setPendingFriendRequests((d.incoming || []).length);
    } catch (e) {
      setToast(e.message || t("friendsLoadFailed"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // R3-7 (dialog consistency): Escape closes the Friends modal just like
  // the rest of the modals (Shell). Before this modal was the only one without keyboard.
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // debounced search
  useEffect(() => {
    clearTimeout(searchTimer.current);
    const query = q.trim();
    if (query.length < 2) {
      setResults(null);
      return;
    }
    searchTimer.current = setTimeout(async () => {
      try {
        const { users } = await api.searchUsers(query);
        setResults(users || []);
      } catch {
        setResults([]);
      }
    }, 300);
    return () => clearTimeout(searchTimer.current);
  }, [q]);

  async function addFriend(username) {
    const name = username.trim();
    if (!name) return;
    setAdding(name);
    try {
      const r = await api.sendFriendRequest({ username: name });
      setToast(r.autoAccepted
        ? t("friendsAlreadyFriendsWith", { name: r.friend.username })
        : t("friendsReqSentTo", { name: r.to.username }));
      setQ("");
      setResults(null);
      refresh();
    } catch (e) {
      setToast(e.message || t("friendsReqFailed"));
    } finally {
      setAdding(null);
    }
  }

  async function addUserById(userId) {
    setAdding(userId);
    try {
      const r = await api.sendFriendRequest({ userId });
      setToast(r.autoAccepted ? t("friendsAlreadyFriends") : t("friendsReqSentTo", { name: r.to.username }));
      refresh();
    } catch (e) {
      setToast(e.message || t("friendsReqFailed"));
    } finally {
      setAdding(null);
    }
  }

  async function accept(userId) {
    try {
      await api.acceptFriend(userId);
      setToast(t("friendsNowFriends"));
      refresh();
    } catch (e) {
      setToast(e.message || t("Error"));
    }
  }

  async function rejectOrCancel(userId) {
    try {
      await api.cancelRequest(userId);
      refresh();
    } catch (e) {
      setToast(e.message || t("Error"));
    }
  }

  async function remove(friendId) {
    if (!window.confirm(t("friendsRemoveConfirm"))) return;
    try {
      await api.removeFriend(friendId);
      refresh();
    } catch (e) {
      setToast(e.message || t("Error"));
    }
  }

  async function message(userId) {
    onClose();
    try {
      await openDm(userId);
    } catch (e) {
      setToast(e.message || t("friendsOpenDmFailed"));
    }
  }

  // "1 click": adds the friend directly to a server (no codes or links).
  async function addToServer(server, u) {
    setPickerFor(null);
    try {
      await api.addMember(server.id, u.id);
      setToast(t("friendsAddedToast", { user: u.username, server: server.name }));
    } catch (e) {
      setToast(e.message || t("friendsAddFailed"));
    }
  }

  function serverPicker(u) {
    if (pickerFor !== u.id) return null;
    return (
      <div style={{ margin: "0 0 8px", border: "1px solid var(--divider)", borderRadius: 6, overflow: "hidden" }}>
        <div style={{ fontSize: 12, color: "var(--text-muted)", padding: "6px 10px" }}>
          {myServers.length === 0
            ? t("friendsNoServers")
            : t("friendsAddWhere", { name: u.username })}
        </div>
        {myServers.map((s) => (
          <div
            key={s.id}
            style={{ padding: "8px 12px", cursor: "pointer", fontSize: 14, borderTop: "1px solid var(--divider)" }}
            onClick={() => addToServer(s, u)}
          >
            🏠 {s.name}
          </div>
        ))}
      </div>
    );
  }

  const pendingCount = data.incoming.length;

  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={t("Amigos")} style={{ width: 640, maxWidth: "95vw" }}>
        {/* Header with "add friend" search always visible */}
        <div style={{ padding: "16px 20px 12px", borderBottom: "1px solid var(--divider)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <h2 style={{ margin: 0 }}>{t("Amigos")}</h2>
            <button className="btn cancel" onClick={onClose}>✕</button>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              style={{ flex: 1 }}
              placeholder={t("friendsSearchPh")}
              value={q}
              onChange={(e) => { setQ(e.target.value); if (tab !== "buscar") setTab("buscar"); }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && tab === "buscar") { e.preventDefault(); addFriend(q); }
              }}
              autoFocus
            />
            {tab === "buscar" && (
              <button className="btn confirm" disabled={!q.trim() || adding} onClick={() => addFriend(q)}>
                {adding ? "…" : t("Buscar")}
              </button>
            )}
          </div>
        </div>

        {/* Tabs */}
        {/* Round 4 (U-5): own class with the look of real tabs
            (separation, active underline, hover). Before they were flat
            glued-together buttons that did not look like tabs. */}
        <div className="friends-tabs">
          <button className={tab === "amigos" ? "active" : ""} onClick={() => setTab("amigos")}>
            {t("Amigos")} {data.friends.length > 0 && `· ${data.friends.length}`}
          </button>
          <button className={tab === "solicitudes" ? "active" : ""} onClick={() => setTab("solicitudes")}>
            {t("Solicitudes")} {pendingCount > 0 && <span style={badgeStyle}>· {pendingCount}</span>}
          </button>
          <button className={tab === "buscar" ? "active" : ""} onClick={() => setTab("buscar")}>{t("Buscar")}</button>
        </div>

        <div style={{ padding: 20, maxHeight: "55vh", overflowY: "auto" }}>
          {loading && <div style={{ color: "var(--text-muted)" }}>{t("Cargando…")}</div>}

          {/* ---- Friends ---- */}
          {!loading && tab === "amigos" && (
            data.friends.length === 0 ? (
              <div style={{ textAlign: "center", padding: "32px 0", color: "var(--text-muted)" }}>
                <div style={{ fontSize: 40, marginBottom: 8 }}>👥</div>
                <div style={{ fontSize: 16, fontWeight: 600, color: "var(--text-normal)" }}>{t("Sin amigos todavía")}</div>
                <div style={{ fontSize: 14, marginTop: 6 }}>
                  {t("friendsNoFriendText1")}
                  <br />{t("friendsNoFriendText2")}<b>{t("Buscar")}</b>{t("friendsNoFriendText3")}
                </div>
              </div>
            ) : (
              data.friends.map(({ user: u }) => (
                <React.Fragment key={u.id}>
                  <div className="member-row">
                    <div className="avatar">
                      {u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : u.username[0].toUpperCase()}
                      <span className={`status-dot ${statusClass(onlineUsers.includes(u.id) ? "online" : "offline")}`} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 600 }}>{u.username}</div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{u.tag || `#${u.discriminator}`}</div>
                    </div>
                    <button
                      className="btn cancel"
                      style={{ padding: "6px 10px" }}
                      title={t("friendsAddTip", { name: u.username })}
                      onClick={() => setPickerFor(pickerFor === u.id ? null : u.id)}
                    >
                      ➕
                    </button>
                    <button className="btn confirm" style={{ padding: "6px 14px" }} onClick={() => message(u.id)}>
                      {t("💬 Mensaje")}
                    </button>
                    <button className="btn cancel" style={{ padding: "6px 10px" }} title={t("Eliminar amigo")} onClick={() => remove(u.id)}>
                      ✕
                    </button>
                  </div>
                  {serverPicker(u)}
                </React.Fragment>
              ))
            )
          )}

          {/* ---- Requests ---- */}
          {!loading && tab === "solicitudes" && (
            <>
              {data.incoming.length === 0 && data.outgoing.length === 0 && (
                <div style={{ textAlign: "center", padding: "32px 0", color: "var(--text-muted)" }}>
                  {t("No hay solicitudes pendientes.")}
                </div>
              )}
              {data.incoming.length > 0 && (
                <>
                  <div className="channel-group-label">{t("Entrantes")}</div>
                  {data.incoming.map((r) => (
                    <div key={`in-${r.id}`} className="member-row">
                      <div className="avatar">
                        {r.from?.avatarUrl ? <img src={r.from.avatarUrl} alt="" /> : (r.from?.username?.[0] || "?").toUpperCase()}
                      </div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600 }}>{r.from?.username}</div>
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("Quiere ser tu amigo")}</div>
                      </div>
                      <button className="btn confirm" style={{ padding: "6px 14px" }} onClick={() => accept(r.from.id)}>
                        {t("✓ Aceptar")}
                      </button>
                      <button className="btn cancel" style={{ padding: "6px 14px" }} onClick={() => rejectOrCancel(r.from.id)}>
                        {t("✕ Rechazar")}
                      </button>
                    </div>
                  ))}
                </>
              )}
              {data.outgoing.length > 0 && (
                <>
                  <div className="channel-group-label" style={{ marginTop: 12 }}>{t("Salientes")}</div>
                  {data.outgoing.map((r) => (
                    <div key={`out-${r.id}`} className="member-row">
                      <div className="avatar">
                        {r.to?.avatarUrl ? <img src={r.to.avatarUrl} alt="" /> : (r.to?.username?.[0] || "?").toUpperCase()}
                      </div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600 }}>{r.to?.username}</div>
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("Solicitud enviada — esperando")}</div>
                      </div>
                      <button className="btn cancel" style={{ padding: "6px 14px" }} onClick={() => rejectOrCancel(r.to.id)}>
                        {t("Cancelar")}
                      </button>
                    </div>
                  ))}
                </>
              )}
            </>
          )}

          {/* ---- Search ---- */}
          {!loading && tab === "buscar" && (
            <>
              {q.trim().length < 2 && (
                <div style={{ textAlign: "center", padding: "32px 0", color: "var(--text-muted)" }}>
                  {t("Escribe al menos 2 letras del nombre de usuario.")}
                </div>
              )}
              {results && results.length === 0 && q.trim().length >= 2 && (
                <div style={{ textAlign: "center", padding: "24px 0", color: "var(--text-muted)" }}>
                  {t("friendsNoResults", { q: q.trim() })}
                </div>
              )}
              {(results || []).map((u) => {
                const f = u.friendship;
                const isFriend = f?.status === "accepted";
                const isPending = f?.status === "pending";
                return (
                  <React.Fragment key={u.id}>
                  <div className="member-row">
                    <div className="avatar">
                      {u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : u.username[0].toUpperCase()}
                      <span className={`status-dot ${statusClass(onlineUsers.includes(u.id) ? "online" : "offline")}`} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 600 }}>{u.username}</div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{u.tag || `#${u.discriminator}`}</div>
                    </div>
                    {isFriend ? (
                      <>
                        <button
                          className="btn cancel"
                          style={{ padding: "6px 10px" }}
                          title={t("friendsAddTip", { name: u.username })}
                          onClick={() => setPickerFor(pickerFor === u.id ? null : u.id)}
                        >
                          ➕
                        </button>
                        <button className="btn confirm" style={{ padding: "6px 14px" }} onClick={() => message(u.id)}>
                          {t("💬 Mensaje")}
                        </button>
                      </>
                    ) : isPending && f.outgoing ? (
                      <span style={{ color: "var(--text-muted)", fontSize: 13 }}>{t("Solicitud enviada")}</span>
                    ) : isPending ? (
                      <button className="btn confirm" style={{ padding: "6px 14px" }} onClick={() => accept(u.id)} disabled={adding === u.id}>
                        {t("✓ Aceptar")}
                      </button>
                    ) : (
                      <button className="btn confirm" style={{ padding: "6px 14px" }} onClick={() => addUserById(u.id)} disabled={adding === u.id}>
                        {adding === u.id ? "…" : t("+ Añadir amigo")}
                      </button>
                    )}
                  </div>
                  {isFriend && serverPicker(u)}
                  </React.Fragment>
                );
              })}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const badgeStyle = { color: "var(--brand)", fontWeight: 700 };