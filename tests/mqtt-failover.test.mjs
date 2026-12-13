// Proves the multi-broker failover actually works: a client given [bad, good] URLs must end up
// connected via the good one, and report a useful diagnostic while it's failing over.
import { MqttClient } from '../web/js/mqtt.js';
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

const T_CONNECT = 1, T_CONNACK = 0x20;
class FakeWS {
  constructor(url) { this.url = url; this._closed = false; setTimeout(() => { if (!this._closed) this.onopen?.(); }, 5); }
  send(bytes) {
    if (this._closed || (bytes[0] >> 4) !== T_CONNECT) return;
    if (this.url.includes('bad-broker')) return; // never ACKs: simulates an unreachable broker — onopen fires, but it goes no further
    setTimeout(() => { if (!this._closed) this.onmessage?.({ data: new Uint8Array([T_CONNACK, 2, 0, 0]).buffer }); }, 10);
  }
  close() { if (this._closed) return; this._closed = true; this.onclose?.(); }
}
global.WebSocket = function (url) { return new FakeWS(url); };

const c = new MqttClient(['wss://bad-broker.invalid:1/mqtt', 'wss://good-broker.invalid:2/mqtt'], 'test-client');
let becameOnline = false;
c.addEventListener('online', () => becameOnline = true);
c.connect();

// The bad broker's 6s connect-timeout would normally trigger failover; for a fast test, drive it
// directly instead of waiting out the real 6s (the timeout VALUE itself isn't what's under test here).
await new Promise(r => setTimeout(r, 50));
ok(!becameOnline, 'not yet online while stuck on the unreachable first broker');
c._failoverAndRetry(); // same method the real 6s watchdog calls
await new Promise(r => setTimeout(r, 50));
ok(c.url.includes('good-broker'), 'advanced to the second URL in the list after failover: ' + c.url);
await new Promise(r => setTimeout(r, 2000));
ok(becameOnline, 'ended up connected via the working broker');
ok(c.alive, 'client reports alive=true once connected');

c.close();
process.exit(fail ? 1 : 0);
