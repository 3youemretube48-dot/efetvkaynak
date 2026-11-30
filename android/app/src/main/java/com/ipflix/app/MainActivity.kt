package com.ipflix.app

import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageInstaller
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.webkit.MimeTypeMap
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.ipflix.app.downloads.OfflineDownloadManager
import com.ipflix.app.proxy.LocalApiServer
import com.ipflix.app.updates.IPFlixNativeBridge
import org.json.JSONObject
import java.io.IOException

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var rootContainer: FrameLayout
    private var customVideoView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private lateinit var localApiServer: LocalApiServer
    private var isImmersivePlayerActive = false
    private var lastAppliedSafeCssScript: String = ""
    private var downloadListener: OfflineDownloadManager.Listener? = null

    private fun isTvDevice(): Boolean =
        IPFlixNativeBridge.isTelevisionDevice(this, BuildConfig.DISTRIBUTION_CHANNEL)

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val runningOnTv = isTvDevice()
        if (runningOnTv) {
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        }

        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.parseColor("#08090C")
        window.navigationBarColor = Color.parseColor("#08090C")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }

        localApiServer = LocalApiServer(
            appContext = applicationContext,
            versionName = BuildConfig.VERSION_NAME,
            versionCode = BuildConfig.VERSION_CODE
        )
        localApiServer.start()

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#08090C"))
        }

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, windowInsets ->
            val systemAndCutout = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val cutoutOnly = windowInsets.getInsets(WindowInsetsCompat.Type.displayCutout())
            val tvMode = isTvDevice()
            val immersive = tvMode || isImmersivePlayerActive || customVideoView != null

            if (immersive) {
                view.setPadding(0, 0, 0, 0)
                if (!tvMode) {
                    pushSafeAreaCssVars(
                        topPx = cutoutOnly.top,
                        rightPx = cutoutOnly.right,
                        bottomPx = cutoutOnly.bottom,
                        leftPx = cutoutOnly.left
                    )
                }
            } else {
                view.setPadding(
                    systemAndCutout.left,
                    systemAndCutout.top,
                    systemAndCutout.right,
                    systemAndCutout.bottom
                )
                pushSafeAreaCssVars(0, 0, 0, 0)
            }
            WindowInsetsCompat.CONSUMED
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#08090C"))
            isFocusable = true
            isFocusableInTouchMode = true
            overScrollMode = View.OVER_SCROLL_NEVER
        }

        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.allowFileAccess = false
        settings.allowContentAccess = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.cacheMode = WebSettings.LOAD_DEFAULT

        val nativeBridge = IPFlixNativeBridge(
            activity = this,
            distributionChannel = BuildConfig.DISTRIBUTION_CHANNEL,
            versionName = BuildConfig.VERSION_NAME,
            versionCode = BuildConfig.VERSION_CODE,
            localApiBaseUrlProvider = { localApiServer.baseUrl() }
        )
        webView.addJavascriptInterface(nativeBridge, "ipflixAndroid")

        val dlListener = object : OfflineDownloadManager.Listener {
            override fun onDownloadsUpdated(snapshotJson: String) {
                val quoted = JSONObject.quote(snapshotJson)
                val script =
                    "(function(){try{var p=JSON.parse($quoted);window.dispatchEvent(new CustomEvent('ipflix:native-downloads',{detail:p}));}catch(e){}})();"
                webView.post {
                    webView.evaluateJavascript(script, null)
                }
            }
        }
        downloadListener = dlListener
        OfflineDownloadManager.getInstance(applicationContext).addListener(dlListener)

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val url = request.url
                if (url.scheme == "https" && url.host == APP_ASSET_HOST) {
                    val rawPath = url.path?.trimStart('/').orEmpty()
                    val assetRel = if (rawPath.isBlank()) "www/index.html" else "www/$rawPath"
                    return try {
                        serveAssetOrSpaFallback(assetRel)
                    } catch (_: IOException) {
                        serveAssetOrSpaFallback("www/index.html")
                    }
                }
                return super.shouldInterceptRequest(view, request)
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                if (view == null) return
                if (customVideoView != null) {
                    callback?.onCustomViewHidden()
                    return
                }
                customVideoView = view
                customViewCallback = callback
                webView.visibility = View.GONE
                rootContainer.addView(
                    view,
                    FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.MATCH_PARENT,
                        FrameLayout.LayoutParams.MATCH_PARENT
                    )
                )
                applySystemBarsState()
                ViewCompat.requestApplyInsets(rootContainer)
            }

            override fun onHideCustomView() {
                val view = customVideoView ?: return
                rootContainer.removeView(view)
                customVideoView = null
                customViewCallback?.onCustomViewHidden()
                customViewCallback = null
                webView.visibility = View.VISIBLE
                applySystemBarsState()
                ViewCompat.requestApplyInsets(rootContainer)
            }
        }

        rootContainer.addView(
            webView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )
        setContentView(rootContainer)
        applySystemBarsState()
        ViewCompat.requestApplyInsets(rootContainer)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (customVideoView != null) {
                    webView.webChromeClient?.onHideCustomView()
                    return
                }
                webView.evaluateJavascript(
                    """
                    (function() {
                      var handled = false;
                      var evt = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true });
                      window.dispatchEvent(evt);
                      if (evt.defaultPrevented) return 'handled';
                      if (window.history.length > 1) { window.history.back(); return 'history'; }
                      return 'exit';
                    })();
                    """.trimIndent()
                ) { res ->
                    if (res?.contains("exit") == true) {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        })

        webView.loadUrl("https://$APP_ASSET_HOST/index.html")
        webView.requestFocus()
        handleInstallCommitIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleInstallCommitIntent(intent)
    }

    private fun handleInstallCommitIntent(incomingIntent: Intent?) {
        if (incomingIntent?.action != "com.ipflix.app.INSTALL_COMMIT") return
        val status = incomingIntent.getIntExtra(
            PackageInstaller.EXTRA_STATUS,
            PackageInstaller.STATUS_FAILURE
        )
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            val confirmIntent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                incomingIntent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
            } else {
                @Suppress("DEPRECATION")
                incomingIntent.getParcelableExtra(Intent.EXTRA_INTENT)
            }
            if (confirmIntent != null) {
                startActivity(confirmIntent)
            }
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN) {
            when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_CENTER,
                KeyEvent.KEYCODE_ENTER,
                KeyEvent.KEYCODE_DPAD_UP,
                KeyEvent.KEYCODE_DPAD_DOWN,
                KeyEvent.KEYCODE_DPAD_LEFT,
                KeyEvent.KEYCODE_DPAD_RIGHT,
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
                KeyEvent.KEYCODE_MEDIA_PLAY,
                KeyEvent.KEYCODE_MEDIA_PAUSE -> {
                    if (!webView.hasFocus()) webView.requestFocus()
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onPause() {
        webView.evaluateJavascript("window.dispatchEvent(new Event('pagehide'));", null)
        super.onPause()
    }

    override fun onDestroy() {
        downloadListener?.let {
            OfflineDownloadManager.getInstance(applicationContext).removeListener(it)
        }
        downloadListener = null
        localApiServer.stop()
        webView.destroy()
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && (isTvDevice() || isImmersivePlayerActive || customVideoView != null)) {
            applySystemBarsState()
        }
    }

    fun setPlayerImmersiveMode(enabled: Boolean) {
        if (isTvDevice()) return
        if (isImmersivePlayerActive == enabled) {
            applySystemBarsState()
            return
        }
        isImmersivePlayerActive = enabled
        applySystemBarsState()
        ViewCompat.requestApplyInsets(rootContainer)
    }

    fun setPreferredScreenOrientation(mode: String) {
        if (isTvDevice()) return
        requestedOrientation = when (mode.lowercase()) {
            "landscape" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            "portrait" -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
            else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
    }

    private fun pushSafeAreaCssVars(topPx: Int, rightPx: Int, bottomPx: Int, leftPx: Int) {
        if (!::webView.isInitialized) return
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        val topDp = (topPx / density).toInt()
        val rightDp = (rightPx / density).toInt()
        val bottomDp = (bottomPx / density).toInt()
        val leftDp = (leftPx / density).toInt()
        val script =
            "(function(){var r=document.documentElement;if(r){r.style.setProperty('--ipflix-safe-top','${topDp}px');r.style.setProperty('--ipflix-safe-right','${rightDp}px');r.style.setProperty('--ipflix-safe-bottom','${bottomDp}px');r.style.setProperty('--ipflix-safe-left','${leftDp}px');}})();"
        if (script == lastAppliedSafeCssScript) return
        lastAppliedSafeCssScript = script
        webView.post {
            webView.evaluateJavascript(script, null)
        }
    }

    private fun applySystemBarsState() {
        val controller = WindowInsetsControllerCompat(window, rootContainer)
        val tvMode = isTvDevice()
        val immersive = tvMode || isImmersivePlayerActive || customVideoView != null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val lp = window.attributes
            lp.layoutInDisplayCutoutMode = if (immersive && !tvMode) {
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            } else {
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT
            }
            window.attributes = lp
        }
        if (immersive) {
            controller.hide(WindowInsetsCompat.Type.systemBars())
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
            controller.isAppearanceLightStatusBars = false
            controller.isAppearanceLightNavigationBars = false
        }
    }

    private fun serveAssetOrSpaFallback(assetPath: String): WebResourceResponse {
        var resolvedPath = assetPath
        val stream = try {
            assets.open(assetPath)
        } catch (_: IOException) {
            resolvedPath = "www/index.html"
            assets.open("www/index.html")
        }
        val mime = guessMimeType(resolvedPath)
        return WebResourceResponse(mime, "UTF-8", stream)
    }

    private fun guessMimeType(path: String): String {
        val lower = path.lowercase()
        return when {
            lower.endsWith(".html") -> "text/html"
            lower.endsWith(".js") || lower.endsWith(".mjs") -> "application/javascript"
            lower.endsWith(".css") -> "text/css"
            lower.endsWith(".json") -> "application/json"
            lower.endsWith(".svg") -> "image/svg+xml"
            lower.endsWith(".png") -> "image/png"
            lower.endsWith(".jpg") || lower.endsWith(".jpeg") -> "image/jpeg"
            lower.endsWith(".webp") -> "image/webp"
            lower.endsWith(".mp3") -> "audio/mpeg"
            lower.endsWith(".wav") -> "audio/wav"
            lower.endsWith(".woff2") -> "font/woff2"
            else -> {
                val ext = MimeTypeMap.getFileExtensionFromUrl(lower)
                MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
            }
        }
    }

    companion object {
        private const val APP_ASSET_HOST = "appassets.androidplatform.net"
    }
}
