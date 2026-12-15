// Proves the camera/audio renegotiation path actually applies an offer and produces an answer on a
// REAL 'online' session (reached via the same watch()/relay flow as the other integration tests),
// and that pc.ontrack correctly routes an incoming remote track to the right device's handler.
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

const calls = []; // records what the renegotiation path actually does to the PeerConnection
class FakeDC { constructor() { this.readyState = 'connecting'; } send() {} close() { this.readyState = 'closed'; } }
class FakePC {
  constructor() { this.iceGatheringState = 'complete'; this.connectionState = 'new'; this.ontrack = null; }
  createDataChannel() { return new FakeDC(); }
  async createOffer() { return { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n' }; }
  async setLocalDescription(d) { this.localDescription = d; }
  async setRemoteDescription(d) { calls.push(['setRemoteDescription', d.sdp]); this.remoteDescription = d; }
  async createAnswer() { calls.push(['createAnswer']); return { type: 'answer', sdp: 'v=0\r\no=- 2 1 IN IP4 0.0.0.0\r\n' }; }
  addEventListener() {} removeEventListener() {}
  close() {}
}
global.RTCPeerConnection = FakePC;
global.location = { host: 'test.local', pathname: '/' };

const T_CONNECT = 1, T_CONNACK = 0x20;
class FakeWS {
  constructor() { setTimeout(() => this._ack(), 0); }
  send(bytes) { if ((bytes[0] >> 4) === T_CONNECT) this._ack(); }
  _ack() { if (this._acked) return; this._acked = true; this.onmessage?.({ data: new Uint8Array([T_CONNACK, 2, 0, 0]).buffer }); }
  close() { this.onclose?.(); }
}
global.WebSocket = FakeWS;

const C = await import('../web/js/crypto.js');
const S = await import('../web/js/session.js');

const device = { id: 'dev-media-online', name: 'Phone 1', key: await C.newKey(), phonePk: C.pubRaw(await C.newKey()) };
S.watch(device, [], () => {});
await new Promise(r => setTimeout(r, 600)); // let the offer build + publish; session enters 'pairing'

const s = S.get(device.id);
ok(!!s, 'a session object exists after watch() starts an attempt');
// Force it open (simulating the phone's answer arriving) without re-testing the relay exchange
// itself — that is already covered by relay.test.mjs and reconnect-logic.test.mjs.
s.dc.readyState = 'open'; s.dc.onopen();
ok(s.state === 'online', 'session reaches online once its DataChannel opens');

// --- the actual renegotiation call sequence ---
const offerSdp = 'v=0\r\no=- 99 1 IN IP4 0.0.0.0\r\n(a camera-track offer from the phone)';
const answerSdp = await S.applyRenegotiationOffer(device.id, offerSdp);
ok(calls.some(c => c[0] === 'setRemoteDescription' && c[1] === offerSdp), 'setRemoteDescription was called with the exact offer SDP the phone sent');
ok(calls.some(c => c[0] === 'createAnswer'), 'createAnswer was called to produce a response');
ok(answerSdp.includes('v=0'), 'a real answer SDP string was returned to send back: ' + JSON.stringify(answerSdp));

// --- incoming remote track routing (camera/mic arriving from the phone) ---
let received = null;
S.onTrack(device.id, e => { received = e; });
s.pc.ontrack({ track: { kind: 'video', id: 'vid1' } }); // same call shape the real browser event carries
ok(received?.track?.kind === 'video', 'onTrack() handler receives the incoming video track');
S.offTrack(device.id);
received = null;
s.pc.ontrack({ track: { kind: 'video', id: 'vid2' } });
ok(received === null, 'offTrack() actually stops delivering events after being called');

S.unwatch(device.id);
S.stopRelay();
process.exit(fail ? 1 : 0);
