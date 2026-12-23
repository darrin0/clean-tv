package com.cleansuite.cleantv.engine

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.AudioPlaybackConfiguration
import android.os.Handler
import android.os.Looper

/**
 * Removable TV Audio Activity Monitor (AudioActivityMonitor.kt).
 * Uses Android's AudioPlaybackCallback (API 26+, zero extra permissions, zero DRM conflict)
 * to detect when an app like Amazon Prime Video starts or pauses media audio playback,
 * so Clean TV can automatically pause/resume its manual-sync clock and flag smart re-sync.
 */
class AudioActivityMonitor(
    context: Context,
    private val onMediaAudioActiveChanged: (isActive: Boolean) -> Unit
) {
    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private var lastReportedActive: Boolean? = null

    private val callback = object : AudioManager.AudioPlaybackCallback() {
        override fun onPlaybackConfigChanged(configs: MutableList<AudioPlaybackConfiguration>?) {
            val active = (configs ?: emptyList()).any { cfg ->
                val usage = cfg.audioAttributes.usage
                usage == AudioAttributes.USAGE_MEDIA || usage == AudioAttributes.USAGE_UNKNOWN
            }
            if (lastReportedActive != active) {
                lastReportedActive = active
                onMediaAudioActiveChanged(active)
            }
        }
    }

    fun start() {
        try {
            audioManager.registerAudioPlaybackCallback(callback, mainHandler)
        } catch (_: Exception) {
        }
    }

    fun stop() {
        try {
            audioManager.unregisterAudioPlaybackCallback(callback)
        } catch (_: Exception) {
        }
    }
}
