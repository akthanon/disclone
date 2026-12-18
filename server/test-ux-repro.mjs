// DIAGNÓSTICO UX v7: join de voz tras reload — consola, websocket frames, errores
import { chromium } from "playwright";

const BASE = "https://localhost:4000";
const API = BASE + "/api";

async function req(path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let payload;
  if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await fetch(API + path, { method, headers, body: payload });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const ts = Date.now();
  const u = `vox_${ts}`;
  const srvName = `VOXSRV${ts}`;
  const ra = await req("/auth/register", { method: "POST", body: { username: u, email: `${u}@t.com`, password: "password123" } });
  const A = { token: ra.data.accessToken, user: ra.data.user };
  const srv = await req("/servers", { method: "POST", token: A.token, body: { name: srvName } });
  const srvId = srv.data.server.id;
  const detail = await req(`/servers/${srvId}`, { token: A.token });
  const voiceCh = detail.data.channels.find((c) => c.type === "voice");
  console.log("servidor:", srvId, "voz:", voiceCh?.id, voiceCh?.name);

  const browser = await chromium.launch({
    args: ["--no-sandbox", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
  });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ["camera", "microphone"], viewport: { width: 1280, height: 800 } });
  const pa = await ctx.newPage();
  const logs = [];
  const errors = [];
  const wsFrames = [];
  pa.on("console", (m) => logs.push(`[${m.type()}] ${m.text().slice(0, 200)}`));
  pa.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));

  await pa.goto(BASE, { waitUntil: "domcontentloaded" });
  await pa.fill('input[type="email"]', A.user.email, { timeout: 15000 });
  await pa.fill('input[type="password"]', "password123");
  await pa.getByRole("button", { name: /Iniciar sesión/i }).click();
  await pa.waitForSelector(".rail-item", { timeout: 20000 });

  async function enterVoice(tag) {
    console.log(`\n### ${tag}: rail click + wait + voice click`);
    await pa.locator(`.rail-item[title="${srvName}"]`).click({ timeout: 15000 });
    await pa.waitForFunction((id) => window.__disclone?.getState()?.serverDetail?.server?.id === id, srvId, { timeout: 15000 });
    console.log("serverDetail cargado ✓");
    const rows = await pa.locator(".channel-item:has(.voice-icon)").count();
    console.log("filas .channel-item:has(.voice-icon):", rows);
    await pa.locator(".channel-item:has(.voice-icon)", { hasText: voiceCh.name }).first().click({ timeout: 10000 });
    console.log("clic en canal de voz dado");
    try {
      await pa.waitForSelector(".voice-bar", { timeout: 8000 });
      console.log("✅ .voice-bar appeared");
      return true;
    } catch {
      const st = await pa.evaluate(() => {
        const s = window.__disclone?.getState();
        return s ? { voiceChannelId: s.voiceChannelId, currentChannelId: s.currentChannelId, user: s.user?.username, toast: s.toast } : null;
      });
      console.log("❌ sin .voice-bar; estado:", JSON.stringify(st));
      return false;
    }
  }

  await enterVoice("ENTRADA 1 (fresh)");
  console.log("\n--- reload ---");
  await pa.reload({ waitUntil: "domcontentloaded" });
  await pa.waitForSelector(".rail-item", { timeout: 20000 });
  logs.length = 0; errors.length = 0; wsFrames.length = 0;
  const ok2 = await enterVoice("ENTRADA 2 (post-reload)");
  await wait(2000);

  console.log("\n--- console tras reload ---");
  console.log(logs.join("\n") || "(vacío)");
  console.log("--- pageerrors tras reload ---");
  console.log(errors.join("\n") || "(ninguno)");
  console.log("--- frames websocket ENVIADOS tras reload ---");
  console.log(wsFrames.slice(0, 30).join("\n") || "(ninguno)");
  const finalSt = await pa.evaluate(() => {
    const s = window.__disclone?.getState();
    return s ? { voiceChannelId: s.voiceChannelId, roster: s.voiceRoster, participants: Object.keys(s.voiceParticipants || {}) } : null;
  });
  console.log("--- estado final ---", JSON.stringify(finalSt));

  await browser.close();
  process.exit(0);
})().catch((e) => { console.error("ERROR", e); process.exit(1); });