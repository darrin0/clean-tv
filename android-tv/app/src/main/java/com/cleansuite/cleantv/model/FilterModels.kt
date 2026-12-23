package com.cleansuite.cleantv.model

import org.json.JSONArray
import org.json.JSONObject

data class FilterCue(
    val id: String,
    val action: String,      // "mute" | "blackout" | "both"
    val category: String,    // "language" | "immodesty" | "violence" | "scary" | "substance" | "custom"
    val severity: String,    // "mild" | "moderate" | "severe"
    val startMs: Long,
    val endMs: Long,
    val label: String,
    val note: String = "",
    val source: String = "manual", // "ai-adjusted" | "ai" | "subtitle-exact" | "manual" | "caption-est"
    val calibrated: Boolean = true,
    val aiMissCount: Int = 0
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("action", action)
        put("category", category)
        put("severity", severity)
        put("startMs", startMs)
        put("endMs", endMs)
        put("label", label)
        put("note", note)
        put("source", source)
        put("calibrated", calibrated)
        put("aiMissCount", aiMissCount)
    }

    companion object {
        fun fromJson(obj: JSONObject): FilterCue = FilterCue(
            id = obj.optString("id", "cue_${obj.optLong("startMs")}"),
            action = obj.optString("action", "mute"),
            category = obj.optString("category", "language"),
            severity = obj.optString("severity", "moderate"),
            startMs = obj.optLong("startMs", 0L),
            endMs = obj.optLong("endMs", 0L),
            label = obj.optString("label", "Filtered"),
            note = obj.optString("note", ""),
            source = obj.optString("source", "manual"),
            calibrated = obj.optBoolean("calibrated", true),
            aiMissCount = obj.optInt("aiMissCount", 0)
        )
    }
}

data class FilterRecord(
    val mediaKey: String,
    val title: String,
    val mediaType: String,
    val season: Int,
    val episode: Int,
    val calibrated: Boolean,
    val allAiVerified: Boolean,
    val revision: Int,
    val cues: List<FilterCue>
) {
    companion object {
        fun fromJson(obj: JSONObject): FilterRecord {
            val arr = obj.optJSONArray("cues") ?: JSONArray()
            val list = mutableListOf<FilterCue>()
            for (i in 0 until arr.length()) {
                arr.optJSONObject(i)?.let { list.add(FilterCue.fromJson(it)) }
            }
            return FilterRecord(
                mediaKey = obj.optString("mediaKey", ""),
                title = obj.optString("title", "Untitled"),
                mediaType = obj.optString("mediaType", "movie"),
                season = obj.optInt("season", 0),
                episode = obj.optInt("episode", 0),
                calibrated = obj.optBoolean("calibrated", false),
                allAiVerified = obj.optBoolean("allAiVerified", false),
                revision = obj.optInt("revision", 1),
                cues = list.sortedBy { it.startMs }
            )
        }
    }
}

data class CategoryRule(
    val enabled: Boolean = true,
    val minSeverity: String = "mild",
    val action: String = "mute"
)

data class TimingSettings(
    val muteLeadMs: Long = 250L,
    val muteTrailMs: Long = 220L,
    val blackoutLeadMs: Long = 400L,
    val blackoutTrailMs: Long = 300L,
    val captionMuteHoldMs: Long = 1800L
)

data class AutoScanSettings(
    val autoSubtitleLookupEnabled: Boolean = true,
    val liveCaptionsEnabled: Boolean = true,
    val audioWhisperEnabled: Boolean = true,
    val videoVisionEnabled: Boolean = false,
    val visionIntervalSec: Int = 3
)

data class RemoteMarkingSettings(
    val enabled: Boolean = true,
    val instantBlackoutWhileMarking: Boolean = true,
    val defaultBlackoutCategory: String = "immodesty",
    val defaultBlackoutAction: String = "both"
)

data class ParentSettings(
    val masterEnabled: Boolean = true,
    val agePreset: String = "strict_under_10",
    val categories: Map<String, CategoryRule> = defaultCategories(),
    val customBlockedWords: List<String> = emptyList(),
    val timing: TimingSettings = TimingSettings(),
    val blackoutStyle: String = "shield",
    val autoScan: AutoScanSettings = AutoScanSettings(),
    val remoteMarking: RemoteMarkingSettings = RemoteMarkingSettings(),
    val monitoredPackages: Set<String> = defaultPackages()
) {
    fun isPackageMonitored(pkg: String): Boolean {
        if (pkg.isBlank()) return false
        if (monitoredPackages.isEmpty()) return true
        return monitoredPackages.contains(pkg)
    }

    companion object {
        fun defaultCategories(): Map<String, CategoryRule> = mapOf(
            "language" to CategoryRule(true, "mild", "mute"),
            "immodesty" to CategoryRule(true, "mild", "blackout"),
            "violence" to CategoryRule(true, "mild", "both"),
            "scary" to CategoryRule(true, "moderate", "both"),
            "substance" to CategoryRule(true, "moderate", "blackout"),
            "custom" to CategoryRule(true, "mild", "both")
        )

        fun defaultPackages(): Set<String> = setOf(
            "com.netflix.ninja",
            "com.netflix.mediaclient",
            "com.google.android.youtube.tv",
            "com.google.android.youtube.tvkids",
            "com.disney.disneyplus",
            "com.amazon.amazonvideo.livingroom",
            "com.amazon.avod.thirdpartyclient",
            "com.hulu.livingroomplus",
            "com.wbd.stream",
            "com.peacocktv.peacockandroid",
            "com.cbs.ott",
            "com.apple.atve.androidtv.appletv",
            "com.plexapp.android",
            "org.jellyfin.androidtv",
            "com.tubitv"
        )

        fun fromJson(obj: JSONObject): ParentSettings {
            val catObj = obj.optJSONObject("categories")
            val cats = defaultCategories().toMutableMap()
            if (catObj != null) {
                for (key in cats.keys.toList()) {
                    val c = catObj.optJSONObject(key) ?: continue
                    cats[key] = CategoryRule(
                        enabled = c.optBoolean("enabled", true),
                        minSeverity = c.optString("minSeverity", "mild"),
                        action = c.optString("action", "mute")
                    )
                }
            }

            val wordsArr = obj.optJSONArray("customBlockedWords") ?: JSONArray()
            val words = mutableListOf<String>()
            for (i in 0 until wordsArr.length()) {
                val w = wordsArr.optString(i, "").trim()
                if (w.length >= 2) words.add(w)
            }

            val tObj = obj.optJSONObject("timing")
            val timing = TimingSettings(
                muteLeadMs = tObj?.optLong("muteLeadMs", 250L) ?: 250L,
                muteTrailMs = tObj?.optLong("muteTrailMs", 220L) ?: 220L,
                blackoutLeadMs = tObj?.optLong("blackoutLeadMs", 400L) ?: 400L,
                blackoutTrailMs = tObj?.optLong("blackoutTrailMs", 300L) ?: 300L,
                captionMuteHoldMs = tObj?.optLong("captionMuteHoldMs", 1800L) ?: 1800L
            )

            val aObj = obj.optJSONObject("autoScan")
            val autoScan = AutoScanSettings(
                autoSubtitleLookupEnabled = aObj?.optBoolean("autoSubtitleLookupEnabled", true) ?: true,
                liveCaptionsEnabled = aObj?.optBoolean("liveCaptionsEnabled", true) ?: true,
                audioWhisperEnabled = aObj?.optBoolean("audioWhisperEnabled", true) ?: true,
                videoVisionEnabled = aObj?.optBoolean("videoVisionEnabled", false) ?: false,
                visionIntervalSec = aObj?.optInt("visionIntervalSec", 3) ?: 3
            )

            val rObj = obj.optJSONObject("remoteMarking")
            val remoteMarking = RemoteMarkingSettings(
                enabled = rObj?.optBoolean("enabled", true) ?: true,
                instantBlackoutWhileMarking = rObj?.optBoolean("instantBlackoutWhileMarking", true) ?: true,
                defaultBlackoutCategory = rObj?.optString("defaultBlackoutCategory", "immodesty") ?: "immodesty",
                defaultBlackoutAction = rObj?.optString("defaultBlackoutAction", "both") ?: "both"
            )

            val appsArr = obj.optJSONArray("monitoredApps")
            val pkgs = mutableSetOf<String>()
            if (appsArr != null) {
                for (i in 0 until appsArr.length()) {
                    val app = appsArr.optJSONObject(i) ?: continue
                    if (app.optBoolean("enabled", true)) {
                        val pkg = app.optString("pkg", "").trim()
                        if (pkg.isNotEmpty()) pkgs.add(pkg)
                    }
                }
            }

            return ParentSettings(
                masterEnabled = obj.optBoolean("masterEnabled", true),
                agePreset = obj.optString("agePreset", "strict_under_10"),
                categories = cats,
                customBlockedWords = words,
                timing = timing,
                blackoutStyle = obj.optString("blackoutStyle", "shield"),
                autoScan = autoScan,
                remoteMarking = remoteMarking,
                monitoredPackages = if (pkgs.isEmpty()) defaultPackages() else pkgs
            )
        }
    }
}

data class ActivePlaybackState(
    val appPackage: String = "",
    val appName: String = "",
    val title: String = "",
    val subtitle: String = "",
    val mediaKey: String = "",
    val season: Int = 0,
    val episode: Int = 0,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    val playbackSpeed: Float = 1.0f,
    val isPlaying: Boolean = false,
    val positionUpdateElapsedMs: Long = 0L
)

data class RemoteCommand(
    val id: String,
    val type: String,
    val valueMs: Long,
    val durationMs: Long,
    val title: String = "",
    val season: Int = 0,
    val episode: Int = 0,
    val positionMs: Long = 0L
)

object MediaKeyUtils {
    private val SEASON_EP_REGEX = Regex("""(?i)\bS(\d{1,2})\s*[:\-]?\s*E(\d{1,3})\b""")
    private val SEASON_WORD_REGEX = Regex("""(?i)season\s+(\d{1,2}).*?episode\s+(\d{1,3})""")

    fun normalizeComparable(text: String): String {
        return text.lowercase()
            .replace("'", "")
            .replace("’", "")
            .replace(Regex("[^a-z0-9]+"), " ")
            .trim()
    }

    fun parseSeasonEpisode(text: String): Pair<Int, Int> {
        SEASON_EP_REGEX.find(text)?.let { m ->
            val s = m.groupValues[1].toIntOrNull() ?: 0
            val e = m.groupValues[2].toIntOrNull() ?: 0
            if (s > 0 || e > 0) return s to e
        }
        SEASON_WORD_REGEX.find(text)?.let { m ->
            val s = m.groupValues[1].toIntOrNull() ?: 0
            val e = m.groupValues[2].toIntOrNull() ?: 0
            if (s > 0 || e > 0) return s to e
        }
        return 0 to 0
    }

    fun buildMediaKey(title: String, subtitle: String = ""): Triple<String, Int, Int> {
        val combined = "$title $subtitle"
        val (s, e) = parseSeasonEpisode(combined)
        val cleanTitle = title
            .replace(SEASON_EP_REGEX, "")
            .replace(Regex("""\(\d{4}\)"""), "")
            .trim()
        val norm = normalizeComparable(cleanTitle.ifBlank { title })
        if (norm.isBlank()) return Triple("", 0, 0)
        val key = if (s > 0 || e > 0) {
            "episode::$norm::s${s.toString().padStart(2, '0')}e${e.toString().padStart(2, '0')}"
        } else {
            "movie::$norm"
        }
        return Triple(key, s, e)
    }

    fun formatTimestamp(ms: Long): String {
        val safe = ms.coerceAtLeast(0L)
        val totalTenths = safe / 100L
        val tenths = totalTenths % 10
        val totalSec = totalTenths / 10
        val secs = totalSec % 60
        val mins = (totalSec / 60) % 60
        val hrs = totalSec / 3600
        return "%d:%02d:%02d.%d".format(hrs, mins, secs, tenths)
    }
}
