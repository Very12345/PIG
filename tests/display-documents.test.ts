import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { applyDisplayDocumentOps } from '../packages/display-core/src/documents.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-47/F-48 Display cross-device document interface with rev-checked atomic patches and screen-targeted SSE', () => {
  it('pure patch ops apply sequentially and reject out-of-range batch atomically without touching input string', () => {
    const base = 'Hello world';
    const next = applyDisplayDocumentOps(base, [
      { op: 'replace', start: 0, end: 5, text: 'PIG!' },        // 'PIG! world' (len 10)
      { op: 'insert', offset: 4, text: ' Grid' },                 // 'PIG! Grid world'
      { op: 'delete', start: 0, end: 5 },                         // 'Grid world'
    ]);
    expect(next).toBe('Grid world');
    expect(base).toBe('Hello world'); // pure

    expect(() => applyDisplayDocumentOps(base, [
      { op: 'insert', offset: 0, text: 'SHOULD_NOT_PERSIST' },
      { op: 'replace', start: 999, end: 1000, text: 'bad' },
    ])).toThrow();
    expect(base).toBe('Hello world');
  });

  it('DisplayCore rev-checked lifecycle persists in SQLite, blocks stale/conflicting/closed ops and routes live UI events only to target screens', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-doc-lc-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();

    const eventsA: any[] = [];
    const eventsB: any[] = [];
    const unsubA = rt.display.subscribeUi((ev) => { if (String(ev.type).startsWith('document.')) eventsA.push(ev); }, { screenId: 'screen-A' });
    const unsubB = rt.display.subscribeUi((ev) => { if (String(ev.type).startsWith('document.')) eventsB.push(ev); }, { screenId: 'screen-B' });
    cleanups.push(() => { unsubA(); unsubB(); });

    const doc1 = rt.display.pushDocument({
      documentId: 'doc_lecture1', title: '量子统计讲义', content: 'Hello world', mimeType: 'text/markdown', targetScreens: ['screen-A'],
    });
    expect(doc1.rev).toBe(1);
    expect(doc1.status).toBe('open');
    expect(eventsA.length).toBe(1);
    expect(eventsA[0].type).toBe('document.open');
    expect(eventsB.length).toBe(0); // screen-B never saw document targeted at screen-A

    const p1 = rt.display.patchDocument('doc_lecture1', { baseRev: 1, ops: [{ op: 'replace', start: 0, end: 5, text: 'PIG!' }] });
    expect(p1.rev).toBe(2);
    expect(p1.content).toBe('PIG! world');

    // Stale baseRev -> PIG_CONFLICT and NO event emitted, stored content unchanged
    expect(() => rt.display.patchDocument('doc_lecture1', { baseRev: 1, ops: [{ op: 'insert', offset: 0, text: 'X' }] })).toThrow();
    let conflictCode: string | undefined;
    try { rt.display.patchDocument('doc_lecture1', { baseRev: 1, ops: [] }); } catch (e: any) { conflictCode = e?.code; }
    expect(conflictCode).toBe('PIG_CONFLICT');
    expect(eventsA.filter((e) => e.type === 'document.patch').length).toBe(1);

    // Multi-op batch where 2nd op out of range -> atomic rollback, content & rev unchanged, zero event
    try { rt.display.patchDocument('doc_lecture1', { baseRev: 2, ops: [{ op: 'insert', offset: 0, text: 'TEMP' }, { op: 'delete', start: 500, end: 600 }] }); } catch (e: any) { expect(e.code).toBe('PIG_INVALID_ARGUMENT'); }
    expect(rt.display.getDocument('doc_lecture1')!.content).toBe('PIG! world');
    expect(rt.display.getDocument('doc_lecture1')!.rev).toBe(2);

    // replaceDocument + closeDocument -> closed rejects further patches
    const rep = rt.display.replaceDocument('doc_lecture1', { baseRev: 2, content: '全量恢复内容 v3' });
    expect(rep.rev).toBe(3);
    expect(rep.content).toBe('全量恢复内容 v3');
    const closed = rt.display.closeDocument('doc_lecture1', { baseRev: 3 });
    expect(closed.status).toBe('closed');
    expect(closed.rev).toBe(4);
    expect(rt.display.listDocuments().length).toBe(0); // open-only by default
    expect(rt.display.listDocuments({ includeClosed: true }).length).toBe(1);
    let closedErr: string | undefined;
    try { rt.display.patchDocument('doc_lecture1', { baseRev: 4, ops: [{ op: 'insert', offset: 0, text: 'x' }] }); } catch (e: any) { closedErr = e?.code; }
    expect(closedErr).toBe('PIG_PRECONDITION_FAILED');

    // Untargeted pushDocument (no targetScreens) -> broadcast to screen-B too
    rt.display.pushDocument({ title: '广播文稿', content: 'everyone sees this' });
    expect(eventsB.some((e) => e.type === 'document.open')).toBe(true);
  }, 60_000);

  it('HTTP document routes + real SSE /v1/display/events?screenId= deliver open & incremental patch to target screen only, with 409 conflict codes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-doc-http-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    expect(requiredScopeForRequest('GET', '/v1/display/documents')).toBe('cores:read');
    for (const sub of ['open', 'patch', 'replace', 'close']) {
      expect(requiredScopeForRequest('POST', `/v1/display/documents/${sub}`)).toBe('admin');
    }

    const openSse = async (screenId: string) => {
      const ac = new AbortController();
      cleanups.push(() => { try { ac.abort(); } catch {} });
      const res = await fetch(`${srv.url}/v1/display/events?screenId=${encodeURIComponent(screenId)}`, { signal: ac.signal });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      const seenTypes: string[] = [];
      let buf = '';
      const pump = (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const parts = buf.split('\n\n');
            buf = parts.pop() || '';
            for (const part of parts) {
              const dm = part.match(/^data:\s*(.*)$/m);
              if (dm) {
                try { const j = JSON.parse(dm[1]); if (j.type) seenTypes.push(String(j.type)); } catch { /* ignore */ }
              }
            }
          }
        } catch { /* aborted */ }
      })();
      cleanups.push(async () => { try { await pump; } catch {} });
      return { ac, seenTypes, close: async () => { ac.abort(); try { await reader.cancel(); } catch {} } };
    };

    const sseA = await openSse('screen-A');
    const sseB = await openSse('screen-B');

    const post = async (sub: string, body: Record<string, unknown>) => {
      const res = await fetch(`${srv.url}/v1/display/documents/${sub}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() as any };
    };

    const opened = await post('open', { documentId: 'doc_screen1', title: '跨屏文档', content: 'Alpha beta', targetScreens: ['screen-A'] });
    expect(opened.status).toBe(200);
    expect(opened.json.document.rev).toBe(1);

    // Give SSE frames a brief window to arrive
    for (let i = 0; i < 60 && !sseA.seenTypes.includes('document.open'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(sseA.seenTypes).toContain('document.open');
    expect(sseB.seenTypes).not.toContain('document.open'); // screen-B SSE did NOT receive screen-A targeted event!

    const patched = await post('patch', { documentId: 'doc_screen1', baseRev: 1, ops: [{ op: 'replace', start: 0, end: 5, text: 'Gamma' }] });
    expect(patched.status).toBe(200);
    expect(patched.json.document.content).toBe('Gamma beta');
    expect(patched.json.document.rev).toBe(2);

    // Stale baseRev over HTTP -> 409 PIG_CONFLICT
    const stale = await post('patch', { documentId: 'doc_screen1', baseRev: 1, ops: [{ op: 'insert', offset: 0, text: 'stale' }] });
    expect(stale.status).toBe(409);
    expect(JSON.stringify(stale.json)).toContain('PIG_CONFLICT');

    const g = await (await fetch(`${srv.url}/v1/display/documents?id=doc_screen1`)).json() as any;
    expect(g.document.content).toBe('Gamma beta');
    expect(g.document.rev).toBe(2);
    const gl = await (await fetch(`${srv.url}/v1/display/documents`)).json() as any;
    expect(gl.documents.length).toBe(1);

    const closed = await post('close', { documentId: 'doc_screen1' });
    expect(closed.json.document.status).toBe('closed');
    const patchClosed = await post('patch', { documentId: 'doc_screen1', baseRev: closed.json.document.rev, ops: [{ op: 'insert', offset: 0, text: 'x' }] });
    expect(patchClosed.status).toBe(409); // PIG_PRECONDITION_FAILED -> 409

    await sseA.close();
    await sseB.close();
  }, 60_000);
});
