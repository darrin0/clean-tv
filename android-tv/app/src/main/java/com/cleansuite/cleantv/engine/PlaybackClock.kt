package com.cleansuite.cleantv.engine

import android.os.SystemClock

/**
 * High-precision interpolated playback clock (mirrors Clean Music's 40ms clock).
 * Bridges sparse MediaSession PlaybackState updates into smooth millisecond timing
 * so video blackouts and audio mutes fire with frame-level accuracy.
 */
class PlaybackClock {
    @Volatile private var basePositionMs: Long = 0L
    @Volatile private var baseElapsedMs: Long = 0L
    @Volatile private var playbackSpeed: Float = 1.0f
    @Volatile private var durationMs: Long = 0L
    @Volatile private var running: Boolean = false
    @Volatile var syncOffsetMs: Long = 0L

    fun sync(
        positionMs: Long,
        speed: Float,
        isPlaying: Boolean,
        durationMs: Long,
        updateElapsedRealtimeMs: Long = SystemClock.elapsedRealtime()
    ) {
        basePositionMs = positionMs.coerceAtLeast(0L)
        baseElapsedMs = if (updateElapsedRealtimeMs > 0L) updateElapsedRealtimeMs else SystemClock.elapsedRealtime()
        playbackSpeed = if (speed > 0f) speed else 1.0f
        this.durationMs = durationMs.coerceAtLeast(0L)
        running = isPlaying
    }

    fun isRunning(): Boolean = running

    fun currentPositionMs(): Long {
        val raw = if (!running) {
            basePositionMs
        } else {
            val delta = (SystemClock.elapsedRealtime() - baseElapsedMs).coerceAtLeast(0L)
            basePositionMs + (delta * playbackSpeed).toLong()
        }
        val adjusted = (raw + syncOffsetMs).coerceAtLeast(0L)
        return if (durationMs > 0L) adjusted.coerceAtMost(durationMs) else adjusted
    }

    fun reset() {
        basePositionMs = 0L
        baseElapsedMs = SystemClock.elapsedRealtime()
        playbackSpeed = 1.0f
        durationMs = 0L
        running = false
    }
}
