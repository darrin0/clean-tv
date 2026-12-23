package com.cleansuite.cleantv.service

import android.accessibilityservice.AccessibilityService
import android.os.SystemClock
import android.view.KeyEvent
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * AccessibilityService with two critical roles on Android TV / Google TV / Fire TV:
 * 1. Provides the privileged TYPE_ACCESSIBILITY_OVERLAY context so BlackoutOverlayManager
 *    reliably covers streaming apps during inappropriate scenes.
 * 2. Scans live Closed Captions / Subtitles appearing on screen and forwards caption lines
 *    to CleanTvGuardService for instant zero-latency profanity muting + D1 cue learning.
 */
class CaptionAndOverlayAccessibilityService : AccessibilityService() {

    private var lastCaptionText: String = ""
    private var lastCaptionTimeMs: Long = 0L

    // One-tap TV remote marking state (universal Mute button + optional Red/Blue keys)
    private var lastMuteTapElapsedMs: Long = 0L
    private var muteDownElapsedMs: Long = 0L
    private var muteLongPressHandled: Boolean = false

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onKeyEvent(event: KeyEvent?): Boolean {
        if (event == null) return false
        if (!CleanTvGuardService.isRemoteMarkingEnabled()) return false

        when (event.keyCode) {
            // Dedicated color buttons (Sony / TCL / Hisense / universal remotes)
            KeyEvent.KEYCODE_PROG_BLUE -> {
                if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                    CleanTvGuardService.markMuteNowFromRemote()
                }
                return true
            }
            KeyEvent.KEYCODE_PROG_RED -> {
                if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                    CleanTvGuardService.toggleBlackoutMarkFromRemote()
                }
                return true
            }
            // Universal Mute button (works on Google TV, Chromecast, Onn, Fire TV remotes):
            // - Single tap: passes through normally to mute/unmute TV
            // - Double tap (<550ms): marks profanity mute cue & saves to D1
            // - Hold (~750ms+): toggles Blackout Scene Start / End (and shields TV immediately)
            KeyEvent.KEYCODE_VOLUME_MUTE -> {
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
                    if (now - lastMuteTapElapsedMs <= 550L) {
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

        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            CleanTvGuardService.onForegroundPackageChanged(pkg)
        }

        // Fast-path check of event text (covers many TV caption renderers)
        val sb = StringBuilder()
        event.text?.forEach { cs ->
            val t = cs?.toString()?.trim()
            if (!t.isNullOrEmpty() && t.length in 2..220) {
                if (sb.isNotEmpty()) sb.append(' ')
                sb.append(t)
            }
        }
        if (sb.isNotEmpty()) {
            dispatchCaptionCandidate(pkg, sb.toString())
            return
        }

        // Fallback: inspect caption/subtitle views in event source subtree
        val src = event.source ?: return
        try {
            inspectNodeForCaptions(pkg, src, 0)
        } finally {
            try { src.recycle() } catch (_: Exception) {}
        }
    }

    private fun inspectNodeForCaptions(pkg: String, node: AccessibilityNodeInfo, depth: Int) {
        if (depth > 4) return
        val idName = node.viewIdResourceName?.lowercase().orEmpty()
        val clsName = node.className?.toString()?.lowercase().orEmpty()
        val txt = node.text?.toString()?.trim().orEmpty()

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
