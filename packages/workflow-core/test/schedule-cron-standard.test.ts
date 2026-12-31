import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { WorkflowEngine } from '../src/index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) { try { cleanups.pop()!(); } catch { /* ignore */ } }
});

function makeEngine(): WorkflowEngine {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-f79-wf-'));
  const db = new SqliteDb(path.join(dir, 'wf.db'));
  const engine = new WorkflowEngine({ db, nodeId: 'node_cron_f79', gateway: { invoke: async () => ({ ok: true }) } });
  cleanups.push(() => {
    try { (engine as any).stopTriggerTimer?.(); } catch { /* ignore */ }
    try { (engine as any).close?.(); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return engine;
}

describe('F-79 Workflow scheduleTrigger standard cron and re-schedule nextRunAt update', () => {
  it('rejects out-of-range/invalid cron fields with field-specific PIG_INVALID_ARGUMENT and writes no trigger row', () => {
    const engine = makeEngine();
    for (const expr of ['0 25 * * *', '60 8 * * *', '*/0 8 * * *', '0 8 * 13 *']) {
      let err: any;
      try { engine.scheduleTrigger({ triggerId: 'bad1', type: 'cron', cron: expr, dag: [{ stepId: 's1', kind: 'noop' }] } as any); } catch (e) { err = e; }
      expect(err, expr).toBeTruthy();
      expect(err.code).toBe('PIG_INVALID_ARGUMENT');
      expect(String(err.message)).not.toContain('no occurrence within a year');
      expect(String(err.message)).not.toContain('一年内无有效触发时间');
    }
    expect(engine.listTriggers()).toHaveLength(0);
  });

  it('recomputes nextRunAt when scheduleTrigger updates an existing trigger cron expression (instead of keeping stale next_run_at)', () => {
    const engine = makeEngine();
    const rare = engine.scheduleTrigger({ triggerId: 'tr_edit', type: 'cron', cron: '0 3 15 6 *', dag: [{ stepId: 's1', kind: 'noop' }] } as any);
    expect(Number(rare.nextRunAt)).toBeGreaterThan(Date.now() + 86_400_000); // next June 15 is at least a day away (or fails if <1d away)

    // Update cron to every 5 minutes -> nextRunAt must be within ~5 min from now, not old far-away date
    const updated = engine.scheduleTrigger({ triggerId: 'tr_edit', type: 'cron', cron: '*/5 * * * *', dag: [{ stepId: 's1', kind: 'noop' }] } as any);
    expect(Number(updated.nextRunAt)).toBeLessThanOrEqual(Date.now() + 5 * 60_000 + 5_000);
    expect(Number(updated.nextRunAt)).toBeGreaterThan(Date.now());

    // Unchanged schedule on identical spec keeps existing nextRunAt (no accidental reset)
    const same = engine.scheduleTrigger({ triggerId: 'tr_edit', type: 'cron', cron: '*/5 * * * *', dag: [{ stepId: 's1', kind: 'noop' }] } as any);
    expect(Number(same.nextRunAt)).toBe(Number(updated.nextRunAt));
  });
});
