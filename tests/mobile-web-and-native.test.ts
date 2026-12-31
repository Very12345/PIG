import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '@pig/runtime';

async function getFreeTcpPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(p));
    });
  });
}

let rt: NodeRuntime | undefined;
let cliChild: any;
const dirs: string[] = [];
afterEach(async () => {
  if (cliChild && cliChild.exitCode === null) {
    cliChild.kill('SIGTERM');
    await new Promise<void>(r => {
      const t = setTimeout(() => { try { cliChild.kill('SIGKILL'); } catch { /* ignore */ } r(); }, 5000);
      cliChild.on('exit', () => { clearTimeout(t); r(); });
    });
    cliChild = undefined;
  }
  try { await rt?.stop(); } catch { /* ignore */ }
  rt = undefined;
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('Cross-device mobile web (LAN bind + PWA + responsive CSS) and native Android App/Overlay contracts', () => {
  it('serves PWA manifest, service worker and 192/512 icons from NodeRuntime', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-pwa-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const mRes = await fetch(`${srv.url}/manifest.webmanifest`);
    expect(mRes.status).toBe(200);
    expect(mRes.headers.get('content-type')).toContain('manifest');
    const manifest = await mRes.json() as any;
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('/console');
    expect(manifest.icons.length).toBe(2);

    const swRes = await fetch(`${srv.url}/sw.js`);
    expect(swRes.status).toBe(200);
    expect(await (await fetch(`${srv.url}/sw.js`)).text()).toContain('addEventListener');

    for (const icon of ['/ui/assets/pwa-icon-192.png', '/ui/assets/pwa-icon-512.png']) {
      const r = await fetch(`${srv.url}${icon}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe('image/png');
      expect((await r.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    }

    // Responsive CSS contains phone media query
    const css = await (await fetch(`${srv.url}/ui/styles.css`)).text();
    expect(css).toContain('@media (max-width: 680px)');
    expect(css).toContain('grid-template-columns: 1fr !important');
  });

  it('CLI start --host 0.0.0.0 binds all interfaces and prints LAN URLs for phone access', async () => {
    const root = process.cwd();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-lan-cli-'));
    dirs.push(dir);
    const cli = path.join(root, 'apps/cli/dist/cli.js');
    const port = await getFreeTcpPort();

    const line = await new Promise<string>((resolve, reject) => {
      cliChild = spawn(process.execPath, [cli, 'start', '--dir', dir, '--host', '0.0.0.0', '--port', String(port)], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
      let buf = '';
      const timer = setTimeout(() => reject(new Error('CLI start timeout: ' + buf)), 30000);
      cliChild.stdout.on('data', (d: Buffer) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          resolve(buf.slice(0, nl));
        }
      });
      cliChild.on('exit', (code: number) => reject(new Error('CLI exited early ' + code)));
    });
    const info = JSON.parse(line);
    expect(info.ok).toBe(true);
    expect(info.consoleUrl).toContain('/console');
    expect(info.petUrl).toContain('/pet');
    expect(Array.isArray(info.lanUrls)).toBe(true);

    // Bound on 0.0.0.0 responds locally as well
    const r = await fetch(`http://127.0.0.1:${info.url.split(':')[2]}/console`);
    expect(r.status).toBe(200);
  }, 60000);

  it('Android native MainActivity (WebView tabs) and FloatingPetService (WindowManager overlay + Once approval) are complete with original PNG drawables', () => {
    const root = process.cwd();
    const base = path.join(root, 'platforms/android/app/src/main');
    const manifest = fs.readFileSync(path.join(base, 'AndroidManifest.xml'), 'utf8');
    expect(manifest).toContain('android.permission.SYSTEM_ALERT_WINDOW');
    expect(manifest).toContain('android:name=".MainActivity"');
    expect(manifest).toContain('android.intent.category.LAUNCHER');
    expect(manifest).toContain('android:name=".FloatingPetService"');
    expect(manifest).toContain('android:icon="@drawable/ic_launcher"');

    const mainAct = fs.readFileSync(path.join(base, 'java/ai/pig/mobile/MainActivity.kt'), 'utf8');
    expect(mainAct).toContain('WebView');
    expect(mainAct.includes('"/console", "/settings", "/pet"') || mainAct.includes('/mobile/')).toBe(true);
    expect(mainAct).toContain('FloatingPetService::class.java');

    const svc = fs.readFileSync(path.join(base, 'java/ai/pig/mobile/FloatingPetService.kt'), 'utf8');
    expect(svc).toContain('WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY');
    expect(svc).toContain('PixelFormat.TRANSLUCENT');
    const quadA = svc.includes('R.drawable.pig_quad_mecha') || svc.includes('R.drawable.mecha_front');
    const quadB = svc.includes('R.drawable.pig_quad_mocha') || svc.includes('R.drawable.pig_quad_mochi') || svc.includes('R.drawable.mochi1');
    expect(quadA && quadB).toBe(true);
    expect(svc).toContain('AlertDialog');
    expect(svc).toContain('/v1/approvals/resolve');
    expect(svc).toContain('approve_once');

    // Drawable PNGs bundled in Android res must be exact original cutouts (no hand-drawn substitutes)
    const resDir = path.join(base, 'res/drawable-nodpi');
    for (const name of ['mecha_front.png', 'mochi1.png']) {
      const a = fs.readFileSync(path.join(resDir, name));
      const b = fs.readFileSync(path.join(root, 'design/assets/pig-sprites', name));
      expect(a.equals(b)).toBe(true);
    }
    expect(fs.existsSync(path.join(resDir, 'ic_launcher.png'))).toBe(true);
  });
});
