import React from "react";
import useStore from "../store/store.js";

export default function Toast() {
  const toast = useStore((s) => s.toast);
  // A3 (QA 2026-12-18): los toasts se anuncian a lectores de pantalla.
  if (!toast) return null;
  return <div className="toast" role="status" aria-live="polite">{toast}</div>;
}