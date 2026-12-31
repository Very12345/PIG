package ai.pig.mobile

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import kotlin.concurrent.thread

/**
 * MainActivity — PIG 手机 App 容器。
 * 只呈现一套手机界面（/mobile/），不再有原生底栏 + 网页底栏两层菜单；
 * 不再向用户显示 IP、端口号或内部节点 ID；启动即自动并行寻找 USB / Tailscale / Wi-Fi 通道连接。
 */
class MainActivity : Activity() {

    companion object {
        const val PREF_NAME = "pig_mobile_prefs"
        const val KEY_RUNTIME_PORT = "runtime_port"
        const val KEY_BASE_URL = "base_url"
        const val KEY_OVERLAY_ENABLED = "overlay_pet_enabled"
        const val SHELL_PREF_NAME = "pig_shell"
        const val KEY_KEEPALIVE_ENABLED = "keepalive_enabled"
        const val DEFAULT_PORT = 17890
        const val DEFAULT_TAILSCALE_URL = "http://100.64.0.10:17890"
        const val REQ_FILE_CHOOSER = 4101
        const val REQ_RUNTIME_PERMS = 4102
        const val REQ_WEBRTC_PERMS = 4103
    }

    private lateinit var webView: WebView
    private var loadedBaseUrl = ""
    private var currentMobileTab = ""
    private var overlayBtn: Button? = null
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingWebPermission: PermissionRequest? = null

    inner class NativeBridge {
        @JavascriptInterface
        fun reconnect() {
            runOnUiThread { reconnectAuto() }
        }
        @JavascriptInterface
        fun toggleOverlayPet() {
            runOnUiThread { toggleOverlayPet() }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applyBaseUrlExtra(intent)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#F6F9FE"))
        }

        // Minimal clean header: brand name on left, floating pig toggle + connection menu on right (no URL/status clutter)
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(28, 16, 20, 12)
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#F6F9FE"))
        }
        val title = TextView(this).apply {
            text = "PIG 猪伙伴"
            textSize = 18f
            setTextColor(Color.parseColor("#3D317A"))
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val overlayToggle = Button(this).apply {
            text = if (FloatingPetService.isRunning) "关闭悬浮猪" else "悬浮小猪"
            textSize = 12f
            setOnClickListener { toggleOverlayPet() }
        }
        overlayBtn = overlayToggle
        val connBtn = Button(this).apply {
            text = "连接"
            textSize = 12f
            setOnClickListener { showConnectionMenu() }
        }
        header.addView(title)
        header.addView(overlayToggle)
        header.addView(connBtn)
        root.addView(header)

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.builtInZoomControls = false
            settings.displayZoomControls = false
            settings.useWideViewPort = false
            settings.loadWithOverviewMode = false
            addJavascriptInterface(NativeBridge(), "PigNativeBridge")
            webViewClient = object : WebViewClient() {
                @Deprecated("Deprecated in Java")
                override fun onReceivedError(view: WebView?, errorCode: Int, description: String?, failingUrl: String?) {
                    super.onReceivedError(view, errorCode, description, failingUrl)
                    if (failingUrl != null && view != null && failingUrl == view.url) {
                        view.postDelayed({ reconnectAuto() }, 1200)
                    }
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(webView: WebView?, callback: ValueCallback<Array<Uri>>?, fileParams: FileChooserParams?): Boolean {
                    filePathCallback?.onReceiveValue(null)
                    filePathCallback = callback
                    val accept = fileParams?.acceptTypes?.firstOrNull { it.isNotBlank() } ?: "*/*"
                    val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = if (accept.startsWith("image/") || accept.startsWith("audio/")) accept else "*/*"
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                    return try {
                        startActivityForResult(Intent.createChooser(intent, "选择图片或文件"), REQ_FILE_CHOOSER)
                        true
                    } catch (e: ActivityNotFoundException) {
                        filePathCallback = null
                        false
                    }
                }

                override fun onPermissionRequest(request: PermissionRequest) {
                    if (!isTrustedWebOrigin(request.origin.toString())) {
                        request.deny()
                        return
                    }
                    val wanted = mutableListOf<String>()
                    if (request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) wanted.add("RECORD_AUDIO")
                    if (request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) wanted.add("CAMERA")
                    val granted = wanted.all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
                    if (granted) {
                        val toGrant = request.resources.filter { it == PermissionRequest.RESOURCE_AUDIO_CAPTURE || it == PermissionRequest.RESOURCE_VIDEO_CAPTURE }
                        request.grant(toGrant.toTypedArray())
                    } else {
                        pendingWebPermission?.deny()
                        pendingWebPermission = request
                        try { requestPermissions(wanted.toTypedArray(), REQ_WEBRTC_PERMS) } catch (_: Exception) { request.deny(); pendingWebPermission = null }
                    }
                }
            }
        }
        root.addView(webView, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        setContentView(root)
        // Show page immediately on last-known/cached fastest endpoint, while parallel probing refines it in background
        activeBaseUrl = NodeEndpoint.resolveBaseUrl(this, forceRefresh = false)
        webView.loadUrl(activeBaseUrl + "/mobile/")
        loadedBaseUrl = activeBaseUrl
        thread {
            val best = NodeEndpoint.resolveBaseUrl(this, forceRefresh = true)
            runOnUiThread {
                activeBaseUrl = best
                if (loadedBaseUrl != best) {
                    loadedBaseUrl = best
                    webView.loadUrl("$best/mobile/")
                }
            }
        }
        requestStartupPermissions()
        ensureOverlayPetAutoStart()
        ensureKeepAliveServiceAutoStart()
    }

    private fun requestStartupPermissions() {
        val toAsk = mutableListOf<String>()
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) toAsk.add(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) toAsk.add(Manifest.permission.POST_NOTIFICATIONS)
        if (toAsk.isNotEmpty()) try { requestPermissions(toAsk.toTypedArray(), REQ_RUNTIME_PERMS) } catch (_: Exception) {}
    }

    private fun startForegroundServiceCompat(intent: Intent) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(intent) else startService(intent)
        } catch (_: Exception) {
            try { startService(intent) } catch (_: Exception) {}
        }
    }

    private fun ensureOverlayPetAutoStart() {
        val enabled = getSharedPreferences(PREF_NAME, MODE_PRIVATE).getBoolean(KEY_OVERLAY_ENABLED, true)
        if (!enabled || FloatingPetService.isRunning || !Settings.canDrawOverlays(this)) return
        startForegroundServiceCompat(Intent(this, FloatingPetService::class.java))
    }

    private fun shellPrefs() = getSharedPreferences(SHELL_PREF_NAME, MODE_PRIVATE)

    private fun isKeepAliveEnabled(): Boolean =
        shellPrefs().getBoolean(KEY_KEEPALIVE_ENABLED, false)

    private fun startKeepAliveServiceNow(): Boolean {
        val sp = shellPrefs()
        val dataDir = sp.getString("termux_data_dir", TermuxCommandBridge.DEFAULT_DATA_DIR)
            ?: TermuxCommandBridge.DEFAULT_DATA_DIR
        val projectDir = sp.getString("termux_project_dir", TermuxCommandBridge.DEFAULT_PROJECT_DIR)
            ?: TermuxCommandBridge.DEFAULT_PROJECT_DIR
        return try {
            PigKeepAliveService.start(this, dataDir = dataDir, autoStartTermux = true, projectDir = projectDir)
            true
        } catch (e: Exception) {
            Toast.makeText(this, "保活服务启动失败：${e.javaClass.simpleName}", Toast.LENGTH_LONG).show()
            false
        }
    }

    private fun ensureKeepAliveServiceAutoStart() {
        if (!isKeepAliveEnabled()) return
        startKeepAliveServiceNow()
    }

    private fun toggleKeepAliveService() {
        if (isKeepAliveEnabled()) {
            shellPrefs().edit().putBoolean(KEY_KEEPALIVE_ENABLED, false).apply()
            stopService(Intent(this, PigKeepAliveService::class.java))
            Toast.makeText(this, "已关闭本地保活与 Termux 自动拉起", Toast.LENGTH_SHORT).show()
        } else {
            if (startKeepAliveServiceNow()) {
                shellPrefs().edit().putBoolean(KEY_KEEPALIVE_ENABLED, true).apply()
                Toast.makeText(this, "已开启本地保活：后台探测并按需拉起 Termux 后端（开机自启同步生效）", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun isTrustedWebOrigin(origin: String): Boolean {
        try {
            val o = Uri.parse(origin)
            val b = Uri.parse(loadedBaseUrl.ifBlank { activeBaseUrl })
            if (o.host.equals(b.host, ignoreCase = true) && o.port == b.port) return true
            return o.host == "127.0.0.1" || o.host == "localhost"
        } catch (_: Exception) { return false }
    }

    private var activeBaseUrl: String = "http://127.0.0.1:17890"

    private fun isSafeIntentBaseUrl(raw: String): Boolean {
        try {
            val u = Uri.parse(raw)
            if (u.scheme != "http" && u.scheme != "https") return false
            val h = (u.host ?: "").lowercase()
            return h == "localhost" || h == "127.0.0.1" || h == "::1"
                || h.startsWith("192.168.") || h.startsWith("10.")
                || (h.startsWith("172.") && (h.substringAfter("172.").substringBefore(".").toIntOrNull() ?: 0) in 16..31)
                || (h.startsWith("100.") && (h.substringAfter("100.").substringBefore(".").toIntOrNull() ?: -1) in 64..127)
                || h.endsWith(".ts.net")
        } catch (_: Exception) { return false }
    }

    private fun applyBaseUrlExtra(intent: Intent?) {
        val extra = intent?.getStringExtra("base_url") ?: return
        val ed = getSharedPreferences(PREF_NAME, MODE_PRIVATE).edit()
        if (extra.equals("auto", ignoreCase = true) || extra.isBlank()) {
            ed.remove(KEY_BASE_URL)
        } else {
            val clean = extra.trim().removeSuffix("/")
            if (isSafeIntentBaseUrl(clean)) ed.putString(KEY_BASE_URL, clean)
            else Toast.makeText(this, "已忽略不可信的外部地址参数", Toast.LENGTH_SHORT).show()
        }
        ed.apply()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        applyBaseUrlExtra(intent)
        reconnectAuto()
    }

    private fun reconnectAuto() {
        Toast.makeText(this, "正在自动寻找电脑小猪…", Toast.LENGTH_SHORT).show()
        thread {
            val best = NodeEndpoint.resolveBaseUrl(this, forceRefresh = true)
            runOnUiThread {
                activeBaseUrl = best
                loadedBaseUrl = best
                webView.loadUrl("$best/mobile/")
            }
        }
    }

    private fun showConnectionMenu() {
        val items = arrayOf(
            "自动重新连接电脑",
            "输入配对码连接电脑",
            "高级：手动指定地址",
            if (isKeepAliveEnabled()) "关闭本地保活与 Termux 自动拉起" else "开启本地保活与 Termux 自动拉起",
            if (NotificationBridgeService.isBridgeEnabled(this)) "关闭通知只读桥" else "开启通知只读桥（配白名单与系统授权）"
        )
        AlertDialog.Builder(this)
            .setTitle("连接电脑小猪")
            .setItems(items) { _, which ->
                when (which) {
                    0 -> reconnectAuto()
                    1 -> webView.evaluateJavascript("if (window.__pigOpenPair) window.__pigOpenPair();", null)
                    2 -> showManualBaseDialog()
                    3 -> toggleKeepAliveService()
                    4 -> toggleNotificationBridge()
                }
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun toggleNotificationBridge() {
        if (NotificationBridgeService.isBridgeEnabled(this)) {
            shellPrefs().edit().putBoolean(NotificationBridgeService.KEY_NOTIF_BRIDGE_ENABLED, false).apply()
            NotificationBridgeService.stopServer()
            Toast.makeText(this, "已关闭通知只读桥并清空内存缓存", Toast.LENGTH_SHORT).show()
            return
        }
        val input = EditText(this).apply {
            setText(shellPrefs().getString(NotificationBridgeService.KEY_NOTIF_ALLOWED_PACKAGES, "") ?: "")
            hint = "如 com.tencent.mm（多个用英文逗号分隔，不支持 *）"
        }
        AlertDialog.Builder(this)
            .setTitle("允许读取哪些应用的通知？（必填包名白名单）")
            .setView(input)
            .setPositiveButton("确认并开启") { _, _ ->
                val allow = NotificationBridgeService.parseAllowedPackages(input.text.toString())
                if (allow.isEmpty()) {
                    Toast.makeText(this, "白名单无效：至少填写一个合法包名，不支持通配符", Toast.LENGTH_LONG).show()
                    return@setPositiveButton
                }
                shellPrefs().edit()
                    .putString(NotificationBridgeService.KEY_NOTIF_ALLOWED_PACKAGES, allow.sorted().joinToString(","))
                    .putBoolean(NotificationBridgeService.KEY_NOTIF_BRIDGE_ENABLED, true)
                    .apply()
                NotificationBridgeService.ensureServerStarted(applicationContext)
                try {
                    startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
                } catch (_: Exception) {
                    Toast.makeText(this, "请在系统设置中为本应用开启“通知使用权”，通知桥才会收到回调", Toast.LENGTH_LONG).show()
                }
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun showManualBaseDialog() {
        val input = EditText(this).apply {
            setText(getSharedPreferences(PREF_NAME, MODE_PRIVATE).getString(KEY_BASE_URL, "") ?: "")
            hint = "留空则自动寻找电脑"
        }
        AlertDialog.Builder(this)
            .setTitle("手动指定连接地址（一般不需要）")
            .setView(input)
            .setPositiveButton("保存") { _, _ ->
                val v = input.text.toString().trim().removeSuffix("/")
                getSharedPreferences(PREF_NAME, MODE_PRIVATE).edit().apply {
                    if (v.isBlank()) remove(KEY_BASE_URL) else putString(KEY_BASE_URL, v)
                }.apply()
                reconnectAuto()
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun toggleOverlayPet() {
        val prefs = getSharedPreferences(PREF_NAME, MODE_PRIVATE)
        if (FloatingPetService.isRunning) {
            stopService(Intent(this, FloatingPetService::class.java))
            prefs.edit().putBoolean(KEY_OVERLAY_ENABLED, false).apply()
            overlayBtn?.text = "悬浮小猪"
            return
        }
        if (!Settings.canDrawOverlays(this)) {
            Toast.makeText(this, "请允许“显示在其他应用上层”权限，返回后自动开启悬浮小猪", Toast.LENGTH_LONG).show()
            startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
            return
        }
        prefs.edit().putBoolean(KEY_OVERLAY_ENABLED, true).apply()
        startForegroundServiceCompat(Intent(this, FloatingPetService::class.java))
        overlayBtn?.text = "关闭悬浮猪"
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_FILE_CHOOSER) {
            val cb = filePathCallback
            filePathCallback = null
            if (cb != null) {
                val uris = mutableListOf<Uri>()
                if (resultCode == Activity.RESULT_OK && data != null) {
                    val clip = data.clipData
                    if (clip != null) for (i in 0 until clip.itemCount) uris.add(clip.getItemAt(i).uri)
                    else data.data?.let { uris.add(it) }
                }
                cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
            }
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_WEBRTC_PERMS) {
            val req = pendingWebPermission
            pendingWebPermission = null
            if (req != null) {
                val audioOk = grantResults.indices.any { permissions[it] == Manifest.permission.RECORD_AUDIO && grantResults[it] == PackageManager.PERMISSION_GRANTED }
                val granted = mutableListOf<String>()
                if (req.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE) && audioOk) granted.add(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                if (granted.isNotEmpty()) req.grant(granted.toTypedArray()) else req.deny()
            }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
    }

    override fun onResume() {
        super.onResume()
        ensureOverlayPetAutoStart()
        ensureKeepAliveServiceAutoStart()
        overlayBtn?.text = if (FloatingPetService.isRunning) "关闭悬浮猪" else "悬浮小猪"
    }

    override fun onDestroy() {
        try { webView.destroy() } catch (_: Exception) {}
        super.onDestroy()
    }
}
