import React from "react";

export function statusClass(status) {
  switch (status) {
    case "online": return "status-online";
    case "idle": return "status-idle";
    case "dnd": return "status-dnd";
    default: return "status-offline";
  }
}

export function Avatar({ user, size = 32, showStatus = false, statusOverride }) {
  const status = statusOverride || user?.status || "offline";
  const initial = (user?.username || "?").slice(0, 1).toUpperCase();
  return (
    <div
      className={showStatus ? "dm-avatar" : "avatar"}
      style={{ width: size, height: size, fontSize: size * 0.45 }}
    >
      {user?.avatarUrl ? (
        <img src={user.avatarUrl} alt="" />
      ) : (
        initial
      )}
      {showStatus && <span className={`status-dot ${statusClass(status)}`} />}
    </div>
  );
}

export function formatDate(ts) {
  const d = new Date(ts);
  const today = new Date();
  const isToday = d.toDateString() === today.toDateString();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (isToday) return `Hoy a las ${time}`;
  return d.toLocaleDateString([], { day: "2-digit", month: "2-digit", year: "numeric" }) + " " + time;
}

export function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function initials(name = "") {
  return name.slice(0, 2).toUpperCase();
}