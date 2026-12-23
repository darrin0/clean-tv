package com.cleansuite.cleantv.service

import android.content.ComponentName
import android.content.Context
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.SystemClock
import android.service.notification.NotificationListenerService
import com.cleansuite.cleantv.model.ActivePlaybackState
import com.cleansuite.cleantv.model.MediaKeyUtils

/**
 * Monitors ALL active MediaSessions across Android TV / Google TV / Fire TV
 * (Netflix, YouTube, Disney+, Prime Video, Hulu, Max, Plex, Jellyfin, etc.)
 * and streams exact app package, title, duration, playback state, and clock updates
 * into CleanTvGuardService.
 */
class MediaMonitorNotificationService : NotificationListenerService() {

    private var sessionManager: MediaSessionManager? = null
    private val trackedControllers = mutableMapOf<MediaController, MediaController.Callback>()

    private val sessionsChangedListener =
        MediaSessionManager.OnActiveSessionsChangedListener { controllers ->
            attachControllers(controllers.orEmpty())
        }

    override fun onListenerConnected() {
        super.onListenerConnected()
        instance = this
        sessionManager = getSystemService(Context.MEDIA_SESSION_SERVICE) as MediaSessionManager
        refreshActiveSessions()
    }

    override fun onListenerDisconnected() {
        super.onListenerDisconnected()
        detachAllControllers()
        if (instance == this) instance = null
    }

    override fun onDestroy() {
        super.onDestroy()
        detachAllControllers()
        if (instance == this) instance = null
    }

    fun refreshActiveSessions() {
        val mgr = sessionManager ?: (getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager) ?: return
        sessionManager = mgr
        val component = ComponentName(this, MediaMonitorNotificationService::class.java)
        try {
            mgr.removeOnActiveSessionsChangedListener(sessionsChangedListener)
            mgr.addOnActiveSessionsChangedListener(sessionsChangedListener, component)
            val active = mgr.getActiveSessions(component)
            attachControllers(active)
        } catch (_: SecurityException) {
            // Notification access not yet granted
        }
    }

    fun pollActiveSessions() {
        val mgr = sessionManager ?: (getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager) ?: return
        sessionManager = mgr
        val component = ComponentName(this, MediaMonitorNotificationService::class.java)
        try {
            val active = mgr.getActiveSessions(component)
            if (active.isNotEmpty()) {
                publishBestSession(active)
            }
        } catch (_: SecurityException) {
        }
    }

    private fun attachControllers(controllers: List<MediaController>) {
        detachAllControllers()
        for (controller in controllers) {
            val cb = object : MediaController.Callback() {
                override fun onPlaybackStateChanged(state: PlaybackState?) {
                    publishBestSession(controllers)
                }

                override fun onMetadataChanged(metadata: MediaMetadata?) {
                    publishBestSession(controllers)
                }
            }
            try {
                controller.registerCallback(cb)
                trackedControllers[controller] = cb
            } catch (_: Exception) {
            }
        }
        publishBestSession(controllers)
    }

    private fun detachAllControllers() {
        for ((ctrl, cb) in trackedControllers) {
            try {
                ctrl.unregisterCallback(cb)
            } catch (_: Exception) {
            }
        }
        trackedControllers.clear()
    }

    private fun publishBestSession(controllers: List<MediaController>) {
        if (controllers.isEmpty()) {
            CleanTvGuardService.onPlaybackUpdated(ActivePlaybackState())
            return
        }

        // Prefer actively playing session; otherwise pick the most recently active one with metadata
        val best = controllers.firstOrNull {
            it.playbackState?.state == PlaybackState.STATE_PLAYING
        } ?: controllers.firstOrNull {
            it.metadata != null
        } ?: controllers.first()

        val pkg = best.packageName ?: ""
        val appName = resolveAppLabel(pkg)
        val meta = best.metadata
        val state = best.playbackState

        val rawTitle = meta?.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE)
            ?: meta?.getString(MediaMetadata.METADATA_KEY_TITLE)
            ?: ""
        val rawSubtitle = meta?.getString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE)
            ?: meta?.getString(MediaMetadata.METADATA_KEY_ALBUM)
            ?: meta?.getString(MediaMetadata.METADATA_KEY_ARTIST)
            ?: ""
        val durationMs = meta?.getLong(MediaMetadata.METADATA_KEY_DURATION) ?: 0L

        val (mediaKey, season, episode) = MediaKeyUtils.buildMediaKey(rawTitle, rawSubtitle)
        val isPlaying = state?.state == PlaybackState.STATE_PLAYING
        val posMs = state?.position?.coerceAtLeast(0L) ?: 0L
        val speed = state?.playbackSpeed?.takeIf { it > 0f } ?: 1.0f
        val lastUpdateElapsed = state?.lastPositionUpdateTime?.takeIf { it > 0L }
            ?: SystemClock.elapsedRealtime()

        CleanTvGuardService.onPlaybackUpdated(
            ActivePlaybackState(
                appPackage = pkg,
                appName = appName,
                title = rawTitle.ifBlank { rawSubtitle },
                subtitle = rawSubtitle,
                mediaKey = mediaKey,
                season = season,
                episode = episode,
                positionMs = posMs,
                durationMs = durationMs,
                playbackSpeed = speed,
                isPlaying = isPlaying,
                positionUpdateElapsedMs = lastUpdateElapsed
            )
        )
    }

    private fun resolveAppLabel(pkg: String): String {
        if (pkg.isBlank()) return ""
        return try {
            val info = packageManager.getApplicationInfo(pkg, 0)
            packageManager.getApplicationLabel(info).toString()
        } catch (_: Exception) {
            pkg.substringAfterLast('.')
        }
    }

    companion object {
        @Volatile
        var instance: MediaMonitorNotificationService? = null
            private set
    }
}
