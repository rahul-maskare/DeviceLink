// Part 2 (status/info), Part 3 (notifications + ring), Part 4 (live location) — all driven by
// plain JSON messages over the already-connected DataChannel (see session.js sendTo()/'msg' events).
// Everything here is IMPLEMENTED and real: no placeholder buttons, no fake data.
import * as S from './session.js';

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
function liveFor(id) { if (!live.has(id)) live.set(id, { status: null, tracking: null, ringing: false }); return live.get(id); }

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
  const L = liveFor(device.id);
  switch (m.t) {
    case 'status':
      L.status = m;
      break;
    case 'notify-ack':
      pushHistory(device.id, { kind: 'notify-ack', detail: { id: m.id } });
      break;
    case 'ring-ack':
      L.ringing = true;
      break;
    case 'ring-stopped':
      L.ringing = false;
      pushHistory(device.id, { kind: 'ring-stopped', detail: { reason: m.reason || 'stopped' } });
      break;
    case 'track-approved':
      L.tracking = { state: 'active', lat: null, lng: null, accuracy: null, ts: Date.now() };
      pushHistory(device.id, { kind: 'track', detail: { state: 'approved' } });
      break;
    case 'track-denied':
      L.tracking = { state: 'denied' };
      pushHistory(device.id, { kind: 'track', detail: { state: 'denied' } });
      break;
    case 'location':
      if (L.tracking) L.tracking = { state: 'active', lat: m.lat, lng: m.lng, accuracy: m.accuracy, ts: m.ts || Date.now() };
      break;
    case 'track-stopped':
      if (L.tracking) pushHistory(device.id, { kind: 'track', detail: { state: 'stopped', reason: m.reason } });
      L.tracking = null;
      break;
    default: return;
  }
  onChange(device.id);
}

export function onConnectionEvent(deviceId, kind, detail) {
  pushHistory(deviceId, { kind, detail });
  if (kind === 'offline') { const L = liveFor(deviceId); L.status = null; L.tracking = null; L.ringing = false; }
  onChange(deviceId);
}

// ---------------------------------------------------------------------------
// Rendering: one expandable "Details" panel per device card.
// ---------------------------------------------------------------------------
const openPanels = new Set();
export function isOpen(id) { return openPanels.has(id); }
export function toggle(id) { openPanels.has(id) ? openPanels.delete(id) : openPanels.add(id); onChange(id); }

function permRow(label, ok) { return h('span', { class: 'permpill ' + (ok ? 'ok' : 'no') }, (ok ? '✓ ' : '✗ ') + label); }

function statusCard(device, L) {
  const s = L.status;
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

function ringPanel(device, canSend, L) {
  return h('div', { class: 'subsection' },
    h('h4', {}, 'Ring phone'),
    L.ringing
      ? h('div', { class: 'row' }, h('span', { class: 'badge online' }, '🔊 Ringing'), h('button', { class: 'danger', onclick: () => { S.sendTo(device.id, { t: 'ring-stop' }); } }, 'Stop ringing'))
      : h('button', { disabled: canSend ? null : 'disabled', onclick: () => { const id = uid(); if (S.sendTo(device.id, { t: 'ring', id })) pushHistory(device.id, { kind: 'ring-sent', detail: {} }); onChange(device.id); } }, 'Ring at max volume'));
}

let mapInstances = new Map(); // deviceId -> {map, marker}
function trackPanel(device, canSend, L) {
  const t = L.tracking;
  const box = h('div', { class: 'subsection' }, h('h4', {}, 'Live location'));
  if (!t) {
    box.append(h('button', { disabled: canSend ? null : 'disabled', onclick: () => { S.sendTo(device.id, { t: 'track-request', id: uid() }); L.tracking = { state: 'requested' }; onChange(device.id); } }, 'Track location'));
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
  queueMicrotask(() => renderMap(device.id, mapId, t));
  return box;
}
function renderMap(deviceId, mapId, t) {
  const el = document.getElementById(mapId); if (!el || typeof L === 'undefined') return;
  let inst = mapInstances.get(deviceId);
  if (!inst) {
    const map = L.map(el, { attributionControl: true }).setView([t.lat || 0, t.lng || 0], 16);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);
    const marker = L.marker([t.lat || 0, t.lng || 0]).addTo(map);
    inst = { map, marker }; mapInstances.set(deviceId, inst);
  }
  if (t.lat != null) { inst.marker.setLatLng([t.lat, t.lng]); inst.map.setView([t.lat, t.lng]); setTimeout(() => inst.map.invalidateSize(), 50); }
}
export function destroyMap(deviceId) { const inst = mapInstances.get(deviceId); if (inst) { inst.map.remove(); mapInstances.delete(deviceId); } }

/** Builds the full expandable details panel element for one device card. */
export function panel(device, isOnline) {
  const L = liveFor(device.id);
  return h('div', { class: 'details' },
    h('h4', {}, 'Status'), statusCard(device, L),
    notifyPanel(device, isOnline), ringPanel(device, isOnline, L), trackPanel(device, isOnline, L),
    h('h4', {}, 'Activity'), historyList(device.id)
  );
}
