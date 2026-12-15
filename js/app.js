import * as C from './crypto.js?v=7';
import * as S from './session.js?v=7';
import * as D from './details.js?v=7';
import * as Extra from './extra.js?v=7';

const $ = s => document.querySelector(s);
const K = { dev: 'dl.devices', set: 'dl.settings', n: 'dl.counter' };
const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { toast('Could not save: browser storage is blocked.'); } };

let devices = read(K.dev, []);
let settings = { theme: matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark', stun: S.DEFAULT_STUN, ...read(K.set, {}) };
let query = '', pairing = null, offerCode = '';
const lastSave = new Map();
const save = () => write(K.dev, devices);
const saveSettings = () => write(K.set, settings);

function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'class') e.className = v; else e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c) e.append(c);
  return e;
}
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 3500); }
function ago(t) {
  if (!t) return 'never';
  const s = Math.max(0, (Date.now() - t) / 1000 | 0);
  if (s < 10) return 'just now'; if (s < 60) return s + ' s ago';
  const m = s / 60 | 0; if (m < 60) return m + ' min ago';
  const hr = m / 60 | 0; if (hr < 24) return hr + ' h ago';
  const d = new Date(t); return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// ---------- theme / navigation ----------
function applyTheme() { document.documentElement.dataset.theme = settings.theme; }
$('#themeBtn').onclick = () => { settings.theme = settings.theme === 'dark' ? 'light' : 'dark'; applyTheme(); saveSettings(); };
document.querySelectorAll('.nav').forEach(b => b.onclick = () => {
  document.querySelectorAll('.nav').forEach(x => x.classList.toggle('active', x === b));
  for (const v of ['devices', 'features', 'settings']) $('#view-' + v).hidden = v !== b.dataset.view;
  $('#sidebar').classList.remove('open');
});
$('#menuBtn').onclick = () => $('#sidebar').classList.toggle('open');
$('#search').oninput = e => { query = e.target.value; render(); };

// ---------- device list ----------
const nextRetry = new Map(); // deviceId -> epoch ms of the next scheduled attempt
function status(d) {
  const s = S.get(d.id);
  if (s?.state === 'online') return 'online';
  if (s?.state === 'pairing') return d.phonePk ? 'connecting' : 'pairing';
  if (d.phonePk && nextRetry.get(d.id) > Date.now()) return 'retrying';
  return d.revoked ? 'revoked' : 'offline';
}
function render() {
  const grid = $('#grid'); grid.replaceChildren();
  const q = query.trim().toLowerCase();
  const list = devices.filter(d => !q || [d.name, d.model, d.android].join(' ').toLowerCase().includes(q));
  $('#empty').textContent = !devices.length ? 'No devices yet. Choose “Add device” to pair a phone.' : !list.length ? 'No device matches your search.' : '';
  for (const d of list) {
    const st = status(d);
    const label = { online: 'Online', offline: 'Offline', pairing: 'Pairing', connecting: 'Connecting…', retrying: 'Retrying soon…', revoked: 'Access revoked' }[st];
    const info = [d.model, d.android && 'Android ' + d.android].filter(Boolean).join(', ') || 'Not connected yet';
    const card = h('article', { class: 'card' },
      h('div', { class: 'row' }, h('div', { class: 'avatar' }, '📱'),
        h('div', { class: 'grow' }, h('h3', {}, d.name), h('div', { class: 'muted' }, info)),
        h('span', { class: 'badge ' + st }, label)),
      h('div', { class: 'muted' }, 'Last seen: ' + (st === 'online' ? 'now' : ago(d.lastSeen))),
      (st === 'connecting' || st === 'retrying') && S.relayStatus().lastError
        ? h('div', { class: 'muted err-text' }, 'Relay: ' + S.relayStatus().lastError)
        : null,
      h('div', { class: 'actions' },
        st === 'online' ? h('button', { onclick: () => S.disconnect(d.id) }, 'Disconnect')
          : d.phonePk ? h('button', { onclick: async () => {
              toast('Reconnecting ' + d.name + '…');
              const r = await S.forceReconnect(d, settings.stun, onEvt);
              if (r?.already) toast(d.name + ' is already online');
              else if (r?.error) toast('Could not reconnect: ' + r.error);
            } }, 'Force reconnect now')
          : h('button', { class: 'primary', onclick: () => openPair(d) }, 'Pair'),
        h('button', { onclick: () => rename(d) }, 'Rename'),
        h('button', { class: 'danger', onclick: () => remove(d) }, 'Remove'),
        d.phonePk ? h('button', { onclick: () => openDetails(d) }, 'Details') : null));
    grid.append(card);
  }
}
async function addDevice() {
  const n = read(K.n, 0) + 1; write(K.n, n);
  const d = { id: crypto.randomUUID(), name: 'Phone ' + n, key: await C.newKey(), phonePk: null, model: null, android: null, lastSeen: null, revoked: false, createdAt: Date.now() };
  devices.push(d); save(); render(); openPair(d);
}
function rename(d) {
  const n = prompt('Device name', d.name);
  if (n && n.trim()) { d.name = n.trim().slice(0, 40); save(); render(); }
}
function remove(d) {
  if (!confirm('Remove ' + d.name + '? This deletes its key from this browser. Also use “Revoke access” in the phone app to remove the pairing there.')) return;
  S.unwatch(d.id); S.disconnect(d.id); devices = devices.filter(x => x.id !== d.id); save(); render();
}
$('#addBtn').onclick = addDevice;

// ---------- session events ----------
function onEvt(id, type, data) {
  const d = devices.find(x => x.id === id); if (!d) return;
  if (type === 'state') {
    if (data.state === 'online') {
      if (!d.phonePk && data.phonePk) d.phonePk = data.phonePk;
      d.revoked = false; d.lastSeen = Date.now(); save();
      if (pairing?.id === id) setStatus('Connected. The phone is online.', 'ok');
      toast(d.name + ' is online');
      D.onConnectionEvent(id, 'online', {});
    } else if (data.state === 'offline') {
      if (data.lastRx) { d.lastSeen = data.lastRx; save(); }
      if (data.wasOnline) { toast(d.name + ' is offline: ' + data.reason); D.onConnectionEvent(id, 'offline', { reason: data.reason }); }
      else if (pairing?.id === id && data.reason === 'connect-timeout')
        setStatus('Could not connect. Use the same Wi-Fi, or add a STUN server in Settings, then try again.', 'err');
      D.destroyMap(id);
    }
    render();
  } else if (type === 'hello') { d.model = m(data.model) || d.model; d.android = m(data.android) || d.android; save(); render(); }
  else if (type === 'revoked') { d.revoked = true; d.phonePk = null; save(); D.onConnectionEvent(id, 'revoked', {}); render(); }
  else if (type === 'rx') { if (Date.now() - (lastSave.get(id) || 0) > 5000) { lastSave.set(id, Date.now()); d.lastSeen = Date.now(); save(); } }
  else if (type === 'code-paired') { if (pairing?.id === id) { $('#sasCode').textContent = data.sas; $('#sas').hidden = false; setStatus('Phone entered the code and approved. Connecting…'); } }
  else if (type === 'retry') { nextRetry.set(id, Date.now() + data.inMs); render(); setTimeout(render, data.inMs + 300); }
  else if (type === 'msg') D.handleDeviceMessage(d, data);
}
const m = v => typeof v === 'string' ? v.slice(0, 60) : null;

// ---------- pairing dialog ----------
function setStatus(t, cls = '') { const e = $('#pairStatus'); e.textContent = t; e.className = 'status ' + cls; }
function drawQr(canvas, text) {
  const q = qrcode(0, 'L'); q.addData(text, 'Byte'); q.make();
  const n = q.getModuleCount(), mg = 4, px = Math.max(3, Math.min(8, Math.floor(600 / (n + 2 * mg))));
  canvas.width = canvas.height = (n + 2 * mg) * px;
  const c = canvas.getContext('2d'); c.fillStyle = '#fff'; c.fillRect(0, 0, canvas.width, canvas.height); c.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (q.isDark(r, k)) c.fillRect((k + mg) * px, (r + mg) * px, px, px);
}
async function openPair(d) {
  pairing = d; offerCode = '';
  $('#pairTitle').textContent = (d.phonePk ? 'Reconnect ' : 'Pair ') + d.name;
  $('#answerText').value = ''; $('#sas').hidden = true; setStatus('');
  $('#offerState').textContent = 'Creating a secure offer…';
  $('#offerQr').getContext('2d').clearRect(0, 0, 999, 999);
  $('#siteFp').textContent = await C.fp(C.pubRaw(d.key));
  if (!$('#pairDlg').open) $('#pairDlg').showModal();
  try {
    const code = await S.startPairing(d, settings.stun, onEvt);
    if (pairing?.id !== d.id) return;
    offerCode = code; drawQr($('#offerQr'), code);
    $('#offerState').textContent = 'Valid for 10 minutes. Keep this window open until the phone shows its answer.';
    $('#pairCode').textContent = 'Generating…'; $('#pairCodeErr').hidden = true;
    S.publishPairingCode(d, code).then(c => { if (pairing?.id === d.id) $('#pairCode').textContent = c.slice(0, 3) + ' ' + c.slice(3); })
      .catch(e => { if (pairing?.id === d.id) { $('#pairCode').textContent = 'Unavailable'; $('#pairCodeErr').hidden = false; $('#pairCodeErr').textContent = (e.message || 'Could not reach the relay') + ' — use the QR or “Copy full offer text” instead.'; } });
  } catch (e) { if (e.message !== 'Cancelled') { $('#offerState').textContent = ''; setStatus('Could not create the offer: ' + e.message, 'err'); } }
  render();
}
async function connect() {
  if (!pairing) return;
  try {
    setStatus('Checking the answer…');
    const r = await S.acceptAnswer(pairing, $('#answerText').value);
    $('#sasCode').textContent = r.sas; $('#sas').hidden = false;
    setStatus('Connecting. Keep the phone app open.');
  } catch (e) { setStatus(e.message, 'err'); }
}
$('#connectBtn').onclick = connect;
$('#copyOffer').onclick = async () => { try { await navigator.clipboard.writeText(offerCode); toast('Offer code copied'); } catch { toast('Copy failed'); } };
$('#pairClose').onclick = () => $('#pairDlg').close();
$('#pairDlg').addEventListener('close', () => {
  stopScan();
  if (pairing) { if (pairing.phonePk) { S.watch(pairing, settings.stun, onEvt); S.onBinary(pairing.id, buf => Extra.onFileChunk(pairing, buf)); } else S.cancel(pairing.id); }
  pairing = null; render();
});

let scanStream = null, raf = 0;
function stopScan() {
  cancelAnimationFrame(raf); scanStream?.getTracks().forEach(t => t.stop()); scanStream = null;
  const v = $('#scanVideo'); v.srcObject = null; v.hidden = true; $('#scanBtn').textContent = 'Scan answer QR with camera';
}
$('#scanBtn').onclick = async () => {
  if (scanStream) return stopScan();
  try { scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }); }
  catch (e) { return setStatus('Camera not available (' + e.name + '). Paste the answer code instead.', 'err'); }
  const v = $('#scanVideo'); v.srcObject = scanStream; v.hidden = false; await v.play();
  $('#scanBtn').textContent = 'Stop camera';
  const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
  const tick = () => {
    if (!scanStream) return;
    if (v.readyState >= 2 && v.videoWidth) {
      const k = Math.min(1, 1280 / v.videoWidth); cv.width = v.videoWidth * k | 0; cv.height = v.videoHeight * k | 0;
      cx.drawImage(v, 0, 0, cv.width, cv.height);
      const im = cx.getImageData(0, 0, cv.width, cv.height), r = jsQR(im.data, im.width, im.height);
      if (r && r.data.startsWith('DL1.')) { $('#answerText').value = r.data; stopScan(); connect(); return; }
    }
    raf = requestAnimationFrame(tick);
  };
  tick();
};

// ---------- features / settings ----------
const FEATURES = [
  ['Pairing with signed QR codes, per-device keys', 1], ['Peer-to-peer encrypted DataChannel', 1],
  ['Automatic reconnect via free relay, no scan after first pairing', 1],
  ['Typed short code as an alternative to scanning the QR', 1],
  ['Timeout + retry so a connection never hangs on "Connecting" forever', 1],
  ['Force reconnect now (cleans up stale attempts, no duplicates)', 1],
  ['Part 2: battery, network, storage, device info, permissions, activity log', 1],
  ['Part 3: send notifications + delivery status, ring at max volume', 1],
  ['Part 4: on-demand live location with approval, map, Stop', 1],
  ['6-digit numeric pairing codes (short expiry, single-use)', 1],
  ['Part 5: live camera (front/back, visible on phone, consent every time)', 1],
  ['Part 6: live audio (visible indicator, consent every time)', 1],
  ['Geofence (circle zones, enter/exit alerts, offline event queue)', 1],
  ['Chat (two-way, delivery ticks, persisted history)', 1],
  ['File transfer (chunked over DataChannel, 64MB cap, no resume)', 1],
  ['SOS (direct SMS to configured contacts + alert to connected site)', 1],
  ['Lost Mode (lock-screen-visible message; does not defeat the OS PIN)', 1],
  ['Device cards, search, rename, remove', 1], ['Online/offline badge and last seen (local)', 1], ['Light and dark theme', 1],
  ['Battery, storage, permissions, activity log (Part 2)', 0], ['Notifications and Ring (Part 3)', 0], ['Live location (Part 4)', 0],
  ['Live camera (Part 5)', 0], ['Live audio (Part 6)', 0], ['Lost mode, geofence, chat, files, SOS and more (Part 7)', 0]
];
$('#featTable').append(...FEATURES.map(([t, ok]) => h('tr', {}, h('td', {}, t), h('td', {}, h('span', { class: 'tag ' + (ok ? 'impl' : 'todo') }, ok ? 'IMPLEMENTED' : 'NOT BUILT YET')))));
$('#stunText').value = settings.stun.join('\n');
$('#stunSave').onclick = () => {
  const lines = $('#stunText').value.split('\n').map(x => x.trim()).filter(Boolean);
  if (lines.some(l => !/^stuns?:/.test(l))) return toast('Each line must start with stun: or stuns:');
  settings.stun = lines; saveSettings(); toast(lines.length ? 'STUN list saved' : 'No STUN: same Wi-Fi only');
};
$('#stunReset').onclick = () => { settings.stun = [...S.DEFAULT_STUN]; $('#stunText').value = settings.stun.join('\n'); saveSettings(); };
$('#wipeBtn').onclick = () => {
  if (!confirm('Erase all devices, keys and settings stored in this browser?')) return;
  devices.forEach(d => S.disconnect(d.id)); localStorage.removeItem(K.dev); localStorage.removeItem(K.set); localStorage.removeItem(K.n); location.reload();
};

// ---------- app download link (latest GitHub release of this repo) ----------
(() => {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/), repo = location.pathname.split('/')[1];
  const url = settings.apkUrl || (m && repo ? `https://github.com/${m[1]}/${repo}/releases/latest` : 'https://github.com/');
  document.querySelectorAll('#apkLink,.apkInline').forEach(a => a.href = url);
})();

// ---------- auto-reconnect (relay) ----------
function syncWatchers() {
  for (const d of devices) {
    if (d.phonePk && !d.revoked) {
      S.watch(d, settings.stun, onEvt);
      S.onBinary(d.id, buf => Extra.onFileChunk(d, buf)); // register once: file chunks must never be dropped, tab open or not
    }
  }
}

D.onDetailsChange(() => { renderDetailsBody(); render(); });
Extra.onExtraChange(() => renderDetailsBody());

function currentOnline(id) { return S.get(id)?.state === 'online'; }
function renderDetailsBody() {
  const id = D.currentDeviceId(); if (!id) return;
  const d = devices.find(x => x.id === id); if (!d) return;
  document.querySelectorAll('#detailsDlg .tab').forEach(b => b.classList.toggle('active', b.dataset.tab === D.getTab()));
  const body = $('#detailsBody'); body.replaceChildren(D.tabContent(d, currentOnline(id), D.getTab()));
}
function openDetails(d) {
  D.openFor(d.id);
  $('#detailsTitle').textContent = d.name;
  renderDetailsBody();
  if (!$('#detailsDlg').open) $('#detailsDlg').showModal();
}
document.querySelectorAll('#detailsDlg .tab').forEach(b => b.onclick = () => { D.setTab(b.dataset.tab); renderDetailsBody(); });
$('#detailsClose').onclick = () => $('#detailsDlg').close();
$('#detailsDlg').addEventListener('close', () => { D.destroyMap(D.currentDeviceId()); D.destroyMedia(D.currentDeviceId()); Extra.destroyGeofMap(); D.close(); });
// live tabs (status/location) refresh on their own timer even with no new message, so "time ago" etc. stay current
setInterval(() => { if (D.currentDeviceId() && ['status', 'location'].includes(D.getTab())) renderDetailsBody(); }, 5000);

// ---------- boot ----------
applyTheme(); render();
syncWatchers();
setInterval(render, 30000);
setInterval(() => {
  const r = S.relayStatus();
  const el = $('#relayDiag');
  if (!el) return;
  el.textContent = r.alive ? 'Connected to ' + r.url : (r.lastError ? 'Not connected — ' + r.lastError + (r.url ? ' (trying ' + r.url + ' next)' : '') : 'Connecting…');
  el.style.color = r.alive ? 'var(--ok)' : (r.lastError ? 'var(--bad)' : 'var(--mute)');
}, 2000);
const missing = !window.isSecureContext || !crypto.subtle ? 'This page needs HTTPS (or localhost) for its crypto. Open it from github.io or a local server.'
  : typeof CompressionStream === 'undefined' || typeof RTCPeerConnection === 'undefined' ? 'This browser lacks WebRTC or CompressionStream. Use a current Chrome, Edge, Firefox or Safari.' : '';
if (missing) { const b = $('#banner'); b.textContent = missing; b.hidden = false; $('#addBtn').disabled = true; }
