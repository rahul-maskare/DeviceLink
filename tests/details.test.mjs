// Real-DOM test (jsdom) of the Part 2/3/4 UI module: proves the disabled-button bug is actually
// fixed, and that incoming phone messages update what gets rendered.
import { JSDOM } from 'jsdom';
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.github.io/DeviceLink/', pretendToBeVisual: true });
global.window = dom.window; global.document = dom.window.document;
global.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
global.localStorage = dom.window.localStorage;
global.L = {
  map: () => ({ setView() { return this; }, invalidateSize() {} }),
  tileLayer: () => ({ addTo() { return this; }, on() { return this; } }),
  marker: () => ({ addTo() { return this; }, setLatLng() {} }),
};
global.RTCPeerConnection = class { createDataChannel() { return {}; } };
global.WebSocket = class { constructor() {} send() {} close() {} };
global.location = { host: 'example.github.io', pathname: '/DeviceLink/' };

const S = await import('../web/js/session.js');
const D = await import('../web/js/details.js');

const device = { id: 'dev-ui-1', name: 'Phone 1', key: null };

// --- the actual bug: a disabled:null attribute must NOT disable the button ---
const notifyTabOnline = D.tabContent(device, true, 'notify'); // canSend = true (device is online)
const sendBtn = [...notifyTabOnline.querySelectorAll('button')].find(b => b.textContent === 'Send');
ok(sendBtn && sendBtn.disabled === false, 'Send button is NOT disabled when the device is online (regression check)');

const notifyTabOffline = D.tabContent(device, false, 'notify'); // canSend = false (device offline)
const sendBtnOff = [...notifyTabOffline.querySelectorAll('button')].find(b => b.textContent === 'Send');
ok(sendBtnOff && sendBtnOff.disabled === true, 'Send button IS disabled when the device is offline');

// --- Part 2: a status message updates the rendered status tab ---
D.handleDeviceMessage(device, { t: 'status', battery: 73, charging: true, network: 'wifi', wifiSsid: 'HomeNet', storageFreeGB: 20, storageTotalGB: 64, model: 'Pixel 8', android: '15', perms: { camera: true, location: false, mic: true, notifications: true } });
const p2 = D.tabContent(device, true, 'status');
ok(p2.textContent.includes('73%'), 'battery percentage appears after a status message');
ok(p2.textContent.includes('HomeNet'), 'wifi SSID appears after a status message');
ok(p2.textContent.includes('Pixel 8'), 'device model appears after a status message');
ok([...p2.querySelectorAll('.permpill.ok')].some(e => e.textContent.includes('Camera')), 'camera permission shows as granted (✓)');
ok([...p2.querySelectorAll('.permpill.no')].some(e => e.textContent.includes('Location')), 'location permission shows as NOT granted (✗)');

// --- Part 3: notification history is recorded and rendered ---
D.logEvent(device.id, 'notify-sent', { title: 'Hello', body: 'test', importance: 'normal' });
const p3 = D.tabContent(device, true, 'activity');
ok(p3.textContent.includes('Hello'), 'sent notification appears in the activity log');

// --- Part 4: track flow renders the right state at each stage ---
D.handleDeviceMessage(device, { t: 'track-approved' });
const pTrackWaiting = D.tabContent(device, true, 'location');
ok(pTrackWaiting.textContent.includes('Waiting for the first location fix'), 'approved-but-no-fix-yet state renders correctly');
D.handleDeviceMessage(device, { t: 'location', lat: 51.5074, lng: -0.1278, accuracy: 12, ts: Date.now() });
const pTrackFixed = D.tabContent(device, true, 'location');
ok(pTrackFixed.textContent.includes('51.50740') || pTrackFixed.textContent.includes('51.5074'), 'a real location fix renders coordinates: ' + pTrackFixed.querySelector('.row')?.textContent);
D.handleDeviceMessage(device, { t: 'track-stopped', reason: 'user' });
const pTrackStopped = D.tabContent(device, true, 'location');
ok(pTrackStopped.textContent.includes('Track location'), 'after stopping, the location tab returns to the initial "Track location" button');

// --- popup open/close/tab state management (new in the popup-based UI) ---
ok(D.currentDeviceId() === null, 'no device popup is open initially');
D.openFor(device.id);
ok(D.currentDeviceId() === device.id, 'openFor() tracks which device the popup is showing');
ok(D.getTab() === 'status', 'opening the popup defaults to the Status tab');
D.setTab('ring');
ok(D.getTab() === 'ring', 'setTab() switches the active tab');
D.close();
ok(D.currentDeviceId() === null, 'close() clears the open device');

process.exit(fail ? 1 : 0);
