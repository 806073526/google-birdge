import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  GeminiTaskManager,
  buildWrappedPrompt,
  formatReverseDispatchCallbackMessage
} from '../src/gemini-task-manager.js';
import { registerDevTools, attachGeminiTaskManager } from '../src/tools.js';
import {
  loadLocalBridgeConnection,
  createGeminiWebClientServer
} from '../src/gemini-web-client-mcp.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'reverse-dispatch-test-'));
const projectDir = path.join(tempRoot, 'demo-project');
const dataDir = path.join(tempRoot, 'data');
fs.mkdirSync(projectDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

let fakeNowMs = Date.parse('2026-12-27T04:00:00.000Z');
let fakeActiveChat = null;
const orcaCalls = [];
const t3Calls = [];
const sseEvents = [];

const config = {
  allowedRoots: [tempRoot],
  maxOutputBytes: 65536,
  geminiTasksDataDir: dataDir,
  geminiTasksFile: path.join(dataDir, 'gemini-tasks.json'),
  geminiTaskMaxConcurrent: 1,
  geminiTaskTimeoutMs: 60000,
  geminiTaskWatchdogIntervalMs: 5000,
  geminiTaskMentionName: 'Local Windows Dev Mcp',
  now: () => fakeNowMs,
  getActiveGeminiChat: () => fakeActiveChat,
  geminiTaskOrcaSender: async (params) => {
    orcaCalls.push(params);
    return { ok: true };
  },
  geminiTaskT3Sender: async (params) => {
    t3Calls.push(params);
    return 'sent';
  }
};

const manager = new GeminiTaskManager(config);
manager.setDispatchSink((payload) => sseEvents.push(payload));
attachGeminiTaskManager(manager);

try {
  // 1) Wrapped prompt protocol checks
  const wrapped = buildWrappedPrompt({
    taskId: 'gw_test0001',
    projectPath: projectDir,
    prompt: '检查 README 结构并输出摘要',
    title: 'README 巡检'
  });
  assert.ok(wrapped.startsWith('@Local Windows Dev Mcp\n'), 'wrappedPrompt 必须以 @Local Windows Dev Mcp 开头');
  assert.match(wrapped, /taskId:\s*gw_test0001/);
  assert.match(wrapped, /origin:\s*local_caller/);
  assert.match(wrapped, /orca_handoff_start/);
  assert.match(wrapped, /orca_session_send/);
  assert.match(wrapped, /t3_handoff_start/);
  assert.match(wrapped, /t3_thread_send/);
  assert.match(wrapped, /gemini_task_report/);

  // 2) Guardrail: reject projectPath outside allowedRoots
  assert.throws(
    () => manager.dispatchTask({ prompt: 'test', projectPath: os.tmpdir() }),
    /Access denied/,
    '越界 projectPath 必须被 allowedRoots 拦截'
  );

  // 3) Queue + Concurrency = 1
  const t1 = manager.dispatchTask({
    prompt: '分析模块 A',
    projectPath: projectDir,
    mode: 'new_chat',
    title: '任务 A',
    caller: { type: 'orca', sessionId: 'orca_session_id:sess-a1', label: '技术组长' }
  });
  assert.equal(t1.status, 'dispatched', '首个任务立即进入 dispatched');
  assert.ok(t1.taskId.startsWith('gw_'), 'taskId 前缀应为 gw_');
  assert.equal(t1.origin, 'local_caller');
  assert.equal(sseEvents.length, 1);
  assert.equal(sseEvents[0].taskId, t1.taskId);

  const t2 = manager.dispatchTask({
    prompt: '分析模块 B',
    projectPath: projectDir,
    mode: 'reuse_worker',
    title: '任务 B',
    caller: { type: 't3', threadId: 'thread-b2' }
  });
  assert.equal(t2.status, 'queued', '并发=1 时第二个任务必须排队');
  assert.equal(sseEvents.length, 1, '排队中不得提前推送 SSE');
  assert.deepEqual(manager.getCounts(), {
    queued: 1,
    dispatched: 1,
    running: 0,
    active: 1,
    maxConcurrent: 1
  });

  // Persistence check
  assert.ok(fs.existsSync(config.geminiTasksFile), '任务状态应落盘到 gemini-tasks.json');
  const persisted = JSON.parse(fs.readFileSync(config.geminiTasksFile, 'utf8'));
  assert.equal(persisted.tasks.length, 2);

  // 4) Extension ack -> running + bind chatId/chatUrl
  const ackRes = await manager.ackTask(t1.taskId, {
    status: 'running',
    chatUrl: 'https://gemini.google.com/app/abcdef1234567890'
  });
  assert.equal(ackRes.found, true);
  assert.equal(ackRes.task.status, 'running');
  assert.equal(ackRes.task.chatId, 'abcdef1234567890');
  assert.equal(ackRes.task.chatUrl, 'https://gemini.google.com/app/abcdef1234567890');

  // 5) MCP tool gemini_task_report completes t1, wakes Orca, prevents duplicate, promotes t2!
  const devServer = new McpServer({ name: 'test-dev', version: '1.0.0' });
  registerDevTools(devServer, { ...config, geminiTaskManager: manager });
  const devClient = new Client({ name: 'test-dev-client', version: '1.0.0' });
  const [devClientTransport, devServerTransport] = InMemoryTransport.createLinkedPair();
  await devServer.connect(devServerTransport);
  await devClient.connect(devClientTransport);

  const report1 = await devClient.callTool({
    name: 'gemini_task_report',
    arguments: {
      taskId: t1.taskId,
      status: 'completed',
      summary: '已完成模块 A 分析并修复边界条件',
      changedFiles: ['src/a.js', 'tests/a.test.js']
    }
  });
  assert.ok(!report1.isError, 'gemini_task_report 首次结单应成功');
  const report1Text = report1.content.map((c) => c.text).join('\n');
  assert.match(report1Text, /callerCallback: sent \(orca\)/);
  assert.match(report1Text, new RegExp(`queuePromoted: ${t2.taskId}`));

  assert.equal(orcaCalls.length, 1, '应回调唤醒 Orca 原会话');
  assert.equal(orcaCalls[0].sessionId, 'orca_session_id:sess-a1');
  assert.match(orcaCalls[0].message, /\[Gemini网页端回调\]\[COMPLETED\]/);
  assert.match(orcaCalls[0].message, /src\/a\.js, tests\/a\.test\.js/);
  assert.match(orcaCalls[0].message, /https:\/\/gemini\.google\.com\/app\/abcdef1234567890/);

  // Duplicate gemini_task_report must be ignored & not re-notify
  const reportDup = await devClient.callTool({
    name: 'gemini_task_report',
    arguments: {
      taskId: t1.taskId,
      status: 'failed',
      summary: '重复覆盖测试'
    }
  });
  assert.ok(!reportDup.isError);
  assert.match(reportDup.content[0].text, /duplicate report ignored/i);
  assert.equal(manager.getTask(t1.taskId).status, 'completed', '重复结单不得覆盖已完成状态');
  assert.equal(orcaCalls.length, 1, '重复结单不得重复回调');

  // Fallback complete on already-completed task must also be ignored
  const fbDup = await manager.fallbackCompleteTask(t1.taskId, { text: 'DOM 兜底正文' });
  assert.equal(fbDup.duplicate, true);
  assert.equal(fbDup.ignored, true);
  assert.equal(manager.getTask(t1.taskId).completionSource, 'mcp_report');

  // Verify t2 auto-promoted to dispatched via SSE
  assert.equal(manager.getTask(t2.taskId).status, 'dispatched');
  assert.equal(sseEvents.length, 2);
  assert.equal(sseEvents[1].taskId, t2.taskId);

  // 6) DOM fallback completion on t2 -> wakes T3 thread!
  await manager.ackTask(t2.taskId, { status: 'running', chatId: 'chat2222' });
  const fbRes = await manager.fallbackCompleteTask(t2.taskId, {
    text: '模块 B 巡检结果：一切正常（由 DOM 兜底回传）',
    chatUrl: 'https://gemini.google.com/app/chat2222'
  });
  assert.equal(fbRes.found, true);
  assert.equal(fbRes.duplicate, false);
  assert.equal(fbRes.task.status, 'completed');
  assert.equal(fbRes.task.completionSource, 'dom_fallback');
  assert.equal(t3Calls.length, 1, '应回调唤醒 T3 原线程');
  assert.equal(t3Calls[0].threadId, 'thread-b2');
  assert.match(t3Calls[0].message, /\[Gemini网页端回调\]\[COMPLETED\]/);
  assert.match(t3Calls[0].message, /dom_fallback/);

  // 7) Watchdog timeout + queue promotion
  const t3 = manager.dispatchTask({
    prompt: '长时间任务 C',
    projectPath: projectDir,
    title: '任务 C',
    caller: { type: 'orca', bot: '技术组长' }
  });
  const t4 = manager.dispatchTask({
    prompt: '排队任务 D',
    projectPath: projectDir,
    title: '任务 D',
    caller: { type: 'codex' }
  });
  assert.equal(t3.status, 'dispatched');
  assert.equal(t4.status, 'queued');
  await manager.ackTask(t3.taskId, { status: 'running', chatId: 'chat3333' });

  fakeNowMs += 65000; // exceed 60s timeout
  const timedOutList = await manager.checkTimeouts();
  assert.equal(timedOutList.length, 1);
  assert.equal(timedOutList[0].taskId, t3.taskId);
  assert.equal(timedOutList[0].status, 'timed_out');
  assert.equal(orcaCalls.length, 2, '超时后应回调通知 Orca 发起方');
  assert.equal(orcaCalls[1].bot, '技术组长');
  assert.match(orcaCalls[1].message, /\[Gemini网页端回调\]\[TIMED_OUT\]/);
  assert.equal(manager.getTask(t4.taskId).status, 'dispatched', '超时释放槽位后应自动推进下一个排队任务');

  // 8) ack failed (e.g. login expired) & cancel task
  const t5 = manager.dispatchTask({
    prompt: '排队任务 E',
    projectPath: projectDir,
    caller: { type: 'codex' }
  });
  const t6 = manager.dispatchTask({
    prompt: '排队任务 F',
    projectPath: projectDir,
    caller: { type: 'codex' }
  });
  // Cancel queued t5 first
  const cancelRes = manager.cancelTask(t5.taskId, '不再需要');
  assert.equal(cancelRes.task.status, 'cancelled');
  // Ack failed on running/dispatched t4 -> promotes t6 (skipping cancelled t5)
  const ackFailRes = await manager.ackTask(t4.taskId, { status: 'failed', error: '登录态失效' });
  assert.equal(ackFailRes.task.status, 'failed');
  assert.equal(ackFailRes.task.completionSource, 'ack_failed');
  assert.equal(manager.getTask(t6.taskId).status, 'dispatched', 'ack failed 应推进跳过 cancelled 并派发 t6');
  // Codex caller does not push Orca/T3 callbacks
  assert.equal(orcaCalls.length, 2);
  assert.equal(t3Calls.length, 1);

  // Cancel t6 to leave queue clean for client MCP test
  manager.cancelTask(t6.taskId, 'cleanup');

  // 8.5) Strict binding regression (gw_a307fe7b dom_fallback cross-talk guard)
  const tBound = manager.dispatchTask({
    prompt: '严格绑定回归测试',
    projectPath: projectDir,
    mode: 'new_chat',
    caller: { type: 'codex' }
  });
  const boundAck = await manager.ackTask(tBound.taskId, {
    status: 'running',
    workerTabId: 101,
    chatUrl: 'https://gemini.google.com/app/8eac98d44eba713e'
  });
  assert.equal(boundAck.task.workerTabId, 101);
  assert.equal(boundAck.task.chatId, '8eac98d44eba713e');

  const wrongChatAck = await manager.ackTask(tBound.taskId, {
    status: 'running',
    workerTabId: 101,
    chatUrl: 'https://gemini.google.com/app/295b6a9c9363f821'
  });
  assert.equal(wrongChatAck.rejected, true, '已绑定 chatId 后不得被其他会话 ack 覆盖');
  assert.equal(wrongChatAck.reason, 'chatId-mismatch');
  assert.equal(manager.getTask(tBound.taskId).chatUrl, 'https://gemini.google.com/app/8eac98d44eba713e');

  const wrongTabAck = await manager.ackTask(tBound.taskId, {
    status: 'running',
    workerTabId: 202,
    chatUrl: 'https://gemini.google.com/app/8eac98d44eba713e'
  });
  assert.equal(wrongTabAck.rejected, true, '已绑定 workerTabId 后不得被其他标签页 ack 覆盖');
  assert.equal(wrongTabAck.reason, 'workerTabId-mismatch');

  const wrongChatFb = await manager.fallbackCompleteTask(tBound.taskId, {
    workerTabId: 101,
    chatUrl: 'https://gemini.google.com/app/295b6a9c9363f821',
    text: 'AI排班无关总结'
  });
  assert.equal(wrongChatFb.rejected, true, '无关会话绝不能触发 fallback-complete 覆盖原任务');
  assert.equal(wrongChatFb.reason, 'chatId-mismatch');
  assert.equal(manager.getTask(tBound.taskId).status, 'running');
  assert.equal(manager.getTask(tBound.taskId).chatUrl, 'https://gemini.google.com/app/8eac98d44eba713e');

  const wrongTabFb = await manager.fallbackCompleteTask(tBound.taskId, {
    workerTabId: 202,
    chatUrl: 'https://gemini.google.com/app/8eac98d44eba713e',
    text: '串台标签页总结'
  });
  assert.equal(wrongTabFb.rejected, true, '非绑定 workerTabId 绝不能触发 fallback-complete');
  assert.equal(wrongTabFb.reason, 'workerTabId-mismatch');
  assert.equal(manager.getTask(tBound.taskId).status, 'running');

  const validFb = await manager.fallbackCompleteTask(tBound.taskId, {
    workerTabId: 101,
    chatUrl: 'https://gemini.google.com/app/8eac98d44eba713e',
    text: '原绑定标签页合法兜底完成'
  });
  assert.equal(validFb.task.status, 'completed');
  assert.equal(validFb.task.chatId, '8eac98d44eba713e');

  // 8.6) continue_chat / chatUrl / continueTaskId / activeChat fallback / smooth degrade
  const tContUrl = manager.dispatchTask({
    prompt: '按显式 chatUrl 续接',
    projectPath: projectDir,
    chatUrl: 'https://gemini.google.com/u/0/app/explicit9988',
    caller: { type: 'codex' }
  });
  assert.equal(tContUrl.mode, 'continue_chat');
  assert.equal(tContUrl.targetChatUrl, 'https://gemini.google.com/app/explicit9988');
  assert.equal(tContUrl.targetChatId, 'explicit9988');
  assert.equal(sseEvents[sseEvents.length - 1].targetChatUrl, 'https://gemini.google.com/app/explicit9988');
  await manager.reportTask(tContUrl.taskId, { status: 'completed', summary: 'url续接完成' });

  const tContTask = manager.dispatchTask({
    prompt: '按 continueTaskId 续接',
    projectPath: projectDir,
    mode: 'continue_chat',
    continueTaskId: tBound.taskId,
    caller: { type: 'codex' }
  });
  assert.equal(tContTask.mode, 'continue_chat');
  assert.equal(tContTask.continueTaskId, tBound.taskId);
  assert.equal(tContTask.targetChatUrl, 'https://gemini.google.com/app/8eac98d44eba713e');
  assert.equal(sseEvents[sseEvents.length - 1].targetChatUrl, 'https://gemini.google.com/app/8eac98d44eba713e');
  manager.cancelTask(tContTask.taskId, 'cleanup');

  fakeActiveChat = {
    chatId: 'active776655',
    sourceUrl: 'https://gemini.google.com/app/active776655',
    title: '当前活跃会话'
  };
  const tContActive = manager.dispatchTask({
    prompt: '回退到 activeGeminiChatStore 续接',
    projectPath: projectDir,
    mode: 'continue_chat',
    caller: { type: 'codex' }
  });
  assert.equal(tContActive.mode, 'continue_chat');
  assert.equal(tContActive.targetChatUrl, 'https://gemini.google.com/app/active776655');
  manager.cancelTask(tContActive.taskId, 'cleanup');

  fakeActiveChat = null;
  const tContDegrade = manager.dispatchTask({
    prompt: '无可用会话时平滑降级为 new_chat',
    projectPath: projectDir,
    mode: 'continue_chat',
    caller: { type: 'codex' }
  });
  assert.equal(tContDegrade.mode, 'new_chat', '无法解析任何续接目标时应平滑降级为 new_chat');
  assert.equal(tContDegrade.targetChatUrl, '');
  manager.cancelTask(tContDegrade.taskId, 'cleanup');

  await devClient.close();
  await devServer.close();

  // 9) Standalone gemini-web-client-mcp.js test against mock local-dev-mcp HTTP server
  const fakeToken = 'tok-reverse-dispatch-unit-test-only';
  const mockServer = http.createServer((req, res) => {
    if (req.headers['x-local-token'] !== fakeToken) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      if (req.method === 'POST' && url.pathname === '/local/gemini-tasks/dispatch') {
        const created = manager.dispatchTask(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, task: created, counts: manager.getCounts() }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/local/gemini-tasks') {
        const limit = Number(url.searchParams.get('limit')) || 20;
        const status = url.searchParams.get('status') || '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, tasks: manager.listTasks({ limit, status }), counts: manager.getCounts() }));
        return;
      }
      const idMatch = /^\/local\/gemini-tasks\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && idMatch) {
        const found = manager.getTask(decodeURIComponent(idMatch[1]));
        if (!found) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Task not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, task: found }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const addr = mockServer.address();
  const mockConfigFile = path.join(dataDir, 'config.json');
  fs.writeFileSync(
    mockConfigFile,
    JSON.stringify({ host: '127.0.0.1', port: addr.port, localEventToken: fakeToken }),
    'utf8'
  );

  // Verify dynamic config loading without hardcoded tokens
  const conn = loadLocalBridgeConnection({ configFile: mockConfigFile });
  assert.equal(conn.baseUrl, `http://127.0.0.1:${addr.port}`);
  assert.equal(conn.token, fakeToken);

  const clientMcpServer = createGeminiWebClientServer({ configFile: mockConfigFile });
  const mcpClient = new Client({ name: 'codex-local-client', version: '1.0.0' });
  const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
  await clientMcpServer.connect(sTransport);
  await mcpClient.connect(cTransport);

  const listedTools = (await mcpClient.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(
    listedTools,
    ['gemini_web_dispatch', 'gemini_web_list', 'gemini_web_status', 'gemini_web_wait'],
    'gemini-web-client-mcp 必须暴露全部 4 个工具'
  );

  const dispatchRes = await mcpClient.callTool({
    name: 'gemini_web_dispatch',
    arguments: {
      prompt: '帮我检查 src 目录',
      projectPath: projectDir,
      callerType: 'codex',
      mode: 'new_chat',
      title: 'Codex 同步任务'
    }
  });
  assert.ok(!dispatchRes.isError, 'gemini_web_dispatch 应成功');
  const dispatchText = dispatchRes.content[0].text;
  const dispatchedTaskId = /^taskId:\s*(gw_\S+)/m.exec(dispatchText)?.[1];
  assert.ok(dispatchedTaskId, `应返回 taskId: ${dispatchText}`);

  const statusRes = await mcpClient.callTool({
    name: 'gemini_web_status',
    arguments: { taskId: dispatchedTaskId }
  });
  assert.ok(!statusRes.isError);
  assert.match(statusRes.content[0].text, /status: dispatched/);

  const listRes = await mcpClient.callTool({
    name: 'gemini_web_list',
    arguments: { limit: 10, status: 'dispatched' }
  });
  assert.ok(!listRes.isError);
  assert.match(listRes.content[0].text, new RegExp(dispatchedTaskId));

  // Complete the task asynchronously after 80ms so gemini_web_wait observes transition to completed
  setTimeout(() => {
    manager.reportTask(dispatchedTaskId, {
      status: 'completed',
      summary: 'Codex 等待的任务已顺利完成',
      changedFiles: ['README.md']
    }).catch(() => {});
  }, 80);

  const waitRes = await mcpClient.callTool({
    name: 'gemini_web_wait',
    arguments: {
      taskId: dispatchedTaskId,
      timeoutSeconds: 5,
      pollIntervalSeconds: 0.1
    }
  });
  assert.ok(!waitRes.isError);
  assert.match(waitRes.content[0].text, /status: completed/);
  assert.match(waitRes.content[0].text, /Codex 等待的任务已顺利完成/);
  assert.match(waitRes.content[0].text, /README\.md/);

  // Format check
  const formatted = formatReverseDispatchCallbackMessage(manager.getTask(dispatchedTaskId));
  assert.match(formatted, /\[Gemini网页端回调\]\[COMPLETED\]/);

  // MCP gemini_web_dispatch with mode=continue_chat + chatUrl + continueTaskId
  const mcpContinueUrlRes = await mcpClient.callTool({
    name: 'gemini_web_dispatch',
    arguments: {
      prompt: 'MCP 续接原会话',
      projectPath: projectDir,
      callerType: 'codex',
      mode: 'continue_chat',
      chatUrl: 'https://gemini.google.com/app/mcpcont1122',
      title: 'MCP continue_chat'
    }
  });
  assert.ok(!mcpContinueUrlRes.isError);
  assert.match(mcpContinueUrlRes.content[0].text, /mode: continue_chat/);
  assert.match(mcpContinueUrlRes.content[0].text, /targetChatUrl: https:\/\/gemini\.google\.com\/app\/mcpcont1122/);
  const mcpContId = /^taskId:\s*(gw_\S+)/m.exec(mcpContinueUrlRes.content[0].text)?.[1];
  if (mcpContId) manager.cancelTask(mcpContId, 'cleanup');

  await mcpClient.close();
  await clientMcpServer.close();
  await new Promise((resolve) => mockServer.close(resolve));

  console.log('reverse-dispatch tests passed: state machine, concurrency=1 queue, wrappedPrompt guardrails, gemini_task_report dedupe, DOM fallback, watchdog timeout, Orca/T3/Codex callback routing, and gemini-web-client-mcp 4 tools');
} finally {
  manager.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
