// Minimal MQTT 3.1.1 client over a WebSocket, QoS 0 only (publish/subscribe/retain/keepalive).
// No dependency: the broker's wire format is simple enough to hand-roll and keep auditable.
const T = { CONNECT: 1, CONNACK: 2, PUBLISH: 3, SUBSCRIBE: 8, SUBACK: 9, PINGREQ: 12, PINGRESP: 13, DISCONNECT: 14 };

function encLen(n) { const o = []; do { let b = n % 128; n = n >> 7; if (n > 0) b |= 0x80; o.push(b); } while (n > 0); return o; }
function u16(n) { return [n >> 8 & 255, n & 255]; }
function str(s) { const b = [...new TextEncoder().encode(s)]; return [...u16(b.length), ...b]; }
function packet(type, flags, body) { return new Uint8Array([(type << 4) | flags, ...encLen(body.length), ...body]); }

export class MqttClient extends EventTarget {
  /** urls: a single broker URL, or an array to fail over across if one is unreachable. */
  constructor(urls, clientId) {
    super();
    this.urls = Array.isArray(urls) ? urls : [urls];
    this.clientId = clientId; this.ws = null; this.alive = false; this.buf = new Uint8Array(0);
    this.subs = new Set(); this.closed = false; this._pid = 1; this._urlIndex = 0;
    this.lastError = null;
  }
  get url() { return this.urls[this._urlIndex % this.urls.length]; }

  connect() {
    if (this.closed) return;
    clearTimeout(this._reconnectTimer); clearTimeout(this._connectTimeout);
    // Detach the OLD socket's handlers before closing it: otherwise closing it can fire its own
    // stale onclose, which calls _failoverAndRetry() a second time and double-advances the broker
    // index (a real bug this exact sequence caught: it wrapped back to the broken broker).
    if (this.ws) { this.ws.onopen = this.ws.onmessage = this.ws.onclose = this.ws.onerror = null; try { this.ws.close(); } catch {} }
    const targetUrl = this.url;
    this.ws = new WebSocket(targetUrl, 'mqtt');
    this.ws.binaryType = 'arraybuffer';
    // If this broker doesn't even reach CONNACK within 6s, move on to the next one in the list
    // rather than sitting on a half-open socket — a real gap when depending on public infra.
    this._connectTimeout = setTimeout(() => {
      if (!this.alive) { this.lastError = 'timed out connecting to ' + targetUrl; try { this.ws.close(); } catch {} this._failoverAndRetry(); }
    }, 6000);
    this.ws.onopen = () => {
      const flags = 0x02; // clean session
      const body = [...str('MQTT'), 4, flags, ...u16(30), ...str(this.clientId)];
      this.ws.send(packet(T.CONNECT, 0, body));
    };
    this.ws.onmessage = e => this._feed(new Uint8Array(e.data));
    this.ws.onclose = () => {
      this.alive = false; clearInterval(this._ping); clearTimeout(this._connectTimeout);
      if (!this.closed) this._failoverAndRetry();
      this.dispatchEvent(new Event('offline'));
    };
    this.ws.onerror = () => { this.lastError = 'connection error on ' + targetUrl; };
  }
  _failoverAndRetry() {
    if (this.closed) return;
    this._urlIndex++; // try the next broker in the list next time (wraps around)
    this._reconnectTimer = setTimeout(() => this.connect(), this.urls.length > 1 ? 1500 : 4000);
  }
  close() { this.closed = true; clearInterval(this._ping); clearTimeout(this._reconnectTimer); clearTimeout(this._connectTimeout); try { this.ws?.send(packet(T.DISCONNECT, 0, [])); } catch {} try { this.ws?.close(); } catch {} }

  /** Forces an immediate reconnect attempt instead of waiting out the automatic backoff timer.
   *  Safe to call whether the socket is mid-connect, stuck, or already closed. */
  reconnectNow() {
    if (this.closed) return;
    clearTimeout(this._reconnectTimer); clearTimeout(this._connectTimeout);
    this.alive = false;
    try { this.ws?.close(); } catch {}
    this.connect();
  }

  subscribe(topic) {
    this.subs.add(topic);
    if (this.alive) this._sub(topic);
  }
  _sub(topic) { const pid = this._pid++ & 0xffff; this.ws.send(packet(T.SUBSCRIBE, 2, [...u16(pid), ...str(topic), 0])); }

  /** payload: string. retain: boolean. */
  publish(topic, payload, retain = false) {
    if (!this.alive) return false;
    const body = [...str(topic), ...new TextEncoder().encode(payload)];
    this.ws.send(packet(T.PUBLISH, retain ? 1 : 0, body));
    return true;
  }

  _feed(chunk) {
    const b = new Uint8Array(this.buf.length + chunk.length); b.set(this.buf); b.set(chunk, this.buf.length); this.buf = b;
    while (this.buf.length >= 2) {
      const type = this.buf[0] >> 4, flags = this.buf[0] & 15;
      let mult = 1, len = 0, i = 1;
      for (; i < this.buf.length; i++) { const byte = this.buf[i]; len += (byte & 127) * mult; mult *= 128; if (!(byte & 0x80)) { i++; break; } if (mult > 128 ** 3) return; }
      if (this.buf.length < i + len) return; // wait for more data
      const body = this.buf.slice(i, i + len);
      this.buf = this.buf.slice(i + len);
      this._handle(type, flags, body);
    }
  }
  _handle(type, flags, body) {
    if (type === T.CONNACK) {
      if (body[1] !== 0) { this.dispatchEvent(new CustomEvent('error', { detail: 'broker refused connection (code ' + body[1] + ')' })); return; }
      this.alive = true; this.subs.forEach(t => this._sub(t));
      this._ping = setInterval(() => this.alive && this.ws.send(packet(T.PINGREQ, 0, [])), 15000);
      this.dispatchEvent(new Event('online'));
    } else if (type === T.PUBLISH) {
      const tlen = (body[0] << 8) | body[1];
      const topic = new TextDecoder().decode(body.slice(2, 2 + tlen));
      const payload = new TextDecoder().decode(body.slice(2 + tlen));
      this.dispatchEvent(new CustomEvent('message', { detail: { topic, payload, retained: !!(flags & 1) } }));
    }
    // SUBACK / PINGRESP: nothing to do at QoS 0
  }
}

/** Encodes a raw CONNECT packet for tests, without opening a socket. */
export function _testEncodeConnect(clientId) { return packet(T.CONNECT, 0, [...str('MQTT'), 4, 2, ...u16(30), ...str(clientId)]); }
export function _testEncodePublish(topic, payload, retain) { return packet(T.PUBLISH, retain ? 1 : 0, [...str(topic), ...new TextEncoder().encode(payload)]); }
