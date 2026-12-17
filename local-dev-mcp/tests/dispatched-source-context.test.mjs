import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
assert.match(src, /normalizeGeminiSourceUrl/);
assert.match(src, /session-hint/);
assert.match(src, /\/local\/t3-events\/submit/);
assert.match(src, /consumeDispatchContextHint\(payload\?\.sourceUrl, payload\?\.sourceHost, payload\?\.dispatchedAt\)/);
assert.match(src, /if \(candidate\.sourceUrl\)/);
assert.match(src, /submitQueue:\s*\{/, 'debug-state 应暴露 submitQueue 概况');
assert.match(src, /dispatchContext:\s*\{/, 'debug-state 应暴露 dispatchContext 缓存概况');
assert.match(src, /recentTrackedThreads:/, 'debug-state 应暴露最近 tracked 线程及其 sourceUrl');
assert.match(src, /sourceOrigin:/, 'debug-state 应暴露最近 tracked 线程的 sourceOrigin');

import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerDevTools, attachT3NotificationMonitor } from '../src/tools.js';
import { T3NotificationMonitor } from '../src/t3-monitor.js';

function extractFn(name) {
  const idx = src.indexOf(`function ${name}(`);
  assert.ok(idx >= 0, `server.js 缺少函数 ${name}`);
  const pStart = src.indexOf('(', idx);
  let pDepth = 0;
  let pEnd = pStart;
  for (let i = pStart; i < src.length; i += 1) {
    if (src[i] === '(') pDepth += 1;
    else if (src[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) { pEnd = i; break; }
    }
  }
  const bStart = src.indexOf('{', pEnd);
  let depth = 0;
  for (let i = bStart; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(idx, i + 1);
    }
  }
  throw new Error(`无法提取 ${name}`);
}

const ctx = {
  URL,
  DISPATCH_CONTEXT_TTL_MS: 300000,
  SUBMIT_QUEUE_TTL_MS: 60000,
  SUBMIT_SAME_TURN_WINDOW_MS: 8000,
  FOREGROUND_NAV_SOURCES: new Set(['sw-tab-activated', 'sw-tab-updated', 'sw-window-focused']),
  BACKGROUND_HINT_SOURCES: new Set(['sw-heartbeat', 'sw-scan', 'sw-startup', 'sw-installed', 'sw-sse-connected', 'content-activity']),
  recentDispatchContexts: [],
  submitQueue: [],
  submitSeq: 0,
  lastConsumedSubmit: null,
  latestExtensionDebugState: null
};
vm.createContext(ctx);
vm.runInContext(
  [
    'normalizeGeminiSourceUrl',
    'normalizeSourceChatId',
    'extractAndStripCallbackTag',
    'pruneDispatchContexts',
    'recordDispatchContextHint',
    'consumeDispatchContextHint',
    'pruneSubmitQueue',
    'enqueueSubmitEvent',
    'lookupRecentSourceTitle',
    'resolveDispatchContextWithSubmitQueue'
  ].map(extractFn).join('\n;\n'),
  ctx
);

const CHAT_A = 'https://gemini.google.com/app/68a6171ba989acee';
const CHAT_B = 'https://gemini.google.com/app/08894afcab724d23';
const ID_A = '68a6171ba989acee';
const ID_B = '08894afcab724d23';

// 1) 显式 sourceChatId / sourceUrl / [cb:<id>] 最高优先级，并从发给 T3 的文本剥离 [cb:<id>]
const tagged = ctx.extractAndStripCallbackTag('请执行任务\n[cb:08894afcab724d23]');
assert.equal(tagged.chatId, ID_B);
assert.equal(tagged.cleanMessage, '请执行任务');

const explicitParam = ctx.resolveDispatchContextWithSubmitQueue({
  sourceChatId: 'c_68a6171ba989acee',
  message: '正常消息\n[cb:08894afcab724d23]'
});
assert.equal(explicitParam.sourceOrigin, 'explicit');
assert.equal(explicitParam.ambiguousSource, false);
assert.equal(explicitParam.sourceChatId, ID_A, '显式 sourceChatId 优先级应高于所有推导');

const explicitFromTag = ctx.resolveDispatchContextWithSubmitQueue({
  message: '帮我跑测试\n[cb:08894afcab724d23]'
});
assert.equal(explicitFromTag.sourceOrigin, 'explicit');
assert.equal(explicitFromTag.sourceChatId, ID_B);
assert.equal(explicitFromTag.sourceUrl, CHAT_B);

// 2) A 与 B 并发提交均无显式 ID 时，TTL 内存在多会话竞争记录必须返回 ambiguousSource: true，绝不盲猜 FIFO
ctx.enqueueSubmitEvent({
  sourceUrl: CHAT_A,
  tabId: 101,
  submittedAt: 1000,
  promptPreview: '任务 A'
});
ctx.enqueueSubmitEvent({
  sourceUrl: CHAT_B,
  tabId: 102,
  submittedAt: 1050,
  promptPreview: '任务 B'
});
assert.equal(ctx.submitQueue.length, 2, 'B 提交绝不允许覆盖未消费的 A');

const competingResult = ctx.resolveDispatchContextWithSubmitQueue('', '', new Date().toISOString());
assert.equal(competingResult.ambiguousSource, true, '多会话竞争时必须拒绝猜测并标记 ambiguousSource: true');
assert.equal(competingResult.sourceChatId, null);
assert.equal(competingResult.sourceOrigin, 'ambiguous');

// 若 A 通过显式 [cb:A] 先行消费了 A 的 submit，队列只剩唯一会话 B，则 B 可安全命中 submit-queue
const resolveAWithTag = ctx.resolveDispatchContextWithSubmitQueue({ message: '任务A\n[cb:68a6171ba989acee]' });
assert.equal(resolveAWithTag.sourceChatId, ID_A);
// 心跳与键鼠活跃事件绝不能覆盖刚发生的唯一 submit 归属
ctx.recordDispatchContextHint(CHAT_A, 'gemini.google.com', '会话 A', CHAT_A, { tabId: 101, active: true, source: 'sw-heartbeat' });
ctx.recordDispatchContextHint(CHAT_A, 'gemini.google.com', '会话 A', CHAT_A, { tabId: 101, active: true, source: 'content-activity' });
const uniqueB = ctx.resolveDispatchContextWithSubmitQueue('', '', new Date().toISOString());
assert.equal(uniqueB.ambiguousSource, false);
assert.equal(uniqueB.sourceOrigin, 'submit-queue');
assert.equal(uniqueB.sourceChatId, ID_B);

// 3) 队列为空时即使 dispatchContext.currentActive 停在某会话，也绝不允许回退到它
ctx.lastConsumedSubmit = null;
ctx.recordDispatchContextHint(CHAT_A, 'gemini.google.com', '会话 A', CHAT_A, { tabId: 101, active: true, source: 'sw-tab-activated' });
const emptyQueueResult = ctx.resolveDispatchContextWithSubmitQueue('', '', new Date().toISOString());
assert.equal(emptyQueueResult.ambiguousSource, true, '无显式 ID 且队列为空时必须返回 ambiguousSource: true');
assert.equal(emptyQueueResult.sourceChatId, null);
assert.equal(emptyQueueResult.sourceUrl, '');
assert.equal(emptyQueueResult.sourceOrigin, 'ambiguous');

// 4) 端到端 MCP tool 测试：验证 t3_handoff_start / t3_thread_send schema、剥离 [cb:<id>] 与 ambiguousSource 行为
async function runToolTests() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3-dispatch-source-'));
  const dataDir = path.join(tempRoot, 'data');
  const t3Home = path.join(tempRoot, 't3home');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(t3Home, 'userdata'), { recursive: true });
  fs.writeFileSync(path.join(t3Home, 'userdata', 'client-settings.json'), JSON.stringify({ followUpBehavior: 'steer' }), 'utf8');

  const recordedCli = path.join(tempRoot, 'cli-invocations.jsonl');
  const fakeEntry = path.join(tempRoot, 'fake-t3.cjs');
  fs.writeFileSync(
    fakeEntry,
    `const fs = require('node:fs');
const args = process.argv.slice(2);
let stdin = '';
if (args[0] === 'auth' && args[1] === 'session' && args[2] === 'issue') {
  process.stdout.write(JSON.stringify({ sessionId: 'dispatch-cli-session', token: 'dispatch-cli-token' }));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'session' && args[2] === 'revoke') {
  process.stdout.write('Revoked');
  process.exit(0);
}
if (args[0] === 'thread' && (args[1] === 'start' || args[1] === 'send')) {
  stdin = fs.readFileSync(0, 'utf8');
  fs.appendFileSync(${JSON.stringify(recordedCli)}, JSON.stringify({ cmd: args[1], stdin }) + '\\n');
}
if (args[0] === 'thread' && args[1] === 'start') {
  process.stdout.write(JSON.stringify({ threadId: 'mcp:test-thread-1', title: '剥离测试', projectId: 'p1' }) + '\\n');
} else if (args[0] === 'thread' && args[1] === 'send') {
  process.stdout.write(JSON.stringify({ runId: 'run:thread:mcp%3Atest-thread-1:ordinal:2', title: '剥离测试' }) + '\\n');
} else if (args[0] === 'thread' && args[1] === 'show') {
  process.stdout.write(JSON.stringify({ thread: { threadId: 'mcp:test-thread-1', title: '剥离测试', latestRunId: 'run:thread:mcp%3Atest-thread-1:ordinal:1' }, messages: [] }) + '\\n');
}
`,
    'utf8'
  );

  const recordedMcp = [];
  const fakeCliToken = 'dispatch-cli-session-token';
  const fakePairingCode = 'FULL-DISPATCHMOCK';
  const fakeOAuthToken = 'dispatch-oauth-mock-token';
  const fakeAuthorizationCode = 'dispatch-auth-code';
  const readBody = (req) => new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
  const mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const rawBody = await readBody(req);
    const sendJson = (status, payload, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(payload));
    };
    if (url.pathname === '/api/auth/pairing-token' && req.method === 'POST') {
      sendJson(200, { id: 'dispatch-pair', credential: fakePairingCode });
      return;
    }
    if (url.pathname === '/api/auth/pairing-links/revoke' && req.method === 'POST') {
      sendJson(200, { revoked: true });
      return;
    }
    if (url.pathname === '/oauth/mcp/register' && req.method === 'POST') {
      sendJson(201, {
        client_id: 'dispatch-client',
        redirect_uris: ['http://127.0.0.1/t3-code-local-mcp-oauth'],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      });
      return;
    }
    if (url.pathname === '/oauth/mcp/authorize' && req.method === 'GET') {
      const q = url.searchParams;
      res.writeHead(302, { location: '/connect-agent?client_id=dispatch-client' });
      res.end();
      return;
    }
    if (url.pathname === '/oauth/mcp/decision' && req.method === 'POST') {
      const auth = JSON.parse(rawBody).authorization;
      sendJson(200, {
        redirectTo: `http://127.0.0.1/t3-code-local-mcp-oauth?code=${fakeAuthorizationCode}&state=${encodeURIComponent(auth.state)}`
      });
      return;
    }
    if (url.pathname === '/oauth/mcp/token' && req.method === 'POST') {
      sendJson(200, {
        access_token: fakeOAuthToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'orchestration:read orchestration:operate settings:write source-control:write'
      });
      return;
    }
    if (url.pathname === '/oauth/mcp/revoke' && req.method === 'POST') {
      res.writeHead(200);
      res.end();
      return;
    }
    if (url.pathname === '/mcp' && req.method === 'POST') {
      const body = JSON.parse(rawBody);
      if (body.method === 'initialize') {
        sendJson(200, {
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock', version: '1' } }
        }, { 'mcp-session-id': 'dispatch-session' });
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/call') {
        recordedMcp.push({ name: body.params?.name, args: body.params?.arguments || {} });
        const name = body.params?.name;
        const args = body.params?.arguments || {};
        if (name === 't3_thread_send') {
          sendJson(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({
            threadId: args.threadId, messageId: 'dispatch-msg', runId: 'run:thread:mcp%3Atest-thread-1:ordinal:2',
            status: 'running', delivery: args.mode === 'queue' ? 'queued' : 'started'
          }) }] } });
          return;
        }
        if (name === 't3_thread_read') {
          sendJson(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({
            thread: { threadId: args.threadId, title: '剥离测试', latestRunId: 'run:thread:mcp%3Atest-thread-1:ordinal:1' },
            messages: []
          }) }] } });
          return;
        }
      }
    }
    sendJson(404, { error: 'not_found' });
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockOrigin = `http://127.0.0.1:${mockServer.address().port}`;

  const testConfig = {
    allowedRoots: [tempRoot],
    maxOutputBytes: 65536,
    magpieSkillsDir: path.join(tempRoot, 'skills'),
    t3DataDir: dataDir,
    t3Home,
    t3ExePath: process.execPath,
    t3EntryScript: fakeEntry,
    t3ServerOrigin: mockOrigin,
    t3McpRunsFile: path.join(dataDir, 't3-mcp-runs.json'),
    t3EmailNotifyEnabled: false,
    extractAndStripCallbackTag: ctx.extractAndStripCallbackTag,
    resolveDispatchContext: (arg) => ctx.resolveDispatchContextWithSubmitQueue(arg)
  };
  const monitor = new T3NotificationMonitor(testConfig);
  const dispatchedEvents = [];
  monitor.setDispatchSink((p) => dispatchedEvents.push(p));
  attachT3NotificationMonitor(monitor);

  const server = new McpServer({ name: 'test', version: '1.0.0' });
  registerDevTools(server, testConfig);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);

  const listed = await client.listTools();
  const handoffTool = listed.tools.find((t) => t.name === 't3_handoff_start');
  const sendTool = listed.tools.find((t) => t.name === 't3_thread_send');
  assert.ok(handoffTool.inputSchema.properties.sourceChatId, 't3_handoff_start schema 必须包含 sourceChatId');
  assert.ok(sendTool.inputSchema.properties.sourceChatId, 't3_thread_send schema 必须包含 sourceChatId');
  assert.ok(sendTool.inputSchema.properties.delivery, 't3_thread_send schema 必须包含 delivery');

  // a) 传 message 末尾带 [cb:08894afcab724d23]：提取 sourceChatId 并从发给 T3 的正文剥离标签
  const resTag = await client.callTool({
    name: 't3_handoff_start',
    arguments: {
      projectPath: tempRoot,
      title: '标签剥离测试',
      message: '请处理以下任务\n[cb:08894afcab724d23]'
    }
  });
  const resTagText = (resTag.content || []).map((c) => c.text).join('\n');
  assert.ok(!resTagText.includes('ambiguousSource: true'));
  assert.equal(monitor.state.tracked['mcp:test-thread-1'].sourceChatId, ID_B);
  assert.equal(monitor.state.tracked['mcp:test-thread-1'].sourceOrigin, 'explicit');

  // b) t3_thread_send 无显式 ID 且队列空：不改写已锚定的 sourceChatId (ID_B)
  await client.callTool({
    name: 't3_thread_send',
    arguments: {
      threadId: 'mcp:test-thread-1',
      message: '继续执行一步'
    }
  });
  assert.equal(recordedMcp.at(-1).name, 't3_thread_send');
  assert.equal(recordedMcp.at(-1).args.threadId, 'mcp:test-thread-1');
  assert.equal(recordedMcp.at(-1).args.message, '继续执行一步');
  assert.equal(recordedMcp.at(-1).args.mode, 'auto');
  assert.equal(monitor.state.tracked['mcp:test-thread-1'].sourceChatId, ID_B, '续发无明确来源时不得覆盖原有归属');

  // c) t3_handoff_start 无显式 ID 且队列空：返回 ambiguousSource 提示且 tracked 中 sourceChatId 为 null
  monitor.state.tracked = {};
  const resAmbiguous = await client.callTool({
    name: 't3_handoff_start',
    arguments: {
      projectPath: tempRoot,
      title: '未知来源测试',
      message: '没有带任何锚点的派活'
    }
  });
  const ambText = (resAmbiguous.content || []).map((c) => c.text).join('\n');
  assert.match(ambText, /未收到明确会话 ID.*回调将挂起等待确认/);
  assert.equal(monitor.state.tracked['mcp:test-thread-1'].sourceChatId, null);
  assert.equal(monitor.state.tracked['mcp:test-thread-1'].ambiguousSource, true);
  assert.equal(monitor.state.tracked['mcp:test-thread-1'].sourceOrigin, 'ambiguous');

  const cliLines = fs.readFileSync(recordedCli, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(cliLines[0].stdin, '请处理以下任务', '发给 T3 的 message 末尾必须去掉 [cb:<id>]');
  assert.ok(!cliLines[0].stdin.includes('[cb:'));

  await client.close();
  await server.close();
  attachT3NotificationMonitor(null);
  await new Promise((resolve) => mockServer.close(resolve));
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

runToolTests().then(() => {
  console.log('dispatched source-context, explicit [cb:<id>] & ambiguousSource guard tests passed');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
