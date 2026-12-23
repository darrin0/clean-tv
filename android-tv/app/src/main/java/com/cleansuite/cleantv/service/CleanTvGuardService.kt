package com.cleansuite.cleantv.service

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import androidx.core.app.NotificationCompat
import com.cleansuite.cleantv.R
import com.cleansuite.cleantv.engine.AudioAutoScanEngine
import com.cleansuite.cleantv.engine.AudioMuteController
import com.cleansuite.cleantv.engine.BlackoutOverlayManager
import com.cleansuite.cleantv.engine.FilterEngine
import com.cleansuite.cleantv.engine.PlaybackClock
import com.cleansuite.cleantv.engine.ProfanityMatcher
import com.cleansuite.cleantv.engine.VideoFrameScanner
import com.cleansuite.cleantv.model.ActivePlaybackState
import com.cleansuite.cleantv.model.FilterCue
import com.cleansuite.cleantv.model.RemoteCommand
import com.cleansuite.cleantv.network.CleanTvApiClient
import com.cleansuite.cleantv.ui.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

data class GuardUiSnapshot(
    val running: Boolean = false,
    val paired: Boolean = false,
    val pairingCode: String = "",
    val appName: String = "",
    val title: String = "",
    val positionMs: Long = 0L,
    val cueCount: Int = 0,
    val syncOffsetMs: Long = 0L,
    val blackoutActive: Boolean = false,
    val muteActive: Boolean = false,
    val autoScanActive: Boolean = false,
    val statusText: String = "Armed"
)

/**
 * Core foreground guard service for Clean TV.
 * - Runs a 40ms precision filter clock loop (exact Clean Music pattern)
 * - Loads & caches movie/episode cues from shared Cloudflare D1
 * - Controls BlackoutOverlayManager (video) and AudioMuteController (audio)
 * - Runs live Closed Caption profanity muting + Clean Music-style Whisper Audio Auto-Scan
 * - Syncs telemetry & parent remote commands via heartbeat
 */
class CleanTvGuardService : Service() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val apiClient = CleanTvApiClient()
    private val clock = PlaybackClock()
    private val filterEngine = FilterEngine()

    private lateinit var audioMuteController: AudioMuteController
    private lateinit var blackoutManager: BlackoutOverlayManager
    private lateinit var audioAutoScan: AudioAutoScanEngine
    private lateinit var videoFrameScanner: VideoFrameScanner

    private var mediaProjection: MediaProjection? = null
    private var precisionLoopJob: Job? = null
    private var heartbeatJob: Job? = null

    private var deviceId: String = ""
    private var deviceName: String = "Living Room TV"
    @Volatile private var pairingCode: String = ""
    @Volatile private var isPaired: Boolean = false
    @Volatile private var currentPlayback: ActivePlaybackState = ActivePlaybackState()
    @Volatile private var loadedMediaKey: String = ""
    @Volatile private var foregroundPkg: String = ""
    @Volatile private var filterStatusText: String = "Monitoring"
    @Volatile private var lastLoggedCueId: String = ""

    override fun onCreate() {
        super.onCreate()
        instance = this

        audioMuteController = AudioMuteController(applicationContext)
        blackoutManager = BlackoutOverlayManager(applicationContext)

        audioAutoScan = AudioAutoScanEngine(
            scope = serviceScope,
            apiClient = apiClient,
            clock = clock,
            onCuesLearned = { mediaKey, learnedCues ->
                handleLearnedCues(mediaKey, learnedCues)
            }
        )

        videoFrameScanner = VideoFrameScanner(
            scope = serviceScope,
            apiClient = apiClient,
            clock = clock,
            onVisualCueDetected = { mediaKey, cue ->
                // Trigger immediate protective blackout + persist cue to shared D1
                filterEngine.triggerTemporaryBlackout(
                    durationMs = (cue.endMs - cue.startMs).coerceIn(2500L, 12000L),
                    reason = cue.label
                )
                handleLearnedCues(mediaKey, listOf(cue))
            }
        )

        deviceId = Settings.Secure.getString(contentResolver, Settings.Secure.ANDROID_ID)
            ?.takeIf { it.isNotBlank() }
            ?: "cleantv_${Build.MODEL.replace(" ", "_")}"
        deviceName = "${Build.MANUFACTURER} ${Build.MODEL}".trim().take(48).ifBlank { "Android TV" }

        createNotificationChannel()
        startAsForeground(hasMediaProjection = false)
        startPrecisionLoop()
        startRegistrationAndHeartbeat()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START_PROJECTION -> {
                val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
                val data = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(EXTRA_RESULT_DATA)
                }
                if (resultCode == Activity.RESULT_OK && data != null) {
                    startMediaProjectionScanners(resultCode, data)
                }
            }
            ACTION_START_MIC_AUTOSCAN -> {
                startAsForeground(hasMediaProjection = false, hasMicrophone = true)
                val started = audioAutoScan.start(mediaProjection = null)
                filterStatusText = if (started) "Audio Auto-Scan (Mic)" else "Mic permission needed"
                publishUiSnapshot()
            }
            ACTION_STOP_AUTOSCAN -> {
                stopAutoScanners()
            }
            ACTION_TEST_BLACKOUT -> {
                filterEngine.triggerTemporaryBlackout(3000L, "Clean TV Blackout Test")
            }
            ACTION_TEST_MUTE -> {
                filterEngine.triggerTemporaryMute(3000L, "Clean TV Audio Mute Test")
            }
            ACTION_NUDGE_SYNC -> {
                val delta = intent.getLongExtra(EXTRA_SYNC_DELTA_MS, 0L)
                clock.syncOffsetMs = (clock.syncOffsetMs + delta).coerceIn(-10000L, 10000L)
                publishUiSnapshot()
            }
            ACTION_RESET_SYNC -> {
                clock.syncOffsetMs = 0L
                publishUiSnapshot()
            }
        }
        MediaMonitorNotificationService.instance?.refreshActiveSessions()
        return START_STICKY
    }

    private fun startAsForeground(hasMediaProjection: Boolean, hasMicrophone: Boolean = false) {
        val notification = buildNotification("Clean TV Guard Active — Monitoring TV Apps")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            if (hasMediaProjection) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            if (hasMicrophone) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            startForeground(NOTIFICATION_ID, notification, type)
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            var type = 0
            if (hasMediaProjection) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            if (hasMicrophone && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
            startForeground(NOTIFICATION_ID, notification, type)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun startMediaProjectionScanners(resultCode: Int, data: Intent) {
        startAsForeground(hasMediaProjection = true)
        val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        try {
            mediaProjection?.stop()
            val proj = mgr.getMediaProjection(resultCode, data) ?: return
            mediaProjection = proj

            if (filterEngine.settings.autoScan.audioWhisperEnabled) {
                val ok = audioAutoScan.start(proj)
                if (ok) filterStatusText = "Auto-Scan (TV Audio)"
            }
            if (filterEngine.settings.autoScan.videoVisionEnabled) {
                videoFrameScanner.start(proj, filterEngine.settings.autoScan.visionIntervalSec)
            }
            publishUiSnapshot()
        } catch (_: Exception) {
        }
    }

    private fun stopAutoScanners() {
        audioAutoScan.stop()
        videoFrameScanner.stop()
        try { mediaProjection?.stop() } catch (_: Exception) {}
        mediaProjection = null
        filterStatusText = "Monitoring"
        publishUiSnapshot()
    }

    /**
     * 40ms precision filter loop — interpolates current playback position and applies
     * exact screen blackouts and audio mutes in real time.
     */
    private fun startPrecisionLoop() {
        precisionLoopJob?.cancel()
        precisionLoopJob = serviceScope.launch {
            var tickCounter = 0
            while (isActive) {
                val posMs = clock.currentPositionMs()
                val pb = currentPlayback
                val appMonitored = pb.appPackage.isBlank() || filterEngine.settings.isPackageMonitored(pb.appPackage)

                if (appMonitored) {
                    val decision = filterEngine.evaluate(posMs)

                    blackoutManager.updateBlackout(
                        show = decision.shouldBlackout,
                        style = filterEngine.settings.blackoutStyle,
                        reason = decision.blackoutReason,
                        remainingMs = decision.blackoutRemainingMs
                    )
                    audioMuteController.setMuted(decision.shouldMute)

                    // Log new cue triggers once per cue ID for Parent Audit Log
                    val cue = decision.activeCue
                    if (cue != null && cue.id != lastLoggedCueId) {
                        lastLoggedCueId = cue.id
                        serviceScope.launch(Dispatchers.IO) {
                            apiClient.logAuditEvent(
                                deviceId = deviceId,
                                deviceName = deviceName,
                                appPackage = pb.appPackage,
                                mediaKey = pb.mediaKey,
                                title = pb.title.ifBlank { pb.appName },
                                action = cue.action,
                                category = cue.category,
                                positionMs = posMs,
                                source = cue.source,
                                detail = cue.label
                            )
                        }
                    }
                } else {
                    blackoutManager.updateBlackout(show = false)
                    audioMuteController.setMuted(false)
                }

                tickCounter++
                if (tickCounter % 12 == 0) {
                    publishUiSnapshot()
                }
                delay(40L)
            }
        }
    }

    private fun startRegistrationAndHeartbeat() {
        heartbeatJob?.cancel()
        heartbeatJob = serviceScope.launch(Dispatchers.IO) {
            // Register device & obtain 6-digit pairing code
            val reg = apiClient.registerDevice(deviceId, deviceName)
            if (reg != null) {
                isPaired = reg.paired
                pairingCode = reg.pairingCode
                publishUiSnapshot()
            }

            while (isActive) {
                val pb = currentPlayback
                val hb = apiClient.sendHeartbeat(
                    deviceId = deviceId,
                    appPackage = pb.appPackage.ifBlank { foregroundPkg },
                    appName = pb.appName,
                    title = pb.title,
                    mediaKey = pb.mediaKey,
                    positionMs = clock.currentPositionMs(),
                    durationMs = pb.durationMs,
                    isPlaying = pb.isPlaying,
                    blackoutActive = blackoutManager.isBlackoutShowing(),
                    muteActive = audioMuteController.isMutedByGuard(),
                    activeCueCount = filterEngine.cues.size,
                    filterStatus = filterStatusText,
                    syncOffsetMs = clock.syncOffsetMs
                )
                if (hb != null) {
                    isPaired = hb.paired
                    hb.settings?.let { filterEngine.settings = it }
                    hb.command?.let { executeRemoteCommand(it) }
                    publishUiSnapshot()
                }
                delay(5000L)
            }
        }
    }

    private fun executeRemoteCommand(cmd: RemoteCommand) {
        when (cmd.type) {
            "set_sync_offset", "nudge_sync_offset" -> {
                clock.syncOffsetMs = cmd.valueMs.coerceIn(-10000L, 10000L)
            }
            "force_blackout" -> {
                filterEngine.triggerTemporaryBlackout(cmd.durationMs, "Parent Blackout")
            }
            "force_mute" -> {
                filterEngine.triggerTemporaryMute(cmd.durationMs, "Parent Mute")
            }
            "clear_force" -> {
                filterEngine.clearTemporaryOverrides()
            }
            "reload_filters" -> {
                val pb = currentPlayback
                if (pb.mediaKey.isNotBlank()) {
                    loadedMediaKey = ""
                    loadFiltersForPlayback(pb)
                }
            }
        }
    }

    internal fun handlePlaybackUpdate(state: ActivePlaybackState) {
        currentPlayback = state
        clock.sync(
            positionMs = state.positionMs,
            speed = state.playbackSpeed,
            isPlaying = state.isPlaying,
            durationMs = state.durationMs,
            updateElapsedRealtimeMs = state.positionUpdateElapsedMs
        )

        if (state.mediaKey.isNotBlank() && state.mediaKey != loadedMediaKey) {
            loadFiltersForPlayback(state)
        } else if (state.mediaKey.isBlank()) {
            loadedMediaKey = ""
            filterEngine.cues = emptyList()
            filterStatusText = if (state.appName.isNotBlank()) "Watching ${state.appName}" else "Monitoring"
        }

        if (state.mediaKey.isNotBlank()) {
            audioAutoScan.setCurrentMedia(state.mediaKey, state.positionMs)
            videoFrameScanner.setCurrentMedia(state.mediaKey)
        }
        publishUiSnapshot()
    }

    private fun loadFiltersForPlayback(state: ActivePlaybackState) {
        loadedMediaKey = state.mediaKey
        filterStatusText = "Loading filters..."
        serviceScope.launch(Dispatchers.IO) {
            val rec = apiClient.fetchFilterForMedia(
                mediaKey = state.mediaKey,
                title = state.title,
                season = state.season,
                episode = state.episode
            )
            if (currentPlayback.mediaKey != state.mediaKey) return@launch
            if (rec != null) {
                filterEngine.cues = rec.cues
                filterStatusText = when {
                    rec.allAiVerified -> "AI Exact (${rec.cues.size} cues)"
                    rec.calibrated -> "Synced (${rec.cues.size} cues)"
                    else -> "Active (${rec.cues.size} cues)"
                }
            } else {
                filterEngine.cues = emptyList()
                filterStatusText = if (audioAutoScan.isCapturing) {
                    "Listening (Auto-Scan)"
                } else {
                    "Live Captions Guard"
                }
            }
            publishUiSnapshot()
        }
    }

    internal fun handleLiveCaption(pkg: String, captionText: String) {
        val s = filterEngine.settings
        if (!s.masterEnabled || !s.autoScan.liveCaptionsEnabled) return
        if (!s.isPackageMonitored(pkg)) return

        val hit = ProfanityMatcher.findFirstMatch(captionText, s.customBlockedWords) ?: return
        if (!filterEngine.isSeverityBlocked("language", hit.severity)) return

        // Instant zero-latency mute on live closed-caption profanity
        filterEngine.triggerTemporaryMute(s.timing.captionMuteHoldMs, "Caption: ${hit.masked}")

        // Learn and share timestamp back to Cloudflare D1 if a known title is playing
        val pb = currentPlayback
        if (pb.mediaKey.isNotBlank() && pb.isPlaying) {
            val posMs = clock.currentPositionMs()
            val cue = FilterCue(
                id = "cap_${posMs}",
                action = "mute",
                category = "language",
                severity = hit.severity,
                startMs = (posMs - 400L).coerceAtLeast(0L),
                endMs = posMs + s.timing.captionMuteHoldMs,
                label = hit.masked,
                note = captionText.take(140),
                source = "caption-est",
                calibrated = false
            )
            handleLearnedCues(pb.mediaKey, listOf(cue))
        }
    }

    private fun handleLearnedCues(mediaKey: String, newCues: List<FilterCue>) {
        if (mediaKey.isBlank() || newCues.isEmpty()) return
        val pb = currentPlayback
        serviceScope.launch(Dispatchers.IO) {
            val updated = apiClient.pushCuesToSharedDb(
                mediaKey = mediaKey,
                title = pb.title.ifBlank { mediaKey },
                season = pb.season,
                episode = pb.episode,
                durationMs = pb.durationMs,
                cues = newCues
            )
            if (updated != null && currentPlayback.mediaKey == mediaKey) {
                filterEngine.cues = updated.cues
                publishUiSnapshot()
            }
        }
    }

    private fun publishUiSnapshot() {
        val pb = currentPlayback
        latestSnapshot = GuardUiSnapshot(
            running = true,
            paired = isPaired,
            pairingCode = pairingCode,
            appName = pb.appName.ifBlank { foregroundPkg },
            title = pb.title,
            positionMs = clock.currentPositionMs(),
            cueCount = filterEngine.cues.size,
            syncOffsetMs = clock.syncOffsetMs,
            blackoutActive = blackoutManager.isBlackoutShowing(),
            muteActive = audioMuteController.isMutedByGuard(),
            autoScanActive = audioAutoScan.isCapturing || videoFrameScanner.isRunning,
            statusText = filterStatusText
        )
    }

    private fun createNotificationChannel() {
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Clean TV Guard",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Monitors active TV streaming apps to black out inappropriate scenes and mute profanity"
        }
        mgr.createNotificationChannel(channel)
    }

    private fun buildNotification(text: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Clean TV")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .build()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        super.onDestroy()
        stopAutoScanners()
        blackoutManager.release()
        audioMuteController.release()
        serviceScope.cancel()
        latestSnapshot = GuardUiSnapshot(running = false)
        if (instance == this) instance = null
    }

    companion object {
        private const val CHANNEL_ID = "clean_tv_guard_channel"
        private const val NOTIFICATION_ID = 7001

        const val ACTION_START_GUARD = "com.cleansuite.cleantv.ACTION_START_GUARD"
        const val ACTION_START_PROJECTION = "com.cleansuite.cleantv.ACTION_START_PROJECTION"
        const val ACTION_START_MIC_AUTOSCAN = "com.cleansuite.cleantv.ACTION_START_MIC_AUTOSCAN"
        const val ACTION_STOP_AUTOSCAN = "com.cleansuite.cleantv.ACTION_STOP_AUTOSCAN"
        const val ACTION_TEST_BLACKOUT = "com.cleansuite.cleantv.ACTION_TEST_BLACKOUT"
        const val ACTION_TEST_MUTE = "com.cleansuite.cleantv.ACTION_TEST_MUTE"
        const val ACTION_NUDGE_SYNC = "com.cleansuite.cleantv.ACTION_NUDGE_SYNC"
        const val ACTION_RESET_SYNC = "com.cleansuite.cleantv.ACTION_RESET_SYNC"

        const val EXTRA_RESULT_CODE = "result_code"
        const val EXTRA_RESULT_DATA = "result_data"
        const val EXTRA_SYNC_DELTA_MS = "sync_delta_ms"

        @Volatile var instance: CleanTvGuardService? = null
            private set

        @Volatile var latestSnapshot: GuardUiSnapshot = GuardUiSnapshot()
            private set

        fun startGuard(context: Context) {
            val intent = Intent(context, CleanTvGuardService::class.java).apply {
                action = ACTION_START_GUARD
            }
            context.startForegroundService(intent)
        }

        fun onPlaybackUpdated(state: ActivePlaybackState) {
            instance?.handlePlaybackUpdate(state)
        }

        fun onForegroundPackageChanged(pkg: String) {
            instance?.foregroundPkg = pkg
        }

        fun onLiveCaptionText(pkg: String, text: String) {
            instance?.handleLiveCaption(pkg, text)
        }
    }
}
