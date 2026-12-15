// One WebRTC session per device. DataChannel only.
// Two ways to exchange the offer/answer (both produce the identical signed envelopes):
//   - manual: shown as a QR / paste code (first pairing, or a forced reconnect)
//   - relay:  carried automatically over a free public MQTT relay (every reconnect after pairing)
import * as C from './crypto.js?v=7';
import { MqttClient } from './mqtt.js?v=7';
import { Backoff } from './backoff.js?v=7';

export const DEFAULT_STUN = ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'];
// Two independent free public brokers, tried in order with automatic failover (see mqtt.js). A
// single public test broker going down or rate-limiting is a real risk — this is the fix for it.
export const RELAY_URLS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
const HEARTBEAT_MS = 5000, DEAD_MS = 15000, CONNECT_MS = 25000, OFFER_TIMEOUT_MS = 20000;
const sessions = new Map();

export const get = id => sessions.get(id);

const trackHandlers = new Map();
const binHandlers = new Map(); // deviceId -> (ArrayBuffer) => void, for file-transfer chunks
export function onBinary(deviceId, handler) { binHandlers.set(deviceId, handler); }
export function offBinary(deviceId) { binHandlers.delete(deviceId); }
/** Sends a raw binary chunk (file transfer) over an online device's DataChannel. */
export function sendBinary(deviceId, arrayBuffer) {
  const s = sessions.get(deviceId);
  if (!s || s.state !== 'online') return false;
  s.dc.send(arrayBuffer);
  return true;
} // deviceId -> (event) => void
/** Registers a handler for incoming remote media tracks (camera/mic) for one device. */
export function onTrack(deviceId, handler) { trackHandlers.set(deviceId, handler); }
export function offTrack(deviceId) { trackHandlers.delete(deviceId); }

/** Applies a renegotiation offer the PHONE sent (it added a camera/mic track) and returns the
 *  signed-free answer SDP to send back over the DataChannel. Plain SDP exchange is fine here —
 *  unlike the initial pairing offer/answer, this travels over the channel that's already
 *  authenticated and encrypted (DTLS), so it needs no separate signature of its own. */
export async function applyRenegotiationOffer(deviceId, sdp) {
  const s = sessions.get(deviceId);
  if (!s || s.state !== 'online') throw new Error('device is not connected');
  await s.pc.setRemoteDescription({ type: 'offer', sdp });
  const answer = await s.pc.createAnswer();
  await s.pc.setLocalDescription(answer);
  return s.pc.localDescription.sdp;
}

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
  if (s.onEnd) s.onEnd(reason);
}

/** Builds a fresh RTCPeerConnection + offer for a device. Shared by the QR path and the relay path. */
async function buildOffer(device, stun, emit) {
  const old = sessions.get(device.id); if (old) end(old, 'restarted');
  const pc = new RTCPeerConnection({ iceServers: stun.length ? [{ urls: stun }] : [] });
  const dc = pc.createDataChannel('dl', { ordered: true });
  dc.binaryType = 'arraybuffer'; // explicit: don't rely on the browser's default (historically 'blob')
  const s = { id: device.id, pc, dc, emit, state: 'pairing', lastRx: 0, offerSdp: null, phonePk: device.phonePk || null, sitePk: C.pubRaw(device.key), ended: false, cleanup: [], onEnd: null };
  sessions.set(device.id, s);
  emit(s.id, 'state', { state: 'pairing' });

  pc.ontrack = e => { trackHandlers.get(device.id)?.(e); };

  dc.onopen = () => {
    s.lastRx = Date.now(); s.state = 'online'; s.onOnline?.();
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
    if (e.data instanceof ArrayBuffer) { binHandlers.get(device.id)?.(e.data); return; }
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === 'bye' || m.t === 'revoked') { emit(s.id, m.t, m); end(s, m.t === 'revoked' ? 'access revoked on phone' : 'phone disconnected (' + (m.reason || 'bye') + ')'); }
    else if (m.t === 'hello') emit(s.id, 'hello', m);
    else if (m.t !== 'pong') emit(s.id, 'msg', m); // status, notify-ack, location, ring-stopped, etc. — app-level payloads
    emit(s.id, 'rx', {});
  };
  dc.onclose = () => end(s, 'connection closed');
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') end(s, 'connection failed'); };

  await pc.setLocalDescription(await pc.createOffer());
  await waitIce(pc);
  if (s.ended) throw new Error('Cancelled');
  s.offerSdp = pc.localDescription.sdp;
  return s;
}

/** Creates the offer code (string) for QR/paste. Manual pairing path. */
export async function startPairing(device, stun, emit) {
  const s = await buildOffer(device, stun, emit);
  const ts = Date.now(), site = location.host || 'local';
  const sig = await C.sign(device.key, ['DLOFFER', ts, site, s.offerSdp].join('\n'));
  return C.pack({ v: 1, k: 'offer', pk: C.pubRaw(device.key), ts, site, sig, sdp: s.offerSdp });
}

/** Verifies the phone's signed answer and applies it. Returns the check code. Manual pairing path. */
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

export function cancel(id) {
  const s = sessions.get(id); if (s && s.state === 'pairing') end(s, 'cancelled');
  const cw = codeWatchers.get(id); if (cw) { clearTimeout(cw.timer); codeWatchers.delete(id); if (mqttShared) mqttShared.publish('dl/pair/' + cw.code, '', true); }
}

/** Sends an app-level JSON message to an online device (notify, ring, track-request, ...). Returns false if not connected. */
export function sendTo(id, obj) {
  const s = sessions.get(id);
  if (!s || s.state !== 'online') return false;
  send(s, obj);
  return true;
}

export function disconnect(id) {
  const s = sessions.get(id); if (!s) return;
  send(s, { t: 'bye', reason: 'user' });
  setTimeout(() => end(s, 'disconnected by you'), 150);
}

// ---------------------------------------------------------------------------
// Relay: fully automatic reconnection for already-paired devices, no clicks.
// Topic namespace is derived from BOTH public keys, so it is unguessable by
// anyone who hasn't seen a completed pairing, and unique to this one pairing.
// ---------------------------------------------------------------------------
let mqtt = null, relayWanted = false;
const watchers = new Map(); // deviceId -> { device, stun, emit, offering, retryTimer }

export function pairTopic(sitePk, phonePk) { return 'dlv1/' + sitePk.slice(0, 8) + phonePk.slice(0, 8); }
async function pairId(sitePk, phonePk) { return (await C.sha256hex(sitePk + '|' + phonePk)).slice(0, 24); }

function ensureMqtt() {
  if (mqtt) return mqtt;
  mqtt = new MqttClient(RELAY_URLS, 'dlweb-' + Math.random().toString(36).slice(2, 10));
  mqtt.addEventListener('online', () => watchers.forEach(w => subscribeFor(w)));
  mqtt.addEventListener('message', e => handleRelayMsg(e.detail));
  mqtt.connect();
  return mqtt;
}

async function subscribeFor(w) {
  const id = await pairId(C.pubRaw(w.device.key), w.device.phonePk);
  w.topicAnswer = 'dl/' + id + '/answer';
  mqtt.subscribe(w.topicAnswer);
  offerNow(w);
}

function scheduleRetry(w, reason) {
  w.offering = false;
  if (!relayWanted) return;
  clearTimeout(w.retryTimer);
  const delay = w.backoff.next();
  w.emit(w.device.id, 'retry', { inMs: delay, reason });
  w.retryTimer = setTimeout(() => offerNow(w), delay);
}

/** Builds and publishes a fresh offer for this watcher, and — this is the actual fix for the
 *  "stuck on Connecting forever" bug — guarantees the attempt is abandoned and retried with
 *  backoff if no valid answer arrives within OFFER_TIMEOUT_MS. Every exit path from "offering"
 *  goes through either a real connection or scheduleRetry(); none can hang indefinitely. */
async function offerNow(w) {
  if (w.cancelled || !relayWanted || w.offering || sessions.get(w.device.id)?.state === 'online') return;
  w.offering = true;
  w.emit(w.device.id, 'state', { state: 'pairing' });
  let s;
  try {
    s = await buildOffer(w.device, w.stun, w.emit);
  } catch (e) {
    if (w.cancelled) return; // superseded (e.g. by forceReconnect/unwatch) while we were awaiting: stop here
    scheduleRetry(w, e?.message || 'could not build an offer'); return;
  }
  if (w.cancelled) { try { s.pc.close(); } catch {} sessions.delete(s.id); return; } // discard: nobody should act on this session

  s.onOnline = () => { w.backoff.reset(); clearTimeout(w.offerWatchdog); };
  s.onEnd = reason => { clearTimeout(w.offerWatchdog); if (!w.cancelled) scheduleRetry(w, reason); };
  w.offerWatchdog = setTimeout(() => {
    if (s.state === 'pairing') end(s, 'no answer from the phone (is the app open?)');
  }, OFFER_TIMEOUT_MS);

  try {
    const ts = Date.now(), site = location.host || 'local';
    const sig = await C.sign(w.device.key, ['DLOFFER', ts, site, s.offerSdp].join('\n'));
    const packed = await C.pack({ v: 1, k: 'offer', pk: C.pubRaw(w.device.key), ts, site, sig, sdp: s.offerSdp });
    const id = await pairId(C.pubRaw(w.device.key), w.device.phonePk);
    if (w.cancelled) { clearTimeout(w.offerWatchdog); end(s, 'superseded'); return; }
    if (!mqtt.alive) throw new Error('relay not connected');
    mqtt.publish('dl/' + id + '/offer', packed, true);
  } catch (e) {
    clearTimeout(w.offerWatchdog);
    if (!s.ended) end(s, e?.message || 'could not publish the offer'); // triggers onEnd -> scheduleRetry (unless cancelled)
  }
}

async function handleRelayMsg({ topic, payload }) {
  for (const w of watchers.values()) {
    if (topic !== w.topicAnswer) continue;
    const s = sessions.get(w.device.id);
    if (!s || s.state !== 'pairing' || !payload) continue;
    try {
      const a = await C.unpack(payload);
      if (a.v !== 1 || a.k !== 'answer' || a.pk !== w.device.phonePk) continue;
      const ok = await C.verify(a.pk, a.sig, ['DLANSWER', await C.sha256hex(s.offerSdp), a.sdp].join('\n'));
      if (!ok) continue;
      await s.pc.setRemoteDescription({ type: 'answer', sdp: a.sdp });
      w.offering = false;
    } catch { /* malformed or stale retained message: ignore */ }
  }
}

/** Starts (or updates) automatic background reconnection for one already-paired device. */
export function watch(device, stun, emit) {
  relayWanted = true;
  let w = watchers.get(device.id);
  if (!w) { w = { device, stun, emit, offering: false, topicAnswer: null, retryTimer: null, offerWatchdog: null, backoff: new Backoff(), cancelled: false }; watchers.set(device.id, w); }
  else { w.device = device; w.stun = stun; }
  ensureMqtt();
  if (mqtt.alive) subscribeFor(w);
}
export function unwatch(id) {
  const w = watchers.get(id); if (!w) return;
  w.cancelled = true;
  clearTimeout(w.retryTimer); clearTimeout(w.offerWatchdog); watchers.delete(id);
  const s = sessions.get(id); if (s && s.state !== 'online') end(s, 'auto-reconnect stopped');
}
export function stopRelay() { relayWanted = false; watchers.forEach((w, id) => unwatch(id)); if (mqtt) { mqtt.close(); mqtt = null; } }

/** What the "Force reconnect now" button calls. Detects and cleans up any existing/stale attempt,
 *  resets backoff, forces the relay socket itself to reconnect immediately if it's down, and starts
 *  a brand-new offer. Never leaves two overlapping attempts running for the same device. */
export async function forceReconnect(device, stun, emit) {
  const existing = sessions.get(device.id);
  if (existing?.state === 'online') return { already: true };
  const old = watchers.get(device.id);
  if (old) { old.cancelled = true; clearTimeout(old.retryTimer); clearTimeout(old.offerWatchdog); }
  if (existing) end(existing, 'force reconnect'); // clears old listeners via end()'s cleanup[], no duplicates left behind
  relayWanted = true;
  const w = { device, stun, emit, offering: false, topicAnswer: null, retryTimer: null, offerWatchdog: null, backoff: new Backoff(), cancelled: false };
  watchers.set(device.id, w);
  const client = ensureMqtt();
  if (!client.alive) client.reconnectNow();
  try {
    await waitMqttOnline(client, 10000);
  } catch (e) {
    emit(device.id, 'state', { state: 'offline', reason: e.message, wasOnline: false, lastRx: 0 });
    return { error: e.message };
  }
  await subscribeFor(w);
  return { started: true };
}

// ---------------------------------------------------------------------------
// Short typed pairing code: an alternative to scanning the QR for the FIRST
// pairing of a device. Works over the same free relay used for auto-reconnect.
// The code is a short-lived, random, single-use topic name — anyone who both
// learns it AND connects within its 10-minute window could see a fingerprint
// prompt appear on their own phone, but cannot complete a pairing without a
// human tapping Approve there, and cannot touch an already-paired device.
// ---------------------------------------------------------------------------
let mqttShared = null;
const codeWatchers = new Map(); // deviceId -> { code, timer }

function ensureSharedMqtt() {
  if (mqttShared) return mqttShared;
  mqttShared = new MqttClient(RELAY_URLS, 'dlweb-' + Math.random().toString(36).slice(2, 10));
  mqttShared.addEventListener('message', e => onSharedMsg(e.detail));
  mqttShared.connect();
  return mqttShared;
}
function waitMqttOnline(client, ms = 8000) {
  return new Promise((res, rej) => {
    if (client.alive) return res();
    const t = setTimeout(() => { client.removeEventListener('online', on); rej(new Error('Could not reach the relay. Check your internet connection.')); }, ms);
    const on = () => { clearTimeout(t); client.removeEventListener('online', on); res(); };
    client.addEventListener('online', on);
  });
}

/** Publishes this device's current offer under a short code instead of (or alongside) the QR.
 *  Call AFTER startPairing() has created the pairing session. Resolves once the offer is relayed. */
export async function publishPairingCode(device, packedOffer) {
  const client = ensureSharedMqtt();
  await waitMqttOnline(client);
  const code = C.shortCode();
  client.publish('dl/pair/' + code, packedOffer, true);
  client.subscribe('dl/pair/' + code + '/a');
  const timer = setTimeout(() => {
    codeWatchers.delete(device.id);
    client.publish('dl/pair/' + code, '', true);
    const s = sessions.get(device.id); if (s && s.state === 'pairing') end(s, 'pairing code expired');
  }, 5 * 60 * 1000); // shorter window than before: a 6-digit numeric code has far less keyspace than the old 8-char one
  codeWatchers.set(device.id, { code, timer });
  return code;
}
async function onSharedMsg({ topic, payload }) {
  for (const [deviceId, cw] of codeWatchers) {
    if (topic !== 'dl/pair/' + cw.code + '/a' || !payload) continue;
    const s = sessions.get(deviceId);
    if (!s || s.state !== 'pairing') continue;
    try {
      const a = await C.unpack(payload);
      if (a.v !== 1 || a.k !== 'answer' || !a.pk || !a.sig || !a.sdp) continue;
      const okSig = await C.verify(a.pk, a.sig, ['DLANSWER', await C.sha256hex(s.offerSdp), a.sdp].join('\n'));
      if (!okSig) continue;
      clearTimeout(cw.timer); codeWatchers.delete(deviceId);
      mqttShared.publish('dl/pair/' + cw.code, '', true); // single-use: clear so the code can't be replayed
      s.phonePk = a.pk;
      await s.pc.setRemoteDescription({ type: 'answer', sdp: a.sdp });
      const t = setTimeout(() => { if (s.state !== 'online') end(s, 'connect-timeout'); }, CONNECT_MS);
      s.cleanup.push(() => clearTimeout(t));
      s.emit(s.id, 'code-paired', { sas: await C.sas(s.sitePk, a.pk) });
    } catch { /* malformed: ignore, keep waiting */ }
  }
}

/** Read-only relay diagnostics for the UI: is it connected, and what was the last error (if any). */
export function relayStatus() {
  if (!mqtt) return { alive: false, url: null, lastError: null };
  return { alive: mqtt.alive, url: mqtt.url, lastError: mqtt.lastError };
}
