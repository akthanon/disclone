import useStore from "../store/store.js";
import { translate } from "./i18n.js";

// U-10 (round 4): translation hook. Subscribes the component to the store's
// language (changing the language re-renders the whole UI instantly).
//   const t = useT();
//   t("Iniciar sesión")                    → static text
//   t("typing_one", { names: "Ana" })      → template with variables
export default function useT() {
  const lang = useStore((s) => s.lang);
  return (key, vars) => translate(lang, key, vars);
}