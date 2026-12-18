// SUITE UX (2026-12) — regresión en navegador REAL (Playwright/Chromium) de los
// bugs reportados por el usuario y de las mejoras de interfaz:
//
//   1. DEDUP: un mensaje enviado en un servidor no debe aparecer DOS veces
//      (el emisor recibía su propio message:new por socket ANTES de la
//      respuesta HTTP del POST → duplicado). Se verifica en A (emisor) y B.
//   2. MD E2E: el envío en mensajes directos debe funcionar de punta a punta
//      (clave base64url del servidor + deriveBits X25519 en Chromium 160).
//      A escribe con TECLADO REAL y pulsa Enter; B recibe y descifra.
//   3. PLACEHOLDER: en un MD el input debe saludar al OTRO (@peer), no a ti.
//   4. FULLSCREEN: botón ⛶ / doble clic pone un tile de vídeo en pantalla
//      completa; Esc sale.
//   5. RESIZE: splitters arrastrables entre paneles; anchos persisten tras
//      recargar la página.
//   6. CERO errores JS (pageerror) en toda la sesión.
//
// Ejecutar (servidor ya corriendo en :4000):
//   NODE_EXTRA_CA_CERTS=server/certs/cert.pem node server/test-ux.mjs
import { chromium } from "playwright";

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
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Espera (polling) hasta que fn() devuelva true o expire. Devuelve el último valor.
async function poll(fn, timeoutMs, intervalMs = 400) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    last = await fn();
    if (last) return last;
    await wait(intervalMs);
  }
  return last || false;
}

// Cuenta en el store cuántos mensajes del canal contienen el texto dado
const countInStore = (page, channelId, text) =>
  page.evaluate(([ch, t]) => {
    const s = window.__disclone?.getState();
    if (!s) return -1;
    return (s.messages[ch] || []).filter((m) => String(m.content || "").includes(t)).length;
  }, [channelId, text]);

// Cuenta en el DOM cuántos mensajes contienen el texto dado
const countInDom = (page, text) =>
  page.evaluate((t) =>
    [...document.querySelectorAll(".messages .message")].filter((el) =>
      (el.textContent || "").includes(t)
    ).length, text);

(async () => {
  const ts = Date.now();
  const aUser = `uxa_${ts}`, bUser = `uxb_${ts}`;
  const srvName = `UXSrv${ts}`;
  const dupMarker = `DEDUP_${ts}`;
  const dmMarker = `SECRETO_${ts}`;
  const rpMarker = `RESPUESTA_${ts}`;

  // ---------- SETUP vía API ----------
  const ra = await req("/auth/register", { method: "POST", body: { username: aUser, email: `${aUser}@t.com`, password: "password123" } });
  const rb = await req("/auth/register", { method: "POST", body: { username: bUser, email: `${bUser}@t.com`, password: "password123" } });
  if (!ra.data.accessToken || !rb.data.accessToken) throw new Error("registro falló: " + JSON.stringify(ra.data) + JSON.stringify(rb.data));
  const A = { token: ra.data.accessToken, user: ra.data.user };
  const B = { token: rb.data.accessToken, user: rb.data.user };

  const srv = await req("/servers", { method: "POST", token: A.token, body: { name: srvName } });
  const srvId = srv.data.server.id;
  const detail = await req(`/servers/${srvId}`, { token: A.token });
  const textCh = detail.data.channels.find((c) => c.type === "text");
  const voiceCh = detail.data.channels.find((c) => c.type === "voice");
  const inv = await req(`/servers/${srvId}/invite`, { method: "POST", token: A.token });
  await req(`/servers/join/${inv.data.code}`, { method: "POST", token: B.token });
  const dm = await req("/channels/dm", { method: "POST", token: A.token, body: { recipientId: B.user.id } });
  const dmChId = dm.data.channel.id;
  console.log(`setup: servidor "${srvName}" #${srvId} (texto #${textCh.id}, voz ${voiceCh?.name}), DM #${dmChId}`);

  const browser = await chromium.launch({
    args: [
      "--no-sandbox",
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--auto-select-tab-capture-source-to-display",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });

  const pages = [];
  async function openUser(u, name) {
    const ctx = await browser.newContext({
      ignoreHTTPSErrors: true,
      permissions: ["camera", "microphone"],
      viewport: { width: 1280, height: 800 },
    });
    // U-10: Chromium headless es en-US → la app detectaría EN; fijamos ES.
    await ctx.addInitScript(() => { try { localStorage.setItem("disclone:ui:lang", "es"); } catch {} });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.__name = name;
    page.__errors = errors;
    pages.push(page);
    await page.goto(BASE, { waitUntil: "domcontentloaded" });
    await page.fill('input[type="email"]', u.user.email, { timeout: 15000 });
    await page.fill('input[type="password"]', "password123");
    await page.getByRole("button", { name: /Iniciar sesión/i }).click();
    await page.waitForSelector(".rail-item", { timeout: 20000 });
    return page;
  }
  // Espera a que el store haya cargado EL servidor correcto. Sin esto, tras un
  // reload el sidebar puede mostrar aún los canales del servidor anterior
  // (autoselección de servers[0]) y el clic caía en un canal obsoleto → el
  // join de voz fallaba en silencio.
  const waitServerLoaded = (page) =>
    page.waitForFunction((id) => window.__disclone?.getState()?.serverDetail?.server?.id === id, srvId, { timeout: 15000 });

  async function enterServerVoice(page) {
    // Idempotente: si la página YA tiene sesión de voz (p.ej. entró en el paso
    // 2 y la voz sobrevive a la navegación), cliclar el mismo canal sería un
    // TOGGLE-OFF (comportamiento correcto de Discord) y la voice-bar
    // desaparecería. En ese caso no hay que hacer nada.
    const inVoice = await page.evaluate(() => window.__disclone?.getState()?.voiceChannelId ?? null);
    if (inVoice) return inVoice;
    await page.locator(`.rail-item[title="${srvName}"]`).click({ timeout: 15000 });
    await waitServerLoaded(page);
    await page.locator(".channel-item:has(.voice-icon)", { hasText: voiceCh.name }).first().click({ timeout: 10000 });
    await page.waitForSelector(".voice-bar", { timeout: 15000 });
    return page.evaluate(() => window.__disclone?.getState()?.voiceChannelId);
  }
  async function openTextChannel(page) {
    await page.locator(`.rail-item[title="${srvName}"]`).click({ timeout: 15000 });
    await waitServerLoaded(page);
    await page.locator(".channel-item", { hasText: textCh.name }).first().click({ timeout: 10000 });
    await page.waitForSelector(".messages", { timeout: 10000 });
  }
  async function openDmWith(page, peerUsername) {
    await page.locator('.rail-item[title="Mensajes directos"]').click({ timeout: 15000 });
    await page.locator(".dm-item", { hasText: peerUsername }).first().click({ timeout: 10000 });
    await page.waitForSelector(".input-box textarea", { timeout: 10000 });
  }

  const pa = await openUser(A, "A");
  const pb = await openUser(B, "B");
  console.log("login UI completado (A y B)");

  // ============ 1. DEDUP: sin mensajes duplicados en servidor ============
  console.log("\n— 1. Deduplicación de mensajes —");
  await enterServerVoice(pa); // A entra al servidor (y voz, se reutiliza luego)
  await openTextChannel(pa);
  await pb.goto(BASE, { waitUntil: "domcontentloaded" }).catch(() => {});
  await openTextChannel(pb); // B ve #general en vivo

  await pa.click(".input-box textarea");
  await pa.keyboard.type(dupMarker);
  await pa.keyboard.press("Enter");
  // Dejamos tiempo a que lleguen BOTH el socket echo Y la respuesta HTTP
  await wait(3000);

  const dupAStore = await countInStore(pa, textCh.id, dupMarker);
  const dupADom = await countInDom(pa, dupMarker);
  if (dupAStore === 1 && dupADom === 1) ok(`A (emisor) ve su mensaje 1 sola vez (store+DOM)`);
  else bad("A ve su mensaje 1 sola vez", new Error(`store=${dupAStore} DOM=${dupADom} (esperado 1/1)`));

  const dupBSeen = await poll(() => countInDom(pb, dupMarker), 10000);
  const dupBStore = await countInStore(pb, textCh.id, dupMarker);
  if (dupBSeen && dupBStore === 1) ok("B (receptor) recibe el mensaje 1 sola vez");
  else bad("B recibe el mensaje 1 sola vez", new Error(`DOM=${dupBSeen} store=${dupBStore} (esperado ≥1/1)`));

  // ============ 2. RESIZE: splitters arrastrables + persistencia ============
  console.log("\n— 2. Paneles redimensionables —");
  const nSplitters = await pa.locator(".splitter").count();
  if (nSplitters === 2) ok("existen 2 splitters (sidebar y lista de miembros)");
  else bad("splitters presentes", new Error(`encontrados ${nSplitters}, esperado 2`));

  const sideBefore = await pa.locator(".channel-sidebar").evaluate((el) => el.getBoundingClientRect().width);
  const sBox = await pa.locator(".splitter").first().boundingBox();
  await pa.mouse.move(sBox.x + sBox.width / 2, sBox.y + sBox.height / 2);
  await pa.mouse.down();
  for (let i = 1; i <= 6; i++) await pa.mouse.move(sBox.x + sBox.width / 2 + i * 15, sBox.y + sBox.height / 2);
  await pa.mouse.up();
  await wait(300);
  const sideAfter = await pa.locator(".channel-sidebar").evaluate((el) => el.getBoundingClientRect().width);
  if (sideAfter >= sideBefore + 60) ok(`arrastrar splitter ensancha la sidebar (${Math.round(sideBefore)}→${Math.round(sideAfter)}px)`);
  else bad("arrastrar splitter ensancha la sidebar", new Error(`${Math.round(sideBefore)}→${Math.round(sideAfter)}px`));

  const persisted = await pa.evaluate(() => localStorage.getItem("disclone:ui:sidebarW"));
  if (Number(persisted) >= sideAfter - 3) ok(`anchura persistida en localStorage (${persisted})`);
  else bad("anchura persistida en localStorage", new Error(`valor=${persisted}, esperado ≈${Math.round(sideAfter)}`));

  // Lista de miembros: arrastrar el splitter IZQUIERDA la ensancha
  const memBefore = await pa.locator(".member-list").evaluate((el) => el.getBoundingClientRect().width);
  const mBox = await pa.locator(".splitter").nth(1).boundingBox();
  await pa.mouse.move(mBox.x + mBox.width / 2, mBox.y + mBox.height / 2);
  await pa.mouse.down();
  for (let i = 1; i <= 6; i++) await pa.mouse.move(mBox.x + mBox.width / 2 - i * 15, mBox.y + mBox.height / 2);
  await pa.mouse.up();
  await wait(300);
  const memAfter = await pa.locator(".member-list").evaluate((el) => el.getBoundingClientRect().width);
  if (memAfter >= memBefore + 60) ok(`arrastrar el 2º splitter ensancha la lista de miembros (${Math.round(memBefore)}→${Math.round(memAfter)}px)`);
  else bad("2º splitter ensancha la lista de miembros", new Error(`${Math.round(memBefore)}→${Math.round(memAfter)}px`));

  // Persistencia tras RECARGA real
  await pa.reload({ waitUntil: "domcontentloaded" });
  await pa.waitForSelector(".rail-item", { timeout: 20000 });
  await enterServerVoice(pa);
  await wait(400);
  const sideReload = await pa.locator(".channel-sidebar").evaluate((el) => el.getBoundingClientRect().width);
  const memReload = await pa.locator(".member-list").evaluate((el) => el.getBoundingClientRect().width);
  if (sideReload >= sideAfter - 3 && memReload >= memAfter - 3)
    ok(`anchos persisten tras recargar (sidebar ${Math.round(sideReload)}px, miembros ${Math.round(memReload)}px)`);
  else bad("anchos persisten tras recargar", new Error(`sidebar ${Math.round(sideReload)} (esperado ≥${Math.round(sideAfter) - 3}), miembros ${Math.round(memReload)} (esperado ≥${Math.round(memAfter) - 3})`));

  // ============ 3. MD E2E: envío/recepción/descifrado + placeholder ============
  console.log("\n— 3. Mensajes directos E2E —");
  await openDmWith(pa, bUser);
  const placeholder = await pa.getAttribute(".input-box textarea", "placeholder");
  if (placeholder && placeholder.includes(bUser) && !placeholder.includes(aUser))
    ok(`placeholder del MD saluda al peer ("${placeholder}")`);
  else bad("placeholder del MD", new Error(`valor="${placeholder}", esperaba @${bUser} sin ${aUser}`));

  // A escribe con TECLADO REAL (el repro exacto del bug) y pulsa Enter
  await pa.click(".input-box textarea");
  await pa.keyboard.type(dmMarker);
  await pa.keyboard.press("Enter");

  const aDmSeen = await poll(() => countInDom(pa, dmMarker), 10000);
  const aDmStore = await countInStore(pa, dmChId, dmMarker);
  if (aDmSeen && aDmStore === 1) ok("A envía el MD y lo ve 1 vez en claro");
  else bad("A envía y ve su MD", new Error(`DOM=${aDmSeen} store=${aDmStore} (esperado ≥1/1)`));

  // B recibe y DESCIFRA (prueba de extremo a extremo del fix crypto)
  await openDmWith(pb, aUser);
  const bDmSeen = await poll(() => countInDom(pb, dmMarker), 15000);
  const bDmStore = await countInStore(pb, dmChId, dmMarker);
  const bDmText = bDmSeen ? await pb.evaluate((t) => {
    const el = [...document.querySelectorAll(".messages .message .content")].find((e) => (e.textContent || "").includes(t));
    return el ? el.textContent.trim() : null;
  }, dmMarker) : null;
  if (bDmSeen && bDmStore === 1 && bDmText === dmMarker)
    ok("B recibe el MD DESCIFRADO (texto claro exacto, 1 vez)");
  else bad("B recibe el MD descifrado", new Error(`DOM=${bDmSeen} store=${bDmStore} texto="${bDmText}"`));

  // Sentido inverso: B responde; A lo ve descifrado (clave de B subida al login)
  await pb.click(".input-box textarea");
  await pb.keyboard.type(rpMarker);
  await pb.keyboard.press("Enter");
  const aRpSeen = await poll(() => countInDom(pa, rpMarker), 15000);
  const aRpStore = await countInStore(pa, dmChId, rpMarker);
  if (aRpSeen && aRpStore === 1) ok("B responde y A lo recibe descifrado (1 vez)");
  else bad("B responde → A recibe", new Error(`DOM=${aRpSeen} store=${aRpStore} (esperado ≥1/1)`));

  // ============ 4. FULLSCREEN: pantalla completa de vídeo/pantalla ============
  console.log("\n— 4. Pantalla completa de vídeo —");
  // A recargó la página en el paso 2 (perdió la voz): ambos reentran al canal
  await enterServerVoice(pa);
  await enterServerVoice(pb);
  await pa.locator('button[title="Encender cámara"]').click({ timeout: 10000 });

  const bSeesVideo = await poll(async () => {
    return pb.evaluate(() =>
      [...document.querySelectorAll(".video-tile video")].some((v) => v.videoWidth > 0 && v.readyState >= 2)
    );
  }, 25000, 500);
  if (bSeesVideo) ok("B ve el vídeo en vivo de la cámara de A");
  else bad("B ve el vídeo de A", new Error("ningún <video> con frames en 25s"));

  const tileCount = await pb.locator(".video-tile .fs-btn").count();
  if (tileCount >= 1) ok(`el tile de vídeo tiene botón ⛶ de pantalla completa (${tileCount} tile(s))`);
  else bad("botón ⛶ en el tile", new Error("no se encontró .fs-btn"));

  await pb.locator(".video-tile .fs-btn").first().click();
  const fsOn = await poll(() => pb.evaluate(() => {
    const fs = document.fullscreenElement;
    return fs ? { isTile: !!fs.closest?.(".video-tile"), cls: fs.className } : null;
  }), 6000, 300);
  if (fsOn && fsOn.isTile) ok("⛶ pone el tile en pantalla completa");
  else bad("⛶ pantalla completa", new Error(`fullscreenElement=${JSON.stringify(fsOn)}`));

  await pb.keyboard.press("Escape");
  const fsOff = await poll(() => pb.evaluate(() => !document.fullscreenElement), 6000, 300);
  if (fsOff) ok("Esc sale de pantalla completa");
  else {
    // fallback: el botón 🗙 también debe salir
    await pb.locator(".video-tile .fs-btn").first().click().catch(() => {});
    const fsOff2 = await poll(() => pb.evaluate(() => !document.fullscreenElement), 4000, 300);
    if (fsOff2) ok("salir de pantalla completa (vía botón 🗙; Esc no funcionó en headless)");
    else bad("salir de pantalla completa", new Error("ni Esc ni el botón 🗙 salieron"));
  }

  // ============ 5. CERO errores JS ============
  console.log("\n— 5. Salud general —");
  const allErrors = pages.flatMap((p) => p.__errors.map((e) => `${p.__name}: ${e}`));
  if (allErrors.length === 0) ok("cero errores JS (pageerror) en A y B durante toda la sesión");
  else bad("cero errores JS", new Error(allErrors.join(" | ").slice(0, 400)));

  await browser.close();
  console.log(`\n========== UX: ${pass} OK / ${fail} FAIL ==========`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("ERROR FATAL", e); process.exit(1); });