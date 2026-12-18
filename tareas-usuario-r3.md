# Tareas nuevas del usuario (2026-12-17, post-pentest ronda 3)

Añadidas por el usuario además de los hallazgos R3-1…R3-12 del pentester.
Se implementarán después de la remediación R3 (no interrumpen el orden actual).

- [x] **U-1 — Efectos de sonido por acciones (estilo Discord)**: sonidos al
  enviar/recibir mensajes, mentions, unirse a canal, etc., con opción para
  activarlos/desactivarlos (Configuración). Archivos generados localmente
  (WebAudio, sin dependencias externas).
- [x] **U-2 — Panel de canales más ancho por defecto**: en una llamada el
  texto del canal de voz se ve recortado ("General" / "Solo tú."). Aumentar
  el ancho POR DEFECTO del panel/channel-sidebar (o del bloque de voz) para
  que quepa ese texto sin tener que redimensionar manualmente.
- [x] **U-3 — Opción de eliminar grupos (group DM)**: no existe forma de
  eliminar un grupo; añadir acción "Eliminar grupo" (visible solo para el
  owner, con confirmación) que borre el canal + mensajes + adjuntos
  (reutiliza DELETE /api/channels/:id y el evento channel:delete).