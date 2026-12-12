package app.devicelink

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.StatFs
import androidx.core.content.ContextCompat
import org.json.JSONObject

/** Part 2: battery, charging, network, storage, device model/version, and permission state. */
object StatusCollector {
    private fun granted(ctx: Context, perm: String) = ContextCompat.checkSelfPermission(ctx, perm) == PackageManager.PERMISSION_GRANTED

    fun collect(ctx: Context): JSONObject {
        val bm = ctx.getSystemService(BatteryManager::class.java)
        val battery = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
        val charging = bm?.isCharging ?: false

        val cm = ctx.getSystemService(ConnectivityManager::class.java)
        val caps = cm?.getNetworkCapabilities(cm.activeNetwork)
        val network = when {
            caps == null -> "none"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "other"
        }
        var ssid: String? = null
        if (network == "wifi" && granted(ctx, Manifest.permission.ACCESS_FINE_LOCATION)) {
            try {
                val wm = ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                val raw = wm?.connectionInfo?.ssid
                if (!raw.isNullOrEmpty() && raw != "<unknown ssid>") ssid = raw.trim('"')
            } catch (_: Exception) {}
        }

        val stat = StatFs(ctx.filesDir.path)
        val totalGB = (stat.blockCountLong * stat.blockSizeLong) / 1_000_000_000.0
        val freeGB = (stat.availableBlocksLong * stat.blockSizeLong) / 1_000_000_000.0

        val perms = JSONObject()
            .put("camera", granted(ctx, Manifest.permission.CAMERA))
            .put("location", granted(ctx, Manifest.permission.ACCESS_FINE_LOCATION) || granted(ctx, Manifest.permission.ACCESS_COARSE_LOCATION))
            .put("mic", granted(ctx, Manifest.permission.RECORD_AUDIO))
            .put("notifications", Build.VERSION.SDK_INT < 33 || granted(ctx, Manifest.permission.POST_NOTIFICATIONS))

        return JSONObject()
            .put("t", "status").put("battery", battery).put("charging", charging)
            .put("network", network).put("wifiSsid", ssid)
            .put("storageFreeGB", Math.round(freeGB * 10) / 10.0).put("storageTotalGB", Math.round(totalGB * 10) / 10.0)
            .put("model", "${Build.MANUFACTURER} ${Build.MODEL}").put("android", Build.VERSION.RELEASE)
            .put("perms", perms).put("ts", System.currentTimeMillis())
    }
}
