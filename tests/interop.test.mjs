// Simulates the phone using the SAME algorithms as Crypto.kt (DER<->raw conversion, signed strings, check code)
// and verifies the website code accepts them, and vice versa.
import * as C from '../web/js/crypto.js';
import { generateKeyPairSync, createSign, createVerify, createHash } from 'node:crypto';
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

const fixed32 = b => { b = b.length > 32 ? b.slice(-32) : b; return Buffer.concat([Buffer.alloc(32 - b.length), b]); };
const derToRaw = der => { let i = 2; if (der[1] & 0x80) i = 2 + (der[1] & 0x7f);
  const rl = der[i + 1], r = der.slice(i + 2, i + 2 + rl); i += 2 + rl; const sl = der[i + 1], s = der.slice(i + 2, i + 2 + sl);
  return Buffer.concat([fixed32(r), fixed32(s)]); };
const rawToDer = raw => { const part = b => { let x = b; while (x.length > 1 && x[0] === 0) x = x.slice(1); if (x[0] & 0x80) x = Buffer.concat([Buffer.from([0]), x]); return Buffer.concat([Buffer.from([2, x.length]), x]); };
  const r = part(raw.slice(0, 32)), s = part(raw.slice(32)), len = r.length + s.length;
  return Buffer.concat([Buffer.from(len < 128 ? [0x30, len] : [0x30, 0x81, len]), r, s]); };

// phone side
const phone = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = phone.publicKey.export({ format: 'jwk' });
const phonePk = C.pubRaw(jwk);
const phoneSign = text => C.b64u.enc(derToRaw(createSign('SHA256').update(text).sign(phone.privateKey)));
const phoneVerify = (pk, sig, text) => { const raw = Buffer.from(C.b64u.dec(pk));
  const pub = { kty: 'EC', crv: 'P-256', x: C.b64u.enc(raw.slice(1, 33)), y: C.b64u.enc(raw.slice(33)) };
  return createVerify('SHA256').update(text).verify({ key: pub, format: 'jwk' }, rawToDer(Buffer.from(C.b64u.dec(sig)))); };

// web signs offer -> phone verifies
const webKey = await C.newKey(), webPk = C.pubRaw(webKey);
const offerSdp = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n', ts = Date.now();
const offer = await C.unpack(await C.pack({ v: 1, k: 'offer', pk: webPk, ts, site: 'u.github.io', sdp: offerSdp, sig: await C.sign(webKey, ['DLOFFER', ts, 'u.github.io', offerSdp].join('\n')) }));
ok(phoneVerify(offer.pk, offer.sig, ['DLOFFER', offer.ts, offer.site, offer.sdp].join('\n')), 'phone accepts website offer signature (raw->DER)');
ok(!phoneVerify(offer.pk, offer.sig, ['DLOFFER', offer.ts, 'evil.com', offer.sdp].join('\n')), 'phone rejects changed site name');

// phone signs answer -> web verifies
let n = 0;
for (let i = 0; i < 200; i++) { // many signatures: exercises short r/s and high-bit padding cases
  const ansSdp = 'v=0\r\na=' + i + '\r\n';
  const h = createHash('sha256').update(offerSdp).digest('hex');
  const sig = phoneSign(['DLANSWER', h, ansSdp].join('\n'));
  if (await C.verify(phonePk, sig, ['DLANSWER', await C.sha256hex(offerSdp), ansSdp].join('\n'))) n++;
}
ok(n === 200, `website accepts 200/200 phone answer signatures (${n})`);

// check code identical on both sides (Kotlin formula)
const d = createHash('sha256').update(webPk + '|' + phonePk).digest();
const kotlin = String((((d[0] << 24) | (d[1] << 16) | (d[2] << 8) | d[3]) >>> 0) % 1000000).padStart(6, '0');
ok(kotlin === await C.sas(webPk, phonePk), 'check code matches Kotlin formula: ' + kotlin);
const hex = createHash('sha256').update(webPk).digest('hex');
ok((await C.fp(webPk)) === hex.slice(0, 12).match(/.{4}/g).join('-'), 'fingerprint matches Kotlin formula');
process.exit(fail ? 1 : 0);
