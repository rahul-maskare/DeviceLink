// One WebRTC session per device. DataChannel only. Serverless signalling via signed codes.
import * as C from './crypto.js';

export const DEFAULT_STUN = ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'];
const HEARTBEAT_MS = 5000, DEAD_MS = 15000, CONNECT_MS = 25000;
const sessions = new Map();

export const get = id => sessions.get(id);

function waitIce(pc, ms = 3500) {
  return new Promise(res => {
    if (pc.iceGatheringState === 'complete') return res();
    const done = () => { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', on); res(); };
    const on = () => { if (pc.iceGatheringState === 'complete') done(); };
    const t = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', on);
  });
}
const send = (s, o) => { if (s.dc.readyState === 'open') s.dc.send(JSON.stringify(o)); };

function end(s, reason) {
  if (s.ended) return;
  s.ended = true;
  s.cleanup.forEach(f => f());
  const wasOnline = s.state === 'online';
  s.state = 'offline';
  try { s.dc.close(); } catch {}
  try { s.pc.close(); } catch {}
  if (sessions.get(s.id) === s) sessions.delete(s.id);
  s.emit(s.id, 'state', { state: 'offline', reason, wasOnline, lastRx: s.lastRx });
}

/** Creates the offer code (string) for QR/paste. Replaces any session for this device. */
export async function startPairing(device, stun, emit) {
  const old = sessions.get(device.id); if (old) end(old, 'restarted');
  const pc = new RTCPeerConnection({ iceServers: stun.length ? [{ urls: stun }] : [] });
  const dc = pc.createDataChannel('dl', { ordered: true });
  const s = { id: device.id, pc, dc, emit, state: 'pairing', lastRx: 0, offerSdp: null, phonePk: null, ended: false, cleanup: [] };
  sessions.set(device.id, s);
  emit(s.id, 'state', { state: 'pairing' });

  dc.onopen = () => {
    s.lastRx = Date.now(); s.state = 'online';
    send(s, { t: 'hello', app: 'DeviceLink Web', v: 1 });
    const hb = setInterval(() => {
      if (Date.now() - s.lastRx > DEAD_MS) return end(s, 'no heartbeat from phone');
      send(s, { t: 'ping', n: Date.now() });
    }, HEARTBEAT_MS);
    s.cleanup.push(() => clearInterval(hb));
    emit(s.id, 'state', { state: 'online', phonePk: s.phonePk });
  };
  dc.onmessage = e => {
    s.lastRx = Date.now();
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === 'bye' || m.t === 'revoked') { emit(s.id, m.t, m); end(s, m.t === 'revoked' ? 'access revoked on phone' : 'phone disconnected (' + (m.reason || 'bye') + ')'); }
    else if (m.t === 'hello') emit(s.id, 'hello', m);
    emit(s.id, 'rx', {});
  };
  dc.onclose = () => end(s, 'connection closed');
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') end(s, 'connection failed'); };

  await pc.setLocalDescription(await pc.createOffer());
  await waitIce(pc);
  if (s.ended) throw new Error('Cancelled');
  s.offerSdp = pc.localDescription.sdp;
  const ts = Date.now(), site = location.host || 'local';
  const sig = await C.sign(device.key, ['DLOFFER', ts, site, s.offerSdp].join('\n'));
  return C.pack({ v: 1, k: 'offer', pk: C.pubRaw(device.key), ts, site, sig, sdp: s.offerSdp });
}

/** Verifies the phone's signed answer and applies it. Returns the check code. */
export async function acceptAnswer(device, text) {
  const s = sessions.get(device.id);
  if (!s || s.state !== 'pairing' || !s.offerSdp) throw new Error('No pairing in progress. Close this window and start again.');
  const a = await C.unpack(text);
  if (a.v !== 1 || a.k !== 'answer' || !a.pk || !a.sig || !a.sdp) throw new Error('That is not an answer code (did you paste the offer?).');
  if (device.phonePk && device.phonePk !== a.pk) throw new Error('This answer comes from a different phone than the one paired as ' + device.name + '.');
  const ok = await C.verify(a.pk, a.sig, ['DLANSWER', await C.sha256hex(s.offerSdp), a.sdp].join('\n'));
  if (!ok) throw new Error('Signature check failed. The answer does not match this offer.');
  s.phonePk = a.pk;
  await s.pc.setRemoteDescription({ type: 'answer', sdp: a.sdp });
  const t = setTimeout(() => { if (s.state !== 'online') end(s, 'connect-timeout'); }, CONNECT_MS);
  s.cleanup.push(() => clearTimeout(t));
  return { sas: await C.sas(C.pubRaw(device.key), a.pk) };
}

export function cancel(id) { const s = sessions.get(id); if (s && s.state === 'pairing') end(s, 'cancelled'); }

export function disconnect(id) {
  const s = sessions.get(id); if (!s) return;
  send(s, { t: 'bye', reason: 'user' });
  setTimeout(() => end(s, 'disconnected by you'), 150);
}
