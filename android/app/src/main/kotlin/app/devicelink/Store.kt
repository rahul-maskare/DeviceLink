package app.devicelink

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

data class Site(val pk: String, val label: String, val alias: String, val pairedAt: Long, val lastSeen: Long, val locationRemembered: Boolean = false)

/** Local-only storage: paired sites (public keys only), STUN list, re-approval flag. */
class Store private constructor(ctx: Context) {
    private val sp = ctx.getSharedPreferences("devicelink", Context.MODE_PRIVATE)

    companion object {
        val DEFAULT_STUN = listOf("stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302")
        @Volatile private var inst: Store? = null
        fun get(c: Context): Store = inst ?: synchronized(this) { inst ?: Store(c.applicationContext).also { inst = it } }
    }

    @Synchronized fun sites(): List<Site> {
        val a = JSONArray(sp.getString("sites", "[]"))
        return (0 until a.length()).map {
            val o = a.getJSONObject(it)
            Site(o.getString("pk"), o.getString("label"), o.getString("alias"), o.getLong("pairedAt"), o.optLong("lastSeen"), o.optBoolean("locationRemembered", false))
        }
    }

    private fun write(l: List<Site>) {
        val a = JSONArray()
        l.forEach { a.put(JSONObject().put("pk", it.pk).put("label", it.label).put("alias", it.alias).put("pairedAt", it.pairedAt).put("lastSeen", it.lastSeen).put("locationRemembered", it.locationRemembered)) }
        sp.edit().putString("sites", a.toString()).apply()
    }

    fun find(pk: String): Site? = sites().firstOrNull { it.pk == pk }
    @Synchronized fun put(s: Site) = write(sites().filter { it.pk != s.pk } + s)
    @Synchronized fun remove(pk: String) = write(sites().filter { it.pk != pk })

data class Geofence(val id: String, val name: String, val lat: Double, val lng: Double, val radiusM: Double, val alertEnter: Boolean, val alertExit: Boolean)
data class LostModeState(val enabled: Boolean, val title: String = "", val message: String = "", val phone: String = "")

    var geofences: List<Geofence>
        get() = JSONArray(sp.getString("geofences", "[]")).let { a ->
            (0 until a.length()).map { val o = a.getJSONObject(it); Geofence(o.getString("id"), o.getString("name"), o.getDouble("lat"), o.getDouble("lng"), o.getDouble("radiusM"), o.getBoolean("alertEnter"), o.getBoolean("alertExit")) }
        }
        set(v) {
            val a = JSONArray()
            v.forEach { a.put(JSONObject().put("id", it.id).put("name", it.name).put("lat", it.lat).put("lng", it.lng).put("radiusM", it.radiusM).put("alertEnter", it.alertEnter).put("alertExit", it.alertExit)) }
            sp.edit().putString("geofences", a.toString()).apply()
        }

    var geofenceInsideState: MutableMap<String, Boolean>
        get() = JSONObject(sp.getString("geofenceInside", "{}")).let { o -> o.keys().asSequence().associateWith { o.getBoolean(it) }.toMutableMap() }
        set(v) { sp.edit().putString("geofenceInside", JSONObject(v as Map<String, Any>).toString()).apply() }

    var sosContacts: List<String>
        get() = sp.getString("sosContacts", "")?.split(",")?.map { it.trim() }?.filter { it.isNotEmpty() } ?: emptyList()
        set(v) { sp.edit().putString("sosContacts", v.joinToString(",")).apply() }

    var lostMode: LostModeState
        get() = LostModeState(sp.getBoolean("lostModeOn", false), sp.getString("lostModeTitle", "") ?: "", sp.getString("lostModeMsg", "") ?: "", sp.getString("lostModePhone", "") ?: "")
        set(v) { sp.edit().putBoolean("lostModeOn", v.enabled).putString("lostModeTitle", v.title).putString("lostModeMsg", v.message).putString("lostModePhone", v.phone).apply() }

    /** Geofence events captured while no site was connected, sent the moment one reconnects. */
    data class SosRecord(val ts: Long, val message: String, val smsSentTo: Int, val notifiedSite: Boolean)
    fun sosHistory(): List<SosRecord> {
        val a = JSONArray(sp.getString("sosHistory", "[]"))
        return (0 until a.length()).map { val o = a.getJSONObject(it); SosRecord(o.getLong("ts"), o.getString("message"), o.getInt("smsSentTo"), o.getBoolean("notifiedSite")) }
    }
    fun appendSos(r: SosRecord) {
        val a = JSONArray(sp.getString("sosHistory", "[]"))
        a.put(JSONObject().put("ts", r.ts).put("message", r.message).put("smsSentTo", r.smsSentTo).put("notifiedSite", r.notifiedSite))
        sp.edit().putString("sosHistory", a.toString()).apply()
    }

    var pendingGeofenceEvents: List<String>
        get() { val a = JSONArray(sp.getString("pendingGeofence", "[]")); return (0 until a.length()).map { a.getString(it) } }
        set(v) { sp.edit().putString("pendingGeofence", JSONArray(v).toString()).apply() }

    data class ChatMsg(val id: String, val from: String, val text: String, val ts: Long)
    fun chatHistory(sitePk: String): List<ChatMsg> {
        val a = JSONArray(sp.getString("chat_$sitePk", "[]"))
        return (0 until a.length()).map { val o = a.getJSONObject(it); ChatMsg(o.getString("id"), o.getString("from"), o.getString("text"), o.getLong("ts")) }
    }
    fun appendChat(sitePk: String, msg: ChatMsg) {
        val list = (chatHistory(sitePk) + msg).takeLast(300)
        val a = JSONArray()
        list.forEach { a.put(JSONObject().put("id", it.id).put("from", it.from).put("text", it.text).put("ts", it.ts)) }
        sp.edit().putString("chat_$sitePk", a.toString()).apply()
    }

    var stun: List<String>
        get() = sp.getString("stun", null)?.split("\n")?.map { it.trim() }?.filter { it.isNotEmpty() } ?: DEFAULT_STUN
        set(v) { sp.edit().putString("stun", v.joinToString("\n")).apply() }

    /** Set by Emergency disconnect: the next connection must be approved again, even for known sites. */
    var reapprove: Boolean
        get() = sp.getBoolean("reapprove", false)
        set(v) { sp.edit().putBoolean("reapprove", v).apply() }
}
