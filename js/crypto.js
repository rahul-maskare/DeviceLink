// Keys, signatures, compact signalling codes. Everything runs locally in the browser.
const enc = new TextEncoder(), dec = new TextDecoder();
const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };

export const b64u = {
  enc(buf) { let s = ''; for (const x of new Uint8Array(buf)) s += String.fromCharCode(x);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
  dec(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
    const r = atob(s), o = new Uint8Array(r.length); for (let i = 0; i < r.length; i++) o[i] = r.charCodeAt(i); return o; }
};

/** New per-device ECDSA P-256 key pair; returns the private JWK (public part is derivable). */
export async function newKey() {
  const k = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  return crypto.subtle.exportKey('jwk', k.privateKey);
}
/** Uncompressed public point (65 bytes) as base64url. */
export function pubRaw(jwk) {
  const o = new Uint8Array(65); o[0] = 4; o.set(b64u.dec(jwk.x), 1); o.set(b64u.dec(jwk.y), 33); return b64u.enc(o);
}
export async function sign(jwk, text) {
  const k = await crypto.subtle.importKey('jwk', jwk, ALG, false, ['sign']);
  return b64u.enc(await crypto.subtle.sign(SIGN, k, enc.encode(text)));
}
export async function verify(pk, sig, text) {
  try {
    const k = await crypto.subtle.importKey('raw', b64u.dec(pk), ALG, false, ['verify']);
    return await crypto.subtle.verify(SIGN, k, b64u.dec(sig), enc.encode(text));
  } catch { return false; }
}
export async function sha256hex(t) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(t)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
/** Short fingerprint of a public key, shown on both devices. */
export async function fp(pk) { const h = await sha256hex(pk); return h.slice(0, 4) + '-' + h.slice(4, 8) + '-' + h.slice(8, 12); }
/** 6-digit check code derived from both public keys (compare on both screens). */
export async function sas(webPk, phonePk) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(webPk + '|' + phonePk)));
  const n = ((d[0] << 24) | (d[1] << 16) | (d[2] << 8) | d[3]) >>> 0;
  return String(n % 1000000).padStart(6, '0');
}

async function pipe(bytes, stream) {
  const w = stream.writable.getWriter(); w.write(bytes).catch(() => {}); w.close().catch(() => {});
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}
/** JSON -> raw deflate -> base64url, prefixed "DL1." */
export async function pack(obj) { return 'DL1.' + b64u.enc(await pipe(enc.encode(JSON.stringify(obj)), new CompressionStream('deflate-raw'))); }
export async function unpack(text) {
  text = String(text || '').trim();
  if (!text.startsWith('DL1.')) throw new Error('That is not a DeviceLink code.');
  try { return JSON.parse(dec.decode(await pipe(b64u.dec(text.slice(4)), new DecompressionStream('deflate-raw')))); }
  catch { throw new Error('The code is damaged or incomplete. Scan or paste it again.'); }
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // excludes I, L, O, U — avoids misread characters
/** Short, easy-to-type pairing code (default 8 chars, ~40 bits from crypto.getRandomValues). */
export function shortCode(len = 8) {
  const b = crypto.getRandomValues(new Uint8Array(len));
  return [...b].map(x => CROCKFORD[x % 32]).join('');
}
export function normalizeCode(s) {
  return String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}
