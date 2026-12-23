package com.cleansuite.cleantv.engine

import android.content.Context
import android.media.AudioManager

/**
 * Mutes and restores TV media audio cleanly during inappropriate audio windows.
 * Tracks whether Clean TV owns the mute so it never fights manual user volume changes,
 * and saves pre-mute volume as fallback for Fire TV / OEM TV boxes.
 */
class AudioMuteController(context: Context) {
    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    @Volatile private var weMuted: Boolean = false
    private var savedVolumeIndex: Int = -1

    fun isMutedByGuard(): Boolean = weMuted

    @Synchronized
    fun setMuted(shouldMute: Boolean) {
        if (shouldMute == weMuted) return
        try {
            if (shouldMute) {
                val alreadyMuted = audioManager.isStreamMute(AudioManager.STREAM_MUSIC)
                if (!alreadyMuted) {
                    savedVolumeIndex = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC)
                    audioManager.adjustStreamVolume(
                        AudioManager.STREAM_MUSIC,
                        AudioManager.ADJUST_MUTE,
                        0
                    )
                    // Fallback for Fire TV / HDMI CEC devices where ADJUST_MUTE is ignored
                    if (!audioManager.isStreamMute(AudioManager.STREAM_MUSIC) && savedVolumeIndex > 0) {
                        audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, 0, 0)
                    }
                }
                weMuted = true
            } else {
                weMuted = false
                audioManager.adjustStreamVolume(
                    AudioManager.STREAM_MUSIC,
                    AudioManager.ADJUST_UNMUTE,
                    0
                )
                if (savedVolumeIndex > 0 && audioManager.getStreamVolume(AudioManager.STREAM_MUSIC) == 0) {
                    audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, savedVolumeIndex, 0)
                }
                savedVolumeIndex = -1
            }
        } catch (_: SecurityException) {
            // Some restricted devices may block volume changes in Do Not Disturb mode
        } catch (_: Exception) {
        }
    }

    @Synchronized
    fun release() {
        if (weMuted) {
            setMuted(false)
        }
    }
}
