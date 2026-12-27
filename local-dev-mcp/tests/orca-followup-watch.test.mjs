import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OrcaNotificationMonitor } from '../src/orca-monitor.js';
import { stripOrcaSessionPrefix } from '../src/orca-bridge.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-followup-watch-'));
const dataDir = path.join(tempRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });

try {
  let fakeNow = 1798300000000;
  const sessions = {
    'bot-single-1': {
      state: 'working',
      updatedAt: 1000,
      entries: [{ kind: 'message', role: 'user', text: '查一下状态' }]
    },
    'bot-worker-2': {
      state: 'done',
      updatedAt: 2000,
      entries: [
        { kind: 'message', role: 'user', text: '派 worker 升级服务' },
        { kind: 'message', role: 'assistant', text: '已派发后台 Worker，完成后我会再来汇报。' }
      ]
    },
    'bot-updated-only-3': {
      state: 'done',
      updatedAt: 3000,
      entries: [
        { kind: 'message', role: 'user', text: '检查任务' },
        { kind: 'message', role: 'assistant', text: '首轮已派发。' }
      ]
    }
  };

  const orcaCliRunner = async (args) => {
    const key = args.slice(0, 2).join(' ');
    const wrap = (result) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '', json: { ok: true, result } });
    const sid = stripOrcaSessionPrefix(args[2] || '');
    const mock = sessions[sid];
    if (key === 'agent show') {
      return wrap({
        orcaSessionId: sid,
        kind: 'chat',
        places: [{
          orcaSessionId: sid,
          kind: 'chat',
          agent: 'antigravity',
          state: mock.state,
          lastAssistantMessage: mock.entries.filter((e) => e.role === 'assistant').at(-1)?.text || '',
          updatedAt: mock.updatedAt
        }]
      });
    }
    if (key === 'agent read') {
      return wrap({
        orcaSessionId: sid,
        kind: 'chat',
        agent: 'antigravity',
        state: mock.state,
        entries: mock.entries
      });
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
  };

  const events = [];
  const monitor = new OrcaNotificationMonitor({
    orcaDataDir: dataDir,
    orcaCliRunner,
    orcaFollowUpWindowMs: 15 * 60 * 1000, // 15 min
    orcaFollowUpPollMs: 15000, // 15s low-freq poll
    now: () => fakeNow
  });
  monitor.setEventSink((ev) => events.push(ev));

  // 1) 单轮完成只推 1 次；窗口内多次扫描相同回复绝不重复推
  monitor.trackDispatch({
    sessionId: 'bot-single-1',
    title: '单轮测试',
    sourceUrl: 'https://gemini.google.com/app/chat-single-1',
    sourceChatId: 'chat-single-1',
    sourceOrigin: 'explicit',
    ambiguousSource: false,
    baselineUpdatedAt: 900
  });

  await monitor.scan(); // still working
  assert.equal(events.length, 0);

  sessions['bot-single-1'].state = 'done';
  sessions['bot-single-1'].updatedAt = 1100;
  sessions['bot-single-1'].entries.push({ kind: 'message', role: 'assistant', text: '单轮任务已完成。' });
  await monitor.scan();
  assert.equal(events.length, 1, '单轮完成应推送第 1 次回调');
  assert.equal(events[0].sessionId, 'bot-single-1');
  assert.equal(events[0].sourceChatId, 'chat-single-1');
  assert.match(events[0].summary, /单轮任务已完成/);
  assert.ok(monitor.state.tracked['bot-single-1'].followUpWatch, '首轮 done 后应保留持续观察窗口');
  assert.equal(monitor.state.tracked['bot-single-1'].followUpWatch.lastPushedUpdatedAt, 1100);

  // 相同回复即使过了一个轮询间隔甚至 updatedAt 轻微抖动也不得重复推
  fakeNow += 20000;
  sessions['bot-single-1'].updatedAt = 1150;
  await monitor.scan();
  assert.equal(events.length, 1, '相同回复内容不得重复推送');

  // 2) Bot 派 Worker 后二轮最终回复：首轮 done 推第 1 次 -> 重新 working -> 新回复 done 自动补推第 2 次并刷新窗口
  monitor.trackDispatch({
    sessionId: 'bot-worker-2',
    title: '技术组长派工',
    botName: '技术组长',
    sourceUrl: 'https://gemini.google.com/app/chat-worker-2',
    sourceChatId: 'chat-worker-2',
    sourceOrigin: 'explicit',
    ambiguousSource: false,
    baselineUpdatedAt: 1500
  });

  await monitor.scan();
  assert.equal(events.length, 2, 'Bot 首轮派发 Worker 后 done 应推送第 1 次回调');
  assert.match(events[1].summary, /已派发后台 Worker/);
  const initialExpiresAt = monitor.state.tracked['bot-worker-2'].followUpWatch.expiresAtMs;
  assert.equal(initialExpiresAt, fakeNow + 15 * 60 * 1000);

  // 3 分钟后 Worker 完成，Bot 进入 working 状态
  fakeNow += 3 * 60 * 1000;
  sessions['bot-worker-2'].state = 'working';
  await monitor.scan();
  assert.equal(monitor.state.tracked['bot-worker-2'].followUpWatch.observedWorking, true);
  assert.equal(events.length, 2);

  // 20 秒后 Bot 汇总完毕再次进入 done，产出最终回复
  fakeNow += 20000;
  sessions['bot-worker-2'].state = 'done';
  sessions['bot-worker-2'].updatedAt = 2500;
  sessions['bot-worker-2'].entries.push({
    kind: 'message',
    role: 'assistant',
    text: 'Worker 已全部完成：单测全绿、服务已重启、代码已推送。'
  });
  await monitor.scan();
  assert.equal(events.length, 3, 'Bot 二轮最终回复必须自动补推第 2 次回调');
  assert.equal(events[2].sessionId, 'bot-worker-2');
  assert.equal(events[2].sourceChatId, 'chat-worker-2');
  assert.equal(events[2].followUp, true);
  assert.match(events[2].summary, /Worker 已全部完成/);

  // 窗口应已刷新，且记录了新的 updatedAt 与指纹
  const refreshedWatch = monitor.state.tracked['bot-worker-2'].followUpWatch;
  assert.ok(refreshedWatch, '二轮补推后应刷新观察窗口');
  assert.equal(refreshedWatch.followUpCount, 1);
  assert.equal(refreshedWatch.lastPushedUpdatedAt, 2500);
  assert.equal(refreshedWatch.expiresAtMs, fakeNow + 15 * 60 * 1000);
  assert.ok(refreshedWatch.expiresAtMs > initialExpiresAt);

  // 再次扫描相同最终回复不得重复推
  fakeNow += 30000;
  await monitor.scan();
  assert.equal(events.length, 3, '二轮补推后相同回复不得重复推送');

  // 3) 即使轮询未捕捉到中间 working 态，只要 updatedAt 推进且回复更新也应自动补推
  monitor.trackDispatch({
    sessionId: 'bot-updated-only-3',
    title: '快速二轮汇报',
    sourceUrl: 'https://gemini.google.com/app/chat-worker-3',
    sourceChatId: 'chat-worker-3',
    sourceOrigin: 'explicit',
    ambiguousSource: false,
    baselineUpdatedAt: 2500
  });
  await monitor.scan();
  assert.equal(events.length, 4);

  fakeNow += 25000;
  sessions['bot-updated-only-3'].updatedAt = 3500;
  sessions['bot-updated-only-3'].entries.push({
    kind: 'message',
    role: 'assistant',
    text: '二轮快速完成并汇报结果。'
  });
  await monitor.scan();
  assert.equal(events.length, 5, '未观测到 working 态但 updatedAt 推进且回复更新时应自动补推');
  assert.match(events[4].summary, /二轮快速完成/);

  // 4) 窗口超时无新变化后自动清理释放 watcher
  assert.equal(monitor.getActiveCounts().watching, 3);
  fakeNow += 16 * 60 * 1000; // 超过 15 分钟观察窗口
  // 即使此时有新内容，超时后已清理也不再补推
  sessions['bot-single-1'].updatedAt = 9999;
  sessions['bot-single-1'].entries.push({ kind: 'message', role: 'assistant', text: '很晚之后的无关消息' });
  await monitor.scan();
  assert.equal(monitor.state.tracked['bot-single-1'].followUpWatch, null, '超时后应自动释放 watcher');
  assert.equal(monitor.state.tracked['bot-worker-2'].followUpWatch, null);
  assert.equal(monitor.state.tracked['bot-updated-only-3'].followUpWatch, null);
  assert.equal(monitor.getActiveCounts().watching, 0);
  assert.equal(events.length, 5, '窗口超时释放后不得再补推');

  monitor.stop();
  console.log('orca follow-up watch tests passed: single-round once, bot-worker 2nd-round auto push + window refresh, duplicate suppression, window timeout release');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
