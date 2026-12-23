package com.cleansuite.cleantv.ui

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.cleansuite.cleantv.R
import com.cleansuite.cleantv.model.MediaKeyUtils
import com.cleansuite.cleantv.service.CaptionAndOverlayAccessibilityService
import com.cleansuite.cleantv.service.CleanTvGuardService
import com.cleansuite.cleantv.service.MediaMonitorNotificationService

/**
 * TV Remote / D-Pad friendly home screen for Clean TV on Android TV, Google TV, and Fire TV.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var tvGuardBadge: TextView
    private lateinit var tvNowPlayingTitle: TextView
    private lateinit var tvNowPlayingMeta: TextView
    private lateinit var tvPairingStatus: TextView
    private lateinit var tvPermissionSummary: TextView
    private lateinit var btnEnableAutoScan: Button
    private lateinit var btnQuickMarkBlackout: Button

    private val uiHandler = Handler(Looper.getMainLooper())
    private val refreshRunnable = object : Runnable {
        override fun run() {
            refreshUi()
            uiHandler.postDelayed(this, 600L)
        }
    }

    private val projectionLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == Activity.RESULT_OK && result.data != null) {
            val svcIntent = Intent(this, CleanTvGuardService::class.java).apply {
                action = CleanTvGuardService.ACTION_START_PROJECTION
                putExtra(CleanTvGuardService.EXTRA_RESULT_CODE, result.resultCode)
                putExtra(CleanTvGuardService.EXTRA_RESULT_DATA, result.data)
            }
            startForegroundService(svcIntent)
            Toast.makeText(this, "Clean TV Audio Auto-Scan connected!", Toast.LENGTH_SHORT).show()
        } else {
            Toast.makeText(this, "TV audio capture canceled.", Toast.LENGTH_SHORT).show()
        }
    }

    private val audioPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            launchMediaProjectionOrMic()
        } else {
            Toast.makeText(this, "Audio permission is needed for Whisper Auto-Scan.", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        tvGuardBadge = findViewById(R.id.tvGuardBadge)
        tvNowPlayingTitle = findViewById(R.id.tvNowPlayingTitle)
        tvNowPlayingMeta = findViewById(R.id.tvNowPlayingMeta)
        tvPairingStatus = findViewById(R.id.tvPairingStatus)
        tvPermissionSummary = findViewById(R.id.tvPermissionSummary)
        btnEnableAutoScan = findViewById(R.id.btnEnableAutoScan)
        btnQuickMarkBlackout = findViewById(R.id.btnQuickMarkBlackout)

        findViewById<Button>(R.id.btnNotificationAccess).setOnClickListener {
            openSettingsIntent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
        }

        findViewById<Button>(R.id.btnAccessibility).setOnClickListener {
            openSettingsIntent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
        }

        findViewById<Button>(R.id.btnOverlayPermission).setOnClickListener {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:$packageName")
            )
            try {
                startActivity(intent)
            } catch (_: Exception) {
                openSettingsIntent(Settings.ACTION_SETTINGS)
            }
        }

        findViewById<Button>(R.id.btnStartGuard).setOnClickListener {
            CleanTvGuardService.startGuard(this)
            Toast.makeText(this, "Clean TV Guard Service started.", Toast.LENGTH_SHORT).show()
        }

        btnEnableAutoScan.setOnClickListener {
            if (CleanTvGuardService.latestSnapshot.autoScanActive) {
                startServiceAction(CleanTvGuardService.ACTION_STOP_AUTOSCAN)
                Toast.makeText(this, "Audio Auto-Scan stopped.", Toast.LENGTH_SHORT).show()
            } else {
                requestAudioAutoScan()
            }
        }

        findViewById<Button>(R.id.btnTestBlackout).setOnClickListener {
            CleanTvGuardService.startGuard(this)
            startServiceAction(CleanTvGuardService.ACTION_TEST_BLACKOUT)
        }

        findViewById<Button>(R.id.btnTestMute).setOnClickListener {
            CleanTvGuardService.startGuard(this)
            startServiceAction(CleanTvGuardService.ACTION_TEST_MUTE)
        }

        findViewById<Button>(R.id.btnSyncMinus).setOnClickListener {
            nudgeSync(-250L)
        }

        findViewById<Button>(R.id.btnSyncReset).setOnClickListener {
            startServiceAction(CleanTvGuardService.ACTION_RESET_SYNC)
        }

        findViewById<Button>(R.id.btnSyncPlus).setOnClickListener {
            nudgeSync(250L)
        }

        findViewById<Button>(R.id.btnQuickMarkMute).setOnClickListener {
            startServiceAction(CleanTvGuardService.ACTION_MARK_MUTE_NOW)
        }

        btnQuickMarkBlackout.setOnClickListener {
            startServiceAction(CleanTvGuardService.ACTION_TOGGLE_BLACKOUT_MARK)
        }

        // Start guard automatically when opened
        CleanTvGuardService.startGuard(this)
    }

    override fun onResume() {
        super.onResume()
        uiHandler.post(refreshRunnable)
    }

    override fun onPause() {
        super.onPause()
        uiHandler.removeCallbacks(refreshRunnable)
    }

    private fun requestAudioAutoScan() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED
        ) {
            audioPermLauncher.launch(Manifest.permission.RECORD_AUDIO)
            return
        }
        launchMediaProjectionOrMic()
    }

    private fun launchMediaProjectionOrMic() {
        val activeApp = CleanTvGuardService.latestSnapshot.appName
        val isLikelyDrm = activeApp.contains("prime", ignoreCase = true) ||
            activeApp.contains("amazon", ignoreCase = true) ||
            activeApp.contains("netflix", ignoreCase = true) ||
            activeApp.contains("disney", ignoreCase = true) ||
            activeApp.contains("hulu", ignoreCase = true)

        if (!isLikelyDrm && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
                projectionLauncher.launch(mgr.createScreenCaptureIntent())
                return
            } catch (_: Exception) {
                // Fall back to microphone Auto-Scan on Fire TV boxes lacking MediaProjection UI
            }
        }
        startServiceAction(CleanTvGuardService.ACTION_START_MIC_AUTOSCAN)
        Toast.makeText(this, "Started DRM-safe Clean TV Microphone Auto-Scan.", Toast.LENGTH_SHORT).show()
    }

    private fun startServiceAction(actionName: String) {
        val intent = Intent(this, CleanTvGuardService::class.java).apply { action = actionName }
        startForegroundService(intent)
    }

    private fun nudgeSync(deltaMs: Long) {
        val intent = Intent(this, CleanTvGuardService::class.java).apply {
            action = CleanTvGuardService.ACTION_NUDGE_SYNC
            putExtra(CleanTvGuardService.EXTRA_SYNC_DELTA_MS, deltaMs)
        }
        startForegroundService(intent)
    }

    private fun openSettingsIntent(action: String) {
        try {
            startActivity(Intent(action))
        } catch (_: Exception) {
            Toast.makeText(this, "Open Android TV Settings to enable this permission.", Toast.LENGTH_LONG).show()
        }
    }

    private fun refreshUi() {
        val snap = CleanTvGuardService.latestSnapshot

        tvGuardBadge.text = when {
            snap.blackoutActive -> "BLACKOUT ACTIVE"
            snap.muteActive -> "AUDIO MUTED"
            snap.running -> "GUARD ARMED"
            else -> "GUARD STOPPED"
        }
        tvGuardBadge.setBackgroundColor(
            when {
                snap.blackoutActive || snap.muteActive -> 0xFFC2410C.toInt()
                snap.running -> 0xFF15803D.toInt()
                else -> 0xFF475569.toInt()
            }
        )

        tvNowPlayingTitle.text = if (snap.title.isNotBlank()) {
            "${snap.title}  (${snap.appName.ifBlank { "Streaming App" }})"
        } else if (snap.appName.isNotBlank()) {
            "Monitoring ${snap.appName} — Waiting for media playback"
        } else {
            "Waiting for a streaming app (Netflix, YouTube, Disney+, Prime, Plex)..."
        }

        val sign = if (snap.syncOffsetMs >= 0) "+" else ""
        tvNowPlayingMeta.text =
            "Time: ${MediaKeyUtils.formatTimestamp(snap.positionMs)} · Cues: ${snap.cueCount} · Sync: $sign${snap.syncOffsetMs}ms · ${snap.statusText}"

        tvPairingStatus.text = when {
            snap.paired -> "Paired with Clean TV Parent Dashboard · Synced"
            snap.pairingCode.isNotBlank() -> "Pairing Code: ${snap.pairingCode}  (Enter in Clean TV Web Dashboard)"
            else -> "Connecting to Clean TV Cloudflare server..."
        }

        btnEnableAutoScan.text = if (snap.autoScanActive) "Stop Audio Auto-Scan" else "Enable Audio Auto-Scan"
        btnQuickMarkBlackout.text = if (snap.markingBlackout) "End & Save Blackout Mark" else "Start Blackout Mark"

        val mediaOk = MediaMonitorNotificationService.instance != null
        val accOk = CaptionAndOverlayAccessibilityService.instance != null
        val overlayOk = Settings.canDrawOverlays(this)

        val lastKeyInfo = if (snap.lastRemoteKey.isNotBlank()) " · Last Key: ${snap.lastRemoteKey}" else ""
        tvPermissionSummary.text =
            "Permissions → Media Access: ${if (mediaOk) "OK" else "Enable"} · " +
                "Captions & Blackout Overlay: ${if (accOk) "OK" else "Enable"} · " +
                "Draw Over Apps: ${if (overlayOk) "OK" else "Enable"}$lastKeyInfo"
    }
}
