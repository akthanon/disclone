// Test del sistema de amigos: búsqueda, solicitudes, aceptación, MD y
// regresión del bug replyTo:null (400).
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
  const mk = (n) => ({ username: `${n}_${ts}`, email: `${n}_${ts}@f.com`, password: "password123" });

  console.log("— Amigos —");
  const a = await req("/auth/register", { method: "POST", body: mk("ana") });
  const b = await req("/auth/register", { method: "POST", body: mk("bruno") });
  const aTok = a.data.accessToken, bTok = b.data.accessToken;
  const aId = a.data.user.id, bId = b.data.user.id;
  const aName = a.data.user.username, bName = b.data.user.username;
  if (aTok && bTok) ok("register dos usuarios");

  // Búsqueda global encuentra al otro usuario. OJO: se busca con el nombre
  // COMPLETO — la variante parcial (`bName.slice(0,6)`="bruno_") activa el
  // comodín `_` de SQL LIKE y, con `ORDER BY username LIMIT 12`, los
  // bruno_* acumulados por ejecuciones anteriores desplazaban al usuario
  // nuevo fuera del resultado.
  const search = await req(`/users/search?q=${encodeURIComponent(bName)}`, { token: aTok });
  if (search.data.users?.some((u) => u.id === bId)) ok("búsqueda global encuentra usuarios");
  else bad("búsqueda", new Error("no encontró al usuario"));

  // Solicitud de ana → bruno por username
  const reqSend = await req("/friends", { method: "POST", token: aTok, body: { username: bName } });
  if (reqSend.status === 201) ok("ana envía solicitud a bruno");
  else bad("enviar solicitud", new Error("status " + reqSend.status + " " + JSON.stringify(reqSend.data)));

  // Duplicada → 409
  const dup = await req("/friends", { method: "POST", token: aTok, body: { username: bName } });
  if (dup.status === 409) ok("solicitud duplicada rechazada (409)");
  else bad("duplicada", new Error("esperaba 409, recibió " + dup.status));

  // A la inversa (bruno→ana con pendiente) → auto-aceptación mutua
  const back = await req("/friends", { method: "POST", token: bTok, body: { username: aName } });
  if (back.status === 200 && back.data.autoAccepted) ok("solicitud mutua se auto-acepta");
  else bad("auto-aceptación", new Error("status " + back.status + " " + JSON.stringify(back.data)));

  // Ambos ven al otro como amigo
  const fa = await req("/friends", { token: aTok });
  const fb = await req("/friends", { token: bTok });
  if (fa.data.friends?.some((f) => f.user.id === bId) && fb.data.friends?.some((f) => f.user.id === aId))
    ok("lista de amigos simétrica");
  else bad("lista de amigos", new Error(JSON.stringify(fa.data).slice(0, 120)));

  // Agregar ya-amigo → 409
  const again = await req("/friends", { method: "POST", token: aTok, body: { userId: bId } });
  if (again.status === 409) ok("agregar ya un amigo rechazado (409)");
  else bad("ya-amigo", new Error("esperaba 409, recibió " + again.status));

  console.log("— MD entre amigos + regresión replyTo:null —");
  const dm = await req("/channels/dm", { method: "POST", token: aTok, body: { recipientId: bId } });
  const chId = dm.data.channel?.id;
  if (chId) ok("abrir MD ana↔bruno (id " + chId + ")");
  else bad("abrir MD", new Error(JSON.stringify(dm.data)));

  // El bug que reportó el usuario: el cliente manda replyTo:null → antes 400
  const m1 = await req(`/channels/${chId}/messages`, {
    method: "POST", token: aTok,
    body: { content: "hola con replyTo null", replyTo: null, enc: undefined, nonce: undefined },
  });
  if (m1.status === 201) ok("mensaje con replyTo:null funciona (antes daba 400)");
  else bad("replyTo:null", new Error("status " + m1.status + " " + JSON.stringify(m1.data)));

  // Respuesta citada real
  const m2 = await req(`/channels/${chId}/messages`, {
    method: "POST", token: bTok,
    body: { content: "respondiendo", replyTo: m1.data.message.id },
  });
  if (m2.status === 201 && m2.data.message.replyTo === m1.data.message.id) ok("respuesta citada (replyTo) preservada");
  else bad("replyTo cite", new Error(JSON.stringify(m2.data).slice(0, 120)));

  // Eliminar amistad
  const del = await req(`/friends/${bId}`, { method: "DELETE", token: aTok });
  if (del.status === 200) ok("eliminar amistad");
  else bad("eliminar amistad", new Error("status " + del.status));
  const fa2 = await req("/friends", { token: aTok });
  if (!fa2.data.friends?.some((f) => f.user.id === bId)) ok("amigo eliminado de la lista");
  else bad("post-eliminación", new Error("sigue en la lista"));

  console.log(`\nResultado: ${pass} OK, ${fail} fallos`);
  if (fail > 0) process.exit(1);
  console.log("✅ PRUEBA DE AMIGOS OK");
})().catch((e) => {
  console.error("💥 fallo inesperado:", e);
  process.exit(1);
});