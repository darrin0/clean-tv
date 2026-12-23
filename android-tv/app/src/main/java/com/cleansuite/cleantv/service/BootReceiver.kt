package com.cleansuite.cleantv.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Automatically starts CleanTvGuardService whenever the Android TV / Fire TV boots up.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action == Intent.ACTION_BOOT_COMPLETED) {
            CleanTvGuardService.startGuard(context)
        }
    }
}
