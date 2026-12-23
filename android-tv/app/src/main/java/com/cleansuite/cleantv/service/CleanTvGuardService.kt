package com.cleansuite.cleantv.service

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.cleansuite.cleantv.R
import com.cleansuite.cleantv.engine.AudioActivityMonitor
import com.cleansuite.cleantv.engine.AudioAutoScanEngine
import com.cleansuite.cleantv.engine.AudioMuteController
import com.cleansuite.cleantv.engine.BlackoutOverlayManager
import com.cleansuite.cleantv.engine.FilterEngine
import com.cleansuite.cleantv.engine.PlaybackClock
import com.cleansuite.cleantv.engine.ProfanityMatcher
import com.cleansuite.cleantv.engine.StatusHudOverlayManager
import com.cleansuite.cleantv.engine.VideoFrameScanner
import com.cleansuite.cleantv.model.ActivePlaybackState
import com.cleansuite.cleantv.model.FilterCue
import com.cleansuite.cleantv.model.MediaKeyUtils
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
    val markingBlackout: Boolean = false,
    val lastRemoteKey: String = "",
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
    private val mainHandler = Handler(Looper.getMainLooper())
    private val apiClient = CleanTvApiClient()
    private val clock = PlaybackClock()
    private val filterEngine = FilterEngine()

    @Volatile private var pendingBlackoutStartMs: Long = -1L
    @Volatile private var pendingBlackoutMediaKey: String = ""
    @Volatile private var pendingBlackoutTitle: String = ""

    private lateinit var audioMuteController: AudioMuteController
    private lateinit var blackoutManager: BlackoutOverlayManager
    private lateinit var statusHudManager: StatusHudOverlayManager
    private lateinit var audioAutoScan: AudioAutoScanEngine
    private lateinit var videoFrameScanner: VideoFrameScanner
    private lateinit var audioActivityMonitor: AudioActivityMonitor

    private var mediaProjection: MediaProjection? = null
    private var precisionLoopJob: Job? = null
    private var heartbeatJob: Job? = null

    private var deviceId: String = ""
    private var deviceName: String = "Living Room TV"
    @Volatile private var pairingCode: String = ""
    @Volatile private var isPaired: Boolean = false
    @Volatile private var currentPlayback: ActivePlaybackState = ActivePlaybackState()
    @Volatile private var manualOverrideActive: Boolean = false
    @Volatile private var needsResyncFlag: Boolean = false
    @Volatile private var loadedMediaKey: String = ""
    @Volatile private var foregroundPkg: String = ""
    @Volatile private var lastRemoteKey: String = ""
    @Volatile private var filterStatusText: String = "Monitoring"
    @Volatile private var lastLoggedCueId: String = ""
    @Volatile private var wasMutedLastTick: Boolean = false

    override fun onCreate() {
        super.onCreate()
        instance = this

        audioMuteController = AudioMuteController(applicationContext)
        blackoutManager = BlackoutOverlayManager(applicationContext)
        statusHudManager = StatusHudOverlayManager(applicationContext)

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

        audioActivityMonitor = AudioActivityMonitor(applicationContext) { isMediaAudioActive ->
            if (!manualOverrideActive) return@AudioActivityMonitor
            val curPos = clock.currentPositionMs()
            clock.sync(
                positionMs = curPos,
                speed = 1.0f,
                isPlaying = isMediaAudioActive,
                durationMs = currentPlayback.durationMs
            )
            if (isMediaAudioActive) {
                needsResyncFlag = true
            }
        }
        audioActivityMonitor.start()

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
            ACTION_MARK_MUTE_NOW -> {
                handleRemoteMarkMuteNow()
            }
            ACTION_TOGGLE_BLACKOUT_MARK -> {
                handleRemoteToggleBlackoutMark()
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
     * Widevine L1 DRM apps (Prime Video, Netflix, Disney+, Hulu, Max, etc.) refuse to play
     * whenever an active MediaProjection session exists. Automatically tear down MediaProjection
     * when a DRM app opens, falling back to DRM-safe Microphone Auto-Scan (if permitted) while
     * keeping AngelFin, SubDL, Live Captions, Blackout Overlay, and Audio Mute 100% active.
     */
    internal fun enforceDrmSafeCapture(pkg: String) {
        if (pkg.isBlank() || !DRM_PROTECTED_PACKAGES.contains(pkg)) return
        if (mediaProjection == null) return

        val wasAudioCapturing = audioAutoScan.isCapturing
        audioAutoScan.stop()
        videoFrameScanner.stop()
        try { mediaProjection?.stop() } catch (_: Exception) {}
        mediaProjection = null

        val hasMicPerm = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED

        if (wasAudioCapturing && hasMicPerm && filterEngine.settings.autoScan.audioWhisperEnabled) {
            startAsForeground(hasMediaProjection = false, hasMicrophone = true)
            val micOk = audioAutoScan.start(mediaProjection = null)
            filterStatusText = if (micOk) "DRM-Safe Auto-Scan (Mic)" else "DRM-Safe Guard"
            showTvToast(
                if (micOk) "Clean TV: Switched to DRM-safe Mic Auto-Scan for streaming app."
                else "Clean TV: Paused screen capture so DRM video can play."
            )
        } else {
            startAsForeground(hasMediaProjection = false, hasMicrophone = false)
            filterStatusText = "DRM-Safe Guard"
            showTvToast("Clean TV: Paused screen capture so DRM streaming video can play.")
        }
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
                // CRITICAL: Always keep filtering active during Manual Sync / Audio Auto-Sync
                // (prevents Google TV launcher package from blocking cues or CH+/CH- marks!)
                val appMonitored = manualOverrideActive ||
                    pb.appPackage.isBlank() ||
                    pb.appPackage == "manual" ||
                    filterEngine.settings.isPackageMonitored(pb.appPackage)

                if (appMonitored) {
                    val decision = filterEngine.evaluate(posMs)

                    blackoutManager.updateBlackout(
                        show = decision.shouldBlackout,
                        style = filterEngine.settings.blackoutStyle,
                        reason = decision.blackoutReason,
                        remainingMs = decision.blackoutRemainingMs
                    )
                    audioMuteController.setMuted(decision.shouldMute)

                    if (decision.shouldMute && !wasMutedLastTick && !decision.shouldBlackout) {
                        val reason = decision.muteReason.ifBlank { "Audio Muted" }
                        statusHudManager.showStatus("Muted: $reason", "CLEAN TV · AUDIO", 1800L)
                    }
                    wasMutedLastTick = decision.shouldMute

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
                    wasMutedLastTick = false
                }

                tickCounter++
                if (tickCounter % 12 == 0) {
                    publishUiSnapshot()
                }
                if (tickCounter % 75 == 0) {
                    // Poll active MediaSessions every ~3s in case Prime Video / streaming app updated silently
                    MediaMonitorNotificationService.instance?.pollActiveSessions()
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
                    syncOffsetMs = clock.syncOffsetMs,
                    needsResync = needsResyncFlag
                )
                if (hb != null) {
                    isPaired = hb.paired
                    hb.settings?.let { filterEngine.settings = it }
                    hb.command?.let { executeRemoteCommand(it) }
                    publishUiSnapshot()
                }
                delay(2500L)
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
            "set_manual_media" -> {
                val title = cmd.title.trim()
                if (title.isBlank()) {
                    manualOverrideActive = false
                    needsResyncFlag = false
                    loadedMediaKey = ""
                    filterEngine.cues = emptyList()
                    clock.reset()
                    showTvToast("Clean TV: Returned to automatic app detection.")
                } else {
                    val seHint = if (cmd.season > 0 || cmd.episode > 0) "S${cmd.season}E${cmd.episode}" else ""
                    val (key, s, e) = MediaKeyUtils.buildMediaKey(title, seHint)
                    val finalKey = key.ifBlank { "movie::${MediaKeyUtils.normalizeComparable(title)}" }
                    manualOverrideActive = true
                    needsResyncFlag = false
                    val manualState = ActivePlaybackState(
                        appPackage = "manual",
                        appName = "Synced",
                        title = title,
                        subtitle = seHint,
                        mediaKey = finalKey,
                        season = if (cmd.season > 0) cmd.season else s,
                        episode = if (cmd.episode > 0) cmd.episode else e,
                        positionMs = cmd.positionMs.coerceAtLeast(0L),
                        durationMs = 0L,
                        playbackSpeed = 1.0f,
                        isPlaying = true,
                        positionUpdateElapsedMs = android.os.SystemClock.elapsedRealtime()
                    )
                    applyPlaybackState(manualState)
                    showTvToast("Synced \"$title\" @ ${MediaKeyUtils.formatTimestamp(cmd.positionMs)}")
                }
            }
        }
    }

    internal fun handlePlaybackUpdate(state: ActivePlaybackState) {
        if (state.appPackage.isNotBlank()) {
            enforceDrmSafeCapture(state.appPackage)
        }
        // Keep manual "Now Watching" sync active if Prime Video / streaming app reports empty MediaSession
        if (manualOverrideActive && state.title.isBlank()) {
            // If the app at least reports a valid playback state/position, keep syncing pause/play & position!
            if (state.appPackage.isNotBlank() && state.positionMs > 0L) {
                clock.sync(
                    positionMs = state.positionMs,
                    speed = state.playbackSpeed,
                    isPlaying = state.isPlaying,
                    durationMs = state.durationMs,
                    updateElapsedRealtimeMs = state.positionUpdateElapsedMs
                )
            }
            return
        }
        if (state.title.isNotBlank()) {
            manualOverrideActive = false
        }
        applyPlaybackState(state)
    }

    private fun applyPlaybackState(state: ActivePlaybackState) {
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

    internal fun handleAccessibilityTimeHint(pkg: String, timeMs: Long) {
        // When Prime Video or another app hides MediaSession position, sync our clock from its on-screen timer
        val pb = currentPlayback
        val needsHint = (manualOverrideActive || pb.positionMs == 0L) &&
            (pb.appPackage.isBlank() || pb.appPackage == pkg || pb.appPackage == "manual")
        if (needsHint && timeMs > 0L) {
            clock.sync(
                positionMs = timeMs,
                speed = 1.0f,
                isPlaying = true,
                durationMs = pb.durationMs,
                updateElapsedRealtimeMs = android.os.SystemClock.elapsedRealtime()
            )
        }
    }

    private fun loadFiltersForPlayback(state: ActivePlaybackState) {
        loadedMediaKey = state.mediaKey
        filterStatusText = "Loading filters..."
        serviceScope.launch(Dispatchers.IO) {
            val rec = apiClient.fetchFilterForMedia(
                mediaKey = state.mediaKey,
                title = state.title,
                season = state.season,
                episode = state.episode,
                seriesName = state.subtitle,
                durationMs = state.durationMs,
                autoFetch = filterEngine.settings.autoScan.autoSubtitleLookupEnabled
            )
            if (currentPlayback.mediaKey != state.mediaKey) return@launch
            if (rec != null) {
                filterEngine.cues = rec.cues
                filterStatusText = when {
                    rec.allAiVerified -> "Synced (${rec.cues.size} cues)"
                    rec.calibrated -> "Synced (${rec.cues.size} cues)"
                    else -> "Active (${rec.cues.size} cues)"
                }
                showTvToast("Loaded ${rec.cues.size} filter cues for \"${rec.title}\"")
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

    private fun showTvToast(message: String) {
        statusHudManager.showStatus(message.removePrefix("Clean TV: "), "CLEAN TV", 3400L)
        mainHandler.post {
            Toast.makeText(applicationContext, message, Toast.LENGTH_SHORT).show()
        }
    }

    internal fun handleRemoteMarkMuteNow() {
        // Always apply immediate protective mute feedback
        filterEngine.triggerTemporaryMute(1500L, "Marked via TV Remote")

        val pb = currentPlayback
        if (pb.mediaKey.isBlank() && pb.title.isBlank()) {
            showTvToast("Clean TV: Muted 1.5s. This app hides its title — use 'Set Now Watching' on Clean TV web dashboard to save cues.")
            return
        }
        val posMs = clock.currentPositionMs()
        val startMs = (posMs - 1400L).coerceAtLeast(0L)
        val endMs = posMs + 400L
        val cue = FilterCue(
            id = "manual_rem_${System.currentTimeMillis()}",
            action = "mute",
            category = "language",
            severity = "moderate",
            startMs = startMs,
            endMs = endMs,
            label = "Marked via TV remote",
            note = "One-tap TV remote mark",
            source = "manual",
            calibrated = true
        )
        val key = pb.mediaKey.ifBlank { MediaKeyUtils.buildMediaKey(pb.title, pb.subtitle).first }
        handleLearnedCues(key, listOf(cue))
        showTvToast("Clean TV: Swear mute saved at ${MediaKeyUtils.formatTimestamp(startMs)}")
    }

    internal fun handleRemoteToggleBlackoutMark() {
        val pb = currentPlayback
        val posMs = clock.currentPositionMs()
        val rm = filterEngine.settings.remoteMarking

        if (pendingBlackoutStartMs < 0L) {
            pendingBlackoutStartMs = (posMs - 300L).coerceAtLeast(0L)
            pendingBlackoutMediaKey = pb.mediaKey.ifBlank { MediaKeyUtils.buildMediaKey(pb.title, pb.subtitle).first }
            pendingBlackoutTitle = pb.title.ifBlank { pb.appName }

            // Always shield the TV immediately — even on apps like Prime Video that hide their title!
            if (rm.instantBlackoutWhileMarking) {
                filterEngine.triggerTemporaryBlackout(120000L, "Scene Shielded — Press CH- or Hold Mute to Resume")
            }
            if (pendingBlackoutMediaKey.isBlank()) {
                showTvToast("Clean TV: Screen shielded! Press CH- / Hold Mute again to resume (set 'Now Watching' in dashboard to save timestamps).")
            } else {
                showTvToast("Clean TV: Blackout START marked (${MediaKeyUtils.formatTimestamp(pendingBlackoutStartMs)}). Press again when scene ends.")
            }
            publishUiSnapshot()
            return
        }

        val startMs = pendingBlackoutStartMs
        val key = pendingBlackoutMediaKey
        pendingBlackoutStartMs = -1L
        pendingBlackoutMediaKey = ""
        pendingBlackoutTitle = ""

        filterEngine.clearTemporaryOverrides()
        if (key.isNotBlank()) {
            val endMs = (posMs + 300L).coerceAtLeast(startMs + 1000L)
            val cue = FilterCue(
                id = "manual_rem_blk_${System.currentTimeMillis()}",
                action = rm.defaultBlackoutAction,
                category = rm.defaultBlackoutCategory,
                severity = "moderate",
                startMs = startMs,
                endMs = endMs,
                label = "Scene filtered",
                note = "Marked via TV remote",
                source = "manual",
                calibrated = true
            )
            handleLearnedCues(key, listOf(cue))
            showTvToast("Clean TV: Saved blackout (${MediaKeyUtils.formatTimestamp(startMs)} – ${MediaKeyUtils.formatTimestamp(endMs)})")
        } else {
            showTvToast("Clean TV: Blackout shield cleared.")
        }
        publishUiSnapshot()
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
            markingBlackout = pendingBlackoutStartMs >= 0L,
            lastRemoteKey = lastRemoteKey,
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
        audioActivityMonitor.stop()
        statusHudManager.release()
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
        const val ACTION_MARK_MUTE_NOW = "com.cleansuite.cleantv.ACTION_MARK_MUTE_NOW"
        const val ACTION_TOGGLE_BLACKOUT_MARK = "com.cleansuite.cleantv.ACTION_TOGGLE_BLACKOUT_MARK"

        const val EXTRA_RESULT_CODE = "result_code"
        const val EXTRA_RESULT_DATA = "result_data"
        const val EXTRA_SYNC_DELTA_MS = "sync_delta_ms"

        val DRM_PROTECTED_PACKAGES = setOf(
            "com.amazon.amazonvideo.livingroom",
            "com.amazon.avod.thirdpartyclient",
            "com.netflix.ninja",
            "com.netflix.mediaclient",
            "com.disney.disneyplus",
            "com.hulu.livingroomplus",
            "com.hulu.plus",
            "com.wbd.stream",
            "com.hbo.hbonow",
            "com.peacocktv.peacockandroid",
            "com.cbs.ott",
            "com.apple.atve.androidtv.appletv",
            "com.espn.score_center"
        )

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
            instance?.let { svc ->
                svc.foregroundPkg = pkg
                svc.enforceDrmSafeCapture(pkg)
            }
        }

        fun onRemoteKeyObserved(keyName: String) {
            instance?.lastRemoteKey = keyName
        }

        fun onPotentialSeekOrPauseKey() {
            instance?.let { svc ->
                if (svc.manualOverrideActive) {
                    svc.needsResyncFlag = true
                }
            }
        }

        fun onAccessibilityTimeHint(pkg: String, timeMs: Long) {
            instance?.handleAccessibilityTimeHint(pkg, timeMs)
        }

        fun onLiveCaptionText(pkg: String, text: String) {
            instance?.handleLiveCaption(pkg, text)
        }

        fun isRemoteMarkingEnabled(): Boolean {
            return instance?.filterEngine?.settings?.remoteMarking?.enabled ?: true
        }

        fun markMuteNowFromRemote() {
            instance?.handleRemoteMarkMuteNow()
        }

        fun toggleBlackoutMarkFromRemote() {
            instance?.handleRemoteToggleBlackoutMark()
        }
    }
}
