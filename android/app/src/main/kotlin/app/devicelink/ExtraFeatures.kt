package app.devicelink

import android.content.Context
import android.location.Location
import android.location.LocationManager
import android.net.Uri
import android.os.Environment
import android.telephony.SmsManager
import java.io.File
import java.io.FileOutputStream
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt

/** Priority 7: geofence distance check (haversine) — no Google Play Services dependency, so this
 *  is a periodic check while the service runs, not true always-on OS-level geofencing. That
 *  trade-off is disclosed in the README; it keeps the project free of a Play Services dependency. */
object GeofenceMath {
    fun distanceMeters(lat1: Double, lng1: Double, lat2: Double, lng2: Double): Double {
        val r = 6371000.0
        val dLat = Math.toRadians(lat2 - lat1); val dLng = Math.toRadians(lng2 - lng1)
        val a = sin(dLat / 2) * sin(dLat / 2) + cos(Math.toRadians(lat1)) * cos(Math.toRadians(lat2)) * sin(dLng / 2) * sin(dLng / 2)
        return r * 2 * atan2(sqrt(a), sqrt(1 - a))
    }
    /** Returns the events to fire (enter/exit) given a new fix and the previous inside/outside state. */
    fun checkTransitions(fences: List<Store.Geofence>, lat: Double, lng: Double, prevInside: Map<String, Boolean>): Pair<List<Pair<Store.Geofence, String>>, Map<String, Boolean>> {
        val events = mutableListOf<Pair<Store.Geofence, String>>()
        val next = prevInside.toMutableMap()
        for (f in fences) {
            val inside = distanceMeters(lat, lng, f.lat, f.lng) <= f.radiusM
            val was = prevInside[f.id] ?: false
            if (inside && !was && f.alertEnter) events.add(f to "enter")
            if (!inside && was && f.alertExit) events.add(f to "exit")
            next[f.id] = inside
        }
        return events to next
    }
}

/** Priority 10: SOS, sent directly as SMS to configured contacts (no backend/notification service
 *  needed — this is the genuinely serverless way a phone can alert someone in an emergency). */
object SosSender {
    fun sendSms(ctx: Context, contacts: List<String>, message: String): Boolean {
        if (contacts.isEmpty()) return false
        return try {
            val sm = ctx.getSystemService(SmsManager::class.java)
            contacts.forEach { number -> sm.sendTextMessage(number, null, message, null, null) }
            true
        } catch (_: Exception) { false }
    }
    fun bestEffortLocation(ctx: Context): Location? {
        return try {
            val lm = ctx.getSystemService(LocationManager::class.java)
            listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
                .mapNotNull { runCatching { lm?.getLastKnownLocation(it) }.getOrNull() }
                .maxByOrNull { it.time }
        } catch (_: SecurityException) { null }
    }
}

/** Priority 9: chunked file transfer over the DataChannel. The receiving side accumulates chunks
 *  and writes the result to the app's own Downloads-style folder once 'file-done' arrives. No
 *  resume support — a dropped connection mid-transfer must be restarted from the beginning, which
 *  is disclosed rather than silently left broken. */
class IncomingFile(val name: String, val size: Long, val mime: String) {
    private val chunks = mutableListOf<ByteArray>()
    var received = 0L; private set
    fun addChunk(b: ByteArray) { chunks.add(b); received += b.size }
    fun save(ctx: Context): Uri? {
        return try {
            val dir = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: ctx.filesDir
            val safeName = name.replace(Regex("[^A-Za-z0-9._-]"), "_")
            val file = File(dir, "dl_${System.currentTimeMillis()}_$safeName")
            FileOutputStream(file).use { out -> chunks.forEach { out.write(it) } }
            Uri.fromFile(file)
        } catch (_: Exception) { null }
    }
}

