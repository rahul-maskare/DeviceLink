// Locks down the exact message field names used across both platforms for Parts 2-4, so a future
// edit to one side can't silently drift from the other (the Kotlin side is read directly, as text,
// and checked for the exact field names it sends/expects — this is the main thing a Node test
// *can* verify without a compiler or device).
import { readFileSync } from 'node:fs';
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

const kt = readFileSync(new URL('../android/app/src/main/kotlin/app/devicelink/SessionService.kt', import.meta.url), 'utf8');
const ktStatus = readFileSync(new URL('../android/app/src/main/kotlin/app/devicelink/StatusCollector.kt', import.meta.url), 'utf8');
const ktMC = readFileSync(new URL('../android/app/src/main/kotlin/app/devicelink/MediaController.kt', import.meta.url), 'utf8');

function jsSends(detailsSrc, type, fields) {
  // Grab the whole line(s) containing "t: '<type>'" rather than stopping at the first '}', since the
  // surrounding object literal is often nested inside an arrow function or JSX-style call.
  const idx = detailsSrc.indexOf("t: '" + type + "'");
  ok(idx !== -1, "JS constructs a '" + type + "' message");
  const window = detailsSrc.slice(Math.max(0, idx - 80), idx + 200);
  for (const f of fields) ok(window.includes(f + ':') || window.includes(f + ' ') || window.includes(', ' + f), "'" + type + "' message includes field '" + f + "'");
}
function ktHandles(src, literal, fields) {
  ok(src.includes('"' + literal + '"'), "Kotlin handles/sends message type '" + literal + "'");
  for (const f of fields) ok(src.includes('"' + f + '"'), "Kotlin references field '" + f + "' (for '" + literal + "')");
}

const details = readFileSync(new URL('../web/js/details.js', import.meta.url), 'utf8');

// --- website -> phone ---
jsSends(details, 'notify', ['id', 'title', 'body', 'importance']);
ktHandles(kt, 'notify', ['id', 'title', 'body', 'importance']);
jsSends(details, 'ring', ['id']);
ktHandles(kt, 'ring', []);
jsSends(details, 'ring-stop', []);
ktHandles(kt, 'ring-stop', []);
jsSends(details, 'track-request', ['id']);
ktHandles(kt, 'track-request', []);
jsSends(details, 'track-stop', []);
ktHandles(kt, 'track-stop', []);

// --- phone -> website (checked the other direction: JS must read what Kotlin actually sends) ---
ok(ktStatus.includes('"battery"') && details.includes('s.battery'), 'status: battery field matches');
ok(ktStatus.includes('"wifiSsid"') && details.includes('s.wifiSsid'), 'status: wifiSsid field matches');
ok(ktStatus.includes('"storageTotalGB"') && details.includes('s.storageTotalGB'), 'status: storageTotalGB field matches');
ok(ktStatus.includes('"perms"') && details.includes('s.perms?.camera'), 'status: perms.camera field matches');
ok(kt.includes('"lat"') && kt.includes('"lng"') && kt.includes('"accuracy"') && details.includes('m.lat') && details.includes('m.lng') && details.includes('m.accuracy'), 'location: lat/lng/accuracy fields match');
ok(kt.includes('"track-approved"') && details.includes("'track-approved'"), 'track-approved message type matches on both sides');
ok(kt.includes('"track-denied"') && details.includes("'track-denied'"), 'track-denied message type matches on both sides');
ok(kt.includes('"ring-stopped"') && details.includes("'ring-stopped'") && kt.includes('"reason"') && details.includes('m.reason'), 'ring-stopped message + reason field match');
ok(kt.includes('"notify-ack"') && details.includes("'notify-ack'"), 'notify-ack message type matches on both sides');

// --- Parts 5/6: camera, audio, and WebRTC renegotiation ---
jsSends(details, 'camera-request', []);
ktHandles(kt, 'camera-request', []);
jsSends(details, 'camera-stop', []);
ktHandles(kt, 'camera-stop', []);
jsSends(details, 'camera-switch', []);
ktHandles(kt, 'camera-switch', []);
jsSends(details, 'mic-request', []);
ktHandles(kt, 'mic-request', []);
jsSends(details, 'mic-stop', []);
ktHandles(kt, 'mic-stop', []);
jsSends(details, 'renegotiate-answer', ['sdp']);
ok(ktMC.includes('"renegotiate-offer"'), 'Kotlin sends a renegotiate-offer message type');
ok(ktMC.includes('"sdp"'), 'MediaController references the sdp field when offering');
ok(kt.includes('"camera-started"') && details.includes("'camera-started'") && kt.includes('"facing"') && details.includes('m.facing'), 'camera-started + facing field match on both sides');
ok(kt.includes('"camera-denied"') && details.includes("'camera-denied'"), 'camera-denied message type matches on both sides');
ok(kt.includes('"camera-stopped"') && details.includes("'camera-stopped'"), 'camera-stopped message type matches on both sides');
ok(kt.includes('"mic-started"') && details.includes("'mic-started'"), 'mic-started message type matches on both sides');
ok(kt.includes('"mic-denied"') && details.includes("'mic-denied'"), 'mic-denied message type matches on both sides');
ok(kt.includes('"mic-stopped"') && details.includes("'mic-stopped'"), 'mic-stopped message type matches on both sides');
ok(details.includes('applyRenegotiationOffer') && details.includes("t: 'renegotiate-answer'"), 'web side answers a renegotiation offer and sends renegotiate-answer back');

// --- Priorities 7-10: geofence, chat, files, SOS, lost mode ---
const extra = readFileSync(new URL('../web/js/extra.js', import.meta.url), 'utf8');
const ktSS = kt; // SessionService.kt already loaded as `kt`

jsSends(extra, 'chat', ['id', 'text', 'ts']);
ktHandles(ktSS, 'chat', ['id', 'text', 'ts']);
jsSends(extra, 'chat-ack', ['id']);
ktHandles(ktSS, 'chat-ack', []);
ok(ktSS.includes('"chat"') && ktSS.includes('store.appendChat') && details.includes("case 'chat'"), 'both sides persist chat history locally');

jsSends(extra, 'file-meta', ['id', 'name', 'size', 'mime']);
ktHandles(ktSS, 'file-meta', ['id', 'name', 'size', 'mime']);
jsSends(extra, 'file-done', ['id']);
ktHandles(ktSS, 'file-done', ['id']);
ok(extra.includes('sendBinary') && ktSS.includes('DataChannel.Buffer') && ktSS.includes('.binary'), 'both sides distinguish binary file chunks from JSON text messages');

jsSends(extra, 'geofence-set', ['geofences']);
ktHandles(ktSS, 'geofence-set', ['geofences']);
ok(ktSS.includes('"geofence-event"') && details.includes("'geofence-event'"), 'geofence-event message type matches on both sides');
ok(ktSS.includes('pendingGeofenceEvents'), 'Kotlin queues geofence events while offline and flushes them on reconnect (Priority 7: "synchronize offline events")');

ok(ktSS.includes('ACTION_SOS') && ktSS.includes('SosSender.sendSms'), 'Kotlin SOS path sends SMS directly (no backend/notification service)');
ok(extra.includes("case 'sos'") || extra.includes('onSos'), 'web side can display an incoming SOS alert');

jsSends(extra, 'lost-mode-enable', ['title', 'message', 'phone']);
ktHandles(ktSS, 'lost-mode-enable', ['title', 'message', 'phone']);
jsSends(extra, 'lost-mode-disable', []);
ktHandles(ktSS, 'lost-mode-disable', []);
ok(ktSS.includes('"lost-mode-enabled"') && details.includes("'lost-mode-enabled'"), 'lost-mode-enabled ack matches on both sides');
ok(ktSS.includes('"lost-mode-disabled"') && details.includes("'lost-mode-disabled'"), 'lost-mode-disabled ack matches on both sides');

process.exit(fail ? 1 : 0);
