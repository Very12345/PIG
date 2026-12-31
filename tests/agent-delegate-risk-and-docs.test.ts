import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-24 agent.delegate riskClass metadata and Policy gate + F-25 concurrency doc accuracy', () => {
  it('registers agent.delegate as local_write (matching delegate_batch) and enforces Policy forbid before spawning child', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-agdeleg-risk-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => {
      await rt.stop();
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
    await rt.start();

    const list = rt.capabilities.list() as Array<{ capabilityId: string; riskClass?: string }>;
    const single = list.find((c) => c.capabilityId === 'agent.delegate');
    const batch = list.find((c) => c.capabilityId === 'agent.delegate_batch');
    expect(single?.riskClass).toBe('local_write');
    expect(batch?.riskClass).toBe('local_write');

    // Stub underlying child execution so test exercises real Gateway/Policy gate without spawning a live LLM child session
    let childCalls = 0;
    (rt as any).agent.delegate = async () => { childCalls++; return { status: 'succeeded', answer: 'child_ok' }; };

    const origAuthorize = (rt.policy as any).authorize.bind(rt.policy);
    const seenRisks: Array<{ action: string; riskClass: unknown }> = [];
    let forbidDelegate = false;
    (rt.policy as any).authorize = async (req: any) => {
      if (req?.action === 'agent.delegate') {
        seenRisks.push({ action: req.action, riskClass: req.riskClass });
        if (forbidDelegate) return { decision: 'forbid', allowed: false, reason: 'policy_forbids_delegation' };
      }
      return origAuthorize(req);
    };
    cleanups.push(() => { (rt.policy as any).authorize = origAuthorize; });

    const okOut: any = await rt.gateway.invoke('agent.delegate', { roleId: 'researcher', goal: 'summarize note' });
    expect(okOut).toMatchObject({ status: 'succeeded', answer: 'child_ok' });
    expect(childCalls).toBe(1);
    expect(seenRisks.length).toBe(1);
    expect(seenRisks[0]).toEqual({ action: 'agent.delegate', riskClass: 'local_write' });

    forbidDelegate = true;
    await expect(rt.gateway.invoke('agent.delegate', { roleId: 'researcher', goal: 'dangerous child task' })).rejects.toMatchObject({
      code: 'PIG_FORBIDDEN',
    });
    expect(childCalls).toBe(1); // forbidden delegation never reached child implementation
  }, 60_000);

  it('README and CONTRIBUTING no longer claim Workflow serial-only / missing Agent pool or imply attempt_id changes on resumeTask', () => {
    const readme = fs.readFileSync(path.join(process.cwd(), 'README.md'), 'utf8');
    const contrib = fs.readFileSync(path.join(process.cwd(), 'CONTRIBUTING.md'), 'utf8');

    expect(readme).not.toContain('Workflow 步骤调度仍为串行');
    expect(readme).not.toContain('尚无并行子 Agent 池');
    expect(readme).toContain('delegateBatch');
    expect(readme).toContain('`attempt_id` 建任务后不可变');

    expect(contrib).toContain('`attempt_changed` 控制帧**不适用**，刻意未实现');
    expect(contrib).toContain('`agent.delegate` 能力注册风险元数据修正为 `local_write`');
  });
});
