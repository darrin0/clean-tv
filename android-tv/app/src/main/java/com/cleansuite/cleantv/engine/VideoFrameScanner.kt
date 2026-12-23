package com.cleansuite.cleantv.engine

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.util.Base64
import com.cleansuite.cleantv.model.FilterCue
import com.cleansuite.cleantv.network.CleanTvApiClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.ByteArrayOutputStream

/**
 * Optional Non-DRM Video Frame Scanner (for YouTube, Plex, Jellyfin, local players).
 * Samples downscaled JPEG frames every N seconds, checks whether Widevine DRM returned a
 * solid-black frame (auto-pausing cleanly on Netflix/Disney+ without wasting API quota),
 * and calls /api/scan-video-frame to detect & save inappropriate visual blackout cues.
 */
class VideoFrameScanner(
    private val scope: CoroutineScope,
    private val apiClient: CleanTvApiClient,
    private val clock: PlaybackClock,
    private val onVisualCueDetected: (mediaKey: String, cue: FilterCue) -> Unit
) {
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var scanJob: Job? = null

    @Volatile private var activeMediaKey: String = ""
    @Volatile private var consecutiveBlackFrames: Int = 0
    @Volatile var isRunning: Boolean = false
        private set

    fun setCurrentMedia(mediaKey: String) {
        if (mediaKey != activeMediaKey) {
            activeMediaKey = mediaKey
            consecutiveBlackFrames = 0
        }
    }

    fun start(mediaProjection: MediaProjection, intervalSec: Int = 3) {
        stop()
        val width = 320
        val height = 180
        val reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
        imageReader = reader
        virtualDisplay = mediaProjection.createVirtualDisplay(
            "CleanTvVisionScanner",
            width,
            height,
            160,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            reader.surface,
            null,
            null
        )
        isRunning = true

        scanJob = scope.launch(Dispatchers.IO) {
            val stepMs = intervalSec.coerceIn(2, 10) * 1000L
            while (isActive && isRunning) {
                delay(stepMs)
                val key = activeMediaKey
                if (key.isBlank() || !clock.isRunning()) continue
                if (consecutiveBlackFrames >= 4) continue // Likely DRM-protected app; skip visual scan

                val jpeg = captureDownscaledJpeg(reader, width, height) ?: continue
                val posMs = clock.currentPositionMs()
                val cue = apiClient.scanVideoFrame(jpeg, posMs)
                if (cue != null) {
                    onVisualCueDetected(key, cue)
                }
            }
        }
    }

    private fun captureDownscaledJpeg(reader: ImageReader, width: Int, height: Int): String? {
        val image = try {
            reader.acquireLatestImage()
        } catch (_: Exception) {
            null
        } ?: return null

        return try {
            val plane = image.planes[0]
            val buffer = plane.buffer
            val pixelStride = plane.pixelStride
            val rowStride = plane.rowStride
            val rowPadding = rowStride - pixelStride * width

            val fullBmp = Bitmap.createBitmap(
                width + rowPadding / pixelStride,
                height,
                Bitmap.Config.ARGB_8888
            )
            fullBmp.copyPixelsFromBuffer(buffer)
            val cropped = Bitmap.createBitmap(fullBmp, 0, 0, width, height)
            fullBmp.recycle()

            if (isLikelyDrmBlackFrame(cropped)) {
                consecutiveBlackFrames++
                cropped.recycle()
                return null
            }
            consecutiveBlackFrames = 0

            val out = ByteArrayOutputStream()
            cropped.compress(Bitmap.CompressFormat.JPEG, 65, out)
            cropped.recycle()
            Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
        } catch (_: Exception) {
            null
        } finally {
            image.close()
        }
    }

    private fun isLikelyDrmBlackFrame(bmp: Bitmap): Boolean {
        var brightSamples = 0
        val stepX = (bmp.width / 8).coerceAtLeast(1)
        val stepY = (bmp.height / 8).coerceAtLeast(1)
        for (y in 0 until bmp.height step stepY) {
            for (x in 0 until bmp.width step stepX) {
                val px = bmp.getPixel(x, y)
                val lum = (Color.red(px) + Color.green(px) + Color.blue(px)) / 3
                if (lum > 14) brightSamples++
            }
        }
        return brightSamples <= 1
    }

    fun stop() {
        isRunning = false
        scanJob?.cancel()
        scanJob = null
        try { virtualDisplay?.release() } catch (_: Exception) {}
        try { imageReader?.close() } catch (_: Exception) {}
        virtualDisplay = null
        imageReader = null
    }
}
