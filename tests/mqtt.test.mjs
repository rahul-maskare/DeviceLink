// Pure framing tests: encode a packet the way our client would, then decode it with the client's
// own parser (fed as if it arrived from a socket), with no network involved.
import { MqttClient, _testEncodeConnect, _testEncodePublish } from '../web/js/mqtt.js';
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

// --- minimal WebSocket/EventTarget shims so mqtt.js runs under plain Node ---
global.WebSocket = class { constructor() {} send() {} close() {} };
if (typeof globalThis.EventTarget === 'undefined') throw new Error('EventTarget missing');

const connectPkt = _testEncodeConnect('dl-test-123');
ok(connectPkt[0] === 0x10, 'CONNECT fixed header type nibble is 1');
ok(new TextDecoder().decode(connectPkt.slice(4, 8)) === 'MQTT', 'protocol name present');
ok(connectPkt[8] === 4, 'protocol level 4 (MQTT 3.1.1)');

const c = new MqttClient('wss://example.invalid:8084/mqtt', 'dl-x');
let gotOnline = false, gotMsg = null;
c.addEventListener('online', () => gotOnline = true);
c.addEventListener('message', e => gotMsg = e.detail);
c.ws = { send: () => {} }; // bypass real connect(); feed bytes directly
// CONNACK: session-present=0, return-code=0
c._feed(new Uint8Array([0x20, 2, 0, 0]));
ok(gotOnline, 'CONNACK (success) triggers online event');

const topic = 'dl/abcdef0123456789/offer';
const payload = JSON.stringify({ v: 1, k: 'offer', sdp: 'v=0...' });
const pub = _testEncodePublish(topic, payload, true);
ok((pub[0] & 1) === 1, 'retain flag set in PUBLISH flags nibble');
c._feed(pub);
ok(gotMsg && gotMsg.topic === topic && gotMsg.retained === true, 'PUBLISH decodes topic + retained flag');
ok(JSON.parse(gotMsg.payload).sdp === 'v=0...', 'PUBLISH payload decodes intact');

// split across two chunks (simulates TCP fragmentation) to exercise the buffering logic
const c2 = new MqttClient('wss://x', 'y'); c2.ws = { send: () => {} };
let m2 = null; c2.addEventListener('message', e => m2 = e.detail);
c2._feed(new Uint8Array([0x20, 2, 0, 0]));
const p2 = _testEncodePublish('dl/x/answer', 'hello-world', false);
c2._feed(p2.slice(0, 5)); c2._feed(p2.slice(5));
ok(m2 && m2.payload === 'hello-world' && m2.retained === false, 'PUBLISH reassembles across two chunks');

// refused connection (e.g. bad protocol level) surfaces as an error event, not a silent hang
const c3 = new MqttClient('wss://x', 'z'); c3.ws = { send: () => {} };
let err = null; c3.addEventListener('error', e => err = e.detail);
c3._feed(new Uint8Array([0x20, 2, 0, 5]));
ok(!!err, 'non-zero CONNACK return code surfaces as an error event');

process.exit(fail ? 1 : 0);
