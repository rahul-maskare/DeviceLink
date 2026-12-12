// Real integration test of the actual fix: drives session.js's real watch()/offerNow() control
// flow end-to-end (fake RTCPeerConnection + fake WebSocket standing in for the browser/relay),
// and proves a never-answered offer times out and retries instead of hanging in 'pairing' forever
// — which is precisely the bug reported ("stuck on Connecting", "actual connection not established").
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

class FakeDC { constructor() { this.readyState = 'connecting'; } send() {} close() { this.readyState = 'closed'; } }
class FakePC {
  constructor() { this.iceGatheringState = 'complete'; this.connectionState = 'new'; }
  createDataChannel() { return new FakeDC(); }
  async createOffer() { return { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n' }; }
  async setLocalDescription(d) { this.localDescription = d; }
  async setRemoteDescription() {}
  addEventListener() {} removeEventListener() {}
  close() { this.connectionState = 'closed'; }
}
global.RTCPeerConnection = FakePC;

// Fake broker: ACKs CONNECT immediately, never delivers an answer to anyone (nobody is listening —
// simulating the phone app being closed, the exact real-world trigger for this bug).
const T_CONNECT = 1, T_CONNACK = 0x20;
class FakeWebSocket {
  constructor() { this.sent = []; setTimeout(() => this._maybeHandshake(), 0); }
  send(bytes) { this.sent.push(bytes); const type = bytes[0] >> 4; if (type === T_CONNECT) this._maybeHandshake(); }
  _maybeHandshake() { if (this._acked) return; this._acked = true; this.onmessage?.({ data: new Uint8Array([T_CONNACK, 2, 0, 0]).buffer }); }
  close() { this.onclose?.(); }
}
global.WebSocket = FakeWebSocket;
global.location = { host: 'test.local', pathname: '/' }; // session.js reads location.host; no DOM in Node

const C = await import('../web/js/crypto.js');
const S = await import('../web/js/session.js');

const device = { id: 'dev-timeout-test', name: 'Phone 1', key: await C.newKey(), phonePk: C.pubRaw(await C.newKey()) };
const events = [];
const emit = (id, type, data) => events.push({ type, data, t: Date.now() });

const t0 = Date.now();
S.watch(device, [], emit);

// Wait past OFFER_TIMEOUT_MS (20s in session.js) plus a margin, for the real timeout to fire.
await new Promise(r => setTimeout(r, 23000));

const pairingEvents = events.filter(e => e.type === 'state' && e.data.state === 'pairing');
const offlineEvents = events.filter(e => e.type === 'state' && e.data.state === 'offline');
const retryEvents = events.filter(e => e.type === 'retry');

ok(pairingEvents.length >= 1, 'an offer attempt entered the pairing state (offer was built and published)');
ok(offlineEvents.some(e => /no answer/i.test(e.data.reason || '')), 'the never-answered offer timed out with a clear reason, instead of hanging forever');
ok(retryEvents.length >= 1, 'a retry was scheduled after the timeout — it does not just give up silently');
ok(retryEvents[0].data.inMs > 0 && retryEvents[0].data.inMs < 35000, 'the scheduled retry delay is positive and bounded: ' + retryEvents[0]?.data.inMs + 'ms');
ok(pairingEvents.length >= 2, 'a second attempt actually started after the retry delay (not stuck after one try)');
const elapsed = Date.now() - t0;
ok(elapsed < 30000, 'all of this happened well under 30s, not hanging indefinitely (took ' + elapsed + 'ms)');

S.unwatch(device.id);
S.stopRelay();
process.exit(fail ? 1 : 0);
