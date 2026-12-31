import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PolicyEngine } from '../src/index.js';

describe('F-78 Grant taskId ledger binding semantics (Task-bound only vs Persistent cross-task)', () => {
  it('Persistent grant is NOT locked to first caller taskId in grant_usage; Task grant enforces taskId and binds ledger', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-f78-pol-'));
    const engine = new PolicyEngine({ dbDir: dir });
    try {
      const nowIso = new Date().toISOString();
      engine.addGrant({ grantId: 'g_persist', principalPattern: '*', capability: 'f78.unit.cap', resource: '*', duration: 'Persistent', createdAt: nowIso });
      engine.addGrant({ grantId: 'g_task', principalPattern: '*', capability: 'f78.unit.cap', resource: '*', duration: 'Task', taskId: 'task-A', createdAt: nowIso });
      // Revoke g_task for the first two checks so g_persist is tested alone
      engine.revoke({ grantIds: ['g_task'] } as any);

      const principal = { type: 'user', id: 'u1' };
      const a1: any = await engine.authorize({ principal, action: 'f78.unit.cap', resource: 'f78.unit.cap', params: { n: 1 }, riskClass: 'external_side_effect', context: { taskId: 'task-A' } } as any);
      expect(a1.decision).toBe('policy_allow');
      const a2: any = await engine.authorize({ principal, action: 'f78.unit.cap', resource: 'f78.unit.cap', params: { n: 2 }, riskClass: 'external_side_effect', context: { taskId: 'task-B' } } as any);
      expect(a2.decision).toBe('policy_allow');
      expect(engine.getGrantUsage('g_persist')).toMatchObject({ bound_task_id: null });
      expect(engine.getGrantUsage('g_persist')!.used_count).toBeGreaterThanOrEqual(2);

      // Now un-revoke by re-adding g_task and test strict taskId boundary
      engine.addGrant({ grantId: 'g_task2', principalPattern: '*', capability: 'f78.unit.cap2', resource: '*', duration: 'Task', taskId: 'task-A', createdAt: nowIso });
      const tMatch: any = await engine.authorize({ principal, action: 'f78.unit.cap2', resource: 'f78.unit.cap2', params: { n: 1 }, riskClass: 'external_side_effect', context: { taskId: 'task-A' } } as any);
      expect(tMatch.decision).toBe('policy_allow');
      expect(tMatch.grantId).toBe('g_task2');
      const tOther: any = await engine.authorize({ principal, action: 'f78.unit.cap2', resource: 'f78.unit.cap2', params: { n: 1 }, riskClass: 'external_side_effect', context: { taskId: 'task-B' } } as any);
      expect(tOther.decision).not.toBe('policy_allow');
      const tNone: any = await engine.authorize({ principal, action: 'f78.unit.cap2', resource: 'f78.unit.cap2', params: { n: 1 }, riskClass: 'external_side_effect', context: {} } as any);
      expect(tNone.decision).not.toBe('policy_allow');
      // Top-level req.taskId also works via merged grant context
      const tTop: any = await engine.authorize({ principal, action: 'f78.unit.cap2', resource: 'f78.unit.cap2', taskId: 'task-A', params: { n: 1 }, riskClass: 'external_side_effect' } as any);
      expect(tTop.decision).toBe('policy_allow');
      expect(engine.getGrantUsage('g_task2')).toMatchObject({ bound_task_id: 'task-A' });
    } finally {
      try { engine.close(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
});
