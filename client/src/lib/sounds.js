// U-1 (user tasks 2026-12-17): Discord-style sound effects generated
// locally with WebAudio (no files or external dependencies).
// Toggled on/off from Settings → Notifications (localStorage key
// "disclone:ui:sounds"; ON by default).

const SOUND_KEY = "disclone:ui:sounds";

let ctx = null; // Lazy AudioContext (created/resumed after a user gesture)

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

// A "note": oscillator with a smooth envelope (attack/decay) so it sounds
// like a chime and not a harsh beep.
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

// Plays a sound effect by name. Silent if disabled or if the browser blocks
// audio (autoplay policy): never throws.
export function playSound(name) {
  if (!soundsEnabled()) return;
  try {
    const ac = audioCtx();
    if (!ac) return;
    switch (name) {
      // Own message sent: short, low "pop".
      case "send":
        tone(ac, { freq: 520, start: 0, dur: 0.07, gain: 0.07 });
        tone(ac, { freq: 390, start: 0.05, dur: 0.07, gain: 0.06 });
        break;
      // Message received from someone else: ascending double chime.
      case "receive":
        tone(ac, { freq: 660, start: 0, dur: 0.1 });
        tone(ac, { freq: 880, start: 0.09, dur: 0.12 });
        break;
      // Mention (@user): higher-pitched, longer-lasting triplet.
      case "mention":
        tone(ac, { freq: 880, start: 0, dur: 0.09 });
        tone(ac, { freq: 1100, start: 0.08, dur: 0.09 });
        tone(ac, { freq: 1320, start: 0.16, dur: 0.16 });
        break;
      // Someone joins the voice channel: ascending chord.
      case "join":
        tone(ac, { freq: 440, start: 0, dur: 0.1, type: "triangle" });
        tone(ac, { freq: 550, start: 0.09, dur: 0.1, type: "triangle" });
        tone(ac, { freq: 660, start: 0.18, dur: 0.14, type: "triangle" });
        break;
      // Someone leaves the voice channel: descending.
      case "leave":
        tone(ac, { freq: 660, start: 0, dur: 0.1, type: "triangle" });
        tone(ac, { freq: 440, start: 0.09, dur: 0.14, type: "triangle" });
        break;
      default:
        break;
    }
  } catch {
    /* autoplay blocked or WebAudio unavailable: silence */
  }
}