import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hasExplicitNotifyMarker, isMcpDispatchedUserMessage } from '../src/t3-callback-rules.js';
import { T3NotificationMonitor } from '../src/t3-monitor.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3-callback-origin-'));
const dataDir = path.join(tempRoot, 'data');
const t3Home = path.join(tempRoot, 't3home');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(t3Home, 'userdata'), { recursive: true });

const dbPath = path.join(t3Home, 'userdata', 'statev2.sqlite');
const db = new DatabaseSync(dbPath);
db.exec(`
  CREATE TABLE orchestration_v2_projection_threads (
    thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT,
    runtime_mode TEXT, interaction_mode TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT
  );
  CREATE TABLE orchestration_v2_projection_runs (
    run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, provider TEXT,
    status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT
  );
  CREATE TABLE orchestration_v2_projection_messages (
    message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT,
    created_at TEXT, updated_at TEXT, payload_json TEXT
  );
`);

const insertThread = db.prepare('INSERT OR REPLACE INTO orchestration_v2_projection_threads (thread_id, title, payload_json, updated_at) VALUES (?, ?, ?, ?)');
const insertRun = db.prepare('INSERT OR REPLACE INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, payload_json) VALUES (?, ?, ?, ?, ?)');
const insertMessage = db.prepare('INSERT OR REPLACE INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)');

let ordinal = 0;
function addRun({ threadId, status = 'completed', userCreatedBy, userSource, userMessageId, userText, assistantText = '已完成。' }) {
  ordinal += 1;
  const runId = `run:thread:${encodeURIComponent(threadId)}:ordinal:${ordinal}`;
  insertThread.run(threadId, '测试线程', JSON.stringify({ title: '测试线程' }), new Date().toISOString());
  insertRun.run(runId, threadId, ordinal, status, JSON.stringify({ id: runId, ordinal, status, userMessageId }));
  const userPayload = { id: userMessageId, text: userText, createdBy: userCreatedBy, creationSource: userSource };
  insertMessage.run(userMessageId, threadId, runId, 'user', new Date().toISOString(), new Date().toISOString(), JSON.stringify(userPayload));
  const assistantId = `message:provider:test:${ordinal}`;
  insertMessage.run(assistantId, threadId, runId, 'assistant', new Date().toISOString(), new Date().toISOString(), JSON.stringify({ id: assistantId, text: assistantText }));
  return { threadId, runId, assistantId };
}

const published = [];
const monitor = new T3NotificationMonitor({
  t3Home,
  t3DataDir: dataDir,
  t3EmailNotifyEnabled: false
});
// Avoid touching the real data directory: redirect persisted files into tempRoot.
monitor.recentEvents = [];
monitor.eventSink = (event) => published.push(event);

const mcpRun = addRun({
  threadId: 'mcp:shared-thread',
  userCreatedBy: 'agent',
  userSource: 'mcp',
  userMessageId: 'message:mcp:client%3A1:thread-send:abc',
  userText: '继续推进任务'
});
const desktopRun = addRun({
  threadId: 'mcp:shared-thread',
  userCreatedBy: 'user',
  userSource: 'web',
  userMessageId: 'plain-desktop-message-id',
  userText: '帮我看看这个问题，不要回调给网页端'
});
const explicitMarkerRun = addRun({
  threadId: 'mcp:shared-thread',
  userCreatedBy: 'user',
  userSource: 'web',
  userMessageId: 'desktop-marker-id',
  userText: '把结果发出来 [NOTIFY_WEB]'
});
const markerRun = addRun({
  threadId: 'mcp:shared-thread',
  userCreatedBy: 'user',
  userSource: 'web',
  userMessageId: 'desktop-callback-marker-id',
  userText: '完成后请推送到网页 [CALLBACK_GEMINI]'
});

// Direct rule checks
assert.equal(isMcpDispatchedUserMessage({ messageId: 'message:mcp:client%3A1:thread-send:abc' }), true);
assert.equal(isMcpDispatchedUserMessage({ messageId: 'plain-id', createdBy: 'user', creationSource: 'web' }), false);
assert.equal(hasExplicitNotifyMarker('正常回复内容'), false);
assert.equal(hasExplicitNotifyMarker('内容 [NOTIFY_WEB]'), true);
assert.equal(hasExplicitNotifyMarker('内容 [CALLBACK_GEMINI]'), true);

const results = new Map();
results.set(mcpRun.ordinal, monitor._resolveRunOrigin({}, monitor._queryThreadState(db, mcpRun.threadId)));
// Query each historical run by rewinding latest run via direct object check.
function resolveForRun(target) {
  const state = monitor._queryThreadState(db, target.threadId);
  // _queryThreadState reads the latest run, so build an info snapshot for this run directly.
  const runRow = db.prepare('SELECT run_id, ordinal, status, payload_json FROM orchestration_v2_projection_runs WHERE run_id = ?').get(target.runId);
  const userRow = db.prepare("SELECT message_id, payload_json FROM orchestration_v2_projection_messages WHERE run_id = ? AND role = 'user' LIMIT 1").get(target.runId);
  const assistantRows = db.prepare("SELECT payload_json FROM orchestration_v2_projection_messages WHERE run_id = ? AND role = 'assistant'").all(target.runId);
  const userPayload = JSON.parse(userRow?.payload_json || '{}');
  const runPayload = JSON.parse(runRow?.payload_json || '{}');
  const info = {
    threadId: target.threadId,
    runId: target.runId,
    ordinal: runRow.ordinal,
    status: runRow.status,
    userMessage: userRow ? {
      messageId: userRow.message_id,
      text: userPayload.text || '',
      createdBy: userPayload.createdBy || '',
      creationSource: userPayload.creationSource || '',
      id: userPayload.id || userRow.message_id
    } : null,
    assistantMessages: assistantRows.map((row) => JSON.parse(row.payload_json || '{}')),
    messages: assistantRows.map((row) => ({ role: 'assistant', text: JSON.parse(row.payload_json || '{}').text || '' }))
  };
  const entry = monitor.state.tracked[target.threadId] || {};
  return { origin: monitor._resolveRunOrigin(entry, info), state };
}

assert.equal(resolveForRun(mcpRun).origin.notify, true, 'MCP 派发轮次必须放行');
assert.equal(resolveForRun(mcpRun).origin.source, 'mcp-origin');
assert.equal(resolveForRun(desktopRun).origin.notify, false, 'T3 桌面端普通轮次必须拦截，即使在同一 mcp: 线程');
assert.equal(resolveForRun(desktopRun).origin.source, 'desktop-origin');
assert.equal(resolveForRun(explicitMarkerRun).origin.notify, true, '用户消息带 [NOTIFY_WEB] 标记应放行');
assert.equal(resolveForRun(explicitMarkerRun).origin.source, 'desktop-explicit-notify');
assert.equal(resolveForRun(markerRun).origin.notify, true, '用户消息带 [CALLBACK_GEMINI] 标记应放行');

// AI-declared notify-web flag (tool-driven, not natural-language regex)
monitor.state.tracked['mcp:shared-thread'] = { threadId: 'mcp:shared-thread', runId: desktopRun.runId, projectPath: '', title: '测试线程' };
assert.equal(monitor.markNotifyWeb('mcp:shared-thread', desktopRun.runId), true);
assert.equal(resolveForRun(desktopRun).origin.notify, true, 'AI 显式调用 t3_reply_web 标记后应放行');
assert.equal(resolveForRun(desktopRun).origin.reason, 'ai-declared-notify-web');

// Registered run fallback (level 1)
monitor.registerMcpRun({ threadId: 'mcp:registered-thread', runId: 'run:registered:1', messagePreview: '继续' });
assert.equal(monitor.isRegisteredMcpRun('mcp:registered-thread', 'run:registered:1'), true);
monitor.mcpRuns = [];
for (let i = 0; i < 420; i += 1) monitor.registerMcpRun({ threadId: `mcp:prune:${i}`, runId: `run:prune:${i}` });
assert.equal(monitor.mcpRuns.length, 400, 'MCP run 登记应限制在最近 400 条');

// End-to-end scan checks: 5 threads in SQLite -> only mcp + marker runs produce local events,
// desktop turns (including ordinary chat on an mcp: thread and a negation sentence) are skipped.
function runScanCase({ name, threadId, userCreatedBy, userSource, userMessageId, userText, status = 'completed', assistantText = '已完成。' }) {
  const run = addRun({ threadId, status, userCreatedBy, userSource, userMessageId, userText, assistantText });
  const freshDb = new DatabaseSync(dbPath, { readOnly: true });
  const scanMonitor = new T3NotificationMonitor({
    t3Home,
    t3DataDir: dataDir,
    t3EmailNotifyEnabled: false
  });
  const events = [];
  scanMonitor.eventSink = (e) => events.push(e);
  scanMonitor.loadState();
  scanMonitor.trackThread({ threadId, projectPath: 'E:\\selfWork', title: '测试线程', runId: run.runId, ordinal: run.ordinal, forceNewRound: true });
  const info = scanMonitor._queryThreadState(freshDb, threadId);
  assert.equal(info.runId, run.runId, `${name}: latest run should be the new one`);
  const origin = scanMonitor._resolveRunOrigin(scanMonitor.state.tracked[threadId], info);
  freshDb.close();
  return { events, origin, scanMonitor };
}

const mcpScan = runScanCase({
  name: 'MCP 派发轮次',
  threadId: 'mcp:scan-mcp-thread',
  userCreatedBy: 'agent', userSource: 'mcp',
  userMessageId: 'message:mcp:client%3A2:thread-send:def',
  userText: '请执行下一步'
});
assert.equal(mcpScan.origin.notify, true, 'MCP 派发轮次扫描应放行');
assert.equal(mcpScan.origin.source, 'mcp-origin');

const desktopScan = runScanCase({
  name: '桌面端普通轮次（同 mcp: 线程）',
  threadId: 'mcp:shared-thread',
  userCreatedBy: 'user', userSource: 'web',
  userMessageId: 'desktop-plain-id',
  userText: '这一套方案依赖了哪些东西，可以共享给同事么'
});
assert.equal(desktopScan.origin.notify, false, '桌面端普通问答必须跳过');
assert.equal(desktopScan.origin.reason, 'desktop-origin');

const desktopNegation = runScanCase({
  name: '桌面端否定句',
  threadId: 'mcp:scan-negation-thread',
  userCreatedBy: 'user', userSource: 'web',
  userMessageId: 'desktop-negation-id',
  userText: '这条消息不要推送，也不需要回调给网页端'
});
assert.equal(desktopNegation.origin.notify, false, '包含否定句的桌面端轮次必须跳过');

const desktopMarker = runScanCase({
  name: '桌面端显式标记',
  threadId: 'mcp:scan-marker-thread',
  userCreatedBy: 'user', userSource: 'web',
  userMessageId: 'desktop-marker-id-2',
  userText: '完成后请发给 Gemini 决策 [CALLBACK_GEMINI]'
});
assert.equal(desktopMarker.origin.notify, true, '显式协议标记必须放行');
assert.equal(desktopMarker.origin.source, 'desktop-explicit-notify');

// AI tool-style notify flag end-to-end
const aiNotify = runScanCase({
  name: 'AI 工具显式标记',
  threadId: 'mcp:scan-ai-notify-thread',
  userCreatedBy: 'user', userSource: 'web',
  userMessageId: 'desktop-plain-id-2',
  userText: '把结果同步一下'
});
assert.equal(aiNotify.origin.notify, false);
const aiDb = new DatabaseSync(dbPath, { readOnly: true });
const aiInfo = aiNotify.scanMonitor._queryThreadState(aiDb, 'mcp:scan-ai-notify-thread');
aiDb.close();
assert.equal(aiNotify.scanMonitor.markNotifyWeb('mcp:scan-ai-notify-thread', aiInfo.runId), true);
assert.equal(aiNotify.scanMonitor._resolveRunOrigin(aiNotify.scanMonitor.state.tracked['mcp:scan-ai-notify-thread'], aiInfo).notify, true, 'AI 显式标记后必须放行');

// Full _scanOnce path: desktop run is recorded as skipped:desktop-origin and NOT published;
// MCP-origin broadcast is not imported here because _publishEvent needs the data dir,
// so publishTestEvent is separately checked for unchanged behavior.
const scanEvents = [];
const fullMonitor = new T3NotificationMonitor({
  t3Home,
  t3DataDir: dataDir,
  t3EmailNotifyEnabled: false
});
fullMonitor.loadState();
fullMonitor.eventSink = (e) => { if (e.threadId !== 'mcp:scan-ai-notify-thread') scanEvents.push(e); };
const desktopRunFull = addRun({
  threadId: 'mcp:scan-full-desktop',
  userCreatedBy: 'user', userSource: 'web',
  userMessageId: 'desktop-plain-id-3',
  userText: '今天天气如何？'
});
fullMonitor.trackThread({ threadId: desktopRunFull.threadId, projectPath: 'E:\\selfWork', title: '桌面端测试', runId: null, ordinal: null });
let scanChain = fullMonitor._scanOnce();
scanChain.then(() => {
  const entry = fullMonitor.state.tracked[desktopRunFull.threadId];
  assert.equal(entry.eventNotified?.skipped, true, '桌面端轮次应标记 skipped');
  assert.equal(entry.eventNotified?.skipReason, 'desktop-origin');
  assert.equal(entry.eventNotified?.runId, desktopRunFull.runId);
  assert.equal(scanEvents.filter((e) => e.threadId === 'mcp:scan-full-desktop').length, 0, '桌面端轮次不得发布任何本地事件');

  const mcpRunFull = addRun({
    threadId: 'mcp:scan-full-mcp',
    userCreatedBy: 'agent', userSource: 'mcp',
    userMessageId: 'message:mcp:client%3A9:thread-send:xyz',
    userText: '继续已完成步骤'
  });
  fullMonitor.trackThread({ threadId: mcpRunFull.threadId, projectPath: 'E:\\selfWork', title: 'MCP 测试', runId: null, ordinal: null });
  return fullMonitor._scanOnce().then(() => {
    const mcpEntry = fullMonitor.state.tracked[mcpRunFull.threadId];
    assert.equal(mcpEntry.eventNotified?.runId, mcpRunFull.runId);
    assert.equal(mcpEntry.eventNotified?.source, 'mcp-origin');
    assert.equal(scanEvents.filter((e) => e.threadId === 'mcp:scan-full-mcp').length, 1, 'MCP 派发轮次应发布一条本地事件');
    assert.equal(scanEvents.find((e) => e.threadId === 'mcp:scan-full-mcp').runId, mcpRunFull.runId);
    const testEvent = fullMonitor.publishTestEvent();
    assert.equal(testEvent.threadId, 'local-test');
    assert.equal(scanEvents.filter((e) => e.threadId === 'local-test').length, 1, '测试事件端点行为保持不变');
    db.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    console.log('t3 callback origin tests passed: MCP origin, desktop blocked, explicit markers, AI-declared markNotifyWeb, registry pruning, full scan path');
  });
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});



