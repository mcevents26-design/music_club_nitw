// Band voice calls. Audio goes phone-to-phone over WebRTC, which always encrypts it (DTLS-SRTP);
// Supabase only carries the short setup messages, on a channel only the band can use.
//
// ponytail: full mesh (everyone connects to everyone), fine for a band of up to ~6.
// ponytail: STUN only, no TURN relay. A few strict networks (some campus Wi-Fi, some mobile data)
// can't connect peer-to-peer; add a TURN server to ICE if members report calls that never connect.
const ICE = [{ urls: "stun:stun.l.google.com:19302" }];

// send(msg) broadcasts to the band; onPeers(names) reports who you can hear.
// room keeps calls on the same band channel apart: "" = the whole band, pairRoom(a, b) = just those two
export const pairRoom = (a, b) => "p:" + [a, b].sort().join("|");
export function createCall({ me, room = "", send: post, onPeers }) {
  const send = m => post({ ...m, room });
  const peers = new Map(); // name -> { pc, audio, queue }
  let stream = null;
  const update = () => onPeers([...peers.keys()]);

  function peer(name) {
    if (peers.has(name)) return peers.get(name);
    const pc = new RTCPeerConnection({ iceServers: ICE });
    const p = { pc, audio: new Audio(), queue: [] };
    p.audio.autoplay = true;
    stream.getTracks().forEach(t => pc.addTrack(t, stream));
    pc.ontrack = e => { p.audio.srcObject = e.streams[0]; p.audio.play().catch(() => {}); };
    pc.onicecandidate = e => { if (e.candidate) send({ kind: "ice", from: me, to: name, cand: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" || pc.connectionState === "closed") drop(name); };
    peers.set(name, p);
    update();
    return p;
  }
  function drop(name) {
    const p = peers.get(name);
    if (!p) return;
    peers.delete(name);
    p.pc.close();
    p.audio.srcObject = null;
    update();
  }
  // candidates can arrive before the other side's description; hold them until it's set
  async function remote(p, sdp) {
    await p.pc.setRemoteDescription(sdp);
    for (const c of p.queue.splice(0)) await p.pc.addIceCandidate(c).catch(() => {});
  }

  return {
    async join() {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      send({ kind: "join", from: me });
    },
    async handle(m) {
      if (!stream || !m || m.from === me || (m.to && m.to !== me) || (m.room || "") !== room) return;
      if (m.kind === "join") {
        if (peers.has(m.from)) return;
        // exactly one side of each pair makes the offer: the alphabetically smaller name.
        // The other side answers a join with a join aimed back, so the smaller one offers.
        if (me > m.from) return send({ kind: "join", from: me, to: m.from });
        const p = peer(m.from);
        await p.pc.setLocalDescription(await p.pc.createOffer());
        send({ kind: "offer", from: me, to: m.from, sdp: p.pc.localDescription.toJSON() });
      } else if (m.kind === "offer") {
        const p = peer(m.from);
        await remote(p, m.sdp);
        await p.pc.setLocalDescription(await p.pc.createAnswer());
        send({ kind: "answer", from: me, to: m.from, sdp: p.pc.localDescription.toJSON() });
      } else if (m.kind === "answer") {
        const p = peers.get(m.from);
        if (p) await remote(p, m.sdp);
      } else if (m.kind === "ice") {
        const p = peers.get(m.from);
        if (!p) return;
        if (p.pc.remoteDescription) await p.pc.addIceCandidate(m.cand).catch(() => {});
        else p.queue.push(m.cand);
      } else if (m.kind === "leave") drop(m.from);
    },
    mute(on) { if (stream) stream.getAudioTracks().forEach(t => { t.enabled = !on; }); },
    leave() {
      if (stream) send({ kind: "leave", from: me });
      [...peers.keys()].forEach(drop);
      if (stream) stream.getTracks().forEach(t => t.stop());
      stream = null;
    }
  };
}
