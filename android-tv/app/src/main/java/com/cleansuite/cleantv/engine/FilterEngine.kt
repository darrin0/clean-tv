package com.cleansuite.cleantv.engine

import android.os.SystemClock
import com.cleansuite.cleantv.model.FilterCue
import com.cleansuite.cleantv.model.ParentSettings

data class FilterDecision(
    val shouldBlackout: Boolean,
    val shouldMute: Boolean,
    val blackoutReason: String = "",
    val blackoutRemainingMs: Long = 0L,
    val muteReason: String = "",
    val activeCue: FilterCue? = null
)

/**
 * Evaluates timed cues, live closed-caption hits, vision hits, and parent remote overrides
 * at 40ms resolution to decide the exact timing for screen blackouts and audio mutes.
 */
class FilterEngine {
    @Volatile var settings: ParentSettings = ParentSettings()
    @Volatile var cues: List<FilterCue> = emptyList()

    @Volatile private var temporaryMuteUntilElapsedMs: Long = 0L
    @Volatile private var temporaryMuteReason: String = ""

    @Volatile private var temporaryBlackoutUntilElapsedMs: Long = 0L
    @Volatile private var temporaryBlackoutReason: String = ""

    private fun severityRank(sev: String): Int = when (sev.lowercase()) {
        "mild" -> 1
        "moderate" -> 2
        "severe" -> 3
        else -> 2
    }

    fun triggerTemporaryMute(durationMs: Long, reason: String) {
        val until = SystemClock.elapsedRealtime() + durationMs.coerceIn(400L, 30000L)
        if (until > temporaryMuteUntilElapsedMs) {
            temporaryMuteUntilElapsedMs = until
            temporaryMuteReason = reason
        }
    }

    fun triggerTemporaryBlackout(durationMs: Long, reason: String) {
        val until = SystemClock.elapsedRealtime() + durationMs.coerceIn(500L, 30000L)
        if (until > temporaryBlackoutUntilElapsedMs) {
            temporaryBlackoutUntilElapsedMs = until
            temporaryBlackoutReason = reason
        }
    }

    fun clearTemporaryOverrides() {
        temporaryMuteUntilElapsedMs = 0L
        temporaryBlackoutUntilElapsedMs = 0L
    }

    fun isSeverityBlocked(category: String, severity: String): Boolean {
        val rule = settings.categories[category] ?: return true
        if (!rule.enabled) return false
        return severityRank(severity) >= severityRank(rule.minSeverity)
    }

    fun evaluate(positionMs: Long): FilterDecision {
        val currentSettings = settings
        val nowElapsed = SystemClock.elapsedRealtime()

        var blackout = false
        var mute = false
        var blackoutReason = ""
        var blackoutRemainingMs = 0L
        var muteReason = ""
        var activeCue: FilterCue? = null

        // 1. Temporary live-caption mute or parent remote force mute
        if (nowElapsed < temporaryMuteUntilElapsedMs) {
            mute = true
            muteReason = temporaryMuteReason
        }

        // 2. Temporary vision blackout or parent remote force blackout
        if (nowElapsed < temporaryBlackoutUntilElapsedMs) {
            blackout = true
            blackoutReason = temporaryBlackoutReason
            blackoutRemainingMs = (temporaryBlackoutUntilElapsedMs - nowElapsed).coerceAtLeast(0L)
        }

        // 3. Timed filter cues from shared Cloudflare D1 database
        if (currentSettings.masterEnabled && positionMs >= 0L) {
            val timing = currentSettings.timing
            for (cue in cues) {
                val rule = currentSettings.categories[cue.category]
                if (rule != null && !rule.enabled) continue
                if (rule != null && severityRank(cue.severity) < severityRank(rule.minSeverity)) continue

                // Effective action combines the cue's intent with parent category preferences
                val wantsBlackout = cue.action == "blackout" || cue.action == "both" ||
                    (rule != null && (rule.action == "blackout" || rule.action == "both") && cue.category != "language")
                val wantsMute = cue.action == "mute" || cue.action == "both" ||
                    (rule != null && (rule.action == "mute" || rule.action == "both"))

                if (wantsBlackout) {
                    val start = (cue.startMs - timing.blackoutLeadMs).coerceAtLeast(0L)
                    val end = cue.endMs + timing.blackoutTrailMs
                    if (positionMs in start..end) {
                        blackout = true
                        blackoutReason = cue.label.ifBlank { "Scene Filtered" }
                        blackoutRemainingMs = (end - positionMs).coerceAtLeast(blackoutRemainingMs)
                        activeCue = cue
                    }
                }

                if (wantsMute) {
                    val start = (cue.startMs - timing.muteLeadMs).coerceAtLeast(0L)
                    val end = cue.endMs + timing.muteTrailMs
                    if (positionMs in start..end) {
                        mute = true
                        muteReason = cue.label.ifBlank { "Audio Muted" }
                        if (activeCue == null) activeCue = cue
                    }
                }
            }
        }

        return FilterDecision(
            shouldBlackout = blackout,
            shouldMute = mute,
            blackoutReason = blackoutReason,
            blackoutRemainingMs = blackoutRemainingMs,
            muteReason = muteReason,
            activeCue = activeCue
        )
    }
}
