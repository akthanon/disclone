// Voice signalling smoke test: verifies that voice:peers / peer-joined /
// state carry the user with a REAL name (fix for "Usuario 43").
import { io } from "socket.io-client";

const BASE = "https://localhost:4000";
const API = BASE + "/api";
let pass = 0, fail = 0;
const ok = (n) => { pass++; console.log("  ✅", n); };
const bad = (n, e) => { fail++; console.log("  ❌", n, "-", e.message); };

async function req(path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let payload;
  if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await fetch(API + path, { method, headers, body: payload });
  return res.json();
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const connect = (token) => io(BASE, { path: "/socket.io", auth: { token }, transports: ["websocket"] });

(async () => {
  const ts = Date.now();
  const a = await req("/auth/register", { method: "POST", body: { username: `vc_a_${ts}`, email: `vc_a_${ts}@t.com`, password: "password123" } });
  const b = await req("/auth/register", { method: "POST", body: { username: `vc_b_${ts}`, email: `vc_b_${ts}@t.com`, password: "password123" } });
  const srv = await req("/servers", { method: "POST", token: a.accessToken, body: { name: `VC${ts}` } });
  const detail = await req(`/servers/${srv.server.id}`, { token: a.accessToken });
  const voiceCh = detail.channels.find((c) => c.type === "voice");
  const inv = await req(`/servers/${srv.server.id}/invite`, { method: "POST", token: a.accessToken });
  await req(`/servers/join/${inv.code}`, { method: "POST", token: b.accessToken });

  const sa = connect(a.accessToken);
  const sb = connect(b.accessToken);
  await wait(300);

  // events A will receive (already in the channel) when B joins
  const seen = { peerJoined: null, peers: null, state: null, media: null };
  sa.on("voice:peer-joined", (p) => { if (!seen.peerJoined) seen.peerJoined = p; });
  sa.on("voice:media-state", (p) => { if (!seen.media) seen.media = p; });
  // events B will receive on entering (A was already there)
  const seenB = { peers: null, state: null };
  sb.on("voice:peers", (p) => { if (!seenB.peers) seenB.peers = p; });
  sb.on("voice:state", (p) => { if (!seenB.state) seenB.state = p; });

  // A enters first
  sa.emit("voice:join", { channelId: voiceCh.id });
  await wait(300);
  // B joins after → A receives voice:peer-joined; B receives voice:peers/state
  sb.emit("voice:join", { channelId: voiceCh.id });
  await wait(500);

  try {
    if (seen.peerJoined?.user?.username === `vc_b_${ts}`) ok("voice:peer-joined lleva username real");
    else bad("peer-joined user", new Error(JSON.stringify(seen.peerJoined)));
    const peer = seenB.peers?.peers?.[0];
    if (peer && typeof peer === "object" && peer.username === `vc_a_${ts}` && peer.id === a.user.id)
      ok("voice:peers trae {id, username} (no ids crudos)");
    else bad("voice:peers", new Error(JSON.stringify(seenB.peers)));
    const st = seenB.state?.states?.find((s) => s.userId === a.user.id);
    if (st?.user?.username === `vc_a_${ts}`) ok("voice:state trae nombre por participante");
    else bad("voice:state", new Error(JSON.stringify(seenB.state)));

    // media-state: B announces camera turned on → A receives it
    sb.emit("voice:media-state", { channelId: voiceCh.id, media: { mic: true, cam: true, screen: false } });
    await wait(300);
    if (seen.media?.userId === b.user.id && seen.media?.media?.cam === true) ok("voice:media-state relay OK");
    else bad("media-state", new Error(JSON.stringify(seen.media)));
  } catch (e) {
    bad("flujo", e);
  }

  sa.close(); sb.close();
  console.log(`\nResultado voz: ${pass} OK, ${fail} fallos`);
  process.exit(fail ? 1 : 0);
})();