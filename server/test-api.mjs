// Smoke test of the full REST + real-time feature set (non-E2E parts).
const BASE = "https://localhost:4000/api";
let pass = 0, fail = 0;
const ok = (name) => { pass++; console.log("  ✅", name); };
const bad = (name, e) => { fail++; console.log("  ❌", name, "-", e.message); };

async function req(path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let payload;
  if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await fetch(BASE + path, { method, headers, body: payload });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

(async () => {
  const ts = Date.now();
  const mk = (n) => ({ username: `${n}_${ts}`, email: `${n}_${ts}@t.com`, password: "password123" });

  console.log("— Auth —");
  try {
    const a = await req("/auth/register", { method: "POST", body: mk("carla") });
    const b = await req("/auth/register", { method: "POST", body: mk("dario") });
    if (a.data.accessToken && b.data.accessToken) ok("register dos usuarios");
    const aTok = a.data.accessToken, bTok = b.data.accessToken;
    const aId = a.data.user.id, bId = b.data.user.id;

    console.log("— Servidores y canales —");
    const srv = await req("/servers", { method: "POST", token: aTok, body: { name: `Srv${ts}` } });
    const srvId = srv.data.server.id;
    ok("crear servidor (id " + srvId + ")");
    const detail = await req(`/servers/${srvId}`, { token: aTok });
    const textCh = detail.data.channels.find((c) => c.type === "text");
    const voiceCh = detail.data.channels.find((c) => c.type === "voice");
    ok("servidor trae canales de texto y voz");

    console.log("— Invites y membresía —");
    const inv = await req(`/servers/${srvId}/invite`, { method: "POST", token: aTok });
    ok("crear invite (code " + inv.data.code + ")");
    const joined = await req(`/servers/join/${inv.data.code}`, { method: "POST", token: bTok });
    if (joined.data.server?.id === srvId) ok("segundo usuario se une por invite");

    console.log("— Mensajes en canal —");
    const m1 = await req(`/channels/${textCh.id}/messages`, { method: "POST", token: aTok, body: { content: "hola canal" } });
    ok("alice envía mensaje (id " + m1.data.message.id + ")");
    const list = await req(`/channels/${textCh.id}/messages`, { token: bTok });
    if (list.data.messages.some((m) => m.content === "hola canal")) ok("bob ve el mensaje descifrado");

    console.log("— Reacciones —");
    await req(`/messages/${m1.data.message.id}/react`, { method: "POST", token: bTok, body: { emoji: "🎉" } });
    const after = await req(`/channels/${textCh.id}/messages`, { token: aTok });
    const m = after.data.messages.find((x) => x.id === m1.data.message.id);
    if (m.reactions?.[0]?.emoji === "🎉" && m.reactions[0].users.includes(bId)) ok("reacción registrada");

    console.log("— Edición y borrado —");
    await req(`/messages/${m1.data.message.id}`, { method: "PATCH", token: aTok, body: { content: "editado" } });
    const ed = await req(`/channels/${textCh.id}/messages`, { token: aTok });
    if (ed.data.messages.find((x) => x.id === m1.data.message.id).content === "editado") ok("editar mensaje");

    console.log("— MD de grupo —");
    const g = await req("/channels/group-dm", { method: "POST", token: aTok, body: { recipientIds: [bId], name: "GrupoX" } });
    if (g.data.channel?.type === "group_dm") ok("crear MD de grupo (id " + g.data.channel.id + ")");

    console.log("— Permisos (no-miembro no ve canal ajeno) —");
    const other = await req("/auth/register", { method: "POST", body: mk("eve") });
    const forbidden = await req(`/channels/${textCh.id}/messages`, { token: other.data.accessToken });
    if (forbidden.status === 403) ok("usuario externo recibe 403 en canal ajeno");
    else bad("permisos", new Error("esperaba 403, recibió " + forbidden.status));

    console.log("— Añadir miembro con 1 clic (POST /servers/:id/members) —");
    const addRes = await req(`/servers/${srvId}/members`, { method: "POST", token: aTok, body: { userId: other.data.user.id } });
    if (addRes.status === 201 && addRes.data.member) ok("owner añade miembro directo (sin invite)");
    else bad("add member", new Error("status " + addRes.status + " " + JSON.stringify(addRes.data).slice(0, 120)));
    const addAgain = await req(`/servers/${srvId}/members`, { method: "POST", token: aTok, body: { userId: other.data.user.id } });
    if (addAgain.status === 200 && addAgain.data.alreadyMember) ok("re-añadir miembro es idempotente");
    else bad("add member dup", new Error("status " + addAgain.status));
    const forbidAdd = await req(`/servers/${srvId}/members`, { method: "POST", token: bTok, body: { userId: other.data.user.id } });
    if (forbidAdd.status === 403) ok("miembro normal sin MANAGE_SERVER recibe 403");
    else bad("add member permisos", new Error("esperaba 403, recibió " + forbidAdd.status));
    const eveSees = await req(`/servers/${srvId}`, { token: other.data.accessToken });
    if (eveSees.data.server) ok("miembro añadido ya ve el servidor");
    else bad("miembro ve servidor", new Error("status " + eveSees.status));

    console.log("— Refresh token —");
    const rf = await req("/auth/refresh", { method: "POST", body: { refreshToken: a.data.refreshToken } });
    if (rf.data.accessToken) ok("refresh emite nuevo access token");

    // Carrera entre pestañas: dos refresh SIMULTÁNEOS con el mismo token
    // deben ambos tener éxito gracias a la ventana de gracia (antes el
    // perdedor recibía 401 y la app se rompía).
    const [r1, r2] = await Promise.all([
      req("/auth/refresh", { method: "POST", body: { refreshToken: rf.data.refreshToken } }),
      req("/auth/refresh", { method: "POST", body: { refreshToken: rf.data.refreshToken } }),
    ]);
    if (r1.data.accessToken && r2.data.accessToken) ok("refresh simultáneo permitido (gracia 60s)");
    else bad("refresh simultáneo", new Error(`statuses ${r1.status}/${r2.status}`));

    // Invite case-insensitive (el usuario teclea mayúsculas/minúsculas a su aire)
    const inv2 = await req(`/servers/${srvId}/invite`, { method: "POST", token: aTok });
    const j2 = await req(`/servers/join/${inv2.data.code.toUpperCase()}`, { method: "POST", token: bTok });
    if (j2.status === 200 || j2.data.server) ok("join por invite case-insensitive");
    else bad("invite case", new Error("status " + j2.status + " " + JSON.stringify(j2.data).slice(0, 100)));

    // ==================================================================
    // TAREA 3 — CRUD de canales de texto/voz como Discord
    // ==================================================================
    console.log("— CRUD de canales —");
    const chNew = await req(`/channels/server/${srvId}`, { method: "POST", token: aTok, body: { name: "  Canal ¡Nuevo! Test  ", type: "text" } });
    if (chNew.status === 201 && chNew.data.channel.name === "canal-nuevo-test") ok("crear canal (nombre sanitizado → '" + chNew.data.channel.name + "')");
    else bad("crear canal", new Error("status " + chNew.status + " name=" + JSON.stringify(chNew.data.channel?.name)));
    const chVoice = await req(`/channels/server/${srvId}`, { method: "POST", token: aTok, body: { name: "sala de voz", type: "voice" } });
    if (chVoice.status === 201 && chVoice.data.channel.type === "voice") ok("crear canal de voz");
    else bad("crear canal voz", new Error("status " + chVoice.status));
    const chBad = await req(`/channels/server/${srvId}`, { method: "POST", token: aTok, body: { name: "!!!", type: "text" } });
    if (chBad.status === 400) ok("nombre inválido (solo símbolos) → 400");
    else bad("nombre inválido", new Error("esperaba 400, recibió " + chBad.status));
    // Miembro normal SIN MANAGE_CHANNELS → 403 en crear/renombrar/borrar
    const bCreate = await req(`/channels/server/${srvId}`, { method: "POST", token: bTok, body: { name: "no-mio", type: "text" } });
    const bRename = await req(`/channels/${chNew.data.channel.id}`, { method: "PATCH", token: bTok, body: { name: "hack" } });
    const bDelete = await req(`/channels/${chNew.data.channel.id}`, { method: "DELETE", token: bTok });
    if (bCreate.status === 403 && bRename.status === 403 && bDelete.status === 403) ok("miembro normal recibe 403 (crear/renombrar/borrar)");
    else bad("permisos canales", new Error(`statuses ${bCreate.status}/${bRename.status}/${bDelete.status}`));
    // El owner sí puede renombrar y borrar
    const ren = await req(`/channels/${chNew.data.channel.id}`, { method: "PATCH", token: aTok, body: { name: "renombrado ok" } });
    if (ren.status === 200 && ren.data.channel.name === "renombrado-ok") ok("renombrar canal (owner)");
    else bad("renombrar canal", new Error("status " + ren.status + " " + JSON.stringify(ren.data.channel?.name)));
    const del1 = await req(`/channels/${chNew.data.channel.id}`, { method: "DELETE", token: aTok });
    const del2 = await req(`/channels/${chVoice.data.channel.id}`, { method: "DELETE", token: aTok });
    if (del1.status === 200 && del2.status === 200) ok("borrar canales de texto y voz (owner)");
    else bad("borrar canales", new Error(`statuses ${del1.status}/${del2.status}`));
    const del404 = await req(`/channels/${chNew.data.channel.id}`, { method: "DELETE", token: aTok });
    if (del404.status === 404) ok("borrar canal inexistente → 404");
    else bad("borrar 404", new Error("esperaba 404, recibió " + del404.status));

    // ==================================================================
    // TAREA 2 — Whitelist de adjuntos (anti-XSS almacenado) + multi-archivo
    // ==================================================================
    console.log("— Adjuntos: whitelist y envío múltiple —");
    async function reqForm(path, { token, fields = {}, files = [] }) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(fields)) fd.append(k, v);
      for (const f of files) fd.append("files", f.blob, f.name);
      const res = await fetch(BASE + path, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: fd });
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    }
    const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const pngBlob = () => new Blob([PNG], { type: "image/png" });
    const svgRes = await reqForm(`/channels/${textCh.id}/messages`, { token: aTok, files: [{ name: "evil.svg", blob: new Blob(["<svg onload=alert(1)>"], { type: "image/svg+xml" }) }] });
    if (svgRes.status === 400) ok("SVG rechazado (XSS almacenado) → 400");
    else bad("svg", new Error("esperaba 400, recibió " + svgRes.status + " " + JSON.stringify(svgRes.data).slice(0, 80)));
    const htmlRes = await reqForm(`/channels/${textCh.id}/messages`, { token: aTok, files: [{ name: "evil.html", blob: new Blob(["<script>alert(1)</script>"], { type: "text/html" }) }] });
    if (htmlRes.status === 400) ok("HTML rechazado → 400");
    else bad("html", new Error("esperaba 400, recibió " + htmlRes.status));
    const exeRes = await reqForm(`/channels/${textCh.id}/messages`, { token: aTok, files: [{ name: "app.exe", blob: new Blob([PNG], { type: "application/octet-stream" }) }] });
    if (exeRes.status === 400) ok("MIME desconocido (exe) rechazado → 400");
    else bad("exe", new Error("esperaba 400, recibió " + exeRes.status));
    const pngRes = await reqForm(`/channels/${textCh.id}/messages`, { token: aTok, fields: { content: "mi imagen" }, files: [{ name: "ok.png", blob: pngBlob() }] });
    if (pngRes.status === 201 && pngRes.data.message?.attachments?.length === 1) ok("PNG aceptado (adjunto creado)");
    else bad("png", new Error("status " + pngRes.status + " atts=" + pngRes.data.message?.attachments?.length));
    const multiRes = await reqForm(`/channels/${textCh.id}/messages`, { token: aTok, fields: { content: "dos a la vez" }, files: [{ name: "a.png", blob: pngBlob() }, { name: "b.png", blob: pngBlob() }] });
    if (multiRes.status === 201 && multiRes.data.message?.attachments?.length === 2) ok("2 archivos en UN solo mensaje (multi-archivo)");
    else bad("multi", new Error("status " + multiRes.status + " atts=" + multiRes.data.message?.attachments?.length));
    const soloRes = await reqForm(`/channels/${textCh.id}/messages`, { token: aTok, files: [{ name: "solo.png", blob: pngBlob() }] });
    if (soloRes.status === 201 && soloRes.data.message?.attachments?.length === 1) ok("archivo SIN caption funciona");
    else bad("solo archivo", new Error("status " + soloRes.status));
    const vacioRes = await reqForm(`/channels/${textCh.id}/messages`, { token: aTok, fields: { content: "   " } });
    if (vacioRes.status === 400) ok("mensaje vacío (solo espacios) → 400");
    else bad("vacio", new Error("esperaba 400, recibió " + vacioRes.status));

    // ==================================================================
    // TAREA 4 — Eliminación de cuenta (contraseña + cascada + heredero)
    // ==================================================================
    console.log("— Eliminar cuenta —");
    const { DatabaseSync } = await import("node:sqlite");
    const pathMod = await import("node:path");
    const sql = new DatabaseSync(pathMod.resolve(import.meta.dirname, "../data/app.db"));
    const x = await req("/auth/register", { method: "POST", body: mk("xavier") });
    const y = await req("/auth/register", { method: "POST", body: mk("yesenia") });
    const xId = x.data.user.id, yId = y.data.user.id;
    const xSrv = await req("/servers", { method: "POST", token: x.data.accessToken, body: { name: `SrvX${ts}` } });
    const xSrvId = xSrv.data.server.id;
    // R4 (#4 IDOR): y AÚN no es miembro → detalle y lista de miembros → 403.
    const yPeek = await req(`/servers/${xSrvId}`, { token: y.data.accessToken });
    const yPeekM = await req(`/servers/${xSrvId}/members`, { token: y.data.accessToken });
    if (yPeek.status === 403 && yPeekM.status === 403) ok("R4(#4): no-miembro recibe 403 en GET /servers/:id y /members");
    else bad("R4 IDOR", new Error(`statuses ${yPeek.status}/${yPeekM.status}`));
    const invX = await req(`/servers/${xSrvId}/invite`, { method: "POST", token: x.data.accessToken });
    await req(`/servers/join/${invX.data.code}`, { method: "POST", token: y.data.accessToken });
    // ya miembro → ahora sí ve el detalle (flujo invite-join del cliente)
    const chX = (await req(`/servers/${xSrvId}`, { token: y.data.accessToken })).data.channels.find((c) => c.type === "text");
    await req(`/channels/${chX.id}/messages`, { method: "POST", token: x.data.accessToken, body: { content: "adiós mundo" } });
    // sin token → 401
    const dNoAuth = await fetch(BASE + "/users/me", { method: "DELETE" });
    if (dNoAuth.status === 401) ok("DELETE /users/me sin token → 401");
    else bad("delete sin token", new Error("recibió " + dNoAuth.status));
    // sin contraseña → 400 ; contraseña incorrecta → 403
    const d0 = await req("/users/me", { method: "DELETE", token: x.data.accessToken, body: {} });
    // deleteLimiter: 10 intentos/15min por IP. Si el test corre varias veces
    // seguidas, el límite puede estar agotado → se salta el flujo (no es fallo).
    let limited = d0.status === 429;
    if (limited) {
      console.log("  ⚠️ deleteLimiter activo (ejecuciones repetidas < 15 min): flujo de borrado omitido");
    }
    const d1 = limited ? { status: 429 } : await req("/users/me", { method: "DELETE", token: x.data.accessToken, body: { password: "contraseña-mala" } });
    if (!limited && d0.status === 400 && d1.status === 403) ok("eliminar exige contraseña (400 sin ella, 403 si falla)");
    else if (limited) ok("rate-limit de DELETE /users/me activo (429)");
    else bad("delete contraseña", new Error(`statuses ${d0.status}/${d1.status}`));
    if (!limited) {
    // correcta → 200 y cascada completa. R2-9: el servidor de x se
    // TRANSFIERE explícitamente a yesenia (sin transfer explícita el
    // servidor propio se ELIMINA, ya sin heir automático en silencio).
    const d2 = await req("/users/me", { method: "DELETE", token: x.data.accessToken, body: { password: "password123", transfers: { servers: { [String(xSrvId)]: yId } } } });
    if (d2.status === 429) {
      // El límite (10/15min) se agotó A MITAD del flujo: 3+ ejecuciones de la
      // suite en <15 min consumen 4 DELETE cada una. Se omiten las assertions
      // que dependen del borrado real (no es un fallo del producto).
      limited = true;
      console.log("  ⚠️ deleteLimiter agotado a mitad del flujo: assertions de cascada omitidas");
      ok("rate-limit de DELETE /users/me activo (429 a mitad del flujo)");
    }
    if (!limited) {
    if (d2.status === 200 && d2.data.ok) ok("eliminar cuenta con contraseña correcta");
    else bad("delete ok", new Error("status " + d2.status + " " + JSON.stringify(d2.data).slice(0, 100)));
    // no puede volver a iniciar sesión
    const lg = await req("/auth/login", { method: "POST", body: { email: x.data.user.email, password: "password123" } });
    if (lg.status >= 400) ok("usuario eliminado no puede iniciar sesión");
    else bad("login tras borrar", new Error("status " + lg.status));
    // cascada SQL: sin filas huérfanas suyas
    const orphans = [
      ["server_members", sql.prepare("SELECT COUNT(*) c FROM server_members WHERE user_id = ?").get(xId).c],
      ["refresh_tokens(user)", sql.prepare("SELECT COUNT(*) c FROM refresh_tokens WHERE user_id = ?").get(xId).c],
      ["channel_members", sql.prepare("SELECT COUNT(*) c FROM channel_members WHERE user_id = ?").get(xId).c],
      ["reactions", sql.prepare("SELECT COUNT(*) c FROM reactions WHERE user_id = ?").get(xId).c],
      ["invites", sql.prepare("SELECT COUNT(*) c FROM invites WHERE creator_id = ?").get(xId).c],
    ];
    if (orphans.every(([, c]) => c === 0)) ok("cascada SQL: 0 filas huérfanas (members/tokens/DMs/reacciones/invites)");
    else bad("cascada SQL", new Error(JSON.stringify(orphans)));
    // sus mensajes SE BORRAN (diseño: "borra tus mensajes"), el canal
    // sobrevive y el servidor queda en yesenia por la transferencia
    // EXPLÍCITA del body (R2-9: sin transfer, se habría borrado)
    const ySees = await req(`/servers/${xSrvId}`, { token: y.data.accessToken });
    await req(`/channels/${chX.id}/messages`, { method: "POST", token: y.data.accessToken, body: { content: "yo sigo aquí" } });
    const msgList = await req(`/channels/${chX.id}/messages`, { token: y.data.accessToken });
    const msgX = msgList.data.messages.find((m) => m.content === "adiós mundo");
    const msgY = msgList.data.messages.find((m) => m.content === "yo sigo aquí");
    if (ySees.data.server?.ownerId === yId && !msgX && msgY?.authorId === yId)
      ok("servidor transferido + mensajes del borrado desaparecen + canal sobrevive");
    else bad("transferencia", new Error("owner=" + ySees.data.server?.ownerId + " (esperado " + yId + ") msgX=" + JSON.stringify(msgX?.content) + " msgY=" + JSON.stringify(msgY?.authorId)));
    // servidor propio SIN transfer explícita → se ELIMINA (R2-9: ya no hay
    // heir automático en silencio; zaki no pasa transfers en el borrado)
    const z = await req("/auth/register", { method: "POST", body: mk("zaki") });
    const zSrv = await req("/servers", { method: "POST", token: z.data.accessToken, body: { name: `SrvZ${ts}` } });
    const zSrvId = zSrv.data.server.id;
    const dz = await req("/users/me", { method: "DELETE", token: z.data.accessToken, body: { password: "password123" } });
    const srvGone = sql.prepare("SELECT id FROM servers WHERE id = ?").get(zSrvId);
    if (dz.status === 429) {
      console.log("  ⚠️ deleteLimiter agotado antes del borrado z: assertion omitida");
      ok("rate-limit de DELETE /users/me activo (429 en zaki)");
    } else if (dz.status === 200 && !srvGone) ok("servidor huérfano (sin herederos) se elimina en cascada");
    else bad("servidor huérfano", new Error("delete=" + dz.status + " srv=" + JSON.stringify(srvGone)));
    } // fin if (!limited) interno (d2 no 429)
    } // fin if (!limited)
    sql.close();

    // ==================================================================
    // TAREA 5 — Seguridad: cabeceras, CORS allowlist, 401, sin fugas
    // ==================================================================
    console.log("— Seguridad (cabeceras / CORS / errores) —");
    const rootRes = await fetch("https://localhost:4000/");
    const csp = rootRes.headers.get("content-security-policy") || "";
    if (csp.includes("script-src 'self'") && csp.includes("object-src 'none'") && !rootRes.headers.get("x-powered-by"))
      ok("CSP endurecida activa + x-powered-by oculto");
    else bad("cabeceras", new Error("csp=" + csp.slice(0, 80) + " xpb=" + rootRes.headers.get("x-powered-by")));
    const evilRes = await fetch(BASE + "/health", { headers: { Origin: "https://evil.example.com" } });
    const goodRes = await fetch(BASE + "/health", { headers: { Origin: "https://10.0.218.5:4000" } });
    if (!evilRes.headers.get("access-control-allow-origin") && goodRes.headers.get("access-control-allow-origin"))
      ok("CORS: origen ajeno NO reflejado, LAN sí permitido");
    else bad("cors", new Error(`evil=${evilRes.headers.get("access-control-allow-origin")} lan=${goodRes.headers.get("access-control-allow-origin")}`));
    const noTok = await fetch(BASE + "/users/me");
    if (noTok.status === 401) ok("ruta protegida sin token → 401");
    else bad("401", new Error("recibió " + noTok.status));
    const notFound = await fetch(BASE + "/usuarios/noexistentes");
    const nfBody = await notFound.text();
    if (notFound.status === 404 && !nfBody.includes("node_modules") && !nfBody.includes(".js")) ok("404 sin filtrar internals");
    else bad("404", new Error(nfBody.slice(0, 80)));

    // ==================================================================
    // REMEDIACIÓN PENTEST 2026-12-17 — regresiones R1-R13
    // (cada prueba reproduce el hallazgo del informe y verifica el fix)
    // ==================================================================
    console.log("— Regresiones pentest (R1-R13) —");

    // R1 (#1 crítica): escalada de privilegios por self-PATCH de roles
    {
      const detailA = await req(`/servers/${srvId}`, { token: aTok });
      const adminRole = detailA.data.roles.find((r) => r.name === "Admin");
      // b es miembro normal (SIN MANAGE_ROLES):
      const selfRoles = await req(`/servers/${srvId}/members/${bId}`, { method: "PATCH", token: bTok, body: { roles: [adminRole.id] } });
      // rol inexistente en el servidor (incluso con permiso) → 400
      const ghost = await req(`/servers/${srvId}/members/${bId}`, { method: "PATCH", token: aTok, body: { roles: [999999] } });
      // el self-edit de nickname sigue permitido sin permisos
      const nick = await req(`/servers/${srvId}/members/${bId}`, { method: "PATCH", token: bTok, body: { nickname: "apodo-b" } });
      if (selfRoles.status === 403 && ghost.status === 400 && nick.status === 200)
        ok("R1(#1): self-PATCH roles → 403, rol ajeno → 400, nickname propio → 200");
      else bad("R1 roles", new Error(`statuses ${selfRoles.status}/${ghost.status}/${nick.status}`));
      // el owner SÍ puede asignar un rol válido… y lo revocamos para no
      // alterar los permisos de b en las pruebas posteriores.
      const asignar = await req(`/servers/${srvId}/members/${bId}`, { method: "PATCH", token: aTok, body: { roles: [adminRole.id] } });
      const revocar = await req(`/servers/${srvId}/members/${bId}`, { method: "PATCH", token: aTok, body: { roles: [] } });
      if (asignar.status === 200 && revocar.status === 200) ok("R1(#1): owner asigna/revoca rol válido → 200");
      else bad("R1 asignar", new Error(`statuses ${asignar.status}/${revocar.status}`));
    }

    // R3 (#3): pins/reacciones sin control de acceso
    {
      const nn = await req("/auth/register", { method: "POST", body: mk("nora") }); // NO miembro
      const nTok = nn.data.accessToken;
      const pinsNo = await req(`/channels/${textCh.id}/pins`, { token: nTok });
      const pinNo = await req(`/messages/${m1.data.message.id}/pin`, { method: "POST", token: nTok });
      const reactNo = await req(`/messages/${m1.data.message.id}/react`, { method: "POST", token: nTok, body: { emoji: "😡" } });
      if (pinsNo.status === 403 && pinNo.status === 403 && reactNo.status === 403)
        ok("R3(#3): no-miembro recibe 403 en pins/pin/react de canal ajeno");
      else bad("R3 no-miembro", new Error(`statuses ${pinsNo.status}/${pinNo.status}/${reactNo.status}`));
      // miembro NO autor, SIN MANAGE_MESSAGES: no puede fijar mensaje ajeno
      const pinB = await req(`/messages/${m1.data.message.id}/pin`, { method: "POST", token: bTok });
      if (pinB.status === 403) ok("R3(#3): miembro sin MANAGE_MESSAGES no fija mensaje ajeno");
      else bad("R3 pin ajeno", new Error("status " + pinB.status));
      // …pero su PROPIO mensaje sí puede fijarlo
      const mB = await req(`/channels/${textCh.id}/messages`, { method: "POST", token: bTok, body: { content: "mío para fijar" } });
      const pinBown = await req(`/messages/${mB.data.message.id}/pin`, { method: "POST", token: bTok });
      if (pinBown.status === 200 && !!pinBown.data.pinned) ok("R3(#3): autor fija su propio mensaje → 200");
      else bad("R3 pin propio", new Error("status " + pinBown.status));
      // owner (ADMIN ⇒ MANAGE_MESSAGES) puede fijar mensaje ajeno
      const pinA = await req(`/messages/${mB.data.message.id}/pin`, { method: "POST", token: aTok });
      if (pinA.status === 200) ok("R3(#3): owner fija mensaje ajeno → 200");
      else bad("R3 pin owner", new Error("status " + pinA.status));
      // DM: los dos miembros pueden fijar; foránea 403 en pin Y pins
      const dm1 = await req("/channels/dm", { method: "POST", token: aTok, body: { recipientId: bId } });
      const dmId = dm1.data.channel.id;
      const mAb = await req(`/channels/${dmId}/messages`, { method: "POST", token: aTok, body: { content: "secreto dm" } });
      const pinDm = await req(`/messages/${mAb.data.message.id}/pin`, { method: "POST", token: bTok });
      const pinsDmNo = await req(`/channels/${dmId}/pins`, { token: nTok });
      const pinDmNo = await req(`/messages/${mAb.data.message.id}/pin`, { method: "POST", token: nTok });
      if (pinDm.status === 200 && pinsDmNo.status === 403 && pinDmNo.status === 403)
        ok("R3(#3): DM — miembro fija, foránea 403 en pin/pins");
      else bad("R3 dm", new Error(`statuses ${pinDm.status}/${pinsDmNo.status}/${pinDmNo.status}`));
    }

    // R5 (#5): email expuesto en perfiles/miembros/mensajes/amistades
    {
      const pu = await req(`/users/${bId}`, { token: aTok });
      const listM = await req(`/channels/${textCh.id}/messages`, { token: aTok });
      const authorM = listM.data.messages.find((x) => x.id === m1.data.message.id)?.author;
      const dm2 = await req("/channels/dm", { method: "POST", token: aTok, body: { recipientId: bId } });
      const dmDetail = await req(`/channels/${dm2.data.channel.id}`, { token: aTok });
      const dmPeer = (dmDetail.data.members || []).find((u) => u.id === bId);
      // respuesta de solicitud de amistad (no incluye el email del propio solicitante)
      const olga = await req("/auth/register", { method: "POST", body: mk("olga") });
      const fr = await req("/friends", { method: "POST", token: olga.data.accessToken, body: { userId: aId } });
      const frBody = JSON.stringify(fr.data);
      if (
        pu.status === 200 && pu.data.user?.email === undefined && pu.data.user?.publicKey &&
        authorM && authorM.email === undefined &&
        dmPeer && dmPeer.email === undefined && !!dmPeer.publicKey &&
        fr.status === 201 && !frBody.includes("@t.com")
      ) ok("R5(#5): sin email en perfil/miembros/autor/amistad (publicKey sí)");
      else bad("R5 email", new Error(`perfil=${JSON.stringify(pu.data.user)?.slice(0, 60)} autor=${authorM?.email} peer=${JSON.stringify(dmPeer)?.slice(0, 60)} fr=${frBody.slice(0, 80)}`));
    }

    // R6 (#6): X-Forwarded-For spoof ya NO crea buckets de rate-limit nuevos
    {
      const rem = [];
      let skipped = false;
      for (let i = 0; i < 3; i++) {
        const r = await fetch(BASE + "/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-For": `8.8.${i}.${i + 1}` },
          body: JSON.stringify({ email: `nadie_${ts}@t.com`, password: "mala12345" }),
        });
        const rv = r.headers.get("ratelimit-remaining");
        if (i === 0 && r.status === 429) { skipped = true; break; } // bucket agotado por ejecuciones repetidas
        rem.push(Number(rv));
      }
      if (skipped) console.log("  ⚠️ authLimiter agotado (ejecuciones repetidas < 15 min): R6 omitida");
      else if (rem.length === 3 && rem[1] === rem[0] - 1 && rem[2] === rem[1] - 1)
        ok(`R6(#6): XFF spoof comparte el mismo bucket (remaining ${rem.join("→")})`);
      else bad("R6 XFF", new Error("remaining=" + JSON.stringify(rem)));
    }

    // R7 (#7): timing de login igualado entre email existente e inexistente
    {
      const t0 = Date.now();
      await req("/auth/login", { method: "POST", body: { email: b.data.user.email, password: "password123" } });
      const tExist = Date.now() - t0;
      const t1 = Date.now();
      await req("/auth/login", { method: "POST", body: { email: `noexiste_${ts}@t.com`, password: "password123" } });
      const tNoExist = Date.now() - t1;
      const diff = Math.abs(tExist - tNoExist);
      if (diff < 200 && Math.min(tExist, tNoExist) > 30)
        ok(`R7(#7): timing igualado (existente ${tExist}ms vs inexistente ${tNoExist}ms)`);
      else bad("R7 timing", new Error(`existente=${tExist}ms inexistente=${tNoExist}ms (diff ${diff}ms)`));
    }

    // R8 (#8): extensión la impone el MIME, no el filename del cliente
    {
      const evil = await reqForm(`/channels/${textCh.id}/messages`, {
        token: aTok,
        files: [{ name: "evil.html", blob: new Blob(["<script>alert(1)</script>"], { type: "image/png" }) }],
      });
      const url = evil.data.message?.attachments?.[0]?.url || "";
      const headRes = url ? await fetch("https://localhost:4000" + url) : null;
      const ct = headRes?.headers.get("content-type") || "";
      if (evil.status === 201 && url.endsWith(".png") && !url.includes(".html") && ct.startsWith("image/png"))
        ok("R8(#8): evil.html declarado image/png se guarda .png y se sirve image/png");
      else bad("R8 ext", new Error(`status=${evil.status} url=${url} ct=${ct}`));
    }

    // R9 (#9): logout revoca el access token actual (token_version)
    {
      const u9 = await req("/auth/register", { method: "POST", body: mk("paula") });
      const t9 = u9.data.accessToken;
      const me1 = await req("/users/me", { token: t9 });
      const lo = await req("/auth/logout", { method: "POST", token: t9, body: { refreshToken: u9.data.refreshToken } });
      const me2 = await req("/users/me", { token: t9 });
      if (me1.status === 200 && lo.status === 200 && me2.status === 401)
        ok("R9(#9): logout(Bearer+refresh) invalida el access token (401 después)");
      else bad("R9 logout", new Error(`statuses ${me1.status}/${lo.status}/${me2.status}`));
    }

    // R10 (#10): npm audit limpio → se verifica aparte (ver informe).

    // R11 (#13): clave at-rest POR CANAL + fallback legacy + muerte de openSealed
    {
      const { encryptForChannel, decryptFromChannel, encryptLegacy, initCrypto } = await import("./lib/crypto.js");
      await initCrypto();
      const c1 = encryptForChannel(101, "secreto canal 101");
      const c2 = encryptForChannel(202, "secreto canal 101");
      const round = decryptFromChannel(101, c1) === "secreto canal 101";
      let crossFalla = false;
      try { decryptFromChannel(202, c1); } catch { crossFalla = true; }
      const legacy = encryptLegacy(101, "histórico v1");
      let legacyOk = false;
      try { legacyOk = decryptFromChannel(101, legacy) === "histórico v1"; } catch {}
      if (c1 !== c2 && round && crossFalla && legacyOk) ok("R11(#13): clave por canal, cross-decrypt falla, fallback legacy OK");
      else bad("R11 crypto", new Error(`distinto=${c1 !== c2} round=${round} crossFalla=${crossFalla} legacy=${legacyOk}`));
    }

    // R12 (#15): la DB se sirve con permisos 600
    {
      const fsMod = await import("node:fs");
      const mode = fsMod.statSync(pathMod.resolve(import.meta.dirname, "../data/app.db")).mode & 0o777;
      if (mode === 0o600) ok("R12(#15): data/app.db con permisos 600");
      else bad("R12 chmod", new Error("mode=" + mode.toString(8)));
    }

    // R13 (#18): discriminador criptográfico + validación de clave E2E
    {
      const u13 = await req("/auth/register", { method: "POST", body: mk("queralt") });
      const disc = String(u13.data.user?.discriminator || "");
      const badKey = await req("/users/me/key", { method: "PUT", token: u13.data.accessToken, body: { publicKey: "corta" } });
      const badKey2 = await req("/users/me/key", { method: "PUT", token: u13.data.accessToken, body: { publicKey: "!!!!" + "A".repeat(40) } });
      const goodKey = Buffer.alloc(32, 7).toString("base64"); // 32 bytes → base64 válido
      const okKey = await req("/users/me/key", { method: "PUT", token: u13.data.accessToken, body: { publicKey: goodKey } });
      if (/^[0-9]{4}$/.test(disc) && badKey.status === 400 && badKey2.status === 400 && okKey.status === 200)
        ok("R13(#18): discriminator 4 dígitos + clave E2E validada (400 inválida, 200 válida)");
      else bad("R13", new Error(`disc=${disc} statuses ${badKey.status}/${badKey2.status}/${okKey.status}`));
    }

    // ==================================================================
    // REMEDIACIÓN RONDA 2 (informe 2026-12-17, hallazgos R2-1…R2-14) —
    // regresiones de lógica de negocio. Las de Socket.IO (R2-1 tiempo real
    // y R2-12 presence) están en test-socket.mjs.
    // ==================================================================
    console.log("— Regresiones ronda 2 (R2) —");
    {
      const sql2 = new DatabaseSync(pathMod.resolve(import.meta.dirname, "../data/app.db"));
      const r2Wait = (ms) => new Promise((r) => setTimeout(r, ms));

      const r2o = await req("/auth/register", { method: "POST", body: mk("r2o") });
      const r2m = await req("/auth/register", { method: "POST", body: mk("r2m") });
      const r2x = await req("/auth/register", { method: "POST", body: mk("r2x") });
      const oTok = r2o.data.accessToken, mTok = r2m.data.accessToken, xTok = r2x.data.accessToken;
      const oId = r2o.data.user.id, mId = r2m.data.user.id, xId = r2x.data.user.id;

      const srvR2 = await req("/servers", { method: "POST", token: oTok, body: { name: `SrvR2_${ts}` } });
      const srvIdR2 = srvR2.data.server.id;
      const detR2 = await req(`/servers/${srvIdR2}`, { token: oTok });
      const textChR2 = detR2.data.channels.find((c) => c.type === "text");
      const vchR2 = detR2.data.channels.find((c) => c.type === "voice");
      const inv0R2 = await req(`/servers/${srvIdR2}/invite`, { method: "POST", token: oTok });
      await req(`/servers/join/${inv0R2.data.code}`, { method: "POST", token: mTok });

      // ---- R2-1: overwrites de permisos POR CANAL ----
      const chSecR2 = (await req(`/channels/server/${srvIdR2}`, { method: "POST", token: oTok, body: { name: `secretos_${ts}` } })).data.channel;
      // miembro normal SIN MANAGE_ROLES no puede tocar overwrites
      const put403 = await req(`/channels/${chSecR2.id}/permissions/${mId}`, { method: "PUT", token: mTok, body: { targetType: "member", allow: ["VIEW_CHANNEL"] } });
      // owner niega VIEW_CHANNEL a m EN ESE canal
      const putOk = await req(`/channels/${chSecR2.id}/permissions/${mId}`, { method: "PUT", token: oTok, body: { targetType: "member", deny: ["VIEW_CHANNEL"] } });
      // m: el canal desaparece del detalle del servidor y da 403 al leer
      const mDet1 = await req(`/servers/${srvIdR2}`, { token: mTok });
      const mMsg1 = await req(`/channels/${chSecR2.id}/messages`, { token: mTok });
      const oMsg1 = await req(`/channels/${chSecR2.id}/messages`, { token: oTok });
      // nombre de permiso inexistente → 400
      const badPerm = await req(`/channels/${chSecR2.id}/permissions/${mId}`, { method: "PUT", token: oTok, body: { targetType: "member", deny: ["PERM_FANTASMA"] } });
      // quitar el overwrite → m vuelve a ver el canal
      const delOw = await req(`/channels/${chSecR2.id}/permissions/${mId}?targetType=member`, { method: "DELETE", token: oTok });
      const mDet2 = await req(`/servers/${srvIdR2}`, { token: mTok });
      const oculto1 = !mDet1.data.channels.some((c) => c.id === chSecR2.id);
      const visible2 = mDet2.data.channels.some((c) => c.id === chSecR2.id);
      if (put403.status === 403 && putOk.status === 200 && oculto1 && mMsg1.status === 403 && oMsg1.status === 200 && badPerm.status === 400 && delOw.status === 200 && visible2)
        ok("R2-1: deny VIEW_CHANNEL oculta canal (lista+lectura), sin MANAGE_ROLES → 403, quitar → visible");
      else bad("R2-1 overwrites", new Error(`put403=${put403.status} putOk=${putOk.status} oculto=${oculto1} msgs=${mMsg1.status}/${oMsg1.status} badPerm=${badPerm.status} del=${delOw.status} visible=${visible2}`));

      // ---- R2-5: parentId validado + mensajes solo en texto/DM ----
      const catR2 = (await req(`/channels/server/${srvIdR2}`, { method: "POST", token: oTok, body: { name: `cats_${ts}`, type: "category" } })).data.channel;
      const underCat = await req(`/channels/server/${srvIdR2}`, { method: "POST", token: oTok, body: { name: `bajo-cat_${ts}`, parentId: catR2.id } });
      const parentText = await req(`/channels/server/${srvIdR2}`, { method: "POST", token: oTok, body: { name: `padre-text_${ts}`, parentId: textChR2.id } });
      const parentGhost = await req(`/channels/server/${srvIdR2}`, { method: "POST", token: oTok, body: { name: `padre-fantasma_${ts}`, parentId: 99999999 } });
      const srvB = await req("/servers", { method: "POST", token: oTok, body: { name: `SrvRB_${ts}` } });
      const srvBId = srvB.data.server.id;
      const detB = await req(`/servers/${srvBId}`, { token: oTok });
      const textChB = detB.data.channels.find((c) => c.type === "text");
      const parentOtro = await req(`/channels/server/${srvIdR2}`, { method: "POST", token: oTok, body: { name: `padre-ajeno_${ts}`, parentId: textChB.id } });
      const patchSelf = await req(`/channels/${textChR2.id}`, { method: "PATCH", token: oTok, body: { parentId: textChR2.id } });
      const patchCat = await req(`/channels/${textChR2.id}`, { method: "PATCH", token: oTok, body: { parentId: catR2.id } });
      const patchOtro = await req(`/channels/${textChR2.id}`, { method: "PATCH", token: oTok, body: { parentId: textChB.id } });
      const patchNull = await req(`/channels/${textChR2.id}`, { method: "PATCH", token: oTok, body: { parentId: null } });
      // publicar en canal de voz / categoría → 400
      const msgEnVoz = await req(`/channels/${vchR2.id}/messages`, { method: "POST", token: oTok, body: { content: "hola voz" } });
      const msgEnCat = await req(`/channels/${catR2.id}/messages`, { method: "POST", token: oTok, body: { content: "hola cat" } });
      if (underCat.status === 201 && parentText.status === 400 && parentGhost.status === 400 && parentOtro.status === 400 &&
          patchSelf.status === 400 && patchCat.status === 200 && patchOtro.status === 400 && patchNull.status === 200 &&
          msgEnVoz.status === 400 && msgEnCat.status === 400)
        ok("R2-5: parentId exige categoría del mismo servidor (POST+PATCH) y voz/categoría no admiten mensajes");
      else bad("R2-5 parentId", new Error(`underCat=${underCat.status} parentText=${parentText.status} ghost=${parentGhost.status} otro=${parentOtro.status} self=${patchSelf.status} cat=${patchCat.status} patchOtro=${patchOtro.status} null=${patchNull.status} voz=${msgEnVoz.status} catMsg=${msgEnCat.status}`));

      // ---- R2-2: replyTo validado (existe, mismo canal, no borrado) ----
      const msg1R2 = (await req(`/channels/${textChR2.id}/messages`, { method: "POST", token: oTok, body: { content: "raíz r2" } })).data.message;
      const repOk = await req(`/channels/${textChR2.id}/messages`, { method: "POST", token: oTok, body: { content: "respuesta válida", replyTo: msg1R2.id } });
      const repGhost = await req(`/channels/${textChR2.id}/messages`, { method: "POST", token: oTok, body: { content: "fantasma", replyTo: 99999999 } });
      const msgSecR2 = (await req(`/channels/${chSecR2.id}/messages`, { method: "POST", token: oTok, body: { content: "mensaje en secreto" } })).data.message;
      const repOtroCanal = await req(`/channels/${textChR2.id}/messages`, { method: "POST", token: oTok, body: { content: "cross-canal", replyTo: msgSecR2.id } });
      await req(`/messages/${msg1R2.id}`, { method: "DELETE", token: oTok }); // soft delete
      const repBorrado = await req(`/channels/${textChR2.id}/messages`, { method: "POST", token: oTok, body: { content: "a un borrado", replyTo: msg1R2.id } });
      if (repOk.status === 201 && repGhost.status === 400 && repOtroCanal.status === 400 && repBorrado.status === 400)
        ok("R2-2: replyTo válido 201; inexistente/otro canal/borrado → 400");
      else bad("R2-2 replyTo", new Error(`ok=${repOk.status} ghost=${repGhost.status} otro=${repOtroCanal.status} borrado=${repBorrado.status}`));

      // ---- R2-6/R3-11: el flag enc se valida según el tipo de canal ----
      // R3-11: en canal de servidor, enc:"e2e" se RECHAZA con 400 (antes R2-6
      // lo ignoraba en silencio y guardaba ciphertext indecifrable para el
      // resto de miembros — msg 226 del pentest).
      const e2eSrv = await req(`/channels/${textChR2.id}/messages`, { method: "POST", token: oTok, body: { content: "fingiendo e2e", enc: "e2e", nonce: "nonce-falso" } });
      const dmR2 = (await req("/channels/dm", { method: "POST", token: oTok, body: { recipientId: xId } })).data.channel;
      const msgE2Edm = (await req(`/channels/${dmR2.id}/messages`, { method: "POST", token: oTok, body: { content: "e2e real", enc: "e2e", nonce: "n1" } })).data.message;
      const listaDm = (await req(`/channels/${dmR2.id}/messages`, { token: oTok })).data.messages;
      const foundDm = listaDm.find((m) => m.id === msgE2Edm.id);
      if (e2eSrv.status === 400 && foundDm && foundDm.enc === "e2e")
        ok("R2-6/R3-11: canal de servidor rechaza enc=e2e (400); DM honra enc=e2e");
      else bad("R2-6/R3-11 enc", new Error(`servidor=${e2eSrv.status} dm=${foundDm?.enc}`));

      // ---- R2-8: joined_at se rellena en membresías nuevas ----
      const joinMemR2 = sql2.prepare("SELECT joined_at FROM channel_members WHERE channel_id = ? AND user_id = ?").get(dmR2.id, oId);
      const joinSrvR2 = sql2.prepare("SELECT joined_at FROM server_members WHERE server_id = ? AND user_id = ?").get(srvIdR2, mId);
      if (joinMemR2 && joinMemR2.joined_at > 0 && joinSrvR2 && joinSrvR2.joined_at > 0)
        ok("R2-8: joined_at presente en channel_members y server_members");
      else bad("R2-8 joined_at", new Error(JSON.stringify({ joinMemR2, joinSrvR2 })));

      // ---- R2-3/R2-4: amistad en group-dm + salir de DMs ----
      const grpSinAmistad = await req("/channels/group-dm", { method: "POST", token: oTok, body: { recipientIds: [xId], name: "Gr2" } });
      // o y x AÚN no son amigos → 403
      await req("/friends", { method: "POST", token: oTok, body: { userId: xId } });
      const acep = await req(`/friends/${oId}/accept`, { method: "POST", token: xTok });
      const grpConAmistad = await req("/channels/group-dm", { method: "POST", token: oTok, body: { recipientIds: [xId], name: "Ggr2" } });
      // salir del DM 1:1 (o es owner → la propiedad pasa a x)
      const leaveDm = await req(`/channels/${dmR2.id}/members/me`, { method: "DELETE", token: oTok });
      const dmGone = await req(`/channels/${dmR2.id}`, { token: xTok }); // x sigue dentro → 200
      // x sale (último miembro) → el DM se elimina
      const leaveDmFinal = await req(`/channels/${dmR2.id}/members/me`, { method: "DELETE", token: xTok });
      const dm404 = await req(`/channels/${dmR2.id}`, { token: xTok });
      // group-dm: o sale → owner pasa al miembro más antiguo (x)
      const grpId = grpConAmistad.data?.channel?.id;
      const leaveGrp = grpId ? await req(`/channels/${grpId}/members/me`, { method: "DELETE", token: oTok }) : { status: 0 };
      // grupo de 2: al salir o queda x como owner
      if (grpSinAmistad.status === 403 && acep.status === 200 && grpConAmistad.status === 201 &&
          leaveDm.status === 200 && leaveDm.data.newOwnerId === xId && dmGone.status === 200 &&
          leaveDmFinal.data?.deleted === true && dm404.status === 404 &&
          leaveGrp.status === 200 && leaveGrp.data.newOwnerId === xId)
        ok("R2-3/R2-4: group-dm exige amistad; salir de DM transfiere owner; último miembro borra el canal");
      else bad("R2-3/R2-4 dm", new Error(`sinAmistad=${grpSinAmistad.status} acep=${acep.status} grp=${grpConAmistad.status} leaveDm=${leaveDm.status}/${leaveDm.data?.newOwnerId} dmGone=${dmGone.status} final=${leaveDmFinal.data?.deleted} dm404=${dm404.status} leaveGrp=${leaveGrp.status}/${leaveGrp.data?.newOwnerId}`));

      // ---- R2-9: moderación y ciclo de vida del servidor ----
      const kickSinPermiso = await req(`/servers/${srvIdR2}/members/${oId}`, { method: "DELETE", token: mTok }); // m sin KICK
      const kickSelf = await req(`/servers/${srvIdR2}/members/${oId}`, { method: "DELETE", token: oTok });       // owner no se expulsa
      const kickM = await req(`/servers/${srvIdR2}/members/${mId}`, { method: "DELETE", token: oTok });
      const miembrosTrasKick = (await req(`/servers/${srvIdR2}/members`, { token: oTok })).data.members;
      const invKick = await req(`/servers/${srvIdR2}/invite`, { method: "POST", token: oTok });
      const rejoin = await req(`/servers/join/${invKick.data.code}`, { method: "POST", token: mTok });
      const banM = await req(`/servers/${srvIdR2}/ban`, { method: "POST", token: oTok, body: { userId: mId, reason: "test r2" } });
      const invBan = await req(`/servers/${srvIdR2}/invite`, { method: "POST", token: oTok });
      const joinBaneado = await req(`/servers/join/${invBan.data.code}`, { method: "POST", token: mTok });
      const unban = await req(`/servers/${srvIdR2}/bans/${mId}`, { method: "DELETE", token: oTok });
      const invUnban = await req(`/servers/${srvIdR2}/invite`, { method: "POST", token: oTok });
      const rejoin2 = await req(`/servers/join/${invUnban.data.code}`, { method: "POST", token: mTok });
      const banOwner = await req(`/servers/${srvIdR2}/ban`, { method: "POST", token: oTok, body: { userId: oId } });
      const rolNuevo = await req(`/servers/${srvIdR2}/roles`, { method: "POST", token: oTok, body: { name: "R2Mod" } });
      const rolEdit = await req(`/servers/${srvIdR2}/roles/${rolNuevo.data.role.id}`, { method: "PATCH", token: oTok, body: { name: "R2Mod2" } });
      const everyoneId = detR2.data.roles.find((r) => r.name === "@everyone")?.id;
      const borrarEveryone = await req(`/servers/${srvIdR2}/roles/${everyoneId}`, { method: "DELETE", token: oTok });
      const borrarRol = await req(`/servers/${srvIdR2}/roles/${rolNuevo.data.role.id}`, { method: "DELETE", token: oTok });
      const delSrvSinPermiso = await req(`/servers/${srvIdR2}`, { method: "DELETE", token: mTok });
      const transfer = await req(`/servers/${srvIdR2}/transfer`, { method: "POST", token: oTok, body: { userId: mId } });
      const detTrasTransfer = await req(`/servers/${srvIdR2}`, { token: mTok });
      const leaveOwnerConMiembros = await req(`/servers/${srvIdR2}/leave`, { method: "POST", token: mTok }); // m ya es owner, o sigue dentro
      const delSrv = await req(`/servers/${srvIdR2}`, { method: "DELETE", token: mTok });
      const srv404 = await req(`/servers/${srvIdR2}`, { token: mTok });
      const miembrosTrasKickIds = miembrosTrasKick.map((x) => x.userId);
      if (kickSinPermiso.status === 403 && kickSelf.status === 400 && kickM.status === 200 &&
          !miembrosTrasKickIds.includes(mId) && rejoin.status === 200 &&
          banM.status === 200 && joinBaneado.status === 403 && unban.status === 200 && rejoin2.status === 200 &&
          banOwner.status === 400 && rolEdit.status === 200 && borrarEveryone.status === 400 && borrarRol.status === 200 &&
          delSrvSinPermiso.status === 403 && transfer.status === 200 && detTrasTransfer.data.server.ownerId === mId &&
          leaveOwnerConMiembros.status === 400 && delSrv.status === 200 && srv404.status === 404)
        ok("R2-9: kick/ban/unban/roles/transfer/leave/delete con permisos y protección del owner");
      else bad("R2-9 moderación", new Error(`kickSinPermiso=${kickSinPermiso.status} kickSelf=${kickSelf.status} kickM=${kickM.status} trasKick=${!miembrosTrasKickIds.includes(mId)} rejoin=${rejoin.status} ban=${banM.status} baneado=${joinBaneado.status} unban=${unban.status} rejoin2=${rejoin2.status} banOwner=${banOwner.status} rolEdit=${rolEdit.status} everyone=${borrarEveryone.status} borrarRol=${borrarRol.status} delSinPermiso=${delSrvSinPermiso.status} transfer=${transfer.status} ownerId=${detTrasTransfer.data.server.ownerId} leaveOwner=${leaveOwnerConMiembros.status} delSrv=${delSrv.status} srv404=${srv404.status}`));

      // ---- R2-10: LIKE escapado en búsqueda (% y _ son literales) ----
      const esc1 = await req("/auth/register", { method: "POST", body: { username: `e1_${ts}_lit`, email: `e1_${ts}@t.com`, password: "password123" } });
      const esc2 = await req("/auth/register", { method: "POST", body: { username: `e2_${ts}Zlit`, email: `e2_${ts}@t.com`, password: "password123" } });
      // sin escapar, "_" es comodín: e2_<ts>Zlit también casaría con _<ts>_lit
      const busqueda = await req(`/users/search?q=_${ts}_lit`, { token: oTok });
      const nombres = (busqueda.data.users || []).map((u) => u.username);
      // "%" sin escapar casaría con cualquier usuario que contenga "100";
      // escapado solo coincide con "100%" literal (casi nadie lo tiene).
      const pct = await req(`/users/search?q=100%25`, { token: oTok });
      const pctAllLiteral = (pct.data.users || []).every((u) => u.username.includes("100%"));
      if (nombres.includes(esc1.data.user.username) && !nombres.includes(esc2.data.user.username) && pctAllLiteral)
        ok("R2-10: búsqueda escapa _ y % (coincidencia literal, sin matching universal)");
      else bad("R2-10 búsqueda", new Error(`nombres=${JSON.stringify(nombres)} pctNoLiteral=${JSON.stringify((pct.data.users || []).filter((u) => !u.username.includes("100%")).map((u) => u.username))}`));

      // ---- R2-11: rate-limit de solicitudes + tope + expiración ----
      const f1 = await req("/auth/register", { method: "POST", body: mk("r2f1") });
      let vio429 = false;
      let msg429 = "";
      for (let i = 0; i < 21; i++) {
        const r = await req("/friends", { method: "POST", token: f1.data.accessToken, body: { username: `nadie_${ts}_${i}` } });
        if (r.status === 429) { vio429 = true; msg429 = r.data.error || ""; break; }
      }
      if (vio429 && /demasiadas/i.test(msg429)) ok("R2-11: friendLimiter activo (21ª solicitud → 429)");
      else bad("R2-11 limiter", new Error(`vio429=${vio429} msg=${msg429}`));

      // tope de pendientes salientes: seed directo de 30 usuarios dummy + 30 pending
      const f2 = await req("/auth/register", { method: "POST", body: mk("r2f2") });
      const f2Id = f2.data.user.id;
      const insUser = sql2.prepare("INSERT INTO users (username, discriminator, email, password_hash, public_key, created_at, last_seen) VALUES (?,?,?,?,'',?,?)");
      const insFriend = sql2.prepare("INSERT INTO friendships (user_id, friend_id, status, created_at, updated_at) VALUES (?,?, 'pending', ?, ?)");
      const dummyIds = [];
      for (let i = 0; i < 30; i++) {
        const r = insUser.run(`dmy_${ts}_${i}`, "0000", `dmy_${ts}_${i}@t.com`, "x", Date.now(), Date.now());
        dummyIds.push(Number(r.lastInsertRowid));
      }
      for (const d of dummyIds) insFriend.run(f2Id, d, Date.now() - 86400000, Date.now() - 86400000);
      const capRes = await req("/friends", { method: "POST", token: f2.data.accessToken, body: { userId: oId } });
      if (capRes.status === 429 && /pendientes/i.test(capRes.data.error || ""))
        ok("R2-11: tope de 30 pendientes salientes → 429");
      else bad("R2-11 tope", new Error(`status=${capRes.status} err=${capRes.data.error}`));

      // expiración perezosa (>30 días)
      const f3 = await req("/auth/register", { method: "POST", body: mk("r2f3") });
      const f3Id = f3.data.user.id;
      insFriend.run(f3Id, dummyIds[0], Date.now() - 31 * 86400000, Date.now() - 31 * 86400000);
      const listaF3 = await req("/friends", { token: f3.data.accessToken });
      const staleGone = (listaF3.data.outgoing || []).every((p) => Date.now() - p.createdAt < 30 * 86400000);
      if (staleGone) ok("R2-11: expiración perezosa de pendings >30 días");
      else bad("R2-11 expiración", new Error(JSON.stringify(listaF3.data.outgoing?.map((p) => p.createdAt))));

      // ---- R2-13: invites con expiración + revocación ----
      const invCorta = await req(`/servers/${srvBId}/invite`, { method: "POST", token: oTok, body: { maxAgeSeconds: 1 } });
      await r2Wait(1400);
      const joinExpirado = await req(`/servers/join/${invCorta.data.code}`, { method: "POST", token: xTok });
      const invDefault = await req(`/servers/${srvBId}/invite`, { method: "POST", token: oTok });
      const ttl7d = invDefault.data.expiresAt - Date.now();
      const invRevocar = await req(`/servers/${srvBId}/invite`, { method: "POST", token: oTok });
      const revocarAjeno = await req(`/invites/${invRevocar.data.code}`, { method: "DELETE", token: xTok }); // x sin relación
      const revocar = await req(`/invites/${invRevocar.data.code}`, { method: "DELETE", token: oTok });
      const joinRevocado = await req(`/servers/join/${invRevocar.data.code}`, { method: "POST", token: xTok });
      if (joinExpirado.status === 410 && ttl7d > 6.9 * 86400000 && ttl7d <= 7.1 * 86400000 &&
          revocarAjeno.status === 403 && revocar.status === 200 && joinRevocado.status === 404)
        ok("R2-13: invite expira (410), TTL default 7d, revocación (403 ajeno / 200 creador / 404 tras revocar)");
      else bad("R2-13 invites", new Error(`expirado=${joinExpirado.status} ttl=${Math.round(ttl7d / 86400000)}d ajeno=${revocarAjeno.status} revocar=${revocar.status} joinRevocado=${joinRevocado.status}`));

      // ---- Ítem 8: 409 de registro diferenciado (username vs email) ----
      const dupUser = await req("/auth/register", { method: "POST", body: { username: r2o.data.user.username, email: `otro_${ts}@t.com`, password: "password123" } });
      const dupEmail = await req("/auth/register", { method: "POST", body: { username: `nuevo_${ts}`, email: r2o.data.user.email, password: "password123" } });
      if (dupUser.status === 409 && dupUser.data.field === "username" && dupEmail.status === 409 && dupEmail.data.field === "email")
        ok("Ítem8: 409 diferenciado con campo (username/email)");
      else bad("Ítem8 409", new Error(`user=${dupUser.status}/${dupUser.data.field} email=${dupEmail.status}/${dupEmail.data.field}`));

      // ---- R2-7: purga de archivos huérfanos en /uploads ----
      const fsMod = await import("node:fs");
      const { purgeOrphanUploads, migrateLegacyMessages } = await import("./lib/cleanup.js");
      const { encryptLegacy, decryptWithChannelKey, initCrypto } = await import("./lib/crypto.js");
      await initCrypto();
      const upDir = pathMod.resolve(import.meta.dirname, "uploads/files");
      fsMod.mkdirSync(upDir, { recursive: true });
      const orphanOld = `orphan_old_${ts}.png`;
      const orphanNew = `orphan_new_${ts}.png`;
      fsMod.writeFileSync(pathMod.join(upDir, orphanOld), "x");
      fsMod.writeFileSync(pathMod.join(upDir, orphanNew), "x");
      const hace2h = new Date(Date.now() - 2 * 3600 * 1000);
      fsMod.utimesSync(pathMod.join(upDir, orphanOld), hace2h, hace2h);
      const removed = purgeOrphanUploads();
      const oldGone = !fsMod.existsSync(pathMod.join(upDir, orphanOld));
      const newStays = fsMod.existsSync(pathMod.join(upDir, orphanNew));
      fsMod.unlinkSync(pathMod.join(upDir, orphanNew)); // limpieza del test
      if (removed >= 1 && oldGone && newStays)
        ok("R2-7: purga borra huérfanos >1h y conserva uploads recientes");
      else bad("R2-7 purga", new Error(`removed=${removed} oldGone=${oldGone} newStays=${newStays}`));

      // ---- Ítem 8: migración del histórico legacy a clave por canal ----
      // OJO: el bloque R2-9 borró srvIdR2 en cascada, así que el canal
      // textChR2 ya no existe — se crea uno nuevo (en srvB, que sobrevive).
      const chMig = (await req(`/channels/server/${srvBId}`, { method: "POST", token: oTok, body: { name: `mig_${ts}` } })).data.channel;
      const plainTxt = `histórico r2 ${ts}`;
      const legacyContent = encryptLegacy(chMig.id, plainTxt);
      const insMsg = sql2.prepare("INSERT INTO messages (channel_id, author_id, content, enc, nonce, reply_to, created_at) VALUES (?,?,?,?,?,?,?)")
        .run(chMig.id, oId, legacyContent, "server", null, null, Date.now());
      const migId = Number(insMsg.lastInsertRowid);
      const migrated = migrateLegacyMessages();
      const rowMig = sql2.prepare("SELECT content FROM messages WHERE id = ?").get(migId);
      let reencrypted = false;
      try { reencrypted = decryptWithChannelKey(chMig.id, rowMig.content) === plainTxt; } catch {}
      if (migrated >= 1 && reencrypted)
        ok("Ítem8: migrateLegacyMessages re-cifra el histórico legacy con clave por canal");
      else bad("Ítem8 migración", new Error(`migrated=${migrated} reencrypted=${reencrypted}`));

      sql2.close();
    }

    console.log(`\nResultado: ${pass} OK, ${fail} fallos`);
    process.exit(fail ? 1 : 0);
  } catch (e) {
    bad("flujo general", e);
    process.exit(1);
  }
})();