import React, { useEffect } from "react";
import useStore from "./store/store.js";
import useT from "./lib/useT.js";
import AuthPage from "./components/AuthPage.jsx";
import AppLayout from "./components/AppLayout.jsx";
import Toast from "./components/Toast.jsx";
import ModalHost from "./components/modals/ModalHost.jsx";

export default function App() {
  const { user, authLoading, bootstrap, toast } = useStore();
  const t = useT();

  useEffect(() => {
    bootstrap();
  }, []);

  if (authLoading) {
    return (
      <div className="boot-screen">
        <div className="boot-logo">🟣</div>
        <div className="boot-text">{t("Cargando Disclone…")}</div>
      </div>
    );
  }

  return (
    <>
      {user ? <AppLayout /> : <AuthPage />}
      <Toast />
      <ModalHost />
    </>
  );
}