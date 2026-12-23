package com.cleansuite.cleantv.network

import com.cleansuite.cleantv.BuildConfig
import com.cleansuite.cleantv.model.FilterCue
import com.cleansuite.cleantv.model.FilterRecord
import com.cleansuite.cleantv.model.ParentSettings
import com.cleansuite.cleantv.model.RemoteCommand
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

data class DeviceRegistrationResult(
    val paired: Boolean,
    val pairingCode: String,
    val deviceToken: String
)

data class HeartbeatResponse(
    val paired: Boolean,
    val syncOffsetMs: Long,
    val command: RemoteCommand?,
    val settings: ParentSettings?
)

class CleanTvApiClient(
    private val baseUrlProvider: () -> String = { BuildConfig.CLEAN_TV_API_BASE }
) {
    private fun baseUrl(): String = baseUrlProvider().trimEnd('/')

    private fun requestJson(method: String, path: String, body: JSONObject? = null, timeoutMs: Int = 12000): JSONObject? {
        var conn: HttpURLConnection? = null
        return try {
            val url = URL("${baseUrl()}$path")
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                setRequestProperty("Accept", "application/json")
                if (body != null) {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                }
            }
            if (body != null) {
                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                    writer.write(body.toString())
                    writer.flush()
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.let { s ->
                BufferedReader(InputStreamReader(s, Charsets.UTF_8)).use { it.readText() }
            }.orEmpty()
            if (text.isBlank()) null else JSONObject(text)
        } catch (_: Exception) {
            null
        } finally {
            conn?.disconnect()
        }
    }

    suspend fun fetchFilterForMedia(
        mediaKey: String,
        title: String,
        season: Int,
        episode: Int,
        seriesName: String = "",
        durationMs: Long = 0L,
        autoFetch: Boolean = true
    ): FilterRecord? =
        withContext(Dispatchers.IO) {
            val q = buildString {
                append("/api/filters?key=").append(URLEncoder.encode(mediaKey, "UTF-8"))
                append("&title=").append(URLEncoder.encode(title, "UTF-8"))
                if (seriesName.isNotBlank()) append("&series=").append(URLEncoder.encode(seriesName, "UTF-8"))
                if (season > 0) append("&season=").append(season)
                if (episode > 0) append("&episode=").append(episode)
                if (durationMs > 0L) append("&durationMs=").append(durationMs)
                if (autoFetch) append("&autoFetch=1")
            }
            val res = requestJson("GET", q, timeoutMs = if (autoFetch) 20000 else 12000)
                ?: return@withContext null
            if (!res.optBoolean("ok", false) || !res.optBoolean("found", false)) return@withContext null
            val recObj = res.optJSONObject("record") ?: return@withContext null
            FilterRecord.fromJson(recObj)
        }

    suspend fun pushCuesToSharedDb(
        mediaKey: String,
        title: String,
        season: Int,
        episode: Int,
        durationMs: Long,
        cues: List<FilterCue>
    ): FilterRecord? = withContext(Dispatchers.IO) {
        val arr = JSONArray()
        cues.forEach { arr.put(it.toJson()) }
        val payload = JSONObject().apply {
            put("mediaKey", mediaKey)
            put("title", title)
            put("mediaType", if (season > 0 || episode > 0) "episode" else "movie")
            put("season", season)
            put("episode", episode)
            put("durationMs", durationMs)
            put("merge", true)
            put("cues", arr)
        }
        val res = requestJson("POST", "/api/filters", payload) ?: return@withContext null
        val recObj = res.optJSONObject("record") ?: return@withContext null
        FilterRecord.fromJson(recObj)
    }

    suspend fun scanAudioClip(
        wavBase64: String,
        clipStartMs: Long,
        clipDurationMs: Long,
        promptHint: String = ""
    ): List<FilterCue> = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("audioBase64", wavBase64)
            put("clipStartMs", clipStartMs)
            put("clipDurationMs", clipDurationMs)
            put("promptHint", promptHint)
        }
        val res = requestJson("POST", "/api/scan-audio-clip", payload, timeoutMs = 20000)
            ?: return@withContext emptyList()
        if (!res.optBoolean("ok", false)) return@withContext emptyList()
        val arr = res.optJSONArray("hits") ?: return@withContext emptyList()
        val out = mutableListOf<FilterCue>()
        for (i in 0 until arr.length()) {
            arr.optJSONObject(i)?.let { out.add(FilterCue.fromJson(it)) }
        }
        out
    }

    suspend fun scanVideoFrame(jpegBase64: String, positionMs: Long): FilterCue? =
        withContext(Dispatchers.IO) {
            val payload = JSONObject().apply {
                put("imageBase64", jpegBase64)
                put("positionMs", positionMs)
            }
            val res = requestJson("POST", "/api/scan-video-frame", payload, timeoutMs = 15000)
                ?: return@withContext null
            if (!res.optBoolean("ok", false)) return@withContext null
            val cueObj = res.optJSONObject("cue") ?: return@withContext null
            FilterCue.fromJson(cueObj)
        }

    suspend fun registerDevice(deviceId: String, deviceName: String): DeviceRegistrationResult? =
        withContext(Dispatchers.IO) {
            val payload = JSONObject().apply {
                put("deviceId", deviceId)
                put("deviceName", deviceName)
            }
            val res = requestJson("POST", "/api/devices/register", payload) ?: return@withContext null
            if (!res.optBoolean("ok", false)) return@withContext null
            DeviceRegistrationResult(
                paired = res.optBoolean("paired", false),
                pairingCode = res.optString("pairingCode", ""),
                deviceToken = res.optString("deviceToken", "")
            )
        }

    suspend fun sendHeartbeat(
        deviceId: String,
        appPackage: String,
        appName: String,
        title: String,
        mediaKey: String,
        positionMs: Long,
        durationMs: Long,
        isPlaying: Boolean,
        blackoutActive: Boolean,
        muteActive: Boolean,
        activeCueCount: Int,
        filterStatus: String,
        syncOffsetMs: Long,
        needsResync: Boolean = false
    ): HeartbeatResponse? = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("deviceId", deviceId)
            put("appPackage", appPackage)
            put("appName", appName)
            put("title", title)
            put("mediaKey", mediaKey)
            put("positionMs", positionMs)
            put("durationMs", durationMs)
            put("isPlaying", isPlaying)
            put("blackoutActive", blackoutActive)
            put("muteActive", muteActive)
            put("activeCueCount", activeCueCount)
            put("filterStatus", filterStatus)
            put("syncOffsetMs", syncOffsetMs)
            put("needsResync", needsResync)
        }
        val res = requestJson("POST", "/api/devices/heartbeat", payload, timeoutMs = 8000)
            ?: return@withContext null
        if (!res.optBoolean("ok", false)) return@withContext null

        val cmdObj = res.optJSONObject("command")
        val cmd = if (cmdObj != null && cmdObj.optString("type").isNotBlank()) {
            RemoteCommand(
                id = cmdObj.optString("id", ""),
                type = cmdObj.optString("type", ""),
                valueMs = cmdObj.optLong("valueMs", 0L),
                durationMs = cmdObj.optLong("durationMs", 5000L),
                title = cmdObj.optString("title", ""),
                season = cmdObj.optInt("season", 0),
                episode = cmdObj.optInt("episode", 0),
                positionMs = cmdObj.optLong("positionMs", 0L)
            )
        } else null

        val settingsObj = res.optJSONObject("settings")
        val settings = settingsObj?.let { ParentSettings.fromJson(it) }

        HeartbeatResponse(
            paired = res.optBoolean("paired", false),
            syncOffsetMs = res.optLong("syncOffsetMs", syncOffsetMs),
            command = cmd,
            settings = settings
        )
    }

    suspend fun logAuditEvent(
        deviceId: String,
        deviceName: String,
        appPackage: String,
        mediaKey: String,
        title: String,
        action: String,
        category: String,
        positionMs: Long,
        source: String,
        detail: String
    ) = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("deviceId", deviceId)
            put("deviceName", deviceName)
            put("appPackage", appPackage)
            put("mediaKey", mediaKey)
            put("title", title)
            put("action", action)
            put("category", category)
            put("positionMs", positionMs)
            put("source", source)
            put("detail", detail)
        }
        requestJson("POST", "/api/audit", payload, timeoutMs = 6000)
    }
}
