import { describe, it, expect } from 'vitest';
import { SearchCore } from '../packages/runtime/src/search-core.js';

describe('F-52 SearchCore knowledge conflict / stale_index / DataFlow metadata preservation', () => {
  it('forwards includeConflicted opt-in and preserves conflict markers, stale_index and DataFlow in unified result metadata', async () => {
    const searchCalls: any[] = [];
    const stubDataCore = {
      search: (opts: any) => {
        searchCalls.push(opts);
        if (opts.includeConflicted === true) {
          return [
            {
              objectId: 'o-conflict', namespace: 'docs', text: 'conflicted knowledge body', score: 0.7,
              conflict: true, conflictStatus: 'conflicted',
              conflictWarning: 'Object o-conflict has unresolved merge conflicts',
              meta: { conflictStatus: 'conflicted', dataFlow: 'owned_nodes_only' },
            },
            {
              objectId: 'o-stale', namespace: 'docs', text: 'stale index knowledge body', score: 0.6,
              stale_index: true, dataFlow: 'public_ok', meta: { dataFlow: 'public_ok' },
            },
          ];
        }
        return [];
      },
    };
    const sc = new SearchCore({ dataCore: stubDataCore });
    const res = await sc.search({ query: 'knowledge', sources: ['knowledge'], includeConflicted: true });
    expect(searchCalls[0]).toMatchObject({ includeConflicted: true });
    expect(res.failedSources).toEqual([]);
    expect(res.results).toHaveLength(2);

    const cHit = res.results.find((r) => r.metadata?.objectId === 'o-conflict')!;
    expect(cHit).toBeDefined();
    expect(cHit.metadata).toMatchObject({
      conflict: true,
      conflictStatus: 'conflicted',
      conflictWarning: 'Object o-conflict has unresolved merge conflicts',
      dataFlow: 'owned_nodes_only',
    });
    const sHit = res.results.find((r) => r.metadata?.objectId === 'o-stale')!;
    expect(sHit.metadata).toMatchObject({ stale_index: true, dataFlow: 'public_ok' });

    // Default call never forces includeConflicted=true (fail-safe default preserved)
    const scDefault = new SearchCore({ dataCore: stubDataCore });
    const defRes = await scDefault.search({ query: 'knowledge', sources: ['knowledge'] });
    expect(searchCalls[searchCalls.length - 1].includeConflicted).toBeUndefined();
    expect(defRes.results).toHaveLength(0);
  });
});
