import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PigException } from '@pig/contract';
import { PolicyEngine } from '../packages/policy/src/index.js';
import { CapabilityGateway, CapabilityRegistry } from '../packages/runtime/src/capability.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch { /* ignore */ }
  }
});

function makeEngine(): PolicyEngine {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-f74-pol-'));
  const e = new PolicyEngine({ dbDir: dir });
  cleanups.push(() => {
    try { e.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return e;
}

function usedCountOf(engine: PolicyEngine, permitId: string): number {
  const row = (engine as any).rawDb().prepare('SELECT used_count FROM exec_permits WHERE permit_id=?').get(permitId) as { used_count: number };
  return Number(row.used_count);
}

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  try {
    await p;
  } catch (err: any) {
    expect(err?.code).toBe(code);
    return;
  }
  throw new Error(`Expected rejection with ${code}, but call succeeded`);
}

describe('F-74 Once Permit is consumed atomically before execution, never burned by pre-execution energy gate rejection', () => {
  it('energy-constrained rejection leaves Once permit unconsumed and executable after energy recovers (passing ctx.permit); replay still forbidden', async () => {
    const engine = makeEngine();
    const registry = new CapabilityRegistry('node-A');
    let runs = 0;
    let seenPermitId: string | undefined;
    registry.register({
      capabilityId: 'pay.energy_op',
      nodeId: 'node-A',
      riskClass: 'local_write',
      checkEnergy: true,
      handler: async (_input: any, ctx: any) => {
        runs++;
        seenPermitId = ctx.permit?.permitId;
        return { ok: true, run: runs };
      },
    } as any);

    const state = { allowed: false };
    const assertEnergyAllowed = vi.fn(async () => {
      if (!state.allowed) throw new PigException('PIG_ENERGY_CONSTRAINT', 'battery too low', { retryable: true });
    });
    const gw = new CapabilityGateway({ registry, policy: engine, energy: { assertEnergyAllowed }, localNodeId: 'node-A' } as any);

    const params = { amount: 5 };
    const caller = { type: 'user', id: 'alice' } as any;
    const p = engine.issuePermit({ principal: { type: 'user', id: 'alice' }, action: 'pay.energy_op', params, aud: 'node-A', maxUses: 1 });

    // 1) Energy blocks before handler: must throw PIG_ENERGY_CONSTRAINT and NOT burn the Once permit
    await expectCode(gw.invoke('pay.energy_op', params, { permitTicket: p.permitId, caller }), 'PIG_ENERGY_CONSTRAINT');
    expect(runs).toBe(0);
    expect(assertEnergyAllowed).toHaveBeenCalledTimes(1);
    expect(usedCountOf(engine, p.permitId)).toBe(0);

    // 2) Energy recovers: same Once permit works and executes exactly once, passing ctx.permit to handler
    state.allowed = true;
    await expect(gw.invoke('pay.energy_op', params, { permitTicket: p.permitId, caller })).resolves.toEqual({ ok: true, run: 1 });
    expect(runs).toBe(1);
    expect(seenPermitId).toBe(p.permitId);
    expect(usedCountOf(engine, p.permitId)).toBe(1);

    // 3) Replay after real execution is rejected (Once semantics intact)
    await expectCode(gw.invoke('pay.energy_op', params, { permitTicket: p.permitId, caller }), 'PIG_FORBIDDEN');
    expect(runs).toBe(1);
  });

  it('keeps non-consuming permit precheck BEFORE energy gate (invalid ticket rejected PIG_FORBIDDEN without calling energy or handler)', async () => {
    const engine = makeEngine();
    const registry = new CapabilityRegistry('node-A');
    let runs = 0;
    registry.register({
      capabilityId: 'pay.precheck_op',
      nodeId: 'node-A',
      riskClass: 'local_write',
      checkEnergy: true,
      handler: async () => ({ ok: true, run: ++runs }),
    } as any);
    const assertEnergyAllowed = vi.fn(async () => undefined);
    const gw = new CapabilityGateway({ registry, policy: engine, energy: { assertEnergyAllowed }, localNodeId: 'node-A' } as any);

    await expectCode(gw.invoke('pay.precheck_op', { amount: 5 }, { permitTicket: 'permit_does_not_exist', caller: { type: 'user', id: 'alice' } as any }), 'PIG_FORBIDDEN');
    expect(assertEnergyAllowed).not.toHaveBeenCalled();
    expect(runs).toBe(0);

    // Wrong params for a real Once permit: rejected at precheck before energy, permit itself NOT burned
    const p = engine.issuePermit({ principal: { type: 'user', id: 'alice' }, action: 'pay.precheck_op', params: { amount: 5 }, aud: 'node-A', maxUses: 1 });
    await expectCode(gw.invoke('pay.precheck_op', { amount: 99 }, { permitTicket: p.permitId, caller: { type: 'user', id: 'alice' } as any }), 'PIG_FORBIDDEN');
    expect(assertEnergyAllowed).not.toHaveBeenCalled();
    expect(usedCountOf(engine, p.permitId)).toBe(0);
  });

  it('preserves anti-double-spend under concurrent Once permit invocations after energy gate passes', async () => {
    const engine = makeEngine();
    const registry = new CapabilityRegistry('node-A');
    let runs = 0;
    registry.register({
      capabilityId: 'pay.concurrent_op',
      nodeId: 'node-A',
      riskClass: 'local_write',
      checkEnergy: true,
      handler: async () => {
        await new Promise((r) => setTimeout(r, 20));
        runs++;
        return { ok: true, run: runs };
      },
    } as any);
    const gw = new CapabilityGateway({
      registry,
      policy: engine,
      energy: { assertEnergyAllowed: async () => undefined },
      localNodeId: 'node-A',
    } as any);

    const params = { amount: 7 };
    const caller = { type: 'user', id: 'alice' } as any;
    const p = engine.issuePermit({ principal: { type: 'user', id: 'alice' }, action: 'pay.concurrent_op', params, aud: 'node-A', maxUses: 1 });

    const settled = await Promise.allSettled([
      gw.invoke('pay.concurrent_op', params, { permitTicket: p.permitId, caller }),
      gw.invoke('pay.concurrent_op', params, { permitTicket: p.permitId, caller }),
      gw.invoke('pay.concurrent_op', params, { permitTicket: p.permitId, caller }),
    ]);
    const ok = settled.filter((s) => s.status === 'fulfilled');
    const forbidden = settled.filter((s) => s.status === 'rejected' && (s.reason as any)?.code === 'PIG_FORBIDDEN');
    expect(ok).toHaveLength(1);
    expect(forbidden).toHaveLength(2);
    expect(runs).toBe(1);
    expect(usedCountOf(engine, p.permitId)).toBe(1);
  });

  it('also defers consumption past getEnergyConstraint fallback branch', async () => {
    const engine = makeEngine();
    const registry = new CapabilityRegistry('node-A');
    let runs = 0;
    registry.register({
      capabilityId: 'pay.ec_fallback',
      nodeId: 'node-A',
      riskClass: 'local_write',
      checkEnergy: true,
      handler: async () => ({ ok: true, run: ++runs }),
    } as any);
    const state = { allowed: false };
    const gw = new CapabilityGateway({
      registry,
      policy: engine,
      energy: { getEnergyConstraint: async () => ({ allowed: state.allowed, soc: 20 }) },
      localNodeId: 'node-A',
    } as any);

    const params = { amount: 3 };
    const caller = { type: 'user', id: 'alice' } as any;
    const p = engine.issuePermit({ principal: { type: 'user', id: 'alice' }, action: 'pay.ec_fallback', params, aud: 'node-A', maxUses: 1 });

    await expectCode(gw.invoke('pay.ec_fallback', params, { permitTicket: p.permitId, caller }), 'PIG_ENERGY_CONSTRAINT');
    expect(runs).toBe(0);
    expect(usedCountOf(engine, p.permitId)).toBe(0);

    state.allowed = true;
    await expect(gw.invoke('pay.ec_fallback', params, { permitTicket: p.permitId, caller })).resolves.toEqual({ ok: true, run: 1 });
    expect(usedCountOf(engine, p.permitId)).toBe(1);
  });
});
