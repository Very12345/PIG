package ai.pig.mobile

import android.app.Notification
import android.content.Context
import android.content.SharedPreferences
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import java.io.BufferedOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.ArrayDeque
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject

/**
 * NotificationBridgeService — 用户显式开启的只读系统通知监听桥（默认关闭）。
 * 隐私与最小权限约束：
 *  1. 双重门控：应用内 notif_bridge_enabled 默认 false 且包名白名单默认空（空列表绝不匹配任何 App，不支持通配符 '*'）；
 *  2. 只读取 Notification.EXTRA_TITLE 与 EXTRA_TEXT / EXTRA_BIG_TEXT，绝不遍历 extras 全量键，绝不读取 Action/RemoteInput/contentIntent，
 *     绝不取消通知、不执行按钮或自动回复；通知内容仅保存在进程内存环形缓冲区（最多 200 条），绝不写 SharedPreferences/文件/日志；
 *  3. 本地消费方（如 Termux Node）仅能通过 127.0.0.1:<port> 带 Bearer token 的只读 GET 接口拉取（常量时间比较），POST/其他方法一律 405；
 *  4. 代码层与离线 assembleDebug 可验证，真机授予“通知使用权”后的端到端链路仍需用户真机验收。
 */
class NotificationBridgeService : NotificationListenerService() {

    private data class NotifRecord(
        val pkg: String,
        val title: String,
        val text: String,
        val postTimeMs: Long,
        val receivedAtMs: Long,
        val keyHash: String
    )

    companion object {
        const val PREFS_NAME = "pig_shell"
        const val KEY_NOTIF_BRIDGE_ENABLED = "notif_bridge_enabled"
        const val KEY_NOTIF_ALLOWED_PACKAGES = "notif_bridge_allowed_packages"
        const val KEY_NOTIF_BRIDGE_TOKEN = "notif_bridge_token"
        const val KEY_NOTIF_BRIDGE_PORT = "notif_bridge_port"
        const val DEFAULT_PORT = 17897
        const val MAX_BUFFER_ITEMS = 200
        const val MAX_TITLE_CHARS = 200
        const val MAX_TEXT_CHARS = 1000
        private const val MAX_PACKAGES = 32

        private val PACKAGE_REGEX = Regex("^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z0-9_]+)+$")
        private val serverLock = Any()
        private val bufferLock = Any()
        private val ring = ArrayDeque<NotifRecord>()
        private var server: LoopbackNotifHttpServer? = null

        fun parseAllowedPackages(raw: String?): Set<String> {
            if (raw.isNullOrBlank()) return emptySet()
            val out = LinkedHashSet<String>()
            for (part in raw.split(",")) {
                val token = part.trim()
                if (PACKAGE_REGEX.matches(token)) out.add(token)
                if (out.size >= MAX_PACKAGES) break
            }
            return out
        }

        fun shouldCapture(
            packageName: String?,
            bridgeEnabled: Boolean,
            allowlist: Set<String>,
            ownPackageName: String?
        ): Boolean {
            if (!bridgeEnabled || packageName == null) return false
            if (packageName == ownPackageName) return false
            if (allowlist.isEmpty()) return false
            return allowlist.contains(packageName)
        }

        fun sanitizeText(raw: CharSequence?, maxLen: Int): String {
            if (raw == null || maxLen <= 0) return ""
            val sb = StringBuilder()
            for (ch in raw) {
                if (ch.code < 0x20 || ch.code == 0x7F) {
                    if (ch == '\n' || ch == ' ') sb.append(' ') else continue
                } else {
                    sb.append(ch)
                }
                if (sb.length >= maxLen) break
            }
            return sb.toString().trim().take(maxLen)
        }

        private fun sha16(input: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(StandardCharsets.UTF_8))
            val sb = StringBuilder(16)
            for (i in 0 until 8) sb.append(String.format("%02x", digest[i].toInt() and 0xFF))
            return sb.toString()
        }

        private fun getOrCreateToken(prefs: SharedPreferences): String {
            val existing = prefs.getString(KEY_NOTIF_BRIDGE_TOKEN, "") ?: ""
            if (existing.length >= 32) return existing
            val bytes = ByteArray(24)
            SecureRandom().nextBytes(bytes)
            val sb = StringBuilder(48)
            for (b in bytes) sb.append(String.format("%02x", b.toInt() and 0xFF))
            val token = sb.toString()
            prefs.edit().putString(KEY_NOTIF_BRIDGE_TOKEN, token).apply()
            return token
        }

        private fun isLoopbackRemote(addr: InetAddress): Boolean {
            return addr.isLoopbackAddress || addr.hostAddress == "127.0.0.1"
        }

        fun isBridgeEnabled(context: Context): Boolean {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            return prefs.getBoolean(KEY_NOTIF_BRIDGE_ENABLED, false) && parseAllowedPackages(prefs.getString(KEY_NOTIF_ALLOWED_PACKAGES, "")).isNotEmpty()
        }

        fun ensureServerStarted(context: Context): Boolean {
            if (!isBridgeEnabled(context)) {
                stopServer()
                return false
            }
            synchronized(serverLock) {
                if (server != null) return true
                val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val port = prefs.getInt(KEY_NOTIF_BRIDGE_PORT, DEFAULT_PORT).let { if (it in 1..65535) it else DEFAULT_PORT }
                val srv = LoopbackNotifHttpServer(port, { getOrCreateToken(prefs) }, { parseAllowedPackages(prefs.getString(KEY_NOTIF_ALLOWED_PACKAGES, "")) }, ::readSnapshot)
                return try {
                    srv.start()
                    server = srv
                    true
                } catch (_: Exception) {
                    try { srv.stop() } catch (_: Exception) {}
                    false
                }
            }
        }

        fun stopServer() {
            synchronized(serverLock) {
                try { server?.stop() } catch (_: Exception) {}
                server = null
            }
            clearBuffer()
        }

        private fun clearBuffer() {
            synchronized(bufferLock) { ring.clear() }
        }

        private fun readSnapshot(limit: Int, pkgFilter: String?): List<Map<String, Any?>> {
            synchronized(bufferLock) {
                val all = ring.toList()
                val filtered = if (pkgFilter != null) all.filter { it.pkg == pkgFilter } else all
                val tail = filtered.takeLast(limit.coerceIn(1, MAX_BUFFER_ITEMS))
                return tail.map {
                    mapOf<String, Any?>(
                        "package" to it.pkg,
                        "title" to it.title,
                        "text" to it.text,
                        "postTimeMs" to it.postTimeMs,
                        "receivedAtMs" to it.receivedAtMs,
                        "keyHash" to it.keyHash
                    )
                }
            }
        }
    }

    private fun prefs() = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun onCreate() {
        super.onCreate()
        applyBridgeState()
    }

    override fun onStartCommand(intent: android.content.Intent?, flags: Int, startId: Int): Int {
        applyBridgeState()
        return START_NOT_STICKY
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        applyBridgeState()
    }

    override fun onListenerDisconnected() {
        stopServer()
        super.onListenerDisconnected()
    }

    override fun onDestroy() {
        stopServer()
        super.onDestroy()
    }

    private fun applyBridgeState() {
        if (isBridgeEnabled(this)) ensureServerStarted(applicationContext) else stopServer()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification) {
        val sp = prefs()
        val enabled = sp.getBoolean(KEY_NOTIF_BRIDGE_ENABLED, false)
        val allow = parseAllowedPackages(sp.getString(KEY_NOTIF_ALLOWED_PACKAGES, ""))
        val pkg = sbn.packageName
        if (!shouldCapture(pkg, enabled, allow, packageName)) return

        val extras = sbn.notification?.extras ?: return
        val title = sanitizeText(extras.getCharSequence(Notification.EXTRA_TITLE), MAX_TITLE_CHARS)
        val textRaw = extras.getCharSequence(Notification.EXTRA_TEXT) ?: extras.getCharSequence(Notification.EXTRA_BIG_TEXT)
        val text = sanitizeText(textRaw, MAX_TEXT_CHARS)
        if (title.isEmpty() && text.isEmpty()) return

        val rec = NotifRecord(
            pkg = pkg,
            title = title,
            text = text,
            postTimeMs = sbn.postTime,
            receivedAtMs = System.currentTimeMillis(),
            keyHash = sha16(sbn.key ?: "$pkg:${sbn.postTime}")
        )
        synchronized(bufferLock) {
            while (ring.size >= MAX_BUFFER_ITEMS) ring.removeFirst()
            ring.addLast(rec)
        }
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification) {
        val kh = sha16(sbn.key ?: "${sbn.packageName}:${sbn.postTime}")
        synchronized(bufferLock) {
            val it = ring.iterator()
            while (it.hasNext()) {
                if (it.next().keyHash == kh) it.remove()
            }
        }
    }

    private class LoopbackNotifHttpServer(
        private val port: Int,
        private val tokenProvider: () -> String,
        private val allowlistProvider: () -> Set<String>,
        private val snapshotProvider: (Int, String?) -> List<Map<String, Any?>>
    ) {
        private val running = AtomicBoolean(false)
        private var serverSocket: ServerSocket? = null

        fun start() {
            if (!running.getAndSet(true)) {
                val ss = ServerSocket(port, 16, InetAddress.getByName("127.0.0.1"))
                serverSocket = ss
                thread(name = "pig-notif-bridge-accept", isDaemon = true) {
                    while (running.get()) {
                        try {
                            val socket = ss.accept()
                            thread(name = "pig-notif-bridge-req", isDaemon = true) { handleClient(socket) }
                        } catch (_: Exception) {
                            if (!running.get()) break
                        }
                    }
                }
            }
        }

        fun stop() {
            running.set(false)
            try { serverSocket?.close() } catch (_: Exception) {}
            serverSocket = null
        }

        private fun readHeaders(input: InputStream): String {
            val out = java.io.ByteArrayOutputStream()
            var state = 0
            while (out.size() < 16 * 1024) {
                val b = input.read()
                if (b == -1) break
                out.write(b)
                state = when {
                    state == 0 && b == 13 -> 1
                    state == 1 && b == 10 -> 2
                    state == 2 && b == 13 -> 3
                    state == 3 && b == 10 -> 4
                    else -> 0
                }
                if (state == 4) break
            }
            return out.toString(Charsets.ISO_8859_1.name())
        }

        private fun handleClient(socket: Socket) {
            socket.use { s ->
                try {
                    s.soTimeout = 10_000
                    if (!isLoopbackRemote(s.inetAddress)) {
                        writeResponse(s, 403, "{\"ok\":false,\"error\":\"non_loopback_forbidden\"}")
                        return
                    }
                    val lines = readHeaders(s.getInputStream()).split("\r\n")
                    val reqLine = lines.firstOrNull()?.split(" ") ?: emptyList()
                    val method = reqLine.getOrNull(0) ?: ""
                    val rawTarget = reqLine.getOrNull(1) ?: ""

                    var authHeader = ""
                    for (line in lines.drop(1)) {
                        val idx = line.indexOf(':')
                        if (idx <= 0) continue
                        if (line.substring(0, idx).trim().lowercase() == "authorization") authHeader = line.substring(idx + 1).trim()
                    }
                    val expected = "Bearer ${tokenProvider()}".toByteArray(StandardCharsets.UTF_8)
                    if (!MessageDigest.isEqual(authHeader.toByteArray(StandardCharsets.UTF_8), expected)) {
                        writeResponse(s, 401, "{\"ok\":false,\"error\":\"unauthorized\"}")
                        return
                    }

                    if (method != "GET") {
                        writeResponse(s, 405, "{\"ok\":false,\"error\":\"method_not_allowed\"}")
                        return
                    }

                    val pathOnly = rawTarget.substringBefore("?")
                    when (pathOnly) {
                        "/health" -> {
                            val allowCount = readAllowlistCount()
                            val bufferedCount = snapshotProvider(MAX_BUFFER_ITEMS, null).size
                            writeResponse(s, 200, "{\"ok\":true,\"enabled\":true,\"allowlistCount\":$allowCount,\"buffered\":$bufferedCount}")
                        }
                        "/v1/notifications" -> {
                            val query = parseQuery(rawTarget.substringAfter("?", ""))
                            val pkgParam = query["package"]
                            val contextAllow = allowlistProvider()
                            if (pkgParam != null && !contextAllow.contains(pkgParam)) {
                                writeResponse(s, 403, "{\"ok\":false,\"error\":\"package_not_in_allowlist\"}")
                                return
                            }
                            val limit = (query["limit"]?.toIntOrNull() ?: 50).coerceIn(1, MAX_BUFFER_ITEMS)
                            val items = snapshotProvider(limit, pkgParam)
                            val arr = JSONArray()
                            for (it in items) {
                                arr.put(
                                    JSONObject()
                                        .put("package", it["package"])
                                        .put("title", it["title"])
                                        .put("text", it["text"])
                                        .put("postTimeMs", (it["postTimeMs"] as Long))
                                        .put("receivedAtMs", (it["receivedAtMs"] as Long))
                                        .put("keyHash", it["keyHash"])
                                )
                            }
                            val root = JSONObject().put("ok", true).put("items", arr)
                            writeResponse(s, 200, root.toString())
                        }
                        else -> writeResponse(s, 404, "{\"ok\":false,\"error\":\"not_found\"}")
                    }
                } catch (_: Exception) {
                    try { writeResponse(s, 500, "{\"ok\":false,\"error\":\"internal_error\"}") } catch (_: Exception) {}
                }
            }
        }

        private fun readAllowlistSet(): Set<String> = allowlistProvider()

        private fun readAllowlistCount(): Int = readAllowlistSet().size

        private fun parseQuery(raw: String): Map<String, String> {
            val out = HashMap<String, String>()
            if (raw.isBlank()) return out
            for (part in raw.split("&")) {
                if (part.isEmpty()) continue
                val idx = part.indexOf("=")
                val k = if (idx >= 0) part.substring(0, idx) else part
                val v = if (idx >= 0) part.substring(idx + 1) else ""
                try {
                    out[URLDecoder.decode(k, "UTF-8")] = URLDecoder.decode(v, "UTF-8")
                } catch (_: Exception) { /* skip malformed query pair */ }
            }
            return out
        }

        private fun writeResponse(socket: Socket, status: Int, body: String) {
            val payload = body.toByteArray(StandardCharsets.UTF_8)
            val reason = when (status) {
                200 -> "OK"
                401 -> "Unauthorized"
                403 -> "Forbidden"
                404 -> "Not Found"
                405 -> "Method Not Allowed"
                else -> "Error"
            }
            val out = BufferedOutputStream(socket.getOutputStream())
            val header = "HTTP/1.1 $status $reason\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${payload.size}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
            out.write(header.toByteArray(StandardCharsets.ISO_8859_1))
            out.write(payload)
            out.flush()
        }
    }
}
