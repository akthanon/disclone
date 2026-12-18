import useStore from "../store/store.js";
import { translate } from "./i18n.js";

// U-10 (ronda 4): hook de traducción. Suscribe el componente al idioma del
// store (cambiar de idioma re-renderiza toda la UI al instante).
//   const t = useT();
//   t("Iniciar sesión")                    → texto estático
//   t("typing_one", { names: "Ana" })      → plantilla con variables
export default function useT() {
  const lang = useStore((s) => s.lang);
  return (key, vars) => translate(lang, key, vars);
}