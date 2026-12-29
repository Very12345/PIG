import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentCore } from '../packages/agent-core/src/index.js';

const dirs: string[] = [];
const agents: AgentCore[] = [];

afterEach(() => {
  for (const a of agents) { try { (a as any).db?.close?.(); } catch {} }
  agents.length = 0;
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 3 }); } catch {} }
});

function makeAgent(maxConcurrentChildren = 4): { agent: AgentCore; roleId: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ag-batch-'));
  dirs.push(dir);
  const agent = new AgentCore({
    nodeId: 'node_test_agent',
    dataDir: dir,
    maxConcurrentChildren,
    maxChildTokens: 500,
  } as any);
  agents.push(agent);
  const roles = agent.listRoles();
  const roleId = roles[0]?.roleId || 'researcher';
  return { agent, roleId };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe('T-02 Agent bounded delegation pool & atomic budget reservation', () => {
  it('runs tasks concurrently bounded by maxConcurrency and preserves input order', async () => {
    const { agent, roleId } = makeAgent(2);
    let active = 0;
    let peakActive = 0;
    (agent as any).runLoop = async (sessionId: string) => {
      active++;
      peakActive = Math.max(peakActive, active);
      await sleep(180);
      active--;
      return { status: 'succeeded', answer: 'ans:' + sessionId, turns: 1, toolCalls: 0 };
    };
    const t0 = Date.now();
    const batch = await agent.delegateBatch({
      tasks: [
        { roleId, goal: 'g1' },
        { roleId, goal: 'g2' },
        { roleId, goal: 'g3' },
      ],
      maxConcurrency: 2,
    });
    const elapsed = Date.now() - t0;
    expect(peakActive).toBe(2);
    expect(elapsed).toBeLessThan(650);
    expect(batch.status).toBe('succeeded');
    expect(batch.results.map(r => String(r.answer).startsWith('ans:'))).toEqual([true, true, true]);
    // Confirm result order matches task order via delegation goals in DB
    const goals = batch.results.map(r => (agent as any).getRow(r.sessionId).goal);
    expect(goals).toEqual(['g1', 'g2', 'g3']);
  }, 20_000);

  it('atomically reserves parent token budget so concurrent children cannot overdraw it, and releases reservations after completion', async () => {
    const { agent, roleId } = makeAgent(6);
    const parentSession = agent.createAgentSession({ goal: 'parent', budget: { maxTokens: 300 } } as any);
    let executedCount = 0;

    (agent as any).runLoop = async (sessionId: string) => {
      executedCount++;
      // Read effective child token budget from DB and verify it never exceeds the reservation window
      const row = (agent as any).getRow(sessionId);
      expect(Number(row.token_budget)).toBeGreaterThan(0);
      expect(Number(row.token_budget)).toBeLessThanOrEqual(150);
      await sleep(150);
      // Simulate token consumption written to child session tokens_used
      (agent as any).db.raw.prepare('UPDATE agent_sessions SET tokens_used = ? WHERE session_id = ?').run(90, sessionId);
      return { status: 'succeeded', answer: 'ok', turns: 1, toolCalls: 0 };
    };

    const batch = await agent.delegateBatch({
      tasks: Array.from({ length: 5 }, (_, i) => ({ roleId, goal: 'task-' + i, tokenBudget: 150, parentSessionId: parentSession })),
      maxConcurrency: 5,
    });

    // Parent budget 300 with each child reserving 150 => at most 2 children can be granted budget concurrently!
    expect(batch.rejectedCount).toBeGreaterThanOrEqual(1);
    const succeeded = batch.results.filter(r => r.status === 'succeeded');
    expect(succeeded.length).toBeLessThanOrEqual(2);
    expect(executedCount).toBe(succeeded.length);
    for (const r of batch.results) {
      if (r.status === 'rejected_token_budget') {
        expect(r.sessionId).toBeUndefined();
      }
    }

    // After completion all reservations must be released (token_reserved back to 0)
    const parentRow = (agent as any).getRow(parentSession);
    expect(Number(parentRow.token_reserved)).toBe(0);
  }, 20_000);

  it('rejects external depth spoofing per item and aggregates partial status honestly', async () => {
    const { agent, roleId } = makeAgent(4);
    (agent as any).runLoop = async () => ({ status: 'succeeded', answer: 'ok', turns: 1, toolCalls: 0 });
    const batch = await agent.delegateBatch({
      tasks: [
        { roleId, goal: 'legit' },
        { roleId, goal: 'spoof', depth: 2 },
      ],
    });
    expect(batch.results[0].status).toBe('succeeded');
    expect(batch.results[1].status).toBe('rejected_depth_spoof');
    expect(batch.status).toBe('partial');
    expect(batch.rejectedCount).toBe(1);
  }, 15_000);
});
