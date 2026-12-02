package ir.chitoproject.chitohear

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : Activity() {
    private lateinit var webView: WebView
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    @Volatile private var trustedPageLoaded = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Android 15+ enforces edge-to-edge for targetSdk 35. Keep system
        // bars transparent and explicitly inset the WebView content below them.
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        webView = WebView(this)
        webView.setBackgroundColor(Color.rgb(9, 13, 25))
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            allowFileAccess = false
            // Android's document picker returns content:// URIs. WebView must
            // be allowed to read those URIs or the selected audio never reaches
            // the HTML file input.
            allowContentAccess = true
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
        }

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        webView.addJavascriptInterface(
            AndroidPlaybackBridge(this) { isTrustedPage() },
            "ChitohearAndroid"
        )

        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                trustedPageLoaded = url?.let { isTrustedUrl(Uri.parse(it)) } == true
                super.onPageStarted(view, url, favicon)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                trustedPageLoaded = url?.let { isTrustedUrl(Uri.parse(it)) } == true
                super.onPageFinished(view, url)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val uri = request?.url ?: return false
                if (isTrustedUrl(uri)) return false
                if (uri.scheme == "https" || uri.scheme == "http") {
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
                }
                return true
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.fileChooserCallback?.onReceiveValue(null)
                this@MainActivity.fileChooserCallback = filePathCallback
                val intent = createFileChooserIntent(fileChooserParams)
                return try {
                    startActivityForResult(
                        Intent.createChooser(intent, "انتخاب فایل صوتی"),
                        FILE_CHOOSER_REQUEST
                    )
                    true
                } catch (_: Exception) {
                    this@MainActivity.fileChooserCallback?.onReceiveValue(null)
                    this@MainActivity.fileChooserCallback = null
                    false
                }
            }
        }

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.rgb(9, 13, 25))
            addView(webView, FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            ))
        }
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val safeBars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(
                safeBars.left,
                safeBars.top,
                safeBars.right,
                maxOf(safeBars.bottom, ime.bottom)
            )
            insets
        }
        setContentView(root)
        ViewCompat.requestApplyInsets(root)

        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_PERMISSION_REQUEST)
        }

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState)
        } else {
            webView.loadUrl(BuildConfig.CHITOHEAR_BASE_URL)
        }
    }

    private fun isTrustedPage(): Boolean = trustedPageLoaded

    private fun isTrustedUrl(uri: Uri): Boolean =
        uri.scheme == "https" && uri.host == "music.chitoproject.ir" && uri.port == 9443

    override fun onSaveInstanceState(outState: Bundle) {
        webView.saveState(outState)
        super.onSaveInstanceState(outState)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != FILE_CHOOSER_REQUEST) return
        val callback = fileChooserCallback ?: return
        fileChooserCallback = null
        val selectedUris = if (resultCode == RESULT_OK) extractSelectedUris(data) else null
        selectedUris?.forEach { uri ->
            // ACTION_OPEN_DOCUMENT can grant a persistable read permission;
            // ACTION_GET_CONTENT may reject it, so this is deliberately best effort.
            runCatching {
                contentResolver.takePersistableUriPermission(
                    uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION
                )
            }
        }
        callback.onReceiveValue(selectedUris)
    }

    private fun createFileChooserIntent(params: WebChromeClient.FileChooserParams?): Intent {
        val intent = runCatching { params?.createIntent() }.getOrNull()
            ?: Intent(Intent.ACTION_OPEN_DOCUMENT)
        return intent.apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
            // Keep the picker focused on audio while retaining compatibility
            // with file managers that ignore a narrow MIME subtype list.
            type = "audio/*"
            putExtra(
                Intent.EXTRA_MIME_TYPES,
                arrayOf(
                    "audio/*",
                    "audio/mpeg",
                    "audio/mp4",
                    "audio/aac",
                    "audio/ogg",
                    "audio/wav",
                    "audio/flac",
                    "audio/webm",
                    "audio/opus"
                )
            )
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }
    }

    private fun extractSelectedUris(data: Intent?): Array<Uri>? {
        val uris = LinkedHashSet<Uri>()
        data?.clipData?.let { clipData ->
            for (index in 0 until clipData.itemCount) {
                clipData.getItemAt(index).uri?.let(uris::add)
            }
        }
        data?.data?.let(uris::add)
        return uris.takeIf { it.isNotEmpty() }?.toTypedArray()
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) webView.onResume()
    }

    override fun onPause() {
        if (::webView.isInitialized) webView.onPause()
        super.onPause()
    }

    @Deprecated("Deprecated in Android API; retained for WebView navigation compatibility")
    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) webView.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        trustedPageLoaded = false
        if (::webView.isInitialized) {
            webView.removeJavascriptInterface("ChitohearAndroid")
            webView.stopLoading()
            webView.destroy()
        }
        super.onDestroy()
    }

    private class AndroidPlaybackBridge(
        private val activity: Activity,
        private val trustedPage: () -> Boolean
    ) {
        @JavascriptInterface
        fun isAvailable(): Boolean = trustedPage()

        @JavascriptInterface
        fun syncSession(token: String?, userId: String?, roomId: String?) {
            if (!trustedPage()) return
            val intent = Intent(activity, RoomPlaybackService::class.java).apply {
                action = RoomPlaybackService.ACTION_SYNC_SESSION
                putExtra(RoomPlaybackService.EXTRA_TOKEN, token.orEmpty().take(4096))
                putExtra(RoomPlaybackService.EXTRA_USER_ID, userId.orEmpty().take(160))
                putExtra(RoomPlaybackService.EXTRA_ROOM_ID, roomId.orEmpty().take(160))
            }
            runCatching { activity.startService(intent) }
        }

        @JavascriptInterface
        fun setMuted(muted: Boolean) {
            if (!trustedPage()) return
            val intent = Intent(activity, RoomPlaybackService::class.java).apply {
                action = RoomPlaybackService.ACTION_SET_MUTED
                putExtra(RoomPlaybackService.EXTRA_MUTED, muted)
            }
            runCatching { activity.startService(intent) }
        }
    }

    companion object {
        private const val FILE_CHOOSER_REQUEST = 4102
        private const val NOTIFICATION_PERMISSION_REQUEST = 4103
    }
}
