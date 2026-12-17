import assert from 'node:assert/strict';
import { T3NotificationMonitor } from '../src/t3-monitor.js';

const config = { t3EmailNotifyEnabled: false };
const monitor = new T3NotificationMonitor(config);
const emitted = [];
monitor.setEventSink((event) => emitted.push({ channel: 't3-event', event }));
monitor.setDispatchSink((payload) => emitted.push({ channel: 't3-dispatched', payload }));

const result = monitor.publishDispatched({
  threadId: 'mcp:dispatched-thread',
  runId: 'run:dispatched-thread:1',
  title: '派发测试线程',
  dispatchedAt: '2026-12-16T12:00:00.000Z'
});
assert.deepEqual(result, {
  threadId: 'mcp:dispatched-thread',
  runId: 'run:dispatched-thread:1',
  title: '派发测试线程',
  dispatchedAt: '2026-12-16T12:00:00.000Z',
  sourceUrl: '',
  sourceHost: ''
});
assert.equal(emitted.length, 1, 't3-dispatched 不应混入 t3-event 通道');
assert.equal(emitted[0].channel, 't3-dispatched');
assert.deepEqual(emitted[0].payload, result);

const auto = monitor.publishDispatched({ threadId: 'mcp:no-run', title: '无 runId 兜底' });
assert.equal(auto.runId, null);
assert.ok(auto.dispatchedAt, '未传 dispatchedAt 时自动补齐时间');
assert.equal(emitted.filter((entry) => entry.channel === 't3-dispatched').length, 2);
assert.equal(emitted.filter((entry) => entry.channel === 't3-event').length, 0, '派发事件不进入回调事件列表');

const ignored = monitor.publishDispatched({ threadId: '' });
assert.equal(ignored, null, '缺少 threadId 时不广播');
assert.equal(emitted.filter((entry) => entry.channel === 't3-dispatched').length, 2);

// trackThread 持久化 sourceUrl / sourceChatId，并随 _buildLocalEvent 下发到 t3-event
monitor.trackThread({
  threadId: 'mcp:with-source-thread',
  projectPath: 'E:\\selfWork',
  title: '回调连通性测试',
  runId: 'run:with-source:1',
  ordinal: 1,
  sourceUrl: 'https://gemini.google.com/app/08894afcab724d23',
  sourceChatId: '08894afcab724d23',
  sourceTitle: 'Windows MCP 回调测试'
});
const tracked = monitor.state.tracked['mcp:with-source-thread'];
const builtEvent = monitor._buildLocalEvent(tracked, {
  threadId: 'mcp:with-source-thread',
  runId: 'run:with-source:1',
  ordinal: 1,
  title: '回调连通性测试',
  status: 'completed',
  messages: [{ role: 'assistant', text: 'ok' }]
});
assert.equal(builtEvent.sourceUrl, 'https://gemini.google.com/app/08894afcab724d23');
assert.equal(builtEvent.sourceChatId, '08894afcab724d23');
assert.equal(builtEvent.conversationId, '08894afcab724d23');
assert.equal(builtEvent.sourceTitle, 'Windows MCP 回调测试');

console.log('t3-dispatched tests passed: payload shape, separate SSE channel, missing threadId ignored, event sourceUrl propagation');
