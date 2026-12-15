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
import org.webrtc.EglBase
import org.webrtc.VideoTrack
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
    /** Parts 5 & 6: camera/mic requests always ask — never remembered, unlike location. */
    val cameraRequest = MutableStateFlow<String?>(null)
    val micRequest = MutableStateFlow<String?>(null)
    val cameraActive = MutableStateFlow(false)
    val micActive = MutableStateFlow(false)
    val localVideoTrack = MutableStateFlow<VideoTrack?>(null)
    /** Priority 5/7: lost mode state, read by LostModeActivity and MainActivity. */
    val lostModeState = MutableStateFlow(Store.LostModeState(false))
    val chatUpdated = MutableStateFlow(0L) // bumped on every chat change, so the UI can refresh
    val fileProgress = MutableStateFlow<Pair<String, Int>?>(null) // (name, percent) while a transfer runs
    val sosStatus = MutableStateFlow<String?>(null)
    /** The currently-connected site's public key, so the UI can look up its chat history in Store. */
    val connectedSitePk = MutableStateFlow<String?>(null)
}
/** Shared GL context so the capture pipeline and the on-screen preview renderer agree. */
object MediaEgl { val base: EglBase by lazy { EglBase.create() } }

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
        const val ACTION_CAMERA_APPROVE = "app.devicelink.CAMERA_APPROVE"
        const val ACTION_CAMERA_DENY = "app.devicelink.CAMERA_DENY"
        const val ACTION_CAMERA_STOP_LOCAL = "app.devicelink.CAMERA_STOP_LOCAL"
        const val ACTION_CAMERA_SWITCH_LOCAL = "app.devicelink.CAMERA_SWITCH_LOCAL"
        const val ACTION_MIC_APPROVE = "app.devicelink.MIC_APPROVE"
        const val ACTION_MIC_DENY = "app.devicelink.MIC_DENY"
        const val ACTION_MIC_STOP_LOCAL = "app.devicelink.MIC_STOP_LOCAL"
        const val ACTION_SOS = "app.devicelink.SOS"
        /** Triggers SOS even if no SessionService is currently running (unlike command()), since an
         *  emergency should not depend on the app happening to be mid-session. */
        fun sos(ctx: Context, message: String) {
            ctx.startService(Intent(ctx, SessionService::class.java).setAction(ACTION_SOS).putExtra("message", message))
        }
        private const val ACTION_SEND_CHAT = "app.devicelink.SEND_CHAT"
        private const val ACTION_SEND_FILE = "app.devicelink.SEND_FILE"
        fun sendChatRequest(ctx: Context, text: String) {
            if (running) ctx.startService(Intent(ctx, SessionService::class.java).setAction(ACTION_SEND_CHAT).putExtra("text", text))
        }
        /** Files go through a short-lived cache file (Binder transactions have a ~1MB limit, so raw
         *  bytes cannot always ride in the Intent extras for larger files). */
        fun sendFileRequest(ctx: Context, name: String, mime: String, bytes: ByteArray) {
            if (!running) return
            val f = java.io.File(ctx.cacheDir, "dl_send_" + System.currentTimeMillis())
            f.writeBytes(bytes)
            ctx.startService(Intent(ctx, SessionService::class.java).setAction(ACTION_SEND_FILE).putExtra("path", f.absolutePath).putExtra("name", name).putExtra("mime", mime))
        }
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
    private var media: MediaController? = null
    private var pendingCameraId: String? = null
    private var pendingMicId: String? = null
    private var incomingFile: IncomingFile? = null
    private var sendingFileName: String? = null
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
        val lm = store.lostMode
        Bus.lostModeState.value = lm
        if (lm.enabled) launchLostModeScreen()
        startGeofenceLoop()
    }

    // ---------- Priority 7: geofence (periodic check while this service runs — see README) ----------
    private fun startGeofenceLoop() {
        val tick = object : Runnable {
            override fun run() {
                if (store.geofences.isNotEmpty()) {
                    val loc = SosSender.bestEffortLocation(this@SessionService)
                    if (loc != null) {
                        val (events, next) = GeofenceMath.checkTransitions(store.geofences, loc.latitude, loc.longitude, store.geofenceInsideState)
                        store.geofenceInsideState = next.toMutableMap()
                        events.forEach { (f, type) ->
                            val evt = JSONObject().put("t", "geofence-event").put("id", f.id).put("name", f.name).put("type", type)
                            if (connected) send(evt) else store.pendingGeofenceEvents = store.pendingGeofenceEvents + evt.toString()
                        }
                    }
                }
                h.postDelayed(this, 120_000) // every 2 minutes — a lightweight poll, not true OS-level geofencing
            }
        }
        h.postDelayed(tick, 10_000)
    }
    private fun launchLostModeScreen() {
        val full = PendingIntent.getActivity(this, 42, Intent(this, LostModeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel("lostmode", "Lost mode", NotificationManager.IMPORTANCE_HIGH))
        nm.notify(4, NotificationCompat.Builder(this, "lostmode").setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("Lost mode is on").setFullScreenIntent(full, true).setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MAX).setCategory(NotificationCompat.CATEGORY_CALL).build())
        try { startActivity(Intent(this, LostModeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (_: Exception) {}
    }

    override fun onStartCommand(i: Intent?, flags: Int, startId: Int): Int {
        when (i?.action) {
            ACTION_START -> {
                stopRelay()
                startFg("Preparing connection…")
                h.removeCallbacksAndMessages(null); tearDown()
                ended = false; connected = false; published = false; autoMode = false; viaCode = null
                begin(i?.getStringExtra("offer") ?: "", i?.getBooleanExtra("approved", false) ?: false)
            }
            ACTION_CODE -> {
                stopRelay()
                startFg("Looking up the code…")
                h.removeCallbacksAndMessages(null); tearDown()
                ended = false; connected = false; published = false; autoMode = false
                lookupCode(i?.getStringExtra("code")?.trim()?.replace(Regex("[^0-9]"), "") ?: "")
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
            ACTION_CAMERA_APPROVE -> approveCamera()
            ACTION_CAMERA_DENY -> { pendingCameraId?.let { send(JSONObject().put("t", "camera-denied").put("id", it)) }; pendingCameraId = null; Bus.cameraRequest.value = null }
            ACTION_CAMERA_STOP_LOCAL -> stopCameraFeature("phone")
            ACTION_CAMERA_SWITCH_LOCAL -> media?.switchCamera()
            ACTION_MIC_APPROVE -> approveMic()
            ACTION_MIC_DENY -> { pendingMicId?.let { send(JSONObject().put("t", "mic-denied").put("id", it)) }; pendingMicId = null; Bus.micRequest.value = null }
            ACTION_MIC_STOP_LOCAL -> stopMicFeature("phone")
            ACTION_SEND_CHAT -> i?.getStringExtra("text")?.let { sendChat(it) }
            ACTION_SEND_FILE -> {
                val path = i?.getStringExtra("path"); val name = i?.getStringExtra("name") ?: "file"; val mime = i?.getStringExtra("mime") ?: "application/octet-stream"
                if (path != null) { val f = java.io.File(path); val bytes = try { f.readBytes() } catch (_: Exception) { null }; f.delete(); if (bytes != null) sendFile(name, mime, bytes) }
            }
            ACTION_SOS -> {
                val message = i?.getStringExtra("message") ?: "SOS triggered from DeviceLink."
                triggerSos(message)
                if (!running || ended) h.postDelayed({ if (ended) { stopForeground(STOP_FOREGROUND_REMOVE); stopSelf() } }, 500)
            }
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
        if (code.length != 6) {
            end("The pairing code is always exactly 6 digits (e.g. 482 913). Check the website and try again.", null, resume = true); return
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
                if (b.binary) { h.post { onFileChunk(bytes) } }
                else { val s = String(bytes); h.post { onMsg(s) } }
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
        Bus.connectedSitePk.value = sitePk
        notify((if (autoMode) "Connected automatically to " else "Connected to ") + siteLabel, listening = false)
        h.postDelayed(watchdog, 5000)
        startStatusLoop()
        val pending = store.pendingGeofenceEvents
        if (pending.isNotEmpty()) { pending.forEach { try { send(JSONObject(it)) } catch (_: Exception) {} }; store.pendingGeofenceEvents = emptyList() }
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
            "camera-request" -> { pendingCameraId = m.optString("id"); Bus.cameraRequest.value = siteLabel } // always asks — no remembered option for camera
            "camera-stop" -> stopCameraFeature("site")
            "camera-switch" -> media?.switchCamera()
            "mic-request" -> { pendingMicId = m.optString("id"); Bus.micRequest.value = siteLabel }
            "mic-stop" -> stopMicFeature("site")
            "renegotiate-answer" -> media?.applyRemoteAnswer(m.optString("sdp"))
            "chat" -> {
                val id = m.optString("id"); val text = m.optString("text")
                store.appendChat(sitePk, Store.ChatMsg(id, "site", text, m.optLong("ts", System.currentTimeMillis())))
                Bus.chatUpdated.value = System.currentTimeMillis()
                send(JSONObject().put("t", "chat-ack").put("id", id))
            }
            "chat-ack" -> Bus.chatUpdated.value = System.currentTimeMillis()
            "file-meta" -> {
                incomingFile = IncomingFile(m.optString("name"), m.optLong("size"), m.optString("mime"))
                Bus.fileProgress.value = m.optString("name") to 0
            }
            "file-done" -> {
                val f = incomingFile ?: return
                val uri = f.save(this)
                Bus.fileProgress.value = null
                notify((if (autoMode) "Connected automatically to " else "Connected to ") + siteLabel, listening = false)
                if (uri != null) {
                    val nm = getSystemService(NotificationManager::class.java)
                    nm.notify(5, NotificationCompat.Builder(this, CH).setSmallIcon(R.drawable.ic_stat)
                        .setContentTitle("File received: " + f.name).setAutoCancel(true).build())
                }
                incomingFile = null
            }
            "geofence-set" -> {
                val arr = m.optJSONArray("geofences") ?: org.json.JSONArray()
                store.geofences = (0 until arr.length()).map {
                    val o = arr.getJSONObject(it)
                    Store.Geofence(o.getString("id"), o.getString("name"), o.getDouble("lat"), o.getDouble("lng"), o.getDouble("radiusM"), o.getBoolean("alertEnter"), o.getBoolean("alertExit"))
                }
            }
            "lost-mode-enable" -> {
                val lm = Store.LostModeState(true, m.optString("title"), m.optString("message"), m.optString("phone"))
                store.lostMode = lm; Bus.lostModeState.value = lm
                launchLostModeScreen()
                send(JSONObject().put("t", "lost-mode-enabled"))
            }
            "lost-mode-disable" -> {
                val lm = Store.LostModeState(false)
                store.lostMode = lm; Bus.lostModeState.value = lm
                send(JSONObject().put("t", "lost-mode-disabled"))
            }
        }
    }

    // ---------- Priority 10: SOS ----------
    private fun triggerSos(message: String) {
        val loc = SosSender.bestEffortLocation(this)
        val locText = if (loc != null) " Location: https://maps.google.com/?q=${loc.latitude},${loc.longitude}" else " (no location fix available)"
        val contacts = store.sosContacts
        val smsOk = SosSender.sendSms(this, contacts, message + locText)
        val notifiedSite = connected && run {
            val o = JSONObject().put("t", "sos").put("message", message).put("ts", System.currentTimeMillis())
            if (loc != null) o.put("lat", loc.latitude).put("lng", loc.longitude).put("accuracy", loc.accuracy)
            send(o); true
        }
        store.appendSos(Store.SosRecord(System.currentTimeMillis(), message, if (smsOk) contacts.size else 0, notifiedSite))
        Bus.sosStatus.value = when {
            contacts.isEmpty() && !notifiedSite -> "No SOS contacts configured and no site connected — add a contact in Settings."
            else -> "SOS sent" + (if (smsOk) " via SMS to ${contacts.size} contact(s)" else "") + (if (notifiedSite) " and to the connected site" else "")
        }
    }

    private fun onFileChunk(bytes: ByteArray) {
        val f = incomingFile ?: return
        f.addChunk(bytes)
        Bus.fileProgress.value = f.name to if (f.size > 0) (100 * f.received / f.size).toInt() else 0
    }

    /** Sends a file the phone's user picked, chunked, over the DataChannel. */
    fun sendFile(name: String, mime: String, bytes: ByteArray) {
        if (!connected) return
        sendingFileName = name
        val fileId = java.util.UUID.randomUUID().toString()
        send(JSONObject().put("t", "file-meta").put("id", fileId).put("name", name).put("size", bytes.size).put("mime", mime))
        val chunkSize = 16 * 1024
        var off = 0
        while (off < bytes.size) {
            val end = minOf(off + chunkSize, bytes.size)
            try { dc?.send(DataChannel.Buffer(java.nio.ByteBuffer.wrap(bytes.copyOfRange(off, end)), true)) } catch (_: Exception) { break }
            off = end
            Bus.fileProgress.value = name to (100 * off / bytes.size)
        }
        send(JSONObject().put("t", "file-done").put("id", fileId))
        Bus.fileProgress.value = null
        sendingFileName = null
    }

    /** Sends a chat message the phone's user typed. */
    fun sendChat(text: String) {
        if (!connected) return
        val id = java.util.UUID.randomUUID().toString(); val ts = System.currentTimeMillis()
        store.appendChat(sitePk, Store.ChatMsg(id, "phone", text, ts))
        Bus.chatUpdated.value = ts
        send(JSONObject().put("t", "chat").put("id", id).put("text", text).put("ts", ts))
    }

    // ---------- Parts 5 & 6: camera / mic ----------
    private fun ensureMedia(): MediaController? {
        val p = pc ?: return null
        if (media == null) media = MediaController(this, factory!!, MediaEgl.base, p) { send(it) }
        return media
    }
    private fun approveCamera() {
        val id = pendingCameraId ?: return
        Bus.cameraRequest.value = null
        val ok = ContextCompat.checkSelfPermission(this, android.Manifest.permission.CAMERA) == android.content.pm.PackageManager.PERMISSION_GRANTED
        if (!ok) { send(JSONObject().put("t", "camera-denied").put("id", id)); pendingCameraId = null; return }
        val m = ensureMedia()
        if (m != null && m.startCamera(false)) {
            Bus.cameraActive.value = true; Bus.localVideoTrack.value = m.localVideoTrack
            send(JSONObject().put("t", "camera-started").put("id", id).put("facing", m.facing))
        } else send(JSONObject().put("t", "camera-denied").put("id", id))
        pendingCameraId = null
    }
    private fun stopCameraFeature(reason: String) {
        media?.stopCamera()
        if (Bus.cameraActive.value) { Bus.cameraActive.value = false; Bus.localVideoTrack.value = null; send(JSONObject().put("t", "camera-stopped").put("reason", reason)) }
    }
    private fun approveMic() {
        val id = pendingMicId ?: return
        Bus.micRequest.value = null
        val ok = ContextCompat.checkSelfPermission(this, android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED
        if (!ok) { send(JSONObject().put("t", "mic-denied").put("id", id)); pendingMicId = null; return }
        val m = ensureMedia()
        if (m != null && m.startMic()) { Bus.micActive.value = true; send(JSONObject().put("t", "mic-started").put("id", id)) }
        else send(JSONObject().put("t", "mic-denied").put("id", id))
        pendingMicId = null
    }
    private fun stopMicFeature(reason: String) {
        media?.stopMic()
        if (Bus.micActive.value) { Bus.micActive.value = false; send(JSONObject().put("t", "mic-stopped").put("reason", reason)) }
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
        media?.stopAll(); media = null
        Bus.cameraActive.value = false; Bus.micActive.value = false; Bus.localVideoTrack.value = null
        pendingCameraId = null; pendingMicId = null; Bus.cameraRequest.value = null; Bus.micRequest.value = null
        incomingFile = null; sendingFileName = null; Bus.fileProgress.value = null
        Bus.connectedSitePk.value = null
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
        if (Build.VERSION.SDK_INT >= 29) startForeground(
            NID, n,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION or
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        )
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
