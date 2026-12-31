import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function makeRt(nodeId: string): Promise<NodeRuntime> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-drelay-'));
  cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const rt = new NodeRuntime({ dataDir: dir, nodeId });
  cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
  await rt.start();
  return rt;
}

async function findWorkingLanBase(portNum: number): Promise<string | null> {
  const candidates: string[] = [];
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const ni of infos || []) {
      if (ni.family === 'IPv4' && !ni.internal && !ni.address.startsWith('169.254.') && !ni.address.startsWith('198.18.')) {
        candidates.push(`http://${ni.address}:${portNum}`);
      }
    }
  }
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const ni of infos || []) {
      if (ni.family === 'IPv4' && !ni.internal && !ni.address.startsWith('169.254.')) {
        const u = `http://${ni.address}:${portNum}`;
        if (!candidates.includes(u)) candidates.push(u);
      }
    }
  }
  for (const u of candidates) {
    try {
      const r = await fetch(`${u}/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return u;
    } catch { /* try next */ }
  }
  return null;
}

describe('F-69 Signed Display document peer relay over real HTTP Track A (cross-machine Display peer boundary)', () => {
  it('validates action, URL userinfo/scheme/non-loopback http and timeout bounds before any network fetch', async () => {
    let calls = 0;
    const fakeFetch = (async () => { calls++; throw new Error('must not fetch'); }) as unknown as typeof fetch;
    const rt = await makeRt('node_relay_val');
    for (const badAction of ['delete', 'drop', '', 'open?x=1']) {
      await expect(rt.relayDisplayDocumentToPeer('http://127.0.0.1:1234', badAction, {}, { fetchFn: fakeFetch })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    }
    for (const badUrl of ['file:///etc/passwd', 'ftp://127.0.0.1/x', 'http://user:pw@127.0.0.1:1234', 'not-a-url', 'http://192.0.2.44:1234']) {
      await expect(rt.relayDisplayDocumentToPeer(badUrl, 'open', { documentId: 'd' }, { fetchFn: fakeFetch, allowInsecureHttp: false })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    }
    await expect(rt.relayDisplayDocumentToPeer('http://127.0.0.1:1234', 'open', {}, { fetchFn: fakeFetch, timeoutMs: 10 })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    expect(calls).toBe(0);
  }, 60_000);

  it('delivers real Ed25519 signed open/patch/close over non-loopback LAN Track A to peer Display, rejects untrusted peer & replay, maps 409 PIG_CONFLICT', async (ctx) => {
    const rtA = await makeRt('node_display_sender_a');
    const rtB = await makeRt('node_display_peer_b');
    const rtUntrusted = await makeRt('node_display_untrusted_c');

    const srvB = await rtB.startHttpServer(0, '0.0.0.0');
    const lanBase = await findWorkingLanBase(srvB.port);
    if (!lanBase) return ctx.skip(); // requires a non-loopback IPv4 interface (present on CI runners & dev hosts)

    // Non-loopback http without explicit allowInsecureHttp fails closed client-side before network
    await expect(rtA.relayDisplayDocumentToPeer(lanBase, 'open', { documentId: 'x' })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });

    // Pair sender public key into receiver's real trust store (and untrusted sender NOT added)
    (rtB.remote as any).addManualTrustedPeer({ nodeId: rtA.nodeId, publicKeyPem: rtA.remote.publicKeyPem });

    const captured: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const spyFetch: typeof fetch = async (url, init) => {
      captured.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) }, body: String(init?.body ?? '') });
      return globalThis.fetch(url, init);
    };

    // 1) open over LAN Track A
    const openRes = await rtA.relayDisplayDocumentToPeer(lanBase, 'open', {
      documentId: 'doc_lan_peer_1', title: 'Peer Doc', content: 'hello peer', targetScreens: ['screen-L'],
    }, { allowInsecureHttp: true, fetchFn: spyFetch });
    expect(openRes.ok).toBe(true);
    expect(openRes.document).toMatchObject({ documentId: 'doc_lan_peer_1', rev: 1, content: 'hello peer' });
    expect(rtB.display.getDocument('doc_lan_peer_1')?.content).toBe('hello peer');
    expect(rtA.display.getDocument('doc_lan_peer_1')).toBeNull(); // open relay is outbound to peer (did not silently duplicate locally)

    // Untrusted third node over same non-loopback URL is rejected by Track A (proves Track A actually ran, not loopback bypass)
    await expect(rtUntrusted.relayDisplayDocumentToPeer(lanBase, 'open', {
      documentId: 'doc_evil_peer', content: 'evil',
    }, { allowInsecureHttp: true })).rejects.toMatchObject({ code: 'PIG_UNAUTHENTICATED' });
    expect(rtB.display.getDocument('doc_evil_peer')).toBeNull();

    // 2) patch rev 1 -> 2, capture signed HTTP request
    const patchRes = await rtA.relayDisplayDocumentToPeer(lanBase, 'patch', {
      documentId: 'doc_lan_peer_1', baseRev: 1, ops: [{ op: 'insert', offset: 10, text: '!' }],
    }, { allowInsecureHttp: true, fetchFn: spyFetch });
    expect(patchRes.document?.rev).toBe(2);

    // Replay exact captured signed patch HTTP request -> nonce already consumed by Track A -> 401 replay rejected, rev stays 2
    const lastCaptured = captured[captured.length - 1]!;
    const replayRes = await fetch(lastCaptured.url, { method: 'POST', headers: lastCaptured.headers, body: lastCaptured.body });
    expect(replayRes.status).toBe(401);
    expect(rtB.display.getDocument('doc_lan_peer_1')?.rev).toBe(2);

    // 3) stale baseRev=1 patch -> remote 409 PIG_CONFLICT surfaced locally as PIG_CONFLICT (never fake ok)
    await expect(rtA.relayDisplayDocumentToPeer(lanBase, 'patch', {
      documentId: 'doc_lan_peer_1', baseRev: 1, ops: [{ op: 'insert', offset: 0, text: 'stale' }],
    }, { allowInsecureHttp: true })).rejects.toMatchObject({ code: 'PIG_CONFLICT' });
    expect(rtB.display.getDocument('doc_lan_peer_1')?.content).toBe('hello peer!');
    expect(rtB.display.getDocument('doc_lan_peer_1')?.rev).toBe(2);

    // 4) close via relay
    const closeRes = await rtA.relayDisplayDocumentToPeer(lanBase, 'close', { documentId: 'doc_lan_peer_1', baseRev: 2 }, { allowInsecureHttp: true });
    expect(closeRes.ok).toBe(true);
    expect(rtB.display.getDocument('doc_lan_peer_1')?.status).toBe('closed');
  }, 90_000);

  it('network failure to closed loopback port and non-JSON 502 both surface honest PIG_UPSTREAM_ERROR (never ok:true)', async () => {
    const rt = await makeRt('node_relay_err');
    const tmp = http.createServer();
    await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', () => r()));
    const port = (tmp.address() as { port: number }).port;
    await new Promise<void>((r) => tmp.close(() => r()));
    await expect(rt.relayDisplayDocumentToPeer(`http://127.0.0.1:${port}`, 'open', { documentId: 'd' }, { timeoutMs: 3000 })).rejects.toMatchObject({ code: 'PIG_UPSTREAM_ERROR' });

    const badSrv = http.createServer((_req, res) => { res.writeHead(502, { 'content-type': 'text/plain' }); res.end('Bad Gateway'); });
    await new Promise<void>((r) => badSrv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => badSrv.close(() => r())));
    const bport = (badSrv.address() as { port: number }).port;
    await expect(rt.relayDisplayDocumentToPeer(`http://127.0.0.1:${bport}`, 'open', { documentId: 'd' })).rejects.toMatchObject({ code: 'PIG_UPSTREAM_ERROR' });
  }, 30_000);
});
