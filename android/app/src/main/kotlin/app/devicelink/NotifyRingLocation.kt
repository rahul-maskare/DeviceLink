package app.devicelink

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/** Part 3: delivers a phone-side notification for one the website sent. */
object NotifyDeliver {
    private const val CH_NORMAL = "notify_normal"
    private const val CH_IMPORTANT = "notify_important"
    fun ensureChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_NORMAL, "Messages from website", NotificationManager.IMPORTANCE_DEFAULT))
        nm.createNotificationChannel(NotificationChannel(CH_IMPORTANT, "Important messages from website", NotificationManager.IMPORTANCE_HIGH))
    }
    fun show(ctx: Context, title: String, body: String, important: Boolean, notifId: Int) {
        ensureChannels(ctx)
        val open = PendingIntent.getActivity(ctx, 2000 + notifId, Intent(ctx, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(ctx, if (important) CH_IMPORTANT else CH_NORMAL)
            .setSmallIcon(R.drawable.ic_stat).setContentTitle(title).setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(if (important) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
            .setContentIntent(open).setAutoCancel(true).build()
        ctx.getSystemService(NotificationManager::class.java).notify(notifId, n)
    }
}

/** Part 3: rings the phone at max volume with a visible, user-stoppable overlay. Never hidden —
 *  shows a persistent notification with STOP for the whole duration, and restores the user's
 *  original volume afterward rather than leaving it changed. */
class RingController(private val ctx: Context) {
    companion object { const val CH = "ring"; const val NID = 2 }
    private var player: MediaPlayer? = null
    private var savedVolume = -1
    var active = false; private set

    fun start(): Boolean {
        if (active) return false
        active = true
        val am = ctx.getSystemService(AudioManager::class.java)
        savedVolume = am.getStreamVolume(AudioManager.STREAM_ALARM)
        val max = am.getStreamMaxVolume(AudioManager.STREAM_ALARM)
        try { am.setStreamVolume(AudioManager.STREAM_ALARM, max, 0) } catch (_: Exception) {}
        val uri: Uri = android.media.RingtoneManager.getActualDefaultRingtoneUri(ctx, android.media.RingtoneManager.TYPE_ALARM)
            ?: android.media.RingtoneManager.getValidRingtoneUri(ctx)
        player = MediaPlayer().apply {
            setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
            isLooping = true
            try { setDataSource(ctx, uri); prepare(); start() } catch (_: Exception) {}
        }
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH, "Ring", NotificationManager.IMPORTANCE_HIGH))
        val stop = PendingIntent.getService(ctx, 9, Intent(ctx, SessionService::class.java).setAction(SessionService.ACTION_RING_STOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        nm.notify(NID, NotificationCompat.Builder(ctx, CH).setSmallIcon(R.drawable.ic_stat).setContentTitle("DeviceLink is ringing")
            .setContentText("Tap STOP to silence").setOngoing(true).setPriority(NotificationCompat.PRIORITY_MAX)
            .addAction(0, "STOP", stop).build())
        return true
    }
    fun stop() {
        if (!active) return
        active = false
        try { player?.stop(); player?.release() } catch (_: Exception) {}
        player = null
        if (savedVolume >= 0) {
            try { ctx.getSystemService(AudioManager::class.java).setStreamVolume(AudioManager.STREAM_ALARM, savedVolume, 0) } catch (_: Exception) {}
        }
        ctx.getSystemService(NotificationManager::class.java).cancel(NID)
    }
}

/** Part 4: on-demand live location. A foreground service of type "location" only runs while
 *  tracking is active and approved; a visible notification and in-app indicator are always shown. */
class LocationTracker(private val ctx: Context, private val onFix: (lat: Double, lng: Double, accuracy: Float) -> Unit) {
    companion object { const val NID = 3 }
    private var lm: LocationManager? = null
    private var listener: LocationListener? = null
    var active = false; private set

    fun start(): Boolean {
        val fine = ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.ACCESS_FINE_LOCATION) == android.content.pm.PackageManager.PERMISSION_GRANTED
        val coarse = ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.ACCESS_COARSE_LOCATION) == android.content.pm.PackageManager.PERMISSION_GRANTED
        if (!fine && !coarse) return false
        lm = ctx.getSystemService(LocationManager::class.java)
        // Precision priority: FUSED (GPS+network+sensors combined, Android 12+) > GPS alone > network.
        // Never silently settle for coarse network location when the user granted fine permission.
        val fusedAvailable = Build.VERSION.SDK_INT >= 31 && lm?.allProviders?.contains(LocationManager.FUSED_PROVIDER) == true
        val provider = when {
            fine && fusedAvailable && lm?.isProviderEnabled(LocationManager.FUSED_PROVIDER) == true -> LocationManager.FUSED_PROVIDER
            fine && lm?.isProviderEnabled(LocationManager.GPS_PROVIDER) == true -> LocationManager.GPS_PROVIDER
            lm?.isProviderEnabled(LocationManager.NETWORK_PROVIDER) == true -> LocationManager.NETWORK_PROVIDER
            else -> return false
        }
        val l = object : LocationListener {
            override fun onLocationChanged(loc: Location) { onFix(loc.latitude, loc.longitude, loc.accuracy) }
            @Deprecated("deprecated in API") override fun onStatusChanged(p: String?, s: Int, e: Bundle?) {}
            override fun onProviderEnabled(p: String) {}
            override fun onProviderDisabled(p: String) {}
        }
        listener = l
        try {
            lm?.requestLocationUpdates(provider, 3000L, 0f, l, Looper.getMainLooper())
            lm?.getLastKnownLocation(provider)?.let { onFix(it.latitude, it.longitude, it.accuracy) }
        } catch (_: SecurityException) { return false }
        active = true
        return true
    }
    fun stop() {
        active = false
        listener?.let { lm?.removeUpdates(it) }
        listener = null
    }
}
