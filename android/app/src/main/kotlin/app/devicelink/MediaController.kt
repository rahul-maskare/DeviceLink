package app.devicelink

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.webrtc.Camera1Enumerator
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraVideoCapturer
import org.webrtc.EglBase
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoTrack

/**
 * Parts 5 & 6: adds/removes a live camera or microphone track on the ALREADY-connected
 * PeerConnection, renegotiating over the existing DataChannel (see SessionService) rather than
 * through the pairing/relay mechanism, which is only for the initial handshake.
 */
class MediaController(
    private val ctx: Context,
    private val factory: PeerConnectionFactory,
    private val eglBase: EglBase,
    private val pc: PeerConnection,
    private val sendJson: (org.json.JSONObject) -> Unit,
) {
    private val h = Handler(Looper.getMainLooper())
    private var videoCapturer: CameraVideoCapturer? = null
    private var surfaceHelper: SurfaceTextureHelper? = null
    private var videoSender: org.webrtc.RtpSender? = null
    private var audioSender: org.webrtc.RtpSender? = null
    var cameraActive = false; private set
    var micActive = false; private set
    var facing = "back"; private set
    var localVideoTrack: VideoTrack? = null; private set

    private fun renegotiate(onDone: () -> Unit) {
        pc.createOffer(object : SdpObserver {
            override fun onCreateSuccess(desc: SessionDescription) {
                pc.setLocalDescription(object : SdpObserver {
                    override fun onSetSuccess() { h.post { sendJson(org.json.JSONObject().put("t", "renegotiate-offer").put("sdp", desc.description)); onDone() } }
                    override fun onSetFailure(e: String?) {}
                    override fun onCreateSuccess(d: SessionDescription?) {}
                    override fun onCreateFailure(e: String?) {}
                }, desc)
            }
            override fun onCreateFailure(e: String?) {}
            override fun onSetSuccess() {}
            override fun onSetFailure(e: String?) {}
        }, MediaConstraints())
    }

    /** Call when a 'renegotiate-answer' arrives from the website (it only ever answers, never offers). */
    fun applyRemoteAnswer(sdp: String) {
        pc.setRemoteDescription(object : SdpObserver {
            override fun onSetSuccess() {}
            override fun onSetFailure(e: String?) {}
            override fun onCreateSuccess(d: SessionDescription?) {}
            override fun onCreateFailure(e: String?) {}
        }, SessionDescription(SessionDescription.Type.ANSWER, sdp))
    }

    private fun pickCameraName(wantFront: Boolean, enumerator: org.webrtc.CameraEnumerator): String? {
        for (name in enumerator.deviceNames) {
            val isFront = enumerator.isFrontFacing(name)
            if (isFront == wantFront) return name
        }
        return enumerator.deviceNames.firstOrNull()
    }

    /** Starts the camera, visibly, and renegotiates the connection to carry it. */
    fun startCamera(wantFront: Boolean = false): Boolean {
        if (cameraActive) return true
        val enumerator: org.webrtc.CameraEnumerator = if (Camera2Enumerator.isSupported(ctx)) Camera2Enumerator(ctx) else Camera1Enumerator(false)
        val name = pickCameraName(wantFront, enumerator) ?: return false
        val capturer = enumerator.createCapturer(name, null) ?: return false
        val helper = SurfaceTextureHelper.create("DeviceLinkCapture", eglBase.eglBaseContext)
        val source = factory.createVideoSource(false)
        capturer.initialize(helper, ctx, source.capturerObserver)
        try { capturer.startCapture(1280, 720, 24) } catch (_: Exception) { capturer.dispose(); helper.dispose(); return false }
        val track = factory.createVideoTrack("dl_video_" + System.currentTimeMillis(), source)
        videoSender = pc.addTrack(track, listOf("dl_stream"))
        videoCapturer = capturer; surfaceHelper = helper; localVideoTrack = track
        cameraActive = true; facing = if (wantFront) "front" else "back"
        renegotiate {}
        return true
    }
    fun switchCamera() {
        val cap = videoCapturer ?: return
        cap.switchCamera(object : CameraVideoCapturer.CameraSwitchHandler {
            override fun onCameraSwitchDone(isFrontNow: Boolean) { facing = if (isFrontNow) "front" else "back" }
            override fun onCameraSwitchError(e: String?) {}
        })
    }
    fun stopCamera() {
        if (!cameraActive) return
        cameraActive = false
        try { videoCapturer?.stopCapture() } catch (_: Exception) {}
        videoSender?.let { pc.removeTrack(it) }
        videoCapturer?.dispose(); surfaceHelper?.dispose(); localVideoTrack?.dispose()
        videoCapturer = null; surfaceHelper = null; localVideoTrack = null; videoSender = null
        renegotiate {}
    }

    /** Starts the microphone and renegotiates the connection to carry it. */
    fun startMic(): Boolean {
        if (micActive) return true
        val source = factory.createAudioSource(MediaConstraints())
        val track = factory.createAudioTrack("dl_audio_" + System.currentTimeMillis(), source)
        audioSender = pc.addTrack(track, listOf("dl_stream"))
        micActive = true
        renegotiate {}
        return true
    }
    fun stopMic() {
        if (!micActive) return
        micActive = false
        audioSender?.let { pc.removeTrack(it) }
        audioSender = null
        renegotiate {}
    }

    fun stopAll() { stopCamera(); stopMic() }
}
