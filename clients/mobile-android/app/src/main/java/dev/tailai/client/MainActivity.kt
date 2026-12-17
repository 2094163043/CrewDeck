package dev.tailai.client

import android.Manifest
import android.app.DownloadManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebResourceError
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : AppCompatActivity() {
    private lateinit var store: ServerStore
    private lateinit var webView: WebView
    private lateinit var bridge: NativeBridge
    private lateinit var updater: AppUpdater
    private var pendingTask: Pair<String, String>? = null
    private var pageReady = false
    // shouldInterceptRequest 在后台 IO 线程读取，必须用线程安全的快照，不能访问 WebView。
    @Volatile private var currentPageUrl: String = ServerStore.CONNECT_URL
    private var pendingInstall: String? = null
    private var chooserCallback: ValueCallback<Array<Uri>>? = null
    private lateinit var offlinePage: LinearLayout

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        emitNativeEvent("notification-permission", """{"granted":$granted}""")
    }
    private val installPermission = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        if (AppUpdater.hasInstallPermission(this)) {
            pendingInstall?.let { payload -> updater.install(this, payload) }
        }
        pendingInstall = null
    }
    private val fileChooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val uris = if (result.resultCode == RESULT_OK) {
            val data = result.data
            val clip = data?.clipData
            when {
                clip != null -> (0 until clip.itemCount).map { clip.getItemAt(it).uri }.toTypedArray()
                data?.data != null -> arrayOf(data.data!!)
                else -> null
            }
        } else null
        chooserCallback?.onReceiveValue(uris)
        chooserCallback = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        store = ServerStore(this)
        // 在 super.onCreate 前应用上次外观，避免启动瞬间露出默认白色背景。
        applyWindowTheme(store.theme(), store.bgHex())
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        webView = findViewById(R.id.web_view)
        buildOfflinePage()
        ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }
        updater = AppUpdater(this)
        bridge = NativeBridge(this, webView, store, updater) { type, payload ->
            runOnUiThread {
                if (type == "open-server-picker") showServerPicker()
                emitNativeEvent(type, payload)
            }
        }
        // 文档首帧脚本可能同步调用 JavaScript 接口，必须先完成注册。
        webView.addJavascriptInterface(bridge, "TailAINativeInternal")
        webView.addJavascriptInterface(this, "TailAIUpdateBridge")
        configureWebView()
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(webView, bridge.documentStartScript(), setOf("*"))
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    webView.canGoBack() -> webView.goBack()
                    !isConnectPage(webView.url) -> {
                        currentPageUrl = ServerStore.CONNECT_URL
                        bridge.setCurrentUrl(ServerStore.CONNECT_URL)
                        webView.loadUrl(ServerStore.CONNECT_URL)
                    }
                    else -> finish()
                }
            }
        })
        pendingTask = intent.taskPayload()
        val initialUrl = if (store.hasSavedServer()) "${store.current().url}/" else ServerStore.CONNECT_URL
        currentPageUrl = initialUrl
        bridge.setCurrentUrl(initialUrl)
        webView.loadUrl(initialUrl)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        applyWindowTheme(store.theme(), store.bgHex())
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        pendingTask = intent.taskPayload()
        deliverPendingTask()
    }

    private fun configureWebView() {
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)
        webView.setBackgroundColor(Color.parseColor(store.bgHex()))
        webView.overScrollMode = View.OVER_SCROLL_NEVER
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            allowFileAccessFromFileURLs = false
            allowUniversalAccessFromFileURLs = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "$userAgentString CrewDeck-Android/${BuildConfig.VERSION_NAME}"
        }
        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            if (url.isBlank()) return@setDownloadListener
            when {
                url.startsWith("https://", ignoreCase = true) ||
                    (url.startsWith("http://", ignoreCase = true) && bridge.isAllowedOrigin(url)) -> {
                    downloadWithManager(url, userAgent, contentDisposition, mimeType)
                }
                (url.startsWith("blob:", ignoreCase = true) || url.startsWith("data:", ignoreCase = true)) &&
                    bridge.isAllowedOrigin(currentPageUrl) -> {
                    exportConversation(url, contentDisposition, mimeType)
                }
                else -> openExternal(url)
            }
        }
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val url = request.url
                // 本地连接页的静态资源统一交给 asset loader。
                if (url.host == "appassets.androidplatform.net") return assetLoader.shouldInterceptRequest(url)
                // 连接页探活与版本检查允许访问合法服务器，避免桥接尚未注入时被降级为 403。
                val path = url.path.orEmpty()
                val isReadOnlyApi = request.method == "GET" &&
                    (path.startsWith("/api/health") || path == "/api/client/releases")
                if (isConnectPage(currentPageUrl) && isReadOnlyApi &&
                    ServerStore.normalizeUrl(url.toString()) != null
                ) {
                    return null
                }
                if (!request.isForMainFrame && !bridge.isAllowedOrigin(url.toString())) {
                    return WebResourceResponse(
                        "text/plain", "utf-8", 403, "Forbidden",
                        emptyMap(), java.io.ByteArrayInputStream(byteArrayOf())
                    )
                }
                return null
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                // 内嵌连接页跳转到合法服务器地址时，复用同名档案或新增后原地加载。
                if (request.isForMainFrame && isConnectPage(currentPageUrl) &&
                    url.host != "appassets.androidplatform.net"
                ) {
                    val normalized = ServerStore.normalizeUrl(url.toString())
                    if (normalized != null) {
                        val existing = store.profiles().firstOrNull { it.url == normalized }
                        if (existing != null) store.select(existing) else store.add("", normalized)
                        return false
                    }
                }
                if (bridge.isAllowedOrigin(url.toString())) return false
                if (url.scheme in setOf("http", "https")) openExternal(url.toString())
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                pageReady = false
                offlinePage.visibility = View.GONE
                webView.visibility = View.VISIBLE
                if (!url.isNullOrBlank()) currentPageUrl = url
                bridge.setCurrentUrl(url.orEmpty())
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                if (bridge.isAllowedOrigin(url.orEmpty())) {
                    bridge.inject()
                    installUpdateChannelBridge()
                }
                pageReady = bridge.isAllowedOrigin(url.orEmpty())
                deliverPendingTask()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                // 子资源失败不应覆盖正常页面；只有主文档失败才展示离线兜底。
                if (request.isForMainFrame) showOfflinePage()
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                chooserCallback?.onReceiveValue(null)
                chooserCallback = filePathCallback
                val multiple = fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                val intent = fileChooserParams.createIntent().apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
                }
                return try {
                    fileChooser.launch(intent)
                    true
                } catch (_: Exception) {
                    chooserCallback = null
                    false
                }
            }
        }
    }

    /** 为共享连接页补第二个通道参数，旧原生桥接协议保持兼容。 */
    private fun installUpdateChannelBridge() {
        val script = """
            (function () {
              var native = window.TailAINative;
              var bridge = window.TailAIUpdateBridge;
              if (!native || !bridge || native.__tailaiChannelPatched) return;
              native.checkShellUpdate = function (serverUrl, channel) {
                return Promise.resolve(bridge.requestUpdate(serverUrl || '', channel || 'stable'));
              };
              Object.defineProperty(native, '__tailaiChannelPatched', {value:true});
            })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    @JavascriptInterface
    fun requestUpdate(serverUrl: String, channel: String): String {
        if (!bridge.isAllowedOrigin(currentPageUrl)) return "{\"status\":\"error\",\"message\":\"origin_not_allowed\"}"
        val safeChannel = AppUpdater.normalizeChannel(channel) ?: return "{\"status\":\"invalid-metadata\"}"
        updater.check(BuildConfig.VERSION_NAME, serverUrl.ifBlank { null }, safeChannel)
        return "{\"status\":\"checking\"}"
    }

    @JavascriptInterface
    fun cancelUpdateCheck() {
        if (bridge.isAllowedOrigin(currentPageUrl)) updater.cancelCheck()
    }

    private fun showOfflinePage() {
        pageReady = false
        pendingTask = null
        webView.visibility = View.GONE
        offlinePage.visibility = View.VISIBLE
    }

    private fun retryPage() {
        offlinePage.visibility = View.GONE
        webView.visibility = View.VISIBLE
        val url = currentPageUrl.takeIf { it.isNotBlank() } ?: ServerStore.CONNECT_URL
        webView.loadUrl(url)
    }

    private fun buildOfflinePage() {
        offlinePage = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(48, 32, 48, 32)
            setBackgroundColor(Color.parseColor(store.bgHex()))
            visibility = View.GONE
        }
        offlinePage.addView(TextView(this).apply {
            text = "暂时无法连接"
            textSize = 23f
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor(store.theme().let { if (it == "light") "#1d2430" else "#eef1f7" }))
        })
        offlinePage.addView(TextView(this).apply {
            text = "请检查网络与服务器地址，恢复连接后重试。"
            textSize = 16f
            gravity = Gravity.CENTER
            setPadding(0, 16, 0, 28)
            setTextColor(Color.parseColor("#697180"))
        })
        offlinePage.addView(Button(this).apply {
            text = "立即重试"
            setOnClickListener { retryPage() }
        })
        (webView.parent as? android.view.ViewGroup)?.addView(
            offlinePage,
            android.view.ViewGroup.LayoutParams(
                android.view.ViewGroup.LayoutParams.MATCH_PARENT,
                android.view.ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
    }

    private fun downloadWithManager(url: String, userAgent: String, contentDisposition: String?, mimeType: String?) {
        try {
            val filename = URLUtil.guessFileName(url, contentDisposition, mimeType)
            val request = DownloadManager.Request(Uri.parse(url)).apply {
                setTitle(filename)
                setDescription(filename)
                setMimeType(mimeType?.takeIf { it.isNotBlank() } ?: java.net.URLConnection.guessContentTypeFromName(filename) ?: "application/octet-stream")
                CookieManager.getInstance().getCookie(url)?.takeIf { it.isNotBlank() }?.let {
                    addRequestHeader("Cookie", it)
                }
                addRequestHeader("User-Agent", userAgent.ifBlank { webView.settings.userAgentString })
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename)
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            }
            val manager = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
            manager.enqueue(request)
            Toast.makeText(this, "已开始下载", Toast.LENGTH_SHORT).show()
        } catch (_: Exception) {
            openExternal(url)
        }
    }

    private fun exportConversation(url: String, contentDisposition: String?, mimeType: String?) {
        val filename = URLUtil.guessFileName(url, contentDisposition, mimeType)
            .ifBlank { "CrewDeck-${System.currentTimeMillis()}.txt" }
        val safeMime = mimeType?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
        val script = """
            (function () {
              var source = ${JSONObject.quote(url)};
              fetch(source).then(function (response) {
                if (!response.ok) throw new Error('HTTP ' + response.status);
                return response.blob();
              }).then(function (blob) {
                var reader = new FileReader();
                reader.onload = function () {
                  var native = window.TailAINativeInternal;
                  if (native && typeof native.saveDownload === 'function') {
                    native.saveDownload(String(reader.result), ${JSONObject.quote(filename)}, ${JSONObject.quote(safeMime)});
                  }
                };
                reader.onerror = function () { console.warn('CrewDeck 导出读取失败'); };
                reader.readAsDataURL(blob);
              }).catch(function (error) { console.warn('CrewDeck 导出下载失败', error); });
            })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    /** 当前是否仍停留在内嵌连接页。 */
    private fun isConnectPage(rawUrl: String?): Boolean {
        val url = rawUrl.orEmpty()
        if (url.isEmpty()) return false
        if (url.startsWith(ServerStore.CONNECT_URL)) return true
        val parsed = Uri.parse(url)
        return parsed.scheme == "https" && parsed.host == "appassets.androidplatform.net" &&
            parsed.path.orEmpty().startsWith("/connect/")
    }

    private fun applyWindowTheme(theme: String, bgHex: String) {
        val color = Color.parseColor(bgHex)
        window.decorView.setBackgroundColor(color)
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS)
        window.statusBarColor = color
        window.navigationBarColor = color
        val light = when (theme) {
            "light" -> true
            "dark" -> false
            else -> {
                val night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
                night != Configuration.UI_MODE_NIGHT_YES
            }
        }
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    fun applyTheme(theme: String, bgHex: String) {
        store.saveTheme(theme, bgHex)
        applyWindowTheme(theme, bgHex)
        webView.setBackgroundColor(Color.parseColor(bgHex))
    }

    fun refreshNativeReady() {
        emitNativeEvent("native-ready", bridge.readyPayloadJson())
    }

    private fun showServerPicker() {
        val profiles = store.profiles().ifEmpty { listOf(store.current()) }.toMutableList()
        val labels = (profiles.map { it.name } + "添加服务器").toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("选择服务器")
            .setItems(labels) { _, which ->
                if (which < profiles.size) {
                    selectServer(profiles[which])
                } else {
                    showAddServer()
                }
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun showAddServer() {
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 24, 48, 0)
        }
        val nameInput = EditText(this).apply { hint = "名称（可选）"; maxLines = 1 }
        val urlInput = EditText(this).apply {
            hint = "https://服务器地址"
            inputType = android.text.InputType.TYPE_TEXT_VARIATION_URI
            maxLines = 1
        }
        layout.addView(nameInput)
        layout.addView(urlInput)
        val dialog = AlertDialog.Builder(this)
            .setTitle("添加服务器")
            .setView(layout)
            .setNegativeButton("取消", null)
            .setPositiveButton("保存", null)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val rawUrl = urlInput.text.toString().trim()
                val normalized = ServerStore.normalizeUrl(rawUrl)
                if (normalized == null) {
                    urlInput.error = "请输入 HTTPS 地址，或本机/Tailnet 的 HTTP 调试地址"
                    return@setOnClickListener
                }
                selectServer(store.add(nameInput.text.toString(), normalized))
                dialog.dismiss()
            }
        }
        dialog.show()
    }

    private fun selectServer(profile: ServerProfile) {
        store.select(profile)
        bridge.setCurrentUrl("")
        currentPageUrl = "${profile.url}/"
        webView.loadUrl("${profile.url}/")
    }

    fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(
                this, Manifest.permission.POST_NOTIFICATIONS
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            emitNativeEvent("notification-permission", """{"granted":true}""")
        }
    }

    fun requestInstallPermission(payload: String) {
        pendingInstall = payload
        installPermission.launch(
            Intent(
                android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:$packageName")
            )
        )
    }

    fun openExternal(raw: String) {
        if (ServerStore.normalizeUrl(raw) == null) return
        val uri = Uri.parse(raw)
        runCatching {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        }
    }

    fun emitNativeEvent(type: String, payload: String) {
        webView.evaluateJavascript(
            "window.__tailaiNativeEvent && window.__tailaiNativeEvent('${type.filter { it.isLetterOrDigit() || it == '-' }}',$payload)",
            null
        )
    }

    private fun Intent.taskPayload(): Pair<String, String>? {
        val scope = getStringExtra("scope")?.takeIf { it.isNotBlank() } ?: return null
        val id = getStringExtra("id")?.takeIf { it.isNotBlank() } ?: return null
        return scope to id
    }

    private fun deliverPendingTask() {
        if (!pageReady) return
        val task = pendingTask ?: return
        pendingTask = null
        val args = JSONArray().put(task.first).put(task.second).toString()
        webView.evaluateJavascript(
            "window.__tailaiOpenTask && window.__tailaiOpenTask.apply(null,$args)",
            null
        )
    }

    override fun onDestroy() {
        chooserCallback?.onReceiveValue(null)
        webView.removeJavascriptInterface("TailAINativeInternal")
        webView.destroy()
        super.onDestroy()
    }
}
