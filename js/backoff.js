// Pure, testable retry/backoff math — no timers, no DOM, no WebRTC. Kept separate from session.js
// so the actual root-cause logic (how long to wait, when to give up a step, how fast to retry) can
// be unit tested without a browser.
export class Backoff {
  constructor({ base = 4000, max = 30000, factor = 1.7 } = {}) { this.base = base; this.max = max; this.factor = factor; this.n = 0; }
  /** Next delay in ms, increasing each call, capped at max, with +/-20% jitter so many tabs don't thunder-herd. */
  next() {
    const raw = Math.min(this.max, this.base * Math.pow(this.factor, this.n));
    this.n++;
    const jitter = raw * (0.8 + Math.random() * 0.4);
    return Math.round(jitter);
  }
  reset() { this.n = 0; }
}
