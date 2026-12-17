const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const extensionDir = path.resolve(__dirname, '..');
const routeQueue = require('../route-queue-core.js');
const pending = require('../pending-consumption-core.js');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
const popupSource = fs.readFileSync(path.join(extensionDir, 'popup.js'), 'utf8');
const popupHtml = fs.readFileSync(path.join(extensionDir, 'popup.html'), 'utf8');

const CHAT_A = 'https://gemini.google.com/app/aaa111';
const CHAT_B = 'https://gemini.google.com/app/bbb222';

// 1) 零宽字符/BOM 不能把空输入框误判成“有草稿”，否则巡检会被永久静默阻塞。
for (const invisible of ['\u200B', '\u200C\u200D', '\uFEFF', '\u2060\u2061', '\u00a0\u200B ']) {
  assert.equal(
    pending.hasBlockingDraftText(invisible),
    false,
    `不可见字符不应视为草稿：${JSON.stringify(invisible)}`
  );
}
assert.equal(pending.hasBlockingDraftText('真实草稿'), true, '真实用户草稿必须强阻塞');
assert.equal(pending.hasBlockingDraftText('\u200B 还有字'), true, '零宽字符夹杂真实文字仍必须阻塞');
assert.equal(
  pending.normalizeVisibleDraftText('\u200B hello\u00a0world\u200D '),
  'hello world'
);

// 2) 空输入框聚焦 + 空闲超时后应允许切页；非空草稿永远阻塞。
const defaults = routeQueue.normalizeBusyGuardSettings();
const emptyFocusedState = { editing: { focused: true, hasDraft: false }, generating: false, lastActivityAt: 1000 };
assert.equal(
  routeQueue.isIdleAllowed(defaults, emptyFocusedState, 1000 + defaults.recentActivityIdleMs + 5000),
  true,
  '空输入框自动聚焦且已超过空闲窗口时不得阻塞自动切页'
);
assert.equal(
  routeQueue.isIdleAllowed(defaults, { ...emptyFocusedState, editing: { focused: false, hasDraft: true } }, 999999),
  false,
  '非空草稿即使已空闲很久也必须阻塞'
);

// 3) 巡检状态文案：等待空闲 / 倒计时 / 正在切页 / 正在发送 / 冷却 / 已发送 / 失败
const item = {
  id: 'pending-1',
  threadId: 'mcp:t1',
  runId: 'run:1',
  title: '任务 A',
  targetChatUrl: CHAT_A,
  targetChatTitle: '目标会话 A',
  cooldownUntil: 0
};
const now = 100000;

const waiting = routeQueue.describePatrolStatus(
  { phase: 'waiting-busy', pendingId: 'pending-1', targetChatTitle: '目标会话 A', busyReason: '输入框有未发送草稿', nextPatrolAt: now + 8000 },
  [item],
  now
);
assert.equal(waiting.phase, 'waiting-busy');
assert.match(waiting.label, /等待空闲/);
assert.match(waiting.label, /输入框有未发送草稿/);
assert.match(waiting.label, /下次检测 8s/);
assert.match(waiting.label, /不会覆盖输入/);

const countdown = routeQueue.describePatrolStatus(
  { phase: 'countdown', pendingId: 'pending-1', targetChatTitle: '目标会话 A', countdownDeadline: now + 4200 },
  [item],
  now
);
assert.equal(countdown.phase, 'countdown');
assert.match(countdown.label, /5s 后自动切回「目标会话 A」并发送/);
assert.match(countdown.label, /可取消/);
assert.equal(countdown.remainingMs, 4200);

const switching = routeQueue.describePatrolStatus(
  { phase: 'switching', pendingId: 'pending-1', targetChatTitle: '目标会话 A' },
  [item],
  now
);
assert.match(switching.label, /正在切回「目标会话 A」/);

const delivering = routeQueue.describePatrolStatus(
  { phase: 'delivering', pendingId: 'pending-1', targetChatTitle: '目标会话 A' },
  [item],
  now
);
assert.match(delivering.label, /正在向「目标会话 A」发送待回调/);

const cooledItem = { ...item, cooldownUntil: now + 30000 };
const cooldown = routeQueue.describePatrolStatus({ phase: 'cooldown', pendingId: 'pending-1' }, [cooledItem], now);
assert.equal(cooldown.phase, 'cooldown');
assert.match(cooldown.label, /冷却中 30s/);

const sent = routeQueue.describePatrolStatus(
  { phase: 'sent', targetChatTitle: '目标会话 A', updatedAt: now },
  [],
  now
);
assert.equal(sent.phase, 'sent');
assert.match(sent.label, /已发送/);

const failed = routeQueue.describePatrolStatus(
  { phase: 'failed', targetChatTitle: '目标会话 A', busyReason: '切页超时', nextPatrolAt: now + 5000 },
  [item],
  now
);
assert.equal(failed.phase, 'failed');
assert.match(failed.label, /切页超时/);

const blocked = routeQueue.describePatrolStatus(
  { phase: 'blocked', pendingId: 'pending-1', busyReason: '页面脚本未响应，稍后自动重试', nextPatrolAt: now + 10000 },
  [item],
  now
);
assert.match(blocked.label, /页面脚本未响应/);
assert.match(blocked.label, /下次检测 10s/);

// 4) 非目标会话页：当前 URL 与目标不匹配时仍应展示待回调状态并启动切页倒计时
assert.equal(routeQueue.matchesTargetChat(CHAT_A, CHAT_B), false);
const nonTargetCountdown = routeQueue.describePatrolStatus(
  { phase: 'countdown', pendingId: 'pending-1', targetChatTitle: '目标会话 A', countdownDeadline: now + 5000 },
  [item],
  now,
  { currentUrl: CHAT_B }
);
assert.match(nonTargetCountdown.label, /自动切回「目标会话 A」/);

// 5) 后台静态护栏：巡检状态持久化、超时保护、每个早退分支都写原因。
assert.match(backgroundSource, /const PATROL_STATUS_KEY = 'patrolStatus'/);
assert.match(backgroundSource, /async function setPatrolStatus/);
assert.match(backgroundSource, /function sendTabMessageWithTimeout/);
assert.match(backgroundSource, /TASK_TIMEOUT_MS = 75000/);
assert.match(backgroundSource, /Promise\.race\(\[/);
assert.match(backgroundSource, /上一次巡检超时未返回/);
assert.match(backgroundSource, /patrolStatus: extra\[PATROL_STATUS_KEY\]/);
assert.match(contentSource, /changes\.patrolStatus/);
assert.match(contentSource, /describePatrolStatus/);
assert.match(contentSource, /data-t3-patrol-line/);
assert.match(contentSource, /pendingCooldownTick = setInterval\([\s\S]{0,180}300\)/);
assert.match(popupSource, /renderPatrolStatus/);
assert.match(popupSource, /renderGuardTimingInfo/);
assert.match(popupHtml, /id="patrolStatus"/);
assert.match(popupHtml, /id="guardTimingInfo"/);
assert.doesNotMatch(popupHtml, /巡检间隔 30s/, '弹窗底部参数文案必须按实际配置生成，不能写死 30s');

// 6) runSwitchCountdown 的 Promise 必须在倒计时结束时 resolve，否则后台
//    sendMessage 永不返回、patrolRunning 永久锁死（自动切回完全失效的根因）。
const countdownFnStart = contentSource.indexOf('function runSwitchCountdown');
const countdownFnEnd = contentSource.indexOf('function renderPendingIndicator', countdownFnStart);
const countdownSource = contentSource.slice(countdownFnStart, countdownFnEnd);
assert.match(countdownSource, /resolve\(result\)/, 'runSwitchCountdown 结束必须调用 Promise 的 resolve');

const vm = require('node:vm');
let schBarText = null;
let clickedCancel = false;
const listeners = {};
const fakeCancel = { addEventListener: () => {}, removeEventListener: () => {} };
const fakeDocument = {
  addEventListener: (name, fn) => { listeners[name] = fn; },
  removeEventListener: () => {}
};
const sandbox = {
  now: () => Date.now(),
  OWN_UI_SELECTOR: '#t3-switch-countdown-bar',
  Element: class {},
  document: fakeDocument,
  setInterval,
  clearInterval,
  setTimeout,
  clearTimeout,
  ensureSwitchBar: () => ({
    querySelector: (sel) => (sel === '.t3-switch-text' ? { set textContent(v) { schBarText = v; } } : fakeCancel)
  }),
  finishSwitchBar: () => {},
  activeSwitchResolve: null,
  activeSwitchCleanup: null,
  getInputPendingText: () => '',
  isGenerating: () => false,
  getBusyGuardState: () => ({ reasons: [], busyReason: '' }),
  cancelActiveSwitch: () => { clickedCancel = true; }
};
vm.createContext(sandbox);
vm.runInContext(countdownSource, sandbox);
(async () => {
  let timer;
  try {
    const countdownPromise = sandbox.runSwitchCountdown({ countdownMs: 1000, targetChatTitle: '目标会话' });
    const result = await Promise.race([
      countdownPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('runSwitchCountdown promise never resolved')), 4000);
      })
    ]);
    assert.equal(result.action, 'completed', '倒计时结束应 resolve completed');
    assert.match(schBarText, /自动切换到「目标会话」/);
    console.log('patrol-status countdown promise resolve passed');
    console.log('patrol-status regression passed: invisible draft ignored, real draft blocked, patrol phase labels, non-target indicator, timeout guard, popup diagnostics');
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    if (timer) clearTimeout(timer);
  }
})();
