package app.devicelink

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import com.journeyapps.barcodescanner.BarcodeEncoder
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.text.DateFormat
import java.util.Date

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme(colorScheme = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
                Surface(Modifier.fillMaxSize()) { Home() }
            }
        }
    }
}

private data class PendingOffer(val code: String, val site: String, val pk: String)

/** The visible, on-screen camera preview required while streaming — never hidden. */
@Composable
private fun CameraPreview(track: org.webrtc.VideoTrack) {
    androidx.compose.ui.viewinterop.AndroidView(
        modifier = Modifier.fillMaxWidth().aspectRatio(16f / 9f),
        factory = { ctx ->
            org.webrtc.SurfaceViewRenderer(ctx).apply {
                init(MediaEgl.base.eglBaseContext, null)
                setMirror(false)
                track.addSink(this)
            }
        },
        onRelease = { renderer -> track.removeSink(renderer) }
    )
}

/** Alternative to scanning: type the short code shown on the website. Same approval dialog follows. */
@Composable
private fun CodeEntry(ctx: android.content.Context) {
    var typed by remember { mutableStateOf("") }
    var open by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }
    if (!open) {
        TextButton({ open = true }, Modifier.fillMaxWidth()) { Text("Or enter the pairing code shown on the website") }
    } else {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("Enter the 6-digit pairing code shown on the website.", style = MaterialTheme.typography.bodySmall)
            OutlinedTextField(
                typed, { typed = it.filter(Char::isDigit).take(6); err = null }, Modifier.fillMaxWidth(),
                placeholder = { Text("e.g. 482913") }, singleLine = true,
                keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(keyboardType = androidx.compose.ui.text.input.KeyboardType.NumberPassword)
            )
            err?.let { Text(it, color = Color(0xFFC0392B), style = MaterialTheme.typography.bodySmall) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button({
                    if (typed.length != 6) err = "The pairing code is always exactly 6 digits."
                    else { SessionService.startWithCode(ctx, typed); open = false; typed = "" }
                }) { Text("Connect") }
                TextButton({ open = false; typed = ""; err = null }) { Text("Cancel") }
            }
        }
    }
}

@Composable
fun Home() {
    val ctx = LocalContext.current
    val store = remember { Store.get(ctx) }
    val ui by Bus.ui.collectAsState()
    val trackRequest by Bus.trackRequest.collectAsState()
    val tracking by Bus.tracking.collectAsState()
    val ringing by Bus.ringing.collectAsState()
    val cameraRequest by Bus.cameraRequest.collectAsState()
    val micRequest by Bus.micRequest.collectAsState()
    val cameraActive by Bus.cameraActive.collectAsState()
    val micActive by Bus.micActive.collectAsState()
    val localVideoTrack by Bus.localVideoTrack.collectAsState()
    val lostModeState by Bus.lostModeState.collectAsState()
    val chatUpdated by Bus.chatUpdated.collectAsState()
    val fileProgress by Bus.fileProgress.collectAsState()
    val sosStatus by Bus.sosStatus.collectAsState()
    var sosConfirm by remember { mutableStateOf(false) }
    var showSosSettings by remember { mutableStateOf(false) }
    var chatText by remember { mutableStateOf("") }
    val smsPerm = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) {
            val name = uri.lastPathSegment ?: "file"
            val mime = ctx.contentResolver.getType(uri) ?: "application/octet-stream"
            val bytes = try { ctx.contentResolver.openInputStream(uri)?.use { it.readBytes() } } catch (_: Exception) { null }
            if (bytes != null) SessionService.sendFileRequest(ctx, name, mime, bytes)
        }
    }
    var sites by remember { mutableStateOf(store.sites()) }
    var pending by remember { mutableStateOf<PendingOffer?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var revokeTarget by remember { mutableStateOf<Site?>(null) }
    var showStun by remember { mutableStateOf(false) }
    LaunchedEffect(ui) { sites = store.sites() }

    val notifPerm = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    var rememberLocationChoice by remember { mutableStateOf(true) }
    val locationPerm = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { results ->
        val action = if (rememberLocationChoice) SessionService.ACTION_TRACK_APPROVE else SessionService.ACTION_TRACK_APPROVE_ONCE
        if (results.values.any { it }) SessionService.command(ctx, action) else SessionService.command(ctx, SessionService.ACTION_TRACK_DENY)
    }
    val cameraPerm = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) SessionService.command(ctx, SessionService.ACTION_CAMERA_APPROVE) else SessionService.command(ctx, SessionService.ACTION_CAMERA_DENY)
    }
    val micPerm = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) SessionService.command(ctx, SessionService.ACTION_MIC_APPROVE) else SessionService.command(ctx, SessionService.ACTION_MIC_DENY)
    }
    val notifOk = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
    LaunchedEffect(Unit) {
        if (!notifOk) notifPerm.launch(Manifest.permission.POST_NOTIFICATIONS)
        SessionService.listen(ctx) // resumes automatic reconnection to already-paired sites, if any
    }
    val pm = ctx.getSystemService(android.os.PowerManager::class.java)
    var batteryUnrestricted by remember { mutableStateOf(pm?.isIgnoringBatteryOptimizations(ctx.packageName) ?: true) }

    val scan = rememberLauncherForActivityResult(ScanContract()) { r ->
        val txt = r.contents
        if (txt != null) {
            try {
                val o = Crypto.parseOffer(txt)
                if (store.find(o.pk) != null && !store.reapprove) SessionService.start(ctx, txt, false)
                else pending = PendingOffer(txt, o.site, o.pk)
            } catch (e: Exception) { error = e.message ?: "Invalid code." }
        }
    }
    fun launchScan() = scan.launch(
        ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setPrompt("Scan the QR code shown on the website")
            .setBeepEnabled(false).setOrientationLocked(false)
    )

    val active = ui is Ui.Working || ui is Ui.Answer || ui is Ui.Connected
    val listening = ui is Ui.Listening && (ui as Ui.Listening).sites.isNotEmpty()

    Column(
        Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Text("DeviceLink", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)

        when (val u = ui) {
            Ui.Idle, is Ui.Ended -> {
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("● Offline", fontWeight = FontWeight.Bold, color = Color.Gray)
                        Text(if (u is Ui.Ended) u.msg else "No active session. The website shows this phone as Offline.")
                    }
                }
                Button({ launchScan() }, Modifier.fillMaxWidth()) { Text("Scan website QR (pair a new site)") }
                CodeEntry(ctx)
            }
            is Ui.Listening -> {
                Card(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("● Waiting to reconnect", fontWeight = FontWeight.Bold, color = Color(0xFFB8860B))
                        Text(
                            if (u.sites.isEmpty()) "No paired sites yet."
                            else "Will connect automatically the moment " + u.sites.joinToString(", ") + " is open. No action needed."
                        )
                    }
                }
                Button({ launchScan() }, Modifier.fillMaxWidth()) { Text("Scan website QR (pair a new site)") }
                CodeEntry(ctx)
            }
            is Ui.Working -> Card(Modifier.fillMaxWidth()) {
                Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    CircularProgressIndicator(Modifier.padding(2.dp)); Text(u.msg)
                }
            }
            is Ui.Answer -> {
                Text("Show this to the website", fontWeight = FontWeight.Bold)
                Text("Website: ${u.site}")
                val bmp = remember(u.code) {
                    BarcodeEncoder().encodeBitmap(
                        u.code, BarcodeFormat.QR_CODE, 1000, 1000,
                        mapOf(EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.L, EncodeHintType.MARGIN to 2)
                    ).asImageBitmap()
                }
                Image(bmp, "Answer QR code", Modifier.fillMaxWidth().aspectRatio(1f).background(Color.White), filterQuality = FilterQuality.None)
                Text("Check code: ${u.sas}", fontWeight = FontWeight.Bold)
                Text("The website shows the same 6 digits. If they differ, press STOP.")
                OutlinedButton({
                    ctx.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("DeviceLink answer", u.code))
                }, Modifier.fillMaxWidth()) { Text("Copy answer code (paste it on the website)") }
            }
            is Ui.Connected -> Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("● Online", fontWeight = FontWeight.Bold, color = Color(0xFF1B9E5F))
                    Text((if (u.auto) "Connected automatically to " else "Connected to ") + u.site)
                    Text("Since ${DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(u.since))}. Check code ${u.sas}.")
                    Text("Status (battery, network, storage) is shared automatically. Notifications and Ring work with no extra approval. Camera, mic, and location each need your approval every time, shown here.")
                    if (ringing) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("🔊 Ringing", fontWeight = FontWeight.Bold, color = Color(0xFFB8860B))
                        TextButton({ SessionService.command(ctx, SessionService.ACTION_RING_STOP) }) { Text("Stop") }
                    }
                    if (tracking) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("📍 Sharing location", fontWeight = FontWeight.Bold, color = Color(0xFF1B6EB9))
                        TextButton({ SessionService.command(ctx, SessionService.ACTION_TRACK_STOP_LOCAL) }) { Text("Stop sharing") }
                    }
                    if (micActive) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("🎤 Microphone live", fontWeight = FontWeight.Bold, color = Color(0xFF9B2BB9))
                        TextButton({ SessionService.command(ctx, SessionService.ACTION_MIC_STOP_LOCAL) }) { Text("Stop") }
                    }
                    if (cameraActive) {
                        Text("📷 Camera live — visible below", fontWeight = FontWeight.Bold, color = Color(0xFFC0392B))
                        localVideoTrack?.let { CameraPreview(it) }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextButton({ SessionService.command(ctx, SessionService.ACTION_CAMERA_SWITCH_LOCAL) }) { Text("Switch camera") }
                            TextButton({ SessionService.command(ctx, SessionService.ACTION_CAMERA_STOP_LOCAL) }) { Text("Stop camera") }
                        }
                    }
                    fileProgress?.let { (name, pct) -> Text("File: $name — $pct%", style = MaterialTheme.typography.bodySmall) }
                }
            }
            is Ui.Connected -> { /* chat UI appended as a separate card below, keyed off the same state */ }
        }

        val connectedSitePk by Bus.connectedSitePk.collectAsState()
        if (ui is Ui.Connected && connectedSitePk != null) {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Chat", fontWeight = FontWeight.Bold)
                    val history = remember(chatUpdated, connectedSitePk) { store.chatHistory(connectedSitePk!!).takeLast(20) }
                    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        if (history.isEmpty()) Text("No messages yet.", style = MaterialTheme.typography.bodySmall, color = Color.Gray)
                        history.forEach { m ->
                            Text((if (m.from == "phone") "Me: " else "Site: ") + m.text, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(chatText, { chatText = it }, Modifier.weight(1f), placeholder = { Text("Message") })
                        Button({ if (chatText.isNotBlank()) { SessionService.sendChatRequest(ctx, chatText); chatText = "" } }) { Text("Send") }
                    }
                    OutlinedButton({ filePicker.launch("*/*") }, Modifier.fillMaxWidth()) { Text("Send a file") }
                }
            }
        }
        if (lostModeState.enabled) {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp)) { Text("🔒 Lost mode is ON", fontWeight = FontWeight.Bold, color = Color(0xFFC0392B)) }
            }
        }
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Emergency SOS", fontWeight = FontWeight.Bold)
                sosStatus?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button({ sosConfirm = true }, colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFC0392B))) { Text("SOS") }
                    TextButton({ showSosSettings = true }) { Text("Contacts (${store.sosContacts.size})") }
                }
            }
        }
        if (active || listening) {
            Button({ SessionService.command(ctx, SessionService.ACTION_STOP) }, Modifier.fillMaxWidth()) {
                Text(if (listening) "Stop waiting (go fully offline)" else "STOP session")
            }
            if (active) Button(
                { SessionService.command(ctx, SessionService.ACTION_EMERGENCY) }, Modifier.fillMaxWidth(),
                colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFC0392B))
            ) { Text("Emergency disconnect") }
            if (active) Text("Emergency disconnect ends the session at once. Every site must be approved again next time.", style = MaterialTheme.typography.bodySmall)
            if (!notifOk) Text("Notifications are off, so the session notification is hidden. Allow them in system settings.", color = Color(0xFFC0392B))
        }

        if (!batteryUnrestricted && sites.isNotEmpty()) {
            Card(Modifier.fillMaxWidth(), colors = androidx.compose.material3.CardDefaults.cardColors(containerColor = Color(0xFFFFF3CD))) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("Battery optimization may stop auto-reconnect", fontWeight = FontWeight.Bold, color = Color(0xFF7A5B00))
                    Text("Some phones kill background apps aggressively, which can stop DeviceLink from reconnecting on its own. Exempting it from battery optimization fixes this.", color = Color(0xFF7A5B00))
                    Button({
                        val i = android.content.Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, android.net.Uri.parse("package:" + ctx.packageName))
                        try { ctx.startActivity(i) } catch (_: Exception) {}
                        batteryUnrestricted = pm?.isIgnoringBatteryOptimizations(ctx.packageName) ?: true
                    }) { Text("Allow DeviceLink to run in the background") }
                }
            }
        }
        HorizontalDivider()
        Text("Paired websites", fontWeight = FontWeight.Bold)
        if (sites.isEmpty()) Text("None yet.")
        sites.forEach { s ->
            Column(Modifier.fillMaxWidth()) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(s.label); Text("Key ${Crypto.fp(s.pk)}", style = MaterialTheme.typography.bodySmall)
                    }
                    TextButton({ revokeTarget = s }) { Text("Revoke access", color = Color(0xFFC0392B)) }
                }
                if (s.locationRemembered) Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Location: remembered (won't ask again)", style = MaterialTheme.typography.bodySmall, color = Color(0xFF1B6EB9))
                    TextButton({
                        val i = android.content.Intent(ctx, SessionService::class.java).setAction(SessionService.ACTION_RESET_LOCATION_MEMORY).putExtra("pk", s.pk)
                        ctx.startService(i); sites = store.sites()
                    }) { Text("Reset") }
                }
            }
        }
        OutlinedButton({ showStun = true }, Modifier.fillMaxWidth()) { Text("STUN servers (${store.stun.size})") }
        Text(
            "Honest status: once a site is paired, opening this app reconnects to it automatically — " +
                "no scanning or tapping needed again. If the app is force-stopped, killed, or never opened " +
                "after a reboot, the phone shows Offline; Android does not allow an app to wake itself up " +
                "in the background. Reconnection uses a free public relay to pass the (signed, encrypted) " +
                "connection details; it cannot read or alter your camera, mic or location, which still need " +
                "separate approval.", style = MaterialTheme.typography.bodySmall
        )
    }

    pending?.let { p ->
        AlertDialog(
            onDismissRequest = { pending = null },
            title = { Text("Pair with ${p.site}?") },
            text = {
                Text(
                    "Site key fingerprint: ${Crypto.fp(p.pk)}\n\nThe website shows the same fingerprint. " +
                        "Approving lets this site open a connection to this phone while you keep the session running. " +
                        "Nothing sensitive is shared. Later features will ask separately. You can revoke it any time."
                )
            },
            confirmButton = { TextButton({ SessionService.start(ctx, p.code, true); pending = null }) { Text("Pair") } },
            dismissButton = { TextButton({ pending = null }) { Text("Cancel") } }
        )
    }
    trackRequest?.let { site ->
        AlertDialog(
            onDismissRequest = { }, // no outside-tap dismiss: this is a sensitive request, require an explicit choice
            title = { Text("Share your location?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("$site is asking to see this phone's live location. It will stay visible on screen and in the notification until you stop it, and you can stop it at any time.")
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(rememberLocationChoice, { rememberLocationChoice = it })
                        Text("Remember my choice for this site (don't ask again until I reset it)")
                    }
                }
            },
            confirmButton = {
                TextButton({
                    val fineOk = ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                    val coarseOk = ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
                    if (fineOk || coarseOk) SessionService.command(ctx, if (rememberLocationChoice) SessionService.ACTION_TRACK_APPROVE else SessionService.ACTION_TRACK_APPROVE_ONCE)
                    else locationPerm.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
                }) { Text("Share location") }
            },
            dismissButton = { TextButton({ SessionService.command(ctx, SessionService.ACTION_TRACK_DENY) }) { Text("Deny") } }
        )
    }
    cameraRequest?.let { site ->
        AlertDialog(
            onDismissRequest = { },
            title = { Text("Share your camera?") },
            text = { Text("$site is asking to view this phone's camera, live. The camera will open visibly on this screen and stays on until you stop it. Every request asks again — this is never remembered.") },
            confirmButton = {
                TextButton({
                    val ok = ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
                    if (ok) SessionService.command(ctx, SessionService.ACTION_CAMERA_APPROVE) else cameraPerm.launch(Manifest.permission.CAMERA)
                }) { Text("Share camera") }
            },
            dismissButton = { TextButton({ SessionService.command(ctx, SessionService.ACTION_CAMERA_DENY) }) { Text("Deny") } }
        )
    }
    micRequest?.let { site ->
        AlertDialog(
            onDismissRequest = { },
            title = { Text("Share your microphone?") },
            text = { Text("$site is asking to listen to this phone's microphone, live, until you stop it. Every request asks again — this is never remembered.") },
            confirmButton = {
                TextButton({
                    val ok = ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                    if (ok) SessionService.command(ctx, SessionService.ACTION_MIC_APPROVE) else micPerm.launch(Manifest.permission.RECORD_AUDIO)
                }) { Text("Share microphone") }
            },
            dismissButton = { TextButton({ SessionService.command(ctx, SessionService.ACTION_MIC_DENY) }) { Text("Deny") } }
        )
    }
    if (sosConfirm) {
        AlertDialog(
            onDismissRequest = { sosConfirm = false },
            title = { Text("Send SOS?") },
            text = { Text("This sends your location and an alert message by SMS to your configured contacts, and to the connected website if any. Only use this for a real emergency.") },
            confirmButton = { TextButton({ sosConfirm = false; SessionService.sos(ctx, "Emergency! I need help.") }) { Text("Send SOS", color = Color(0xFFC0392B)) } },
            dismissButton = { TextButton({ sosConfirm = false }) { Text("Cancel") } }
        )
    }
    if (showSosSettings) {
        var contactsText by remember { mutableStateOf(store.sosContacts.joinToString("\n")) }
        AlertDialog(
            onDismissRequest = { showSosSettings = false },
            title = { Text("SOS contacts") },
            text = {
                Column {
                    Text("One phone number per line. DeviceLink sends an SMS directly — no server involved.", style = MaterialTheme.typography.bodySmall)
                    OutlinedTextField(contactsText, { contactsText = it }, minLines = 3)
                }
            },
            confirmButton = {
                TextButton({
                    val numbers = contactsText.lines().map { it.trim() }.filter { it.isNotEmpty() }
                    if (numbers.isNotEmpty() && ContextCompat.checkSelfPermission(ctx, Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) smsPerm.launch(Manifest.permission.SEND_SMS)
                    store.sosContacts = numbers; showSosSettings = false
                }) { Text("Save") }
            },
            dismissButton = { TextButton({ showSosSettings = false }) { Text("Cancel") } }
        )
    }
    error?.let { e ->
        AlertDialog(onDismissRequest = { error = null }, title = { Text("Cannot use this code") }, text = { Text(e) },
            confirmButton = { TextButton({ error = null }) { Text("OK") } })
    }
    revokeTarget?.let { s ->
        AlertDialog(
            onDismissRequest = { revokeTarget = null },
            title = { Text("Revoke ${s.label}?") },
            text = { Text("This deletes the key for this site. It will be disconnected now and must be paired again.") },
            confirmButton = {
                TextButton({
                    store.remove(s.pk); Crypto.deleteKey(s.alias)
                    SessionService.command(ctx, SessionService.ACTION_REVOKE, s.pk)
                    sites = store.sites(); revokeTarget = null
                    SessionService.listen(ctx)
                }) { Text("Revoke") }
            },
            dismissButton = { TextButton({ revokeTarget = null }) { Text("Cancel") } }
        )
    }
    if (showStun) {
        var txt by remember { mutableStateOf(store.stun.joinToString("\n")) }
        AlertDialog(
            onDismissRequest = { showStun = false },
            title = { Text("STUN servers") },
            text = {
                Column {
                    Text("One per line, like stun:stun.l.google.com:19302. Empty means same Wi-Fi only. Applies to the next pairing.")
                    OutlinedTextField(txt, { txt = it }, minLines = 3)
                }
            },
            confirmButton = {
                TextButton({
                    store.stun = txt.lines().map { it.trim() }.filter { it.startsWith("stun:") || it.startsWith("stuns:") }
                    showStun = false
                }) { Text("Save") }
            },
            dismissButton = { TextButton({ txt = Store.DEFAULT_STUN.joinToString("\n") }) { Text("Default") } }
        )
    }
}
