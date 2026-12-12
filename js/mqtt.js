// Minimal MQTT 3.1.1 client over a WebSocket, QoS 0 only (publish/subscribe/retain/keepalive).
// No dependency: the broker's wire format is simple enough to hand-roll and keep auditable.
const T = { CONNECT: 1, CONNACK: 2, PUBLISH: 3, SUBSCRIBE: 8, SUBACK: 9, PINGREQ: 12, PINGRESP: 13, DISCONNECT: 14 };

function encLen(n) { const o = []; do { let b = n % 128; n = n >> 7; if (n > 0) b |= 0x80; o.push(b); } while (n > 0); return o; }
function u16(n) { return [n >> 8 & 255, n & 255]; }
function str(s) { const b = [...new TextEncoder().encode(s)]; return [...u16(b.length), ...b]; }
function packet(type, flags, body) { return new Uint8Array([(type << 4) | flags, ...encLen(body.length), ...body]); }

export class MqttClient extends EventTarget {
  constructor(url, clientId) { super(); this.url = url; this.clientId = clientId; this.ws = null; this.alive = false; this.buf = new Uint8Array(0); this.subs = new Set(); this.closed = false; this._pid = 1; }

  connect() {
    if (this.closed) return;
    clearTimeout(this._reconnectTimer);
    try { this.ws?.close(); } catch {} // defensive: never leave a previous socket's handlers racing a new one
    this.ws = new WebSocket(this.url, 'mqtt');
    this.ws.binaryType = 'arraybuffer';
    this.ws.onopen = () => {
      const flags = 0x02; // clean session
      const body = [...str('MQTT'), 4, flags, ...u16(30), ...str(this.clientId)];
      this.ws.send(packet(T.CONNECT, 0, body));
    };
    this.ws.onmessage = e => this._feed(new Uint8Array(e.data));
    this.ws.onclose = () => { this.alive = false; clearInterval(this._ping); if (!this.closed) this._reconnectTimer = setTimeout(() => this.connect(), 4000); this.dispatchEvent(new Event('offline')); };
    this.ws.onerror = () => {};
  }
  close() { this.closed = true; clearInterval(this._ping); try { this.ws?.send(packet(T.DISCONNECT, 0, [])); } catch {} try { this.ws?.close(); } catch {} }

  /** Forces an immediate reconnect attempt instead of waiting out the automatic backoff timer.
   *  Safe to call whether the socket is mid-connect, stuck, or already closed. */
  reconnectNow() {
    if (this.closed) return;
    clearTimeout(this._reconnectTimer);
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
