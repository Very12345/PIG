import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProviderCore } from '../src/index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) { try { cleanups.pop()!(); } catch { /* ignore */ } }
});

function makeMockFetch(callLog: string[]): typeof fetch {
  return (async (url: any) => {
    const u = String(url);
    callLog.push(u);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'm1',
        choices: [{ message: { role: 'assistant', content: 'reply from ' + u } }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      }),
      text: async () => '',
    } as any;
  }) as typeof fetch;
}

const BASE_CONFIGS = [
  { providerId: 'p_exp', type: 'openai-compatible', baseUrl: 'https://api-exp.test/v1', models: ['m1'], defaultModel: 'm1' },
  { providerId: 'p_cheap', type: 'openai-compatible', baseUrl: 'https://api-cheap.test/v1', models: ['m1'], defaultModel: 'm1' },
  { providerId: 'p_unpriced', type: 'openai-compatible', baseUrl: 'https://api-unpriced.test/v1', models: ['m1'], defaultModel: 'm1' },
];

describe('F-05 Provider daily token quota ledger and explicit-price cost accounting', () => {
  it('never fabricates cost for unknown prices, ranks known prices only on opt-in, fails over on quota and persists restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-prov-quota-'));
    const usageDbPath = path.join(dir, 'usage.db');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const callLog: string[] = [];
    const fetchFn = makeMockFetch(callLog);

    const pc = new ProviderCore({ configs: BASE_CONFIGS, fetchFn, usageDbPath });
    cleanups.push(() => pc.close());

    // 1. Unpriced provider call -> costStatus unknown_price and estimatedCostUsd null (NOT 0)
    const uRes = await pc.complete({ providerId: 'p_unpriced', messages: [{ role: 'user', content: 'hi' }] });
    expect(uRes.providerId).toBe('p_unpriced');
    const uRow = pc.getProviderQuotaLedger({ providerId: 'p_unpriced' })[0];
    expect(uRow).toMatchObject({ totalTokens: 150, callCount: 1, unpricedCallCount: 1, estimatedCostUsd: null, costStatus: 'unknown_price' });

    // 2. Cost opt-in ranking: explicit cheap first, explicit expensive second, unpriced last (never assumed cheap)
    pc.setProviderQuotaPolicy('p_exp', { inputPerMillionUsd: 10, outputPerMillionUsd: 30 });
    pc.setProviderQuotaPolicy('p_cheap', { inputPerMillionUsd: 2, outputPerMillionUsd: 6 });
    const costRank = pc.collectCandidates({ preferOwned: false, optimizeCost: true });
    expect(costRank.map((c) => c.target.providerId)).toEqual(['p_cheap', 'p_exp', 'p_unpriced']);
    // Default ranking without optimizeCost keeps prior order (no silent behavior change)
    const defaultRank = pc.collectCandidates({ preferOwned: false });
    expect(defaultRank.map((c) => c.target.providerId)).toEqual(['p_exp', 'p_cheap', 'p_unpriced']);

    // 3. Explicit priced call cost: (100*10 + 50*30) / 1e6 = $0.0025
    await pc.complete({ providerId: 'p_exp', messages: [{ role: 'user', content: 'hi' }] });
    const expRow = pc.getProviderQuotaLedger({ providerId: 'p_exp' })[0];
    expect(expRow.costStatus).toBe('priced');
    expect(expRow.estimatedCostUsd).toBeCloseTo(0.0025, 9);
    expect(expRow.totalTokens).toBe(150);

    // Priced p_cheap call at 2/6 per 1M: (100*2 + 50*6)/1e6 = $0.0005
    await pc.complete({ providerId: 'p_cheap', messages: [{ role: 'user', content: 'hi' }] });

    // 4. Quota exhaustion + failover: cap p_exp dailyTokenLimit at 100 (already used 150) -> automatic failover to p_cheap
    pc.setProviderQuotaPolicy('p_exp', { dailyTokenLimit: 100 });
    expect(pc.getProviderDailyQuotaStatus('p_exp', 'm1').exceeded).toBe(true);
    const beforeExpCalls = callLog.filter((u) => u.includes('api-exp')).length;
    const failoverRes = await pc.complete({ preferOwned: false, messages: [{ role: 'user', content: 'failover please' }] });
    expect(failoverRes.providerId).toBe('p_cheap');
    expect(callLog.filter((u) => u.includes('api-exp')).length).toBe(beforeExpCalls);

    // Requesting ONLY exhausted p_exp explicitly throws PIG_RESOURCE_EXHAUSTED (not generic fake failure)
    await expect(pc.complete({ providerId: 'p_exp', messages: [{ role: 'user', content: 'direct' }] })).rejects.toMatchObject({ code: 'PIG_RESOURCE_EXHAUSTED' });

    // 5. Restart persistence: close & reopen ProviderCore with same usageDbPath -> quota policy, usage & cost survive
    pc.close();
    const pc2 = new ProviderCore({ configs: BASE_CONFIGS, fetchFn, usageDbPath });
    cleanups.push(() => pc2.close());
    expect(pc2.getProviderDailyQuotaStatus('p_exp', 'm1')).toMatchObject({ exceeded: true, usedTokens: 150, dailyTokenLimit: 100 });
    const ledgerAfter = pc2.getProviderQuotaLedger();
    expect(ledgerAfter.find((r) => r.providerId === 'p_unpriced')?.estimatedCostUsd).toBeNull();
    expect(ledgerAfter.find((r) => r.providerId === 'p_exp' && r.modelId === 'm1')?.estimatedCostUsd).toBeCloseTo(0.0025, 9);
    expect(ledgerAfter.find((r) => r.providerId === 'p_cheap')?.costStatus).toBe('priced');
  }, 30_000);
});
