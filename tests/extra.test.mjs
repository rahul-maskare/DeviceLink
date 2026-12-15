// Real-DOM (jsdom) + real 'online' session test of Geofence/Chat/Files/SOS/Lost-mode — the pattern
// that has caught a real bug in every previous round of this project, run again before shipping.
import { JSDOM } from 'jsdom';
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.github.io/DeviceLink/', pretendToBeVisual: true });
global.window = dom.window; global.document = dom.window.document;
dom.window.addEventListener('error', e => console.error('WINDOW ERROR during event handler:', e.error?.stack || e.message));
global.localStorage = dom.window.localStorage;
global.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
global.L = { map: () => ({ setView() { return this; }, invalidateSize() {}, on() {}, removeLayer() {} }), tileLayer: () => ({ addTo() { return this; }, on() { return this; } }), circle: () => ({ addTo() { return this; }, setRadius() {} }) };
global.location = { host: 'example.github.io', pathname: '/DeviceLink/' };
global.alert = () => {};

const sentJson = []; // every JSON message actually sent over the (fake) DataChannel
const sentBin = [];
class FakeDC {
  constructor() { this.readyState = 'connecting'; }
  send(data) { if (typeof data === 'string') sentJson.push(JSON.parse(data)); else sentBin.push(data); }
  close() { this.readyState = 'closed'; }
}
class FakePC {
  constructor() { this.iceGatheringState = 'complete'; this.connectionState = 'new'; this.ontrack = null; }
  createDataChannel() { return new FakeDC(); }
  async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' }; }
  async setLocalDescription(d) { this.localDescription = d; }
  addEventListener() {} removeEventListener() {}
  close() {}
}
global.RTCPeerConnection = FakePC;
const T_CONNECT = 1, T_CONNACK = 0x20;
class FakeWS {
  constructor() { setTimeout(() => this._ack(), 0); }
  send(bytes) { if ((bytes[0] >> 4) === T_CONNECT) this._ack(); }
  _ack() { if (this._acked) return; this._acked = true; this.onmessage?.({ data: new Uint8Array([T_CONNACK, 2, 0, 0]).buffer }); }
  close() { this.onclose?.(); }
}
global.WebSocket = FakeWS;

const C = await import('../web/js/crypto.js');
const S = await import('../web/js/session.js?v=7');
const E = await import('../web/js/extra.js?v=7');

const device = { id: 'dev-extra-1', name: 'Phone 1', key: await C.newKey(), phonePk: C.pubRaw(await C.newKey()) };
S.watch(device, [], () => {});
await new Promise(r => setTimeout(r, 600));
const s = S.get(device.id);
s.dc.readyState = 'open'; s.dc.onopen();
ok(s.state === 'online', 'test session reached online (prerequisite for the rest of this file)');

// ---------------- Chat ----------------
const chatTabEmpty = E.chatPanel(device, true);
ok(chatTabEmpty.textContent.includes('No messages yet'), 'chat starts empty');
const sendBtn = [...chatTabEmpty.querySelectorAll('button')].find(b => b.textContent === 'Send');
ok(sendBtn.disabled === false, 'chat Send button is not disabled while online (disabled-null regression check)');
document.body.append(chatTabEmpty); // input lookup uses document.getElementById, needs real attachment
document.getElementById('chat-in-' + device.id).value = 'hello phone';
sendBtn.click();
ok(sentJson.some(m => m.t === 'chat' && m.text === 'hello phone'), 'clicking Send actually sends a chat message over the DataChannel');
const chatTabAfter = E.chatPanel(device, true);
ok(chatTabAfter.textContent.includes('hello phone'), 'sent message appears in the chat log');
E.onChatMessage(device, { id: 'abc', text: 'hi site', ts: Date.now() });
ok(sentJson.some(m => m.t === 'chat-ack' && m.id === 'abc'), 'an incoming chat message is acknowledged automatically');
ok(E.chatPanel(device, true).textContent.includes('hi site'), 'an incoming chat message appears in the log');

// ---------------- Files ----------------
E.onFileMeta(device, { id: 'f1', name: 'photo.jpg', size: 3, mime: 'image/jpeg' });
E.onFileChunk(device, new Uint8Array([1, 2, 3]).buffer);
E.onFileDone(device);
ok(E.filesPanel(device, true).textContent.includes('photo.jpg'), 'a fully received file appears in the file history');
ok(E.filesPanel(device, true).textContent.includes('received'), 'file history records the direction (received)');

// ---------------- SOS ----------------
E.onSos(device, { lat: 1.23, lng: 4.56, message: 'Help needed', ts: Date.now() });
ok(E.sosPanel(device).textContent.includes('Help needed'), 'an incoming SOS alert is shown');

// ---------------- Geofence ----------------
const emptyGeof = E.geofencePanel(device, true);
ok(emptyGeof.textContent.includes('No geofences yet'), 'geofence list starts empty');

// ---------------- Lost mode ----------------
const lmOff = E.lostModePanel(device, true, false);
ok(lmOff.querySelector('button').textContent === 'Enable lost mode', 'lost mode panel shows Enable when off');
const lmOn = E.lostModePanel(device, true, true);
ok(lmOn.textContent.includes('is ON'), 'lost mode panel shows ON state when enabled');
[...lmOn.querySelectorAll('button')].find(b => b.textContent.includes('Disable'))?.click();
ok(sentJson.some(m => m.t === 'lost-mode-disable'), 'Disable lost mode actually sends the disable message');

S.unwatch(device.id);
S.stopRelay();
process.exit(fail ? 1 : 0);
