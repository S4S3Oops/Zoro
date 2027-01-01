package com.prsocialv2.webview

import android.annotation.SuppressLint
import android.app.PictureInPictureParams
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.util.Rational
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity

class MainActivity : AppCompatActivity() {

    private lateinit var container: FrameLayout
    private lateinit var prWebView: WebView
    private var igWebView: WebView? = null

    private val prStartUrl = "https://pr.social/"
    private val prAllowedHost = "pr.social"

    private val prefs by lazy { getSharedPreferences("tch_bridge_prefs", MODE_PRIVATE) }

    inner class Bridge {
        @JavascriptInterface
        fun getValue(key: String): String = prefs.getString(key, "") ?: ""

        @JavascriptInterface
        fun setValue(key: String, value: String) {
            prefs.edit().putString(key, value).apply()
        }

        @JavascriptInterface
        fun openIg(url: String) {
            runOnUiThread { openInstagramOverlay(url) }
        }

        @JavascriptInterface
        fun closeIg() {
            runOnUiThread { closeInstagramOverlay() }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView(wv: WebView, isIg: Boolean) {
        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(wv, true)

        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = userAgentString.replace("; wv", "")
        }

        wv.addJavascriptInterface(Bridge(), "AndroidBridge")

        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return true
                val host = (uri.host ?: "").lowercase()

                if (!isIg) {
                    val isPr = host == prAllowedHost || host.endsWith(".$prAllowedHost")
                    if (isPr) return false
                    if (host.contains("instagram.com")) {
                        openInstagramOverlay(uri.toString())
                        return true
                    }
                    return true
                }
                return !host.contains("instagram.com")
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                injectBridgeAndScript(view)
            }
        }
    }

    private fun injectBridgeAndScript(wv: WebView?) {
        wv ?: return
        val scriptAsset = try {
            assets.open("task_cycle_helper.js").bufferedReader().use { it.readText() }
        } catch (_: Exception) {
            ""
        }

        val bridgeJs = """
            (function() {
                if (window.__tchBridgeReady) return;
                window.__tchBridgeReady = true;
                window.GM_getValue = function(k, def) {
                    try {
                        const v = AndroidBridge.getValue(String(k));
                        return v === "" ? (def ?? null) : v;
                    } catch (_) { return def ?? null; }
                };
                window.GM_setValue = function(k, v) {
                    try { AndroidBridge.setValue(String(k), String(v ?? "")); } catch (_) {}
                };
                window.GM_setClipboard = function(txt) {
                    try {
                        if (navigator.clipboard) navigator.clipboard.writeText(String(txt));
                    } catch (_) {}
                };
                const origOpen = window.open;
                window.open = function(url) {
                    if (url && String(url).includes("instagram.com")) {
                        AndroidBridge.openIg(String(url));
                        return null;
                    }
                    return origOpen ? origOpen.apply(this, arguments) : null;
                };
                const origClose = window.close;
                window.close = function() {
                    if (location.hostname.includes("instagram.com")) {
                        AndroidBridge.closeIg();
                        return;
                    }
                    if (origClose) origClose.apply(this, arguments);
                };
            })();
        """.trimIndent()

        wv.evaluateJavascript(bridgeJs, null)
        if (scriptAsset.isNotBlank()) {
            wv.evaluateJavascript(scriptAsset, null)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun openInstagramOverlay(url: String) {
        closeInstagramOverlay()
        val wv = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        configureWebView(wv, isIg = true)
        igWebView = wv
        container.addView(wv)
        wv.loadUrl(url)
    }

    private fun closeInstagramOverlay() {
        igWebView?.let { wv ->
            container.removeView(wv)
            wv.destroy()
        }
        igWebView = null
        CookieManager.getInstance().flush()
    }

    private fun enterPipMode() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val params = PictureInPictureParams.Builder()
                .setAspectRatio(Rational(9, 16))
                .build()
            enterPictureInPictureMode(params)
        } else {
            Toast.makeText(this, "Ei Android version-e PiP supported na", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: Configuration
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        if (isInPictureInPictureMode) {
            prWebView.onResume()
            prWebView.resumeTimers()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        container = FrameLayout(this)
        setContentView(container)

        prWebView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        configureWebView(prWebView, isIg = false)
        container.addView(prWebView)
        prWebView.loadUrl(prStartUrl)

        val pipBtn = Button(this).apply {
            text = "PiP"
            textSize = 10f
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#1E293B"))
            alpha = 0.92f
            val padH = (12 * resources.displayMetrics.density).toInt()
            val padV = (6 * resources.displayMetrics.density).toInt()
            setPadding(padH, padV, padH, padV)
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                gravity = Gravity.BOTTOM or Gravity.END
                val m = (16 * resources.displayMetrics.density).toInt()
                setMargins(m, m, m, m)
            }
            setOnClickListener { enterPipMode() }
        }
        container.addView(pipBtn)
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onStop() {
        super.onStop()
        CookieManager.getInstance().flush()
    }

    @Deprecated("Use OnBackPressedDispatcher in production")
    override fun onBackPressed() {
        igWebView?.let { wv ->
            if (wv.canGoBack()) wv.goBack() else closeInstagramOverlay()
            return
        }
        if (prWebView.canGoBack()) prWebView.goBack() else super.onBackPressed()
    }
}
