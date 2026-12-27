import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '@pig/runtime';

let rt: NodeRuntime | undefined;
let dir: string | undefined;

afterEach(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  rt = undefined;
  if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } dir = undefined; }
});

describe('Android native shell & Termux bridge contracts (ADR-0010 / 0041 / 0042)', () => {
  it('accepts real Android battery snapshot JSON via /v1/energy/report into EnergyCore', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-power-http-'));
    rt = new NodeRuntime({ dataDir: dir });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const now = new Date().toISOString();
    const exp = new Date(Date.now() + 60_000).toISOString();
    const payload = {
      nodeId: 'android-phone-1',
      collectedAt: now,
      expiresAt: exp,
      powerSource: 'battery',
      chargingState: 'discharging',
      netDischarging: true,
      batteryPercent: { value: 42, meta: { quality: 'measured', source: 'android-battery-manager' } },
      capacityLevel: 'normal',
      thermal: { status: 'nominal', tempC: 31.5, quality: 'estimated' },
    };
    const res = await fetch(`${srv.url}/v1/energy/report`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    expect(res.status).toBe(200);
    const snap = await Promise.resolve(rt.energy.getPowerSnapshot('android-phone-1')) as any;
    expect(snap.batteryPercent?.value ?? snap.socPercent).toBe(42);
  });

  it('static Android Kotlin shell files satisfy security, loopback binding and unified ASR capability contracts', () => {
    const root = process.cwd();
    const base = path.join(root, 'platforms/android/app/src/main');
    const manifest = fs.readFileSync(path.join(base, 'AndroidManifest.xml'), 'utf8');
    expect(manifest).toContain('android.permission.FOREGROUND_SERVICE');
    expect(manifest).toContain('android.permission.WAKE_LOCK');
    expect(manifest).toContain('com.termux.permission.RUN_COMMAND');
    expect(manifest).toContain('android:exported="false"');
    expect(manifest).not.toContain('android:debuggable="true"');

    const kotlinDir = path.join(base, 'java/ai/pig/mobile');
    const sherpa = fs.readFileSync(path.join(kotlinDir, 'SherpaAsrBridge.kt'), 'utf8');
    expect(sherpa).toContain('CAPABILITY_ID = "ai.pig.asr.transcribe"');
    expect(sherpa).toContain('System.loadLibrary("sherpa-onnx-jni")');
    // Must not load general LLM native libraries
    expect(sherpa).not.toMatch(/llama|llm|vllm/i);

    const httpSrv = fs.readFileSync(path.join(kotlinDir, 'LoopbackAsrHttpServer.kt'), 'utf8');
    expect(httpSrv).toContain('InetAddress.getByName("127.0.0.1")');
    expect(httpSrv).toContain('constantTimeEquals');
    expect(httpSrv).toContain('MessageDigest.isEqual');

    const termux = fs.readFileSync(path.join(kotlinDir, 'TermuxCommandBridge.kt'), 'utf8');
    expect(termux).toContain('com.termux.app.RUN_COMMAND');
    expect(termux).toContain('com.termux.intent.extra.arguments');
    expect(termux).toContain('shSingleQuote');

    const gradle = fs.readFileSync(path.join(root, 'platforms/android/app/build.gradle.kts'), 'utf8');
    expect(gradle).not.toMatch(/llama\.cpp|ollama|vllm|gguf/i);

    // Deployment scripts exist and Termux setup verifies node:sqlite + FTS5
    const termuxSetup = fs.readFileSync(path.join(root, 'scripts/termux/setup-termux.sh'), 'utf8');
    expect(termuxSetup).toContain('node:sqlite');
    expect(termuxSetup).toContain('fts5');
    const winInstall = fs.readFileSync(path.join(root, 'scripts/windows/install-pig.ps1'), 'utf8');
    expect(winInstall).toContain('pnpm -r --sort build');
  });
});
