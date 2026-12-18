# Tareas nuevas del usuario (2026-12-18, ronda 4)

Añadidas por el usuario tras la verificación de la ronda 3. Se implementarán
sin interrumpir la remediación R3 en curso. TODO se verifica en navegador real.

- [x] **U-4 — Bug: los MD muestran "MD" en vez del nombre al cargar**: en la
  sección de Mensajes directos, al recién cargar la página los DM 1:1 salen
  como "MD" en vez del nombre de la persona (o del grupo). Se arregla
  temporalmente al abrir la conversación y vuelve a "MD" al recargar.
  Causa: la lista GET /api/channels y el evento channel:added no traen los
  members; el label solo se resuelve con channelMeta (que se rellena al abrir).
- [x] **U-5 — UI: pestañas del modal de Amigos mal_aspectadas**:
  "Amigos · 3SolicitudesBuscar" se ve muy pegado y no parecen pestañas.
  Darles aspecto de pestañas reales (separación, activo visible, hover).
- [x] **U-6 — UI: icono de crear canales de texto/voz**: el símbolo actual
  (＋ completo U+FF0B) se renderiza como un cuadrado en algunas fuentes.
  Cambiarlo por un "+" normal.
- [x] **U-7 — Voz: una sola llamada a la vez**: parece que se puede estar en
  2 llamadas de voz simultáneas. Al unirse a un canal de voz, la llamada
  anterior debe terminarse automáticamente.
- [x] **U-8 — UI: intercambiar iconos de "crear servidor" y "unirse a un
  servidor"**: se entienden mejor al revés (＋ para crear, 🏢 para unirse).
- [x] **U-9 — Servidores: opción "Eliminar servidor"**: no existe; añadir la
  acción en la configuración/menú del servidor (solo owner, con confirmación).
  El backend DELETE /api/servers/:id ya existe.
- [x] **U-10 — Idioma**: añadir opciones de idioma (i18n). Idioma por defecto
  = el de la PC/navegador donde se ejecuta (detección de navigator.language),
  con selector manual en Configuración y persistencia.