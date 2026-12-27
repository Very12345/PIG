import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDarwinPower, samplePower } from '@pig/unit-power-pc';
import { CredentialVault } from '@pig/vault';

const SAMPLE_IOREG_AC = `
+-o AppleSmartBattery  <class AppleSmartBattery, id 0x10000049c, registered, matched, active, busy 0 (1 ms), retain 6>
    {
      "CurrentCapacity" = 80
      "MaxCapacity" = 100
      "AppleRawCurrentCapacity" = 4546
      "AppleRawMaxCapacity" = 5745
      "DesignCapacity" = 6249
      "Voltage" = 12349
      "InstantAmperage" = 0
      "Amperage" = 0
      "ExternalConnected" = Yes
      "IsCharging" = No
      "FullyCharged" = No
      "BatteryInstalled" = Yes
      "CycleCount" = 35
      "Temperature" = 3028
      "TimeRemaining" = 65535
      "AdapterDetails" = {"Watts"=68,"Description"="pd charger","AdapterVoltage"=20000}
    }
`;

const SAMPLE_IOREG_DISCHARGING = `
+-o AppleSmartBattery  <class AppleSmartBattery, id 0x10000049c, registered, matched, active>
    {
      "CurrentCapacity" = 54
      "MaxCapacity" = 100
      "AppleRawCurrentCapacity" = 3100
      "AppleRawMaxCapacity" = 5745
      "DesignCapacity" = 6249
      "Voltage" = 11800
      "InstantAmperage" = 18446744073709550616
      "ExternalConnected" = No
      "IsCharging" = No
      "FullyCharged" = No
      "BatteryInstalled" = Yes
      "CycleCount" = 40
      "Temperature" = 3082
      "TimeRemaining" = 180
    }
`;

const SAMPLE_IOREG_WEAK_ADAPTER = `
+-o AppleSmartBattery  <class AppleSmartBattery, id 0x10000049c>
    {
      "CurrentCapacity" = 60
      "MaxCapacity" = 100
      "AppleRawCurrentCapacity" = 3400
      "AppleRawMaxCapacity" = 5745
      "Voltage" = 12000
      "InstantAmperage" = -500
      "ExternalConnected" = Yes
      "IsCharging" = No
      "FullyCharged" = No
      "BatteryInstalled" = Yes
    }
`;

const tmpDirs: string[] = [];
const vaultsToClean: CredentialVault[] = [];

afterEach(() => {
  while (vaultsToClean.length) {
    try { vaultsToClean.pop()!.destroyKeychainEntry(); } catch { /* ignore */ }
  }
  while (tmpDirs.length) {
    try { fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('macOS PowerPcUnit parser & sampler', () => {
  it('parses AppleSmartBattery AC-connected snapshot with measured Wh, health ratio, adapter quality and temperature', () => {
    const snap = parseDarwinPower('mac-book-1', SAMPLE_IOREG_AC) as any;
    expect(snap.source).toBe('darwin_ioreg');
    expect(snap.powerSource).toBe('ac');
    expect(snap.chargingState).toBe('not_charging');
    expect(snap.netDischarging).toBe(false);
    expect(snap.socPercent).toBe(80);
    expect(snap.batteryPercent.value).toBe(80);
    expect(snap.batteryPercent.meta.quality).toBe('measured');
    expect(snap.availableEnergyWh.value).toBeCloseTo((4546 * 12349) / 1e6, 3);
    expect(snap.usableFullCapacityWh.value).toBeCloseTo((5745 * 12349) / 1e6, 3);
    expect(snap.adapterOrInputQuality).toBe('adequate');
    expect(snap.health.cycleCount).toBe(35);
    expect(snap.health.fullChargeDesignRatio).toBeCloseTo(5745 / 6249, 3);
    expect(snap.thermal.tempC).toBeCloseTo(29.7, 1);
    expect(snap.thermal.status).toBe('nominal');
  });

  it('parses discharging unsigned-64bit negative amperage into positive dischargeWatts and runtime', () => {
    // 18446744073709550616 === -1000 mA (int64 two's complement)
    const snap = parseDarwinPower('mac-book-2', SAMPLE_IOREG_DISCHARGING) as any;
    expect(snap.powerSource).toBe('battery');
    expect(snap.chargingState).toBe('discharging');
    expect(snap.netDischarging).toBe(true);
    expect(snap.socPercent).toBe(54);
    expect(snap.dischargeWatts.value).toBeCloseTo(11.8, 2);
    expect(snap.estimatedRuntimeSec.value).toBe(180 * 60);
  });

  it('detects netDischarging on weak/insufficient AC adapter', () => {
    const snap = parseDarwinPower('mac-book-3', SAMPLE_IOREG_WEAK_ADAPTER) as any;
    expect(snap.powerSource).toBe('ac');
    expect(snap.netDischarging).toBe(true);
    expect(snap.adapterOrInputQuality).toBe('insufficient');
    expect(snap.dischargeWatts.value).toBeCloseTo(6.0, 2);
  });

  it('detects desktop Mac with no battery via pmset AC-only output', () => {
    const snap = parseDarwinPower('mac-mini-1', '', "Now drawing from 'AC Power'\n") as any;
    expect(snap.powerSource).toBe('ac');
    expect(snap.capacityLevel).toBe('full');
    expect(snap.noBattery).toBe(true);
  });

  it('falls back to pmset percentage & remaining time when ioreg is unavailable', () => {
    const pmset = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t67%; discharging; 3:15 remaining present: true\n";
    const snap = parseDarwinPower('mac-book-4', '', pmset) as any;
    expect(snap.source).toBe('darwin_pmset');
    expect(snap.powerSource).toBe('battery');
    expect(snap.socPercent).toBe(67);
    expect(snap.netDischarging).toBe(true);
    expect(snap.estimatedRuntimeSec.value).toBe((3 * 60 + 15) * 60);
  });

  it('live samplePower() on darwin returns a measured or known-no-battery snapshot (not unsupported_platform)', async () => {
    if (process.platform !== 'darwin') return;
    const snap = (await samplePower({ nodeId: 'darwin-live' })) as any;
    expect(['darwin_ioreg', 'darwin_pmset', 'no_battery_desktop']).toContain(snap.source);
    expect(['ac', 'battery']).toContain(snap.powerSource);
  });
});

describe('macOS Keychain native CredentialVault bridge', () => {
  it('supports protection:"keychain" roundtrip, persistence across reopen, and upgrade/downgrade on darwin (or honest fallback elsewhere)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-vault-kc-'));
    tmpDirs.push(dir);

    const v1 = new CredentialVault({ dir, protection: 'keychain' });
    vaultsToClean.push(v1);

    if (process.platform !== 'darwin') {
      expect(v1.effectiveProtection).toBe('file_key');
      expect(v1.vaultProtection().reason).toContain('non_darwin_platform');
      return;
    }

    expect(v1.effectiveProtection).toBe('keychain');
    expect(fs.existsSync(path.join(dir, 'kek.bin'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'kek.keychain.json'))).toBe(true);

    const ref = 'kc_test_secret_1';
    v1.putSecret({ apiKey: 'sk-keychain-test-secret-999' }, { credentialRef: ref, label: 'Keychain Secret' });
    expect(v1.getSecret(ref)).toEqual({ apiKey: 'sk-keychain-test-secret-999' });

    // Reopen vault without specifying protection: must auto-detect keychain mode and decrypt cleanly.
    const v2 = new CredentialVault({ dir });
    expect(v2.effectiveProtection).toBe('keychain');
    expect(v2.getSecret(ref)).toEqual({ apiKey: 'sk-keychain-test-secret-999' });

    // Downgrade to file_key removes keychain entry & preserves existing envelopes.
    const down = v2.upgradeProtection('file_key');
    expect(down.ok).toBe(true);
    expect(down.effectiveProtection).toBe('file_key');
    expect(fs.existsSync(path.join(dir, 'kek.keychain.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'kek.bin'))).toBe(true);
    expect(v2.getSecret(ref)).toEqual({ apiKey: 'sk-keychain-test-secret-999' });

    // Upgrade back to keychain deletes kek.bin & keeps existing secrets readable.
    const up = v2.upgradeProtection('keychain');
    expect(up.ok).toBe(true);
    expect(up.effectiveProtection).toBe('keychain');
    expect(fs.existsSync(path.join(dir, 'kek.bin'))).toBe(false);
    expect(v2.getSecret(ref)).toEqual({ apiKey: 'sk-keychain-test-secret-999' });
    vaultsToClean.push(v2);
  });
});
