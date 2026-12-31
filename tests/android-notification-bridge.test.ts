import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const KT_DIR = path.join(ROOT, 'platforms/android/app/src/main/java/ai/pig/mobile');

function readKt(name: string): string {
  return fs.readFileSync(path.join(KT_DIR, name), 'utf8');
}

function sliceFun(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, `missing function ${signature}`).toBeGreaterThanOrEqual(0);
  const rest = src.slice(start + signature.length);
  const next = rest.search(/\n    (private fun |override fun |fun |inner class |companion object )/);
  return next >= 0 ? src.slice(start, start + signature.length + next) : src.slice(start);
}

describe('F-31 Android NotificationListenerService read-only bridge (native code + build verified; device E2E open)', () => {
  it('AndroidManifest declares service protected by system-only BIND_NOTIFICATION_LISTENER_SERVICE without requesting signature permission', () => {
    const manifest = fs.readFileSync(path.join(ROOT, 'platforms/android/app/src/main/AndroidManifest.xml'), 'utf8');
    const appIdx = manifest.indexOf('<application');
    const usesPermSection = manifest.slice(0, appIdx);
    expect(usesPermSection).not.toContain('android.permission.BIND_NOTIFICATION_LISTENER_SERVICE');

    const svcIdx = manifest.indexOf('android:name=".NotificationBridgeService"');
    expect(svcIdx).toBeGreaterThan(0);
    const block = manifest.slice(manifest.lastIndexOf('<service', svcIdx), manifest.indexOf('</service>', svcIdx) + '</service>'.length);
    expect(block).toContain('android:permission="android.permission.BIND_NOTIFICATION_LISTENER_SERVICE"');
    expect(block).toContain('android:exported="true"');
    expect(block).toContain('android.service.notification.NotificationListenerService');
  });

  it('NotificationBridgeService enforces opt-in default false, strict non-empty package allowlist, field minimization and volatile-only ring buffer', () => {
    const src = readKt('NotificationBridgeService.kt');
    expect(src).toContain('class NotificationBridgeService : NotificationListenerService()');
    expect(src).toContain('const val KEY_NOTIF_BRIDGE_ENABLED = "notif_bridge_enabled"');
    expect(src).toContain('KEY_NOTIF_ALLOWED_PACKAGES = "notif_bridge_allowed_packages"');

    const enabledFn = sliceFun(src, 'fun isBridgeEnabled(');
    expect(enabledFn).toContain('getBoolean(KEY_NOTIF_BRIDGE_ENABLED, false)');
    expect(enabledFn).toContain('parseAllowedPackages');

    const shouldCaptureFn = sliceFun(src, 'fun shouldCapture(');
    expect(shouldCaptureFn).toContain('if (!bridgeEnabled || packageName == null) return false');
    expect(shouldCaptureFn).toContain('if (packageName == ownPackageName) return false');
    expect(shouldCaptureFn).toContain('if (allowlist.isEmpty()) return false');
    expect(shouldCaptureFn).toContain('return allowlist.contains(packageName)');
    expect(shouldCaptureFn).not.toContain('"*"');

    const parseFn = sliceFun(src, 'fun parseAllowedPackages(');
    expect(parseFn).toContain('PACKAGE_REGEX.matches(token)');
    expect(parseFn).toContain('return emptySet()');

    // Field minimization checked on code with KDoc/line comments stripped (comments may name forbidden APIs)
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).toContain('Notification.EXTRA_TITLE');
    expect(code).toContain('Notification.EXTRA_TEXT');
    expect(code).not.toContain('extras.keySet()');
    expect(code).not.toContain('RemoteInput');
    expect(code).not.toContain('Notification.Action');
    expect(code).not.toContain('contentIntent');
    expect(code).not.toContain('PendingIntent');
    expect(code).not.toContain('cancelNotification(');
    expect(code).not.toContain('snooze(');

    // Notification content never persisted to SharedPreferences or logged: only putString is token storage
    expect(code).not.toContain('import android.util.Log');
    const putStringOccurrences = code.split('.putString(').length - 1;
    expect(putStringOccurrences).toBe(1);
    expect(code).toContain('prefs.edit().putString(KEY_NOTIF_BRIDGE_TOKEN, token)');

    // Bounded volatile ring buffer and cleanup on revoke/removal/close
    expect(src).toContain('MAX_BUFFER_ITEMS = 200');
    expect(src).toContain('while (ring.size >= MAX_BUFFER_ITEMS) ring.removeFirst()');
    expect(src).toContain('override fun onNotificationRemoved');
    expect(src).toContain('it.remove()');
    expect(src).toContain('ring.clear()');
  });

  it('loopback HTTP endpoint binds 127.0.0.1 only, constant-time Bearer auth, GET-only read with package allowlist enforcement', () => {
    const src = readKt('NotificationBridgeService.kt');
    expect(src).toContain('ServerSocket(port, 16, InetAddress.getByName("127.0.0.1"))');
    expect(src).toContain('if (!isLoopbackRemote(s.inetAddress))');
    expect(src).toContain('MessageDigest.isEqual(');
    expect(src).toContain('if (method != "GET")');
    expect(src).toContain('method_not_allowed');
    expect(src).toContain('"/v1/notifications"');
    expect(src).toContain('package_not_in_allowlist');
    expect(src).toContain('org.json.JSONObject');
    expect(src).toContain('SecureRandom()');
    // Loopback server only started when bridge isBridgeEnabled (enabled + non-empty allowlist)
    const ensureFn = sliceFun(src, 'fun ensureServerStarted(');
    expect(ensureFn).toContain('if (!isBridgeEnabled(context))');
    expect(ensureFn.indexOf('if (!isBridgeEnabled(context))')).toBeLessThan(ensureFn.indexOf('srv.start()'));
  });

  it('MainActivity exposes explicit menu toggle with mandatory allowlist dialog before enabling and opens system listener settings', () => {
    const main = readKt('MainActivity.kt');
    const menuFn = sliceFun(main, 'private fun showConnectionMenu()');
    expect(menuFn).toContain('开启通知只读桥（配白名单与系统授权）');
    expect(menuFn).toContain('4 -> toggleNotificationBridge()');

    const toggleFn = sliceFun(main, 'private fun toggleNotificationBridge()');
    expect(toggleFn).toContain('putBoolean(NotificationBridgeService.KEY_NOTIF_BRIDGE_ENABLED, false)');
    expect(toggleFn).toContain('NotificationBridgeService.stopServer()');
    const allowGuardIdx = toggleFn.indexOf('if (allow.isEmpty())');
    const persistTrueIdx = toggleFn.indexOf('putBoolean(NotificationBridgeService.KEY_NOTIF_BRIDGE_ENABLED, true)');
    expect(allowGuardIdx).toBeGreaterThan(0);
    expect(persistTrueIdx).toBeGreaterThan(allowGuardIdx);
    expect(toggleFn).toContain('Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS');
  });

  it('README and CONTRIBUTING honestly mark native notification bridge code built but real-device notification access / WeChat E2E unverified', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const contrib = fs.readFileSync(path.join(ROOT, 'CONTRIBUTING.md'), 'utf8');

    expect(readme).not.toContain('`NotificationListenerService` 原生通知监听桥尚未接通');
    expect(readme).toContain('NotificationBridgeService');
    expect(readme).toContain('尚未在真机');
    expect(contrib).toContain('F-31');
    expect(contrib).toContain('assembleDebug');
  });
});
