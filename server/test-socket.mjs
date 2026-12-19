// Real-time test: presence + message:new relay + pentest regressions
// for Socket.IO (#2 membership in subscribe/voice, #9 revocation on logout).
import { io } from "socket.io-client";

const BASE = "https://localhost:4000";
const API = BASE + "/api";
let pass = 0, fail = 0;
const ok = (name) => { pass++; console.log("  ✅", name); };
const bad = (name, e) => { fail++; console.log("  ❌", name, "-", e.message); };

async function req(path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let payload;
  if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await fetch(API + path, { method, headers, body: payload });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(token) {
  return io(BASE, { path: "/socket.io", auth: { token }, transports: ["websocket"] });
}

function waitForConnect(socket, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout conectando")), timeoutMs);
    socket.once("connect", () => { clearTimeout(t); resolve(socket); });
    socket.once("connect_error", (e) => { clearTimeout(t); reject(e); });
  });
}

(async () => {
  const ts = Date.now();
  const a = await req("/auth/register", { method: "POST", body: { username: `rt_a_${ts}`, email: `rt_a_${ts}@t.com`, password: "password123" } });
  const b = await req("/auth/register", { method: "POST", body: { username: `rt_b_${ts}`, email: `rt_b_${ts}@t.com`, password: "password123" } });
  const c = await req("/auth/register", { method: "POST", body: { username: `rt_c_${ts}`, email: `rt_c_${ts}@t.com`, password: "password123" } });
  const aTok = a.data.accessToken, bTok = b.data.accessToken, cTok = c.data.accessToken;
  const bId = b.data.user.id;

  // create a server + channel owned by a
  const srv = await req("/servers", { method: "POST", token: aTok, body: { name: `RT${ts}` } });
  const srvId = srv.data.server.id;
  const detail = await req(`/servers/${srvId}`, { token: aTok });
  const ch = detail.data.channels.find((x) => x.type === "text");
  const vch = detail.data.channels.find((x) => x.type === "voice");
  // let b join so it can read (c does NOT join: it is R2's outsider user)
  const inv = await req(`/servers/${srvId}/invite`, { method: "POST", token: aTok });
  await req(`/servers/join/${inv.data.code}`, { method: "POST", token: bTok });

  const sa = connect(aTok);
  const sb = connect(bTok);
  const sc = connect(cTok);
  await Promise.all([waitForConnect(sa), waitForConnect(sb), waitForConnect(sc)]);

  // ---- presence (original functionality) ----
  let gotPresence = false;
  sb.on("presence:update", () => { gotPresence = true; });

  // ---- R2 (#2): subscribe ONLY with membership ----
  let gotB = null, gotC = null;
  sa.emit("channel:subscribe", [ch.id]);
  sb.emit("channel:subscribe", [ch.id]);
  sc.emit("channel:subscribe", [ch.id]); // c is not a member → must be ignored
  await wait(300);
  sb.on("message:new", ({ message }) => { if (!gotB && message.content === "ping en vivo") gotB = message; });
  sc.on("message:new", ({ message }) => { if (!gotC && message.content === "ping en vivo") gotC = message; });
  await req(`/channels/${ch.id}/messages`, { method: "POST", token: aTok, body: { content: "ping en vivo" } });
  await wait(1200);
  if (gotB) ok("R2(#2): miembro recibe message:new del canal");
  else bad("R2 miembro", new Error("bob NO recibió su mensaje"));
  if (!gotC) ok("R2(#2): foráneo NO recibe message:new (subscribe sin pertenencia ignorado)");
  else bad("R2 foráneo", new Error("carla-foránea recibió mensaje de canal ajeno"));

  // ---- R2 (#2): voice:signal only between users in the SAME voice channel ----
  sa.emit("voice:join", { channelId: vch.id });
  sb.emit("voice:join", { channelId: vch.id });
  await wait(400);
  let realSig = null, injectedSig = null;
  sb.on("voice:signal", ({ from, data }) => {
    if (data?.sdp === "oferta-real") realSig = { from, data };
    if (data?.sdp === "senal-injected") injectedSig = { from, data };
  });
  sa.emit("voice:signal", { to: bId, data: { sdp: "oferta-real" } });
  await wait(500);
  sc.emit("voice:signal", { to: bId, data: { sdp: "senal-injected" } }); // c is NOT in the voice channel
  await wait(700);
  if (realSig && realSig.from === a.data.user.id) ok("R2(#2): voice:signal se retransmite entre mismos usuarios del canal de voz");
  else bad("R2 signal real", new Error("bob no recibió la señal legítima"));
  if (!injectedSig) ok("R2(#2): voice:signal de usuario fuera del canal de voz se descarta");
  else bad("R2 signal injected", new Error("bob recibió una señal inyectada de un foráneo"));

  sa.close(); sb.close(); sc.close();
  await wait(200);

  // ---- R9 (#9): logout revokes the Socket.IO session (live + reconnection) ----
  {
    const d = await req("/auth/register", { method: "POST", body: { username: `rt_d_${ts}`, email: `rt_d_${ts}@t.com`, password: "password123" } });
    const sd = connect(d.data.accessToken);
    let disconnected = false;
    sd.on("disconnect", () => { disconnected = true; });
    await waitForConnect(sd);
    const lo = await req("/auth/logout", { method: "POST", token: d.data.accessToken, body: { refreshToken: d.data.refreshToken } });
    await wait(500);
    // reconnection with the same (already revoked) token → rejected at the handshake
    const sd2 = connect(d.data.accessToken);
    let reconnectErr = null;
    try { await waitForConnect(sd2, 2500); } catch (e) { reconnectErr = e; }
    if (lo.status === 200 && disconnected) ok("R9(#9): logout corta el socket vivo del usuario");
    else bad("R9 socket vivo", new Error(`logout=${lo.status} disconnect=${disconnected}`));
    if (reconnectErr) ok("R9(#9): reconexión con token revocado rechazada en handshake");
    else bad("R9 handshake", new Error("reconectó con token revocado"));
    sd.close();
  }

  if (gotPresence) ok("presencia recibida (funcionalidad original)");
  else bad("presencia", new Error("bob no recibió presence:update"));

  // ==================================================================
  // ROUND 2 REMEDIATION — Socket.IO regressions (R2-1 real time,
  // R2-3 channel events, R2-12 validated presence:set)
  // ==================================================================

  // ---- R2-1: deny VIEW_CHANNEL cuts access in real time ----
  {
    const ch3 = (await req(`/channels/server/${srvId}`, { method: "POST", token: aTok, body: { name: `oculto_${ts}` } })).data.channel;
    const sa2 = connect(aTok);
    const sb2 = connect(bTok);
    await Promise.all([waitForConnect(sa2), waitForConnect(sb2)]);
    // with permission: b receives the message
    sa2.emit("channel:subscribe", [ch3.id]);
    sb2.emit("channel:subscribe", [ch3.id]);
    await wait(200);
    let recvBefore = null;
    sb2.on("message:new", ({ message }) => { if (message.content === "ping oculto 1") recvBefore = message; });
    await req(`/channels/${ch3.id}/messages`, { method: "POST", token: aTok, body: { content: "ping oculto 1" } });
    await wait(800);
    // owner denies VIEW_CHANNEL to b IN THAT channel
    const deny = await req(`/channels/${ch3.id}/permissions/${bId}`, { method: "PUT", token: aTok, body: { targetType: "member", deny: ["VIEW_CHANNEL"] } });
    await wait(300);
    // NOTE: b does NOT unsubscribe — it has been in the room since before. The
    // server MUST HAVE EVICTED it (enforceChannelAccess); the relay must not pass.
    let recvAfter = null;
    sb2.on("message:new", ({ message }) => { if (message.content === "ping oculto 2") recvAfter = message; });
    await req(`/channels/${ch3.id}/messages`, { method: "POST", token: aTok, body: { content: "ping oculto 2" } });
    await wait(800);
    // the overwrite is removed → b resubscribes (now it does have access) and receives
    const undeny = await req(`/channels/${ch3.id}/permissions/${bId}?targetType=member`, { method: "DELETE", token: aTok });
    await wait(300);
    sb2.emit("channel:subscribe", [ch3.id]);
    await wait(200);
    let recvRestored = null;
    sb2.on("message:new", ({ message }) => { if (message.content === "ping oculto 3") recvRestored = message; });
    await req(`/channels/${ch3.id}/messages`, { method: "POST", token: aTok, body: { content: "ping oculto 3" } });
    await wait(800);
    if (deny.status === 200 && undeny.status === 200 && recvBefore && !recvAfter && recvRestored)
      ok("R2-1: deny VIEW_CHANNEL expulsa del canal en vivo (relay cortado); al quitar, se restaura");
    else bad("R2-1 socket", new Error(`deny=${deny.status} undeny=${undeny.status} antes=${!!recvBefore} trasDeny=${!!recvAfter} restaurado=${!!recvRestored}`));
    sa2.close(); sb2.close();
  }

  // ---- R2-3: channel:added reaches the group-dm member instantly ----
  {
    await req("/friends", { method: "POST", token: aTok, body: { userId: bId } });
    await req(`/friends/${a.data.user.id}/accept`, { method: "POST", token: bTok });
    const sb3 = connect(bTok);
    await waitForConnect(sb3);
    let added = null;
    sb3.on("channel:added", ({ channel }) => { if (channel?.type === "group_dm") added = channel; });
    await wait(200);
    const grp = await req("/channels/group-dm", { method: "POST", token: aTok, body: { recipientIds: [bId], name: "GrUp" } });
    await wait(900);
    if (grp.status === 201 && added && added.id === grp.data.channel.id)
      ok("R2-3: channel:added llega al miembro del group-dm al instante");
    else bad("R2-3 socket", new Error(`grp=${grp.status} added=${JSON.stringify(added)}`));
    sb3.close();
  }

  // ---- R2-12: presence:set validates status (whitelist) and customStatus ----
  {
    const d2 = await req("/auth/register", { method: "POST", body: { username: `rt_p_${ts}`, email: `rt_p_${ts}@t.com`, password: "password123" } });
    const sd = connect(d2.data.accessToken);
    await waitForConnect(sd);
    // invalid values → silently ignored (status stays 'online')
    sd.emit("presence:set", { status: "banana", customStatus: "x".repeat(200) });
    await wait(500);
    const me1 = await req("/users/me", { token: d2.data.accessToken });
    // valid → applied
    sd.emit("presence:set", { status: "dnd", customStatus: "r2 ok" });
    await wait(500);
    const me2 = await req("/users/me", { token: d2.data.accessToken });
    const s1 = me1.data.user?.status, s2 = me2.data.user?.status, cs2 = me2.data.user?.customStatus;
    if (s1 === "online" && s2 === "dnd" && cs2 === "r2 ok")
      ok("R2-12: presence:set ignora status inválido/customStatus >128 y aplica los válidos");
    else bad("R2-12 presence", new Error(`s1=${s1} s2=${s2} cs=${cs2}`));
    sd.close();
  }

  console.log(`\nResultado socket: ${pass} OK, ${fail} fallos`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("ERROR", e); process.exit(1); });