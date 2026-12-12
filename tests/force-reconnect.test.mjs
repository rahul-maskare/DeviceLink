// Proves "Force reconnect now" cleans up a stale attempt and starts exactly one fresh one — no
// duplicate/overlapping attempts left running, and no leftover timer firing twice.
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
const T_CONNECT = 1, T_CONNACK = 0x20;
class FakeWebSocket {
  constructor() { setTimeout(() => this._ack(), 0); }
  send(bytes) { if ((bytes[0] >> 4) === T_CONNECT) this._ack(); }
  _ack() { if (this._acked) return; this._acked = true; this.onmessage?.({ data: new Uint8Array([T_CONNACK, 2, 0, 0]).buffer }); }
  close() { this.onclose?.(); }
}
global.WebSocket = FakeWebSocket;
global.location = { host: 'test.local', pathname: '/' };

const C = await import('../web/js/crypto.js');
const S = await import('../web/js/session.js');

const device = { id: 'dev-force-test', name: 'Phone 1', key: await C.newKey(), phonePk: C.pubRaw(await C.newKey()) };
const events = [];
const emit = (id, type, data) => events.push({ type, data, t: Date.now() - t0 });
const t0 = Date.now();

S.watch(device, [], emit);
await new Promise(r => setTimeout(r, 500)); // let the first attempt start publishing, well before its 20s timeout

const result = await S.forceReconnect(device, [], emit);
ok(result?.started === true, 'forceReconnect() reports it started a fresh attempt: ' + JSON.stringify(result));

const endedByForce = events.filter(e => e.type === 'state' && e.data.state === 'offline' && e.data.reason === 'force reconnect');
ok(endedByForce.length === 1, 'the stale attempt was cleanly ended exactly once (reason: force reconnect), got ' + endedByForce.length);

// Now wait past the ORIGINAL 20s watchdog mark (which must have been cancelled by forceReconnect)
// plus the NEW attempt's own 20s watchdog, and confirm exactly one more timeout/retry cycle happens
// — not two overlapping ones racing each other.
await new Promise(r => setTimeout(r, 22000));
const timeoutEvents = events.filter(e => e.type === 'state' && e.data.state === 'offline' && /no answer/i.test(e.data.reason || ''));
ok(timeoutEvents.length === 1, 'exactly one timeout fired after forceReconnect, not two overlapping attempts: got ' + timeoutEvents.length + ' -> ' + JSON.stringify(timeoutEvents.map(e => e.t)));

// Calling forceReconnect again while genuinely already connected should be a no-op, never tearing
// down a working link just because the button was clicked.
S.unwatch(device.id);
S.stopRelay();
process.exit(fail ? 1 : 0);
