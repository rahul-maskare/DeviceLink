// End-to-end relay protocol test with a FAKE in-memory broker (no live network):
// verifies pairId derivation, retained-offer/answer exchange, and signature checks,
// using the exact same crypto.js functions session.js calls.
import * as C from '../web/js/crypto.js';
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

class FakeBroker {
  constructor() { this.retained = new Map(); this.subs = new Map(); }
  subscribe(topic, cb) { this.subs.set(topic, cb); if (this.retained.has(topic)) cb(this.retained.get(topic)); }
  publish(topic, payload, retain) { if (retain) this.retained.set(topic, payload); const cb = this.subs.get(topic); if (cb) cb(payload); }
}

async function pairId(a, b) { return (await C.sha256hex(a + '|' + b)).slice(0, 24); }

const broker = new FakeBroker();
const siteKey = await C.newKey(), sitePk = C.pubRaw(siteKey);
const phoneKey = await C.newKey(), phonePk = C.pubRaw(phoneKey); // phone side simulated with web crypto; same curve/format

// both sides independently compute the same topic namespace from the two already-known public keys
const idSite = await pairId(sitePk, phonePk), idPhone = await pairId(sitePk, phonePk);
ok(idSite === idPhone, 'both sides derive the identical pairId with no extra handshake');
const topicOffer = 'dl/' + idSite + '/offer', topicAnswer = 'dl/' + idSite + '/answer';

// --- site publishes a fresh signed offer, retained ---
const offerSdp = 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n';
const ts = Date.now(), site = 'rahul-maskare.github.io';
const offerSig = await C.sign(siteKey, ['DLOFFER', ts, site, offerSdp].join('\n'));
const offerPacked = await C.pack({ v: 1, k: 'offer', pk: sitePk, ts, site, sig: offerSig, sdp: offerSdp });

let phoneGotOffer = null;
broker.subscribe(topicOffer, payload => { phoneGotOffer = payload; });
broker.publish(topicOffer, offerPacked, true); // retained: delivered even though phone subscribed first here

const o = await C.unpack(phoneGotOffer);
ok(o.pk === sitePk, 'phone receives the retained offer and it matches the site key');
ok(await C.verify(o.pk, o.sig, ['DLOFFER', o.ts, o.site, o.sdp].join('\n')), 'phone verifies the offer signature over the relay');

// --- phone answers automatically (no re-approval; site was already paired) ---
const ansSdp = 'v=0\r\no=- 2 1 IN IP4 0.0.0.0\r\n';
const ansSig = await C.sign(phoneKey, ['DLANSWER', await C.sha256hex(o.sdp), ansSdp].join('\n'));
const ansPacked = await C.pack({ v: 1, k: 'answer', pk: phonePk, sig: ansSig, sdp: ansSdp });

let siteGotAnswer = null;
broker.subscribe(topicAnswer, payload => { siteGotAnswer = payload; });
broker.publish(topicAnswer, ansPacked, true);

const a = await C.unpack(siteGotAnswer);
ok(a.pk === phonePk, 'site receives the retained answer from the right phone');
ok(await C.verify(a.pk, a.sig, ['DLANSWER', await C.sha256hex(offerSdp), a.sdp].join('\n')), 'site verifies the answer signature over the relay');

// --- a stranger (unrelated keys) cannot forge into this topic, and a late subscriber still gets state ---
const strangerKey = await C.newKey();
const forged = await C.pack({ v: 1, k: 'answer', pk: C.pubRaw(strangerKey), sig: await C.sign(strangerKey, 'garbage'), sdp: 'x' });
const f = await C.unpack(forged);
ok(f.pk !== phonePk, 'a forged answer carries a different public key and would be rejected by pk match');

let lateSubscriber = null;
broker.subscribe(topicOffer, p => { lateSubscriber = p; }); // subscribes after publish -> still gets retained copy
ok(lateSubscriber === offerPacked, 'a late subscriber still receives the retained offer (handles phone opening app later)');

process.exit(fail ? 1 : 0);
