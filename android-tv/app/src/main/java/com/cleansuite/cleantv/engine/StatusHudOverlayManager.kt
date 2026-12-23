package com.cleansuite.cleantv.engine

import android.content.Context
import android.graphics.PixelFormat
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.WindowManager
import android.widget.TextView
import com.cleansuite.cleantv.R
import com.cleansuite.cleantv.service.CaptionAndOverlayAccessibilityService

/**
 * Unobtrusive top-right TV Status Pill overlay.
 * Replaces Android 12–14 background Toasts (which Google TV silently suppresses)
 * so sync locks, CH+/CH- marks, and active mute/blackout triggers are always visible on TV.
 */
class StatusHudOverlayManager(private val appContext: Context) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private var activeWm: WindowManager? = null
    private var hudView: View? = null
    private var isShowing = false

    private val autoHideRunnable = Runnable { hideOnMain() }

    fun showStatus(message: String, title: String = "CLEAN TV", durationMs: Long = 3200L) {
        mainHandler.post {
            showOrUpdateOnMain(title, message, durationMs)
        }
    }

    private fun showOrUpdateOnMain(title: String, message: String, durationMs: Long) {
        mainHandler.removeCallbacks(autoHideRunnable)

        if (!isShowing) {
            val accService = CaptionAndOverlayAccessibilityService.instance
            val useAccLayer = accService != null
            if (!useAccLayer && !Settings.canDrawOverlays(appContext)) return

            val hostCtx: Context = accService ?: appContext
            val wm = hostCtx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
            val view = LayoutInflater.from(appContext).inflate(R.layout.overlay_status_hud, null)

            val windowType = if (useAccLayer) {
                WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY
            } else {
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            }

            val flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN

            val params = WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                windowType,
                flags,
                PixelFormat.TRANSLUCENT
            ).apply {
                gravity = Gravity.TOP or Gravity.END
                x = 32
                y = 28
            }

            try {
                wm.addView(view, params)
                activeWm = wm
                hudView = view
                isShowing = true
            } catch (_: Exception) {
                return
            }
        }

        val v = hudView ?: return
        v.findViewById<TextView>(R.id.statusHudTitle).text = title
        v.findViewById<TextView>(R.id.statusHudMessage).text = message

        if (durationMs > 0L) {
            mainHandler.postDelayed(autoHideRunnable, durationMs.coerceIn(1200L, 12000L))
        }
    }

    private fun hideOnMain() {
        mainHandler.removeCallbacks(autoHideRunnable)
        if (!isShowing) return
        val v = hudView
        val wm = activeWm
        hudView = null
        activeWm = null
        isShowing = false
        if (v != null && wm != null) {
            try {
                wm.removeViewImmediate(v)
            } catch (_: Exception) {
            }
        }
    }

    fun release() {
        mainHandler.post { hideOnMain() }
    }
}
