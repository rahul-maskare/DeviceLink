package app.devicelink

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import java.nio.ByteBuffer

/** What the UI shows. */
sealed interface Ui {
    data object Idle : Ui
    data class Working(val msg: String) : Ui
    data class Answer(val code: String, val sas: String, val site: String) : Ui
    data class Connected(val site: String, val sas: String, val since: Long, val auto: Boolean) : Ui
    data class Listening(val sites: List<String>) : Ui
    data class Ended(val msg: String) : Ui
}

object Bus {
    val ui = MutableStateFlow<Ui>(Ui.Idle)
    /** Part 4: a track-location request is awaiting on-phone approval (name of the requesting site). */
    val trackRequest = MutableStateFlow<String?>(null)
    val tracking = MutableStateFlow(false)
    val ringing = MutableStateFlow(false)
}

private open class SdpAdapter : SdpObserver {
    override fun onCreateSuccess(d: SessionDescription?) {}
    override fun onSetSuccess() {}
    override fun onCreateFailure(e: String?) {}
    override fun onSetFailure(e: String?) {}
}

private const val RELAY_URL = "wss://broker.emqx.io:8084/mqtt"

/**
 * Foreground service that owns the WebRTC connection. While it runs, a notification with STOP is
 * always visible. If the service is stopped or the app is force-stopped, the phone is Offline.
 *
 * Two ways in:
 *  - ACTION_START: a QR/pasted offer (first pairing, or a forced manual reconnect).
 *  - ACTION_LISTEN: background auto-reconnect for every already-paired site, over a free public
 *    relay. No approval dialog here — approval already happened once, during the QR pairing.
 */
class SessionService : Service() {
    companion object {
        const val ACTION_START = "app.devicelink.START"
        const val ACTION_CODE = "app.devicelink.CODE"
        const val ACTION_LISTEN = "app.devicelink.LISTEN"
        const val ACTION_STOP = "app.devicelink.STOP"
        const val ACTION_EMERGENCY = "app.devicelink.EMERGENCY"
        const val ACTION_REVOKE = "app.devicelink.REVOKE"
        const val ACTION_RING_STOP = "app.devicelink.RING_STOP"
        const val ACTION_TRACK_APPROVE = "app.devicelink.TRACK_APPROVE"
        const val ACTION_TRACK_APPROVE_ONCE = "app.devicelink.TRACK_APPROVE_ONCE"
        const val ACTION_RESET_LOCATION_MEMORY = "app.devicelink.RESET_LOCATION_MEMORY"
        const val ACTION_TRACK_DENY = "app.devicelink.TRACK_DENY"
        const val ACTION_TRACK_STOP_LOCAL = "app.devicelink.TRACK_STOP_LOCAL"
        private const val CH = "session"
        private const val NID = 1
        @Volatile var running = false
        private var rtcInit = false

        fun start(ctx: Context, offer: String, approved: Boolean) {
            ContextCompat.startForegroundService(
                ctx, Intent(ctx, SessionService::class.java).setAction(ACTION_START)
                    .putExtra("offer", offer).putExtra("approved", approved)
            )
        }
        /** Alternative to scanning: looks up the offer the website published under this short, typed code. */
        fun startWithCode(ctx: Context, code: String) {
            ContextCompat.startForegroundService(ctx, Intent(ctx, SessionService::class.java).setAction(ACTION_CODE).putExtra("code", code))
        }
        /** Called when the app is opened: resumes background auto-reconnect for paired sites. Harmless if already running. */
        fun listen(ctx: Context) {
            if (Store.get(ctx).sites().isEmpty()) return
            ContextCompat.startForegroundService(ctx, Intent(ctx, SessionService::class.java).setAction(ACTION_LISTEN))
        }
        /** Only acts if a session service is running (never starts one). */
        fun command(ctx: Context, action: String, pk: String? = null) {
            if (running) ctx.startService(Intent(ctx, SessionService::class.java).setAction(action).putExtra("pk", pk))
        }
    }

    private val h = Handler(Looper.getMainLooper())
    private lateinit var store: Store
    private var factory: PeerConnectionFactory? = null
    private var pc: PeerConnection? = null
    private var dc: DataChannel? = null
    private var ended = true
    private var connected = false
    private var published = false
    private var siteLabel = ""
    private var sitePk = ""
    private var alias = ""
    private var myPk = ""
    private var sas = ""
    private var offerSdp = ""
    private var autoMode = false
    private var viaCode: String? = null
    private val ring by lazy { RingController(applicationContext) }
    private var locationTracker: LocationTracker? = null
    private var statusTimer: Runnable? = null
    private var pendingTrackId: String? = null
    @Volatile private var lastRx = 0L

    // relay / listen state
    private var relay: MqttLite? = null
    private val listenTopics = HashMap<String, Site>() // offer-topic -> site
    private var activePairId: String? = null

    override fun onBind(i: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        store = Store.get(this); running = true
        getSystemService(NotificationManager::class.java)
            .createNotificationChannel(NotificationChannel(CH, "Active session", NotificationManager.IMPORTANCE_LOW))
    }

    override fun onStartCommand(i: Intent?, flags: Int, startId: Int): Int {
        when (i?.action) {
            ACTION_START -> {
                stopRelay()
                startFg("Preparing connection…")
                h.removeCallbacksAndMessages(null); tearDown()
                ended = false; connected = false; published = false; autoMode = false; viaCode = null
                begin(i.getStringExtra("offer") ?: "", i.getBooleanExtra("approved", false))
            }
            ACTION_CODE -> {
                stopRelay()
                startFg("Looking up the code…")
                h.removeCallbacksAndMessages(null); tearDown()
                ended = false; connected = false; published = false; autoMode = false
                lookupCode(i.getStringExtra("code")?.trim()?.uppercase()?.replace(Regex("[^0-9A-Z]"), "") ?: "")
            }
            ACTION_LISTEN -> if (ended) { startListening() }
            ACTION_STOP -> if (ended && relay == null) stopSelf() else {
                stopRelay()
                if (!ended) end("You stopped the session.", JSONObject().put("t", "bye").put("reason", "stopped"), resume = false)
                else { Bus.ui.value = Ui.Idle; stopForeground(STOP_FOREGROUND_REMOVE); stopSelf() }
            }
            ACTION_EMERGENCY -> {
                store.reapprove = true
                stopRelay()
                if (ended) { Bus.ui.value = Ui.Idle; stopForeground(STOP_FOREGROUND_REMOVE); stopSelf() }
                else end("Emergency disconnect. The next connection needs your approval again.", JSONObject().put("t", "bye").put("reason", "emergency"), resume = false)
            }
            ACTION_RING_STOP -> { ring.stop(); Bus.ringing.value = false; send(JSONObject().put("t", "ring-stopped").put("reason", "phone")) }
            ACTION_TRACK_APPROVE -> approveTrack(remember = true)
            ACTION_TRACK_APPROVE_ONCE -> approveTrack(remember = false)
            ACTION_RESET_LOCATION_MEMORY -> { val pk = i?.getStringExtra("pk"); store.find(pk ?: "")?.let { store.put(it.copy(locationRemembered = false)) } }
            ACTION_TRACK_DENY -> { pendingTrackId?.let { send(JSONObject().put("t", "track-denied").put("id", it)) }; pendingTrackId = null; Bus.trackRequest.value = null }
            ACTION_TRACK_STOP_LOCAL -> stopTracking("phone")
            ACTION_REVOKE -> {
                val pk = i?.getStringExtra("pk")
                listenTopics.entries.removeAll { it.value.pk == pk }
                if (!ended && pk == sitePk) end("Access revoked on this phone.", JSONObject().put("t", "revoked"), resume = true)
                else if (ended && relay != null) resubscribeAll()
                else if (ended) stopSelf()
            }
            else -> if (ended && relay == null) stopSelf()
        }
        return START_STICKY
    }

    // ---------- relay / listen (automatic background reconnection) ----------
    private fun startListening() {
        resubscribeAll()
        if (relay == null) {
            val r = MqttLite(RELAY_URL)
            relay = r
            r.listener = object : MqttLite.Listener {
                override fun onOnline() { h.post { resubscribeAll() } }
                override fun onOffline() { h.post { if (ended) Bus.ui.value = Ui.Listening(listenTopics.values.map { it.label }) } }
                override fun onMessage(topic: String, payload: String, retained: Boolean) { h.post { onRelayMessage(topic, payload) } }
            }
            r.connect()
        }
        val notifText = "Waiting to reconnect (" + store.sites().size + " site" + (if (store.sites().size == 1) "" else "s") + ")"
        if (Build.VERSION.SDK_INT >= 29) startForeground(NID, buildNotif(notifText, listening = true), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        else startForeground(NID, buildNotif(notifText, listening = true))
        Bus.ui.value = Ui.Listening(store.sites().map { it.label })
    }

    private fun resubscribeAll() {
        listenTopics.clear()
        for (s in store.sites()) {
            val id = Crypto.pairId(s.pk, Crypto.ensureKey(s.alias))
            listenTopics["dl/$id/offer"] = s
            relay?.subscribe("dl/$id/offer")
        }
    }

    private fun stopRelay() { relay?.close(); relay = null; listenTopics.clear(); activePairId = null }

    private fun onRelayMessage(topic: String, payload: String) {
        if (!ended) return // already in an active session; ignore further offers until it ends
        val site = listenTopics[topic] ?: return
        try {
            val o = Crypto.parseOffer(payload)
            require(o.pk == site.pk) { "offer key does not match the trusted site key" } // reject any forged publish to this topic
            // Promote from listening to an active auto-connected session, re-using the normal WebRTC path.
            stopRelayButKeepClientRef()
            startFg("Reconnecting to ${site.label}…")
            ended = false; connected = false; published = false; autoMode = true
            alias = site.alias; myPk = Crypto.ensureKey(alias)
            sitePk = site.pk; siteLabel = site.label; offerSdp = o.sdp
            sas = Crypto.sas(o.pk, myPk)
            if (!rtcInit) {
                PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(applicationContext).createInitializationOptions())
                rtcInit = true
            }
            if (factory == null) factory = PeerConnectionFactory.builder().createPeerConnectionFactory()
            activePairId = Crypto.pairId(site.pk, myPk)
            answer()
        } catch (e: Exception) {
            // Malformed, stale, or forged offer on this topic: ignore silently and keep listening.
        }
    }
    /** Keep the MQTT connection open (to publish the answer / later resume listening) but stop treating incoming offers as new. */
    private fun stopRelayButKeepClientRef() { listenTopics.clear() }

    // ---------- pairing via typed short code (alternative to scanning the QR) ----------
    private fun lookupCode(code: String) {
        if (code.length != 8) {
            val hint = if (code.length == 12) " That looks like the site's key FINGERPRINT (3 groups of 4), not the pairing code — the actual code is the other one shown on the website, 2 groups of 4 characters."
                else " The pairing code is always 8 characters (shown as 2 groups of 4, e.g. QG39-97JM)."
            end("That doesn't look like a pairing code.$hint", null, resume = true); return
        }
        Bus.ui.value = Ui.Working("Looking up code $code…")
        val client = MqttLite(RELAY_URL)
        var done = false
        val timeout = Runnable { if (!done) { done = true; client.close(); h.post { end("No offer found for that code. It may have expired (10 minutes), already been used, or been typed wrong — double check it on the website.", null, resume = true) } } }
        client.listener = object : MqttLite.Listener {
            override fun onOnline() { client.subscribe("dl/pair/$code") }
            override fun onMessage(topic: String, payload: String, retained: Boolean) {
                if (done || payload.isEmpty()) return
                done = true; h.removeCallbacks(timeout)
                h.post {
                    viaCode = code; relayForCode = client
                    begin(payload, approved = false)
                }
            }
        }
        client.connect()
        h.postDelayed(timeout, 60_000)
    }
    private var relayForCode: MqttLite? = null

    // ---------- pairing (manual: QR / paste) ----------
    private fun begin(code: String, approved: Boolean) {
        try {
            Bus.ui.value = Ui.Working("Verifying the website's offer…")
            val o = Crypto.parseOffer(code)
            val known = store.find(o.pk)
            require((known != null && !store.reapprove) || approved) { "This site is not approved." }
            alias = known?.alias ?: Crypto.alias(o.pk)
            myPk = Crypto.ensureKey(alias)
            val now = System.currentTimeMillis()
            store.put(Site(o.pk, o.site, alias, known?.pairedAt ?: now, now))
            store.reapprove = false
            sitePk = o.pk; siteLabel = o.site; offerSdp = o.sdp
            sas = Crypto.sas(o.pk, myPk)
            Bus.ui.value = Ui.Working("Creating a secure answer…")
            if (!rtcInit) {
                PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(applicationContext).createInitializationOptions())
                rtcInit = true
            }
            if (factory == null) factory = PeerConnectionFactory.builder().createPeerConnectionFactory()
            answer()
        } catch (e: Exception) { end(e.message ?: "Pairing failed.", null, resume = true) }
    }

    private fun answer() {
        val cfg = PeerConnection.RTCConfiguration(store.stun.map { PeerConnection.IceServer.builder(it).createIceServer() }).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_ONCE
        }
        val p = factory!!.createPeerConnection(cfg, observer) ?: throw IllegalStateException("Could not create the connection.")
        pc = p
        p.setRemoteDescription(object : SdpAdapter() {
            override fun onSetSuccess() {
                p.createAnswer(object : SdpAdapter() {
                    override fun onCreateSuccess(d: SessionDescription?) {
                        p.setLocalDescription(object : SdpAdapter() {
                            override fun onSetSuccess() { h.postDelayed({ publish() }, 3500) } // fallback if gathering never completes
                            override fun onSetFailure(e: String?) { h.post { end("Could not apply answer: $e", null, resume = true) } }
                        }, d)
                    }
                    override fun onCreateFailure(e: String?) { h.post { end("Could not create answer: $e", null, resume = true) } }
                }, MediaConstraints())
            }
            override fun onSetFailure(e: String?) { h.post { end("The offer was rejected: $e", null, resume = true) } }
        }, SessionDescription(SessionDescription.Type.OFFER, offerSdp))
    }

    private fun publish() {
        if (ended || published) return
        val ld = pc?.localDescription ?: return
        published = true
        val sdp = ld.description
        val sig = Crypto.sign(alias, listOf("DLANSWER", Crypto.sha256hex(offerSdp), sdp).joinToString("\n"))
        val code = Crypto.pack(JSONObject().put("v", 1).put("k", "answer").put("pk", myPk).put("sig", sig).put("sdp", sdp))
        if (autoMode) {
            val id = activePairId ?: Crypto.pairId(sitePk, myPk)
            val ok = relay?.publish("dl/$id/answer", code, true) ?: false
            if (!ok) h.postDelayed({ publish() }, 1500) // relay not yet connected: retry shortly
            notify("Reconnecting to $siteLabel…", listening = false)
        } else if (viaCode != null) {
            val client = relayForCode
            val ok = client?.publish("dl/pair/${viaCode}/a", code, true) ?: false
            if (!ok) h.postDelayed({ publish() }, 1000)
            else client?.publish("dl/pair/${viaCode}", "", true) // single-use: clear so the code can't be replayed
            Bus.ui.value = Ui.Working("Connecting to $siteLabel…")
            notify("Connecting to $siteLabel…", listening = false)
        } else {
            Bus.ui.value = Ui.Answer(code, sas, siteLabel)
            notify("Pairing: show the answer QR to the website", listening = false)
            h.postDelayed({ if (!connected && !ended) end("Pairing timed out. Scan the website QR again.", null, resume = true) }, 180_000)
        }
    }

    private val observer = object : PeerConnection.Observer {
        override fun onSignalingChange(s: PeerConnection.SignalingState?) {}
        override fun onIceConnectionChange(s: PeerConnection.IceConnectionState?) {}
        override fun onIceConnectionReceivingChange(b: Boolean) {}
        override fun onIceGatheringChange(s: PeerConnection.IceGatheringState?) {
            if (s == PeerConnection.IceGatheringState.COMPLETE) h.post { publish() }
        }
        override fun onIceCandidate(c: IceCandidate?) {}
        override fun onIceCandidatesRemoved(c: Array<out IceCandidate>?) {}
        override fun onAddStream(s: MediaStream?) {}
        override fun onRemoveStream(s: MediaStream?) {}
        override fun onRenegotiationNeeded() {}
        override fun onDataChannel(ch: DataChannel) { attach(ch) }
        override fun onConnectionChange(s: PeerConnection.PeerConnectionState?) {
            h.post {
                when (s) {
                    PeerConnection.PeerConnectionState.FAILED, PeerConnection.PeerConnectionState.CLOSED ->
                        if (connected) end("Connection lost.", null, resume = true)
                    PeerConnection.PeerConnectionState.DISCONNECTED -> h.postDelayed({
                        if (connected && pc?.connectionState() != PeerConnection.PeerConnectionState.CONNECTED) end("Connection lost.", null, resume = true)
                    }, 30_000)
                    else -> {}
                }
            }
        }
    }

    // ---------- data channel ----------
    private fun attach(ch: DataChannel) {
        dc = ch
        ch.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(p: Long) {}
            override fun onStateChange() {
                when (ch.state()) {
                    DataChannel.State.OPEN -> h.post { onOpen() }
                    DataChannel.State.CLOSED -> h.post { if (!ended) end("The website closed the connection.", null, resume = true) }
                    else -> {}
                }
            }
            override fun onMessage(b: DataChannel.Buffer) {
                val bytes = ByteArray(b.data.remaining()); b.data.get(bytes)
                val s = String(bytes); h.post { onMsg(s) }
            }
        })
        if (ch.state() == DataChannel.State.OPEN) h.post { onOpen() }
    }

    private fun onOpen() {
        if (connected || ended) return
        connected = true; lastRx = System.currentTimeMillis()
        relayForCode?.let { it.close(); relayForCode = null }
        store.find(sitePk)?.let { store.put(it.copy(lastSeen = lastRx)) }
        send(JSONObject().put("t", "hello").put("v", 1).put("model", "${Build.MANUFACTURER} ${Build.MODEL}").put("android", Build.VERSION.RELEASE))
        Bus.ui.value = Ui.Connected(siteLabel, sas, lastRx, autoMode)
        notify((if (autoMode) "Connected automatically to " else "Connected to ") + siteLabel, listening = false)
        h.postDelayed(watchdog, 5000)
        startStatusLoop()
    }

    private val watchdog = object : Runnable {
        override fun run() {
            if (ended) return
            if (System.currentTimeMillis() - lastRx > 20_000) end("Connection lost: no heartbeat from the website.", null, resume = true)
            else h.postDelayed(this, 5000)
        }
    }

    private fun onMsg(s: String) {
        lastRx = System.currentTimeMillis()
        val m = try { JSONObject(s) } catch (_: Exception) { return }
        when (m.optString("t")) {
            "ping" -> send(JSONObject().put("t", "pong").put("n", m.opt("n")))
            "bye", "revoked" -> end("The website ended the session.", null, resume = true)
            "notify" -> {
                val id = m.optString("id")
                NotifyDeliver.show(this, m.optString("title", "DeviceLink"), m.optString("body", ""), m.optString("importance") == "important", id.hashCode())
                send(JSONObject().put("t", "notify-ack").put("id", id).put("ts", System.currentTimeMillis()))
            }
            "ring" -> { if (ring.start()) { Bus.ringing.value = true; send(JSONObject().put("t", "ring-ack").put("id", m.optString("id"))) } }
            "ring-stop" -> { ring.stop(); Bus.ringing.value = false; send(JSONObject().put("t", "ring-stopped").put("reason", "site")) }
            "track-request" -> {
                val id = m.optString("id")
                val remembered = store.find(sitePk)?.locationRemembered == true
                if (remembered) { pendingTrackId = id; approveTrack(remember = true) }
                else { pendingTrackId = id; Bus.trackRequest.value = siteLabel }
            }
            "track-stop" -> stopTracking("site")
        }
    }

    // ---------- Part 2: periodic status ----------
    private fun startStatusLoop() {
        val tick = object : Runnable {
            override fun run() {
                if (!connected) return
                send(StatusCollector.collect(this@SessionService))
                h.postDelayed(this, 30_000)
            }
        }
        statusTimer = tick
        send(StatusCollector.collect(this)) // immediately, then every 30s
        h.postDelayed(tick, 30_000)
    }

    // ---------- Part 4: live location ----------
    private fun approveTrack(remember: Boolean) {
        val id = pendingTrackId ?: return
        Bus.trackRequest.value = null
        if (remember) store.find(sitePk)?.let { store.put(it.copy(locationRemembered = true)) }
        val tracker = LocationTracker(this) { lat, lng, acc ->
            send(JSONObject().put("t", "location").put("lat", lat).put("lng", lng).put("accuracy", acc).put("ts", System.currentTimeMillis()))
        }
        if (tracker.start()) {
            locationTracker = tracker; Bus.tracking.value = true
            send(JSONObject().put("t", "track-approved").put("id", id))
            notify("Connected to $siteLabel — sharing location", listening = false)
        } else {
            send(JSONObject().put("t", "track-denied").put("id", id)) // permission not actually granted on this phone
        }
        pendingTrackId = null
    }
    private fun stopTracking(reason: String) {
        locationTracker?.stop(); locationTracker = null
        if (Bus.tracking.value) { Bus.tracking.value = false; send(JSONObject().put("t", "track-stopped").put("reason", reason)) }
        if (!ended) notify((if (autoMode) "Connected automatically to " else "Connected to ") + siteLabel, listening = false)
    }

    private fun send(o: JSONObject) {
        try { dc?.send(DataChannel.Buffer(ByteBuffer.wrap(o.toString().toByteArray()), false)) } catch (_: Exception) {}
    }

    // ---------- teardown ----------
    /** resume: when true and this phone has paired sites, the service drops back into background
     *  LISTEN mode instead of fully stopping, so auto-reconnect keeps working after a blip. */
    private fun end(msg: String, bye: JSONObject?, resume: Boolean) {
        if (ended) return
        ended = true; connected = false
        h.removeCallbacksAndMessages(null)
        if (bye != null) send(bye)
        Bus.ui.value = Ui.Ended(msg)
        h.postDelayed({
            tearDown()
            if (resume && store.sites().isNotEmpty() && !store.reapprove) startListening()
            else { stopRelay(); stopForeground(STOP_FOREGROUND_REMOVE); stopSelf() }
        }, 400)
    }

    private fun tearDown() {
        try { dc?.unregisterObserver(); dc?.close(); dc?.dispose() } catch (_: Exception) {}
        try { pc?.close(); pc?.dispose() } catch (_: Exception) {}
        dc = null; pc = null
        relayForCode?.let { try { it.close() } catch (_: Exception) {} }; relayForCode = null; viaCode = null
        statusTimer?.let { h.removeCallbacks(it) }; statusTimer = null
        locationTracker?.stop(); locationTracker = null; Bus.tracking.value = false
        ring.stop(); Bus.ringing.value = false
        pendingTrackId = null; Bus.trackRequest.value = null
    }

    override fun onDestroy() {
        h.removeCallbacksAndMessages(null)
        tearDown(); stopRelay()
        try { factory?.dispose() } catch (_: Exception) {}
        if (!ended) Bus.ui.value = Ui.Ended("The session service was stopped.")
        running = false
        super.onDestroy()
    }

    // ---------- notification ----------
    // Always include the location type alongside connectedDevice: a track-request can arrive at any
    // point during an active session, and Android 14+ checks the foreground service's declared type
    // at the moment it actually touches location, not just once at startup.
    private fun startFg(text: String) {
        val n = buildNotif(text, listening = false)
        if (Build.VERSION.SDK_INT >= 29) startForeground(NID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
        else startForeground(NID, n)
    }
    private fun notify(text: String, listening: Boolean) = getSystemService(NotificationManager::class.java).notify(NID, buildNotif(text, listening))

    private fun buildNotif(text: String, listening: Boolean): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        fun act(a: String, code: Int) = PendingIntent.getService(
            this, code, Intent(this, SessionService::class.java).setAction(a), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val b = NotificationCompat.Builder(this, CH)
            .setSmallIcon(R.drawable.ic_stat).setContentTitle(if (listening) "DeviceLink: waiting to reconnect" else "DeviceLink session active")
            .setContentText(text).setOngoing(true).setContentIntent(open).setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, "STOP", act(ACTION_STOP, 1))
        if (!listening) b.addAction(0, "Emergency disconnect", act(ACTION_EMERGENCY, 2))
        return b.build()
    }
}
