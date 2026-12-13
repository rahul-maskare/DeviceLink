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

    var stun: List<String>
        get() = sp.getString("stun", null)?.split("\n")?.map { it.trim() }?.filter { it.isNotEmpty() } ?: DEFAULT_STUN
        set(v) { sp.edit().putString("stun", v.joinToString("\n")).apply() }

    /** Set by Emergency disconnect: the next connection must be approved again, even for known sites. */
    var reapprove: Boolean
        get() = sp.getBoolean("reapprove", false)
        set(v) { sp.edit().putBoolean("reapprove", v).apply() }
}
