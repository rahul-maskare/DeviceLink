package app.devicelink

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

/**
 * Shown full-screen, over the lock screen, while Lost Mode is on. This shows a message and a way
 * to call the owner — it does NOT attempt to defeat the phone's own PIN/lock screen (that would
 * need Device-Admin/MDM APIs this project does not use). Anyone who can unlock the phone normally
 * can also dismiss this screen; it is a deterrent/contact-the-owner screen, not a hardware lock.
 */
class LostModeActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true) }
        else @Suppress("DEPRECATION") window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        setContent {
            val lm by Bus.lostModeState.collectAsState()
            MaterialTheme(colorScheme = darkColorScheme(primary = Color(0xFFE57373))) {
                Surface(Modifier.fillMaxSize()) {
                    Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center) {
                        Text(lm.title.ifBlank { "This phone is lost" }, style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
                        if (lm.message.isNotBlank()) Text(lm.message, modifier = Modifier.padding(top = 16.dp))
                        if (lm.phone.isNotBlank()) {
                            Text(lm.phone, modifier = Modifier.padding(top = 24.dp), style = MaterialTheme.typography.titleLarge)
                            Button({ startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + lm.phone))) }, Modifier.padding(top = 16.dp)) { Text("Call") }
                        }
                        Button({ finish() }, Modifier.padding(top = 32.dp)) { Text("Dismiss (does not disable lost mode)") }
                    }
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        // If lost mode has been disabled (by the website) while this screen was open, close it.
        if (!Bus.lostModeState.value.enabled) finish()
    }
}
