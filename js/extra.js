// Geofence, Chat, File transfer, SOS, Lost Mode — Priority 7-10 of the spec, built peer-to-peer
// over the already-connected, encrypted DataChannel (see session.js), with local persistence.
// No backend: this is the serverless adaptation agreed on for these five features.
import * as S from './session.js?v=7';

const $ = s => document.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'class') e.className = v; else e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c) e.append(c);
  return e;
};
const uid = () => crypto.randomUUID();
const fmtTime = ts => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// ---- persistence (per device, capped) ----
function store(key, deviceId, fallback) { try { return (JSON.parse(localStorage.getItem(key)) || {})[deviceId] ?? fallback; } catch { return fallback; } }
function saveInto(key, deviceId, value) {
  let all = {}; try { all = JSON.parse(localStorage.getItem(key)) || {}; } catch {}
  all[deviceId] = value;
  try { localStorage.setItem(key, JSON.stringify(all)); } catch {}
}

let onChange = () => {};
export function onExtraChange(fn) { onChange = fn; }

// ===========================================================================
// GEOFENCE (Priority 7) — drawn on the existing Leaflet map
// ===========================================================================
const GKEY = 'dl.geofences';
export function geofencesFor(deviceId) { return store(GKEY, deviceId, []); }
function saveGeofences(deviceId, list) { saveInto(GKEY, deviceId, list); S.sendTo(deviceId, { t: 'geofence-set', geofences: list }); onChange(deviceId); }

let geoMap = null, geoLayers = new Map(), geoDraft = null;
export function geofencePanel(device, isOnline) {
  const list = geofencesFor(device.id);
  const box = h('div', { class: 'subsection' },
    h('h4', {}, 'Geofences'),
    h('p', { class: 'muted' }, 'Click the map to place a circle, set its radius, then Save. Monitoring runs on the phone while it is connected — not a true always-on OS geofence.'),
    h('div', { id: 'geofmap-' + device.id, class: 'leafmap' }),
  );
  if (geoDraft) box.append(
    h('div', { class: 'row' },
      h('span', { class: 'muted' }, 'Radius:'),
      h('input', { type: 'range', min: '50', max: '2000', step: '50', value: String(geoDraft.radiusM), oninput: e => { geoDraft.radiusM = +e.target.value; updateDraftCircle(); $('#geofRadiusVal').textContent = geoDraft.radiusM + 'm'; } }),
      h('span', { id: 'geofRadiusVal' }, geoDraft.radiusM + 'm')),
    h('input', { id: 'geofName', placeholder: 'Name (e.g. Home)', value: geoDraft.name || '' }),
    h('div', { class: 'row' },
      h('label', {}, h('input', { type: 'checkbox', checked: geoDraft.alertEnter ? 'checked' : null, onchange: e => geoDraft.alertEnter = e.target.checked }), ' Alert on enter'),
      h('label', {}, h('input', { type: 'checkbox', checked: geoDraft.alertExit ? 'checked' : null, onchange: e => geoDraft.alertExit = e.target.checked }), ' Alert on exit')),
    h('div', { class: 'actions' },
      h('button', { class: 'primary', onclick: () => {
        geoDraft.name = $('#geofName')?.value?.trim() || 'Geofence ' + (list.length + 1);
        saveGeofences(device.id, [...list, { id: uid(), ...geoDraft }]);
        geoDraft = null;
      } }, 'Save geofence'),
      h('button', { onclick: () => { geoDraft = null; onChange(device.id); } }, 'Cancel'))
  );
  box.append(h('ul', { class: 'hist' }, ...(list.length ? list.map(g => h('li', {},
    h('span', {}, `${g.name} — ${g.radiusM}m — ${[g.alertEnter && 'enter', g.alertExit && 'exit'].filter(Boolean).join('/') || 'no alerts'}`),
    h('button', { onclick: () => saveGeofences(device.id, list.filter(x => x.id !== g.id)) }, 'Delete')
  )) : [h('li', { class: 'muted' }, 'No geofences yet.')])));
  queueMicrotask(() => renderGeofMap(device, 'geofmap-' + device.id, list));
  return box;
}
function updateDraftCircle() { if (geoMap && geoDraft) { const c = geoLayers.get('__draft'); if (c) c.setRadius(geoDraft.radiusM); } }
function renderGeofMap(device, elId, list) {
  const el = document.getElementById(elId); if (!el || typeof L === 'undefined') return;
  if (!geoMap || geoMap._container !== el) {
    geoMap = L.map(el).setView([list[0]?.lat || 0, list[0]?.lng || 0], list.length ? 13 : 2);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(geoMap);
    geoMap.on('click', e => {
      geoDraft = { lat: e.latlng.lat, lng: e.latlng.lng, radiusM: 200, alertEnter: true, alertExit: true, name: '' };
      onChange(device.id);
    });
  }
  geoLayers.forEach((layer, k) => { if (k !== '__draft') geoMap.removeLayer(layer); });
  list.forEach(g => geoLayers.set(g.id, L.circle([g.lat, g.lng], { radius: g.radiusM, color: '#3fb6cf' }).addTo(geoMap)));
  if (geoDraft) {
    const existing = geoLayers.get('__draft'); if (existing) geoMap.removeLayer(existing);
    geoLayers.set('__draft', L.circle([geoDraft.lat, geoDraft.lng], { radius: geoDraft.radiusM, color: '#e9b44c', dashArray: '4' }).addTo(geoMap));
  }
  setTimeout(() => geoMap.invalidateSize(), 50);
}
export function destroyGeofMap() { if (geoMap) { geoMap.remove(); geoMap = null; geoLayers.clear(); } }
export function onGeofenceEvent(device, m) {
  const list = geofencesFor(device.id);
  const g = list.find(x => x.id === m.id);
  saveInto('dl.geoflog', device.id, [{ ts: Date.now(), name: g?.name || m.id, type: m.type }, ...store('dl.geoflog', device.id, [])].slice(0, 100));
  onChange(device.id);
}

// ===========================================================================
// CHAT (Priority 8)
// ===========================================================================
const CKEY = 'dl.chat';
function chatFor(id) { return store(CKEY, id, []); }
function appendChat(id, msg) { const list = [...chatFor(id), msg].slice(-300); saveInto(CKEY, id, list); return list; }
export function onChatMessage(device, m) {
  appendChat(device.id, { id: m.id, from: 'phone', text: m.text, ts: m.ts || Date.now(), delivered: true });
  S.sendTo(device.id, { t: 'chat-ack', id: m.id });
  onChange(device.id);
}
export function onChatAck(device, m) {
  const list = chatFor(device.id).map(x => x.id === m.id ? { ...x, delivered: true } : x);
  saveInto(CKEY, device.id, list); onChange(device.id);
}
export function chatPanel(device, isOnline) {
  const list = chatFor(device.id);
  const inputId = 'chat-in-' + device.id;
  const box = h('div', { class: 'subsection' }, h('h4', {}, 'Chat'));
  box.append(h('ul', { class: 'hist chatlog' }, ...(list.length ? list.map(m => h('li', { class: m.from === 'site' ? 'me' : 'them' },
    h('span', {}, m.text), h('span', { class: 'muted' }, ' ' + fmtTime(m.ts) + (m.from === 'site' ? (m.delivered ? ' ✓✓' : ' ✓') : ''))
  )) : [h('li', { class: 'muted' }, 'No messages yet.')])));
  box.append(h('div', { class: 'row' },
    h('input', { id: inputId, placeholder: 'Message', class: 'grow', onkeydown: e => { if (e.key === 'Enter') sendChat(device, inputId); } }),
    h('button', { class: 'primary', disabled: isOnline ? null : 'disabled', onclick: () => sendChat(device, inputId) }, 'Send')));
  return box;
}
function sendChat(device, inputId) {
  const el = document.getElementById(inputId); const text = el.value.trim(); if (!text) return;
  const id = uid(), ts = Date.now();
  const ok = S.sendTo(device.id, { t: 'chat', id, text, ts });
  if (ok) { appendChat(device.id, { id, from: 'site', text, ts, delivered: false }); el.value = ''; onChange(device.id); }
}

// ===========================================================================
// FILE TRANSFER (Priority 9) — chunked over the DataChannel, ordered+reliable
// ===========================================================================
const CHUNK = 16 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024; // 64MB cap — DataChannel transfer has no resume; keep it bounded
const incoming = new Map(); // deviceId -> { meta, chunks: [], received }
const transfers = new Map(); // deviceId -> { name, sent, total, direction }
export function filesPanel(device, isOnline) {
  const inputId = 'file-in-' + device.id;
  const t = transfers.get(device.id);
  const box = h('div', { class: 'subsection' }, h('h4', {}, 'Send a file'));
  box.append(h('input', { id: inputId, type: 'file', disabled: isOnline ? null : 'disabled' }));
  box.append(h('button', { disabled: isOnline ? null : 'disabled', onclick: () => {
    const f = document.getElementById(inputId).files[0]; if (f) startSend(device, f);
  } }, 'Send file'));
  if (t) box.append(h('div', { class: 'muted' }, `${t.direction === 'send' ? 'Sending' : 'Receiving'} ${t.name}: ${Math.round(100 * t.sent / t.total)}%`));
  box.append(h('ul', { class: 'hist' }, ...fileHistory(device.id).map(f => h('li', {}, fmtTime(f.ts) + ' — ' + f.direction + ' "' + f.name + '" (' + Math.round(f.size / 1024) + 'KB) ' + f.status))));
  return box;
}
function fileHistory(id) { return store('dl.files', id, []); }
function logFile(id, entry) { saveInto('dl.files', id, [entry, ...fileHistory(id)].slice(0, 50)); }

async function startSend(device, file) {
  if (file.size > MAX_FILE_BYTES) { alert('File is larger than the 64MB limit for this connection.'); return; }
  const id = uid();
  S.sendTo(device.id, { t: 'file-meta', id, name: file.name, size: file.size, mime: file.type || 'application/octet-stream' });
  transfers.set(device.id, { name: file.name, sent: 0, total: file.size, direction: 'send' });
  onChange(device.id);
  const buf = await file.arrayBuffer();
  for (let off = 0; off < buf.byteLength; off += CHUNK) {
    if (!S.sendBinary(device.id, buf.slice(off, off + CHUNK))) { logFile(device.id, { ts: Date.now(), name: file.name, size: file.size, direction: 'sent', status: 'failed (disconnected)' }); transfers.delete(device.id); onChange(device.id); return; }
    transfers.get(device.id).sent = Math.min(off + CHUNK, buf.byteLength);
    onChange(device.id);
    await new Promise(r => setTimeout(r, 0)); // yield so the UI can repaint during a big transfer
  }
  S.sendTo(device.id, { t: 'file-done', id });
  logFile(device.id, { ts: Date.now(), name: file.name, size: file.size, direction: 'sent', status: 'complete' });
  transfers.delete(device.id); onChange(device.id);
}
export function onFileMeta(device, m) {
  incoming.set(device.id, { meta: m, chunks: [], received: 0 });
  transfers.set(device.id, { name: m.name, sent: 0, total: m.size, direction: 'recv' });
  onChange(device.id);
}
export function onFileChunk(device, buf) {
  const inc = incoming.get(device.id); if (!inc) return;
  inc.chunks.push(buf); inc.received += buf.byteLength;
  const t = transfers.get(device.id); if (t) t.sent = inc.received;
  onChange(device.id);
}
export function onFileDone(device) {
  const inc = incoming.get(device.id); if (!inc) return;
  const blob = new Blob(inc.chunks, { type: inc.meta.mime });
  const url = URL.createObjectURL(blob);
  logFile(device.id, { ts: Date.now(), name: inc.meta.name, size: inc.meta.size, direction: 'received', status: 'complete', url });
  incoming.delete(device.id); transfers.delete(device.id); onChange(device.id);
}

// ===========================================================================
// SOS (Priority 10) — the phone sends this; the website just displays it
// ===========================================================================
export function onSos(device, m) {
  saveInto('dl.sos', device.id, [{ ts: m.ts || Date.now(), lat: m.lat, lng: m.lng, accuracy: m.accuracy, message: m.message }, ...store('dl.sos', device.id, [])].slice(0, 50));
  onChange(device.id);
}
export function sosPanel(device) {
  const list = store('dl.sos', device.id, []);
  return h('div', { class: 'subsection' }, h('h4', {}, 'SOS alerts'),
    h('ul', { class: 'hist' }, ...(list.length ? list.map(s => h('li', { class: 'err-text' },
      fmtTime(s.ts) + ' — ' + (s.message || 'SOS triggered') + (s.lat != null ? ` (${s.lat.toFixed(4)}, ${s.lng.toFixed(4)})` : '')
    )) : [h('li', { class: 'muted' }, 'No SOS alerts.')])));
}

// ===========================================================================
// LOST MODE (Priority 5/7) — site enables/disables it, phone shows it
// ===========================================================================
export function lostModePanel(device, isOnline, enabled) {
  const titleId = 'lm-title-' + device.id, msgId = 'lm-msg-' + device.id, phoneId = 'lm-phone-' + device.id;
  const box = h('div', { class: 'subsection' }, h('h4', {}, 'Lost mode'));
  if (enabled) {
    box.append(h('p', {}, '🔒 Lost mode is ON for this phone.'),
      h('button', { class: 'danger', disabled: isOnline ? null : 'disabled', onclick: () => S.sendTo(device.id, { t: 'lost-mode-disable' }) }, 'Disable lost mode'));
  } else {
    box.append(
      h('input', { id: titleId, placeholder: 'Headline (e.g. This phone is lost)' }),
      h('textarea', { id: msgId, rows: '2', placeholder: 'Message shown on the phone' }),
      h('input', { id: phoneId, placeholder: 'Contact phone number', type: 'tel' }),
      h('button', { class: 'primary', disabled: isOnline ? null : 'disabled', onclick: () => {
        S.sendTo(device.id, { t: 'lost-mode-enable', title: document.getElementById(titleId).value || 'This phone is lost', message: document.getElementById(msgId).value, phone: document.getElementById(phoneId).value });
      } }, 'Enable lost mode'));
  }
  return box;
}
