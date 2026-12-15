package app.devicelink

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Resumes background auto-reconnect after the phone reboots, without requiring the user to open
 * the app first — the single biggest real-world reason "it never reconnects" reports turned out to
 * be Android simply never having restarted the listening service after a restart. Android still
 * requires the app to have been opened at least once after install for this receiver to be
 * registered and for the app's battery/background restrictions to allow it; that one-time step is
 * an Android platform limit, not a DeviceLink choice (documented in the app and the README).
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == "android.intent.action.QUICKBOOT_POWERON") {
            if (Store.get(context).sites().isNotEmpty()) SessionService.listen(context)
        }
    }
}
