const assert = require('node:assert/strict');
const routeQueue = require('../route-queue-core.js');

const CHAT_A = 'https://gemini.google.com/app/aaa111';
const CHAT_B = 'https://gemini.google.com/app/bbb222';

// 1) 会话 URL 规范化（兼容 /u/1/app/<chatId> 与尾部斜杠）
assert.equal(routeQueue.extractChatId('https://gemini.google.com/app/aaa111'), 'aaa111');
assert.equal(routeQueue.extractChatId('https://gemini.google.com/u/1/app/bbb222?hl=zh-CN'), 'bbb222');
assert.equal(routeQueue.normalizeChatUrl('https://gemini.google.com/u/2/app/ccc333/'), 'https://gemini.google.com/app/ccc333');
assert.equal(routeQueue.matchesTargetChat(CHAT_A, 'https://gemini.google.com/u/1/app/aaa111?hl=zh-CN'), true, '同一会话不同前缀应视为匹配');
assert.equal(routeQueue.matchesTargetChat(CHAT_A, CHAT_B), false, '不同会话绝不能匹配');
assert.equal(routeQueue.matchesTargetChat(CHAT_A, 'https://gemini.google.com/app'), false, '新会话首页不属于任何已有 chatId');
assert.equal(routeQueue.cleanTabTitle('任务进度 - Gemini'), '任务进度');
assert.equal(routeQueue.cleanTabTitle('任务进度 | Gemini'), '任务进度');

// 2) threadRoutes 路由记录与最近 100 条淘汰
let routes = {};
routes = routeQueue.upsertThreadRoute(routes, 'mcp:thread-a', {
  targetChatUrl: 'https://gemini.google.com/u/1/app/aaa111?hl=zh-CN',
  targetChatTitle: '线程 A'
});
routes = routeQueue.upsertThreadRoute(routes, 'mcp:thread-b', {
  targetChatUrl: CHAT_B,
  targetChatTitle: '线程 B'
});
assert.equal(routes['mcp:thread-a'].targetChatUrl, CHAT_A);
assert.equal(routes['mcp:thread-a'].targetChatId, 'aaa111');
assert.equal(routes['mcp:thread-a'].targetChatTitle, '线程 A');

for (let index = 0; index < 130; index += 1) {
  routes = routeQueue.upsertThreadRoute(routes, `mcp:bulk-${index}`, {
    targetChatUrl: `https://gemini.google.com/app/chat${index}`,
    targetChatTitle: `批量 ${index}`,
    updatedAt: index + 10
  });
}
assert.equal(Object.keys(routes).length, 100, 'threadRoutes 最多保留 100 条');
assert.equal(routes['mcp:bulk-129'].targetChatId, 'chat129');
assert.equal(routes['mcp:bulk-0'], undefined, '最旧记录应被淘汰');

// 3) 目标会话解析：优先 event.sourceUrl，其次 threadRoutes；真实线程缺失源会话时严禁回退 boundUrl
assert.notEqual(routeQueue.matchesTargetChat(routeQueue.resolveTargetChat({ threadRoutes: routes, threadId: 'mcp:bulk-129' }).targetChatUrl, CHAT_A), true);
assert.equal(routeQueue.matchesTargetChat(routeQueue.resolveTargetChat({ threadRoutes: routes, threadId: 'mcp:bulk-129' }).targetChatUrl, 'https://gemini.google.com/app/chat129'), true);
const missingRealTarget = routeQueue.resolveTargetChat({
  threadRoutes: {},
  threadId: 'mcp:missing-source-thread',
  boundUrl: 'https://gemini.google.com/app/legacy999'
});
assert.equal(missingRealTarget.source, 'missing-source', '真实回调缺少源会话时严禁回退到历史 boundUrl');
assert.equal(missingRealTarget.targetChatUrl, '', '真实回调缺少源会话时不得解析出历史 boundUrl');
assert.equal(missingRealTarget.blockedReason, 'missing_source_session');

const localTestTarget = routeQueue.resolveTargetChat({
  threadRoutes: {},
  threadId: 'local-test',
  boundUrl: 'https://gemini.google.com/app/legacy999'
});
assert.equal(localTestTarget.source, 'bound-url', '仅 local-test 允许解析 boundUrl');
assert.equal(localTestTarget.targetChatUrl, 'https://gemini.google.com/app/legacy999');
assert.equal(localTestTarget.targetChatId, 'legacy999');

// missing_source_session 队列项不得被 findNextReadyPending 选中自动切页
const blockedList = routeQueue.upsertPendingCallback([], {
  threadId: 'mcp:blocked-1',
  runId: 'run:blocked',
  title: '缺失源会话拦截项',
  targetChatUrl: '',
  blockedReason: 'missing_source_session',
  createdAt: 100
});
assert.equal(blockedList[0].blockedReason, 'missing_source_session');
assert.equal(routeQueue.findNextReadyPending(blockedList, 5000), null, 'missing_source_session 项绝不可进入自动切页投递');
assert.equal(routeQueue.pendingStatus(blockedList[0], 5000, CHAT_A).status, 'missing-source');

// ambiguous_source 事件即使 threadRoutes 已有旧路由也绝不可自动投递或切回 boundUrl
const ambiguousTarget = routeQueue.resolveTargetChat({
  threadRoutes: routes,
  threadId: 'mcp:bulk-129',
  event: { ambiguousSource: true },
  boundUrl: 'https://gemini.google.com/app/legacy999'
});
assert.equal(ambiguousTarget.source, 'ambiguous-source');
assert.equal(ambiguousTarget.blockedReason, 'ambiguous_source');
assert.equal(ambiguousTarget.targetChatUrl, '');
const ambiguousList = routeQueue.upsertPendingCallback([], {
  threadId: 'mcp:ambiguous-1',
  runId: 'run:ambiguous',
  title: '不明确源会话拦截项',
  targetChatUrl: '',
  blockedReason: 'ambiguous_source',
  createdAt: 100
});
assert.equal(routeQueue.findNextReadyPending(ambiguousList, 5000), null, 'ambiguous_source 项绝不可进入自动切页投递');
assert.equal(routeQueue.pendingStatus(ambiguousList[0], 5000, CHAT_A).status, 'ambiguous-source');

// 4) pendingCallbacks：(threadId, runId) 去重、上限 20、删除
let pending = [];
pending = routeQueue.upsertPendingCallback(pending, {
  threadId: 'mcp:t1', runId: 'run:1', title: '任务 1', targetChatUrl: CHAT_A, targetChatTitle: '会话 A',
  payload: { callbackText: 'first' }, createdAt: 1000
});
pending = routeQueue.upsertPendingCallback(pending, {
  threadId: 'mcp:t1', runId: 'run:1', title: '任务 1 更新', targetChatUrl: CHAT_A, targetChatTitle: '会话 A',
  payload: { callbackText: 'updated' }, createdAt: 2000
});
assert.equal(pending.length, 1, '相同 (threadId, runId) 必须去重');
assert.equal(pending[0].title, '任务 1 更新');
assert.equal(pending[0].createdAt, 1000, '已存在记录保留原创建时间');
assert.equal(pending[0].payload.callbackText, 'updated');

pending = routeQueue.upsertPendingCallback(pending, {
  threadId: 'mcp:t1', runId: 'run:2', title: '任务 1 第二轮', targetChatUrl: CHAT_A, createdAt: 2500
});
assert.equal(pending.length, 2, '同一 threadId 不同 runId 不应合并');

for (let index = 0; index < 25; index += 1) {
  pending = routeQueue.upsertPendingCallback(pending, {
    threadId: `mcp:bulk-${index}`, runId: `run:${index}`, title: `批量 ${index}`,
    targetChatUrl: `https://gemini.google.com/app/chat${index}`, createdAt: 3000 + index
  });
}
assert.equal(pending.length, 20, 'pendingCallbacks 最多保留 20 条');
assert.equal(pending[pending.length - 1].runId, 'run:24');

const toDeleteId = pending[0].id;
const afterDelete = routeQueue.removePendingCallback(pending, toDeleteId);
assert.equal(afterDelete.length, 19);
assert.equal(afterDelete.some((item) => item.id === toDeleteId), false, '删除后记录应消失');

// 5) 冷却队列：冷却中的队首不被选中，冷却结束后重新参与巡检
let cooled = routeQueue.upsertPendingCallback([], {
  threadId: 'mcp:t2', runId: 'run:9', title: '冷却测试', targetChatUrl: CHAT_B, createdAt: 100
});
const id2 = cooled[0].id;
cooled = routeQueue.markPendingCooldown(cooled, id2, 1000 + 120000, 1000);
assert.equal(routeQueue.cooldownRemainingMs(cooled[0], 1000), 120000);
assert.equal(routeQueue.findNextReadyPending(cooled, 1000), null, '冷却期内不得选中');
assert.equal(routeQueue.findNextReadyPending(cooled, 121000)?.id, id2, '冷却结束后应重新可巡检');

// 6) busyGuardSettings：三项门禁独立生效，默认全开
const defaults = routeQueue.normalizeBusyGuardSettings();
assert.deepEqual(
  {
    blockOnEditing: defaults.blockOnEditing,
    blockOnGenerating: defaults.blockOnGenerating,
    blockOnRecentActivity: defaults.blockOnRecentActivity,
    recentActivityIdleMs: defaults.recentActivityIdleMs,
    patrolIntervalMs: defaults.patrolIntervalMs,
    switchCountdownMs: defaults.switchCountdownMs,
    interruptCooldownMs: defaults.interruptCooldownMs
  },
  {
    blockOnEditing: true,
    blockOnGenerating: true,
    blockOnRecentActivity: true,
    recentActivityIdleMs: 20000,
    patrolIntervalMs: 10000,
    switchCountdownMs: 5000,
    interruptCooldownMs: 120000
  }
);

const idleState = { editing: { focused: false, hasDraft: false }, generating: false, lastActivityAt: 0 };
assert.equal(routeQueue.getBusyReasons(defaults, idleState, 50000).length, 0, '空闲时三项门禁均通过');
assert.equal(routeQueue.getBusyReasons(defaults, { ...idleState, generating: true }, 50000).some((r) => r.includes('生成')), true);
assert.equal(routeQueue.getBusyReasons(defaults, { ...idleState, editing: { focused: false, hasDraft: true } }, 50000).some((r) => r.includes('草稿')), true);
assert.equal(routeQueue.getBusyReasons(defaults, { ...idleState, editing: { focused: true, hasDraft: false }, lastActivityAt: 45000 }, 50000).some((r) => r.includes('编辑')), true, '空输入框刚被操作时仍算编辑');
assert.equal(routeQueue.getBusyReasons(defaults, { ...idleState, lastActivityAt: 40000 }, 50000).some((r) => r.includes('键鼠')), true);
assert.equal(routeQueue.getBusyReasons(defaults, { ...idleState, lastActivityAt: 20000 }, 50000).length, 0, '超过 20s 空闲后应放行');

// Gemini 切会话会自动聚焦空输入框：空闲超时后空输入框焦点不得永久阻塞
assert.equal(
  routeQueue.getBusyReasons(defaults, { editing: { focused: true, hasDraft: false }, generating: false, lastActivityAt: 0 }, 50000).length,
  0,
  '空输入框自动聚焦且超过空闲阈值后必须允许自动切页'
);
assert.equal(
  routeQueue.getBusyReasons(defaults, { editing: { focused: true, hasDraft: false }, generating: false, lastActivityAt: 30000 }, 50000).length,
  0,
  '空输入框自动聚焦且长时间无键鼠输入必须放行'
);
assert.equal(
  routeQueue.getBusyReasons(defaults, { editing: { focused: true, hasDraft: true }, generating: false, lastActivityAt: 0 }, 50000).some((r) => r.includes('草稿')),
  true,
  '非空草稿即使空闲超时也必须永远阻塞'
);
assert.equal(
  routeQueue.getBusyReasons(defaults, { editing: { focused: false, hasDraft: true }, generating: false, lastActivityAt: 0 }, 50000).some((r) => r.includes('草稿')),
  true,
  '失焦但仍有未发送草稿也必须阻塞'
);
assert.equal(
  routeQueue.getBusyReasons(routeQueue.normalizeBusyGuardSettings({ busyGuardSettings: { blockOnEditing: true, blockOnGenerating: false, blockOnRecentActivity: false } }), { editing: { focused: true, hasDraft: false }, generating: false, lastActivityAt: 0 }, 50000).length,
  0,
  '关闭键鼠保护时空输入框焦点不阻塞'
);
assert.equal(
  routeQueue.getBusyReasons(defaults, { editing: { focused: true, hasDraft: false }, generating: false, lastActivityAt: 45000 }, 50000).some((r) => r.includes('编辑')),
  true,
  '空输入框在空闲阈值内仍视为正在编辑'
);
assert.equal(
  routeQueue.normalizeBusyGuardSettings({ busyGuardSettings: { blockOnEditing: false } }).blockOnEditing,
  false,
  '兼容嵌套 busyGuardSettings 入参'
);

// 7) 非目标会话页提示条判定 + 队列项状态文案
assert.equal(routeQueue.shouldShowPendingIndicator(true, [{ id: 'p1' }]), true, '绑定标签页且队列非空时应渲染提示条');
assert.equal(routeQueue.shouldShowPendingIndicator(true, []), false, '无待回调时不渲染');
assert.equal(routeQueue.shouldShowPendingIndicator(false, [{ id: 'p1' }]), false, '非绑定标签页不渲染');
assert.equal(routeQueue.pendingStatus({ targetChatUrl: CHAT_A, cooldownUntil: 0 }, 1000, CHAT_B).label, '待切回');
assert.equal(routeQueue.pendingStatus({ targetChatUrl: CHAT_A, cooldownUntil: 0 }, 1000, CHAT_A).status, 'on-target');
assert.equal(routeQueue.pendingStatus({ targetChatUrl: CHAT_A, cooldownUntil: 121000 }, 1000, CHAT_B).status, 'cooldown');

const onlyEditing = routeQueue.normalizeBusyGuardSettings({ blockOnEditing: true, blockOnGenerating: false, blockOnRecentActivity: false });
assert.equal(routeQueue.isIdleAllowed(onlyEditing, { editing: { focused: false, hasDraft: true }, generating: true, lastActivityAt: 49000 }, 50000), false, '编辑门禁开启时草稿仍阻塞');
assert.equal(routeQueue.isIdleAllowed(onlyEditing, { editing: { focused: false, hasDraft: false }, generating: true, lastActivityAt: 49000 }, 50000), true, '关闭流式与键鼠门禁时生成中也可通过');

const onlyGenerating = routeQueue.normalizeBusyGuardSettings({ blockOnEditing: false, blockOnGenerating: true, blockOnRecentActivity: false });
assert.equal(routeQueue.isIdleAllowed(onlyGenerating, { editing: { focused: true, hasDraft: false }, generating: true, lastActivityAt: 0 }, 50000), false);
assert.equal(routeQueue.isIdleAllowed(onlyGenerating, { editing: { focused: true, hasDraft: true }, generating: false, lastActivityAt: 0 }, 50000), true);

const onlyRecent = routeQueue.normalizeBusyGuardSettings({ blockOnEditing: false, blockOnGenerating: false, blockOnRecentActivity: true });
assert.equal(routeQueue.isIdleAllowed(onlyRecent, { editing: { focused: true, hasDraft: true }, generating: true, lastActivityAt: 40000 }, 50000), false);
assert.equal(routeQueue.isIdleAllowed(onlyRecent, { editing: { focused: true, hasDraft: true }, generating: true, lastActivityAt: 20000 }, 50000), true);

console.log('route-queue tests passed: url normalization/routing, pending dedupe/limit/cool-down/delete, busy guard combinations');
