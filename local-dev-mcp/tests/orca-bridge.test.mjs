import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerDevTools, attachOrcaNotificationMonitor } from '../src/tools.js';
import { callOrcaRuntimeRpc, stripOrcaSessionPrefix, formatOrcaSessionAddress } from '../src/orca-bridge.js';
import { OrcaNotificationMonitor } from '../src/orca-monitor.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-bridge-test-'));
const projectDir = path.join(tempRoot, 'evolWork');
const dataDir = path.join(tempRoot, 'data');
fs.mkdirSync(projectDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

// 1) Prefix helpers
assert.equal(stripOrcaSessionPrefix('orca_session_id:abc-123'), 'abc-123');
assert.equal(stripOrcaSessionPrefix('orca:abc-123'), 'abc-123');
assert.equal(formatOrcaSessionAddress('abc-123'), 'orca_session_id:abc-123');
assert.equal(formatOrcaSessionAddress('term_xyz'), 'term_xyz');

// 2) Named-pipe Runtime RPC transport test (keepalive + NDJSON framing + secret redaction)
async function testNamedPipeRpc() {
  const pipeName = process.platform === 'win32'
    ? `\\\\.\\pipe\\orca-test-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    : path.join(tempRoot, 'orca-test.sock');
  const fakeSecret = 'super-secret-orca-runtime-token-999';
  const runtimeFile = path.join(tempRoot, 'orca-runtime.json');
  fs.writeFileSync(runtimeFile, JSON.stringify({
    runtimeId: 'rt-test-1',
    pid: process.pid,
    transports: [{ kind: process.platform === 'win32' ? 'named-pipe' : 'unix', endpoint: pipeName }],
    authToken: fakeSecret
  }), 'utf8');

  const server = net.createServer((socket) => {
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx === -1) return;
      const req = JSON.parse(buf.slice(0, idx));
      assert.equal(req.authToken, fakeSecret);
      if (req.method === 'bots.groups.list') {
        socket.write(`${JSON.stringify({ _keepalive: true })}\n`);
        socket.write(`${JSON.stringify({
          id: req.id,
          ok: true,
          result: { groups: [{ id: 'g-1', name: 'Evol 研发团队', members: [] }] }
        })}\n`);
      } else {
        socket.write(`${JSON.stringify({
          id: req.id,
          ok: false,
          error: { code: 'denied', message: `bad call with ${fakeSecret}` }
        })}\n`);
      }
    });
  });

  await new Promise((resolve) => server.listen(pipeName, resolve));
  try {
    const okRes = await callOrcaRuntimeRpc('bots.groups.list', {}, { orcaRuntimeFile: runtimeFile });
    assert.equal(okRes.result.groups[0].name, 'Evol 研发团队');

    await assert.rejects(
      () => callOrcaRuntimeRpc('secret.fail', {}, { orcaRuntimeFile: runtimeFile }),
      (err) => {
        assert.ok(!String(err.message).includes(fakeSecret), '错误信息绝不能泄露 authToken');
        assert.match(err.message, /\[redacted\]/);
        return true;
      }
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// 3) Mock Orca CLI + RPC end-to-end MCP tool tests & OrcaNotificationMonitor callback tests
async function testMcpToolsAndCallbacks() {
  const cliCalls = [];
  let waitBehavior = { status: 'done', outcome: 'success', orcaSessionId: 'home-tz-1' };
  let agentShowState = 'done';
  let agentUpdatedAt = 1798260000000;
  let agentEntries = [
    { kind: 'message', role: 'user', text: '旧消息' },
    { kind: 'message', role: 'assistant', text: '旧回复' }
  ];

  const mockBots = [
    { id: 'bot-tz', name: '技术组长', agent: 'antigravity', paused: false, specialty: '总控中枢', chats: { count: 2, home: true } },
    { id: 'bot-fe', name: '前端工程师', agent: 'antigravity', paused: false, specialty: '前端研发', chats: { count: 2, home: true } },
    { id: 'bot-qa', name: '测试工程师', agent: 'codex', paused: false, specialty: '测试执行', chats: { count: 2, home: true } }
  ];
  const mockGroups = [
    {
      id: 'group-evol-1',
      name: 'Evol 研发团队',
      replyMode: { kind: 'bot', botId: 'bot-tz' },
      members: [
        { botId: 'bot-tz', sessionId: 'bot-group-member-tz' },
        { botId: 'bot-fe', sessionId: 'bot-group-member-fe' },
        { botId: 'bot-qa', sessionId: 'bot-group-member-qa' }
      ],
      latest: { authorName: '技术组长', text: '你好！技术组长已就位。', at: 1798259260404 }
    }
  ];

  const orcaCliRunner = async (args, opts = {}) => {
    cliCalls.push({ args: [...args], stdinText: opts.stdinText ?? null });
    const key = args.slice(0, 2).join(' ');
    const wrap = (result) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '', json: { ok: true, result } });

    if (args[0] === 'status') {
      return wrap({
        app: { running: true, pid: 78668 },
        runtime: { appVersion: '1.4.322', state: 'ready', runtimeId: 'rt-mock' },
        graph: { state: 'ready' }
      });
    }
    if (key === 'agent installed') {
      return wrap({
        agents: [
          { id: 'codex', name: 'Codex', default: false },
          { id: 'antigravity', name: 'Antigravity', default: true }
        ]
      });
    }
    if (key === 'agent hooks') {
      return wrap({
        enabled: true,
        statuses: [
          { agent: 'antigravity', state: 'installed' },
          { agent: 'codex', state: 'installed' }
        ]
      });
    }
    if (key === 'bot list') return wrap({ bots: mockBots, unreachable: [] });
    if (key === 'bot chats') {
      const botIdx = args.indexOf('--bot');
      const botName = botIdx >= 0 ? args[botIdx + 1] : '';
      if (botName === '技术组长') {
        return wrap({
          bot: '技术组长',
          chats: [
            { id: 'bot-group-member-tz', title: 'Evol 研发团队', home: false, closed: false, lastActivityAt: 1798259260404, lastSaid: '群内回复' },
            { id: 'home-tz-1', title: 'Home', home: true, closed: false, lastActivityAt: 1798258212265, lastSaid: '你好！' }
          ]
        });
      }
      return wrap({
        bot: botName,
        chats: [
          { id: `home-${botName}`, title: 'Home', home: true, closed: false, lastActivityAt: 1798258200000, lastSaid: '就绪' }
        ]
      });
    }
    if (key === 'worktree list') {
      return wrap({
        worktrees: [
          { id: `repo-1::${projectDir}`, path: projectDir, displayName: 'evolWork' }
        ]
      });
    }
    if (key === 'agent list') {
      return wrap({
        agents: [
          {
            orcaSessionId: 'home-tz-1',
            kind: 'chat',
            agent: 'antigravity',
            state: agentShowState,
            worktreeId: 'folder:tz',
            workspace: '技术组长',
            title: '技术组长',
            lastAssistantMessage: '你好！',
            updatedAt: agentUpdatedAt
          },
          {
            orcaSessionId: 'wt-session-1',
            kind: 'chat',
            agent: 'codex',
            state: 'done',
            worktreeId: `repo-1::${projectDir}`,
            workspace: 'evolWork',
            title: 'evolWork',
            lastAssistantMessage: '已分析完模块',
            updatedAt: 1798259999999
          }
        ]
      });
    }
    if (key === 'agent send') {
      const addr = args[2];
      const sid = stripOrcaSessionPrefix(addr);
      return wrap({
        status: 'accepted',
        receipt: {
          requestId: `req-${sid}-${cliCalls.length}`,
          orcaSessionId: sid,
          delivery: 'handed_to_agent'
        }
      });
    }
    if (key === 'agent wait') {
      return wrap(waitBehavior);
    }
    if (key === 'agent show') {
      const sid = stripOrcaSessionPrefix(args[2]);
      return wrap({
        orcaSessionId: sid,
        kind: 'chat',
        places: [
          {
            orcaSessionId: sid,
            kind: 'chat',
            agent: 'antigravity',
            state: agentShowState,
            workspace: sid.includes('wt-') ? 'evolWork' : '技术组长',
            title: sid.includes('wt-') ? 'evolWork' : '技术组长',
            lastAssistantMessage: agentEntries.at(-1)?.text || '',
            updatedAt: agentUpdatedAt
          }
        ]
      });
    }
    if (key === 'agent read') {
      const sid = stripOrcaSessionPrefix(args[2]);
      return wrap({
        orcaSessionId: sid,
        kind: 'chat',
        agent: 'antigravity',
        state: agentShowState,
        entries: agentEntries
      });
    }
    if (key === 'agent launch') {
      return wrap({
        launch: {
          outcome: { kind: 'structured', handle: 'orca_session_id:wt-launch-99' },
          prompt: { outcome: 'journaled' },
          receipt: { detail: 'started chat' }
        }
      });
    }
    if (key === 'worktree create') {
      return wrap({
        worktree: { id: 'wt-created-1' },
        launch: {
          outcome: { kind: 'structured', handle: 'orca_session_id:wt-create-77' },
          prompt: { outcome: 'journaled' }
        }
      });
    }
    if (key === 'orchestration send') {
      return wrap({ messageId: 'orch-msg-1' });
    }
    throw new Error(`Unexpected mock CLI call: ${args.join(' ')}`);
  };

  const orcaRuntimeRpc = async (method) => {
    if (method === 'bots.groups.list') {
      return { ok: true, result: { groups: mockGroups } };
    }
    throw new Error(`Unexpected mock RPC: ${method}`);
  };

  const extractAndStripCallbackTag = (message) => {
    const raw = String(message ?? '');
    const m = /\[cb:\s*([A-Za-z0-9._-]+)\s*\]/i.exec(raw);
    if (!m) return { chatId: '', cleanMessage: raw };
    return {
      chatId: m[1],
      cleanMessage: raw.replace(/[ \t\r\n]*\[cb:\s*[A-Za-z0-9._-]+\s*\][ \t]*$/i, '').trimEnd()
    };
  };

  const resolveDispatchContext = (opts = {}) => {
    const explicitChat = opts.sourceChatId || extractAndStripCallbackTag(opts.message || '').chatId;
    if (explicitChat) {
      return {
        sourceUrl: `https://gemini.google.com/app/${explicitChat}`,
        sourceChatId: explicitChat,
        sourceTitle: '测试对话',
        sourceHost: 'gemini.google.com',
        sourceOrigin: 'explicit',
        ambiguousSource: false
      };
    }
    return {
      sourceUrl: '',
      sourceChatId: null,
      sourceTitle: '',
      sourceHost: '',
      sourceOrigin: 'ambiguous',
      ambiguousSource: true
    };
  };

  const config = {
    allowedRoots: [tempRoot],
    maxOutputBytes: 65536,
    magpieSkillsDir: path.join(tempRoot, 'skills'),
    t3DataDir: dataDir,
    orcaDataDir: dataDir,
    orcaCliRunner,
    orcaRuntimeRpc,
    orcaPollIntervalMs: 60000,
    orcaWaitTimeoutSeconds: 5,
    extractAndStripCallbackTag,
    resolveDispatchContext
  };

  const monitor = new OrcaNotificationMonitor(config);
  const sseEvents = [];
  const dispatchedEvents = [];
  monitor.setEventSink((ev) => sseEvents.push(ev));
  monitor.setDispatchSink((p) => dispatchedEvents.push(p));
  attachOrcaNotificationMonitor(monitor);

  const server = new McpServer({ name: 'test-orca', version: '1.0.0' });
  registerDevTools(server, config);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);

  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content || []).map((c) => c.text || '').join('\n');
    return { isError: Boolean(res.isError), text };
  };

  // a) orca_status
  const statusOut = await call('orca_status');
  assert.equal(statusOut.isError, false);
  assert.match(statusOut.text, /1\.4\.322/);
  assert.match(statusOut.text, /技术组长/);
  assert.match(statusOut.text, /Evol 研发团队/);
  assert.match(statusOut.text, /antigravity.*\[default\]/);

  // b) Parameter validation errors
  const emptyTarget = await call('orca_handoff_start', { message: 'hello' });
  assert.equal(emptyTarget.isError, true);
  assert.match(emptyTarget.text, /bot \/ group.*projectPath/);

  const conflictTarget = await call('orca_handoff_start', { bot: '技术组长', projectPath: projectDir, message: 'hello' });
  assert.equal(conflictTarget.isError, true);

  const effortNoModel = await call('orca_handoff_start', { projectPath: projectDir, effort: 'high', message: 'hello' });
  assert.equal(effortNoModel.isError, true);
  assert.match(effortNoModel.text, /model is required/);

  const outsideRoot = await call('orca_handoff_start', { projectPath: 'C:\\Windows', message: 'hello' });
  assert.equal(outsideRoot.isError, true);
  assert.match(outsideRoot.text, /Access denied/);

  // c) Bot mode with [cb:<id>] tag: strips tag, anchors sourceChatId, fires callback via agent.wait!
  agentEntries = [
    { kind: 'message', role: 'user', text: '请汇报当前状态' },
    { kind: 'message', role: 'assistant', text: '技术组长已收到并完成核查！' }
  ];
  const botDispatch = await call('orca_handoff_start', {
    bot: '技术组长',
    title: '状态核查',
    message: '请汇报当前状态\n[cb:08894afcab724d23]'
  });
  assert.equal(botDispatch.isError, false, botDispatch.text);
  assert.match(botDispatch.text, /sessionId: orca_session_id:home-tz-1/);
  assert.ok(!botDispatch.text.includes('ambiguousSource'));
  const lastSendCall = [...cliCalls].reverse().find((c) => c.args[0] === 'agent' && c.args[1] === 'send');
  assert.equal(lastSendCall.args[3], '请汇报当前状态', '发给 Orca 的文本必须剥离 [cb:<id>]');

  // Wait briefly for the async agent.wait mock to resolve and fire SSE callback
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sseEvents.length, 1, '带明确 sourceChatId 的派发完成后必须推送 1 条 SSE 回调');
  assert.equal(sseEvents[0].provider, 'orca');
  assert.equal(sseEvents[0].threadId, 'orca:home-tz-1');
  assert.equal(sseEvents[0].sourceChatId, '08894afcab724d23');
  assert.equal(sseEvents[0].status, 'completed');
  assert.match(sseEvents[0].summary, /技术组长已收到并完成核查/);

  // Deduplication check: calling _completeTurn again for the same (sessionId, turnId) MUST NOT emit a duplicate
  const dupResult = await monitor._completeTurn('home-tz-1', sseEvents[0].turnId, 'completed', { entries: agentEntries });
  assert.equal(dupResult, false, '同 (sessionId, turnId) 不得重复推送');
  assert.equal(sseEvents.length, 1);

  // d) Fail-closed: Group mode WITHOUT sourceChatId / [cb:<id>] MUST NOT emit any SSE callback!
  const groupDispatchNoSource = await call('orca_handoff_start', {
    group: 'Evol 研发团队',
    message: '@前端工程师 请看下按钮样式'
  });
  assert.equal(groupDispatchNoSource.isError, false, groupDispatchNoSource.text);
  assert.match(groupDispatchNoSource.text, /bot: 前端工程师/);
  assert.match(groupDispatchNoSource.text, /sessionId: orca_session_id:bot-group-member-fe/);
  assert.match(groupDispatchNoSource.text, /未收到明确会话 ID/);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sseEvents.length, 1, '无明确 sourceChatId 的派发严禁推送任何回调');
  assert.equal(monitor.state.tracked['bot-group-member-fe'].ambiguousSource, true);
  assert.equal(monitor.state.tracked['bot-group-member-fe'].sourceChatId, null);

  // e) Group mode with default responder (no @mention)
  const groupDefault = await call('orca_handoff_start', {
    group: 'Evol 研发团队',
    message: '今天任务汇总',
    sourceChatId: '68a6171ba989acee'
  });
  assert.equal(groupDefault.isError, false, groupDefault.text);
  assert.match(groupDefault.text, /bot: 技术组长/);
  assert.match(groupDefault.text, /sessionId: orca_session_id:bot-group-member-tz/);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sseEvents.length, 2);
  assert.equal(sseEvents[1].threadId, 'orca:bot-group-member-tz');
  assert.equal(sseEvents[1].sourceChatId, '68a6171ba989acee');

  // f) Worktree mode (existing workspace -> agent launch, + poll fallback completion)
  agentShowState = 'working';
  const wtLaunch = await call('orca_handoff_start', {
    projectPath: projectDir,
    agent: 'codex',
    model: 'gpt-6-astra',
    effort: 'high',
    message: '分析模块结构',
    sourceChatId: '1122334455667788'
  });
  assert.equal(wtLaunch.isError, false, wtLaunch.text);
  assert.match(wtLaunch.text, /sessionId: orca_session_id:wt-launch-99/);
  await monitor.scan(); // still working
  assert.equal(sseEvents.length, 2);

  // Transition to done with new reply -> poll detects completion and emits once
  agentShowState = 'done';
  agentUpdatedAt += 5000;
  agentEntries = [
    { kind: 'message', role: 'user', text: '分析模块结构' },
    { kind: 'message', role: 'assistant', text: '模块结构分析完毕。' }
  ];
  await monitor.scan();
  assert.equal(sseEvents.length, 3, 'Worktree launch 完成后应经轮询兜底推送回调');
  assert.equal(sseEvents[2].threadId, 'orca:wt-launch-99');
  assert.equal(sseEvents[2].sourceChatId, '1122334455667788');
  await monitor.scan();
  assert.equal(sseEvents.length, 3, '二次扫描不得重复推送');

  // g) Worktree create mode
  const wtCreate = await call('orca_handoff_start', {
    projectPath: projectDir,
    worktreeName: 'feat-orca-test',
    agent: 'antigravity',
    message: '新建 worktree 测试',
    sourceChatId: '1122334455667788'
  });
  assert.equal(wtCreate.isError, false, wtCreate.text);
  assert.match(wtCreate.text, /sessionId: orca_session_id:wt-create-77/);
  assert.match(wtCreate.text, /worktree\.create/);

  // h) orca_session_list & orca_session_show & orca_session_send
  const listAll = await call('orca_session_list');
  assert.equal(listAll.isError, false);
  assert.match(listAll.text, /Evol 研发团队/);
  assert.match(listAll.text, /技术组长/);
  assert.match(listAll.text, /evolWork/);

  const listByProj = await call('orca_session_list', { projectPath: projectDir });
  assert.equal(listByProj.isError, false);
  assert.match(listByProj.text, /wt-session-1/);

  const showOut = await call('orca_session_show', { sessionId: 'orca_session_id:home-tz-1', limit: 5 });
  assert.equal(showOut.isError, false);
  assert.match(showOut.text, /Session: orca_session_id:home-tz-1/);
  assert.match(showOut.text, /模块结构分析完毕/);

  // orca_session_send without sourceChatId preserves previously anchored sourceChatId ('08894afcab724d23') on home-tz-1
  const sendFollow = await call('orca_session_send', {
    sessionId: 'home-tz-1',
    message: '再补充一下细节'
  });
  assert.equal(sendFollow.isError, false, sendFollow.text);
  assert.ok(!sendFollow.text.includes('未收到明确会话 ID'), '已有锚定的会话续发应保留原 sourceChatId');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sseEvents.length, 4);
  assert.equal(sseEvents[3].sourceChatId, '08894afcab724d23');

  // Terminal handle send routes to orchestration.send
  const termSend = await call('orca_session_send', {
    sessionId: 'term_abc123',
    message: '检查测试日志\n[cb:9988776655443322]',
    steer: true
  });
  assert.equal(termSend.isError, false, termSend.text);
  assert.match(termSend.text, /orchestration\.send/);
  const lastOrch = [...cliCalls].reverse().find((c) => c.args[0] === 'orchestration' && c.args[1] === 'send');
  assert.equal(lastOrch.stdinText, '检查测试日志');
  assert.ok(lastOrch.args.includes('--interrupt'));

  monitor.stop();
  attachOrcaNotificationMonitor(null);
  await client.close();
  await server.close();
}

await testNamedPipeRpc();
await testMcpToolsAndCallbacks();
fs.rmSync(tempRoot, { recursive: true, force: true });
console.log('orca-bridge tests passed: RPC framing/redaction, status, bot/group/worktree handoff, [cb:<id>] stripping, fail-closed callback guard, (sessionId, turnId) dedupe, session list/show/send');
