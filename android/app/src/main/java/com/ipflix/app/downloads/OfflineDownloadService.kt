package com.ipflix.app.downloads

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.ipflix.app.MainActivity
import com.ipflix.app.R

/**
 * Android 14 / 15 / 16 compliant dataSync ForegroundService keeping offline media downloads active
 * while IPFLIX runs in the background. Gracefully pauses and stops on Android 15+ timeout limits
 * while preserving partial `.part` bytes for HTTP Range resume.
 */
class OfflineDownloadService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val manager = OfflineDownloadManager.getInstance(applicationContext)
        when (intent?.action) {
            ACTION_STOP_IF_IDLE -> {
                if (!manager.hasPendingOrActiveWork()) {
                    stopForegroundCompat()
                    stopSelf()
                } else {
                    promoteOrUpdateForeground(manager)
                }
            }
            else -> {
                if (manager.hasPendingOrActiveWork()) {
                    promoteOrUpdateForeground(manager)
                } else {
                    stopForegroundCompat()
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        OfflineDownloadManager.getInstance(applicationContext).handleServiceTimeout()
        stopForegroundCompat()
        stopSelf()
    }

    private fun promoteOrUpdateForeground(manager: OfflineDownloadManager) {
        ensureNotificationChannel()
        val (title, pct) = manager.getNotificationProgressSummary()
        val notification = buildNotification(title, pct)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "IPFLIX Çevrimdışı İndirmeler",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            setShowBadge(false)
            enableVibration(false)
            setSound(null, null)
        }
        nm.createNotificationChannel(channel)
    }

    private fun buildNotification(title: String, percent: Int): Notification {
        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
        val pendingIntent = PendingIntent.getActivity(this, 101, launchIntent, piFlags)

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("IPFLIX · İndiriliyor")
            .setContentText(if (percent > 0) "$title (%$percent)" else title)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setProgress(100, percent.coerceIn(0, 100), percent <= 0)
            .setContentIntent(pendingIntent)
            .build()
    }

    companion object {
        const val ACTION_START_OR_UPDATE = "com.ipflix.app.downloads.START_OR_UPDATE"
        const val ACTION_STOP_IF_IDLE = "com.ipflix.app.downloads.STOP_IF_IDLE"
        private const val CHANNEL_ID = "ipflix_offline_downloads"
        private const val NOTIFICATION_ID = 4102
    }
}
