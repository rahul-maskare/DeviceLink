// Locks down the exact message field names used across both platforms for Parts 2-4, so a future
// edit to one side can't silently drift from the other (the Kotlin side is read directly, as text,
// and checked for the exact field names it sends/expects — this is the main thing a Node test
// *can* verify without a compiler or device).
import { readFileSync } from 'node:fs';
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

const kt = readFileSync(new URL('../android/app/src/main/kotlin/app/devicelink/SessionService.kt', import.meta.url), 'utf8');
const ktStatus = readFileSync(new URL('../android/app/src/main/kotlin/app/devicelink/StatusCollector.kt', import.meta.url), 'utf8');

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

process.exit(fail ? 1 : 0);
