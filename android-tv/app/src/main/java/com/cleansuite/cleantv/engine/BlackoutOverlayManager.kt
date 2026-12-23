package com.cleansuite.cleantv.engine

import android.content.Context
import android.graphics.PixelFormat
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.LayoutInflater
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import com.cleansuite.cleantv.R
import com.cleansuite.cleantv.service.CaptionAndOverlayAccessibilityService

/**
 * Displays an instant opaque full-screen blackout overlay over any playing TV app.
 * Prefers TYPE_ACCESSIBILITY_OVERLAY when AccessibilityService is enabled (highest reliability
 * over streaming video apps on Android TV & Fire TV), falling back to TYPE_APPLICATION_OVERLAY.
 */
class BlackoutOverlayManager(private val appContext: Context) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private var activeWindowManager: WindowManager? = null
    private var overlayView: View? = null
    private var isShowing = false

    fun isBlackoutShowing(): Boolean = isShowing

    fun updateBlackout(
        show: Boolean,
        style: String = "shield",
        reason: String = "Scene Filtered",
        remainingMs: Long = 0L
    ) {
        mainHandler.post {
            if (show) {
                showOrUpdateOnMain(style, reason, remainingMs)
            } else {
                hideOnMain()
            }
        }
    }

    private fun showOrUpdateOnMain(style: String, reason: String, remainingMs: Long) {
        if (!isShowing) {
            val accService = CaptionAndOverlayAccessibilityService.instance
            val useAccessibilityLayer = accService != null
            if (!useAccessibilityLayer && !Settings.canDrawOverlays(appContext)) {
                return
            }

            val hostContext: Context = accService ?: appContext
            val wm = hostContext.getSystemService(Context.WINDOW_SERVICE) as WindowManager
            val view = LayoutInflater.from(appContext).inflate(R.layout.overlay_blackout, null)

            val windowType = if (useAccessibilityLayer) {
                WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY
            } else {
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            }

            val flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or
                WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON

            val params = WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                windowType,
                flags,
                PixelFormat.OPAQUE
            )

            try {
                wm.addView(view, params)
                activeWindowManager = wm
                overlayView = view
                isShowing = true
            } catch (_: Exception) {
                return
            }
        }

        val view = overlayView ?: return
        val shieldBox = view.findViewById<LinearLayout>(R.id.blackoutShieldBox)
        if (style == "solid_black") {
            shieldBox.visibility = View.GONE
        } else {
            shieldBox.visibility = View.VISIBLE
            view.findViewById<TextView>(R.id.blackoutReason).text = reason.ifBlank { "Scene Filtered" }
            val sec = ((remainingMs + 500L) / 1000L).coerceAtLeast(1L)
            view.findViewById<TextView>(R.id.blackoutCountdown).text =
                if (remainingMs > 0L) "Resuming in ~${sec}s" else "Filtering inappropriate video..."
        }
    }

    private fun hideOnMain() {
        if (!isShowing) return
        val view = overlayView
        val wm = activeWindowManager
        overlayView = null
        activeWindowManager = null
        isShowing = false
        if (view != null && wm != null) {
            try {
                wm.removeViewImmediate(view)
            } catch (_: Exception) {
            }
        }
    }

    fun release() {
        mainHandler.post { hideOnMain() }
    }
}
