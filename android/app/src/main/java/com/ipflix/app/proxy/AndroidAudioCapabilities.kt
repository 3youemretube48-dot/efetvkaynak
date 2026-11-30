package com.ipflix.app.proxy

import android.media.MediaCodecList
import java.util.Locale

data class DeviceCodecCapabilities(
    val supportedAudioCodecs: Set<String>,
    val supportedVideoCodecs: Set<String>
)

object AndroidAudioCapabilities {
    private val ALWAYS_WEBVIEW_AUDIO = setOf("aac", "mp3", "opus", "vorbis", "flac")
    private val ALWAYS_WEBVIEW_VIDEO = setOf("h264", "vp8", "vp9")

    private val MIME_TO_AUDIO_CODEC = mapOf(
        "audio/mp4a-latm" to "aac",
        "audio/aac" to "aac",
        "audio/mpeg" to "mp3",
        "audio/opus" to "opus",
        "audio/vorbis" to "vorbis",
        "audio/flac" to "flac",
        "audio/ac3" to "ac3",
        "audio/eac3" to "eac3",
        "audio/eac3-joc" to "eac3",
        "audio/vnd.dts" to "dts",
        "audio/vnd.dts.hd" to "dts",
        "audio/dts" to "dts",
        "audio/true-hd" to "truehd",
        "audio/dolby-truehd" to "truehd",
        "audio/mpeg-l2" to "mp2",
        "audio/mp2" to "mp2"
    )

    private val MIME_TO_VIDEO_CODEC = mapOf(
        "video/avc" to "h264",
        "video/hevc" to "hevc",
        "video/x-vnd.on2.vp8" to "vp8",
        "video/x-vnd.on2.vp9" to "vp9",
        "video/av01" to "av1",
        "video/mpeg2" to "mpeg2video"
    )

    @Volatile
    private var cachedCapabilities: DeviceCodecCapabilities? = null

    fun detectDeviceCapabilities(): DeviceCodecCapabilities {
        cachedCapabilities?.let { return it }

        val audioCodecs = ALWAYS_WEBVIEW_AUDIO.toMutableSet()
        val videoCodecs = ALWAYS_WEBVIEW_VIDEO.toMutableSet()

        try {
            val codecInfos = MediaCodecList(MediaCodecList.ALL_CODECS).codecInfos
            for (info in codecInfos) {
                if (info.isEncoder) continue
                val name = info.name.lowercase(Locale.US)
                if (name.contains(".raw.")) continue
                for (rawType in info.supportedTypes) {
                    val mime = rawType.lowercase(Locale.US)
                    MIME_TO_AUDIO_CODEC[mime]?.let { audioCodecs.add(it) }
                    MIME_TO_VIDEO_CODEC[mime]?.let { videoCodecs.add(it) }
                    if (mime.contains("dts")) audioCodecs.add("dts")
                    if (mime.contains("truehd") || mime.contains("true-hd")) audioCodecs.add("truehd")
                    if (mime.contains("mpeg-l2") || mime == "audio/mp2") audioCodecs.add("mp2")
                }
            }
        } catch (_: Throwable) {
            // Fall back safely to universal baseline codecs if MediaCodecList is unavailable
        }

        val resolved = DeviceCodecCapabilities(
            supportedAudioCodecs = audioCodecs.toSet(),
            supportedVideoCodecs = videoCodecs.toSet()
        )
        cachedCapabilities = resolved
        return resolved
    }

    fun normalizeAudioCodecName(rawCodec: String?): String {
        val lower = (rawCodec ?: "").trim().lowercase(Locale.US)
        return when {
            lower.isEmpty() -> ""
            lower == "dca" || lower.startsWith("dts") -> "dts"
            lower == "mp2float" || lower == "mp2" -> "mp2"
            lower == "mlp" || lower == "truehd" -> "truehd"
            lower == "ec3" || lower == "eac3" -> "eac3"
            lower == "mp3float" -> "mp3"
            lower.startsWith("pcm_") -> "pcm"
            else -> lower
        }
    }

    fun isAudioCodecSupported(rawCodec: String?, caps: DeviceCodecCapabilities = detectDeviceCapabilities()): Boolean {
        val norm = normalizeAudioCodecName(rawCodec)
        if (norm.isEmpty() || norm == "unknown") return true
        return caps.supportedAudioCodecs.contains(norm)
    }

    fun isVideoCodecSupported(
        rawCodec: String?,
        pixFmt: String?,
        profile: String?,
        caps: DeviceCodecCapabilities = detectDeviceCapabilities()
    ): Boolean {
        val vCodec = (rawCodec ?: "").trim().lowercase(Locale.US)
        if (vCodec.isEmpty()) return true
        val normVideo = if (vCodec == "h265") "hevc" else vCodec
        if (!caps.supportedVideoCodecs.contains(normVideo)) return false
        val fmtMeta = "${pixFmt ?: ""} ${profile ?: ""}".lowercase(Locale.US)
        // H.264 10-bit / 4:2:2 / 4:4:4 profiles are rejected by most Android hardware decoders
        if (normVideo == "h264" && Regex("10le|10be|12le|12be|p010|high 10|4:2:2|4:4:4").containsMatchIn(fmtMeta)) {
            return false
        }
        return true
    }
}
