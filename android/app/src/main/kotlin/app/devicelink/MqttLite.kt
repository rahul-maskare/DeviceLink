package app.devicelink

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.util.concurrent.TimeUnit
import kotlin.random.Random

/**
 * Minimal MQTT 3.1.1 client over an OkHttp WebSocket. QoS 0 only: enough to publish and
 * subscribe to small retained JSON envelopes on a free public broker. Mirrors web/js/mqtt.js
 * byte-for-byte so both sides speak the same wire format.
 */
class MqttLite(private val url: String, private val clientId: String = "dlapp-" + Random.nextLong().toString(36)) {
    interface Listener {
        fun onOnline() {}
        fun onOffline() {}
        fun onMessage(topic: String, payload: String, retained: Boolean) {}
    }

    private val client = OkHttpClient.Builder().pingInterval(0, TimeUnit.SECONDS).build()
    private var ws: WebSocket? = null
    private var buf = ByteArray(0)
    private val subs = linkedSetOf<String>()
    @Volatile var alive = false; private set
    @Volatile private var closed = false
    var listener: Listener? = null
    private val h = android.os.Handler(android.os.Looper.getMainLooper())
    private var pingTask: Runnable? = null

    companion object {
        private const val CONNECT = 1; private const val CONNACK = 2; private const val PUBLISH = 3
        private const val SUBSCRIBE = 8; private const val PINGREQ = 12; private const val DISCONNECT = 14
        private fun encLen(nIn: Int): List<Int> { var n = nIn; val o = mutableListOf<Int>()
            do { var b = n % 128; n /= 128; if (n > 0) b = b or 0x80; o.add(b) } while (n > 0); return o }
        private fun u16(n: Int) = byteArrayOf((n shr 8).toByte(), n.toByte())
        private fun str(s: String): ByteArray { val b = s.toByteArray(Charsets.UTF_8); return u16(b.size) + b }
        private fun packet(type: Int, flags: Int, body: ByteArray): ByteArray {
            val head = byteArrayOf(((type shl 4) or flags).toByte()) + encLen(body.size).map { it.toByte() }.toByteArray()
            return head + body
        }
    }

    fun connect() {
        if (closed) return
        val req = Request.Builder().url(url).build()
        ws = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val body = str("MQTT") + byteArrayOf(4, 0x02) + u16(30) + str(clientId)
                webSocket.send(ByteString.of(*packet(CONNECT, 0, body)))
            }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) { feed(bytes.toByteArray()) }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = onDown()
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = onDown()
        })
    }

    private fun onDown() {
        alive = false
        pingTask?.let { h.removeCallbacks(it) }
        listener?.onOffline()
        if (!closed) h.postDelayed({ connect() }, 4000)
    }

    fun close() {
        closed = true
        pingTask?.let { h.removeCallbacks(it) }
        try { ws?.send(ByteString.of(*packet(DISCONNECT, 0, ByteArray(0)))) } catch (_: Exception) {}
        try { ws?.close(1000, null) } catch (_: Exception) {}
    }

    fun subscribe(topic: String) { subs.add(topic); if (alive) doSub(topic) }
    private var pid = 1
    private fun doSub(topic: String) {
        val id = (pid++) and 0xffff
        ws?.send(ByteString.of(*packet(SUBSCRIBE, 2, u16(id) + str(topic) + byteArrayOf(0))))
    }

    fun publish(topic: String, payload: String, retain: Boolean = false): Boolean {
        if (!alive) return false
        val body = str(topic) + payload.toByteArray(Charsets.UTF_8)
        ws?.send(ByteString.of(*packet(PUBLISH, if (retain) 1 else 0, body)))
        return true
    }

    private fun feed(chunk: ByteArray) {
        buf += chunk
        while (buf.size >= 2) {
            val type = (buf[0].toInt() and 0xff) shr 4
            val flags = buf[0].toInt() and 0x0f
            var mult = 1; var len = 0; var i = 1; var complete = false
            while (i < buf.size) {
                val b = buf[i].toInt() and 0xff
                len += (b and 0x7f) * mult; mult *= 128; i++
                if (b and 0x80 == 0) { complete = true; break }
                if (mult > 128 * 128 * 128) return
            }
            if (!complete) return
            if (buf.size < i + len) return
            val body = buf.copyOfRange(i, i + len)
            buf = buf.copyOfRange(i + len, buf.size)
            handle(type, flags, body)
        }
    }

    private fun handle(type: Int, flags: Int, body: ByteArray) {
        when (type) {
            CONNACK -> {
                if (body.size < 2 || body[1].toInt() != 0) return
                alive = true
                subs.forEach { doSub(it) }
                pingTask = object : Runnable { override fun run() { if (alive) { ws?.send(ByteString.of(*packet(PINGREQ, 0, ByteArray(0)))); h.postDelayed(this, 15000) } } }
                h.postDelayed(pingTask!!, 15000)
                listener?.onOnline()
            }
            PUBLISH -> {
                val tlen = ((body[0].toInt() and 0xff) shl 8) or (body[1].toInt() and 0xff)
                val topic = String(body, 2, tlen, Charsets.UTF_8)
                val payload = String(body, 2 + tlen, body.size - 2 - tlen, Charsets.UTF_8)
                listener?.onMessage(topic, payload, (flags and 1) == 1)
            }
        }
    }
}
