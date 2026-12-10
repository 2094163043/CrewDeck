package dev.tailai.client

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

/** 检查阶段只读取元数据；安装阶段才校验或流式下载 APK，校验通过后交给系统安装器。 */
class AppUpdater(private val activity: Activity) {
    private val executor = Executors.newSingleThreadExecutor()
    @Volatile private var downloading = false
    @Volatile private var latestMeta: JSONObject? = null

    fun check(currentVersion: String, serverOverride: String? = null) {
        if (downloading) return
        latestMeta = null
        emit("shell-update", JSONObject().put("status", "checking"))
        executor.execute {
            try {
                val server = ServerStore.normalizeUrl(serverOverride)
                    ?: ServerStore(activity).current().url
                val arch = Build.SUPPORTED_ABIS.firstOrNull() ?: "unknown"
                val endpoint = URL(
                    "$server/api/client/releases?platform=android" +
                        "&current_version=${Uri.encode(currentVersion)}&arch=${Uri.encode(arch)}"
                )
                val root = readMetadata(endpoint)
                // Hub 实际接口把信息放在 platforms.android 与 update 节点，同时兼容旧的平铺结构。
                val platform = root.optJSONObject("platforms")?.optJSONObject("android")
                val update = root.optJSONObject("update")
                val release = root.optJSONObject("release")
                val data = root.optJSONObject("data")
                val nodes = listOfNotNull(platform, update, release, data, root)
                val artifacts = artifactsOf(platform, update, release, data)
                val version = text(nodes, "version", "latest_version", "version_name")
                if (version.isBlank()) {
                    emit("shell-update", JSONObject().put("status", "invalid-metadata"))
                    return@execute
                }
                if (!isNewer(version, currentVersion)) {
                    emit(
                        "shell-update",
                        JSONObject().put("status", "up-to-date")
                            .put("available", false)
                            .put("has_update", false)
                            .put("version", version)
                    )
                    return@execute
                }
                val rawDownload = text(nodes + artifacts, "download_url", "url", "remote_url", "updater_url")
                if (rawDownload.isBlank()) {
                    emit("shell-update", JSONObject().put("status", "invalid-metadata"))
                    return@execute
                }
                val download = resolveDownloadUrl(server, rawDownload)
                val sha = sha256Of(root, platform, update, release, data, artifacts)
                if (!Regex("^[0-9a-f]{64}$").matches(sha)) {
                    emit("shell-update", JSONObject().put("status", "invalid-metadata"))
                    return@execute
                }
                val notes = text(nodes, "notes")
                val size = sizeOf(nodes, artifacts)
                val metadata = JSONObject()
                    .put("version", version)
                    .put("url", download)
                    .put("sha256", sha)
                    .put("notes", notes)
                    .put("size", size)
                    .put("server", server)
                latestMeta = metadata
                val apk = apkFile(activity)
                val downloaded = apk.isFile && runCatching { digest(apk) == sha }.getOrDefault(false)
                emit(
                    "shell-update",
                    JSONObject().put("status", "ready")
                        .put("available", true)
                        .put("has_update", true)
                        .put("version", version)
                        .put("latest_version", version)
                        .put("url", download)
                        .put("sha256", sha)
                        .put("notes", notes)
                        .put("size", size)
                        .put("downloaded", downloaded)
                        .put("server", server)
                )
            } catch (error: Exception) {
                emit(
                    "shell-update",
                    JSONObject().put("status", "error")
                        .put("message", error.message?.take(200) ?: "network_error")
                )
            }
        }
    }

    fun install(activity: Activity, rawPayload: String) {
        val payload = runCatching { JSONObject(rawPayload) }.getOrNull()
        val source = payload?.takeIf { hasDownloadMetadata(it) } ?: latestMeta?.takeIf { hasDownloadMetadata(it) }
        if (source == null) {
            emit("shell-update", JSONObject().put("status", "not-ready"))
            return
        }
        val rawUrl = source.optString("url").trim()
        if (rawUrl.isBlank()) {
            emit("shell-update", JSONObject().put("status", "not-ready"))
            return
        }
        val server = source.optString("server").ifBlank { ServerStore(activity).current().url }
        val downloadUrl = resolveDownloadUrl(server, rawUrl)
        val sha = source.optString("sha256").trim().lowercase()
        if (!Regex("^[0-9a-f]{64}$").matches(sha)) {
            emit("shell-update", JSONObject().put("status", "invalid-metadata"))
            return
        }
        val total = source.optLong("size", 0L).coerceAtLeast(0L)
        val apk = apkFile(activity)
        if (apk.isFile && runCatching { digest(apk) == sha }.getOrDefault(false)) {
            activity.runOnUiThread { openInstaller(activity, apk, source) }
            return
        }
        if (downloading) return
        downloading = true
        emitProgress(0L, total)
        executor.execute {
            try {
                val downloadedApk = download(server, downloadUrl, sha, total,
                    onProgress = { downloaded, expectedTotal ->
                        emitProgress(downloaded, expectedTotal)
                    },
                    onVerifying = {
                        emit("shell-update", JSONObject().put("status", "verifying"))
                    }
                )
                if (!downloadedApk.isFile || digest(downloadedApk) != sha) {
                    throw IllegalStateException("sha256_mismatch")
                }
                activity.runOnUiThread {
                    try {
                        openInstaller(activity, downloadedApk, source)
                    } finally {
                        downloading = false
                    }
                }
            } catch (error: Exception) {
                downloading = false
                emit(
                    "shell-update",
                    JSONObject().put("status", "error")
                        .put("message", error.message?.take(200) ?: "download_failed")
                )
            }
        }
    }

    private fun openInstaller(activity: Activity, apk: File, source: JSONObject) {
        if (!hasInstallPermission(activity)) {
            if (activity is MainActivity) {
                // 由 Activity 接收系统授权结果，返回后使用同一份元数据自动续装。
                val payload = source.toString()
                activity.requestInstallPermission(payload)
            } else {
                activity.startActivity(
                    Intent(
                        android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${activity.packageName}")
                    )
                )
            }
            return
        }
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", apk)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        activity.startActivity(intent)
        emit("shell-update", JSONObject().put("status", "installer-opened"))
    }

    private fun readMetadata(endpoint: URL): JSONObject {
        val connection = (endpoint.openConnection() as HttpURLConnection).apply {
            connectTimeout = 12_000
            readTimeout = 20_000
            instanceFollowRedirects = false
            setRequestProperty("Accept", "application/json")
        }
        try {
            if (connection.responseCode !in 200..299) {
                throw IllegalStateException("http_${connection.responseCode}")
            }
            val text = connection.inputStream.bufferedReader().use { reader ->
                val buffer = CharArray(8192)
                val output = StringBuilder()
                while (true) {
                    val count = reader.read(buffer)
                    if (count < 0) break
                    output.append(buffer, 0, count)
                    if (output.length > 1_048_576) error("metadata_too_large")
                }
                output.toString()
            }
            return JSONObject(text)
        } finally {
            connection.disconnect()
        }
    }

    /** 按节点优先级取第一个非空字符串字段。 */
    private fun text(nodes: List<JSONObject>, vararg keys: String): String {
        for (node in nodes) {
            for (key in keys) {
                val value = node.optString(key)
                if (value.isNotBlank()) return value.trim()
            }
        }
        return ""
    }

    private fun artifactsOf(
        platform: JSONObject?,
        update: JSONObject?,
        release: JSONObject?,
        data: JSONObject?
    ): List<JSONObject> {
        val result = ArrayList<JSONObject>()
        platform?.optJSONArray("artifacts")?.let { array ->
            for (index in 0 until array.length()) array.optJSONObject(index)?.let { result.add(it) }
        }
        update?.optJSONObject("artifact")?.let { result.add(it) }
        update?.optJSONArray("artifacts")?.let { array ->
            for (index in 0 until array.length()) array.optJSONObject(index)?.let { result.add(it) }
        }
        release?.optJSONArray("artifacts")?.let { array ->
            for (index in 0 until array.length()) array.optJSONObject(index)?.let { result.add(it) }
        }
        data?.optJSONArray("artifacts")?.let { array ->
            for (index in 0 until array.length()) array.optJSONObject(index)?.let { result.add(it) }
        }
        return result
    }

    /** SHA-256 优先取平台产物，其次取 update.artifact，最后回退旧的平铺字段。 */
    private fun sha256Of(
        root: JSONObject,
        platform: JSONObject?,
        update: JSONObject?,
        release: JSONObject?,
        data: JSONObject?,
        artifacts: List<JSONObject>
    ): String {
        val candidates = ArrayList<String>()
        artifacts.forEach { candidates.add(it.optString("sha256")) }
        candidates.add(update?.optString("sha256").orEmpty())
        candidates.add(platform?.optString("sha256").orEmpty())
        candidates.add(release?.optString("sha256").orEmpty())
        candidates.add(data?.optString("sha256").orEmpty())
        candidates.add(root.optString("sha256"))
        return candidates.firstOrNull { Regex("^[0-9a-fA-F]{64}$").matches(it.trim()) }
            ?.trim()?.lowercase().orEmpty()
    }

    private fun sizeOf(nodes: List<JSONObject>, artifacts: List<JSONObject>): Long {
        for (node in nodes + artifacts) {
            val size = node.optLong("size", 0L)
            if (size > 0L) return size
        }
        return 0L
    }

    private fun hasDownloadMetadata(value: JSONObject): Boolean =
        value.optString("url").isNotBlank() && value.optString("sha256").isNotBlank()

    private fun resolveDownloadUrl(server: String, rawUrl: String): String = try {
        URL(URL(server), rawUrl.trim()).toString()
    } catch (_: Exception) {
        throw IllegalStateException("invalid_download_url")
    }

    private fun apkFile(activity: Activity): File =
        File(activity.cacheDir, "updates/tailai-shell.apk").canonicalFile

    private fun emitProgress(downloaded: Long, total: Long) {
        val percent = if (total > 0L) ((downloaded.coerceAtMost(total) * 100L) / total).toInt() else 0
        emit(
            "shell-update",
            JSONObject().put("status", "downloading")
                .put("downloaded", downloaded)
                .put("total", total)
                .put("percent", percent)
        )
    }

    private fun download(
        server: String,
        rawUrl: String,
        expectedSha: String,
        metadataSize: Long,
        onProgress: (Long, Long) -> Unit,
        onVerifying: () -> Unit
    ): File {
        val target = URL(rawUrl)
        if (!isAllowedDownloadUrl(server, target)) throw IllegalStateException("unsafe_download_url")
        val directory = File(activity.cacheDir, "updates").apply { mkdirs() }
        directory.listFiles { file -> file.name.startsWith("shell-") && file.name.endsWith(".apk.part") }
            ?.forEach { it.delete() }
        val partial = File.createTempFile("shell-", ".apk.part", directory)
        val finalFile = File(directory, "tailai-shell.apk")
        var connection: HttpURLConnection? = null
        try {
            val activeConnection = openDownloadConnection(server, target)
            connection = activeConnection
            val digest = MessageDigest.getInstance("SHA-256")
            val total = activeConnection.contentLengthLong.takeIf { it > 0L } ?: metadataSize
            var downloaded = 0L
            var lastEmit = 0L
            onProgress(0L, total)
            activeConnection.inputStream.use { input ->
                partial.outputStream().use { output ->
                    val buffer = ByteArray(128 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        digest.update(buffer, 0, count)
                        output.write(buffer, 0, count)
                        downloaded += count
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastEmit >= 250L) {
                            onProgress(downloaded, total)
                            lastEmit = now
                        }
                    }
                }
            }
            val actualSha = digest.digest().toHex()
            onVerifying()
            if (actualSha != expectedSha || downloaded == 0L) {
                throw IllegalStateException("sha256_mismatch")
            }
            if (finalFile.exists() && !finalFile.delete()) {
                throw IllegalStateException("cannot_replace_apk")
            }
            if (!partial.renameTo(finalFile)) throw IllegalStateException("cannot_save_apk")
            return finalFile
        } catch (error: Exception) {
            partial.delete()
            throw error
        } finally {
            connection?.disconnect()
        }
    }

    /** 手动跟随重定向，避免 Hub 的 GitHub 镜像跳转被系统默认策略直接拒绝。 */
    private fun openDownloadConnection(server: String, target: URL): HttpURLConnection {
        var current = target
        for (jump in 0..5) {
            val connection = (current.openConnection() as HttpURLConnection).apply {
                connectTimeout = 15_000
                readTimeout = 30_000
                instanceFollowRedirects = false
                setRequestProperty("Accept", "application/vnd.android.package-archive")
            }
            val code = connection.responseCode
            if (code in 200..299) return connection
            if (code !in 300..399) {
                connection.disconnect()
                throw IllegalStateException("http_$code")
            }
            if (jump == 5 || code !in setOf(301, 302, 303, 307, 308)) {
                connection.disconnect()
                throw IllegalStateException("redirect_not_allowed")
            }
            val location = connection.getHeaderField("Location")
            connection.disconnect()
            if (location.isNullOrBlank()) throw IllegalStateException("redirect_not_allowed")
            val next = try {
                URL(current, location)
            } catch (_: Exception) {
                throw IllegalStateException("redirect_not_allowed")
            }
            if (next.protocol != "https" || !isAllowedDownloadUrl(server, next)) {
                throw IllegalStateException("redirect_not_allowed")
            }
            current = next
        }
        throw IllegalStateException("redirect_not_allowed")
    }

    private fun isAllowedDownloadUrl(server: String, url: URL): Boolean {
        if (url.userInfo != null) return false
        val host = url.host?.trim('[', ']')?.lowercase().orEmpty()
        if (url.protocol == "https" && host in GITHUB_ASSET_HOSTS) return true
        return try {
            val base = URL(server)
            url.protocol == base.protocol && host == base.host?.trim('[', ']')?.lowercase().orEmpty() &&
                effectivePort(url) == effectivePort(base)
        } catch (_: Exception) {
            false
        }
    }

    private fun effectivePort(url: URL): Int =
        if (url.port != -1) url.port else if (url.protocol.equals("https", ignoreCase = true)) 443 else 80

    private fun isNewer(next: String, current: String): Boolean {
        val nextParts = Regex("\\d+").findAll(next).map { it.value.toInt() }.toList()
        val currentParts = Regex("\\d+").findAll(current).map { it.value.toInt() }.toList()
        for (index in 0 until maxOf(nextParts.size, currentParts.size)) {
            val nextPart = nextParts.getOrNull(index) ?: 0
            val currentPart = currentParts.getOrNull(index) ?: 0
            if (nextPart != currentPart) return nextPart > currentPart
        }
        return false
    }

    private fun emit(type: String, payload: JSONObject) {
        activity.runOnUiThread {
            (activity as? MainActivity)?.emitNativeEvent(type, payload.toString())
        }
    }

    private fun digest(file: File): String = file.inputStream().use { input ->
        val md = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(128 * 1024)
        while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            md.update(buffer, 0, count)
        }
        md.digest().toHex()
    }

    private fun ByteArray.toHex(): String = joinToString("") { "%02x".format(it.toInt() and 0xff) }

    companion object {
        private val GITHUB_ASSET_HOSTS = setOf(
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com"
        )

        fun hasInstallPermission(activity: Activity): Boolean =
            activity.packageManager.canRequestPackageInstalls()
    }
}
