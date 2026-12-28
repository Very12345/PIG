import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const officialRoot = path.join(repoRoot, 'plugins', 'official');

async function loadPluginScript(pluginDir: string, scriptRel: string) {
  const full = path.join(officialRoot, pluginDir, scriptRel);
  return import(pathToFileURL(full).href);
}

function makeCtx(cfg: Record<string, any> = {}, services: Record<string, any> = {}) {
  return {
    pluginId: 'test.p2b',
    pluginDir: officialRoot,
    getConfig: async () => ({ ...cfg }),
    services,
  };
}

const openServers: Array<http.Server | net.Server> = [];
const openSockets: net.Socket[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const s of openSockets.splice(0)) {
    try { s.destroy(); } catch { /* noop */ }
  }
  await Promise.all(openServers.splice(0).map((srv) => new Promise<void>((resolve) => {
    try {
      (srv as http.Server).closeAllConnections?.();
    } catch { /* noop */ }
    try {
      srv.close(() => resolve());
    } catch {
      resolve();
    }
  })));
  for (const d of tempDirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* noop */ }
  }
});

async function startHttpServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number; origin: string }> {
  const server = http.createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return { server, port, origin: `http://127.0.0.1:${port}` };
}

async function startTcpServer(onConn: (sock: net.Socket) => void): Promise<{ server: net.Server; port: number }> {
  const server = net.createServer(onConn);
  openServers.push(server);
  server.on('connection', (s) => openSockets.push(s));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return { server, port };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

describe('P2B 官方插件清单与统一契约自检', () => {
  const specs = [
    { dir: 'feishu-suite', pluginId: 'official.feishu', defaultEnabled: false, count: 4 },
    { dir: 'email-suite', pluginId: 'official.email', defaultEnabled: false, count: 3 },
    { dir: 'ics-calendar', pluginId: 'official.ics-calendar', defaultEnabled: true, count: 4 },
    { dir: 'rss-reader', pluginId: 'official.rss-reader', defaultEnabled: true, count: 2 },
    { dir: 'web-clipper', pluginId: 'official.web-clipper', defaultEnabled: true, count: 2 },
  ];

  it('每个 pig-plugin.json 合法、字段符合契约且 script 文件存在并导出 run', async () => {
    for (const s of specs) {
      const dir = path.join(officialRoot, s.dir);
      const raw = fs.readFileSync(path.join(dir, 'pig-plugin.json'), 'utf8');
      const m = JSON.parse(raw);
      expect(m.manifestVersion).toBe(1);
      expect(m.pluginId).toBe(s.pluginId);
      expect(m.version).toBe('1.0.0');
      expect(m.deliveryClass).toBe('official_plugin');
      expect(m.defaultEnabled).toBe(s.defaultEnabled);
      expect(typeof m.description).toBe('string');
      expect(Array.isArray(m.permissions)).toBe(true);
      expect(Array.isArray(m.configSchema)).toBe(true);
      for (const item of m.configSchema) {
        expect(typeof item.key).toBe('string');
        expect(typeof item.label).toBe('string');
        expect(['string', 'secret', 'number', 'boolean']).toContain(item.type);
        expect(item).toHaveProperty('default');
      }
      expect(m.capabilities).toHaveLength(s.count);
      for (const cap of m.capabilities) {
        expect(typeof cap.capabilityId).toBe('string');
        expect(['read_only', 'local_write', 'external_side_effect', 'irreversible']).toContain(cap.riskClass);
        const scriptPath = path.join(dir, cap.script);
        expect(fs.existsSync(scriptPath), `${s.dir} ${cap.script} 应存在`).toBe(true);
        const mod = await import(pathToFileURL(scriptPath).href);
        expect(typeof mod.run).toBe('function');
      }
    }
  });
});

describe('P2B 飞书插件（真实 HTTP 客户端打本地协议模拟服务器）', () => {
  it('Webhook 签名/文本/卡片、应用 token 缓存、4 能力协议路径与未配置报错', async () => {
    const webhookSecret = 'bot-sign-secret-abc';
    const state = {
      tokenCalls: 0,
      sentMessages: [] as any[],
      webhookBodies: [] as any[],
      authFailures: 0,
    };

    const { origin } = await startHttpServer(async (req, res) => {
      const url = new URL(req.url || '/', origin);
      const bodyText = await readBody(req);
      const json = (code: number, obj: any) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (req.method === 'POST' && url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        const b = JSON.parse(bodyText || '{}');
        if (b.app_id !== 'cli_test_app' || b.app_secret !== 'app-secret-xyz') {
          return json(200, { code: 10003, msg: 'app secret invalid' });
        }
        state.tokenCalls += 1;
        return json(200, { code: 0, expire: 7200, tenant_access_token: 't-test' });
      }

      if (url.pathname === '/hook/bot') {
        const b = JSON.parse(bodyText || '{}');
        state.webhookBodies.push(b);
        if (b.sign !== undefined && b.sign !== crypto.createHmac('sha256', `${b.timestamp}\n${webhookSecret}`).update('').digest('base64')) {
          return json(200, { code: 19021, msg: 'sign match fail' });
        }
        return json(200, { code: 0, StatusCode: 0, msg: 'success' });
      }

      // 飞书 OpenAPI 业务接口要求 Authorization: Bearer t-test
      if (req.headers.authorization !== 'Bearer t-test') {
        state.authFailures += 1;
        return json(200, { code: 99991661, msg: 'invalid tenant_access_token' });
      }

      if (req.method === 'POST' && url.pathname === '/open-apis/im/v1/messages') {
        const b = JSON.parse(bodyText || '{}');
        const parsedContent = JSON.parse(b.content);
        state.sentMessages.push({ query: Object.fromEntries(url.searchParams.entries()), body: b, parsedContent });
        return json(200, { code: 0, msg: 'success', data: { message_id: `om_${state.sentMessages.length}` } });
      }

      if (req.method === 'GET' && url.pathname === '/open-apis/im/v1/chats') {
        return json(200, {
          code: 0,
          msg: 'success',
          data: { items: [{ chat_id: 'oc_1', name: '物理讨论群', description: '课程讨论', chat_status: 'normal' }] },
        });
      }

      if (req.method === 'GET' && url.pathname === '/open-apis/im/v1/messages') {
        if (url.searchParams.get('container_id') !== 'oc_1') {
          return json(200, { code: 230002, msg: 'chat not found' });
        }
        return json(200, {
          code: 0,
          msg: 'success',
          data: {
            items: [{
              message_id: 'om_hist1',
              sender: { id: 'ou_teacher', sender_type: 'user' },
              msg_type: 'text',
              create_time: '1766600000000',
              body: { content: JSON.stringify({ text: '今晚冷原子讲座改到东区报告厅' }) },
            }],
          },
        });
      }
      return json(404, { code: 404, msg: 'not found' });
    });

    const baseUrl = `${origin}/open-apis`;
    const signMod = await import(pathToFileURL(path.join(officialRoot, 'feishu-suite', 'lib', 'sign.mjs')).href);
    const expectedSign = crypto.createHmac('sha256', '1700000000\nmy-secret').update('').digest('base64');
    expect(signMod.computeFeishuSign('my-secret', 1700000000)).toBe(expectedSign);
    expect(signMod.computeFeishuSign('my-secret', 1700000000)).toBe(signMod.computeFeishuSign('my-secret', 1700000000));

    const hookMod = await loadPluginScript('feishu-suite', 'adapters/webhook-send.mjs');
    const hookRes = await hookMod.run(
      { text: '量子力学讲义已更新', webhookUrl: `${origin}/hook/bot`, webhookSecret },
      makeCtx(),
    );
    expect(hookRes.ok).toBe(true);
    expect(hookRes.sourceMode).toBe('live_api');
    expect(hookRes.msg).toBe('success');
    expect(state.webhookBodies[0].msg_type).toBe('text');
    expect(typeof state.webhookBodies[0].timestamp).toBe('string');
    expect(state.webhookBodies[0].content.text).toBe('量子力学讲义已更新');

    // 卡片消息 + config 读取 webhookUrl/webhookSecret
    const cardRes = await hookMod.run(
      { text: '明早 8 点集合', title: '实验提醒', card: true },
      makeCtx({ webhookUrl: `${origin}/hook/bot`, webhookSecret }),
    );
    expect(cardRes.sourceMode).toBe('live_api');
    const lastHook = state.webhookBodies[state.webhookBodies.length - 1];
    expect(lastHook.msg_type).toBe('interactive');
    expect(lastHook.card.header.title.content).toBe('实验提醒');
    expect(lastHook.sign).toBeTruthy();

    // 未配置 webhook 抛 PIG_PLUGIN_NOT_CONFIGURED；显式 fixture 标 mock_fixture + mock
    await expect(hookMod.run({ text: 'hi' }, makeCtx({}))).rejects.toMatchObject({
      code: 'PIG_PLUGIN_NOT_CONFIGURED',
      details: { configured: false },
    });
    await expect(hookMod.run({ text: 'hi' }, makeCtx({}))).rejects.toThrow(/webhookUrl/);
    const mockHook = await hookMod.run({ text: 'hi', fixture: true }, makeCtx({}));
    expect(mockHook.sourceMode).toBe('mock_fixture');
    expect(mockHook.mock).toBe(true);

    // 应用机器人：连续发送两条消息只获取一次 token（缓存命中）
    const sendMod = await loadPluginScript('feishu-suite', 'adapters/send-message.mjs');
    const appCfg = { appId: 'cli_test_app', appSecret: 'app-secret-xyz', baseUrl, defaultChatId: 'oc_default' };
    const r1 = await sendMod.run({ chatId: 'oc_chatA', text: '第一条消息' }, makeCtx(appCfg));
    const r2 = await sendMod.run({ text: '第二条默认群消息', msgType: 'text' }, makeCtx(appCfg));
    expect(r1.sourceMode).toBe('live_api');
    expect(r2.sourceMode).toBe('live_api');
    expect(r1.messageId).toBe('om_1');
    expect(r2.messageId).toBe('om_2');
    expect(state.tokenCalls).toBe(1);
    expect(state.authFailures).toBe(0);
    expect(state.sentMessages[0].query.receive_id_type).toBe('chat_id');
    expect(state.sentMessages[0].body.receive_id).toBe('oc_chatA');
    expect(state.sentMessages[0].parsedContent).toEqual({ text: '第一条消息' });
    expect(state.sentMessages[1].body.receive_id).toBe('oc_default');

    // list_chats / get_messages
    const listMod = await loadPluginScript('feishu-suite', 'adapters/list-chats.mjs');
    const listRes = await listMod.run({}, makeCtx(appCfg));
    expect(listRes.sourceMode).toBe('live_api');
    expect(listRes.items[0]).toMatchObject({ chat_id: 'oc_1', name: '物理讨论群' });

    const getMod = await loadPluginScript('feishu-suite', 'adapters/get-messages.mjs');
    const getRes = await getMod.run({ chatId: 'oc_1', limit: 20 }, makeCtx(appCfg));
    expect(getRes.sourceMode).toBe('live_api');
    expect(getRes.items[0].message_id).toBe('om_hist1');
    expect(getRes.items[0].text).toContain('冷原子讲座');
    expect(state.tokenCalls).toBe(1); // 仍然共享缓存 token

    // 缺 appSecret 时 NOT_CONFIGURED，且不打印 secret 值
    await expect(listMod.run({}, makeCtx({ appId: 'cli_test_app', baseUrl }))).rejects.toMatchObject({
      code: 'PIG_PLUGIN_NOT_CONFIGURED',
      details: { configured: false, missing: expect.arrayContaining(['appSecret']) },
    });

    // 上游业务错误码透传
    const errWebhookServer = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 19021, StatusCode: 19021, msg: 'sign match fail, or ip not in whitelist' }));
    });
    await expect(hookMod.run({ text: 'x', webhookUrl: `${errWebhookServer.origin}/bad` }, makeCtx()))
      .rejects.toThrow(/19021/);
  });
});

describe('P2B 邮件插件（MIME / .eml / IMAP 字面量解析 / SMTP 真协议）', () => {
  it('encodeHeaderUtf8 与 buildMimeMessage 中文编码、CRLF 与 dot-stuffing', async () => {
    const smtp = await import(pathToFileURL(path.join(officialRoot, 'email-suite', 'lib', 'smtp.mjs')).href);
    const { decodeMimeHeader } = await import(pathToFileURL(path.join(officialRoot, 'email-suite', 'lib', 'mime.mjs')).href);

    const mixedEnc = smtp.encodeHeaderUtf8('纯 ASCII Subject');
    expect(mixedEnc).toContain('=?UTF-8?B?');
    expect(decodeMimeHeader(mixedEnc)).toBe('纯 ASCII Subject');
    const asciiEnc = smtp.encodeHeaderUtf8('Hello World');
    expect(asciiEnc).toBe('Hello World');
    const enc = smtp.encodeHeaderUtf8('冷原子物理实验周报');
    expect(enc.startsWith('=?UTF-8?B?')).toBe(true);
    expect(decodeMimeHeader(enc)).toBe('冷原子物理实验周报');

    expect(smtp.dotStuff('第一行\r\n.第二行\r\n..第三')).toBe('第一行\r\n..第二行\r\n...第三');

    const mime = smtp.buildMimeMessage({
      from: 'pig@example.com',
      to: ['a@example.com', 'b@example.com'],
      subject: '冷原子物理实验周报',
      text: 'first pure ascii line hello\n.dot-leading-line\r\nlast ascii line',
    });
    expect(/(?<!\r)\n/.test(mime)).toBe(false); // 无裸 LF
    expect(mime).toContain('Subject: =?UTF-8?B?');
    expect(mime).toContain('To: a@example.com, b@example.com');
    expect(mime).toContain('Message-ID:');
    expect(mime).toContain('Date:');
    expect(mime).toContain('\r\n..dot-leading-line\r\n'); // body 行首点已转义
    expect(smtp.dotStuff('x').includes('..')).toBe(false);

    const multi = smtp.buildMimeMessage({ from: 'a@b.com', to: 'c@d.com', subject: 'hi', text: 'plain', html: '<p>html</p>' });
    expect(multi).toContain('multipart/alternative; boundary=');
    expect(multi).toContain('text/html; charset=utf-8');
  });

  it('parseEml 解析 base64/Q 中文头、quoted-printable 正文与 multipart 附件名，decodeMimeHeader 处理 Q 下划线', async () => {
    const { parseEml } = await import(pathToFileURL(path.join(officialRoot, 'email-suite', 'lib', 'eml.mjs')).href);
    const { decodeMimeHeader } = await import(pathToFileURL(path.join(officialRoot, 'email-suite', 'lib', 'mime.mjs')).href);

    expect(decodeMimeHeader('=?utf-8?Q?Hello_World?=')).toBe('Hello World');
    expect(decodeMimeHeader(`=?UTF-8?B?${Buffer.from('物理').toString('base64')}?= =?UTF-8?B?${Buffer.from('记录').toString('base64')}?=`)).toBe('物理记录');

    const subjectB64 = Buffer.from('量子力学讲义').toString('base64');
    // 手工 QP：软换行 =\r\n 与 =0D=0A 编码换行
    const qpManual = '=E5=86=B7=E5=8E=9F=E5=AD=90=E5=B9=B2=E6=B6=89=E4=BB=AA=E5=8E=9F=E7=90=86=\r\n' +
      '=0D=0A=EF=BC=88=E6=96=B0=E7=AC=AC=E4=BA=8C=E8=A1=8C=EF=BC=89';
    const eml = [
      'From: =?utf-8?Q?Li_Si?= <lisi@example.com>',
      'To: pig@example.com',
      `Subject: =?UTF-8?B?${subjectB64}?=`,
      'Date: Thu, 25 Dec 2026 09:00:00 +0800',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      qpManual,
    ].join('\r\n');
    const parsed = parseEml(Buffer.from(eml, 'utf8'));
    expect(parsed.subject).toBe('量子力学讲义');
    expect(parsed.from).toBe('Li Si <lisi@example.com>');
    expect(parsed.text).toContain('冷原子干涉仪原理');
    expect(parsed.text).toContain('第二行');
    expect(parsed.attachments).toEqual([]);

    // multipart/mixed + 附件名
    const boundary = 'PIG_BOUND_1';
    const partBody = Buffer.from('见附件实验数据表', 'utf8').toString('base64');
    const multiEml = [
      'From: lab@example.com',
      'To: student@example.com',
      'Subject: =?UTF-8?B?' + Buffer.from('实验附件').toString('base64') + '?=',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      partBody,
      `--${boundary}`,
      'Content-Type: application/pdf',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: attachment; filename="lab-data.pdf"',
      '',
      'JVBERi0xLjQ=',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const multiParsed = parseEml(multiEml);
    expect(multiParsed.subject).toBe('实验附件');
    expect(multiParsed.text).toContain('见附件实验数据表');
    expect(multiParsed.attachments).toEqual(['lab-data.pdf']);

    // 纯 HTML 邮件兜底去标签
    const htmlEml = [
      'Subject: HTML Only',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<html><body><script>evil()</script><p>正文段落内容</p></body></html>',
    ].join('\r\n');
    const htmlParsed = parseEml(htmlEml);
    expect(htmlParsed.text).toContain('正文段落内容');
    expect(htmlParsed.text).not.toContain('evil()');
  });

  it('parseImapResponses 精确处理多封含中文 header 的 {n} 字面量（内部含伪造 IMAP 换行）', async () => {
    const imap = await import(pathToFileURL(path.join(officialRoot, 'email-suite', 'lib', 'imap.mjs')).href);
    const { parseEml } = await import(pathToFileURL(path.join(officialRoot, 'email-suite', 'lib', 'eml.mjs')).href);

    const s1 = Buffer.from('冷原子讲座', 'utf8').toString('base64');
    // lit1 内部故意放入 \r\n* 99 EXISTS\r\n 测试字节级字面量跳过
    const lit1 = Buffer.from(
      `From: teacher@example.com\r\nSubject: =?UTF-8?B?${s1}?=\r\nDate: Thu, 25 Dec 2026 10:00:00 +0800\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n正文一开头\r\n* 99 EXISTS\r\n正文一结尾`,
      'utf8',
    );
    const lit2 = Buffer.from(
      'From: bob@example.com\r\nSubject: =?utf-8?Q?Plan_for_Tomorrow?=\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nHello=20World',
      'utf8',
    );

    const prefix = Buffer.concat([
      Buffer.from('* SEARCH 101 102\r\n', 'utf8'),
      Buffer.from(`* 1 FETCH (UID 101 RFC822.SIZE ${lit1.length} FLAGS (\Seen) BODY[] {${lit1.length}}\r\n`, 'utf8'),
      lit1,
      Buffer.from(')\r\n', 'utf8'),
      Buffer.from(`* 2 FETCH (UID 102 RFC822.SIZE ${lit2.length} FLAGS () BODY[] {${lit2.length}}\r\n`, 'utf8'),
      lit2,
      Buffer.from(')\r\n', 'utf8'),
      Buffer.from('a5 OK UID FETCH completed\r\n', 'utf8'),
    ]);

    const parsed = imap.parseImapResponses(prefix);
    expect(parsed).toHaveLength(4); // SEARCH + 2 FETCH + tagged OK
    expect(parsed[0].tag).toBe('*');
    expect(parsed[1].literals).toHaveLength(1);
    expect(parsed[1].literals[0].length).toBe(lit1.length);
    expect(Buffer.compare(parsed[1].literals[0], lit1)).toBe(0);
    expect(Buffer.compare(parsed[2].literals[0], lit2)).toBe(0);
    expect(parsed[3].tag).toBe('a5');
    expect(parsed[3].line).toMatch(/^a5 OK/);

    const mail1 = parseEml(parsed[1].literals[0]);
    expect(mail1.subject).toBe('冷原子讲座');
    expect(mail1.text).toContain('* 99 EXISTS');
    const mail2 = parseEml(parsed[2].literals[0]);
    expect(mail2.subject).toBe('Plan for Tomorrow');
    expect(mail2.text).toBe('Hello World');

    // 流式不完整输入测试：单条 FETCH 响应切在 literal 字节中途时不能误判为完整响应
    const fetch1Only = Buffer.concat([
      Buffer.from(`* 1 FETCH (UID 101 RFC822.SIZE ${lit1.length} FLAGS (\Seen) BODY[] {${lit1.length}}\r\n`, 'utf8'),
      lit1,
      Buffer.from(')\r\n', 'utf8'),
    ]);
    expect(imap.nextImapResponseLength(fetch1Only.subarray(0, fetch1Only.length - 4))).toBe(0);
    expect(imap.nextImapResponseLength(fetch1Only)).toBe(fetch1Only.length);
  });

  it('sendSmtp 对本地 TCP 假 SMTP 服务器完成 AUTH LOGIN / MAIL / RCPT / DATA / QUIT 全流程', async () => {
    const smtp = await import(pathToFileURL(path.join(officialRoot, 'email-suite', 'lib', 'smtp.mjs')).href);
    const { parseEml } = await import(pathToFileURL(path.join(officialRoot, 'email-suite', 'lib', 'eml.mjs')).href);
    const { decodeMimeHeader } = await import(pathToFileURL(path.join(officialRoot, 'email-suite', 'lib', 'mime.mjs')).href);

    const sessions: Array<{ transcript: string[]; mailFrom: string; rcpts: string[]; rawData: string }> = [];
    const password = 'pig-secret-auth-999';
    const b64Pass = Buffer.from(password).toString('base64');

    const { port } = await startTcpServer((sock) => {
      const rec = { transcript: [] as string[], mailFrom: '', rcpts: [] as string[], rawData: '' };
      sessions.push(rec);
      sock.write('220 fake.pig ESMTP ready\r\n');
      let buf = '';
      let authStep = 0;
      let inData = false;
      let dataRaw = '';

      sock.on('data', (chunk) => {
        buf += chunk.toString('latin1');
        for (;;) {
          if (inData) {
            const endIdx = buf.indexOf('\r\n.\r\n');
            if (endIdx < 0) return;
            dataRaw = buf.slice(0, endIdx + 2);
            buf = buf.slice(endIdx + 5);
            inData = false;
            rec.rawData = dataRaw;
            sock.write('250 2.0.0 Ok: queued as PIG123\r\n');
            continue;
          }
          const nl = buf.indexOf('\r\n');
          if (nl < 0) return;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);

          if (authStep === 1) {
            rec.transcript.push('AUTH_USER:' + line);
            authStep = 2;
            sock.write('334 UGFzc3dvcmQ6\r\n');
            continue;
          }
          if (authStep === 2) {
            rec.transcript.push('AUTH_PASS:' + line);
            authStep = 0;
            sock.write('235 2.7.0 Authentication successful\r\n');
            continue;
          }

          rec.transcript.push(line);
          const upper = line.toUpperCase();
          if (upper.startsWith('EHLO')) {
            sock.write('250-fake.pig\r\n250-AUTH LOGIN\r\n250 8BITMIME\r\n');
          } else if (upper.startsWith('AUTH LOGIN')) {
            authStep = 1;
            sock.write('334 VXNlcm5hbWU6\r\n');
          } else if (upper.startsWith('MAIL FROM:')) {
            rec.mailFrom = line;
            sock.write('250 2.1.0 Ok\r\n');
          } else if (upper.startsWith('RCPT TO:')) {
            rec.rcpts.push(line);
            sock.write('250 2.1.1 Ok\r\n');
          } else if (upper === 'DATA') {
            inData = true;
            sock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          } else if (upper === 'QUIT') {
            sock.write('221 2.0.0 Bye\r\n');
            sock.end();
            return;
          } else {
            sock.write('250 Ok\r\n');
          }
        }
      });
    });

    const res = await smtp.sendSmtp({
      host: '127.0.0.1',
      port,
      secure: false,
      user: 'alice@example.com',
      pass: password,
      from: 'alice@example.com',
      to: ['bob@example.com', 'carol@example.com'],
      subject: 'PIG 冷原子会议通知',
      text: '会议时间定在本周五上午十点，请准时参加。',
    });

    expect(res.ok).toBe(true);
    expect(sessions).toHaveLength(1);
    const s0 = sessions[0];
    expect(s0.mailFrom).toBe('MAIL FROM:<alice@example.com>');
    expect(s0.rcpts).toEqual(['RCPT TO:<bob@example.com>', 'RCPT TO:<carol@example.com>']);
    expect(s0.transcript).toContain('AUTH_USER:' + Buffer.from('alice@example.com').toString('base64'));
    expect(s0.transcript).toContain('AUTH_PASS:' + b64Pass);
    expect(s0.transcript[s0.transcript.length - 1]).toBe('QUIT');

    // 服务器解 dot-stuffing 后解析收到的完整 MIME
    const unstuffed = s0.rawData.replace(/\r\n\.\./g, '\r\n.');
    const parsedMail = parseEml(unstuffed);
    expect(decodeMimeHeader(parsedMail.subject)).toBe('PIG 冷原子会议通知');
    expect(parsedMail.text).toContain('会议时间定在本周五上午十点');
    expect(res.messageId).toBeTruthy();

    // 纯 ASCII 正文含行首点：线上原始数据必须是双点
    await smtp.sendSmtp({
      host: '127.0.0.1',
      port,
      secure: false,
      user: 'alice@example.com',
      pass: password,
      from: 'alice@example.com',
      to: 'bob@example.com',
      subject: 'ascii test',
      text: 'line one\r\n.dot-start line',
    });
    expect(sessions).toHaveLength(2);
    expect(sessions[1].rawData).toContain('\r\n..dot-start line\r\n');
  });
});

describe('P2B 邮件 IMAP 真实 socket 与 local_fixture 夹具路径', () => {
  it('fetchImapMessages 与 mail.list_unread / mail.search 跑通真 IMAP 协议与诚实夹具标注', async () => {
    const mailCfgSecret = 'imap-pass-!@#"\\quote';
    const subj1 = '=?' + 'UTF-8' + '?B?' + Buffer.from('冷原子前沿快报', 'utf8').toString('base64') + '?=';
    const body1 = Buffer.from('本周冷原子物理有新突破。', 'utf8').toString('base64');
    const rawMail1 = Buffer.from(
      `From: lab@example.com\r\nTo: me@example.com\r\nSubject: ${subj1}\r\nDate: Thu, 25 Dec 2026 08:00:00 +0800\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${body1}\r\n`,
      'utf8',
    );
    const rawMail2 = Buffer.from(
      'From: sports@example.com\r\nTo: me@example.com\r\nSubject: =?utf-8?Q?Badminton_Club?=\r\nDate: Thu, 25 Dec 2026 09:00:00 +0800\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPlay badminton tonight.\r\n',
      'utf8',
    );

    const commands: string[] = [];
    const { port } = await startTcpServer((sock) => {
      sock.write('* OK IMAP4rev1 Fake ready\r\n');
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        for (;;) {
          const nl = buf.indexOf('\r\n');
          if (nl < 0) break;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          commands.push(line);
          const sp = line.indexOf(' ');
          const tag = line.slice(0, sp);
          const cmd = line.slice(sp + 1);
          const upper = cmd.toUpperCase();
          if (upper.startsWith('CAPABILITY')) {
            sock.write('* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n');
            sock.write(`${tag} OK CAPABILITY completed\r\n`);
          } else if (upper.startsWith('LOGIN')) {
            if (line.includes(mailCfgSecret.slice(0, 6)) && !line.includes('\\\\')) {
              sock.write(`${tag} NO LOGIN failed escaping\r\n`);
            } else {
              sock.write(`${tag} OK LOGIN completed\r\n`);
            }
          } else if (upper.startsWith('SELECT')) {
            sock.write('* 5 EXISTS\r\n* 2 RECENT\r\n* OK [UNSEEN 2] Message(s) not seen\r\n');
            sock.write(`${tag} OK [READ-WRITE] SELECT completed\r\n`);
          } else if (upper.startsWith('UID SEARCH')) {
            sock.write('* SEARCH 11 12\r\n');
            sock.write(`${tag} OK SEARCH completed\r\n`);
          } else if (upper.startsWith('UID FETCH')) {
            const b1 = Buffer.concat([
              Buffer.from(`* 1 FETCH (UID 11 RFC822.SIZE ${rawMail1.length} FLAGS () BODY[] {${rawMail1.length}}\r\n`),
              rawMail1,
              Buffer.from(')\r\n'),
            ]);
            const b2 = Buffer.concat([
              Buffer.from(`* 2 FETCH (UID 12 RFC822.SIZE ${rawMail2.length} FLAGS (\\Seen) BODY[] {${rawMail2.length}}\r\n`),
              rawMail2,
              Buffer.from(')\r\n'),
            ]);
            sock.write(b1);
            sock.write(b2);
            sock.write(`${tag} OK UID FETCH completed\r\n`);
          } else if (upper.startsWith('LOGOUT')) {
            sock.write(`* BYE Logging out\r\n${tag} OK LOGOUT completed\r\n`);
            sock.end();
          } else {
            sock.write(`${tag} OK OK\r\n`);
          }
        }
      });
    });

    const listMod = await loadPluginScript('email-suite', 'adapters/list-unread.mjs');
    const res = await listMod.run({}, makeCtx({
      host: '127.0.0.1',
      imapPort: port,
      secure: false,
      user: 'student@example.com',
      pass: mailCfgSecret,
      mode: 'auto',
    }));
    expect(res.sourceMode).toBe('live_imap');
    expect(res.mock).toBeUndefined();
    expect(res.total).toBe(5);
    expect(res.unseenCount).toBe(2);
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({ uid: 12, subject: 'Badminton Club' }); // 未读取最新 N 封并按 UID 新到旧排列
    expect(res.items[1]).toMatchObject({ uid: 11, subject: '冷原子前沿快报' });
    expect(res.items[1].textSnippet).toContain('本周冷原子物理有新突破');
    expect(commands.some((c) => c.includes(mailCfgSecret))).toBe(false); // 引号与反斜杠已转义

    // 未配置凭据 -> PIG_PLUGIN_NOT_CONFIGURED
    await expect(listMod.run({}, makeCtx({ host: '127.0.0.1' }))).rejects.toMatchObject({
      code: 'PIG_PLUGIN_NOT_CONFIGURED',
    });

    // local_fixture .eml 目录桥接演示
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-eml-fixture-'));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'a.eml'), Buffer.from(
      `From: conf@phys.org\r\nSubject: =?UTF-8?B?${Buffer.from('冷原子年会通知').toString('base64')}?=\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n年会将于三月召开`,
      'utf8',
    ));
    fs.writeFileSync(path.join(dir, 'b.eml'), 'From: shop@store.com\r\nSubject: 优惠券促销\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n全场五折');

    const fxRes = await listMod.run({ fixtureDir: dir }, makeCtx({}));
    expect(fxRes.sourceMode).toBe('local_fixture');
    expect(fxRes.mock).toBe(true);
    expect(fxRes.items).toHaveLength(2);

    const searchMod = await loadPluginScript('email-suite', 'adapters/search.mjs');
    const sRes = await searchMod.run({ query: '冷原子', fixtureDir: dir }, makeCtx({}));
    expect(sRes.sourceMode).toBe('local_fixture');
    expect(sRes.items).toHaveLength(1);
    expect(sRes.items[0].subject).toBe('冷原子年会通知');

    // mail.send 未配置 SMTP 凭据报未配置
    const sendMod = await loadPluginScript('email-suite', 'adapters/send.mjs');
    await expect(sendMod.run({ to: 'x@y.com', subject: 't', text: 'b' }, makeCtx({}))).rejects.toMatchObject({
      code: 'PIG_PLUGIN_NOT_CONFIGURED',
    });
  });
});

describe('P2B ICS 日历插件', () => {
  it('ics.import_text 展开 RRULE 与折行/TZID/DATE，import_url、sync_to_routine、export_rules 正常', async () => {
    const icsText = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:pe-class-001',
      'SUMMARY:体育',
      ' 课（羽毛球）',
      'LOCATION:东区体育馆',
      'DTSTART;TZID=Asia/Shanghai:20260401T100000',
      'DTEND;TZID=Asia/Shanghai:20260401T113000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:utc-event-1',
      'SUMMARY:国际线上讲座',
      'DTSTART:20260402T060000Z',
      'DTEND:20260402T070000Z',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:holiday-1',
      'SUMMARY:劳动节假期',
      'DTSTART;VALUE=DATE:20260501',
      'DTEND;VALUE=DATE:20260502',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');

    const importTextMod = await loadPluginScript('ics-calendar', 'adapters/import-text.mjs');
    const res = await importTextMod.run({ text: icsText }, makeCtx());
    expect(res.ok).toBe(true);
    expect(res.sourceEventCount).toBe(3);

    const icsLibForDow = await import(pathToFileURL(path.join(officialRoot, 'ics-calendar', 'lib', 'ics.mjs')).href);
    const peInstances = res.events.filter((e: any) => e.uid === 'pe-class-001');
    expect(peInstances.length).toBeGreaterThanOrEqual(10);
    expect(peInstances.length).toBeLessThanOrEqual(100);
    expect(peInstances[0].summary).toBe('体育课（羽毛球）'); // 折行已展开
    expect(peInstances[0].location).toBe('东区体育馆');
    for (const inst of peInstances) {
      // 按事件自己的时区（Asia/Shanghai）取星期；用本机时区的 getDay() 在美洲时区会落到前一天。
      expect([1, 3]).toContain(icsLibForDow.getZonedParts(inst.startMs, 'Asia/Shanghai').dow); // 周一或周三
      expect(inst.endMs - inst.startMs).toBe(90 * 60 * 1000); // 1.5h
    }

    // TZID=Asia/Shanghai 10:00 -> UTC 02:00 的确定性换算校验（通过模块 parseVevents 检查原始开始时刻）
    const icsLib = await import(pathToFileURL(path.join(officialRoot, 'ics-calendar', 'lib', 'ics.mjs')).href);
    const vevents = icsLib.parseVevents(icsText);
    const peRaw = vevents.find((e: any) => e.uid === 'pe-class-001');
    expect(peRaw.startMs).toBe(Date.UTC(2026, 3, 1, 2, 0, 0));
    const utcEv = vevents.find((e: any) => e.uid === 'utc-event-1');
    expect(utcEv.startMs).toBe(Date.UTC(2026, 3, 2, 6, 0, 0));
    const allDayEv = vevents.find((e: any) => e.uid === 'holiday-1');
    expect(allDayEv.allDay).toBe(true);

    // import_url 打本地 HTTP
    const { origin } = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
      res.end(icsText);
    });
    const importUrlMod = await loadPluginScript('ics-calendar', 'adapters/import-url.mjs');
    const urlRes = await importUrlMod.run({ url: `${origin}/cal.ics`, allowLoopback: true }, makeCtx());
    expect(urlRes.sourceMode).toBe('live_url');
    expect(urlRes.events.length).toBe(res.events.length);

    // sync_to_routine 假收集器
    const calls: any[] = [];
    const fakeRoutine = {
      addRoutine: (r: any) => {
        calls.push(r);
        return `rt_${calls.length}`;
      },
    };
    const syncMod = await loadPluginScript('ics-calendar', 'adapters/sync-to-routine.mjs');
    const syncRes = await syncMod.run({ text: icsText }, makeCtx({}, { routine: fakeRoutine }));
    expect(syncRes.ok).toBe(true);
    expect(syncRes.ruleIds).toEqual(['rt_1', 'rt_2', 'rt_3']);
    expect(syncRes.eventCount).toBe(3);
    expect(calls[0]).toMatchObject({
      name: '体育课（羽毛球）',
      location: '东区体育馆',
      daysOfWeek: [1, 3],
      timeOfDay: '10:00',
      durationMs: 90 * 60 * 1000,
      action: { kind: 'course', body: '体育课（羽毛球） @ 东区体育馆' },
    });

    // export_rules 导出可再解析回标准 ICS
    const exportMod = await loadPluginScript('ics-calendar', 'adapters/export-rules.mjs');
    const expRes = await exportMod.run({}, makeCtx({}, {
      routine: {
        listRules: () => [
          { ruleId: 'r1', name: '体育课', kind: 'daily', timeOfDay: '10:00', daysOfWeek: [1, 3], location: '东区体育馆', durationMs: 5400000, action: { body: '体育课 @ 东区体育馆' } },
          { ruleId: 'r2', name: '读书会', kind: 'daily', timeOfDay: '19:30', action: {} },
        ],
      },
    }));
    expect(expRes.ok).toBe(true);
    expect(expRes.ruleCount).toBe(2);
    expect(expRes.ics).toContain('BEGIN:VCALENDAR');
    expect(expRes.ics).toContain('UID:r1@pig.routine');
    expect(expRes.ics).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO,WE');
    expect(expRes.ics).toContain('DTSTAMP:');
    const roundTrip = await importTextMod.run({ text: expRes.ics }, makeCtx());
    expect(roundTrip.events.length).toBeGreaterThanOrEqual(2);

    // Routine 未接入时清晰报未接错误
    await expect(syncMod.run({ text: icsText }, makeCtx({}))).rejects.toMatchObject({ code: 'PIG_SERVICE_UNAVAILABLE' });
  });

  it('月末类 RRULE（BYMONTHDAY=31 / -1、BYDAY=-1SA）的展开结果不随宿主机时区变化', async () => {
    const icsLib = await import(pathToFileURL(path.join(officialRoot, 'ics-calendar', 'lib', 'ics.mjs')).href);
    const mk = (rrule: string) => [
      'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:month-end', 'SUMMARY:月末例会',
      'DTSTART;TZID=Asia/Shanghai:20260131T100000', 'DTEND;TZID=Asia/Shanghai:20260131T110000',
      `RRULE:${rrule}`, 'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    const fromMs = Date.UTC(2026, 0, 1);
    const expand = (rrule: string) => icsLib
      .parseIcsToEventList(mk(rrule), { nowMs: fromMs, fromMs, daysAhead: 400 })
      .events.map((e: any) => { const p = icsLib.getZonedParts(e.startMs, 'Asia/Shanghai'); return `${p.mo}/${p.day}`; });
    const expected: Record<string, string[]> = {
      'FREQ=MONTHLY;BYMONTHDAY=31;COUNT=4': ['1/31', '3/31', '5/31', '7/31'],
      'FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=4': ['1/31', '2/28', '3/31', '4/30'],
      'FREQ=MONTHLY;BYDAY=-1SA;COUNT=4': ['1/31', '2/28', '3/28', '4/25'],
    };
    const savedTz = process.env.TZ;
    try {
      // 西半球时区下，把 UTC 零点的“当月最后一天”按本地时间读会少一天。
      for (const tz of ['UTC', 'America/Los_Angeles', 'Asia/Shanghai', 'Pacific/Auckland']) {
        process.env.TZ = tz;
        for (const [rrule, days] of Object.entries(expected)) {
          expect(expand(rrule), `${tz} ${rrule}`).toEqual(days);
        }
      }
    } finally {
      if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz;
    }
  });
});

describe('P2B RSS 订阅插件', () => {
  it('rss.fetch_feed 解析 RSS2.0（CDATA/实体）与 Atom（link href），digest_topics 正确排序并诚实标 fixture', async () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>PIG 物理资讯台</title>
    <link>https://example.com/</link>
    <description>物理快讯</description>
    <item>
      <title><![CDATA[冷原子量子计算新进展 & 展望]]></title>
      <link>https://example.com/articles/1?a=1&amp;b=2</link>
      <description><![CDATA[<p>介绍玻色爱因斯坦凝聚 BEC 与冷原子操纵的最新进展</p>]]></description>
      <pubDate>Thu, 24 Dec 2026 10:00:00 GMT</pubDate>
      <guid>guid-rss-1</guid>
    </item>
    <item>
      <title>硅基半导体工艺快讯 &amp; 材料研究</title>
      <link>https://example.com/articles/2</link>
      <description>光刻机技术更新 &lt;快讯&gt;</description>
      <pubDate>Wed, 23 Dec 2026 08:00:00 GMT</pubDate>
      <guid>guid-rss-2</guid>
    </item>
  </channel>
</rss>`;
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>冷原子研究博客</title>
  <entry>
    <id>tag:blog,2026:post1</id>
    <title>原子干涉仪相位噪声分析</title>
    <link rel="self" href="https://blog.example.com/self/1"/>
    <link rel="alternate" type="text/html" href="https://blog.example.com/posts/1"/>
    <summary>本文讨论冷原子干涉仪中的振动噪声抑制方法</summary>
    <published>2026-12-20T08:00:00Z</published>
  </entry>
</feed>`;

    const { origin } = await startHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(req.url?.startsWith('/atom') ? atomXml : rssXml);
    });

    const fetchMod = await loadPluginScript('rss-reader', 'adapters/fetch-feed.mjs');
    const rssRes = await fetchMod.run({ url: `${origin}/rss.xml`, allowLoopback: true }, makeCtx());
    expect(rssRes.ok).toBe(true);
    expect(rssRes.sourceMode).toBe('live_rss');
    expect(rssRes.title).toBe('PIG 物理资讯台');
    expect(rssRes.items).toHaveLength(2);
    expect(rssRes.items[0].title).toBe('冷原子量子计算新进展 & 展望');
    expect(rssRes.items[0].link).toBe('https://example.com/articles/1?a=1&b=2');
    expect(rssRes.items[0].summary).toContain('玻色爱因斯坦凝聚');
    expect(rssRes.items[0].summary).not.toContain('<p>');
    expect(typeof rssRes.items[0].publishedAt).toBe('number');
    expect(rssRes.items[1].summary).toContain('<快讯>');

    const atomRes = await fetchMod.run({ url: `${origin}/atom.xml`, allowLoopback: true }, makeCtx());
    expect(atomRes.title).toBe('冷原子研究博客');
    expect(atomRes.items).toHaveLength(1);
    expect(atomRes.items[0].link).toBe('https://blog.example.com/posts/1');
    expect(atomRes.items[0].publishedAt).toBe(Date.parse('2026-12-20T08:00:00Z'));
    expect(atomRes.items[0].guid).toBe('tag:blog,2026:post1');

    // digest_topics 夹具：冷原子讲座必须排第一，并标 xml_fixture
    const digestMod = await loadPluginScript('rss-reader', 'adapters/digest-topics.mjs');
    const fixtureXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>校园讲座聚合</title>
  <item><title>周末美食节与社团招新</title><link>https://campus/food</link><description>食堂特色小吃</description></item>
  <item><title>量子通信中的密钥分发简介</title><link>https://campus/qkd</link><description>介绍量子通信基本概念</description></item>
  <item><title>冷原子量子模拟前沿讲座</title><link>https://campus/coldatom</link><description>本次讲座聚焦冷原子体系、量子多体模拟与光学晶格，欢迎物理系同学参加</description></item>
</channel></rss>`;
    const digest = await digestMod.run({ feedText: fixtureXml, interests: ['冷原子', '量子'] }, makeCtx());
    expect(digest.ok).toBe(true);
    expect(digest.sourceMode).toBe('xml_fixture');
    expect(digest.mock).toBe(true);
    expect(digest.totalScanned).toBe(3);
    expect(digest.topItems[0].link).toBe('https://campus/coldatom');
    expect(digest.topItems[0].matchedInterests).toEqual(expect.arrayContaining(['冷原子', '量子']));
    expect(digest.topItems[0].score).toBeGreaterThan(digest.topItems[1].score);

    // 走真实 URL 时标 live_rss
    const liveDigest = await digestMod.run({ urls: [`${origin}/rss.xml`], interests: ['冷原子'], allowLoopback: true }, makeCtx());
    expect(liveDigest.sourceMode).toBe('live_rss');
    expect(liveDigest.topItems[0].link).toContain('articles/1');

    await expect(fetchMod.run({}, makeCtx())).rejects.toMatchObject({ code: 'PIG_PLUGIN_NOT_CONFIGURED' });
  });
});

describe('P2B 网页正文剪藏插件', () => {
  it('web.extract 去除 script/nav/footer 噪音并写入 DataCore，archiveError 不阻断，摘要 LLM 回退诚实标注', async () => {
    const html = `<!DOCTYPE html>
<html><head>
  <title>冷原子干涉仪最新进展 - 物理网</title>
  <meta charset="utf-8" />
  <meta name="description" content="冷原子干涉测量技术的近期突破介绍" />
  <script>window.evilSecret = "SCRIPT_SECRET_DO_NOT_LEAK";</script>
  <style>.nav { color: red; } NAV_STYLE_SECRET</style>
</head>
<body>
  <nav>首页导航 SECRET_NAV_TEXT</nav>
  <article>
    <h1>冷原子干涉仪最新进展</h1>
    <p>短</p>
    <p>激光冷却与磁光阱技术的发展，使得冷原子干涉仪在空间引力波探测与高精度惯性导航中展现出前所未有的灵敏度。</p>
    <h2>实验装置与关键参数</h2>
    <p>实验团队在超高真空腔体内实现了微米级精度的冷原子团自由落体控制，并成功观测到了清晰的干涉条纹信号。</p>
  </article>
  <footer>版权所有 SECRET_FOOTER_TEXT</footer>
</body></html>`;

    const { origin } = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    const url = `${origin}/article`;

    const extractMod = await loadPluginScript('web-clipper', 'adapters/extract.mjs');
    const created: any[] = [];
    const fakeDataCore = {
      createObject: async (input: any) => {
        created.push(input);
        return { objectId: 'obj_clip_001', versionId: 'ver_1' };
      },
    };
    const res = await extractMod.run({ url, namespace: 'knowledge', allowLoopback: true }, makeCtx({}, { dataCore: fakeDataCore }));
    expect(res.ok).toBe(true);
    expect(res.sourceMode).toBe('live_url');
    expect(res.title).toBe('冷原子干涉仪最新进展 - 物理网');
    expect(res.text).toContain('激光冷却与磁光阱技术');
    expect(res.text).toContain('实验装置与关键参数');
    expect(res.text).toContain('超高真空腔体');
    expect(res.text).not.toContain('SCRIPT_SECRET_DO_NOT_LEAK');
    expect(res.text).not.toContain('SECRET_NAV_TEXT');
    expect(res.text).not.toContain('SECRET_FOOTER_TEXT');
    expect(res.text).not.toContain('NAV_STYLE_SECRET');
    expect(res.charCount).toBe(res.text.length);
    expect(res.objectRef).toBe('pig://knowledge/obj_clip_001'); // objectRef 返回合法 pig:// 字符串而非整个 meta 对象
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ namespace: 'knowledge', kind: 'document' });
    const archivedMd = Buffer.from(created[0].data).toString('utf8');
    expect(archivedMd).toContain(url);
    expect(archivedMd).toContain('激光冷却与磁光阱技术');

    // html 直传 -> html_fixture；dataCore 抛错 -> archiveError 不阻断正文
    const dcFail = { createObject: async () => { throw new Error('disk full simulated'); } };
    const htmlRes = await extractMod.run({ html }, makeCtx({}, { dataCore: dcFail }));
    expect(htmlRes.sourceMode).toBe('html_fixture');
    expect(htmlRes.text).toContain('激光冷却与磁光阱技术');
    expect(htmlRes.archiveError).toContain('disk full simulated');
    expect(htmlRes.objectRef).toBeUndefined();

    // summarize_source：LLM 可用带链接，LLM 异常回退前 600 字并标 llmSummary:false
    const sumMod = await loadPluginScript('web-clipper', 'adapters/summarize-source.mjs');
    const llmRes = await sumMod.run({ url, allowLoopback: true }, makeCtx({}, {
      provider: {
        complete: async (req: any) => {
          expect(Array.isArray(req.messages)).toBe(true);
          return { content: '1. 冷原子干涉仪灵敏度显著提升。\n2. 可用于空间引力波探测。' };
        },
      },
    }));
    expect(llmRes.llmSummary).toBe(true);
    expect(llmRes.summary).toContain('冷原子干涉仪');
    expect(llmRes.summary).toContain(url);

    const noLlmRes = await sumMod.run({ url, allowLoopback: true }, makeCtx({}, {
      provider: {
        complete: async () => { throw new Error('provider offline'); },
      },
    }));
    expect(noLlmRes.llmSummary).toBe(false);
    expect(noLlmRes.summary).toBe(res.text.slice(0, 600));
    expect(noLlmRes.summary.length).toBeLessThanOrEqual(600);

    await expect(extractMod.run({}, makeCtx())).rejects.toMatchObject({ code: 'PIG_PLUGIN_NOT_CONFIGURED' });
  });
});
