import { Backoff } from '../web/js/backoff.js';
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

const b = new Backoff({ base: 1000, max: 8000, factor: 2 });
const d = [b.next(), b.next(), b.next(), b.next(), b.next(), b.next()];
ok(d[0] >= 800 && d[0] <= 1200, 'first delay ~= base (1000ms +/-20%), got ' + d[0]);
ok(d[1] > d[0] * 1.3, 'second delay is meaningfully larger than the first: ' + d.join(','));
ok(d.every((v, i) => i === 0 || v >= d[i - 1] * 0.5), 'delays trend upward (not reset mid-sequence)');
ok(Math.max(...d) <= 8000 * 1.2 + 2, 'delay never exceeds max*jitter ceiling: max seen ' + Math.max(...d));
ok(d.slice(3).every(v => v >= 8000 * 0.8 - 1), 'delay plateaus at the cap after enough retries: ' + d.slice(3).join(','));
b.reset();
const after = b.next();
ok(after >= 800 && after <= 1200, 'reset() returns to the base delay, got ' + after);

// never-zero / never-negative sanity, since a 0 or negative delay would mean an instant retry-storm
let allPositive = true;
for (let i = 0; i < 50; i++) { if (!(b.next() > 0)) allPositive = false; }
ok(allPositive, '50/50 generated delays are positive (storm-proofed)');
process.exit(fail ? 1 : 0);
