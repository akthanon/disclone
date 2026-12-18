// WebRTC voice/video manager using a full mesh (peer-to-peer) con signalling
// por el servidor. Soporta audio, cámara y compartir pantalla.
//
// Diseño robusto:
//  - "Perfect negotiation" (polite/impolite por id) → dos peers que renegocian
//    a la vez ya no se pisan (antes:Offers perdidos → vídeo muerto).
//  - Candidatos ICE bufferizados hasta tener remoteDescription.
//  - Cambio cámara↔pantalla vía replaceTrack (SIN renegociación); addTrack
//    solo la primera vez (dispara onnegotiationneeded automáticamente).
//  - userNames: nombres reales de los peers (los manda el servidor en los
//    eventos de voz) → la UI nunca muestra "Usuario 43".
import { getSocket } from "./socket.js";
import { getMyId } from "./api.js";
import { playSound } from "./sounds.js";

class VoiceManager {
  constructor() {
    this.channelId = null;
    this.localStream = null; // audio (siempre que se pueda)
    this.cameraStream = null;
    this.screenStream = null;
    this.cameraTrack = null;
    this.screenTrack = null;
    this.screenAudioTrack = null; // audio del sistema capturado con la pantalla
    this.micOn = true;
    this.camOn = false;
    this.screenOn = false;
    this.peers = new Map(); // String(userId) -> RTCPeerConnection
    this.remoteStreams = new Map(); // String(userId) -> MediaStream
    this.mediaStates = new Map(); // String(userId) -> {mic,cam,screen}
    this.userNames = new Map(); // String(userId) -> username
    this.speaking = new Set();
    this.listeners = new Set();
    this._boundHandlers = false;
    this._makingOffer = new Map(); // String(userId) -> bool
    this._pendingCandidates = new Map(); // String(userId) -> [candidate]
    this._videoSenders = new Map(); // String(userId) -> RTCRtpSender (slot de vídeo)
    this._screenAudioSenders = new Map(); // String(userId) -> RTCRtpSender (audio de pantalla)
    this.myId = null;
    this.audioCtx = null;
    this.analyser = null;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit() {
    const snapshot = this.getSnapshot();
    this.listeners.forEach((fn) => fn(snapshot));
  }
  getSnapshot() {
    return {
      channelId: this.channelId,
      localStream: this.localStream,
      cameraStream: this.camOn ? this.cameraStream : null,
      screenStream: this.screenOn ? this.screenStream : null,
      remoteStreams: Object.fromEntries(this.remoteStreams),
      mediaStates: Object.fromEntries(this.mediaStates),
      userNames: Object.fromEntries(this.userNames),
      micOn: this.micOn,
      camOn: this.camOn,
      screenOn: this.screenOn,
      peerIds: Array.from(this.peers.keys()),
      speaking: Array.from(this.speaking),
    };
  }

  signal(to, data) {
    const s = getSocket();
    if (s) s.emit("voice:signal", { to, data });
  }
  broadcastMedia() {
    const s = getSocket();
    if (s && this.channelId) {
      s.emit("voice:media-state", {
        channelId: this.channelId,
        media: { mic: this.micOn, cam: this.camOn, screen: this.screenOn },
      });
    }
  }

  bindWindowEvents() {
    if (this._boundHandlers) return;
    this._boundHandlers = true;
    window.addEventListener("voice:peers", (e) => this.onPeers(e.detail));
    window.addEventListener("voice:peer-joined", (e) => this.onPeerJoined(e.detail));
    window.addEventListener("voice:peer-left", (e) => this.onPeerLeft(e.detail));
    window.addEventListener("voice:signal", (e) => this.onSignal(e.detail));
    window.addEventListener("voice:media-state", (e) => this.onMediaState(e.detail));
    window.addEventListener("voice:state", (e) => this.onVoiceState(e.detail));
  }

  async ensureAudio() {
    if (this.localStream) return this.localStream;
    this.localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: false,
    });
    this.startSpeakingDetection();
    return this.localStream;
  }

  async join(channelId) {
    this.bindWindowEvents();
    this.channelId = channelId;
    this.myId = getMyId();
    // U-2 (2026-12-18): feedback sonoro PROPIO al unirse a la llamada — el
    // acorde "join" sonaba solo para los peers remotos (store.js); ahora quien
    // entra también oye que ha entrado en la llamada (se pide explícitamente
    // en QA usuario 2026-12-18). Respeta el ajuste de sonidos de Settings.
    playSound("join");
    try {
      await this.ensureAudio();
    } catch (e) {
      // Sin micrófono igual entramos (audio-less); el usuario puede reintentar.
      console.warn("voice: sin acceso al micrófono", e);
    }
    const s = getSocket();
    if (s) s.emit("voice:join", { channelId });
    // Avisa ya de tu estado (mic/cam/pantalla) para que los demás sepa
    // inmediato si estás compartiendo pantalla al entrarte.
    this.broadcastMedia();
    this.emit();
  }

  // U-2c (2026-12-18): { sound: true } reproduce el acorde «leave» SOLO en la
  // desconexión propia del usuario (botón ✕ o volver a clicar el canal). El
  // sonido de «llamada terminada» antes solo existía para los demás (el
  // peer-left remoto lo disparaba en store.js): si estabas solo en el canal,
  // colgar era silencio total. El cambio de canal NO lo usa (ahí suena el
  // «join» del canal nuevo — verificado en verify-voice F3/F5).
  leave({ sound = false } = {}) {
    const wasInCall = !!this.channelId;
    if (sound && wasInCall) playSound("leave");
    const s = getSocket();
    if (s && this.channelId) s.emit("voice:leave", { channelId: this.channelId });
    for (const [, pc] of this.peers) pc.close();
    this.peers.clear();
    this.remoteStreams.clear();
    this.mediaStates.clear();
    this.userNames.clear();
    this._makingOffer.clear();
    this._pendingCandidates.clear();
    this._videoSenders.clear();
    this._screenAudioSenders.clear();
    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => t.stop());
      this.localStream = null;
    }
    if (this.cameraStream) { this.cameraStream.getTracks().forEach((t) => t.stop()); this.cameraStream = null; this.cameraTrack = null; }
    // screenStream incluye el track de audio de pantalla: getTracks() los cubre
    if (this.screenStream) { this.screenStream.getTracks().forEach((t) => t.stop()); this.screenStream = null; }
    this.screenTrack = null;
    this.screenAudioTrack = null;
    this.stopSpeakingDetection();
    this.channelId = null;
    this.micOn = true; this.camOn = false; this.screenOn = false;
    this.emit();
  }

  // ---- peer connection lifecycle ----
  getPeer(userId) {
    const uid = String(userId);
    if (this.peers.has(uid)) return this.peers.get(uid);

    // Determinista y simétrico: el id menor es "polite" (cede en colisiones
    // de ofertas), el mayor "impolite" (ignora ofertas entrantes si está
    // renegociando). Evita el glare que rompía llamadas/cámara/pantalla.
    const polite = this.myId != null && Number(uid) < Number(this.myId);

    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });
    this.peers.set(uid, pc);
    this._makingOffer.set(uid, false);

    // add current local tracks (audio). Dispara onnegotiationneeded → oferta.
    let addedTracks = 0;
    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => pc.addTrack(t, this.localStream));
      addedTracks += this.localStream.getTracks().length;
    }
    // Peer que se UNE TARDE: si ya hay vídeo activo (pantalla compartida o
    // cámara), debe recibirlo también. Antes getPeer solo añadía audio y el
    // que entraba después nunca veía la pantalla (renegociación que no
    // llegaba nunca). El orden respeta lo que ve el emisor: pantalla > cámara.
    const activeVideo =
      this.screenOn && this.screenTrack?.readyState === "live"
        ? { track: this.screenTrack, stream: this.screenStream }
        : this.camOn && this.cameraTrack?.readyState === "live"
          ? { track: this.cameraTrack, stream: this.cameraStream }
          : null;
    if (activeVideo) {
      pc.addTrack(activeVideo.track, activeVideo.stream);
      addedTracks += 1;
      const s2 = pc.getSenders().find((s) => s.track === activeVideo.track);
      if (s2) this._videoSenders.set(uid, s2);
    }
    // Audio de la pantalla compartida: los peers que se unen tarde también
    // deben oír el audio del sistema (es un SEGUNDO track de audio, el primero
    // es el micrófono → addTrack dispara renegociación automática).
    if (this.screenOn && this.screenAudioTrack?.readyState === "live") {
      pc.addTrack(this.screenAudioTrack, this.screenStream);
      addedTracks += 1;
      const s3 = pc.getSenders().find((s) => s.track === this.screenAudioTrack);
      if (s3) this._screenAudioSenders.set(uid, s3);
    }
    // Se usa al responder una oferta entrante (ver onSignal)
    pc.__addedTracks = addedTracks;

    pc.onnegotiationneeded = async () => {
      // Caso "creamos el pc solo para responder una oferta entrante": los
      // tracks locales ya irán incluidos en la respuesta → no ofertar.
      if (pc.__answeredFromOffer) { pc.__answeredFromOffer = false; return; }
      // Si hay una negociación en curso, no pisarla (perfect negotiation).
      if (pc.signalingState !== "stable") return;
      try {
        this._makingOffer.set(uid, true);
        await pc.setLocalDescription(await pc.createOffer());
        this.signal(uid, { sdp: pc.localDescription });
      } catch (e) {
        console.error("voice: negotiationneeded", e);
      } finally {
        this._makingOffer.set(uid, false);
      }
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) this.signal(uid, { candidate: e.candidate });
    };

    pc.ontrack = (e) => {
      let stream = this.remoteStreams.get(uid);
      if (!stream) {
        stream = new MediaStream();
        this.remoteStreams.set(uid, stream);
      }
      if (!stream.getTracks().some((t) => t.id === e.track.id)) stream.addTrack(e.track);
      // Un track remoto empieza con muted=true y solo pasa a live cuando
      // llegan los fotogramas. Sin estos listeners, el tile se quedaba en
      // 👤 para siempre (React nunca se re-renderizaba al empezar el vídeo).
      const onTrackState = () => this.emit();
      e.track.addEventListener("mute", onTrackState);
      e.track.addEventListener("unmute", onTrackState);
      e.track.addEventListener("ended", onTrackState);
      this.emit();
    };

    pc.onconnectionstatechange = () => {
      this.emit();
    };

    // el lado polite necesita saberlo al responder ofertas (ver onSignal)
    pc.__polite = polite;
    return pc;
  }

  // El que se une inicia las conexiones con quienes ya estaban.
  async onPeers({ channelId, peers }) {
    if (channelId !== this.channelId) return;
    for (const p of peers || []) {
      const uid = typeof p === "object" ? p.id : p;
      if (typeof p === "object" && p.username) this.userNames.set(String(p.id), p.username);
      const pc = this.getPeer(uid);
      // Solo forzamos oferta inicial si NO hay tracks que vayan a disparar
      // onnegotiationneeded (p. ej. entrada sin micrófono). Si hay tracks,
      // la oferta la envía onnegotiationneeded — hacerla aquí sería un
      // duplicado (doble oferta → glare → vídeo/pantalla muertos).
      if (pc.getSenders().length === 0 && pc.signalingState === "stable") {
        try {
          this._makingOffer.set(String(uid), true);
          await pc.setLocalDescription(await pc.createOffer());
          this.signal(uid, { sdp: pc.localDescription });
        } catch (e) {
          console.error("voice: oferta inicial", e);
        } finally {
          this._makingOffer.set(String(uid), false);
        }
      }
    }
    this.emit();
  }

  async onPeerJoined({ userId, channelId, user }) {
    if (channelId !== this.channelId) return;
    if (user?.username) this.userNames.set(String(userId), user.username);
    this.emit();
  }

  async onPeerLeft({ userId, channelId }) {
    if (channelId !== this.channelId && this.channelId) return;
    const uid = String(userId);
    const pc = this.peers.get(uid);
    if (pc) { pc.close(); this.peers.delete(uid); }
    this.remoteStreams.delete(uid);
    this.mediaStates.delete(uid);
    this._makingOffer.delete(uid);
    this._pendingCandidates.delete(uid);
    this._videoSenders.delete(uid);
    this._screenAudioSenders.delete(uid);
    this.emit();
  }

  // Estado inicial del canal (al entrar): nombres + media de cada uno.
  async onVoiceState({ channelId, states }) {
    if (channelId !== this.channelId) return;
    for (const st of states || []) {
      const uid = String(st.userId);
      if (st.user?.username) this.userNames.set(uid, st.user.username);
      if (uid !== String(this.myId) && st.media) this.mediaStates.set(uid, st.media);
    }
    this.emit();
  }

  async onSignal({ from, data }) {
    if (!data) return;
    const uid = String(from);
    if (data.sdp) {
      let pc = this.peers.get(uid);
      if (!pc) {
        if (data.sdp.type !== "offer") return;
        pc = this.getPeer(from); // oferta de alguien con quien aún no hay pc
        // getPeer acaba de añadir tracks locales → onnegotiationneeded se
        // disparará; esos tracks ya irán en nuestra respuesta, así que se
        // suprime esa oferta redundante. OJO: solo si hubo tracks que la
        // disparen; si no, el flag se quedaría vivo y se comería la
        // renegociación real siguiente (p. ej. al compartir pantalla).
        if (pc.__addedTracks > 0) pc.__answeredFromOffer = true;
      }
      if (data.sdp.type === "offer") {
        const collision = this._makingOffer.get(uid) || pc.signalingState !== "stable";
        const polite = !!pc.__polite;
        // Impolite en colisión: descarta la oferta entrante (la suya gana).
        if (collision && !polite) return;
        this._makingOffer.set(uid, false);
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.signal(uid, { sdp: pc.localDescription });
        // ⚠️ Limpieza DETERMINISTA de la flag: se suponía que el evento
        // onnegotiationneeded redundante la limpiaría, pero Chrome puede
        // NO dispararlo (lo coalesce/suprime) → la flag se quedaba pegada a
        // true y se comía la renegociación real siguiente (cámara o pantalla
        // compartida): el offer nunca salía y el peer nunca recibía vídeo.
        pc.__answeredFromOffer = false;
        await this._flushCandidates(uid, pc);
      } else if (data.sdp.type === "answer") {
        // Solo aplicable si tenemos una oferta local pendiente; si no, es
        // un residuo de una colisión resuelta → ignorar.
        if (pc.signalingState === "have-local-offer") {
          this._makingOffer.set(uid, false);
          await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
          await this._flushCandidates(uid, pc);
        }
      }
    } else if (data.candidate) {
      const pc = this.peers.get(uid);
      if (!pc) return;
      if (pc.remoteDescription) {
        try { await pc.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch {}
      } else {
        // Buffer hasta tener descripción remota (trickle ICE seguro)
        if (!this._pendingCandidates.has(uid)) this._pendingCandidates.set(uid, []);
        this._pendingCandidates.get(uid).push(data.candidate);
      }
    }
    this.emit();
  }

  async _flushCandidates(uid, pc) {
    const buf = this._pendingCandidates.get(uid) || [];
    this._pendingCandidates.delete(uid);
    for (const c of buf) {
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
    }
  }

  async onMediaState({ userId, media }) {
    this.mediaStates.set(String(userId), media || {});
    this.emit();
  }

  // ---- controls ----
  async toggleMic() {
    await this.ensureAudio();
    this.micOn = !this.micOn;
    this.localStream.getAudioTracks().forEach((t) => (t.enabled = this.micOn));
    this.broadcastMedia();
    this.emit();
  }

  async toggleCam() {
    if (!this.camOn) {
      // Reutiliza el stream si ya existe (antes se re-adquiría y duplicaba
      // el track de vídeo → peers con pantalla en negro).
      if (!this.cameraStream) {
        this.cameraStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        this.cameraTrack = this.cameraStream.getVideoTracks()[0];
      }
      this.cameraTrack.enabled = true;
      // El slot de vídeo es único: la cámara toma el relevo de la pantalla.
      if (this.screenOn) await this.stopScreen(true);
      this._setVideoForPeers(this.cameraTrack, this.cameraStream);
      this.camOn = true;
    } else {
      if (this.cameraTrack) this.cameraTrack.enabled = !this.cameraTrack.enabled;
      this.camOn = this.cameraTrack ? this.cameraTrack.enabled : false;
    }
    this.broadcastMedia();
    this.emit();
  }

  async toggleScreen() {
    if (!this.screenOn) {
      // 1º intentamos CAPTURAR AUDIO TAMBIÉN (audio del sistema/pestaña).
      // Fallbacks: si el navegador no da pista de audio o rechaza audio:true
      // (p. ej. al compartir solo una ventana sin audio), reintentamos vídeo
      // puro — compartir pantalla nunca debe fallar por el audio.
      let stream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        if (!stream.getAudioTracks().length) {
          stream.getTracks().forEach((t) => t.stop());
          stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        }
      } catch {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      }
      this.screenStream = stream;
      this.screenTrack = stream.getVideoTracks()[0];
      this.screenAudioTrack = stream.getAudioTracks()[0] || null;
      // El usuario pulsa "Dejar de compartir" desde el navegador
      this.screenTrack.onended = () => this.stopScreen();
      this._setVideoForPeers(this.screenTrack, stream);
      if (this.screenAudioTrack) this._setScreenAudioForPeers(this.screenAudioTrack, stream);
      this.screenOn = true;
    } else {
      await this.stopScreen();
    }
    this.broadcastMedia();
    this.emit();
  }

  // Envía el audio de la pantalla a todos los peers. Es un segundo track de
  // audio (el micrófono ya tiene su sender) → addTrack dispara
  // onnegotiationneeded y la renegociación llega sola.
  _setScreenAudioForPeers(track, stream) {
    for (const [uid, pc] of this.peers) {
      const existing = pc.getSenders().find((s) => s.track === track);
      if (existing) { this._screenAudioSenders.set(uid, existing); continue; }
      pc.addTrack(track, stream);
      const s2 = pc.getSenders().find((s) => s.track === track);
      if (s2) this._screenAudioSenders.set(uid, s2);
    }
  }

  // Coloca track de vídeo en todos los peers:
  //  - si ya hay sender de vídeo → replaceTrack (SIN renegociación)
  //  - si no → addTrack (onnegotiationneeded enviará la oferta sola)
  _setVideoForPeers(track, stream) {
    for (const [uid, pc] of this.peers) {
      let sender = this._videoSenders.get(uid);
      if (!sender || sender.track === undefined) {
        sender = pc.getSenders().find((s) => s.track && s.track.kind === "video");
      }
      if (sender) {
        try { sender.replaceTrack(track); } catch {}
        this._videoSenders.set(uid, sender);
      } else if (track) {
        pc.addTrack(track, stream);
        const s2 = pc.getSenders().find((s) => s.track === track);
        if (s2) this._videoSenders.set(uid, s2);
      }
    }
  }

  async stopScreen(silent = false) {
    // 1) Silenciamos el audio de pantalla en todos los peers (replaceTrack
    //    null mantiene el m-line SIN renegociación) y paramos sus tracks.
    if (this.screenAudioTrack) {
      for (const [uid] of this._screenAudioSenders) {
        const sender = this._screenAudioSenders.get(uid);
        try { sender?.replaceTrack(null); } catch {}
      }
      this.screenAudioTrack.stop();
      this.screenAudioTrack = null;
    }
    this._screenAudioSenders.clear();
    if (this.screenTrack) {
      this.screenTrack.stop();
      this.screenTrack = null;
    }
    this.screenStream = null;
    // Restaura la cámara si sigue activa; si no, vacía el slot de vídeo
    // (el remote ve placeholder en vez de congelarse en el último frame).
    for (const [uid, pc] of this.peers) {
      const sender = this._videoSenders.get(uid) || pc.getSenders().find((s) => s.track && s.track.kind === "video");
      if (!sender) continue;
      this._videoSenders.set(uid, sender);
      if (this.cameraTrack && this.camOn && this.cameraTrack.enabled) {
        try { sender.replaceTrack(this.cameraTrack); } catch {}
      } else {
        try { await sender.replaceTrack(null); } catch {}
      }
    }
    this.screenOn = false;
    if (!silent) {
      this.broadcastMedia();
      this.emit();
    }
  }

  // ---- speaking detection (local) ----
  startSpeakingDetection() {
    if (!this.localStream || this.audioCtx) return;
    try {
      this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const src = this.audioCtx.createMediaStreamSource(this.localStream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 512;
      src.connect(this.analyser);
      const data = new Uint8Array(this.analyser.frequencyBinCount);
      const loop = () => {
        if (!this.analyser) return;
        this.analyser.getByteFrequencyData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i];
        const avg = sum / data.length;
        const speaking = avg > 18 && this.micOn;
        const was = this.speaking.has("me");
        if (speaking !== was) {
          if (speaking) this.speaking.add("me"); else this.speaking.delete("me");
          this.emit();
        }
        this._speakingRaf = requestAnimationFrame(loop);
      };
      loop();
    } catch {}
  }
  stopSpeakingDetection() {
    if (this._speakingRaf) cancelAnimationFrame(this._speakingRaf);
    this._speakingRaf = null;
    if (this.audioCtx) { this.audioCtx.close().catch(() => {}); this.audioCtx = null; }
    this.analyser = null;
    this.speaking.delete("me");
  }
}

export const voiceManager = new VoiceManager();
// Expuesto para depuración (consola del navegador): __voice.peers, etc.
if (typeof window !== "undefined") window.__voice = voiceManager;
export default voiceManager;