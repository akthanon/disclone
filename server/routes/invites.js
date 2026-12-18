import { Router } from "express";
import { db } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { userCan } from "../lib/membership.js";

// R2-13 (ronda 2): los invites creados eran IRREVOCABLES — un código filtrado
// seguía funcionando para siempre aunque el owner quisiera cortarlo. Este
// router (montado en /api/invites) permite revocar un invite concreto.
const router = Router();

// DELETE /api/invites/:code  (el creador del invite o quien tenga
// MANAGE_SERVER en el servidor de destino)
router.delete("/:code", requireAuth, (req, res) => {
  const code = String(req.params.code || "").trim();
  if (!code) return res.status(400).json({ error: "Código requerido" });
  const invite = db.prepare("SELECT * FROM invites WHERE code = ? COLLATE NOCASE").get(code);
  if (!invite) return res.status(404).json({ error: "Invite no encontrado" });
  const server = db.prepare("SELECT * FROM servers WHERE id = ?").get(invite.server_id);
  if (!server) return res.status(404).json({ error: "Servidor no encontrado" });
  if (invite.creator_id !== req.user.id && !userCan(server.id, req.user.id, "MANAGE_SERVER"))
    return res.status(403).json({ error: "Sin permiso para revocar este invite" });
  db.prepare("DELETE FROM invites WHERE code = ?").run(invite.code);
  res.json({ ok: true, code: invite.code });
});

export default router;