package dev.tailai.client

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** 网页与原生之间的唯一通道；暴露给 JavaScript 的对象不接受任意脚本执行。 */
class NativeBridge(
    private val activity: MainActivity,
    private val webView: WebView,
    private val store: ServerStore,
    private val updater: AppUpdater,
    private val event: (String, String) -> Unit
) {
    @Volatile private var currentUrl = ""

    fun setCurrentUrl(url: String) { currentUrl = url }

    fun isAllowedOrigin(url: String): Boolean {
        val parsed = Uri.parse(url)
        val isConnect = parsed.scheme == "https" && parsed.host == "appassets.androidplatform.net" &&
            parsed.path.orEmpty().startsWith("/connect/")
        return isConnect || origin(url) == ServerStore.originOf(store.current().url)
    }

    /** 文档首帧脚本先验证来源，再预设主题并挂载桥接，避免页面首帧闪烁。 */
    fun documentStartScript(): String = """
        (function () {
          var native = window.TailAINativeInternal;
          var allowed = false;
          try { allowed = !!(native && native.isAllowedDocumentUrl(location.href)); } catch (_) {}
          if (!allowed) return;
          var theme = 'dark';
          try { theme = native.initialTheme(); } catch (_) {}
          window.__TAILAI_INITIAL_THEME = theme;
          try { if (document && document.documentElement) document.documentElement.dataset.theme = theme; } catch (_) {}
          window.__tailaiNativeReadyOnDocument = false;
          ${installationScript(false)}
        })();
    """.trimIndent()

    /** 页面加载完成后仍调用一次；若首帧已挂载，则只补发就绪事件。 */
    fun inject() {
        val readyPayload = readyPayload().toString()
        val script = """
            (function () {
              if (window.TailAINative && window.TailAINative.__tailaiInjected) {
                if (!window.__tailaiNativeReadyOnDocument) {
                  window.__tailaiNativeReadyOnDocument = true;
                  if (typeof window.__tailaiNativeEvent === 'function') {
                    window.__tailaiNativeEvent('native-ready', $readyPayload);
                  }
                }
                return;
              }
              ${installationScript(true)}
            })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    private fun installationScript(emitReady: Boolean): String {
        val readyPayload = readyPayload().toString()
        return """
            (function () {
              if (window.TailAINative && window.TailAINative.__tailaiInjected) return;
              var native = window.TailAINativeInternal;
              function call(method, args) {
                return new Promise(function (resolve, reject) {
                  try {
                    var reply = native ? native.dispatch(method, JSON.stringify(args || [])) : '';
                    var result = reply ? JSON.parse(reply) : {ok:false,error:'native_unavailable'};
                    if (result && result.ok) resolve(result.value === undefined ? null : result.value);
                    else reject(new Error((result && result.error) || 'native_error'));
                  } catch (error) { reject(error); }
                });
              }
              var api = {
                version: '${BuildConfig.VERSION_NAME}',
                protocolVersion: 1,
                platform: 'android',
                arch: '${Build.SUPPORTED_ABIS.firstOrNull() ?: "unknown"}',
                capabilities: {updater:true, pcBridge:false, serverSwitcher:true, notify:true, themeSync:true},
                setTheme: function (theme, bgHex) { return call('setTheme', [theme, bgHex]); },
                notify: function (payload) { return call('notify', [payload]); },
                openServerPicker: function () { return call('openServerPicker', []); },
                checkShellUpdate: function (serverUrl) { return call('checkShellUpdate', [serverUrl || '']); },
                installShellUpdate: function (payload) { return call('installShellUpdate', [payload]); },
                openExternal: function (url) { return call('openExternal', [url]); },
                syncServers: function (servers, activeId) { return call('syncServers', [servers || [], activeId || '']); },
                pcBridgeStatus: function () { return call('pcBridgeStatus', []); },
                pcBridgeStart: function (cfg) { return call('pcBridgeStart', [cfg || {}]); },
                pcBridgeStop: function () { return call('pcBridgeStop', []); }
              };
              Object.defineProperty(api, '__tailaiInjected', {value:true});
              Object.defineProperty(window, 'TailAINative', {value:api, configurable:false, writable:false});
              if ($emitReady && typeof window.__tailaiNativeEvent === 'function') {
                window.__tailaiNativeReadyOnDocument = true;
                window.__tailaiNativeEvent('native-ready', $readyPayload);
              }
            })();
        """.trimIndent()
    }

    fun readyPayloadJson(): String = readyPayload().toString()

    private fun readyPayload(): JSONObject {
        val servers = JSONArray()
        store.profiles().forEach { server ->
            servers.put(JSONObject().put("id", server.id).put("name", server.name).put("url", server.url))
        }
        return JSONObject()
            .put("version", BuildConfig.VERSION_NAME)
            .put("protocolVersion", 1)
            .put("platform", "android")
            .put("capabilities", JSONObject().put("updater", true).put("pcBridge", false)
                .put("serverSwitcher", true).put("notify", true).put("themeSync", true))
            .put("theme", store.theme())
            .put("servers", servers)
            .put("activeServerId", store.activeId())
    }

    /** 文档首帧脚本只允许连接页或当前服务器来源执行。 */
    @JavascriptInterface
    fun isAllowedDocumentUrl(url: String): Boolean = isAllowedOrigin(url)

    /** 首帧主题按 system 偏好解析为当前系统的实际明暗。 */
    @JavascriptInterface
    fun initialTheme(): String {
        val preference = store.theme()
        if (preference != "system") return preference
        val night = activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        return if (night == Configuration.UI_MODE_NIGHT_YES) "dark" else "light"
    }

    @JavascriptInterface
    fun dispatch(method: String, rawArgs: String): String = runCatching {
        if (!isAllowedOrigin(currentUrl)) return error("origin_not_allowed")
        val array = JSONArray(rawArgs)
        when (method) {
            "setTheme" -> {
                val theme = array.optString(0).takeIf { it in setOf("light", "dark", "system") } ?: "system"
                val fallback = if (theme == "light") ServerStore.LIGHT_BG else ServerStore.DARK_BG
                val bg = array.optString(1).takeIf { Regex("^#[0-9a-fA-F]{6}$").matches(it) } ?: fallback
                activity.runOnUiThread { activity.applyTheme(theme, bg) }
                ok(JSONObject().put("theme", theme).put("bgHex", bg))
            }
            "notify" -> notify(array.optJSONObject(0))
            "openServerPicker" -> {
                activity.runOnUiThread { event("open-server-picker", "{}") }
                ok(JSONObject().put("opened", true))
            }
            "checkShellUpdate" -> {
                val serverOverride = array.optString(0).trim().ifEmpty { null }
                updater.check(BuildConfig.VERSION_NAME, serverOverride)
                ok(JSONObject().put("status", "checking"))
            }
            "syncServers" -> {
                val rawServers = array.optJSONArray(0) ?: return error("invalid_payload")
                val items = ArrayList<ServerProfile>()
                for (index in 0 until rawServers.length()) {
                    val item = rawServers.optJSONObject(index) ?: continue
                    val url = ServerStore.normalizeUrl(item.optString("url")) ?: continue
                    items += ServerProfile(item.optString("id"), item.optString("name"), url)
                }
                val activeId = array.optString(1)
                store.saveAll(items, activeId)
                bridgeUpdated()
                ok(JSONObject().put("saved", true).put("activeServerId", store.activeId()))
            }
            "installShellUpdate" -> {
                val payload = array.opt(0)
                if (payload !is String && payload !is JSONObject) return error("invalid_payload")
                activity.runOnUiThread { updater.install(activity, payload.toString()) }
                ok(JSONObject().put("status", "requested"))
            }
            "openExternal" -> {
                val url = array.optString(0)
                val parsed = Uri.parse(url)
                if (parsed.scheme !in setOf("https", "http")) return error("unsupported_url")
                activity.runOnUiThread { activity.openExternal(url) }
                ok(JSONObject().put("opened", true))
            }
            "pcBridgeStatus", "pcBridgeStart", "pcBridgeStop" ->
                ok(JSONObject().put("running", false).put("supported", false).put("reason", "移动端不支持本机桥接"))
            else -> error("unknown_method")
        }
    }.getOrElse { error("native_error") }

    /** FileReader 读取 blob/data 后回调此方法，只接受当前允许来源且不超过 32 MiB。 */
    @JavascriptInterface
    fun saveDownload(dataUrl: String, suggestedFilename: String, mimeType: String): String {
        if (!isAllowedOrigin(currentUrl)) return error("origin_not_allowed")
        return try {
            val comma = dataUrl.indexOf(',')
            if (!dataUrl.startsWith("data:", ignoreCase = true) || comma <= 5) {
                return error("invalid_data_url")
            }
            val metadata = dataUrl.substring(5, comma)
            val parts = metadata.split(';')
            val detectedMime = parts.firstOrNull()?.takeIf { it.isNotBlank() }
                ?: mimeType.ifBlank { "application/octet-stream" }
            if (parts.none { it.equals("base64", ignoreCase = true) }) return error("invalid_data_url")
            val payload = dataUrl.substring(comma + 1)
            if (payload.length.toLong() > ((MAX_DOWNLOAD_BYTES + 2L) / 3L) * 4L + 4L) {
                return error("download_too_large")
            }
            val bytes = Base64.decode(payload, Base64.DEFAULT)
            if (bytes.size.toLong() > MAX_DOWNLOAD_BYTES) return error("download_too_large")
            val safeName = cleanFilename(suggestedFilename)
            val safeMime = detectedMime.takeIf { Regex("^[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+$").matches(it) }
                ?: "application/octet-stream"
            saveBytes(bytes, safeName, safeMime)
            ok(JSONObject().put("saved", true).put("filename", safeName))
        } catch (_: Exception) {
            error("save_failed")
        }
    }

    private fun saveBytes(bytes: ByteArray, filename: String, mimeType: String) {
        if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, filename)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            val uri = activity.contentResolver.insert(collection, values)
                ?: throw IllegalStateException("cannot_create_download")
            try {
                activity.contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                    ?: throw IllegalStateException("cannot_write_download")
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                activity.contentResolver.update(uri, values, null, null)
            } catch (error: Exception) {
                activity.contentResolver.delete(uri, null, null)
                throw error
            }
            activity.runOnUiThread { Toast.makeText(activity, "已保存至下载", Toast.LENGTH_SHORT).show() }
            return
        }

        val directory = File(activity.cacheDir, "downloads").apply { mkdirs() }
        val file = File(directory, filename)
        file.outputStream().use { it.write(bytes) }
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
        activity.runOnUiThread {
            val intent = Intent(Intent.ACTION_SEND).apply {
                type = mimeType
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activity.startActivity(Intent.createChooser(intent, "保存并分享"))
            Toast.makeText(activity, "已保存，请选择分享方式", Toast.LENGTH_SHORT).show()
        }
    }

    private fun cleanFilename(raw: String): String {
        val cleaned = raw.map { char ->
            if (char.isLetterOrDigit() || char in " ._-（）()") char else '_'
        }.joinToString("").trim().trim('.').take(160)
        return cleaned.ifBlank { "CrewDeck-${System.currentTimeMillis()}" }
    }

    private fun bridgeUpdated() {
        activity.runOnUiThread { activity.refreshNativeReady() }
    }

    private fun notify(payload: JSONObject?): String {
        if (payload == null) return error("invalid_payload")
        val title = payload.optString("title").trim().take(80)
        val body = payload.optString("body").trim().take(500).ifBlank { title }
        val scope = payload.optString("scope").trim().take(64).ifBlank { "default" }
        val id = payload.optString("id").trim().take(128)
        if (title.isEmpty() || id.isEmpty()) return error("invalid_payload")
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            activity.runOnUiThread { activity.requestNotificationPermission() }
            return error("notification_permission_required")
        }
        val manager = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(NotificationChannel("tailai_tasks", activity.getString(R.string.notification_channel_name),
                NotificationManager.IMPORTANCE_DEFAULT).apply { description = activity.getString(R.string.notification_channel_description) })
        }
        val taskIntent = Intent(activity, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("scope", scope)
            putExtra("id", id)
        }
        val pending = PendingIntent.getActivity(activity, id.hashCode(), taskIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notification = NotificationCompat.Builder(activity, "tailai_tasks")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title).setContentText(body).setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(pending).setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_EVENT).build()
        NotificationManagerCompat.from(activity).notify(id.hashCode(), notification)
        return ok(JSONObject().put("delivered", true).put("id", id))
    }

    private fun ok(value: JSONObject) = JSONObject().put("ok", true).put("value", value).toString()
    private fun error(reason: String) = JSONObject().put("ok", false).put("error", reason).toString()

    companion object {
        private const val MAX_DOWNLOAD_BYTES = 32L * 1024L * 1024L

        fun origin(raw: String): String = ServerStore.originOf(raw) ?: ""
    }
}
