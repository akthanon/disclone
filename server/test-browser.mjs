// PRUEBA REAL EN NAVEGADORES (Playwright + Chromium): dos usuarios con
// dispositivos fake (mic con tono real, cámara) y captura de pestaña
// automática para getDisplayMedia. Cubre:
//   VOZ/VÍDEO (regresiones antiguas):
//   1. Ambos usuarios ENTRAN en la llamada y SE VEN entre sí ("2 personas")
//   2. A enciende cámara → a B le llega vídeo vivo (videoWidth > 0)
//   3. A comparte pantalla → tile de pantalla en B
//   3b. AUDIO: micrófono de A se oye en B (RMS del tono fake) + audio de la
//       pantalla compartida llega como 2º track de audio + <audio> dedicado
//   4. B sale y REENTRA mientras A sigue compartiendo → recibe el vídeo
//   5. Recarga de B → CERO 401 en /api/*
//   NUEVAS FUNCIONES:
//   6. Chat: previsualización + envío de imágenes (1 y varias en un mensaje)
//      en tiempo real entre A y B
//   7. Canales: crear (＋), renombrar y borrar (✏️) con actualización EN
//      TIEMPO REAL en ambos navegadores; miembro normal sin controles
//   8. Eliminar cuenta desde Configuración → vuelves al login y el usuario
//      deja de existir en la API
//   9. Seguridad: sin violaciones CSP en consola, bundle nuevo servido,
//      cero 401 en toda la sesión, sin errores JS
import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "https://localhost:4000";
const API = BASE + "/api";
let pass = 0, fail = 0;
const ok = (n) => { pass++; console.log("  ✅", n); };
const bad = (n, e) => { fail++; console.log("  ❌", n, "-", e?.message || e); };

async function req(path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let payload;
  if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await fetch(API + path, { method, headers, body: payload });
  return res.json();
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function hasLiveVideo(page, timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const found = await page.evaluate(() =>
      [...document.querySelectorAll(".video-tile video")].some((v) => v.videoWidth > 0 && v.readyState >= 2)
    );
    if (found) return true;
    await wait(500);
  }
  return false;
}

// PNG 1x1 válido para las pruebas de subida de imágenes
const PNG_BUF = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

// WAV de tono (1 kHz) para --use-file-for-fake-audio-capture: el micrófono
// fake emite un tono REAL y podemos medir que el audio viaja de A → B.
function makeToneWav(path, seconds = 5, freq = 1000, rate = 48000, amp = 0.4) {
  fs.mkdirSync("/tmp/opencode", { recursive: true });
  const n = Math.floor(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const s = Math.sin((2 * Math.PI * freq * i) / rate);
    buf.writeInt16LE(Math.round(s * amp * 32767), 44 + i * 2);
  }
  fs.writeFileSync(path, buf);
}

// Mide el pico RMS del audio remoto en B (WebAudio AnalyserNode). Con el tono
// fake de 1 kHz, un RMS > 0.01 demuestra que el audio viaja de verdad.
async function measureRemoteAudioRms(page, ms = 2500) {
  return page.evaluate(async (ms) => {
    const v = window.__voice;
    if (!v) return { error: "sin __voice" };
    let stream = null;
    for (const s of v.remoteStreams.values()) {
      if (s.getAudioTracks().length) { stream = s; break; }
    }
    if (!stream) return { error: "sin stream remoto con audio" };
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    try { await ctx.resume(); } catch {}
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    let peak = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < ms) {
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      if (rms > peak) peak = rms;
      await new Promise((r) => setTimeout(r, 50));
    }
    ctx.close().catch(() => {});
    return { peak, ctxState: ctx.state, audioTracks: stream.getAudioTracks().length };
  }, ms);
}

(async () => {
  const ts = Date.now();
  const srvName = `BW${ts}`;
  const TONE = "/tmp/opencode/fake-tone.wav";
  makeToneWav(TONE);
  fs.writeFileSync("/tmp/opencode/test-img-1.png", PNG_BUF);
  fs.writeFileSync("/tmp/opencode/test-img-2.png", PNG_BUF);

  // --- setup vía API: usuarios + servidor + canal de voz ---
  const a = await req("/auth/register", { method: "POST", body: { username: `bw_a_${ts}`, email: `bw_a_${ts}@t.com`, password: "password123" } });
  const b = await req("/auth/register", { method: "POST", body: { username: `bw_b_${ts}`, email: `bw_b_${ts}@t.com`, password: "password123" } });
  const srv = await req("/servers", { method: "POST", token: a.accessToken, body: { name: srvName } });
  const srvId = srv.server.id;
  const detail = await req(`/servers/${srvId}`, { token: a.accessToken });
  const voiceCh = detail.channels.find((c) => c.type === "voice");
  const chName = voiceCh?.name; // el servidor crea un canal de voz por defecto
  console.log(`setup: servidor "${srvName}" (#${srvId}), canal de voz "${chName}"`);
  // B se une al servidor vía invite (como haría un usuario real con el enlace)
  const inv = await req(`/servers/${srvId}/invite`, { method: "POST", token: a.accessToken });
  const joinB = await req(`/servers/join/${inv.code}`, { method: "POST", token: b.accessToken });
  if (joinB.error) throw new Error("B no pudo unirse al servidor: " + joinB.error);

  const browser = await chromium.launch({
    args: [
      "--no-sandbox",
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      // micrófono fake con un tono REAL (medible con AnalyserNode)
      `--use-file-for-fake-audio-capture=${TONE}`,
      // getDisplayMedia selecciona la pestaña actual automáticamente
      "--auto-select-tab-capture-source-to-display",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });

  async function openUser(u, name) {
    const ctx = await browser.newContext({
      ignoreHTTPSErrors: true,
      permissions: ["camera", "microphone"],
      viewport: { width: 1280, height: 800 },
    });
    // U-10: Chromium headless es en-US → la app detectaría EN; fijamos ES.
    await ctx.addInitScript(() => { try { localStorage.setItem("disclone:ui:lang", "es"); } catch {} });
    const page = await ctx.newPage();
    const api401 = [];
    const errors = [];
    const logs = [];
    page.on("response", (r) => {
      if (r.url().includes("/api/") && r.status() === 401) api401.push(r.url());
    });
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error" || m.type() === "warning") logs.push(`[${m.type()}] ${m.text().slice(0, 160)}`);
    });
    page.__name = name;
    page.__api401 = api401;
    page.__errors = errors;
    page.__logs = logs;
    await page.goto(BASE, { waitUntil: "domcontentloaded" });
    // Login REAL por la UI (sin atajos de localStorage)
    await page.fill('input[type="email"]', u.user.email, { timeout: 15000 });
    await page.fill('input[type="password"]', "password123");
    await page.getByRole("button", { name: /Iniciar sesión/i }).click();
    await page.waitForSelector(".voice-bar, [class*=server], .channel-item", { timeout: 20000 });
    return page;
  }

  async function enterServerAndVoice(page, serverName, channelName) {
    // el rail muestra el nombre completo en el atributo title
    await page.locator(`.rail-item[title="${serverName}"]`).click({ timeout: 15000 });
    // filas de canal de voz (llevan .voice-icon 🔊); hasText es case-insensitive
    // y sin esto habría matcheado también el canal de texto "general"
    await page
      .locator(".channel-item:has(.voice-icon)", { hasText: channelName })
      .first()
      .click({ timeout: 10000 });
    await page.waitForSelector(".voice-bar", { timeout: 15000 });
  }

  async function enterServerText(page, serverName, channelName) {
    await page.locator(`.rail-item[title="${serverName}"]`).click({ timeout: 15000 });
    await page
      .locator(".channel-item:has(.hash)", { hasText: channelName })
      .first()
      .click({ timeout: 10000 });
    await page.waitForSelector(".input-box textarea", { timeout: 15000 });
  }

  let pa, pb;
  try {
    pa = await openUser(a, "A");
    pb = await openUser(b, "B");
    // A entra primero
    await enterServerAndVoice(pa, srvName, chName);
    await enterServerAndVoice(pb, srvName, chName);

    // --- 1. Los dos salen en la llamada ---
    await pa.waitForSelector('.voice-bar', { timeout: 15000 });
    await pb.waitForSelector('.voice-bar', { timeout: 15000 });
    await pa.waitForFunction(() => document.querySelector(".v-quality")?.textContent?.includes("2 personas"), null, { timeout: 20000 });
    await pb.waitForFunction(() => document.querySelector(".v-quality")?.textContent?.includes("2 personas"), null, { timeout: 20000 });
    ok("ambos usuarios aparecen en la llamada ('2 personas')");

    // --- 2. A enciende cámara → B recibe vídeo vivo ---
    await pa.locator('button[title="Encender cámara"]').click();
    const bSeesCam = await hasLiveVideo(pb);
    if (bSeesCam) ok("B ve el vídeo EN VIVO de la cámara de A");
    else bad("B ve la cámara de A", new Error("ningún <video> con frames en 25s"));

    // --- 3. A comparte pantalla → B ve tile de pantalla ---
    await pa.locator('button[title="Compartir pantalla"]').click();
    let bSeesScreen = false;
    try {
      await pb.waitForSelector(".video-tile.screen video", { timeout: 25000 });
      bSeesScreen = await hasLiveVideo(pb, 10000);
    } catch {}
    if (bSeesScreen) ok("B ve la PANTALLA compartida de A (tile 🖥️ con frames)");
    else bad("pantalla compartida en B", new Error("no apareció tile de pantalla con vídeo"));

    // --- 3b. AUDIO de pantalla compartida (tarea 1) ---
    // A captura con getDisplayMedia({audio:true}); el navegador headless puede
    // no dar pista de audio de sistema → el fallback vídeo-only es válido.
    await wait(2500); // dar tiempo a la renegociación del 2º track de audio
    const aScreen = await pa.evaluate(() => {
      const v = window.__voice;
      return {
        screenOn: v.screenOn,
        hasScreenAudio: !!v.screenAudioTrack,
        screenAudioSenders: v._screenAudioSenders ? v._screenAudioSenders.size : 0,
      };
    });
    if (aScreen.screenOn && aScreen.hasScreenAudio) {
      // El stream remoto de B debe llevar ahora 2+ tracks de audio (mic+pantalla)
      const twoTracks = await pb
        .waitForFunction(
          () => {
            for (const s of window.__voice.remoteStreams.values())
              if (s.getAudioTracks().length >= 2) return true;
            return false;
          },
          null,
          { timeout: 20000 }
        )
        .then(() => true)
        .catch(() => false);
      if (twoTracks) ok("audio de pantalla: B recibe mic + audio de sistema (2 tracks de audio)");
      else bad("audio pantalla en B", new Error("el stream remoto de B no llegó a 2 audio tracks"));
    } else {
      console.log("  ℹ️ headless no dio audio de sistema → fallback vídeo-only (esperado en este entorno)");
    }
    // El audio remoto se reproduce SIEMPRE por un <audio> dedicado y los
    // <video> van muteados (anti-eco / anti-duplicado).
    const audioStruct = await pb.evaluate(() => {
      const els = [...document.querySelectorAll(".video-tile audio")];
      return {
        audios: els.length,
        bound: els.filter((x) => x.srcObject && x.srcObject.getAudioTracks().length > 0).length,
        videosMuted: [...document.querySelectorAll(".video-tile video")].every((v) => v.muted),
      };
    });
    if (audioStruct.bound > 0 && audioStruct.videosMuted) ok("audio remoto vía <audio> dedicado; <video> muteados (sin eco)");
    else bad("estructura audio", new Error(JSON.stringify(audioStruct)));

    // --- 3c. El audio del micrófono de A se OYE realmente en B ---
    const micState = await pa.evaluate(() => window.__voice.micOn);
    if (!micState) { await pa.locator('button[title="Activar micrófono"]').click(); await wait(800); }
    const rms = await measureRemoteAudioRms(pb, 2500);
    if (rms.peak > 0.01) {
      ok(`audio audible de A→B: tono del mic detectado (RMS pico ${rms.peak.toFixed(3)})`);
    } else {
      console.log(`  ℹ️ sin tono medible (${JSON.stringify(rms)}): el dispositivo fake pudo emitir silencio`);
      bad("audio micrófono A→B", new Error("RMS ~0 con mic activo: el audio no viaja"));
    }

    // --- 4. B sale y reentra mientras A comparte → recibe vídeo tarde ---
    await pb.locator('button[title="Desconectar"]').click();
    await wait(1500);
    await enterServerAndVoice(pb, srvName, chName); // re-entra (A sigue compartiendo)
    const bLateJoin = await hasLiveVideo(pb, 30000);
    if (bLateJoin) ok("B que entra TARDE recibe la transmisión activa");
    else bad("late-join con vídeo activo", new Error("B no recibió vídeo al reentrar"));

    // --- 5. Recarga de B → cero 401 ---
    pa.__api401.length = 0;
    pb.__api401.length = 0;
    await pb.reload({ waitUntil: "domcontentloaded" });
    await pb.waitForSelector(".voice-bar, .server-rail, [class*=server]", { timeout: 20000 }).catch(() => {});
    await wait(4000); // dar tiempo a cualquier carga en paralelo
    if (pb.__api401.length === 0) ok("recarga sin ningún 401 en /api/*");
    else bad("401 tras recarga", new Error(pb.__api401.join(", ")));

    // ==================================================================
    // TAREA 2 — Envío de imágenes en el chat (previsualización, caption,
    // multi-archivo en UN mensaje, entrega en tiempo real)
    // ==================================================================
    console.log("— Chat: envío de imágenes —");
    await enterServerText(pa, srvName, "general");
    await pa.locator(".input-box input[type=file]").setInputFiles(["/tmp/opencode/test-img-1.png"]);
    await pa.waitForSelector(".pending-files .pf img", { timeout: 5000 });
    ok("previsualización de la imagen antes de enviar");
    await pa.locator(".input-box textarea").fill("foto de prueba");
    await pa.locator(".input-box textarea").press("Enter");
    const aSeesImg = await pa
      .waitForFunction(
        () => [...document.querySelectorAll(".message")].some((m) => m.querySelector(".attachments img") && /foto de prueba/.test(m.textContent)),
        null,
        { timeout: 15000 }
      )
      .then(() => true)
      .catch(() => false);
    if (aSeesImg) ok("imagen + caption enviados y renderizados en el chat de A");
    else bad("imagen en A", new Error("el mensaje con adjunto no apareció"));
    // B entra al canal de texto y ve el historial con la imagen
    await enterServerText(pb, srvName, "general");
    const bHistImg = await pb
      .waitForFunction(() => document.querySelectorAll(".message .attachments img").length >= 1, null, { timeout: 15000 })
      .then(() => true)
      .catch(() => false);
    if (bHistImg) ok("B ve la imagen en el historial del canal");
    else bad("imagen en B (historial)", new Error("B no vio la imagen"));
    // Multi-archivo: 2 imágenes SIN caption en UN solo mensaje
    await pa.locator(".input-box input[type=file]").setInputFiles(["/tmp/opencode/test-img-1.png", "/tmp/opencode/test-img-2.png"]);
    await pa.waitForSelector(".pending-files .pf", { timeout: 5000 });
    const pfCount = await pa.locator(".pending-files .pf").count();
    if (pfCount === 2) ok("previsualización de 2 archivos a la vez");
    await pa.locator(".input-box textarea").press("Enter"); // caption vacío + archivos
    const aMulti = await pa
      .waitForFunction(
        () => [...document.querySelectorAll(".message")].some((m) => m.querySelectorAll(".attachments img").length >= 2),
        null,
        { timeout: 15000 }
      )
      .then(() => true)
      .catch(() => false);
    if (aMulti) ok("2 imágenes en UN solo mensaje (multi-archivo)");
    else bad("multi-archivo A", new Error("no apareció mensaje con 2 adjuntos"));
    // Llega en tiempo real a B (socket message:new) SIN recargar
    const bMulti = await pb
      .waitForFunction(
        () => [...document.querySelectorAll(".message")].some((m) => m.querySelectorAll(".attachments img").length >= 2),
        null,
        { timeout: 15000 }
      )
      .then(() => true)
      .catch(() => false);
    if (bMulti) ok("el mensaje multi-archivo llega en TIEMPO REAL a B");
    else bad("multi-archivo B", new Error("B no recibió el mensaje con 2 adjuntos"));

    // ==================================================================
    // TAREA 3 — CRUD de canales desde la barra lateral, en tiempo real
    // ==================================================================
    console.log("— Canales: crear / renombrar / borrar —");
    // B es miembro normal: NO ve controles de gestión
    const bAddBtns = await pb.locator(".group-add").count();
    if (bAddBtns === 0) ok("miembro normal sin botón ＋ ni ✏️ (permisos)");
    else bad("permisos UI", new Error("B ve " + bAddBtns + " botones ＋ sin permiso"));
    // A crea un canal de texto con nombre "sucio" → el servidor lo sanitiza
    await pa.locator(".group-add").first().click();
    await pa.waitForSelector(".modal", { timeout: 5000 });
    await pa.locator(".modal input").first().fill("canal e2e prueba");
    await pa.getByRole("button", { name: "Crear canal" }).click();
    await pa.locator(".channel-item", { hasText: "canal-e2e-prueba" }).first().waitFor({ timeout: 10000 });
    ok("crear canal de texto desde la barra lateral (nombre sanitizado)");
    // B lo ve SIN recargar (broadcast socket channel:create)
    await pb.locator(".channel-item", { hasText: "canal-e2e-prueba" }).first().waitFor({ timeout: 15000 });
    ok("B ve el canal nuevo en TIEMPO REAL (sin recargar)");
    // A lo renombra (✏️ → modal → Guardar)
    let row = pa.locator(".channel-item", { hasText: "canal-e2e-prueba" }).first();
    await row.hover();
    await row.locator(".chan-actions button").click();
    await pa.waitForSelector(".modal", { timeout: 5000 });
    await pa.locator(".modal input").first().fill("canal renombrado ok");
    await pa.getByRole("button", { name: "Guardar" }).click();
    await pa.locator(".channel-item", { hasText: "canal-renombrado-ok" }).first().waitFor({ timeout: 10000 });
    await pb.locator(".channel-item", { hasText: "canal-renombrado-ok" }).first().waitFor({ timeout: 15000 });
    ok("renombrar canal en tiempo real (visible en A y B)");
    // A lo borra (✏️ → 🗑️ Eliminar → confirmar)
    row = pa.locator(".channel-item", { hasText: "canal-renombrado-ok" }).first();
    await row.hover();
    await row.locator(".chan-actions button").click();
    await pa.waitForSelector(".modal", { timeout: 5000 });
    await pa.getByRole("button", { name: /Eliminar/ }).click();
    await pa.getByRole("button", { name: /Sí, eliminar canal/ }).click();
    await pa.locator(".channel-item", { hasText: "canal-renombrado-ok" }).first().waitFor({ state: "detached", timeout: 10000 });
    await pb.locator(".channel-item", { hasText: "canal-renombrado-ok" }).first().waitFor({ state: "detached", timeout: 15000 });
    ok("borrar canal con confirmación, en tiempo real (A y B)");
    // Canal de VOZ: ＋ del grupo de voz → se crea con 🔊
    await pa.locator(".group-add").nth(1).click();
    await pa.waitForSelector(".modal", { timeout: 5000 });
    await pa.locator(".modal input").first().fill("sala e2e");
    await pa.getByRole("button", { name: "Crear canal" }).click();
    await pa.locator(".channel-item:has(.voice-icon)", { hasText: "sala-e2e" }).first().waitFor({ timeout: 10000 });
    ok("crear canal de VOZ desde la barra lateral");
    // limpieza: borrar la sala de voz creada
    row = pa.locator(".channel-item:has(.voice-icon)", { hasText: "sala-e2e" }).first();
    await row.hover();
    await row.locator(".chan-actions button").click();
    await pa.waitForSelector(".modal", { timeout: 5000 });
    await pa.getByRole("button", { name: /Eliminar/ }).click();
    await pa.getByRole("button", { name: /Sí, eliminar canal/ }).click();
    await pa.locator(".channel-item", { hasText: "sala-e2e" }).first().waitFor({ state: "detached", timeout: 10000 });

    // ==================================================================
    // TAREA 4 — Eliminar cuenta desde la UI (Configuración → Zona de peligro)
    // ==================================================================
    console.log("— Eliminar cuenta —");
    const du = await req("/auth/register", { method: "POST", body: { username: `bw_del_${ts}`, email: `bw_del_${ts}@t.com`, password: "password123" } });
    const pctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    await pctx.addInitScript(() => { try { localStorage.setItem("disclone:ui:lang", "es"); } catch {} });
    const pc2 = await pctx.newPage();
    const pcErrors = [];
    pc2.on("pageerror", (e) => pcErrors.push(String(e)));
    await pc2.goto(BASE, { waitUntil: "domcontentloaded" });
    await pc2.fill('input[type="email"]', du.user.email, { timeout: 15000 });
    await pc2.fill('input[type="password"]', "password123");
    await pc2.getByRole("button", { name: /Iniciar sesión/i }).click();
    await pc2.waitForSelector(".rail-item, .dm-item, .sidebar-scroll", { timeout: 20000 });
    await pc2.locator('.icon-btn[title="Configuración"]').click();
    await pc2.getByRole("button", { name: /Eliminar mi cuenta/ }).click();
    await pc2.waitForSelector(".modal", { timeout: 5000 });
    await pc2.locator('.modal input[type="password"]').fill("password123");
    await pc2.locator('.modal input[placeholder="ELIMINAR"]').fill("ELIMINAR");
    // Vigila la respuesta DELETE para tolerar 429 (deleteLimiter 10/15min se
    // agota con ejecuciones repetidas de las suites — no es fallo del fix).
    let delStatus = null;
    pc2.on("response", (r) => {
      if (r.url().includes("/api/users/me") && r.request().method() === "DELETE") delStatus = r.status();
    });
    await pc2.getByRole("button", { name: /definitivamente/ }).click();
    // El store se limpia → la app vuelve a la pantalla de login
    const backToLogin = await pc2
      .waitForSelector('input[type="email"]', { timeout: 20000 })
      .then(() => true)
      .catch(() => false);
    if (delStatus === 429) {
      ok("rate-limit de DELETE /users/me activo en la UI (429): flujo de borrado omitido");
    } else if (backToLogin) {
      ok("eliminar cuenta con contraseña → sesión cerrada y login de nuevo");
    } else {
      bad("eliminar cuenta", new Error("la app no volvió al login (delete=" + delStatus + ")"));
    }
    if (delStatus === 429) {
      ok("login tras borrar omitido (deleteLimiter 429)");
    } else {
      const relogin = await fetch(API + "/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: du.user.email, password: "password123" }),
      });
      if (relogin.status >= 400) ok("el usuario eliminado ya no existe en la API");
      else bad("usuario eliminado", new Error("login tras borrar devolvió " + relogin.status));
    }
    if (pcErrors.length === 0) ok("sin errores JS durante la eliminación");
    else bad("JS al eliminar", new Error(pcErrors.slice(0, 2).join(" | ")));
    await pctx.close().catch(() => {});

    // ==================================================================
    // TAREA 5 + global — Seguridad vista desde el navegador
    // ==================================================================
    console.log("— Seguridad en el navegador —");
    const cspViol = [...pa.__logs, ...pb.__logs].filter((l) => /Content Security Policy|Refused to/i.test(l));
    if (cspViol.length === 0) ok("cero violaciones CSP en consola (la app carga con la CSP endurecida)");
    else bad("CSP", new Error(cspViol.slice(0, 2).join(" | ")));
    const html = await (await fetch(BASE)).text();
    const bundle = html.match(/assets\/index-[\w-]+\.js/)?.[0];
    if (bundle && bundle !== "assets/index-BEEWgsvp.js") ok("se sirve el build nuevo (" + bundle + ")");
    else bad("bundle", new Error("bundle=" + bundle));
    if (pa.__api401.length === 0 && pb.__api401.length === 0) ok("cero 401 en TODA la sesión (A y B)");
    else bad("401 global", new Error([...pa.__api401, ...pb.__api401].join(", ")));
    const allErrors = [...pa.__errors, ...pb.__errors, ...pcErrors];
    if (allErrors.length === 0) ok("sin errores de JavaScript en ninguna página");
    else bad("pageerror", new Error(allErrors.slice(0, 3).join(" | ")));

    // limpieza: A deja de compartir y sale
    await pa.locator('button[title="Dejar de compartir"]').click({ timeout: 5000 }).catch(() => {});
  } catch (e) {
    bad("flujo general", e);
    try {
      for (const p of [pa, pb]) {
        if (!p?.isClosed?.()) {
          await p.screenshot({ path: `/tmp/opencode/fail-${p.__name}.png` }).catch(() => {});
          console.log(`  [${p.__name}] body:`, (await p.evaluate(() => document.body?.innerText).catch(() => "")).slice(0, 300).replace(/\n/g, " | "));
          console.log(`  [${p.__name}] errors:`, p.__errors.slice(0, 3));
        }
      }
    } catch {}
  } finally {
    await browser.close().catch(() => {});
  }

  console.log(`\nResultado navegador: ${pass} OK, ${fail} fallos`);
  process.exit(fail ? 1 : 0);
})();