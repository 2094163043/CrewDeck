package dev.tailai.client

import android.content.Context
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** 服务器档案只保存连接信息与外观，不保存密码、令牌等凭据。 */
data class ServerProfile(val id: String, val name: String, val url: String)

class ServerStore(context: Context) {
    private val prefs = context.getSharedPreferences("tailai", Context.MODE_PRIVATE)

    fun profiles(): List<ServerProfile> {
        val array = runCatching { JSONArray(prefs.getString("servers", "[]")) }.getOrNull() ?: JSONArray()
        val result = ArrayList<ServerProfile>()
        for (i in 0 until array.length()) {
            val item = array.optJSONObject(i) ?: continue
            val url = normalizeUrl(item.optString("url")) ?: continue
            result += ServerProfile(
                item.optString("id").ifBlank { UUID.randomUUID().toString() },
                item.optString("name").ifBlank { Uri.parse(url).host ?: "CrewDeck" },
                url
            )
        }
        return result.distinctBy { it.url }
    }

    fun current(): ServerProfile {
        val currentUrl = normalizeUrl(prefs.getString("current_url", null)) ?: DEFAULT_URL
        return profiles().firstOrNull { it.url == currentUrl } ?: ServerProfile("default", "CrewDeck", currentUrl)
    }

    /** 只有用户实际保存过有效服务器或非空档案后，冷启动才跳过连接页。 */
    fun hasSavedServer(): Boolean =
        normalizeUrl(prefs.getString("current_url", null)) != null || profiles().isNotEmpty()

    /** 返回当前地址匹配的档案 ID；旧数据没有匹配档案时沿用当前默认档案 ID。 */
    fun activeId(): String = current().id

    fun select(profile: ServerProfile) {
        prefs.edit().putString("current_url", profile.url).apply()
    }

    fun add(name: String, url: String): ServerProfile {
        val profile = ServerProfile(UUID.randomUUID().toString(), name.trim().ifBlank { "CrewDeck" }, normalizeUrl(url) ?: DEFAULT_URL)
        val values = profiles().toMutableList()
        values.removeAll { it.url == profile.url }
        values += profile
        save(values)
        select(profile)
        return profile
    }

    fun remove(profile: ServerProfile) {
        val values = profiles().filterNot { it.id == profile.id }
        save(values)
        if (current().id == profile.id && values.isNotEmpty()) select(values.first())
    }

    /** 完整同步连接页档案，保留页面维护的名称与 ID，并按页面 activeId 选中服务器。 */
    fun saveAll(items: List<ServerProfile>, activeServerId: String) {
        val values = items.mapNotNull { item ->
            val url = normalizeUrl(item.url) ?: return@mapNotNull null
            ServerProfile(item.id.ifBlank { UUID.randomUUID().toString() }, item.name, url)
        }
        val selected = values.firstOrNull { it.id == activeServerId }
            ?: values.firstOrNull { it.url == current().url }
            ?: values.firstOrNull()
        save(values)
        val editor = prefs.edit()
        if (selected != null) editor.putString("current_url", selected.url)
        else editor.remove("current_url")
        editor.apply()
    }

    private fun save(values: List<ServerProfile>) {
        val array = JSONArray()
        values.forEach { array.put(JSONObject().put("id", it.id).put("name", it.name).put("url", it.url)) }
        prefs.edit().putString("servers", array.toString()).apply()
    }

    fun saveTheme(theme: String, bgHex: String) {
        val safeTheme = theme.takeIf { it in setOf("light", "dark", "system") } ?: "system"
        val fallback = if (safeTheme == "light") LIGHT_BG else DARK_BG
        val safeBg = bgHex.takeIf { Regex("^#[0-9a-fA-F]{6}$").matches(it) } ?: fallback
        prefs.edit().putString("theme", safeTheme).putString("bg_hex", safeBg).apply()
    }

    fun theme(): String = prefs.getString("theme", "dark")?.takeIf { it in setOf("light", "dark", "system") } ?: "dark"
    fun bgHex(): String = prefs.getString("bg_hex", DARK_BG)
        ?.takeIf { Regex("^#[0-9a-fA-F]{6}$").matches(it) } ?: DARK_BG

    companion object {
        const val DEFAULT_URL = "https://hub.example.com"
        const val CONNECT_URL = "https://appassets.androidplatform.net/connect/index.html"
        const val DARK_BG = "#0b0e14"
        const val LIGHT_BG = "#f6f7fa"

        fun normalizeUrl(raw: String?): String? {
            val value = raw?.trim().orEmpty()
            if (value.isEmpty()) return null
            val uri = Uri.parse(if ("://" in value) value else "https://$value")
            val scheme = uri.scheme?.lowercase() ?: return null
            val host = uri.host?.trim('[', ']')?.lowercase() ?: return null
            if (host.isBlank() || uri.userInfo != null) return null
            // 生产与普通域名只接受 HTTPS；HTTP 仅保留本机和 Tailnet 调试入口。
            if (scheme == "http" && !isCleartextHost(host)) return null
            if (scheme !in setOf("https", "http")) return null
            val port = if (uri.port != -1) ":${uri.port}" else ""
            return "$scheme://$host$port"
        }

        private fun isCleartextHost(host: String): Boolean {
            if (host == "localhost" || host == "::1") return true
            val parts = host.split('.')
            if (parts.size != 4 || parts.any { it.toIntOrNull() !in 0..255 }) return false
            val first = parts[0].toInt()
            val second = parts[1].toInt()
            return (first == 127) || (first == 100 && second in 64..127)
        }

        fun originOf(raw: String?): String? = normalizeUrl(raw)
    }
}
