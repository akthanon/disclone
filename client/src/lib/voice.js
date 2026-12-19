// WebRTC voice/video manager using a full mesh (peer-to-peer) with signalling
// through the server. Supports audio, camera and screen sharing.
//
// Robust design:
//  - "Perfect negotiation" (polite/impolite by id) → two peers renegotiating
//    at the same time no longer overwrite each other (before: lost Offers →
//    dead video).
//  - ICE candidates buffered until remoteDescription is available.
//  - Camera↔screen switching via replaceTrack (NO renegotiation); addTrack
//    only the first time (triggers onnegotiationneeded automatically).
//  - userNames: real names of the peers (sent by the server in the voice
//    events) → the UI never shows "Usuario 43".
import { getSocket } from "./socket.js";
import { getMyId } from "./api.js";
import { playSound } from "./sounds.js";

class VoiceManager {
  constructor() {
    this.channelId = null;
    this.localStream = null; // audio (whenever possible)
    this.cameraStream = null;
    this.screenStream = null;
    this.cameraTrack = null;
    this.screenTrack = null;
    this.screenAudioTrack = null; // system audio captured along with the screen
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
    this._videoSenders = new Map(); // String(userId) -> RTCRtpSender (video slot)
    this._screenAudioSenders = new Map(); // String(userId) -> RTCRtpSender (screen audio)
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
    // U-2 (2026-12-18): sound feedback for YOURSELF when joining the call —
    // the "join" chord only played for remote peers (store.js); now whoever
    // enters also hears that they've joined the call (explicitly requested
    // in QA user 2026-12-18). Respects the sounds setting in Settings.
    playSound("join");
    try {
      await this.ensureAudio();
    } catch (e) {
      // We join even without a microphone (audio-less); the user can retry.
      console.warn("voice: sin acceso al micrófono", e);
    }
    const s = getSocket();
    if (s) s.emit("voice:join", { channelId });
    // Announce your state (mic/cam/screen) right away so the others know
    // immediately whether you're sharing your screen as you join.
    this.broadcastMedia();
    this.emit();
  }

  // U-2c (2026-12-18): { sound: true } plays the «leave» chord ONLY on the
  // user's own disconnect (✕ button or clicking the channel again). The
  // "call ended" sound used to exist only for the others (the remote
  // peer-left triggered it in store.js): if you were alone in the channel,
  // hanging up was total silence. Channel switching does NOT use it (there
  // the new channel's «join» plays — verified in verify-voice F3/F5).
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
    // screenStream includes the screen audio track: getTracks() covers them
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

    // Deterministic and symmetric: the lower id is "polite" (yields in offer
    // collisions), the higher one is "impolite" (ignores incoming offers if
    // it is renegotiating). Avoids the glare that broke calls/camera/screen.
    const polite = this.myId != null && Number(uid) < Number(this.myId);

    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });
    this.peers.set(uid, pc);
    this._makingOffer.set(uid, false);

    // add current local tracks (audio). Triggers onnegotiationneeded → offer.
    let addedTracks = 0;
    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => pc.addTrack(t, this.localStream));
      addedTracks += this.localStream.getTracks().length;
    }
    // Peer that JOINS LATE: if video is already active (screen sharing or
    // camera), it must receive it too. Before, getPeer only added audio and
    // whoever entered later never saw the screen (a renegotiation that never
    // arrived). The order respects what the sender sees: screen > camera.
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
    // Shared screen audio: peers that join late must also hear the system
    // audio (it is a SECOND audio track, the first one is the microphone →
    // addTrack triggers automatic renegotiation).
    if (this.screenOn && this.screenAudioTrack?.readyState === "live") {
      pc.addTrack(this.screenAudioTrack, this.screenStream);
      addedTracks += 1;
      const s3 = pc.getSenders().find((s) => s.track === this.screenAudioTrack);
      if (s3) this._screenAudioSenders.set(uid, s3);
    }
    // Used when answering an incoming offer (see onSignal)
    pc.__addedTracks = addedTracks;

    pc.onnegotiationneeded = async () => {
      // Case "we created the pc only to answer an incoming offer": the local
      // tracks will already be included in the answer → don't offer.
      if (pc.__answeredFromOffer) { pc.__answeredFromOffer = false; return; }
      // If a negotiation is in progress, don't override it (perfect negotiation).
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
      // A remote track starts with muted=true and only goes live when frames
      // arrive. Without these listeners, the tile stayed on 👤 forever (React
      // never re-rendered when the video started).
      const onTrackState = () => this.emit();
      e.track.addEventListener("mute", onTrackState);
      e.track.addEventListener("unmute", onTrackState);
      e.track.addEventListener("ended", onTrackState);
      this.emit();
    };

    pc.onconnectionstatechange = () => {
      this.emit();
    };

    // the polite side needs to know it when answering offers (see onSignal)
    pc.__polite = polite;
    return pc;
  }

  // The one who joins initiates the connections with those already there.
  async onPeers({ channelId, peers }) {
    if (channelId !== this.channelId) return;
    for (const p of peers || []) {
      const uid = typeof p === "object" ? p.id : p;
      if (typeof p === "object" && p.username) this.userNames.set(String(p.id), p.username);
      const pc = this.getPeer(uid);
      // We only force an initial offer if there are NO tracks that will
      // trigger onnegotiationneeded (e.g. joining without a microphone). If
      // there are tracks, onnegotiationneeded sends the offer — doing it here
      // would be a duplicate (double offer → glare → dead video/screen).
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

  // Initial state of the channel (on join): names + media of each one.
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
        pc = this.getPeer(from); // offer from someone we don't have a pc for yet
        // getPeer just added local tracks → onnegotiationneeded will fire;
        // those tracks will already go in our answer, so this redundant offer
        // is suppressed. NOTE: only if there were tracks that trigger it;
        // otherwise the flag would stay alive and swallow the next real
        // renegotiation (e.g. when sharing the screen).
        if (pc.__addedTracks > 0) pc.__answeredFromOffer = true;
      }
      if (data.sdp.type === "offer") {
        const collision = this._makingOffer.get(uid) || pc.signalingState !== "stable";
        const polite = !!pc.__polite;
        // Impolite in a collision: discards the incoming offer (theirs wins).
        if (collision && !polite) return;
        this._makingOffer.set(uid, false);
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.signal(uid, { sdp: pc.localDescription });
        // ⚠️ DETERMINISTIC cleanup of the flag: the redundant
        // onnegotiationneeded event was supposed to clear it, but Chrome may
        // NOT fire it (it coalesces/suppresses it) → the flag stuck at true
        // and swallowed the next real renegotiation (camera or screen
        // sharing): the offer never went out and the peer never received video.
        pc.__answeredFromOffer = false;
        await this._flushCandidates(uid, pc);
      } else if (data.sdp.type === "answer") {
        // Only applicable if we have a pending local offer; otherwise it's
        // a leftover from a resolved collision → ignore.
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
        // Buffer until remote description is available (safe trickle ICE)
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
      // Reuses the stream if it already exists (before it was re-acquired and
      // duplicated the video track → peers with a black screen).
      if (!this.cameraStream) {
        this.cameraStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        this.cameraTrack = this.cameraStream.getVideoTracks()[0];
      }
      this.cameraTrack.enabled = true;
      // The video slot is single: the camera takes over from the screen.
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
      // 1st we try to ALSO CAPTURE AUDIO (system/tab audio).
      // Fallbacks: if the browser gives no audio track or rejects audio:true
      // (e.g. when sharing just a window without audio), we retry with video
      // only — screen sharing must never fail because of the audio.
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
      // The user presses "Dejar de compartir" (Stop sharing) from the browser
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

  // Sends the screen audio to all peers. It is a second audio track (the
  // microphone already has its sender) → addTrack triggers
  // onnegotiationneeded and the renegotiation arrives on its own.
  _setScreenAudioForPeers(track, stream) {
    for (const [uid, pc] of this.peers) {
      const existing = pc.getSenders().find((s) => s.track === track);
      if (existing) { this._screenAudioSenders.set(uid, existing); continue; }
      pc.addTrack(track, stream);
      const s2 = pc.getSenders().find((s) => s.track === track);
      if (s2) this._screenAudioSenders.set(uid, s2);
    }
  }

  // Puts the video track on all peers:
  //  - if there's already a video sender → replaceTrack (NO renegotiation)
  //  - if not → addTrack (onnegotiationneeded will send the offer on its own)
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
    // 1) We mute the screen audio on all peers (replaceTrack null keeps the
    //    m-line WITHOUT renegotiation) and stop their tracks.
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
    // Restores the camera if it's still on; otherwise empties the video slot
    // (the remote sees a placeholder instead of freezing on the last frame).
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
// Exposed for debugging (browser console): __voice.peers, etc.
if (typeof window !== "undefined") window.__voice = voiceManager;
export default voiceManager;