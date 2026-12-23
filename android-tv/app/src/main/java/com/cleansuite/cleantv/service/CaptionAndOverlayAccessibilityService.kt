package com.cleansuite.cleantv.service

import android.accessibilityservice.AccessibilityService
import android.os.SystemClock
import android.view.KeyEvent
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * AccessibilityService with three critical roles on Android TV / Google TV / Fire TV:
 * 1. Provides the privileged TYPE_ACCESSIBILITY_OVERLAY context so BlackoutOverlayManager
 *    reliably covers streaming apps during inappropriate scenes.
 * 2. Scans live Closed Captions / Subtitles (and fallback playback time readouts on apps like
 *    Amazon Prime Video that hide MediaSession) for zero-latency profanity muting.
 * 3. Captures one-tap TV remote marking hotkeys (CH+/CH-, Red/Blue, and double/long-press Mute).
 */
class CaptionAndOverlayAccessibilityService : AccessibilityService() {

    private var lastCaptionText: String = ""
    private var lastCaptionTimeMs: Long = 0L

    // One-tap TV remote marking state (CH+/CH-, Red/Blue, and both Mute keycodes 164 & 91)
    private var lastMuteTapElapsedMs: Long = 0L
    private var muteDownElapsedMs: Long = 0L
    private var muteLongPressHandled: Boolean = false

    private val timeReadoutRegex = Regex("""^\s*(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)\s*$""")

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onKeyEvent(event: KeyEvent?): Boolean {
        if (event == null) return false
        if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
            CleanTvGuardService.onRemoteKeyObserved(KeyEvent.keyCodeToString(event.keyCode))
            when (event.keyCode) {
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD,
                KeyEvent.KEYCODE_MEDIA_REWIND,
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
                KeyEvent.KEYCODE_DPAD_LEFT,
                KeyEvent.KEYCODE_DPAD_RIGHT -> CleanTvGuardService.onPotentialSeekOrPauseKey()
            }
        }
        if (!CleanTvGuardService.isRemoteMarkingEnabled()) return false

        when (event.keyCode) {
            // Channel Up / Blue button -> 1-tap Mark Swear Mute Now (unused in Prime/Netflix/YouTube/Disney+)
            KeyEvent.KEYCODE_CHANNEL_UP,
            KeyEvent.KEYCODE_PROG_BLUE -> {
                if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                    CleanTvGuardService.markMuteNowFromRemote()
                }
                return true
            }
            // Channel Down / Red button -> 1-tap Shield TV & Toggle Blackout Scene Start / End
            KeyEvent.KEYCODE_CHANNEL_DOWN,
            KeyEvent.KEYCODE_PROG_RED -> {
                if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                    CleanTvGuardService.toggleBlackoutMarkFromRemote()
                }
                return true
            }
            // Both Android Mute keycodes (164 VOLUME_MUTE and 91 MUTE) when remote sends Bluetooth Mute:
            // - Single tap: passes through normally
            // - Double tap (<650ms): marks profanity mute cue & saves to D1
            // - Hold (~750ms+): shields TV & toggles Blackout Scene Start / End
            KeyEvent.KEYCODE_VOLUME_MUTE,
            KeyEvent.KEYCODE_MUTE -> {
                val now = SystemClock.elapsedRealtime()
                if (event.action == KeyEvent.ACTION_DOWN) {
                    if (event.repeatCount == 0) {
                        muteDownElapsedMs = now
                        muteLongPressHandled = false
                    } else if (!muteLongPressHandled && now - muteDownElapsedMs >= 750L) {
                        muteLongPressHandled = true
                        CleanTvGuardService.toggleBlackoutMarkFromRemote()
                        return true
                    }
                    return false
                }
                if (event.action == KeyEvent.ACTION_UP) {
                    val heldMs = now - muteDownElapsedMs
                    if (muteLongPressHandled) {
                        muteLongPressHandled = false
                        return true
                    }
                    if (heldMs >= 750L) {
                        CleanTvGuardService.toggleBlackoutMarkFromRemote()
                        return true
                    }
                    if (now - lastMuteTapElapsedMs <= 650L) {
                        lastMuteTapElapsedMs = 0L
                        CleanTvGuardService.markMuteNowFromRemote()
                    } else {
                        lastMuteTapElapsedMs = now
                    }
                    return false
                }
            }
        }
        return false
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        val pkg = event.packageName?.toString() ?: return
        if (pkg == packageName) return // Never scan Clean TV's own UI

        // Track foreground package on BOTH window state and content updates
        CleanTvGuardService.onForegroundPackageChanged(pkg)

        // Fast-path check of event text (covers many TV caption renderers)
        val sb = StringBuilder()
        event.text?.forEach { cs ->
            val t = cs?.toString()?.trim()
            if (!t.isNullOrEmpty() && t.length in 2..220) {
                tryExtractTimeReadout(pkg, t)
                if (sb.isNotEmpty()) sb.append(' ')
                sb.append(t)
            }
        }
        if (sb.isNotEmpty()) {
            dispatchCaptionCandidate(pkg, sb.toString())
            return
        }

        // Fallback: inspect caption/subtitle/player-timer views in event source subtree
        val src = event.source ?: return
        try {
            inspectNodeForCaptions(pkg, src, 0)
        } finally {
            try { src.recycle() } catch (_: Exception) {}
        }
    }

    private fun tryExtractTimeReadout(pkg: String, text: String) {
        val m = timeReadoutRegex.matchEntire(text) ?: return
        val hrs = m.groupValues[1].toLongOrNull() ?: 0L
        val mins = m.groupValues[2].toLongOrNull() ?: 0L
        val secs = m.groupValues[3].toLongOrNull() ?: 0L
        val ms = (hrs * 3600L + mins * 60L + secs) * 1000L
        if (ms > 0L) {
            CleanTvGuardService.onAccessibilityTimeHint(pkg, ms)
        }
    }

    private fun inspectNodeForCaptions(pkg: String, node: AccessibilityNodeInfo, depth: Int) {
        if (depth > 4) return
        val idName = node.viewIdResourceName?.lowercase().orEmpty()
        val clsName = node.className?.toString()?.lowercase().orEmpty()
        val txt = node.text?.toString()?.trim().orEmpty()

        if (txt.isNotEmpty()) {
            tryExtractTimeReadout(pkg, txt)
        }

        val looksLikeCaption = idName.contains("subtitle") ||
            idName.contains("caption") ||
            clsName.contains("subtitle") ||
            clsName.contains("caption")

        if (txt.length in 3..220 && (looksLikeCaption || depth <= 2)) {
            dispatchCaptionCandidate(pkg, txt)
        }

        for (i in 0 until node.childCount.coerceAtMost(12)) {
            val child = node.getChild(i) ?: continue
            try {
                inspectNodeForCaptions(pkg, child, depth + 1)
            } finally {
                try { child.recycle() } catch (_: Exception) {}
            }
        }
    }

    private fun dispatchCaptionCandidate(pkg: String, text: String) {
        val now = System.currentTimeMillis()
        if (text == lastCaptionText && now - lastCaptionTimeMs < 1500L) return
        lastCaptionText = text
        lastCaptionTimeMs = now
        CleanTvGuardService.onLiveCaptionText(pkg, text)
    }

    override fun onInterrupt() {
        // Nothing to interrupt
    }

    override fun onDestroy() {
        super.onDestroy()
        if (instance == this) instance = null
    }

    companion object {
        @Volatile
        var instance: CaptionAndOverlayAccessibilityService? = null
            private set
    }
}

