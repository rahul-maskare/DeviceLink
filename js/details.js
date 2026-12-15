// Part 2 (status/info), Part 3 (notifications + ring), Part 4 (live location) — all driven by
// plain JSON messages over the already-connected DataChannel (see session.js sendTo()/'msg' events).
// Everything here is IMPLEMENTED and real: no placeholder buttons, no fake data.
import * as S from './session.js?v=7';
import * as Extra from './extra.js?v=7';

const $ = s => document.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue; // skip null/undefined — e.g. disabled: cond ? 'disabled' : null must NOT set the attribute
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'class') e.className = v; else e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c) e.append(c);
  return e;
};
const uid = () => crypto.randomUUID();
const fmtTime = ts => new Date(ts).toLocaleString([], { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' });
const fmtAgo = ts => { const s = Math.max(0, (Date.now() - ts) / 1000 | 0); if (s < 60) return s + 's ago'; const m = s / 60 | 0; if (m < 60) return m + 'm ago'; return (m / 60 | 0) + 'h ago'; };

// ---- per-device ephemeral live state (lost on refresh, which is correct: it's live telemetry) ----
const live = new Map(); // deviceId -> { status, tracking: {state, lat,lng,accuracy,ts}|null, ringing: bool }
function liveFor(id) { if (!live.has(id)) live.set(id, { status: null, tracking: null, ringing: false, camera: null, mic: null, lostMode: false }); return live.get(id); }

// ---- persisted, capped local history (Part 2: activity log + connection history; Part 3: notification history) ----
const HKEY = 'dl.history';
function allHistory() { try { return JSON.parse(localStorage.getItem(HKEY)) || {}; } catch { return {}; } }
function pushHistory(deviceId, entry) {
  const h = allHistory();
  const list = h[deviceId] || [];
  list.unshift({ ts: Date.now(), ...entry });
  h[deviceId] = list.slice(0, 150);
  try { localStorage.setItem(HKEY, JSON.stringify(h)); } catch {}
  return h[deviceId];
}
function historyFor(deviceId, kind) { const list = allHistory()[deviceId] || []; return kind ? list.filter(e => e.kind === kind) : list; }
export function logEvent(deviceId, kind, detail) { pushHistory(deviceId, { kind, detail }); }

let onChange = () => {};
export function onDetailsChange(fn) { onChange = fn; }

/** Called by app.js for every 'msg' event (any app-level payload the phone sent). */
export function handleDeviceMessage(device, m) {
  const live = liveFor(device.id);
  switch (m.t) {
    case 'renegotiate-offer':
      // The phone just added a camera/mic track and needs this side to answer — no signature
      // needed here (unlike initial pairing): this travels over the already-authenticated,
      // DTLS-encrypted DataChannel, which is itself the thing that was signature-verified at pairing.
      S.applyRenegotiationOffer(device.id, m.sdp)
        .then(sdp => S.sendTo(device.id, { t: 'renegotiate-answer', sdp }))
        .catch(() => {});
      return;
    case 'camera-started':
      live.camera = { active: true, facing: m.facing || 'back' };
      pushHistory(device.id, { kind: 'camera', detail: { state: 'started', facing: m.facing } });
      break;
    case 'camera-stopped':
      live.camera = null;
      pushHistory(device.id, { kind: 'camera', detail: { state: 'stopped', reason: m.reason } });
      break;
    case 'camera-denied':
      live.camera = { active: false, denied: true };
      pushHistory(device.id, { kind: 'camera', detail: { state: 'denied' } });
      break;
    case 'mic-started':
      live.mic = { active: true };
      pushHistory(device.id, { kind: 'mic', detail: { state: 'started' } });
      break;
    case 'mic-stopped':
      live.mic = null;
      pushHistory(device.id, { kind: 'mic', detail: { state: 'stopped', reason: m.reason } });
      break;
    case 'mic-denied':
      live.mic = { active: false, denied: true };
      pushHistory(device.id, { kind: 'mic', detail: { state: 'denied' } });
      break;
    case 'chat': Extra.onChatMessage(device, m); return;
    case 'chat-ack': Extra.onChatAck(device, m); return;
    case 'geofence-event':
      Extra.onGeofenceEvent(device, m);
      pushHistory(device.id, { kind: 'geofence', detail: { name: m.name, type: m.type } });
      return;
    case 'file-meta': Extra.onFileMeta(device, m); return;
    case 'file-done': Extra.onFileDone(device); return;
    case 'sos':
      Extra.onSos(device, m);
      pushHistory(device.id, { kind: 'sos', detail: { message: m.message } });
      return;
    case 'lost-mode-enabled':
      live.lostMode = true;
      pushHistory(device.id, { kind: 'lost-mode', detail: { state: 'enabled' } });
      break;
    case 'lost-mode-disabled':
      live.lostMode = false;
      pushHistory(device.id, { kind: 'lost-mode', detail: { state: 'disabled' } });
      break;
    case 'status':
      live.status = m;
      break;
    case 'notify-ack':
      pushHistory(device.id, { kind: 'notify-ack', detail: { id: m.id } });
      break;
    case 'ring-ack':
      live.ringing = true;
      break;
    case 'ring-stopped':
      live.ringing = false;
      pushHistory(device.id, { kind: 'ring-stopped', detail: { reason: m.reason || 'stopped' } });
      break;
    case 'track-approved':
      live.tracking = { state: 'active', lat: null, lng: null, accuracy: null, ts: Date.now() };
      pushHistory(device.id, { kind: 'track', detail: { state: 'approved' } });
      break;
    case 'track-denied':
      live.tracking = { state: 'denied' };
      pushHistory(device.id, { kind: 'track', detail: { state: 'denied' } });
      break;
    case 'location':
      if (live.tracking) live.tracking = { state: 'active', lat: m.lat, lng: m.lng, accuracy: m.accuracy, ts: m.ts || Date.now() };
      break;
    case 'track-stopped':
      if (live.tracking) pushHistory(device.id, { kind: 'track', detail: { state: 'stopped', reason: m.reason } });
      live.tracking = null;
      break;
    default: return;
  }
  onChange(device.id);
}

export function onConnectionEvent(deviceId, kind, detail) {
  pushHistory(deviceId, { kind, detail });
  if (kind === 'offline') { const live = liveFor(deviceId); live.status = null; live.tracking = null; live.ringing = false; }
  onChange(deviceId);
}

// ---------------------------------------------------------------------------
// Rendering: one expandable "Details" panel per device card.
// ---------------------------------------------------------------------------
const openPanels = new Set();
export function isOpen(id) { return openPanels.has(id); }
export function toggle(id) { openPanels.has(id) ? openPanels.delete(id) : openPanels.add(id); onChange(id); }

function permRow(label, ok) { return h('span', { class: 'permpill ' + (ok ? 'ok' : 'no') }, (ok ? '✓ ' : '✗ ') + label); }

function statusCard(device, live) {
  const s = live.status;
  if (!s) return h('p', { class: 'muted' }, 'No status received yet. Status updates arrive automatically every 30s while online.');
  const storagePct = s.storageTotalGB ? Math.round(100 * (1 - s.storageFreeGB / s.storageTotalGB)) : null;
  return h('div', { class: 'statusgrid' },
    h('div', {}, h('div', { class: 'muted' }, 'Battery'), h('div', { class: 'statval' }, s.battery + '%' + (s.charging ? ' ⚡' : ''))),
    h('div', {}, h('div', { class: 'muted' }, 'Network'), h('div', { class: 'statval' }, s.network + (s.wifiSsid ? ' · ' + s.wifiSsid : ''))),
    h('div', {}, h('div', { class: 'muted' }, 'Storage'), h('div', { class: 'statval' }, storagePct != null ? storagePct + '% used' : '—')),
    h('div', {}, h('div', { class: 'muted' }, 'Device'), h('div', { class: 'statval' }, (s.model || '—') + (s.android ? ' · Android ' + s.android : ''))),
    h('div', { class: 'perms' },
      h('div', { class: 'muted' }, 'Permissions (on the phone)'),
      permRow('Camera', !!s.perms?.camera), permRow('Location', !!s.perms?.location),
      permRow('Microphone', !!s.perms?.mic), permRow('Notifications', !!s.perms?.notifications))
  );
}

function historyList(deviceId) {
  const items = historyFor(deviceId).slice(0, 20);
  if (!items.length) return h('p', { class: 'muted' }, 'No activity yet.');
  const label = e => ({
    online: 'Connected', offline: 'Disconnected' + (e.detail?.reason ? ' — ' + e.detail.reason : ''),
    paired: 'Paired', revoked: 'Access revoked', 'notify-sent': 'Notification sent: “' + e.detail.title + '”',
    'notify-ack': 'Notification delivered', 'ring-sent': 'Ring requested', 'ring-stopped': 'Ring stopped (' + e.detail.reason + ')',
    track: 'Location tracking: ' + e.detail.state,
    camera: 'Camera ' + e.detail.state, mic: 'Microphone ' + e.detail.state,
    geofence: 'Geofence ' + e.detail.type + ': ' + e.detail.name,
    sos: '🚨 SOS: ' + (e.detail.message || 'triggered'),
    'lost-mode': 'Lost mode ' + e.detail.state,
  }[e.kind] || e.kind);
  return h('ul', { class: 'hist' }, ...items.map(e => h('li', {}, h('span', { class: 'muted' }, fmtTime(e.ts) + ' — '), label(e))));
}

function notifyPanel(device, canSend) {
  const titleId = 'nt-' + device.id, bodyId = 'nb-' + device.id, impId = 'ni-' + device.id;
  return h('div', { class: 'subsection' },
    h('h4', {}, 'Send a notification'),
    h('input', { id: titleId, placeholder: 'Title', maxlength: '60' }),
    h('textarea', { id: bodyId, rows: '2', placeholder: 'Message' }),
    h('div', { class: 'row' },
      h('select', { id: impId }, h('option', { value: 'normal' }, 'Normal'), h('option', { value: 'important' }, 'Important')),
      h('button', {
        class: 'primary', disabled: canSend ? null : 'disabled', onclick: () => {
          const title = document.getElementById(titleId).value.trim(), body = document.getElementById(bodyId).value.trim();
          if (!title && !body) return;
          const id = uid(), importance = document.getElementById(impId).value;
          const ok = S.sendTo(device.id, { t: 'notify', id, title: title || '(no title)', body, importance, ts: Date.now() });
          if (ok) { pushHistory(device.id, { kind: 'notify-sent', detail: { title, body, importance } }); document.getElementById(titleId).value = ''; document.getElementById(bodyId).value = ''; onChange(device.id); }
        }
      }, 'Send')));
}

function ringPanel(device, canSend, live) {
  return h('div', { class: 'subsection' },
    h('h4', {}, 'Ring phone'),
    live.ringing
      ? h('div', { class: 'row' }, h('span', { class: 'badge online' }, '🔊 Ringing'), h('button', { class: 'danger', onclick: () => { S.sendTo(device.id, { t: 'ring-stop' }); } }, 'Stop ringing'))
      : h('button', { disabled: canSend ? null : 'disabled', onclick: () => { const id = uid(); if (S.sendTo(device.id, { t: 'ring', id })) pushHistory(device.id, { kind: 'ring-sent', detail: {} }); onChange(device.id); } }, 'Ring at max volume'));
}

function cameraPanel(device, canSend, live) {
  const cam = live.camera;
  const box = h('div', { class: 'subsection' }, h('h4', {}, 'Live camera'));
  if (!cam || !cam.active) {
    if (cam?.denied) box.append(h('p', { class: 'muted err-text' }, 'Denied on the phone.'));
    box.append(h('button', { disabled: canSend ? null : 'disabled', onclick: () => S.sendTo(device.id, { t: 'camera-request' }) }, 'Start camera'));
    return box;
  }
  const videoId = 'cam-' + device.id;
  box.append(
    h('div', { class: 'row' },
      h('span', { class: 'muted' }, 'Facing: ' + cam.facing),
      h('button', { onclick: () => S.sendTo(device.id, { t: 'camera-switch' }) }, 'Switch camera'),
      h('button', { class: 'danger', onclick: () => S.sendTo(device.id, { t: 'camera-stop' }) }, 'Stop')),
    h('video', { id: videoId, class: 'livevideo', autoplay: 'autoplay', playsinline: 'playsinline' })
  );
  queueMicrotask(() => attachMedia(device.id, videoId, 'video'));
  return box;
}
function micPanel(device, canSend, live) {
  const mic = live.mic;
  const box = h('div', { class: 'subsection' }, h('h4', {}, 'Live audio'));
  if (!mic || !mic.active) {
    if (mic?.denied) box.append(h('p', { class: 'muted err-text' }, 'Denied on the phone.'));
    box.append(h('button', { disabled: canSend ? null : 'disabled', onclick: () => S.sendTo(device.id, { t: 'mic-request' }) }, 'Start listening'));
    return box;
  }
  const audioId = 'mic-' + device.id;
  box.append(
    h('div', { class: 'row' }, h('span', { class: 'badge online' }, '🎤 Live'), h('button', { class: 'danger', onclick: () => S.sendTo(device.id, { t: 'mic-stop' }) }, 'Stop')),
    h('audio', { id: audioId, autoplay: 'autoplay' })
  );
  queueMicrotask(() => attachMedia(device.id, audioId, 'audio'));
  return box;
}
const mediaStreams = new Map(); // deviceId -> MediaStream (accumulated remote tracks)
function attachMedia(deviceId, elId, kind) {
  const el = document.getElementById(elId); if (!el) return;
  S.onTrack(deviceId, e => {
    let stream = mediaStreams.get(deviceId);
    if (!stream) { stream = new MediaStream(); mediaStreams.set(deviceId, stream); }
    if (e.track.kind === kind) { stream.addTrack(e.track); el.srcObject = stream; }
  });
  const existing = mediaStreams.get(deviceId);
  if (existing) el.srcObject = existing;
}
export function destroyMedia(deviceId) { S.offTrack(deviceId); mediaStreams.delete(deviceId); }

let mapInstances = new Map(); // deviceId -> {map, marker}
function trackPanel(device, canSend, live) {
  const t = live.tracking;
  const box = h('div', { class: 'subsection' }, h('h4', {}, 'Live location'));
  if (!t) {
    box.append(h('button', { disabled: canSend ? null : 'disabled', onclick: () => { S.sendTo(device.id, { t: 'track-request', id: uid() }); live.tracking = { state: 'requested' }; onChange(device.id); } }, 'Track location'));
    return box;
  }
  if (t.state === 'requested') { box.append(h('p', { class: 'muted' }, 'Waiting for approval on the phone…')); return box; }
  if (t.state === 'denied') { box.append(h('p', { class: 'muted' }, 'Denied on the phone.')); return box; }
  const mapId = 'map-' + device.id;
  box.append(
    h('div', { class: 'row' },
      h('span', { class: 'muted' }, t.lat != null ? `${t.lat.toFixed(5)}, ${t.lng.toFixed(5)} (±${Math.round(t.accuracy)}m) · ${fmtAgo(t.ts)}` : 'Waiting for the first location fix…'),
      h('button', { class: 'danger', onclick: () => { S.sendTo(device.id, { t: 'track-stop' }); } }, 'Stop')),
    h('div', { id: mapId, class: 'leafmap' })
  );
  // requestAnimationFrame (not queueMicrotask): the map container needs an actual layout pass — it
  // sits inside a <dialog> that may only just have become visible — before Leaflet can measure it.
  requestAnimationFrame(() => requestAnimationFrame(() => renderMap(device.id, mapId, t)));
  return box;
}
function renderMap(deviceId, mapId, t) {
  const el = document.getElementById(mapId);
  if (!el) return; // popup was closed / tab switched away before this frame ran — nothing to do
  if (typeof L === 'undefined') { el.textContent = 'Map library failed to load (js/vendor/leaflet.js missing or blocked).'; return; }
  let inst = mapInstances.get(deviceId);
  if (!inst) {
    const map = L.map(el, { attributionControl: true }).setView([t.lat || 0, t.lng || 0], 16);
    // Free, no-API-key tile source (OpenStreetMap's own tile server). If it's ever blocked or down,
    // show a visible message instead of a silently blank grey box.
    const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);
    let tileErrorShown = false;
    tiles.on('tileerror', () => { if (!tileErrorShown) { tileErrorShown = true; el.insertAdjacentHTML('beforeend', '<div class="maperr">Map tiles failed to load — check your internet connection.</div>'); } });
    const marker = L.marker([t.lat || 0, t.lng || 0]).addTo(map);
    inst = { map, marker }; mapInstances.set(deviceId, inst);
    // A freshly-created map, and especially one inside a <dialog>, often measures 0x0 on the very
    // first frame; re-check its size a few times over the next second rather than once.
    [0, 100, 300, 800].forEach(ms => setTimeout(() => inst.map.invalidateSize(), ms));
  }
  if (t.lat != null) { inst.marker.setLatLng([t.lat, t.lng]); inst.map.setView([t.lat, t.lng]); inst.map.invalidateSize(); }
}
export function destroyMap(deviceId) { const inst = mapInstances.get(deviceId); if (inst) { inst.map.remove(); mapInstances.delete(deviceId); } }

/** Builds the full expandable details panel element for one device card. */
// ---------------------------------------------------------------------------
// Popup (modal) rendering: a single "Details" dialog per device, with tabs for
// Status / Notifications / Ring / Location / Activity rather than one long
// inline panel — each is its own clearly separated section.
// ---------------------------------------------------------------------------
let activeDeviceId = null, activeTab = 'status';
export function currentDeviceId() { return activeDeviceId; }

export function tabContent(device, isOnline, tab) {
  const live = liveFor(device.id);
  switch (tab) {
    case 'status': return h('div', {}, statusCard(device, live));
    case 'notify': return notifyPanel(device, isOnline);
    case 'ring': return ringPanel(device, isOnline, live);
    case 'location': return trackPanel(device, isOnline, live);
    case 'camera': return cameraPanel(device, isOnline, live);
    case 'audio': return micPanel(device, isOnline, live);
    case 'geofence': return Extra.geofencePanel(device, isOnline);
    case 'chat': return Extra.chatPanel(device, isOnline);
    case 'files': return Extra.filesPanel(device, isOnline);
    case 'sos': return Extra.sosPanel(device);
    case 'lost': return Extra.lostModePanel(device, isOnline, live.lostMode);
    case 'activity': return historyList(device.id);
    default: return h('div', {});
  }
}
export function openFor(deviceId) { activeDeviceId = deviceId; activeTab = 'status'; }
export function close() { activeDeviceId = null; }
export function setTab(tab) { activeTab = tab; }
export function getTab() { return activeTab; }
