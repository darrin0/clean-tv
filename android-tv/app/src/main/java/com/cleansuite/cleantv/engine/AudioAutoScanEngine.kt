package com.cleansuite.cleantv.engine

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.os.Build
import android.util.Base64
import com.cleansuite.cleantv.model.FilterCue
import com.cleansuite.cleantv.network.CleanTvApiClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.sqrt

/**
 * Clean Music-style Audio Auto-Scan Engine for Android TV.
 * Captures 16kHz mono PCM audio via Android AudioPlaybackCapture (API 29+) or Microphone fallback,
 * slices 12-second clips (with 2-second overlap so no swear word is split across boundaries),
 * sends WAV clips to Cloudflare Workers AI Whisper (/api/scan-audio-clip),
 * and reports exact word-level mute cues back to the shared D1 database!
 */
class AudioAutoScanEngine(
    private val scope: CoroutineScope,
    private val apiClient: CleanTvApiClient,
    private val clock: PlaybackClock,
    private val onCuesLearned: (mediaKey: String, cues: List<FilterCue>) -> Unit
) {
    companion object {
        private const val SAMPLE_RATE = 16000
        private const val CHUNK_MS = 12000L
        private const val STRIDE_MS = 10000L
        private const val RING_MAX_MS = 28000L
        private const val SILENCE_RMS_THRESHOLD = 0.0035
    }

    private data class PcmFrame(
        val mediaKey: String,
        val startPosMs: Long,
        val endPosMs: Long,
        val samples: ShortArray,
        val rms: Double
    )

    private var recordJob: Job? = null
    private var audioRecord: AudioRecord? = null
    private val frames = ArrayDeque<PcmFrame>()
    private val sentChunks = mutableSetOf<String>()

    @Volatile private var activeMediaKey: String = ""
    @Volatile private var nextChunkStartMs: Long = 0L
    @Volatile private var inFlightScans: Int = 0
    @Volatile var isCapturing: Boolean = false
        private set

    fun setCurrentMedia(mediaKey: String, startPositionMs: Long) {
        if (mediaKey == activeMediaKey) return
        activeMediaKey = mediaKey
        synchronized(frames) { frames.clear() }
        sentChunks.clear()
        nextChunkStartMs = (startPositionMs / 1000L) * 1000L
    }

    @SuppressLint("MissingPermission")
    fun start(mediaProjection: MediaProjection? = null): Boolean {
        stop()
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        ).coerceAtLeast(SAMPLE_RATE)

        val format = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(SAMPLE_RATE)
            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
            .build()

        val recorder = try {
            if (mediaProjection != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val captureConfig = AudioPlaybackCaptureConfiguration.Builder(mediaProjection)
                    .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                    .addMatchingUsage(AudioAttributes.USAGE_GAME)
                    .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                    .build()
                AudioRecord.Builder()
                    .setAudioFormat(format)
                    .setBufferSizeInBytes(minBuf * 2)
                    .setAudioPlaybackCaptureConfig(captureConfig)
                    .build()
            } else {
                AudioRecord(
                    MediaRecorder.AudioSource.MIC,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    minBuf * 2
                )
            }
        } catch (_: Exception) {
            return false
        }

        if (recorder.state != AudioRecord.STATE_INITIALIZED) {
            recorder.release()
            return false
        }

        audioRecord = recorder
        recorder.startRecording()
        isCapturing = true

        recordJob = scope.launch(Dispatchers.IO) {
            val readBuf = ShortArray(2048)
            while (isActive && isCapturing) {
                val read = recorder.read(readBuf, 0, readBuf.size)
                if (read <= 0) continue
                val key = activeMediaKey
                if (key.isBlank() || !clock.isRunning()) continue

                val copy = readBuf.copyOf(read)
                var sumSq = 0.0
                for (s in copy) {
                    val norm = s / 32768.0
                    sumSq += norm * norm
                }
                val rms = sqrt(sumSq / copy.size.coerceAtLeast(1))
                val durMs = (read * 1000L) / SAMPLE_RATE
                val endPos = clock.currentPositionMs()
                val startPos = (endPos - durMs).coerceAtLeast(0L)

                synchronized(frames) {
                    frames.addLast(PcmFrame(key, startPos, endPos, copy, rms))
                    val cutoff = endPos - RING_MAX_MS
                    while (frames.isNotEmpty() && (frames.first().mediaKey != key || frames.first().endPosMs < cutoff)) {
                        frames.removeFirst()
                    }
                }

                maybeDispatchChunk(key, endPos)
            }
        }
        return true
    }

    private fun maybeDispatchChunk(mediaKey: String, currentPosMs: Long) {
        if (inFlightScans >= 2) return
        if (currentPosMs > nextChunkStartMs + CHUNK_MS + 6000L) {
            nextChunkStartMs = ((currentPosMs - CHUNK_MS).coerceAtLeast(0L) / 1000L) * 1000L
        }
        val targetEnd = nextChunkStartMs + CHUNK_MS
        if (currentPosMs < targetEnd + 350L) return

        val chunkStart = nextChunkStartMs
        nextChunkStartMs = chunkStart + STRIDE_MS
        val chunkKey = "${mediaKey}_${chunkStart / 1000L}_${targetEnd / 1000L}"
        if (!sentChunks.add(chunkKey)) return

        val matching: List<PcmFrame>
        synchronized(frames) {
            matching = frames.filter {
                it.mediaKey == mediaKey && it.endPosMs >= chunkStart && it.startPosMs <= targetEnd
            }
        }
        if (matching.size < 4) return

        val maxRms = matching.maxOf { it.rms }
        if (maxRms < SILENCE_RMS_THRESHOLD) return

        val actualStart = matching.first().startPosMs
        val actualEnd = matching.last().endPosMs
        if (actualEnd - actualStart < 2000L) return

        val totalSamples = matching.sumOf { it.samples.size }
        val combined = ShortArray(totalSamples)
        var offset = 0
        for (f in matching) {
            f.samples.copyInto(combined, offset)
            offset += f.samples.size
        }

        val wavBase64 = encodeWavBase64(combined, SAMPLE_RATE)
        inFlightScans++
        scope.launch(Dispatchers.IO) {
            try {
                val hits = apiClient.scanAudioClip(
                    wavBase64 = wavBase64,
                    clipStartMs = actualStart,
                    clipDurationMs = actualEnd - actualStart
                )
                if (hits.isNotEmpty()) {
                    onCuesLearned(mediaKey, hits)
                }
            } finally {
                inFlightScans = (inFlightScans - 1).coerceAtLeast(0)
            }
        }
    }

    private fun encodeWavBase64(samples: ShortArray, sampleRate: Int): String {
        val dataBytes = samples.size * 2
        val out = ByteArrayOutputStream(44 + dataBytes)
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
            put("RIFF".toByteArray())
            putInt(36 + dataBytes)
            put("WAVE".toByteArray())
            put("fmt ".toByteArray())
            putInt(16)
            putShort(1) // PCM
            putShort(1) // Mono
            putInt(sampleRate)
            putInt(sampleRate * 2)
            putShort(2)
            putShort(16)
            put("data".toByteArray())
            putInt(dataBytes)
        }
        out.write(header.array())
        val pcmBuf = ByteBuffer.allocate(dataBytes).order(ByteOrder.LITTLE_ENDIAN)
        for (s in samples) pcmBuf.putShort(s)
        out.write(pcmBuf.array())
        return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }

    fun stop() {
        isCapturing = false
        recordJob?.cancel()
        recordJob = null
        try {
            audioRecord?.stop()
        } catch (_: Exception) {
        }
        try {
            audioRecord?.release()
        } catch (_: Exception) {
        }
        audioRecord = null
        synchronized(frames) { frames.clear() }
    }
}
