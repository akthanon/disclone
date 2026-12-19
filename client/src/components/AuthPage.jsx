import React, { useState } from "react";
import useStore from "../store/store.js";
import useT from "../lib/useT.js";

export default function AuthPage() {
  const [mode, setMode] = useState("login"); // login | register
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const { login, register } = useStore();
  const t = useT();

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      if (mode === "login") {
        await login(email, password);
      } else {
        await register(email, username, password);
      }
    } catch (err) {
      setError(err.message || t("Algo salió mal"));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <h1>{mode === "login" ? t("Bienvenido de vuelta") : t("Crear una cuenta")}</h1>
        <div className="subtitle">
          {mode === "login"
            ? t("Qué nos alegra verte de nuevo!")
            : t("Disclone es donde conversar y colgar")}
        </div>

        <form onSubmit={handleSubmit}>
          {/* A1 (QA 2026-12-18): labels programmatically associated with the input
              (htmlFor/id) — before they were purely visual. */}
          <label htmlFor="auth-email">{t("Email")}</label>
          <input
            id="auth-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoComplete="email"
          />

          {mode === "register" && (
            <>
              <label htmlFor="auth-username">{t("Nombre de usuario")}</label>
              <input
                id="auth-username"
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                minLength={2}
                maxLength={32}
              />
            </>
          )}

          <label htmlFor="auth-password">{t("Contraseña")}</label>
          <input
            id="auth-password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={8}
            autoComplete={mode === "login" ? "current-password" : "new-password"}
          />

          {/* A3: the error is announced to screen readers. */}
          {error && <div className="auth-error" role="alert">{error}</div>}

          <button className="btn-primary" type="submit" disabled={loading}>
            {loading ? t("Un momento…") : mode === "login" ? t("Iniciar sesión") : t("Registrarse")}
          </button>
        </form>

        <div className="auth-switch">
          {mode === "login" ? (
            <>
              {t("¿Necesitas una cuenta?")}{" "}
              <button type="button" onClick={() => { setMode("register"); setError(""); }}>
                {t("Regístrate")}
              </button>
            </>
          ) : (
            <>
              {t("¿Ya tienes una cuenta?")}{" "}
              <button type="button" onClick={() => { setMode("login"); setError(""); }}>
                {t("Inicia sesión")}
              </button>
            </>
          )}
        </div>

        <div className="auth-badge">{t("🔐 Cifrado E2E en MDs · Videollamadas · Pantalla compartida")}</div>
      </div>
    </div>
  );
}