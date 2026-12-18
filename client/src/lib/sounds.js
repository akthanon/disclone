// U-1 (tareas usuario 2026-12-17): efectos de sonido estilo Discord,
// generados localmente con WebAudio (sin archivos ni dependencias externas).
// Se activan/desactivan desde Configuración → Notificaciones (clave
// localStorage "disclone:ui:sounds"; por defecto ACTIVADOS).

const SOUND_KEY = "disclone:ui:sounds";

let ctx = null; // AudioContext perezoso (se crea/retoma tras un gesto del usuario)

export function soundsEnabled() {
  try {
    return localStorage.getItem(SOUND_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setSoundsEnabled(on) {
  try {
    localStorage.setItem(SOUND_KEY, on ? "1" : "0");
  } catch {}
}

function audioCtx() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
  }
  if (ctx.state === "suspended") ctx.resume().catch(() => {});
  return ctx;
}

// Una "nota": oscilador con envolución suave (attack/decay) para que suene
// a campanilla y no a pitido duro.
function tone(ac, { freq, start, dur = 0.12, type = "sine", gain = 0.12 }) {
  const t0 = ac.currentTime + start;
  const osc = ac.createOscillator();
  const g = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g).connect(ac.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.05);
}

// Reproduce un efecto por nombre. Silencioso si están desactivados o si el
// navegador bloquea el audio (autoplay policy): nunca lanza.
export function playSound(name) {
  if (!soundsEnabled()) return;
  try {
    const ac = audioCtx();
    if (!ac) return;
    switch (name) {
      // Mensaje propio enviado: "pop" corto y grave.
      case "send":
        tone(ac, { freq: 520, start: 0, dur: 0.07, gain: 0.07 });
        tone(ac, { freq: 390, start: 0.05, dur: 0.07, gain: 0.06 });
        break;
      // Mensaje recibido de otro: doble campanilla ascendente.
      case "receive":
        tone(ac, { freq: 660, start: 0, dur: 0.1 });
        tone(ac, { freq: 880, start: 0.09, dur: 0.12 });
        break;
      // Mención (@usuario): tripleton más agudo y persistente.
      case "mention":
        tone(ac, { freq: 880, start: 0, dur: 0.09 });
        tone(ac, { freq: 1100, start: 0.08, dur: 0.09 });
        tone(ac, { freq: 1320, start: 0.16, dur: 0.16 });
        break;
      // Alguien se une al canal de voz: acorde ascendente.
      case "join":
        tone(ac, { freq: 440, start: 0, dur: 0.1, type: "triangle" });
        tone(ac, { freq: 550, start: 0.09, dur: 0.1, type: "triangle" });
        tone(ac, { freq: 660, start: 0.18, dur: 0.14, type: "triangle" });
        break;
      // Alguien sale del canal de voz: descendente.
      case "leave":
        tone(ac, { freq: 660, start: 0, dur: 0.1, type: "triangle" });
        tone(ac, { freq: 440, start: 0.09, dur: 0.14, type: "triangle" });
        break;
      default:
        break;
    }
  } catch {
    /* autoplay bloqueado o WebAudio no disponible: silencio */
  }
}