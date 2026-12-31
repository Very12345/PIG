package ai.pig.mobile

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import kotlin.concurrent.thread

/**
 * BootCompletedReceiver — 系统开机完成后拉起 PIG 原生保活壳（ADR-0010 保活路线）。
 * 默认目录与 scripts/termux/setup-termux.sh 及 PigKeepAliveService 统一：
 *   项目根 /data/data/com.termux/files/home/pig（$HOME/pig）
 *   数据目录 /data/data/com.termux/files/home/pig-data（$HOME/pig-data）
 * 仅当用户在 MainActivity 连接菜单显式开启本地保活（pig_shell.keepalive_enabled = true，默认 false）时才拉起，
 * 避免未授权在开机后台自动发送 Termux RUN_COMMAND。
 * 开机后台启动失败（如厂商 FGS 启动限制）时在 goAsync 预算内有限重试；进入服务后再由服务健康监控持续退避重试后端。
 */
class BootCompletedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val prefs = context.getSharedPreferences("pig_shell", Context.MODE_PRIVATE)
        if (!prefs.getBoolean("keepalive_enabled", false)) return
        val dataDir = prefs.getString("termux_data_dir", TermuxCommandBridge.DEFAULT_DATA_DIR)
            ?: TermuxCommandBridge.DEFAULT_DATA_DIR
        val projectDir = prefs.getString("termux_project_dir", TermuxCommandBridge.DEFAULT_PROJECT_DIR)
            ?: TermuxCommandBridge.DEFAULT_PROJECT_DIR

        val pending = goAsync()
        thread(name = "pig-boot-receiver", isDaemon = false) {
            try {
                var started = false
                var lastError: String? = null
                for (attempt in 1..MAX_BOOT_START_ATTEMPTS) {
                    try {
                        PigKeepAliveService.start(context, dataDir, autoStartTermux = true, projectDir = projectDir)
                        started = true
                        break
                    } catch (e: RuntimeException) {
                        lastError = e.message ?: e.javaClass.simpleName
                        Log.w("BootCompletedReceiver", "KeepAlive start attempt $attempt failed: $lastError")
                        if (attempt < MAX_BOOT_START_ATTEMPTS) {
                            try { Thread.sleep(BOOT_RETRY_DELAY_MS) } catch (_: InterruptedException) { break }
                        }
                    }
                }
                if (!started) Log.e("BootCompletedReceiver", "PigKeepAliveService start failed after retries: $lastError")
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        private const val MAX_BOOT_START_ATTEMPTS = 3
        private const val BOOT_RETRY_DELAY_MS = 2_000L
    }
}
