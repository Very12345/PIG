import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { toPigException } from '@pig/contract';
import type { ComputeUnitSpec } from '@pig/contract';

export const PowerPcInputSchema = z
  .object({
    nodeId: z.string().optional(),
    timeoutMs: z.number().int().positive().max(15_000).optional(),
    sysfsDir: z.string().optional(),
  })
  .passthrough();

export type PowerPcInput = z.infer<typeof PowerPcInputSchema>;

export interface PowerPcRunContext {
  signal?: AbortSignal;
  modelDir?: string;
  opId?: string;
  [key: string]: unknown;
}

interface MetricValue {
  value: number | null;
  meta: { quality: 'measured' | 'estimated' | 'unknown'; source: string };
}

function metric(value: number | null, quality: 'measured' | 'estimated' | 'unknown', source: string): MetricValue {
  return { value, meta: { quality, source } };
}

/** Convert charge_now (uAh) * voltage_now (uV) into Wh (1 Wh = 1e12 uAh*uV). */
export function chargeMicroUnitsToWh(chargeUah: number, voltageUv: number): number {
  return (chargeUah * voltageUv) / 1e12;
}

export function microWhToWh(uwh: number): number {
  return uwh / 1e6;
}

function clampPct(n: number): number {
  return Math.min(100, Math.max(0, n));
}

function levelFromSoc(soc: number | null): string {
  if (soc === null) return 'unknown';
  return soc <= 10 ? 'critical' : soc <= 20 ? 'low' : soc < 95 ? 'normal' : soc < 100 ? 'high' : 'full';
}

function thermalFromTemp(tempC: number | null): Record<string, unknown> {
  if (tempC === null || !Number.isFinite(tempC) || tempC < -20 || tempC > 150) {
    return { status: 'unknown', tempC: null, quality: 'unknown' };
  }
  return {
    status: tempC >= 95 ? 'critical' : tempC >= 85 ? 'serious' : tempC >= 75 ? 'fair' : 'nominal',
    tempC,
    quality: 'measured',
  };
}

/**
 * Honest fallback snapshot:
 * - Only explicit known no-battery desktops report powerSource='ac' and capacityLevel='full'.
 * - Collection/parse/unsupported failures report unknown source/adapter/capacity and socPercent=null.
 */
export function buildFallbackAcSnapshot(
  nodeId: string,
  detailSource: string,
  reason?: string,
  opts?: { knownNoBattery?: boolean },
): Record<string, unknown> {
  const now = new Date();
  const knownNoBattery = opts?.knownNoBattery === true;
  const sourceTag = knownNoBattery ? 'power-pc:no-battery' : 'power-pc:fallback-unknown';
  const base: Record<string, unknown> = {
    nodeId,
    collectedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    timestamp: now.toISOString(),
    source: knownNoBattery ? 'no_battery_desktop' : 'fallback_unknown',
    quality: 'unknown',
    socPercent: null,
    isCharging: knownNoBattery,
    powerSource: knownNoBattery ? 'ac' : 'unknown',
    chargingState: knownNoBattery ? 'full' : 'unknown',
    netDischarging: false,
    batteryPercent: metric(null, 'unknown', sourceTag),
    availableEnergyWh: metric(null, 'unknown', sourceTag),
    usableFullCapacityWh: metric(null, 'unknown', sourceTag),
    dischargeWatts: metric(null, 'unknown', sourceTag),
    estimatedRuntimeSec: metric(null, 'unknown', sourceTag),
    adapterOrInputQuality: knownNoBattery ? 'adequate' : 'unknown',
    batterySaverOn: null,
    capacityLevel: knownNoBattery ? 'full' : 'unknown',
    thermal: { status: 'unknown', tempC: null, quality: 'unknown' },
    health: { cycleCount: null, fullChargeDesignRatio: null },
    systemLoad: {
      cpuUtil: null,
      gpuUtil: null,
      memAvailableBytes: os.freemem(),
      quality: 'measured',
    },
    metadata: { fallbackDetail: detailSource, ...(reason ? { reason } : {}) },
  };
  if (knownNoBattery) base.noBattery = true;
  base.batteryPresent = knownNoBattery ? false : undefined;
  return base;
}

function readTextSafe(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8').trim();
  } catch {
    return null;
  }
}

function readNumberSafe(p: string): number | null {
  const t = readTextSafe(p);
  if (t === null || t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function sampleLinuxPower(
  nodeId: string,
  baseDir = '/sys/class/power_supply',
  thermalDir = '/sys/class/thermal',
): Record<string, unknown> {
  const now = new Date();
  try {
    const entries = fs.readdirSync(baseDir).sort();
    const batteries: string[] = [];
    let mainsOnline: boolean | null = null;
    let usbOnline = false;
    for (const name of entries) {
      const dir = path.join(baseDir, name);
      const type = readTextSafe(path.join(dir, 'type'));
      if (type === 'Battery') batteries.push(dir);
      if (type === 'Mains' || type === 'USB') {
        const online = readNumberSafe(path.join(dir, 'online'));
        if (online !== null) mainsOnline = online === 1;
        if (type === 'USB' && online === 1) usbOnline = true;
      }
    }

    if (batteries.length === 0) {
      return buildFallbackAcSnapshot(nodeId, 'linux_sysfs_no_battery', undefined, { knownNoBattery: true });
    }

    const b = batteries[0]!;
    const cap = readNumberSafe(path.join(b, 'capacity'));
    const status = (readTextSafe(path.join(b, 'status')) ?? 'Unknown').toLowerCase();
    // energy_now / energy_full are in uWh (1e-6 Wh); charge_now/charge_full (uAh) * voltage_now (uV) = 1e-12 Wh.
    const energyNowRaw = readNumberSafe(path.join(b, 'energy_now'));
    const energyFullRaw = readNumberSafe(path.join(b, 'energy_full'));
    const chargeNow = readNumberSafe(path.join(b, 'charge_now'));
    const chargeFull = readNumberSafe(path.join(b, 'charge_full'));
    const voltage = readNumberSafe(path.join(b, 'voltage_now'));
    const availableWh =
      energyNowRaw !== null
        ? microWhToWh(energyNowRaw)
        : chargeNow !== null && voltage !== null
          ? chargeMicroUnitsToWh(chargeNow, voltage)
          : null;
    const fullWh =
      energyFullRaw !== null
        ? microWhToWh(energyFullRaw)
        : chargeFull !== null && voltage !== null
          ? chargeMicroUnitsToWh(chargeFull, voltage)
          : null;
    const energyFullDesignRaw = readNumberSafe(path.join(b, 'energy_full_design'));
    let fullDesignWh = energyFullDesignRaw !== null ? microWhToWh(energyFullDesignRaw) : null;
    if (fullDesignWh === null) {
      const chargeFullDesign = readNumberSafe(path.join(b, 'charge_full_design'));
      const voltage = readNumberSafe(path.join(b, 'voltage_now'));
      if (chargeFullDesign !== null && voltage !== null) {
        fullDesignWh = chargeMicroUnitsToWh(chargeFullDesign, voltage);
      }
    }
    const fullChargeDesignRatio =
      fullWh !== null && fullDesignWh !== null && fullDesignWh > 0 ? fullWh / fullDesignWh : null;
    const powerNowUw = readNumberSafe(path.join(b, 'power_now'));
    const dischargeWatts = powerNowUw !== null && powerNowUw >= 0 ? powerNowUw / 1e6 : null;

    const isCharging = status === 'charging';
    const onBattery = mainsOnline !== null ? !mainsOnline : status === 'discharging';
    const powerSource = onBattery ? 'battery' : usbOnline && mainsOnline !== true ? 'usb' : 'ac';
    const netDischarging = powerSource === 'battery' && !isCharging && status !== 'full';
    const chargingState =
      status === 'charging'
        ? 'charging'
        : status === 'full'
          ? 'full'
          : powerSource === 'battery'
            ? 'discharging'
            : status === 'not charging' || powerSource === 'ac'
              ? 'not_charging'
              : 'unknown';
    const soc = cap !== null ? clampPct(cap) : null;
    const estimatedRuntimeSec =
      availableWh !== null && dischargeWatts !== null && dischargeWatts > 0
        ? (availableWh / dischargeWatts) * 3600
        : null;

    let tempC: number | null = null;
    try {
      const zones = fs.readdirSync(thermalDir).filter((z) => z.startsWith('thermal_zone'));
      for (const z of zones) {
        const t = readNumberSafe(path.join(thermalDir, z, 'temp'));
        if (t !== null) {
          tempC = t > 1000 ? t / 1000 : t;
          break;
        }
      }
    } catch {
      // optional thermal read
    }

    return {
      nodeId,
      collectedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      timestamp: now.toISOString(),
      source: 'linux_sysfs',
      quality: 'measured',
      socPercent: soc,
      isCharging: isCharging || powerSource === 'ac',
      powerSource,
      chargingState,
      netDischarging,
      batteryPercent: metric(cap, cap !== null ? 'measured' : 'unknown', cap !== null ? 'sysfs_capacity' : 'unavailable'),
      availableEnergyWh: metric(availableWh, availableWh !== null ? 'measured' : 'unknown', 'sysfs_energy_now'),
      usableFullCapacityWh: metric(fullWh, fullWh !== null ? 'measured' : 'unknown', 'sysfs_energy_full'),
      dischargeWatts: metric(dischargeWatts, dischargeWatts !== null ? 'measured' : 'unknown', 'sysfs_power_now'),
      estimatedRuntimeSec: metric(estimatedRuntimeSec, estimatedRuntimeSec !== null ? 'estimated' : 'unknown', 'energy_over_power'),
      adapterOrInputQuality: powerSource === 'ac' ? 'adequate' : 'unknown',
      batterySaverOn: null,
      capacityLevel: levelFromSoc(soc),
      thermal: thermalFromTemp(tempC),
      health: { cycleCount: null, fullChargeDesignRatio },
      systemLoad: { cpuUtil: null, gpuUtil: null, memAvailableBytes: os.freemem(), quality: 'measured' },
      batteryPresent: true,
    };
  } catch (err) {
    return buildFallbackAcSnapshot(nodeId, 'linux_sysfs_error', err instanceof Error ? err.message : String(err));
  }
}

function runPowerShellJson(command: string, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: boolean; stdout: string; error?: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, stdout: '', error: err instanceof Error ? err.message : String(err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ ok: false, stdout: '', error: err.message });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(code === 0 ? { ok: true, stdout } : { ok: false, stdout, error: stderr || `exit_${code}` });
    });
  });
}

async function sampleWindowsPower(nodeId: string, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const cmd = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$src='using System; using System.Runtime.InteropServices; public static class PigPowerNative { [StructLayout(LayoutKind.Sequential)] public struct S { public byte ACLineStatus; public byte BatteryFlag; public byte BatteryLifePercent; public byte SystemStatusFlag; public uint BatteryLifeTime; public uint BatteryFullLifeTime; } [DllImport(\"kernel32.dll\")] public static extern bool GetSystemPowerStatus(out S s); }'",
    'Add-Type -TypeDefinition $src -ErrorAction SilentlyContinue',
    '$s=New-Object PigPowerNative+S',
    '$apiOk=$false',
    'try { $apiOk=[PigPowerNative]::GetSystemPowerStatus([ref]$s) } catch {}',
    '$b=Get-CimInstance Win32_Battery | Select-Object -First 1 EstimatedChargeRemaining,BatteryStatus',
    '$tempC=$null',
    "try { $tz=Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop | Select-Object -First 1; if ($tz -and $tz.CurrentTemperature) { $t=[math]::Round($tz.CurrentTemperature/10 - 273.15, 1); if ($t -gt -20 -and $t -lt 150) { $tempC=$t } } } catch {}",
    '[pscustomobject]@{ apiOk=$apiOk; acLine=[int]$s.ACLineStatus; batteryFlag=[int]$s.BatteryFlag; lifePct=[int]$s.BatteryLifePercent; sysFlag=[int]$s.SystemStatusFlag; lifeTime=[uint32]$s.BatteryLifeTime; cim=$b; tempC=$tempC } | ConvertTo-Json -Compress -Depth 4',
  ].join('; ');
  const res = await runPowerShellJson(cmd, timeoutMs, signal);
  if (!res.ok) {
    const legacy = await runPowerShellJson(
      'Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus | ConvertTo-Json -Compress',
      Math.min(timeoutMs, 4000),
      signal,
    );
    if (legacy.ok) return parseWindowsCimOnly(nodeId, legacy.stdout);
    return buildFallbackAcSnapshot(nodeId, 'powershell_cim_failed', res.error ?? legacy.error);
  }
  const text = res.stdout.trim();
  if (!text) {
    return buildFallbackAcSnapshot(nodeId, 'powershell_empty_output');
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') {
      return buildFallbackAcSnapshot(nodeId, 'win32_cim_parse_error', 'not_object');
    }
    const cim = (parsed.cim ?? null) as { EstimatedChargeRemaining?: unknown; BatteryStatus?: unknown } | null;
    const apiOk = parsed.apiOk === true;
    const batteryFlag = Number(parsed.batteryFlag);
    const rawAcLine = Number(parsed.acLine);
    const acLine = apiOk ? rawAcLine : NaN;
    const lifePct = Number(parsed.lifePct);
    const sysFlag = Number(parsed.sysFlag);
    const lifeTime = Number(parsed.lifeTime);
    const cimPct = cim ? Number(cim.EstimatedChargeRemaining) : NaN;
    const battStatus = cim ? Number(cim.BatteryStatus) : NaN;

    // BatteryFlag 0x80 explicitly indicates no battery present (desktop).
    const noBattery =
      apiOk && Number.isFinite(batteryFlag) && batteryFlag !== 255 && (batteryFlag & 128) !== 0;
    if (noBattery) {
      const base = buildFallbackAcSnapshot(nodeId, 'win32_no_battery_flag', undefined, { knownNoBattery: true });
      if (apiOk) base.batterySaverOn = Number.isFinite(sysFlag) ? (sysFlag & 1) !== 0 : null;
      if (parsed.tempC !== null && parsed.tempC !== undefined) base.thermal = thermalFromTemp(Number(parsed.tempC));
      base.source = 'get_system_power_status';
      return base;
    }
    if (!cim && !apiOk) {
      return buildFallbackAcSnapshot(nodeId, 'powershell_no_power_status');
    }

    const socCandidate = Number.isFinite(cimPct)
      ? cimPct
      : apiOk && lifePct !== 255 && Number.isFinite(lifePct)
        ? lifePct
        : null;
    const hasPct = socCandidate !== null && Number.isFinite(socCandidate);
    const soc = hasPct ? clampPct(socCandidate!) : null;
    const discharging =
      acLine === 0 ||
      (!Number.isFinite(acLine) || acLine === 255) &&
        (battStatus === 1 || battStatus === 4 || battStatus === 5);
    const charging = (battStatus >= 6 && battStatus <= 9) || (apiOk && (batteryFlag & 8) !== 0);
    const chargingState =
      charging
        ? 'charging'
        : battStatus === 3 || (lifePct === 100 && !discharging)
          ? 'full'
          : discharging
            ? 'discharging'
            : 'not_charging';
    const powerSource = discharging ? 'battery' : acLine === 1 || (battStatus > 0 && battStatus !== 2) ? 'ac' : 'unknown';
    const runtimeSec = lifeTime > 0 && lifeTime !== 0xffffffff ? lifeTime : null;
    const now = new Date();
    return {
      nodeId,
      collectedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      timestamp: now.toISOString(),
      source: 'get_system_power_status',
      quality: hasPct ? 'measured' : 'unknown',
      socPercent: soc,
      isCharging: charging,
      powerSource,
      chargingState,
      netDischarging: powerSource === 'battery' ? !charging && battStatus !== 3 : false,
      batteryPercent: metric(soc, hasPct ? 'measured' : 'unknown', 'GetSystemPowerStatus'),
      availableEnergyWh: metric(null, 'unknown', 'unavailable'),
      usableFullCapacityWh: metric(null, 'unknown', 'unavailable'),
      dischargeWatts: metric(null, 'unknown', 'unavailable'),
      estimatedRuntimeSec: metric(runtimeSec, runtimeSec !== null ? 'estimated' : 'unknown', 'GetSystemPowerStatus:BatteryLifeTime'),
      adapterOrInputQuality: powerSource === 'ac' ? 'adequate' : 'unknown',
      batterySaverOn: apiOk && Number.isFinite(sysFlag) ? (sysFlag & 1) !== 0 : null,
      capacityLevel: levelFromSoc(soc),
      thermal: thermalFromTemp(parsed.tempC !== null && parsed.tempC !== undefined ? Number(parsed.tempC) : null),
      health: { cycleCount: null, fullChargeDesignRatio: null },
      systemLoad: { cpuUtil: null, gpuUtil: null, memAvailableBytes: os.freemem(), quality: 'measured' },
      batteryPresent: true,
    };
  } catch (err) {
    return buildFallbackAcSnapshot(nodeId, 'win32_cim_parse_error', err instanceof Error ? err.message : String(err));
  }
}

function parseWindowsCimOnly(nodeId: string, text: string): Record<string, unknown> {
  try {
    if (!text.trim()) {
      return buildFallbackAcSnapshot(nodeId, 'win32_cim_no_battery', undefined, { knownNoBattery: true });
    }
    const parsed = JSON.parse(text) as unknown;
    const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
    if (!list[0] || typeof list[0] !== 'object') {
      return buildFallbackAcSnapshot(nodeId, 'win32_cim_no_battery', undefined, { knownNoBattery: true });
    }
    const item = list[0] as { EstimatedChargeRemaining?: unknown; BatteryStatus?: unknown };
    const pctRaw = Number(item.EstimatedChargeRemaining);
    const battStatus = Number(item.BatteryStatus);
    const hasPct = Number.isFinite(pctRaw);
    const soc = hasPct ? clampPct(pctRaw) : null;
    const discharging = battStatus === 1 || battStatus === 4 || battStatus === 5;
    const charging = battStatus >= 6 && battStatus <= 9;
    const now = new Date();
    return {
      nodeId, collectedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      timestamp: now.toISOString(), source: 'win32_cim', quality: hasPct ? 'measured' : 'unknown',
      socPercent: soc, isCharging: charging, powerSource: discharging ? 'battery' : 'ac',
      chargingState: charging ? 'charging' : battStatus === 3 ? 'full' : discharging ? 'discharging' : 'not_charging',
      netDischarging: discharging && !charging, batteryPercent: metric(soc, hasPct ? 'measured' : 'unknown', 'win32_cim'),
      availableEnergyWh: metric(null, 'unknown', 'unavailable'), usableFullCapacityWh: metric(null, 'unknown', 'unavailable'),
      dischargeWatts: metric(null, 'unknown', 'unavailable'), estimatedRuntimeSec: metric(null, 'unknown', 'unavailable'),
      adapterOrInputQuality: discharging ? 'unknown' : 'adequate', batterySaverOn: null, capacityLevel: levelFromSoc(soc),
      thermal: { status: 'unknown', tempC: null, quality: 'unknown' }, health: { cycleCount: null, fullChargeDesignRatio: null },
      systemLoad: { cpuUtil: null, gpuUtil: null, memAvailableBytes: os.freemem(), quality: 'measured' }, batteryPresent: true,
    };
  } catch (err) {
    return buildFallbackAcSnapshot(nodeId, 'win32_cim_parse_error', err instanceof Error ? err.message : String(err));
  }
}

function runCommandText(
  cmd: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string; error?: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, stdout: '', error: err instanceof Error ? err.message : String(err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer.unref();

    const onAbort = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ ok: false, stdout: '', error: err.message });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(code === 0 ? { ok: true, stdout } : { ok: false, stdout, error: stderr || `exit_${code}` });
    });
  });
}

function parseUnsignedInt64ToSigned(raw: string): number | null {
  try {
    const big = BigInt(raw);
    const maxSigned = (1n << 63n) - 1n;
    const mod = 1n << 64n;
    const signed = big > maxSigned ? big - mod : big;
    const n = Number(signed);
    return Number.isFinite(n) ? n : null;
  } catch {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
}

/**
 * Pure parser for macOS `ioreg -rn AppleSmartBattery` and `pmset -g batt` outputs.
 * Exported for deterministic cross-platform unit testing.
 */
export function parseDarwinPower(
  nodeId: string,
  ioregText: string,
  pmsetText = '',
  now = new Date(),
): Record<string, unknown> {
  const topInt = (key: string): number | null => {
    const m = ioregText.match(new RegExp(`^\\s*"${key}"\\s*=\\s*(-?\\d+)\\s*$`, 'm'));
    return m ? parseUnsignedInt64ToSigned(m[1]!) : null;
  };
  const topBool = (key: string): boolean | null => {
    const m = ioregText.match(new RegExp(`^\\s*"${key}"\\s*=\\s*(Yes|No|true|false)\\s*$`, 'mi'));
    if (!m) return null;
    const v = m[1]!.toLowerCase();
    return v === 'yes' || v === 'true';
  };

  const hasIoregBattery = /AppleSmartBattery/i.test(ioregText) && topBool('BatteryInstalled') !== false;
  const pmsetHasAcOnly = /Now drawing from 'AC Power'/i.test(pmsetText) && !/InternalBattery/i.test(pmsetText);
  if ((!hasIoregBattery && pmsetHasAcOnly) || topBool('BatteryInstalled') === false) {
    return buildFallbackAcSnapshot(nodeId, 'darwin_no_battery', undefined, { knownNoBattery: true });
  }

  if (hasIoregBattery) {
    const currentCap = topInt('CurrentCapacity');
    const maxCap = topInt('MaxCapacity');
    const rawCurrentMah = topInt('AppleRawCurrentCapacity');
    const rawMaxMah = topInt('AppleRawMaxCapacity') ?? topInt('NominalChargeCapacity');
    const designCapMah = topInt('DesignCapacity');
    const voltageMv = topInt('Voltage') ?? topInt('AppleRawBatteryVoltage');
    const amperageMa = topInt('InstantAmperage') ?? topInt('Amperage');
    const externalConnected = topBool('ExternalConnected');
    const isChargingRaw = topBool('IsCharging');
    const fullyCharged = topBool('FullyCharged') === true;
    const cycleCount = topInt('CycleCount');
    const rawTemp = topInt('Temperature');
    const timeRemainingMin = topInt('TimeRemaining') ?? topInt('AvgTimeToEmpty');

    // Adapter wattage from top-level AdapterDetails dict if present.
    let adapterWatts: number | null = null;
    const adapterLine = ioregText.match(/^\s*"AdapterDetails"\s*=\s*(.+)$/m)?.[1];
    if (adapterLine) {
      const wm = adapterLine.match(/"Watts"\s*=\s*(\d+)/);
      if (wm) adapterWatts = Number(wm[1]);
    }

    // Percentage: CurrentCapacity / MaxCapacity (Apple Silicon reports CurrentCapacity=0..100, MaxCapacity=100).
    let soc: number | null = null;
    if (currentCap !== null && maxCap !== null && maxCap > 0) {
      soc = clampPct(Math.round((currentCap / maxCap) * 100));
    } else if (currentCap !== null && currentCap >= 0 && currentCap <= 100) {
      soc = clampPct(currentCap);
    }

    // Energy in Wh: mAh * mV / 1e6 = Wh.
    const availableWh =
      rawCurrentMah !== null && voltageMv !== null && rawCurrentMah >= 0 && voltageMv > 0
        ? (rawCurrentMah * voltageMv) / 1e6
        : null;
    const fullWh =
      rawMaxMah !== null && voltageMv !== null && rawMaxMah > 0 && voltageMv > 0
        ? (rawMaxMah * voltageMv) / 1e6
        : null;
    const fullChargeDesignRatio =
      rawMaxMah !== null && designCapMah !== null && designCapMah > 0
        ? rawMaxMah / designCapMah
        : null;

    // Discharge power in Watts when amperage is negative.
    const dischargingByCurrent = amperageMa !== null && amperageMa < 0;
    const dischargeWatts =
      dischargingByCurrent && voltageMv !== null && voltageMv > 0
        ? (Math.abs(amperageMa) * voltageMv) / 1e6
        : null;

    const isCharging = isChargingRaw === true;
    const powerSource =
      externalConnected === true
        ? 'ac'
        : externalConnected === false
          ? 'battery'
          : isCharging
            ? 'ac'
            : 'unknown';
    const netDischarging =
      (powerSource === 'battery' && !isCharging && !fullyCharged) ||
      (powerSource === 'ac' && dischargingByCurrent);
    const chargingState = isCharging
      ? 'charging'
      : fullyCharged
        ? 'full'
        : powerSource === 'battery'
          ? 'discharging'
          : powerSource === 'ac'
            ? 'not_charging'
            : 'unknown';

    const estimatedRuntimeSec =
      timeRemainingMin !== null && timeRemainingMin > 0 && timeRemainingMin < 65535
        ? timeRemainingMin * 60
        : availableWh !== null && dischargeWatts !== null && dischargeWatts > 0
          ? (availableWh / dischargeWatts) * 3600
          : null;

    let adapterOrInputQuality: string = 'unknown';
    if (powerSource === 'ac') {
      if (netDischarging) adapterOrInputQuality = 'insufficient';
      else if (adapterWatts !== null) adapterOrInputQuality = adapterWatts >= 20 ? 'adequate' : 'weak';
      else adapterOrInputQuality = 'adequate';
    }

    // AppleSmartBattery Temperature is reported in 0.1 Kelvin (e.g., 3028 -> 302.8 K = 29.65 C).
    let tempC: number | null = null;
    if (rawTemp !== null) {
      if (rawTemp >= 2000 && rawTemp <= 4500) {
        tempC = Math.round(((rawTemp / 10) - 273.15) * 10) / 10;
      } else if (rawTemp >= -200 && rawTemp <= 1500) {
        tempC = Math.round((rawTemp / 10) * 10) / 10;
      }
    }

    return {
      nodeId,
      collectedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      timestamp: now.toISOString(),
      source: 'darwin_ioreg',
      quality: soc !== null ? 'measured' : 'unknown',
      socPercent: soc,
      isCharging,
      powerSource,
      chargingState,
      netDischarging,
      batteryPercent: metric(soc, soc !== null ? 'measured' : 'unknown', soc !== null ? 'ioreg:CurrentCapacity' : 'unavailable'),
      availableEnergyWh: metric(availableWh, availableWh !== null ? 'measured' : 'unknown', availableWh !== null ? 'ioreg:AppleRawCurrentCapacity*Voltage' : 'unavailable'),
      usableFullCapacityWh: metric(fullWh, fullWh !== null ? 'measured' : 'unknown', fullWh !== null ? 'ioreg:AppleRawMaxCapacity*Voltage' : 'unavailable'),
      dischargeWatts: metric(dischargeWatts, dischargeWatts !== null ? 'measured' : 'unknown', dischargeWatts !== null ? 'ioreg:Amperage*Voltage' : 'unavailable'),
      estimatedRuntimeSec: metric(
        estimatedRuntimeSec,
        estimatedRuntimeSec !== null ? 'estimated' : 'unknown',
        timeRemainingMin !== null && timeRemainingMin > 0 && timeRemainingMin < 65535 ? 'ioreg:TimeRemaining' : 'energy_over_power',
      ),
      adapterOrInputQuality,
      batterySaverOn: null,
      capacityLevel: levelFromSoc(soc),
      thermal: thermalFromTemp(tempC),
      health: { cycleCount, fullChargeDesignRatio },
      systemLoad: { cpuUtil: null, gpuUtil: null, memAvailableBytes: os.freemem(), quality: 'measured' },
      batteryPresent: true,
    };
  }

  // Fallback to `pmset -g batt` parsing if ioreg did not return battery details.
  const pctMatch = pmsetText.match(/(\d{1,3})%/);
  if (pctMatch) {
    const soc = clampPct(Number(pctMatch[1]));
    const onAc = /Now drawing from 'AC Power'/i.test(pmsetText);
    const onBatt = /Now drawing from 'Battery Power'/i.test(pmsetText);
    const lower = pmsetText.toLowerCase();
    const isCharging = /\bcharging\b/.test(lower) && !/not charging|discharging/.test(lower);
    const isFull = /\bcharged\b/.test(lower) || soc === 100;
    const isDischarging = /\bdischarging\b/.test(lower) || onBatt;
    const powerSource = onAc ? 'ac' : onBatt ? 'battery' : 'unknown';
    const remMatch = pmsetText.match(/(\d+):(\d{2})\s+remaining/i);
    const runtimeSec = remMatch ? (Number(remMatch[1]) * 60 + Number(remMatch[2])) * 60 : null;
    return {
      nodeId,
      collectedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      timestamp: now.toISOString(),
      source: 'darwin_pmset',
      quality: 'measured',
      socPercent: soc,
      isCharging,
      powerSource,
      chargingState: isCharging ? 'charging' : isFull ? 'full' : isDischarging ? 'discharging' : 'not_charging',
      netDischarging: powerSource === 'battery' && !isCharging && !isFull,
      batteryPercent: metric(soc, 'measured', 'pmset:batt'),
      availableEnergyWh: metric(null, 'unknown', 'unavailable'),
      usableFullCapacityWh: metric(null, 'unknown', 'unavailable'),
      dischargeWatts: metric(null, 'unknown', 'unavailable'),
      estimatedRuntimeSec: metric(runtimeSec, runtimeSec !== null ? 'estimated' : 'unknown', 'pmset:remaining'),
      adapterOrInputQuality: powerSource === 'ac' ? 'adequate' : 'unknown',
      batterySaverOn: null,
      capacityLevel: levelFromSoc(soc),
      thermal: { status: 'unknown', tempC: null, quality: 'unknown' },
      health: { cycleCount: null, fullChargeDesignRatio: null },
      systemLoad: { cpuUtil: null, gpuUtil: null, memAvailableBytes: os.freemem(), quality: 'measured' },
      batteryPresent: true,
    };
  }

  return buildFallbackAcSnapshot(nodeId, 'darwin_power_parse_empty');
}

async function sampleDarwinPower(nodeId: string, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const [ioregRes, pmsetRes] = await Promise.all([
    runCommandText('/usr/sbin/ioreg', ['-rn', 'AppleSmartBattery'], timeoutMs, signal),
    runCommandText('/usr/bin/pmset', ['-g', 'batt'], timeoutMs, signal),
  ]);
  if (!ioregRes.ok && !pmsetRes.ok) {
    return buildFallbackAcSnapshot(nodeId, 'darwin_power_probe_failed', ioregRes.error ?? pmsetRes.error);
  }
  return parseDarwinPower(nodeId, ioregRes.ok ? ioregRes.stdout : '', pmsetRes.ok ? pmsetRes.stdout : '');
}

export async function samplePower(opts?: PowerPcInput & { signal?: AbortSignal }): Promise<Record<string, unknown>> {
  const nodeId = opts?.nodeId ?? os.hostname() ?? 'local';
  const timeoutMs = opts?.timeoutMs ?? 3000;
  if (process.platform === 'linux') {
    return sampleLinuxPower(nodeId, opts?.sysfsDir ?? '/sys/class/power_supply');
  }
  if (process.platform === 'win32') {
    return sampleWindowsPower(nodeId, timeoutMs, opts?.signal);
  }
  if (process.platform === 'darwin') {
    return sampleDarwinPower(nodeId, timeoutMs, opts?.signal);
  }
  return buildFallbackAcSnapshot(nodeId, `unsupported_platform_${process.platform}`);
}

export class PowerPcUnit implements ComputeUnitSpec<PowerPcInput, Record<string, unknown>> {
  static readonly unitId = '@pig/unit-power-pc';
  readonly unitId = '@pig/unit-power-pc';
  static readonly capabilityId = 'system.power.sample';
  readonly capabilityId = 'system.power.sample';
  static readonly computeProfile = { cpuThreadsDefault: 1, estimatedRamMb: 32, loadWattsHint: 0.2 };
  readonly computeProfile = { cpuThreadsDefault: 1, estimatedRamMb: 32, loadWattsHint: 0.2 };

  static validateInput(input: unknown): PowerPcInput {
    return defaultUnit.validateInput(input);
  }
  static run(input?: unknown, ctx?: PowerPcRunContext): Promise<Record<string, unknown>> {
    return defaultUnit.run(input ?? {}, ctx);
  }
  static samplePower(opts?: PowerPcInput): Promise<Record<string, unknown>> {
    return samplePower(opts);
  }

  validateInput(input: unknown): PowerPcInput {
    try {
      return PowerPcInputSchema.parse(input ?? {});
    } catch (err) {
      throw toPigException(err);
    }
  }

  samplePower(opts?: PowerPcInput): Promise<Record<string, unknown>> {
    return samplePower(opts);
  }

  async run(input?: unknown, ctx?: PowerPcRunContext): Promise<Record<string, unknown>> {
    const parsed = this.validateInput(input ?? {});
    return samplePower({ ...parsed, signal: ctx?.signal });
  }
}

const defaultUnit = new PowerPcUnit();
export const powerPcUnit = defaultUnit;
export const unit = defaultUnit;

export function createUnit(_opts?: unknown): PowerPcUnit {
  return new PowerPcUnit();
}

export const operations = {
  sample: (input: unknown, ctx?: PowerPcRunContext) => defaultUnit.run(input ?? {}, ctx),
  samplePower: (input: unknown, ctx?: PowerPcRunContext) => defaultUnit.run(input ?? {}, ctx),
};

export default defaultUnit;
