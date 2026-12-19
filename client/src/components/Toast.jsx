import React from "react";
import useStore from "../store/store.js";

export default function Toast() {
  const toast = useStore((s) => s.toast);
  // A3 (QA 2026-12-18): toasts are announced to screen readers.
  if (!toast) return null;
  return <div className="toast" role="status" aria-live="polite">{toast}</div>;
}