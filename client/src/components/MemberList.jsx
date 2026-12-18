import React, { useState } from "react";
import useStore from "../store/store.js";
import { statusClass } from "./common.jsx";
import api from "../lib/api.js";
import useT from "../lib/useT.js";

// Bits de permiso (deben coincidir con server/lib/permissions.js PERM):
//   KICK = 1n << 11n, BAN = 1n << 12n. El owner recibe ADMINISTRATOR_ALL
//   (todos los bits), así que basta comprobar el bit concreto.
const PERM_KICK = 1n << 11n;
const PERM_BAN = 1n << 12n;

function hasPerm(permStr, bit) {
  if (!permStr) return false;
  try {
    return (BigInt(permStr) & bit) === bit;
  } catch {
    return false;
  }
}

export default function MemberList({ className = "" }) {
  const currentServerId = useStore((s) => s.currentServerId);
  const members = useStore((s) => (currentServerId ? s.members[currentServerId] : null));
  const onlineUsers = useStore((s) => s.onlineUsers);
  const serverDetail = useStore((s) => s.serverDetail);
  const me = useStore((s) => s.user);
  const { openModal, openDm, setToast } = useStore();
  const t = useT();

  if (!currentServerId || !members) return null;

  const isOnline = (m) => onlineUsers.includes(m.userId);
  const online = members.filter(isOnline);
  const offline = members.filter((m) => !isOnline(m));

  const ownerId = serverDetail?.server?.ownerId;
  const perms = serverDetail?.permissions;
  const canKick = hasPerm(perms, PERM_KICK);
  const canBan = hasPerm(perms, PERM_BAN);

  // Moderación (R2-9): expulsar / banear. No aplicable al owner ni a uno mismo.
  const doKick = async (m) => {
    const u = m.user || {};
    if (!window.confirm(t("kickConfirm", { name: m.nickname || u.username || t("este usuario") }))) return;
    try {
      await api.kickMember(currentServerId, m.userId);
      setToast(t("kickedToast", { name: m.nickname || u.username }));
    } catch (e) {
      setToast(e.message || t("kickFailed"));
    }
  };
  const doBan = async (m) => {
    const u = m.user || {};
    const reason = window.prompt(t("banPrompt", { name: m.nickname || u.username }), "");
    if (reason === null) return;
    try {
      await api.banMember(currentServerId, m.userId, reason);
      setToast(t("bannedToast", { name: m.nickname || u.username }));
    } catch (e) {
      setToast(e.message || t("banFailed"));
    }
  };

  const renderRow = (m, onlineFlag) => {
    const isSelf = me && m.userId === me.id;
    const isOwner = m.userId === ownerId;
    const canModerate = !isOwner && !isSelf && (canKick || canBan);
    return (
      <MemberRow
        key={m.userId}
        member={m}
        online={onlineFlag}
        onProfile={() => openModal("profile", { user: m.user })}
        onDm={() => openDm(m.userId)}
        canKick={canKick}
        canBan={canBan}
        canModerate={canModerate}
        onKick={() => doKick(m)}
        onBan={() => doBan(m)}
      />
    );
  };

  return (
    // A2 (QA 2026-12-18): landmark <aside> (lista de miembros = región
    // complementaria del main).
    <aside className={`member-list ${className}`.trim()} aria-label={t("navMembersAria")}>
      {online.length > 0 && (
        <>
          <div className="group-label">{t("membersOnline", { n: online.length })}</div>
          {online.map((m) => renderRow(m, true))}
        </>
      )}
      {offline.length > 0 && (
        <>
          <div className="group-label">{t("membersOffline", { n: offline.length })}</div>
          {offline.map((m) => renderRow(m, false))}
        </>
      )}
    </aside>
  );
}

function MemberRow({ member, onProfile, onDm, online, canModerate, canKick, canBan, onKick, onBan }) {
  const u = member.user || {};
  const t = useT();
  const [hover, setHover] = useState(false);
  const name = member.nickname || u.username;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={t(online ? "memberAriaOnline" : "memberAriaOffline", { name })}
      className="member-row"
      onClick={onProfile}
      onDoubleClick={onDm}
      onKeyDown={(e) => {
        // R3-7 (ronda 3): las filas de miembros eran <div> no focusables.
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onProfile();
        }
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      title={t("Clic/Enter: perfil · Doble clic: MD")}
    >
      <div className="avatar">
        {u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : (u.username || "?")[0].toUpperCase()}
        {/* R3-2 (ronda 3): una sola fuente de verdad — el punto se deriva de
            la presencia EN VIVO (onlineUsers). Antes se mezclaba con
            users.status de la DB y un miembro agrupado en "Desconectados"
            podía mostrar punto verde (estado obsoleto de la DB). */}
        <span className={`status-dot ${statusClass(online ? u.status || "online" : "offline")}`} />
      </div>
      <div className="m-info">
        <div className="m-name">{name}</div>
        <div className="m-status">{u.customStatus || (online ? t("En línea") : t("Desconectado"))}</div>
      </div>
      {canModerate && (
        <div className="m-actions" style={{ display: hover ? "flex" : "none" }}>
          {canKick && (
            <button
              className="icon-btn"
              title={t("Expulsar del servidor")}
              onClick={(e) => { e.stopPropagation(); onKick(); }}
            >
              👢
            </button>
          )}
          {canBan && (
            <button
              className="icon-btn"
              title={t("Banear del servidor")}
              onClick={(e) => { e.stopPropagation(); onBan(); }}
            >
              🔨
            </button>
          )}
        </div>
      )}
    </div>
  );
}