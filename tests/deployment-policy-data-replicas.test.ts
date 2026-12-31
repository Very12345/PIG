import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { planNamespaceReplicaPolicies } from '../packages/runtime/src/deployment-policy.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function makeRt(dir?: string): Promise<{ rt: NodeRuntime; dataDir: string }> {
  const dataDir = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pid-drep-'));
  if (!dir) cleanups.push(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const rt = new NodeRuntime({ dataDir });
  cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
  return { rt, dataDir };
}

describe('F-68 DeploymentPolicy dataReplicaCount wired into DataCore namespace storage policy (safe dryRun + explicit namespaces)', () => {
  it('pure planner and dryRun default never mutate namespace storage policies; non-dry without explicit namespaces or approvedBy fails closed', async () => {
    const items = planNamespaceReplicaPolicies(3, [
      { namespace: 'a', exists: true, currentNsReplicaCount: 1 },
      { namespace: 'b', exists: true, currentNsReplicaCount: 3 },
      { namespace: 'c', exists: false, currentNsReplicaCount: null },
    ]);
    expect(items.map((i) => i.plannedAction)).toEqual(['set_namespace_replica_count', 'already_matches', 'set_namespace_replica_count']);
    expect(() => planNamespaceReplicaPolicies(0, [])).toThrowError(/1\.\.16/);

    const { rt } = await makeRt();
    await rt.start();
    rt.data.ensureNamespace('ns-a');
    rt.data.ensureNamespace('ns-b');
    rt.data.setNamespaceStoragePolicy('ns-b', { replicaCount: 1 });
    rt.setDeploymentPolicy({ mode: 'local_grid', dataReplicaCount: 3 });

    const dry: any = await rt.applyDataReplicaPolicy(); // dryRun defaults true
    expect(dry.dryRun).toBe(true);
    expect(dry.targetReplicaCount).toBe(3);
    expect(dry.plan.length).toBe(2);
    expect(dry.applied).toEqual([]);
    expect(rt.data.getNamespaceStoragePolicy('ns-b').replicaCount).toBe(1); // unchanged by dryRun

    // Non-dry without explicit namespaces -> PIG_INVALID_ARGUMENT, ns-b unchanged
    await expect(async () => rt.applyDataReplicaPolicy({ dryRun: false, approvedBy: 'admin-1' } as any)).rejects.toThrowError(/namespaces/);
    expect(rt.data.getNamespaceStoragePolicy('ns-b').replicaCount).toBe(1);

    // Non-dry with explicit namespaces but missing approvedBy -> rejected
    await expect(async () => rt.applyDataReplicaPolicy({ dryRun: false, namespaces: ['ns-a'] } as any)).rejects.toThrowError(/approvedBy/);
    expect(rt.data.getNamespaceStoragePolicy('ns-a').replicaCount ?? null).toBeNull();
  }, 60_000);

  it('non-dry apply on explicit namespaces updates real DataCore policy, desiredReplicaCount, SQLite/manifest persistence, without faking persistent replicas', async () => {
    const { rt, dataDir } = await makeRt();
    await rt.start();
    rt.data.ensureNamespace('ns-a');
    rt.data.ensureNamespace('ns-b');
    rt.data.setNamespaceStoragePolicy('ns-b', { replicaCount: 1 });
    rt.setDeploymentPolicy({ mode: 'local_grid', dataReplicaCount: 3 });

    const objMeta: any = rt.data.createObject(
      { namespace: 'ns-a', logicalPath: '/note.txt', kind: 'note', data: 'replica policy target test', mimeType: 'text/plain' },
      'local-user',
    );
    const beforeDetail: any = (rt.data as any).localStorageStatusDetail('ns-a', objMeta.objectId);
    expect(beforeDetail.desiredReplicaCount).toBe(0); // default policy had no replicaCount

    const res: any = await rt.applyDataReplicaPolicy({ dryRun: false, namespaces: ['ns-a'], approvedBy: 'ops-admin' });
    expect(res.dryRun).toBe(false);
    expect(res.applied).toHaveLength(1);
    expect(res.applied[0]).toMatchObject({ namespace: 'ns-a', beforeReplicaCount: null, afterReplicaCount: 3, matchesTarget: true });
    expect(res.summary).toEqual({ appliedCount: 1, failedCount: 0 });

    expect(rt.data.getNamespaceStoragePolicy('ns-a').replicaCount).toBe(3);
    expect(rt.data.getNamespaceStoragePolicy('ns-b').replicaCount).toBe(1); // untouched namespace preserved

    const afterDetail: any = (rt.data as any).localStorageStatusDetail('ns-a', objMeta.objectId);
    expect(afterDetail.desiredReplicaCount).toBe(3);
    // Honest: desired count is 3, actual persistent placement count is NOT faked to 3 on a single node
    expect(typeof afterDetail.persistentReplicaCount).toBe('number');
    expect(afterDetail.persistentReplicaCount).toBeLessThan(3);

    // Re-run plan marks ns-a already_matches
    const dry2: any = await rt.applyDataReplicaPolicy({ namespaces: ['ns-a', 'ns-b'] });
    expect(dry2.plan.find((p: any) => p.namespace === 'ns-a').plannedAction).toBe('already_matches');

    await rt.stop();
    // Fresh runtime instance on same dataDir sees persisted replica policy (not in-memory only)
    const rt2 = new NodeRuntime({ dataDir });
    cleanups.push(async () => { try { await rt2.stop(); } catch { /* ignore */ } });
    expect(rt2.data.getNamespaceStoragePolicy('ns-a').replicaCount).toBe(3);
    expect(rt2.data.getNamespaceStoragePolicy('ns-b').replicaCount).toBe(1);
  }, 90_000);

  it('HTTP GET/POST /v1/deployment-policy/data-replicas scope, dryRun default, explicit namespaces and persistence; plan/apply expose dataReplicaPlan', async () => {
    expect(requiredScopeForRequest('GET', '/v1/deployment-policy/data-replicas')).toBe('cores:read');
    expect(requiredScopeForRequest('POST', '/v1/deployment-policy/data-replicas')).toBe('admin');
    const spec = JSON.parse(fs.readFileSync('docs/api/openapi.json', 'utf8'));
    expect(spec.paths['/v1/deployment-policy/data-replicas']?.get && spec.paths['/v1/deployment-policy/data-replicas']?.post).toBeTruthy();

    const { rt } = await makeRt();
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    rt.setDeploymentPolicy({ mode: 'local_grid', dataReplicaCount: 4 });
    rt.data.ensureNamespace('ns-existing');

    const g = await (await fetch(`${srv.url}/v1/deployment-policy/data-replicas`)).json() as any;
    expect(g.ok).toBe(true);
    expect(g.dryRun).toBe(true);
    expect(g.targetReplicaCount).toBe(4);

    // Dry-run apply via POST on non-existent namespace must NOT create the namespace
    const dryPost = await fetch(`${srv.url}/v1/deployment-policy/data-replicas`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ namespaces: ['ns-new-lazy'] }),
    });
    expect(dryPost.status).toBe(200);
    expect((await dryPost.json() as any).dryRun).toBe(true);
    expect(rt.data.listNamespaces()).not.toContain('ns-new-lazy');

    // Non-dry without namespaces -> 400
    const badPost = await fetch(`${srv.url}/v1/deployment-policy/data-replicas`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: false, approvedBy: 'admin' }),
    });
    expect(badPost.status).toBe(400);

    // Real apply on explicit namespaces
    const applyRes = await fetch(`${srv.url}/v1/deployment-policy/data-replicas`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: false, namespaces: ['ns-existing'], approvedBy: 'ops' }),
    });
    expect(applyRes.status).toBe(200);
    expect((await applyRes.json() as any).applied[0]).toMatchObject({ afterReplicaCount: 4, matchesTarget: true });
    expect(rt.data.getNamespaceStoragePolicy('ns-existing').replicaCount).toBe(4);

    // General /v1/deployment-policy/plan and /apply also expose read-only dataReplicaPlan
    const planOut = await (await fetch(`${srv.url}/v1/deployment-policy/plan`)).json() as any;
    expect(Array.isArray(planOut.dataReplicaPlan)).toBe(true);
    const plItem = planOut.dataReplicaPlan.find((p: any) => p.namespace === 'ns-existing');
    expect(plItem.plannedAction).toBe('already_matches');
  }, 60_000);
});
