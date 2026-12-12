import * as C from '../web/js/crypto.js';
import { createRequire } from 'module';
const require = createRequire('/home/claude/work/');
const qrcode = require('qrcode-generator'), jsQR = require('jsqr');
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

const sdp = ['v=0','o=- 4611731400430051336 2 IN IP4 127.0.0.1','s=-','t=0 0','a=group:BUNDLE 0','a=extmap-allow-mixed','a=msid-semantic: WMS',
 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel','c=IN IP4 0.0.0.0','a=ice-ufrag:abcd','a=ice-pwd:'+'x'.repeat(24),'a=ice-options:trickle',
 'a=fingerprint:sha-256 '+Array.from({length:32},(_, i)=>(i*7%256).toString(16).padStart(2,'0').toUpperCase()).join(':'),
 'a=setup:actpass','a=mid:0','a=sctp-port:5000','a=max-message-size:262144',
 ...Array.from({length:6},(_, i)=>`a=candidate:${i} 1 udp 2113937151 ${i}a1b2c3d-1111-2222-3333-444455556666.local ${50000+i} typ host generation 0 ufrag abcd network-cost 999`),
 'a=candidate:9 1 udp 1677729535 203.0.113.7 53211 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag abcd network-cost 999',''].join('\r\n');

const key = await C.newKey(), pk = C.pubRaw(key);
ok(C.b64u.dec(pk).length === 65, 'public key is 65 bytes');
const msg = ['DLOFFER', Date.now(), 'me.github.io', sdp].join('\n');
const sig = await C.sign(key, msg);
ok(C.b64u.dec(sig).length === 64, 'signature is raw r||s (64 bytes)');
ok(await C.verify(pk, sig, msg), 'signature verifies');
ok(!(await C.verify(pk, sig, msg + 'x')), 'tampered message rejected');
const key2 = await C.newKey();
ok(!(await C.verify(C.pubRaw(key2), sig, msg)), 'wrong key rejected');

const code = await C.pack({ v: 1, k: 'offer', pk, ts: Date.now(), site: 'me.github.io', sig, sdp });
const back = await C.unpack(code);
ok(back.sdp === sdp && back.pk === pk, 'pack/unpack round trip, code length ' + code.length);
try { await C.unpack('hello'); ok(false, 'bad prefix rejected'); } catch { ok(true, 'bad prefix rejected'); }
try { await C.unpack('DL1.AAAA'); ok(false, 'garbage rejected'); } catch { ok(true, 'garbage rejected'); }
ok((await C.sas(pk, C.pubRaw(key2))).length === 6, 'check code is 6 digits');
ok((await C.fp(pk)).split('-').length === 3, 'fingerprint format');

// QR round trip (generate like the site does, decode like the scanner does)
const q = qrcode(0, 'L'); q.addData(code, 'Byte'); q.make();
const n = q.getModuleCount(), mg = 4, px = 4, W = (n + 2 * mg) * px, img = new Uint8ClampedArray(W * W * 4).fill(255);
for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c))
  for (let y = 0; y < px; y++) for (let x = 0; x < px; x++) { const i = (((r + mg) * px + y) * W + (c + mg) * px + x) * 4; img[i] = img[i + 1] = img[i + 2] = 0; }
const res = jsQR(img, W, W);
ok(res && res.data === code, `QR round trip (version ${(n - 17) / 4}, ${n} modules)`);
process.exit(fail ? 1 : 0);
