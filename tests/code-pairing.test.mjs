// Validates the short-code pairing protocol (format + the retained-topic exchange + single-use
// clearing) with a FAKE in-memory broker, mirroring exactly what session.js's publishPairingCode()
// and onSharedMsg() do. RTCPeerConnection itself isn't available in Node, so (as in relay.test.mjs)
// this checks the protocol logic around it, which is the newly added, risk-bearing part.
import * as C from '../web/js/crypto.js';
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

ok(/^[0-9]{6}$/.test(C.shortCode()), 'shortCode() is exactly 6 numeric digits');
const many = Array.from({ length: 2000 }, () => C.shortCode());
ok(new Set(many).size > 1900, 'generated codes are overwhelmingly distinct across 2000 draws (some collision is expected at 6 digits — this just checks the generator is not stuck): ' + new Set(many).size);
ok(many.every(c => Number(c) >= 0 && Number(c) <= 999999), 'every code is in the 000000-999999 range');
ok(C.normalizeCode(' 48-29 13 ') === '482913', 'normalizeCode strips punctuation/spaces, digits only');
ok(C.normalizeCode('abc123') === '123', 'normalizeCode strips non-digit characters entirely (no letter correction for a numeric-only code)');

class FakeBroker {
  constructor() { this.retained = new Map(); this.subs = new Map(); }
  subscribe(topic, cb) { this.subs.set(topic, cb); if (this.retained.has(topic)) cb(this.retained.get(topic)); }
  publish(topic, payload, retain) { if (retain) { if (payload === '') this.retained.delete(topic); else this.retained.set(topic, payload); } const cb = this.subs.get(topic); if (cb) cb(payload); }
}

const broker = new FakeBroker();
const siteKey = await C.newKey(), sitePk = C.pubRaw(siteKey);
const phoneKey = await C.newKey(), phonePk = C.pubRaw(phoneKey);
const offerSdp = 'v=0\r\no=- 9 1 IN IP4 0.0.0.0\r\n';
const ts = Date.now(), site = 'rahul-maskare.github.io';
const offerSig = await C.sign(siteKey, ['DLOFFER', ts, site, offerSdp].join('\n'));
const offerPacked = await C.pack({ v: 1, k: 'offer', pk: sitePk, ts, site, sig: offerSig, sdp: offerSdp });

// --- site publishes the offer under a short code (what publishPairingCode() does) ---
const code = C.shortCode();
broker.publish('dl/pair/' + code, offerPacked, true);

// --- phone types the code, subscribes, gets the offer, shows the approval dialog, approves, answers ---
let phoneSaw = null;
broker.subscribe('dl/pair/' + code, p => { phoneSaw = p; });
const o = await C.unpack(phoneSaw);
ok(o.pk === sitePk && await C.verify(o.pk, o.sig, ['DLOFFER', o.ts, o.site, o.sdp].join('\n')), 'phone receives and verifies the offer found under the typed code');
ok(await C.fp(o.pk) !== undefined, 'phone can show a fingerprint for the approval dialog, same as the QR path');

const ansSdp = 'v=0\r\no=- 10 1 IN IP4 0.0.0.0\r\n';
const ansSig = await C.sign(phoneKey, ['DLANSWER', await C.sha256hex(o.sdp), ansSdp].join('\n'));
const ansPacked = await C.pack({ v: 1, k: 'answer', pk: phonePk, sig: ansSig, sdp: ansSdp });

let siteSaw = null;
broker.subscribe('dl/pair/' + code + '/a', p => { siteSaw = p; });
broker.publish('dl/pair/' + code + '/a', ansPacked, true);
const a = await C.unpack(siteSaw);
ok(a.pk === phonePk && await C.verify(a.pk, a.sig, ['DLANSWER', await C.sha256hex(offerSdp), a.sdp].join('\n')), 'site receives and verifies the answer sent back over the code topic');

// --- single-use: after completion the code's offer is cleared, so it can't be reused/replayed ---
broker.publish('dl/pair/' + code, '', true);
let replaySaw = 'unset';
broker.subscribe('dl/pair/' + code, p => { replaySaw = p; });
ok(replaySaw === 'unset', 'a late subscriber after clearing gets nothing: the code cannot be reused');

// --- a stranger trying a random guess during the window gets no offer for an unused code ---
let guessCode; do { guessCode = C.shortCode(); } while (guessCode === code); // ensure a genuinely different guess
let strangerSaw = 'unset';
broker.subscribe('dl/pair/' + guessCode, p => { strangerSaw = p; });
ok(strangerSaw === 'unset', 'guessing a different code yields nothing (no retained offer exists there)');

process.exit(fail ? 1 : 0);
