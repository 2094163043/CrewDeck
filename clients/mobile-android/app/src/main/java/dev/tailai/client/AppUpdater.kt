package dev.tailai.client

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.math.BigInteger
import java.security.MessageDigest
import java.util.concurrent.Executors

/** 检查阶段只读取元数据；安装阶段才校验或流式下载 APK，校验通过后交给系统安装器。 */
class AppUpdater(private val activity: Activity) {
    private val executor = Executors.newSingleThreadExecutor()
    @Volatile private var downloading = false
    @Volatile private var latestMeta: JSONObject? = null
    @Volatile private var requestGeneration = 0L

    /** channel 缺省正式版；只有用户主动检查并选择测试版时才传 beta。 */
    fun check(currentVersion: String, serverOverride: String? = null, channel: String = "stable") {
        if (downloading) return
        val normalizedChannel = normalizeChannel(channel) ?: run {
            emit("shell-update", JSONObject().put("status", "invalid-metadata"))
            return
        }
        val generation = requestGeneration + 1
        requestGeneration = generation
        latestMeta = null
        emit("shell-update", JSONObject().put("status", "checking").put("channel", normalizedChannel))
        executor.execute {
            try {
                val server = ServerStore.normalizeUrl(serverOverride)
                    ?: ServerStore(activity).current().url
                val arch = Build.SUPPORTED_ABIS.firstOrNull() ?: "unknown"
                val endpoint = URL(
                    "$server/api/client/releases?platform=android" +
                        "&current_version=${Uri.encode(currentVersion)}&arch=${Uri.encode(arch)}" +
                        "&channel=$normalizedChannel"
                )
                val root = readMetadata(endpoint)
                if (generation != requestGeneration) return@execute
                val platform = root.optJSONObject("platforms")?.optJSONObject("android")
                val update = root.optJSONObject("update")
                val release = root.optJSONObject("release")
                val data = root.optJSONObject("data")
                val nodes = listOfNotNull(platform, update, release, data, root)

                // 版本、versionCode、URL、SHA-256、大小必须来自同一个 artifact。
                val artifact = selectArtifact(activity, nodes, arch, currentVersion)
                val version = text(listOfNotNull(artifact, platform, update, release, data, root),
                    "version", "latest_version", "version_name")
                if (version.isBlank()) {
                    emitInvalid(generation)
                    return@execute
                }
                val rawDownload = text(listOfNotNull(artifact, platform, update, release, data, root),
                    "download_url", "url", "remote_url", "updater_url")
                val sha = text(listOfNotNull(artifact, platform, update, release, data, root), "sha256")
                    .lowercase()
                if (rawDownload.isBlank() || !Regex("^[0-9a-f]{64}$").matches(sha)) {
                    emitInvalid(generation)
                    return@execute
                }
                val remoteCode = firstVersionCode(artifact)
                val newer = isNewer(version, currentVersion) || (remoteCode != null && remoteCode > currentVersionCode())
                if (!newer) {
                    emit(
                        "shell-update",
                        JSONObject().put("status", "up-to-date")
                            .put("available", false)
                            .put("has_update", false)
                            .put("version", version)
                            .put("channel", releaseChannel(artifact, nodes, normalizedChannel))
                    )
                    return@execute
                }
                val download = resolveDownloadUrl(server, rawDownload)
                val notes = text(listOfNotNull(artifact, platform, update, release, data, root), "notes")
                val notesLines = notesLines(artifact, platform, update, release, data, root, fallback = notes)
                val size = sizeOf(artifact)
                val metadataChannel = releaseChannel(artifact, nodes, normalizedChannel)
                val autoNotify = boolValue(artifact, nodes, "auto_notify", metadataChannel == "stable")
                val forceUpdate = boolValue(artifact, nodes, "force_update", false)
                val metadata = JSONObject()
                    .put("version", version)
                    .put("versionCode", remoteCode ?: -1)
                    .put("version_code", remoteCode ?: -1)
                    .put("url", download)
                    .put("sha256", sha)
                    .put("notes", notes)
                    .put("notes_lines", JSONArray(notesLines))
                    .put("size", size)
                    .put("channel", metadataChannel)
                    .put("auto_notify", autoNotify)
                    .put("force_update", forceUpdate)
                    .put("min_supported_version", text(nodes, "min_supported_version"))
                    .put("server", server)
                latestMeta = metadata
                val apk = apkFile(activity)
                val downloaded = apk.isFile && runCatching { digest(apk) == sha }.getOrDefault(false)
                emit(
                    "shell-update",
                    JSONObject(metadata.toString())
                        .put("status", "ready")
                        .put("available", true)
                        .put("has_update", true)
                        .put("latest_version", version)
                        .put("downloaded", downloaded)
                )
            } catch (error: Exception) {
                if (generation == requestGeneration) {
                    emit(
                        "shell-update",
                        JSONObject().put("status", "error")
                            .put("message", error.message?.take(200) ?: "network_error")
                    )
                }
            }
        }
    }

    /** 切换服务器或页面后丢弃旧检查结果。 */
    fun cancelCheck() {
        requestGeneration += 1
        latestMeta = null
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
                    onProgress = { downloaded, expectedTotal -> emitProgress(downloaded, expectedTotal) },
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
            if (connection.responseCode !in 200..299) throw IllegalStateException("http_${connection.responseCode}")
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

    private fun emitInvalid(generation: Long) {
        if (generation == requestGeneration) emit("shell-update", JSONObject().put("status", "invalid-metadata"))
    }

    private fun text(nodes: List<JSONObject>, vararg keys: String): String {
        for (node in nodes) {
            for (key in keys) {
                val value = node.optString(key)
                if (value.isNotBlank()) return value.trim()
            }
        }
        return ""
    }

    private fun artifactsOf(node: JSONObject?): List<JSONObject> {
        val result = ArrayList<JSONObject>()
        node?.optJSONArray("artifacts")?.let { array ->
            for (index in 0 until array.length()) array.optJSONObject(index)?.let { result.add(it) }
        }
        node?.optJSONObject("artifact")?.let { result.add(it) }
        return result
    }

    /** 先匹配可安装 APK，再按完整 SemVer/versionCode 选最优项，绝不跨 artifact 拼字段。 */
    private fun selectArtifact(activity: Activity, nodes: List<JSONObject>, arch: String, current: String): JSONObject? {
        val candidates = nodes.flatMap(::artifactsOf).filter { item ->
            val format = item.optString("format").lowercase()
            val itemArch = item.optString("arch").lowercase()
            val filename = item.optString("filename").lowercase()
            val url = item.optString("download_url").ifBlank { item.optString("url") }.lowercase()
            // 缺少版本、URL 或 SHA-256 的条目不得借用其他节点字段拼装。
            val complete = item.optString("version").isNotBlank() && url.isNotBlank() &&
                Regex("^[0-9a-f]{64}$").matches(item.optString("sha256").lowercase())
            complete && (format == "apk" || filename.endsWith(".apk") || url.contains(".apk")) &&
                (itemArch.isBlank() || itemArch == "universal" || itemArch == arch ||
                    (arch.startsWith("arm64") && itemArch == "aarch64") ||
                    (arch.startsWith("x86_64") && itemArch in setOf("x86_64", "amd64", "x64")))
        }
        return candidates.maxWithOrNull(compareBy<JSONObject> { item ->
            if (SemVersion.parse(item.optString("version")) != null) 1 else 0
        }.thenBy { item -> item.optLong("version_code", item.optLong("versionCode", 0L)) }
            .thenBy { item -> if (isNewer(item.optString("version"), current)) 1 else 0 })
    }

    private fun firstVersionCode(vararg nodes: JSONObject?): Long? {
        for (node in nodes) {
            val value = node?.optLong("version_code", node?.optLong("versionCode", -1L) ?: -1L) ?: -1L
            if (value > 0L) return value
        }
        return null
    }

    private fun currentVersionCode(): Long = try {
        val info = activity.packageManager.getPackageInfo(activity.packageName, 0)
        if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
    } catch (_: Exception) { 0L }

    private fun notesLines(vararg nodes: JSONObject?, fallback: String): List<String> {
        for (node in nodes) {
            val array = node?.optJSONArray("notes_lines") ?: continue
            val lines = ArrayList<String>()
            for (index in 0 until array.length()) lines.add(array.optString(index))
            if (lines.isNotEmpty()) return lines
        }
        return fallback.split('\n').filter { it.isNotBlank() }
    }

    private fun releaseChannel(artifact: JSONObject?, nodes: List<JSONObject>, fallback: String): String =
        normalizeChannel(text(listOfNotNull(artifact) + nodes, "channel")) ?: fallback

    private fun boolValue(artifact: JSONObject?, nodes: List<JSONObject>, key: String, fallback: Boolean): Boolean {
        val value = listOfNotNull(artifact) + nodes
        for (node in value) if (node.has(key) && node.opt(key) is Boolean) return node.optBoolean(key)
        return fallback
    }

    private fun sizeOf(artifact: JSONObject?): Long =
        artifact?.optLong("size", 0L)?.coerceAtLeast(0L) ?: 0L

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
            if (actualSha != expectedSha || downloaded == 0L) throw IllegalStateException("sha256_mismatch")
            if (finalFile.exists() && !finalFile.delete()) throw IllegalStateException("cannot_replace_apk")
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
            val next = try { URL(current, location) } catch (_: Exception) { throw IllegalStateException("redirect_not_allowed") }
            if (next.protocol != "https" || !isAllowedDownloadUrl(server, next)) throw IllegalStateException("redirect_not_allowed")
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

    /** 完整 SemVer 优先级比较；任一侧非法均不视为升级。 */
    private fun isNewer(next: String, current: String): Boolean {
        val nextVersion = SemVersion.parse(next) ?: return false
        val currentVersion = SemVersion.parse(current) ?: return false
        return nextVersion > currentVersion
    }

    private data class SemVersion(
        val core: List<Long>,
        val prerelease: List<String>
    ) : Comparable<SemVersion> {
        override fun compareTo(other: SemVersion): Int {
            for (index in 0 until 3) {
                val compared = core[index].compareTo(other.core[index])
                if (compared != 0) return compared
            }
            if (prerelease.isEmpty() && other.prerelease.isNotEmpty()) return 1
            if (prerelease.isNotEmpty() && other.prerelease.isEmpty()) return -1
            for (index in 0 until minOf(prerelease.size, other.prerelease.size)) {
                val left = prerelease[index]
                val right = other.prerelease[index]
                if (left == right) continue
                val leftNumeric = left.all { it in '0'..'9' }
                val rightNumeric = right.all { it in '0'..'9' }
                return when {
                    leftNumeric && rightNumeric -> BigInteger(left).compareTo(BigInteger(right))
                    leftNumeric -> -1
                    rightNumeric -> 1
                    else -> left.compareTo(right)
                }
            }
            return prerelease.size.compareTo(other.prerelease.size)
        }

        companion object {
            fun parse(raw: String): SemVersion? {
                val value = raw.trim().removePrefix("v")
                if (!Regex("^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$").matches(value)) return null
                val withoutBuild = value.substringBefore('+')
                val coreText = withoutBuild.substringBefore('-').split('.')
                if (coreText.any { part -> part.length > 1 && part.startsWith('0') }) return null
                val core = runCatching { coreText.map(String::toLong) }.getOrNull() ?: return null
                if (core.any { it < 0L }) return null
                val prerelease = if ('-' in withoutBuild) withoutBuild.substringAfter('-').split('.') else emptyList()
                if (prerelease.any { part -> part.isEmpty() || !Regex("^[0-9A-Za-z-]+$").matches(part) ||
                        (part.length > 1 && part.startsWith('0') && part.all { it in '0'..'9' }) }) return null
                return SemVersion(core, prerelease)
            }
        }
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

        fun normalizeChannel(channel: String?): String? = when (channel?.trim()?.lowercase()) {
            null, "", "stable" -> "stable"
            "beta" -> "beta"
            else -> null
        }

        fun hasInstallPermission(activity: Activity): Boolean =
            activity.packageManager.canRequestPackageInstalls()
    }
}
