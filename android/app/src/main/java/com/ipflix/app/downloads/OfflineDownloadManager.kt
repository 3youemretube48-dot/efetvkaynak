package com.ipflix.app.downloads

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.StatFs
import com.arthenica.ffmpegkit.FFmpegKit
import com.arthenica.ffmpegkit.FFprobeKit
import com.arthenica.ffmpegkit.ReturnCode
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.Locale
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * Free, unlimited offline download manager backed by internal app storage (`filesDir/downloads`).
 * Supports FIFO queue scheduling, HTTP Range resume (`206 Partial Content` append), quality presets
 * (`source`, `1080p`, `720p`, `480p`), pause/resume/cancel/delete, and Android 15/16 ForegroundService.
 */
class OfflineDownloadManager private constructor(private val appContext: Context) {

    interface Listener {
        fun onDownloadsUpdated(snapshotJson: String)
    }

    private val downloadsDir: File = File(appContext.filesDir, "downloads").apply { mkdirs() }
    private val indexFile: File = File(downloadsDir, "index.json")
    private val indexLock = Any()
    private val items = LinkedHashMap<String, JSONObject>()
    private val listeners = CopyOnWriteArraySet<Listener>()

    private val workerExecutor = Executors.newSingleThreadExecutor()
    private val workerScheduled = AtomicBoolean(false)

    @Volatile
    private var activeItemId: String? = null
    @Volatile
    private var activeCancelReason: String? = null // "paused" | "canceled" | "timeout"
    @Volatile
    private var activeConnection: HttpURLConnection? = null
    @Volatile
    private var activeFfmpegSessionId: Long? = null
    @Volatile
    private var lastNotifyAtMs: Long = 0L

    private val permissiveSslSocketFactory by lazy {
        val tm = arrayOf<TrustManager>(object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {}
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        })
        SSLContext.getInstance("TLS").apply { init(null, tm, SecureRandom()) }.socketFactory
    }

    private val permissiveHostnameVerifier = HostnameVerifier { _, _ -> true }

    init {
        loadIndexFromDisk()
    }

    fun addListener(listener: Listener) {
        listeners.add(listener)
    }

    fun removeListener(listener: Listener) {
        listeners.remove(listener)
    }

    fun getDownloadsDir(): File = downloadsDir

    fun getCompletedFile(id: String): File? {
        val item = synchronized(indexLock) {
            items[id]?.let { JSONObject(it.toString()) }
        } ?: return null
        if (item.optString("status") != "completed") return null
        val fileName = item.optString("fileName", "").trim()
        if (fileName.isBlank()) return null
        val safeName = File(fileName).name
        if (safeName != fileName) return null
        val target = File(downloadsDir, safeName)
        return if (target.isFile && target.length() > 0L) target else null
    }

    fun getMimeTypeForItem(id: String): String {
        val item = synchronized(indexLock) { items[id] }
        val mime = item?.optString("mimeType", "")?.trim().orEmpty()
        if (mime.isNotBlank()) return mime
        val ext = item?.optString("containerExtension", "mp4")?.lowercase(Locale.US) ?: "mp4"
        return mimeForExtension(ext)
    }

    fun getStateSnapshotJson(): String {
        val arr = JSONArray()
        synchronized(indexLock) {
            items.values
                .sortedByDescending { it.optLong("createdAt", 0L) }
                .forEach { arr.put(JSONObject(it.toString())) }
        }
        return JSONObject()
            .put("ok", true)
            .put("items", arr)
            .put("storage", buildStorageInfoJson())
            .toString()
    }

    fun getStorageInfoJson(): String = buildStorageInfoJson().toString()

    fun enqueue(payloadJson: String): String {
        val req = JSONObject(payloadJson)
        val rawUrl = req.optString("sourceUrl", "").trim()
        val httpsUrl = req.optString("httpsStreamUrl", "").trim()
        val effectiveUrl = rawUrl.ifBlank { httpsUrl }
        if (effectiveUrl.isBlank()) {
            return JSONObject().put("ok", false).put("error", "Missing stream URL").toString()
        }
        assertSafeDownloadUrl(effectiveUrl)

        val quality = normalizeQuality(req.optString("quality", "source"))
        val mediaType = if (req.optString("mediaType") == "episode") "episode" else "movie"
        val itemId = req.optString("itemId", "").trim().ifBlank { effectiveUrl.hashCode().toString() }
        val stableId = sanitizeId(req.optString("id", "").ifBlank { "${mediaType}_${itemId}_$quality" })
        val now = System.currentTimeMillis()

        val existing = synchronized(indexLock) { items[stableId]?.let { JSONObject(it.toString()) } }
        if (existing != null) {
            val st = existing.optString("status")
            if (st == "completed") {
                val file = getCompletedFile(stableId)
                if (file != null) {
                    return JSONObject().put("ok", true).put("item", existing).toString()
                }
            }
            if (st == "queued" || st == "downloading" || st == "transcoding") {
                return JSONObject().put("ok", true).put("item", existing).toString()
            }
            if (st == "paused" || st == "failed" || st == "canceled") {
                synchronized(indexLock) {
                    items[stableId]?.apply {
                        put("sourceUrl", effectiveUrl)
                        if (httpsUrl.isNotBlank()) put("httpsStreamUrl", httpsUrl)
                        put("status", "queued")
                        put("error", JSONObject.NULL)
                        put("speedBytesPerSec", 0L)
                        put("updatedAt", now)
                    }
                    persistIndexLocked()
                }
                ensureServiceAndWorker()
                notifyListeners(force = true)
                val updated = synchronized(indexLock) { JSONObject(items[stableId]!!.toString()) }
                return JSONObject().put("ok", true).put("item", updated).toString()
            }
        }

        val item = JSONObject().apply {
            put("id", stableId)
            put("mediaType", mediaType)
            put("itemId", itemId)
            if (req.has("seriesId") && !req.isNull("seriesId")) put("seriesId", req.optString("seriesId"))
            if (req.has("seriesName") && !req.isNull("seriesName")) put("seriesName", req.optString("seriesName"))
            if (req.has("seasonNumber") && !req.isNull("seasonNumber")) put("seasonNumber", req.optInt("seasonNumber"))
            if (req.has("episodeNumber") && !req.isNull("episodeNumber")) put("episodeNumber", req.optInt("episodeNumber"))
            put("title", req.optString("title", "IPFLIX Video").ifBlank { "IPFLIX Video" })
            if (req.has("subtitle") && !req.isNull("subtitle")) put("subtitle", req.optString("subtitle"))
            if (req.has("category") && !req.isNull("category")) put("category", req.optString("category"))
            if (req.has("year") && !req.isNull("year")) put("year", req.optString("year"))
            if (req.has("poster") && !req.isNull("poster")) put("poster", req.optString("poster"))
            if (req.has("backdrop") && !req.isNull("backdrop")) put("backdrop", req.optString("backdrop"))
            if (req.has("plot") && !req.isNull("plot")) put("plot", req.optString("plot"))
            if (req.has("duration") && !req.isNull("duration")) put("duration", req.optString("duration"))
            if (req.has("durationSeconds") && !req.isNull("durationSeconds")) put("durationSeconds", req.optDouble("durationSeconds"))
            put("containerExtension", req.optString("containerExtension", "mp4").ifBlank { "mp4" })
            put("sourceUrl", effectiveUrl)
            if (httpsUrl.isNotBlank()) put("httpsStreamUrl", httpsUrl)
            if (req.has("userAgent") && !req.isNull("userAgent")) put("userAgent", req.optString("userAgent"))
            if (req.has("referer") && !req.isNull("referer")) put("referer", req.optString("referer"))
            put("quality", quality)
            put("status", "queued")
            put("progress", 0.0)
            put("downloadedBytes", 0L)
            put("totalBytes", 0L)
            put("speedBytesPerSec", 0L)
            put("supportsRangeResume", false)
            put("storageBackend", "android_internal")
            put("createdAt", now)
            put("updatedAt", now)
        }

        synchronized(indexLock) {
            items[stableId] = item
            persistIndexLocked()
        }

        ensureServiceAndWorker()
        notifyListeners(force = true)
        return JSONObject().put("ok", true).put("item", JSONObject(item.toString())).toString()
    }

    fun pause(id: String): String {
        val cleanId = sanitizeId(id)
        val wasActive = activeItemId == cleanId
        if (wasActive) {
            activeCancelReason = "paused"
            abortActiveIo()
        }
        synchronized(indexLock) {
            val item = items[cleanId]
                ?: return JSONObject().put("ok", false).put("error", "Not found").toString()
            val st = item.optString("status")
            if (st == "queued" || st == "downloading" || st == "transcoding") {
                item.put("status", "paused")
                item.put("speedBytesPerSec", 0L)
                item.put("updatedAt", System.currentTimeMillis())
                persistIndexLocked()
            }
        }
        notifyListeners(force = true)
        return JSONObject().put("ok", true).toString()
    }

    fun resume(id: String): String {
        val cleanId = sanitizeId(id)
        synchronized(indexLock) {
            val item = items[cleanId]
                ?: return JSONObject().put("ok", false).put("error", "Not found").toString()
            val st = item.optString("status")
            if (st == "paused" || st == "failed" || st == "canceled") {
                item.put("status", "queued")
                item.put("error", JSONObject.NULL)
                item.put("speedBytesPerSec", 0L)
                item.put("updatedAt", System.currentTimeMillis())
                persistIndexLocked()
            }
        }
        ensureServiceAndWorker()
        notifyListeners(force = true)
        return JSONObject().put("ok", true).toString()
    }

    fun cancel(id: String): String {
        val cleanId = sanitizeId(id)
        if (activeItemId == cleanId) {
            activeCancelReason = "canceled"
            abortActiveIo()
        }
        synchronized(indexLock) {
            val item = items.remove(cleanId)
            if (item != null) {
                deleteItemFiles(cleanId, item.optString("fileName", ""))
                persistIndexLocked()
            }
        }
        notifyListeners(force = true)
        return JSONObject().put("ok", true).toString()
    }

    fun delete(id: String): String = cancel(id)

    fun handleServiceTimeout() {
        val currentId = activeItemId
        if (currentId != null) {
            activeCancelReason = "timeout"
            abortActiveIo()
        }
        synchronized(indexLock) {
            var changed = false
            for (item in items.values) {
                val st = item.optString("status")
                if (st == "downloading" || st == "transcoding") {
                    item.put("status", "paused")
                    item.put("speedBytesPerSec", 0L)
                    item.put("updatedAt", System.currentTimeMillis())
                    changed = true
                }
            }
            if (changed) persistIndexLocked()
        }
        notifyListeners(force = true)
    }

    fun hasPendingOrActiveWork(): Boolean = synchronized(indexLock) {
        items.values.any {
            val st = it.optString("status")
            st == "queued" || st == "downloading" || st == "transcoding"
        }
    }

    fun getNotificationProgressSummary(): Pair<String, Int> {
        synchronized(indexLock) {
            val active = items.values.firstOrNull {
                val st = it.optString("status")
                st == "downloading" || st == "transcoding"
            } ?: items.values.firstOrNull { it.optString("status") == "queued" }
            val title = active?.optString("title", "IPFLIX") ?: "IPFLIX"
            val pct = active?.optDouble("progress", 0.0)?.toInt()?.coerceIn(0, 100) ?: 0
            return title to pct
        }
    }

    private fun ensureServiceAndWorker() {
        try {
            val intent = Intent(appContext, OfflineDownloadService::class.java).apply {
                action = OfflineDownloadService.ACTION_START_OR_UPDATE
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                appContext.startForegroundService(intent)
            } else {
                appContext.startService(intent)
            }
        } catch (_: Exception) {
            // Even if Android background restriction blocks foreground promotion, proceed cleanly in-process
        }

        if (workerScheduled.compareAndSet(false, true)) {
            workerExecutor.execute { processQueueLoop() }
        }
    }

    private fun processQueueLoop() {
        try {
            while (true) {
                val nextId = synchronized(indexLock) {
                    items.values
                        .filter { it.optString("status") == "queued" }
                        .minByOrNull { it.optLong("createdAt", Long.MAX_VALUE) }
                        ?.optString("id")
                } ?: break

                runSingleDownload(nextId)
            }
        } finally {
            workerScheduled.set(false)
            // Re-check once in case an item was queued right as we exited
            if (hasPendingOrActiveWork() && workerScheduled.compareAndSet(false, true)) {
                workerExecutor.execute { processQueueLoop() }
            } else {
                try {
                    val stopIntent = Intent(appContext, OfflineDownloadService::class.java).apply {
                        action = OfflineDownloadService.ACTION_STOP_IF_IDLE
                    }
                    appContext.startService(stopIntent)
                } catch (_: Exception) {
                }
                notifyListeners(force = true)
            }
        }
    }

    private fun runSingleDownload(id: String) {
        val snapshot = synchronized(indexLock) {
            items[id]?.let { JSONObject(it.toString()) }
        } ?: return

        activeItemId = id
        activeCancelReason = null
        activeConnection = null
        activeFfmpegSessionId = null

        val quality = normalizeQuality(snapshot.optString("quality", "source"))
        val rawUrl = snapshot.optString("sourceUrl", "").trim()
        val httpsUrl = snapshot.optString("httpsStreamUrl", "").trim()
        val ua = snapshot.optString("userAgent", "").trim().ifBlank { DEFAULT_USER_AGENT }
        val referer = snapshot.optString("referer", "").trim()
        val extHint = snapshot.optString("containerExtension", "mp4").lowercase(Locale.US)
            .replace(Regex("[^a-z0-9]"), "").ifBlank { "mp4" }

        val targetUrl = if (httpsUrl.isNotBlank() && httpsUrl.startsWith("https://", true)) httpsUrl else rawUrl
        val isHls = targetUrl.lowercase(Locale.US).contains(".m3u8")

        try {
            updateItem(id) {
                put("status", "downloading")
                put("error", JSONObject.NULL)
                put("updatedAt", System.currentTimeMillis())
            }
            notifyListeners(force = true)

            if (isHls) {
                val outFileName = "$id.mp4"
                val outFile = File(downloadsDir, outFileName)
                val partFile = File(downloadsDir, "$id.hls.part.mp4")
                if (partFile.exists()) partFile.delete()
                val ok = transcodeOrCaptureWithFfmpeg(
                    id = id,
                    inputSource = targetUrl,
                    outputFile = partFile,
                    quality = quality,
                    userAgent = ua,
                    referer = referer,
                    durationHintSec = snapshot.optDouble("durationSeconds", 0.0)
                )
                if (!ok) {
                    handleInterruptOrFailure(id, partFile, "HLS indirme tamamlanamadı.")
                    return
                }
                if (outFile.exists()) outFile.delete()
                partFile.renameTo(outFile)
                val finalSize = outFile.length()
                updateItem(id) {
                    put("status", "completed")
                    put("progress", 100.0)
                    put("downloadedBytes", finalSize)
                    put("totalBytes", finalSize)
                    put("speedBytesPerSec", 0L)
                    put("fileName", outFileName)
                    put("containerExtension", "mp4")
                    put("mimeType", "video/mp4")
                    put("completedAt", System.currentTimeMillis())
                    put("updatedAt", System.currentTimeMillis())
                }
                notifyListeners(force = true)
                return
            }

            // Direct/Vod HTTP download with Range resume support
            val partFile = File(downloadsDir, "$id.source.part")
            val downloadedOk = downloadHttpWithResume(
                id = id,
                primaryUrl = targetUrl,
                fallbackUrl = if (rawUrl != targetUrl) rawUrl else null,
                destPartFile = partFile,
                userAgent = ua,
                referer = referer
            )
            if (!downloadedOk) {
                handleInterruptOrFailure(id, null, "İndirme kesintiye uğradı.")
                return
            }

            if (quality == "source") {
                val safeExt = if (extHint in setOf("mp4", "m4v", "mkv", "webm", "mov", "ts")) extHint else "mp4"
                val outFileName = "$id.$safeExt"
                val outFile = File(downloadsDir, outFileName)
                if (outFile.exists()) outFile.delete()
                partFile.renameTo(outFile)
                val finalSize = outFile.length()
                updateItem(id) {
                    put("status", "completed")
                    put("progress", 100.0)
                    put("downloadedBytes", finalSize)
                    put("totalBytes", finalSize)
                    put("speedBytesPerSec", 0L)
                    put("fileName", outFileName)
                    put("containerExtension", safeExt)
                    put("mimeType", mimeForExtension(safeExt))
                    put("completedAt", System.currentTimeMillis())
                    put("updatedAt", System.currentTimeMillis())
                }
                notifyListeners(force = true)
            } else {
                // Transcode local downloaded file to requested resolution preset (`1080p`/`720p`/`480p`)
                updateItem(id) {
                    put("status", "transcoding")
                    put("progress", 0.0)
                    put("speedBytesPerSec", 0L)
                    put("updatedAt", System.currentTimeMillis())
                }
                notifyListeners(force = true)

                val outFileName = "$id.mp4"
                val outTemp = File(downloadsDir, "$id.encode.part.mp4")
                val outFinal = File(downloadsDir, outFileName)
                if (outTemp.exists()) outTemp.delete()

                val durationSec = probeFileDurationSeconds(partFile.absolutePath)
                    .takeIf { it > 0 } ?: snapshot.optDouble("durationSeconds", 0.0)

                val ok = transcodeOrCaptureWithFfmpeg(
                    id = id,
                    inputSource = partFile.absolutePath,
                    outputFile = outTemp,
                    quality = quality,
                    userAgent = null,
                    referer = null,
                    durationHintSec = durationSec
                )
                if (!ok) {
                    outTemp.delete()
                    handleInterruptOrFailure(id, null, "Video kalite dönüşümü tamamlanamadı.")
                    return
                }

                partFile.delete()
                if (outFinal.exists()) outFinal.delete()
                outTemp.renameTo(outFinal)
                val finalSize = outFinal.length()
                updateItem(id) {
                    put("status", "completed")
                    put("progress", 100.0)
                    put("downloadedBytes", finalSize)
                    put("totalBytes", finalSize)
                    put("speedBytesPerSec", 0L)
                    put("fileName", outFileName)
                    put("containerExtension", "mp4")
                    put("mimeType", "video/mp4")
                    put("completedAt", System.currentTimeMillis())
                    put("updatedAt", System.currentTimeMillis())
                }
                notifyListeners(force = true)
            }
        } catch (err: Exception) {
            val reason = activeCancelReason
            if (reason == "paused" || reason == "timeout") {
                updateItem(id) {
                    put("status", "paused")
                    put("speedBytesPerSec", 0L)
                    put("updatedAt", System.currentTimeMillis())
                }
            } else if (reason == "canceled") {
                synchronized(indexLock) {
                    items.remove(id)
                    deleteItemFiles(id, "")
                    persistIndexLocked()
                }
            } else {
                updateItem(id) {
                    put("status", "failed")
                    put("speedBytesPerSec", 0L)
                    put("error", err.message ?: "İndirme hatası")
                    put("updatedAt", System.currentTimeMillis())
                }
            }
            notifyListeners(force = true)
        } finally {
            activeConnection = null
            activeFfmpegSessionId = null
            activeItemId = null
            activeCancelReason = null
        }
    }

    private fun handleInterruptOrFailure(id: String, tempToDelete: File?, defaultErr: String) {
        tempToDelete?.delete()
        when (activeCancelReason) {
            "paused", "timeout" -> updateItem(id) {
                put("status", "paused")
                put("speedBytesPerSec", 0L)
                put("updatedAt", System.currentTimeMillis())
            }
            "canceled" -> synchronized(indexLock) {
                items.remove(id)
                deleteItemFiles(id, "")
                persistIndexLocked()
            }
            else -> updateItem(id) {
                put("status", "failed")
                put("speedBytesPerSec", 0L)
                put("error", defaultErr)
                put("updatedAt", System.currentTimeMillis())
            }
        }
        notifyListeners(force = true)
    }

    private fun downloadHttpWithResume(
        id: String,
        primaryUrl: String,
        fallbackUrl: String?,
        destPartFile: File,
        userAgent: String,
        referer: String
    ): Boolean {
        val candidates = listOfNotNull(primaryUrl, fallbackUrl).distinct()
        var lastError: Exception? = null

        for (candidate in candidates) {
            var attempt = 0
            while (attempt < 3 && activeCancelReason == null) {
                attempt++
                try {
                    val existingBytes = if (destPartFile.exists()) destPartFile.length() else 0L
                    var currentUrl = assertSafeDownloadUrl(candidate)
                    var conn: HttpURLConnection? = null
                    var hops = 0

                    while (hops < 6) {
                        val c = (currentUrl.openConnection() as HttpURLConnection).apply {
                            connectTimeout = 20000
                            readTimeout = 30000
                            instanceFollowRedirects = false
                            if (this is HttpsURLConnection) {
                                sslSocketFactory = permissiveSslSocketFactory
                                hostnameVerifier = permissiveHostnameVerifier
                            }
                            setRequestProperty("User-Agent", userAgent)
                            if (referer.isNotBlank()) setRequestProperty("Referer", referer)
                            if (existingBytes > 0L) {
                                setRequestProperty("Range", "bytes=$existingBytes-")
                            }
                        }
                        val code = c.responseCode
                        if (code in listOf(301, 302, 303, 307, 308)) {
                            val loc = c.getHeaderField("Location")
                            c.disconnect()
                            if (loc.isNullOrBlank()) throw RuntimeException("Geçersiz yönlendirme")
                            val next = URL(currentUrl, loc)
                            assertSafeDownloadUrl(next.toString())
                            currentUrl = next
                            hops++
                            continue
                        }
                        conn = c
                        break
                    }

                    val activeConn = conn ?: throw RuntimeException("Çok fazla yönlendirme")
                    activeConnection = activeConn
                    val code = activeConn.responseCode

                    // Handle 416 Range Not Satisfiable (already downloaded completely!)
                    if (code == 416 && existingBytes > 0L) {
                        activeConn.disconnect()
                        return true
                    }

                    if (code !in 200..299 && code != 206) {
                        activeConn.disconnect()
                        throw RuntimeException("HTTP $code")
                    }

                    val isAppend = (code == 206 && existingBytes > 0L)
                    val acceptRanges = (activeConn.getHeaderField("Accept-Ranges") ?: "")
                        .contains("bytes", ignoreCase = true) || code == 206

                    val contentLength = activeConn.getHeaderField("Content-Length")?.toLongOrNull() ?: -1L
                    val totalFromRange = parseContentRangeTotal(activeConn.getHeaderField("Content-Range"))
                    val totalBytes = when {
                        totalFromRange > 0L -> totalFromRange
                        isAppend && contentLength > 0L -> existingBytes + contentLength
                        contentLength > 0L -> contentLength
                        else -> 0L
                    }

                    var written = if (isAppend) existingBytes else 0L
                    updateItem(id) {
                        put("supportsRangeResume", acceptRanges)
                        put("downloadedBytes", written)
                        if (totalBytes > 0L) put("totalBytes", totalBytes)
                    }

                    val input: InputStream = activeConn.inputStream
                    val buf = ByteArray(64 * 1024)
                    var speedWindowBytes = 0L
                    var speedWindowStart = System.currentTimeMillis()
                    var currentSpeed = 0L

                    FileOutputStream(destPartFile, isAppend).use { out ->
                        while (activeCancelReason == null) {
                            val read = input.read(buf)
                            if (read == -1) break
                            if (read > 0) {
                                out.write(buf, 0, read)
                                written += read
                                speedWindowBytes += read
                                val now = System.currentTimeMillis()
                                val dt = now - speedWindowStart
                                if (dt >= 700L) {
                                    currentSpeed = (speedWindowBytes * 1000L) / dt.coerceAtLeast(1L)
                                    speedWindowBytes = 0L
                                    speedWindowStart = now
                                }
                                val pct = if (totalBytes > 0L) {
                                    ((written.toDouble() / totalBytes.toDouble()) * 100.0).coerceIn(0.0, 99.9)
                                } else {
                                    0.0
                                }
                                updateItem(id) {
                                    put("downloadedBytes", written)
                                    if (totalBytes > 0L) put("totalBytes", totalBytes)
                                    put("progress", pct)
                                    put("speedBytesPerSec", currentSpeed)
                                    put("updatedAt", now)
                                }
                                notifyListeners(force = false)
                            }
                        }
                        out.flush()
                    }
                    activeConn.disconnect()
                    if (activeCancelReason != null) return false
                    if (totalBytes > 0L && written < totalBytes) {
                        // Connection dropped mid-stream; retry loop with Range resume!
                        lastError = RuntimeException("Bağlantı kesildi ($written / $totalBytes)")
                        Thread.sleep(1000L)
                        continue
                    }
                    return written > 0L
                } catch (err: Exception) {
                    lastError = err
                    if (activeCancelReason != null) return false
                    try { Thread.sleep(1000L) } catch (_: InterruptedException) { return false }
                }
            }
        }
        if (lastError != null && activeCancelReason == null) {
            throw lastError
        }
        return false
    }

    private fun transcodeOrCaptureWithFfmpeg(
        id: String,
        inputSource: String,
        outputFile: File,
        quality: String,
        userAgent: String?,
        referer: String?,
        durationHintSec: Double
    ): Boolean {
        val args = mutableListOf<String>()
        if (!userAgent.isNullOrBlank()) {
            args.add("-user_agent")
            args.add(userAgent)
        }
        if (!referer.isNullOrBlank()) {
            args.add("-headers")
            args.add("Referer: $referer\r\n")
        }
        args.addAll(listOf("-y", "-i", inputSource))

        val targetHeight = when (quality) {
            "1080p" -> 1080
            "720p" -> 720
            "480p" -> 480
            else -> 0
        }

        if (targetHeight == 0) {
            // Source quality HLS -> clean MP4 remux
            args.addAll(
                listOf(
                    "-map", "0:v:0?",
                    "-map", "0:a:0?",
                    "-c:v", "copy",
                    "-c:a", "aac",
                    "-b:a", "192k",
                    "-ac", "2",
                    "-bsf:a", "aac_adtstoasc",
                    "-movflags", "+faststart",
                    "-f", "mp4",
                    outputFile.absolutePath
                )
            )
        } else {
            args.addAll(
                listOf(
                    "-map", "0:v:0?",
                    "-map", "0:a:0?",
                    "-vf", "scale=-2:'min($targetHeight,ih)'",
                    "-c:v", "libx264",
                    "-preset", "veryfast",
                    "-crf", "23",
                    "-pix_fmt", "yuv420p",
                    "-c:a", "aac",
                    "-b:a", "160k",
                    "-ac", "2",
                    "-movflags", "+faststart",
                    "-f", "mp4",
                    outputFile.absolutePath
                )
            )
        }

        val completedRef = AtomicBoolean(false)
        val latch = java.util.concurrent.CountDownLatch(1)

        val session = FFmpegKit.executeWithArgumentsAsync(
            args.toTypedArray(),
            { completeSession ->
                completedRef.set(
                    ReturnCode.isSuccess(completeSession.returnCode) &&
                        outputFile.isFile &&
                        outputFile.length() > 0L
                )
                latch.countDown()
            },
            { _ -> },
            { stats ->
                if (activeCancelReason != null) return@executeWithArgumentsAsync
                val timeMs = stats.time.toDouble()
                val pct = if (durationHintSec > 0.0 && timeMs > 0.0) {
                    ((timeMs / (durationHintSec * 1000.0)) * 100.0).coerceIn(0.0, 99.5)
                } else {
                    0.0
                }
                val bytes = stats.size.coerceAtLeast(0L)
                updateItem(id) {
                    put("progress", pct)
                    if (bytes > 0L) put("downloadedBytes", bytes)
                    put("updatedAt", System.currentTimeMillis())
                }
                notifyListeners(force = false)
            }
        )
        activeFfmpegSessionId = session.sessionId
        latch.await()
        activeFfmpegSessionId = null
        return completedRef.get() && activeCancelReason == null
    }

    private fun probeFileDurationSeconds(path: String): Double {
        return try {
            val info = FFprobeKit.getMediaInformation(path).mediaInformation
            info?.duration?.toDoubleOrNull() ?: 0.0
        } catch (_: Throwable) {
            0.0
        }
    }

    private fun abortActiveIo() {
        try {
            activeConnection?.disconnect()
        } catch (_: Exception) {
        }
        val sid = activeFfmpegSessionId
        if (sid != null) {
            try {
                FFmpegKit.cancel(sid)
            } catch (_: Throwable) {
            }
        }
    }

    private fun updateItem(id: String, block: JSONObject.() -> Unit) {
        synchronized(indexLock) {
            val obj = items[id] ?: return
            obj.block()
            persistIndexLocked()
        }
    }

    private fun notifyListeners(force: Boolean) {
        val now = System.currentTimeMillis()
        if (!force && now - lastNotifyAtMs < 400L) return
        lastNotifyAtMs = now
        val snapshot = getStateSnapshotJson()
        listeners.forEach { listener ->
            try {
                listener.onDownloadsUpdated(snapshot)
            } catch (_: Exception) {
            }
        }
        if (hasPendingOrActiveWork()) {
            try {
                val intent = Intent(appContext, OfflineDownloadService::class.java).apply {
                    action = OfflineDownloadService.ACTION_START_OR_UPDATE
                }
                appContext.startService(intent)
            } catch (_: Exception) {
            }
        }
    }

    private fun buildStorageInfoJson(): JSONObject {
        var used = 0L
        var completedCount = 0
        var activeCount = 0
        synchronized(indexLock) {
            for (item in items.values) {
                val st = item.optString("status")
                if (st == "completed") completedCount++
                if (st == "queued" || st == "downloading" || st == "transcoding") activeCount++
            }
        }
        downloadsDir.listFiles()?.forEach { f ->
            if (f.isFile && f.name != "index.json" && f.name != "index.json.tmp") {
                used += f.length()
            }
        }
        val (freeBytes, totalBytes) = try {
            val stat = StatFs(downloadsDir.absolutePath)
            stat.availableBytes to stat.totalBytes
        } catch (_: Exception) {
            0L to 0L
        }
        return JSONObject()
            .put("usedBytes", used)
            .put("freeBytes", freeBytes)
            .put("totalBytes", totalBytes)
            .put("completedCount", completedCount)
            .put("activeCount", activeCount)
            .put("storageBackend", "android_internal")
    }

    private fun loadIndexFromDisk() {
        synchronized(indexLock) {
            items.clear()
            if (!indexFile.isFile) return
            try {
                val raw = indexFile.readText(StandardCharsets.UTF_8)
                val arr = JSONArray(raw)
                var recovered = false
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val id = sanitizeId(obj.optString("id", ""))
                    if (id.isBlank()) continue
                    val st = obj.optString("status")
                    if (st == "downloading" || st == "transcoding") {
                        obj.put("status", "paused")
                        obj.put("speedBytesPerSec", 0L)
                        recovered = true
                    }
                    items[id] = obj
                }
                if (recovered) persistIndexLocked()
            } catch (_: Exception) {
            }
        }
    }

    private fun persistIndexLocked() {
        val arr = JSONArray()
        items.values.forEach { arr.put(it) }
        val tmp = File(downloadsDir, "index.json.tmp")
        tmp.writeText(arr.toString(), StandardCharsets.UTF_8)
        if (indexFile.exists()) indexFile.delete()
        tmp.renameTo(indexFile)
    }

    private fun deleteItemFiles(id: String, fileName: String) {
        if (fileName.isNotBlank()) {
            val safe = File(fileName).name
            if (safe == fileName) {
                File(downloadsDir, safe).delete()
            }
        }
        downloadsDir.listFiles()?.forEach { f ->
            if (f.isFile && f.name.startsWith("${id}.")) {
                f.delete()
            }
        }
    }

    private fun parseContentRangeTotal(header: String?): Long {
        if (header.isNullOrBlank()) return -1L
        val slash = header.lastIndexOf('/')
        if (slash < 0 || slash + 1 >= header.length) return -1L
        return header.substring(slash + 1).trim().toLongOrNull() ?: -1L
    }

    private fun normalizeQuality(raw: String): String {
        return when (raw.trim().lowercase(Locale.US)) {
            "1080p" -> "1080p"
            "720p" -> "720p"
            "480p" -> "480p"
            else -> "source"
        }
    }

    private fun sanitizeId(raw: String): String =
        raw.replace(Regex("[^a-zA-Z0-9._-]"), "_").take(120).ifBlank { "dl_${System.currentTimeMillis()}" }

    private fun mimeForExtension(ext: String): String = when (ext.lowercase(Locale.US)) {
        "mkv" -> "video/x-matroska"
        "webm" -> "video/webm"
        "ts" -> "video/mp2t"
        "mov" -> "video/quicktime"
        else -> "video/mp4"
    }

    private fun assertSafeDownloadUrl(rawUrl: String): URL {
        val parsed = URL(rawUrl.trim())
        val scheme = parsed.protocol.lowercase(Locale.US)
        if (scheme != "http" && scheme != "https") {
            throw IllegalArgumentException("Yalnızca http:// ve https:// desteklenir.")
        }
        val host = parsed.host.lowercase(Locale.US).trim('[', ']', '.')
        if (host.isBlank() || host in setOf(
                "169.254.169.254", "169.254.170.2", "100.100.100.200",
                "0.0.0.0", "::", "metadata", "metadata.google.internal", "metadata.goog"
            )
        ) {
            throw IllegalArgumentException("Kısıtlı adres engellendi.")
        }
        try {
            val addrs = InetAddress.getAllByName(host)
            for (addr in addrs) {
                if (addr.isLinkLocalAddress || addr.isAnyLocalAddress || addr.isMulticastAddress) {
                    throw IllegalArgumentException("Kısıtlı ağ adresi engellendi.")
                }
                if (addr is Inet4Address) {
                    val b = addr.address
                    val a = b[0].toInt() and 0xff
                    val b2 = b[1].toInt() and 0xff
                    if ((a == 169 && b2 == 254) || a == 0) {
                        throw IllegalArgumentException("Kısıtlı IP adresi engellendi.")
                    }
                } else if (addr is Inet6Address) {
                    val b = addr.address
                    val g0 = ((b[0].toInt() and 0xff) shl 8) or (b[1].toInt() and 0xff)
                    if ((g0 and 0xffc0) == 0xfe80) {
                        throw IllegalArgumentException("Kısıtlı IPv6 link-local adresi engellendi.")
                    }
                }
            }
        } catch (e: IllegalArgumentException) {
            throw e
        } catch (_: Exception) {
        }
        return parsed
    }

    companion object {
        private const val DEFAULT_USER_AGENT = "IPTVSmartersPro"

        @Volatile
        private var instance: OfflineDownloadManager? = null

        fun getInstance(context: Context): OfflineDownloadManager {
            return instance ?: synchronized(this) {
                instance ?: OfflineDownloadManager(context.applicationContext).also { instance = it }
            }
        }
    }
}
