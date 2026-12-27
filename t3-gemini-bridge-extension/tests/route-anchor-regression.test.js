const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const extensionDir = path.resolve(__dirname, '..');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
const routeQueue = require('../route-queue-core.js');

const CHAT_A = 'https://gemini.google.com/app/68a6171ba989acee';
const CHAT_B = 'https://gemini.google.com/app/b81fe7b1bb524c05';

// 1) boundTabUrl 只能由显式绑定动作写入：resolveBoundGeminiTab 重连新 tabId
//    时必须只更新 boundTabId，绝不可把 boundTabUrl 改成当前 tab.url。
assert.match(
  backgroundSource,
  /boundTabUrl is owned by the explicit/,
  '应保留 boundTabUrl 归属注释/护栏'
);
assert.doesNotMatch(
  backgroundSource,
  /if \(Number\(settings\.boundTabId\) !== Number\(matched\.id\)\) \{\s*await chrome\.storage\.local\.set\(\{\s*boundTabId: matched\.id,\s*boundTabUrl: matched\.url/,
  'resolveBoundGeminiTab 不得覆写 boundTabUrl'
);

// 2) handleDispatched 对已有路由必须直接保留，不能拿当前实时 tab URL 重写。
const handleDispatchedStart = backgroundSource.indexOf('async function handleDispatched');
assert.ok(handleDispatchedStart >= 0, 'handleDispatched 应存在');
const handleDispatchedBody = backgroundSource.slice(handleDispatchedStart, handleDispatchedStart + 1600);
assert.match(handleDispatchedBody, /const existing = routes[\s\S]{0,260}if \(existing\?\.targetChatUrl\)/, '已有路由必须先检查');
assert.match(handleDispatchedBody, /once anchored, must never be moved/, '明确禁止已锚定路由被覆写');
assert.match(handleDispatchedBody, /payloadSourceUrl/, '首次建路由应优先使用服务端源会话上下文');
assert.match(handleDispatchedBody, /sourceUrl/, 't3-dispatched 应携带源会话 URL');

// 3) 服务端源会话 Hint：content 在 URL 变化时上报，后台转发到本机 hint 端点。
assert.match(contentSource, /gemini-session-hint/, 'content.js 应上报 gemini-session-hint');
assert.match(contentSource, /reportSessionHint\(\)/, 'URL 变更应触发 session hint');
assert.match(backgroundSource, /pushSessionHintToServer/, '后台应转发 session hint 到本机服务');
assert.match(backgroundSource, /session-hint/, '后台应调用本机 session-hint 端点');

// 4) URL 规范化与目标匹配的核心行为（A 与 B 不能互相匹配）。
assert.equal(routeQueue.matchesTargetChat(CHAT_A, CHAT_A), true);
assert.equal(routeQueue.matchesTargetChat(CHAT_A, CHAT_B), false, '绑定会话 A 与误切到的会话 B 必须不匹配');
assert.equal(
  routeQueue.matchesTargetChat(CHAT_A, 'https://gemini.google.com/u/0/app/68a6171ba989acee?hl=zh'),
  true,
  '带语言参数/用户前缀的同会话应匹配'
);
assert.equal(routeQueue.normalizeChatUrl(CHAT_B), CHAT_B);

// 5) 首次路由不会被后续 t3-dispatched 覆盖：模拟 upsert 与 resolve 的语义。
let routes = {};
routes = routeQueue.upsertThreadRoute(routes, 'mcp:thread', {
  targetChatUrl: CHAT_A,
  targetChatId: '68a6171ba989acee',
  targetChatTitle: '会话 A'
});
const first = routeQueue.resolveTargetChat({ threadRoutes: routes, threadId: 'mcp:thread', boundUrl: CHAT_B });
assert.equal(first.targetChatUrl, CHAT_A, '命中 threadRoutes 时必须优先于 boundUrl');
assert.equal(routeQueue.matchesTargetChat(first.targetChatUrl, CHAT_B), false, '路由 A 与当前实时 B 不匹配');

// 6) event 自带 sourceUrl / conversationId 时必须优先于 boundUrl 与未知路由
const CHAT_C = 'https://gemini.google.com/app/08894afcab724d23';
const CHAT_D = 'https://gemini.google.com/app/7bd1d34d0366f714';
const fromEvent = routeQueue.resolveTargetChat({
  threadRoutes: {},
  threadId: 'mcp:ef040fec-4de8-49f3-8798-4c07dcd872b0',
  event: { sourceUrl: CHAT_C, sourceChatId: '08894afcab724d23', sourceTitle: 'Windows MCP 回调测试' },
  boundUrl: CHAT_D
});
assert.equal(fromEvent.source, 'event-source');
assert.equal(fromEvent.targetChatUrl, CHAT_C, '事件自带 sourceUrl 时必须按发起会话路由');

const fromConvId = routeQueue.resolveTargetChat({
  threadRoutes: {},
  threadId: 'mcp:conv-only',
  event: { conversationId: '08894afcab724d23' },
  boundUrl: CHAT_D
});
assert.equal(fromConvId.source, 'event-source');
assert.equal(fromConvId.targetChatUrl, CHAT_C);

// 7) 静态+行为验证：SW tabs.onUpdated 直接上报、启动/重连扫描与全量重注入、同 tabId 地址栏切走时拦截错投、缺失 sourceUrl 禁止回退 boundUrl
assert.match(backgroundSource, /waitForTabEditorReady/, '切页后必须等待目标会话编辑器就绪');
// 按 Tab 绑定回调投递函数不得擅自另开新标签页脱离 boundTabId（反向派单 handleGeminiTaskDispatch 专用新建 Worker 标签页除外）
for (const fnName of ['dispatchEventToBoundTabUnlocked', 'deliverPendingItemInner', 'switchBoundTabToTarget']) {
  const fnIdx = backgroundSource.indexOf(`async function ${fnName}(`);
  assert.ok(fnIdx >= 0, `缺少函数 ${fnName}`);
  const fnSlice = backgroundSource.slice(fnIdx, fnIdx + 4000);
  assert.doesNotMatch(fnSlice, /chrome\.tabs\.create/, `${fnName} 不得擅自另开新标签页脱离 boundTabId`);
}
assert.match(backgroundSource, /if \(!isLocalTest && hasTargetChat[\s\S]{0,600}queuePendingCallback/);
assert.match(backgroundSource, /withDeliveringLock/, 'background.js 必须具备全局投递串行锁 deliveringLock');
assert.match(backgroundSource, /findIdleMatchingGeminiTab/, 'background.js 必须支持多 Tab 优先就地直投');
assert.match(backgroundSource, /gemini-user-submit/, 'background.js 必须接收来自 content.js 的 submit 事件');
assert.match(contentSource, /reportUserSubmit/, 'content.js 必须在发送瞬间捕获并上报 submit 事件');
assert.match(contentSource, /expectedConversationId[\s\S]{0,400}url_mismatch/, 'content.js 必须支持 expectedConversationId 校验并返回 url_mismatch');
assert.match(backgroundSource, /chrome\.tabs\.onUpdated\.addListener[\s\S]{0,1600}pushSessionHintToServer/, 'tabs.onUpdated 必须在 SW 层直接上报会话 URL，不依赖 content.js');
assert.match(backgroundSource, /chrome\.tabs\.onActivated/, '切页激活 Gemini 标签页时应同步更新 session-hint');
assert.match(backgroundSource, /reinjectAllGeminiTabs/, '扩展安装/启动/重连时必须对已打开 Gemini 标签页重注入 content.js');
assert.match(backgroundSource, /reportAllGeminiSessionHints/, '扩展启动/重连时必须扫描并上报已打开 Gemini 会话 URL');
assert.match(backgroundSource, /missing_source_session/, '缺失 sourceUrl 且无已锚定路由时必须按 missing_source_session 拦截');

// 8) 并发/切会话端到端路由模拟（同 tabId=2059632550）：
//    a) boundTabUrl 停在旧会话，当前 liveUrl 已在 D；来自 C 的回调必须先拦截入队（绝不投进 D）；
//    b) 来自 D 的并发回调直接投进 D；
//    c) 切回 C 并等待编辑器就绪后，队列中的 C 回调精准投进 C。
const vm = require('node:vm');
function extractBgFn(name) {
  const asyncIdx = backgroundSource.indexOf(`async function ${name}(`);
  const idx = asyncIdx >= 0 ? asyncIdx : backgroundSource.indexOf(`function ${name}(`);
  assert.ok(idx >= 0, `background.js 缺少函数 ${name}`);
  const parenStart = backgroundSource.indexOf('(', idx);
  let pDepth = 0;
  let pEnd = parenStart;
  for (let i = parenStart; i < backgroundSource.length; i += 1) {
    if (backgroundSource[i] === '(') pDepth += 1;
    else if (backgroundSource[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) { pEnd = i; break; }
    }
  }
  const bStart = backgroundSource.indexOf('{', pEnd);
  let depth = 0;
  for (let i = bStart; i < backgroundSource.length; i += 1) {
    if (backgroundSource[i] === '{') depth += 1;
    if (backgroundSource[i] === '}') {
      depth -= 1;
      if (depth === 0) return backgroundSource.slice(idx, i + 1);
    }
  }
  throw new Error(`无法提取 ${name}`);
}

(async () => {
  const BOUND_TAB_ID = 2059632550;
  let currentTabUrl = CHAT_D; // 同一个 tabId 已切到会话 D
  let openTabs = [{ id: BOUND_TAB_ID, url: CHAT_D, active: true }];
  let tabBusyOverride = {};
  const sentDeliveries = [];
  const executionEvents = [];
  let inFlightSendCount = 0;
  let maxConcurrentSends = 0;
  let artificialSendDelayMs = 0;
  let sendEventOverride = null;
  let queuedItems = [];
  let routesStore = {};
  let consumedStore = [];
  const bgCode = [
    'withDeliveringLock',
    'findIdleMatchingGeminiTab',
    'dispatchEventToBoundTab',
    'dispatchEventToBoundTabUnlocked',
    'queuePendingCallback',
    'deliverEventToBoundTab',
    'deliverPendingItemInner',
    'switchBoundTabToTarget',
    'waitForTabEditorReady',
    'currentLiveUrl'
  ].map(extractBgFn).join('\n;\n');

  const bgCtx = {
    setTimeout,
    clearTimeout,
    TASK_TIMEOUT_MS: 75000,
    deliveringLock: Promise.resolve(),
    deliveringLockActive: false,
    deliveringLockLabel: '',
    deliveringLockAcquiredAt: 0,
    resolveTargetChat: routeQueue.resolveTargetChat,
    selectTargetGeminiTab: routeQueue.selectTargetGeminiTab,
    extractChatId: routeQueue.extractChatId,
    normalizeChatUrl: routeQueue.normalizeChatUrl,
    matchesTargetChat: routeQueue.matchesTargetChat,
    isTargetChatMatch: routeQueue.matchesTargetChat,
    isGeminiUrl: (u) => String(u || '').startsWith('https://gemini.google.com/'),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    queryAllGeminiTabs: async () => openTabs.map((t) => ({ ...t })),
    requestBusyState: async (tabId) => (
      tabBusyOverride[tabId] || { ok: true, idleAllowed: true, hasDraft: false, state: { generating: false } }
    ),
    resolveBoundGeminiTab: async () => ({
      tab: { id: BOUND_TAB_ID, url: currentTabUrl },
      settings: { boundTabId: BOUND_TAB_ID, boundTabUrl: CHAT_A, mode: 'full', maxAutoPerThread: 50 },
      reason: ''
    }),
    getSettings: async () => ({ boundTabId: BOUND_TAB_ID, boundTabUrl: CHAT_A, mode: 'full', maxAutoPerThread: 50 }),
    getThreadRoutes: async () => ({ ...routesStore }),
    recordThreadRoute: async (tid, r) => { routesStore[tid] = r; return routesStore; },
    getThreadCounts: async () => ({}),
    buildLivePayload: (ev, _s, _c, tUrl) => ({
      callbackText: ev.title,
      outgoingText: ev.title,
      targetChatUrl: tUrl,
      expectedConversationId: routeQueue.extractChatId(tUrl)
    }),
    upsertPendingCallbackRecord: async (entry) => {
      const id = `pending-${queuedItems.length + 1}`;
      queuedItems.push({ ...entry, id });
      return [...queuedItems];
    },
    getPendingCallbacks: async () => [...queuedItems],
    isPendingCallbackConsumed: async (item) => consumedStore.includes(item.threadId),
    claimPendingCallbackRecord: async (item) => ({ claimed: true, item, list: queuedItems }),
    releasePendingCallbackClaim: async () => queuedItems,
    consumePendingCallbackRecord: async (item) => {
      consumedStore.push(item.threadId);
      queuedItems = queuedItems.filter((q) => q.threadId !== item.threadId);
      return { pendingCallbacks: queuedItems };
    },
    markPendingCallbackConsumed: async (ev) => { consumedStore.push(ev.threadId); },
    refreshPendingIndicators: async () => {},
    recordDelivery: async (d) => d,
    setPatrolStatus: async (patch) => patch || {},
    rejectLocalTestForUnboundTarget: async () => ({ ok: false, action: 'rejected-target' }),
    waitForTabUrlMatch: async (_id, url) => ({ id: BOUND_TAB_ID, url }),
    waitForTabComplete: async (_id, url) => ({ id: BOUND_TAB_ID, url, status: 'complete' }),
    injectContentScript: async () => true,
    sendTabMessageWithTimeout: async (tabId, msg) => {
      if (msg.type === 't3-gemini-switch-chat') return { ok: true, switched: false };
      if (msg.type === 't3-gemini-status') {
        const found = openTabs.find((t) => Number(t.id) === Number(tabId));
        return { ok: true, url: found ? found.url : currentTabUrl, hasInput: true };
      }
      return { ok: false };
    },
    sendEventToTab: async (tabId, ev) => {
      executionEvents.push(`start:${ev.eventId}:tab=${tabId}`);
      inFlightSendCount += 1;
      maxConcurrentSends = Math.max(maxConcurrentSends, inFlightSendCount);
      try {
        if (artificialSendDelayMs > 0) await new Promise((r) => setTimeout(r, artificialSendDelayMs));
        if (typeof sendEventOverride === 'function') {
          const custom = await sendEventOverride(tabId, ev);
          if (custom) return custom;
        }
        const tabObj = openTabs.find((t) => Number(t.id) === Number(tabId));
        const actualUrl = tabObj ? tabObj.url : currentTabUrl;
        sentDeliveries.push({ tabId, deliveredAtUrl: actualUrl, targetChatUrl: ev.targetChatUrl, threadId: ev.threadId });
        return { ok: true, action: 'sent' };
      } finally {
        inFlightSendCount -= 1;
        executionEvents.push(`end:${ev.eventId}:tab=${tabId}`);
      }
    },
    chrome: {
      tabs: {
        get: async (id) => {
          const found = openTabs.find((t) => Number(t.id) === Number(id));
          return found ? { ...found, status: 'complete' } : { id, url: currentTabUrl, status: 'complete' };
        },
        update: async (id, patch) => {
          currentTabUrl = patch.url;
          openTabs = openTabs.map((t) => (Number(t.id) === Number(id) ? { ...t, url: patch.url } : t));
          return { id, url: patch.url, status: 'complete' };
        }
      }
    }
  };
  vm.createContext(bgCtx);
  vm.runInContext(bgCode, bgCtx);

  // a) 当前 tabId=2059632550 停在 D，来自 C 的回调绝不能误写进 D，必须入队等待切回 C
  const resC = await bgCtx.dispatchEventToBoundTab({
    eventId: 'evt-c',
    threadId: 'mcp:ef040fec',
    title: '回调连通性测试',
    sourceUrl: CHAT_C,
    sourceChatId: '08894afcab724d23'
  });
  assert.equal(resC.action, 'pending-route', '当前页面是 D 时，来自 C 的回调必须入队而不是错投进 D');
  assert.equal(sentDeliveries.length, 0, '绝不允许向不匹配的当前会话 D 写入');
  assert.equal(queuedItems.length, 1);
  assert.equal(queuedItems[0].targetChatUrl, CHAT_C);

  // b) 来自 D 的并发回调可以直接在当前 D 页发出
  const resD = await bgCtx.dispatchEventToBoundTab({
    eventId: 'evt-d',
    threadId: 'mcp:7848b34e',
    title: '故障排查',
    sourceUrl: CHAT_D,
    sourceChatId: '7bd1d34d0366f714'
  });
  assert.equal(resD.delivered, true);
  assert.equal(sentDeliveries.length, 1);
  assert.equal(sentDeliveries[0].deliveredAtUrl, CHAT_D);
  assert.equal(sentDeliveries[0].threadId, 'mcp:7848b34e');

  // c) 巡检执行 pending C：在同一个 boundTabId 内切回 C 并等待就绪后精准投递
  const deliverC = await bgCtx.deliverPendingItemInner(queuedItems[0], { skipSwitch: false });
  assert.equal(deliverC.ok, true);
  assert.equal(currentTabUrl, CHAT_C, '必须在 boundTabId 内切回目标会话 C');
  assert.equal(sentDeliveries.length, 2);
  assert.equal(sentDeliveries[1].tabId, BOUND_TAB_ID);
  assert.equal(sentDeliveries[1].deliveredAtUrl, CHAT_C);
  assert.equal(sentDeliveries[1].threadId, 'mcp:ef040fec');
  assert.equal(queuedItems.length, 0);

  // d) 真实回调缺少 sourceUrl 且无 threadRoutes 时，严禁回退 boundTabUrl(A) 或 currentTabUrl(C)，必须拦截入队并标记 missing_source_session
  const resMissingSource = await bgCtx.dispatchEventToBoundTab({
    eventId: 'evt-missing-source',
    threadId: 'mcp:no-source-thread',
    title: '缺少源会话回调测试'
  });
  assert.equal(resMissingSource.delivered, false);
  assert.equal(resMissingSource.action, 'missing-source', '缺少 sourceUrl 的真实回调绝不允许回退到 boundTabUrl 或当前页');
  assert.equal(resMissingSource.blockedReason, 'missing_source_session');
  assert.equal(sentDeliveries.length, 2, '拦截项绝不可实际投递到 Gemini 页面');
  assert.equal(queuedItems.length, 1);
  assert.equal(queuedItems[0].blockedReason, 'missing_source_session');
  assert.equal(queuedItems[0].targetChatUrl, '');

  // e) 对 missing_source_session 项尝试投递也必须拒绝，绝不允许切页或写入
  const blockedDeliver = await bgCtx.deliverPendingItemInner(queuedItems[0], { skipSwitch: false });
  assert.equal(blockedDeliver.ok, false);
  assert.equal(blockedDeliver.blockedReason, 'missing_source_session');
  assert.equal(sentDeliveries.length, 2);

  // f) Service Worker tabs.onUpdated 直接追踪（即使没有 content.js）：切聊即上报最新 sourceUrl / active
  const pushedHints = [];
  let lastSwTask = Promise.resolve();
  const swEventsCtx = {
    lastKnownUrlByTab: new Map(),
    handleTabUrlSubmitCompletion: async () => false,
    chrome: {
      tabs: {
        _updatedListeners: [],
        onUpdated: { addListener: (fn) => swEventsCtx.chrome.tabs._updatedListeners.push(fn) },
        get: async (id) => ({ id, windowId: 1, active: true, url: CHAT_C, title: 'Windows MCP 回调测试 - Google Gemini' })
      },
      windows: {
        get: async () => ({ id: 1, focused: true })
      }
    },
    enqueueTask: (fn) => {
      lastSwTask = Promise.resolve().then(fn);
      return lastSwTask;
    },
    isGeminiUrl: (u) => String(u || '').startsWith('https://gemini.google.com/'),
    extractChatId: routeQueue.extractChatId,
    cleanTabTitle: routeQueue.cleanTabTitle,
    isTabFocusedActive: async (t) => Boolean(t?.active),
    pushSessionHintToServer: async (url, title, meta) => {
      pushedHints.push({ url, title, meta });
    },
    handleBoundTabUrlUpdate: async () => {},
    deliverMatchingPendingForCurrentUrl: async () => false,
    deliverDueOnTargetPending: async () => false
  };
  vm.createContext(swEventsCtx);
  const onUpdatedStart = backgroundSource.indexOf('chrome.tabs.onUpdated.addListener(');
  const onUpdatedEnd = backgroundSource.indexOf('chrome.tabs.onActivated', onUpdatedStart);
  assert.ok(onUpdatedStart >= 0 && onUpdatedEnd > onUpdatedStart);
  vm.runInContext(backgroundSource.slice(onUpdatedStart, onUpdatedEnd), swEventsCtx);
  swEventsCtx.chrome.tabs._updatedListeners[0](BOUND_TAB_ID, { url: CHAT_C, title: 'Windows MCP 回调测试 - Google Gemini' }, { id: BOUND_TAB_ID, url: CHAT_C, active: true });
  await lastSwTask;
  assert.equal(pushedHints.length, 1);
  assert.equal(pushedHints[0].url, CHAT_C);
  assert.equal(pushedHints[0].title, 'Windows MCP 回调测试');
  assert.equal(pushedHints[0].meta.active, true);
  assert.equal(pushedHints[0].meta.source, 'sw-tab-updated');

  // g) 多 Tab 优先就地直投 + deliveringLock 并发串行互斥 + url_mismatch 重新入队
  const TAB_B = 2059632551;
  currentTabUrl = CHAT_D;
  openTabs = [
    { id: BOUND_TAB_ID, url: CHAT_D, active: true },
    { id: TAB_B, url: CHAT_C, active: false }
  ];
  executionEvents.length = 0;
  maxConcurrentSends = 0;
  artificialSendDelayMs = 25;
  const beforeMultiCount = sentDeliveries.length;

  const [parallelResC, parallelResD] = await Promise.all([
    bgCtx.dispatchEventToBoundTab({
      eventId: 'evt-multi-c',
      threadId: 'mcp:multi-c',
      title: '多Tab并发C',
      sourceUrl: CHAT_C,
      sourceChatId: '08894afcab724d23'
    }),
    bgCtx.dispatchEventToBoundTab({
      eventId: 'evt-multi-d',
      threadId: 'mcp:multi-d',
      title: '多Tab并发D',
      sourceUrl: CHAT_D,
      sourceChatId: '7bd1d34d0366f714'
    })
  ]);
  assert.equal(parallelResC.delivered, true);
  assert.equal(parallelResD.delivered, true);
  assert.equal(sentDeliveries.length, beforeMultiCount + 2);
  assert.equal(sentDeliveries[beforeMultiCount].tabId, TAB_B, '已有标签页停在 C 且空闲时必须就地直投该标签页，无需抢占 boundTabId');
  assert.equal(sentDeliveries[beforeMultiCount + 1].tabId, BOUND_TAB_ID);
  assert.equal(maxConcurrentSends, 1, 'deliveringLock 必须严格保证同一时刻只有 1 条回调执行投递');
  assert.deepEqual(executionEvents, [
    `start:evt-multi-c:tab=${TAB_B}`,
    `end:evt-multi-c:tab=${TAB_B}`,
    `start:evt-multi-d:tab=${BOUND_TAB_ID}`,
    `end:evt-multi-d:tab=${BOUND_TAB_ID}`
  ], 'deliveringLock 必须严格串行完成前一条后再执行下一条');

  // url_mismatch 从 content.js 返回时，background.js 必须重新入 pendingCallbacks
  artificialSendDelayMs = 0;
  sendEventOverride = async () => ({ ok: false, action: 'url_mismatch', errorCode: 'url_mismatch', reason: 'url_mismatch：路径切换' });
  const mismatchQueued = await bgCtx.dispatchEventToBoundTab({
    eventId: 'evt-url-mismatch',
    threadId: 'mcp:mismatch-thread',
    title: 'url_mismatch 重入队测试',
    sourceUrl: CHAT_C,
    sourceChatId: '08894afcab724d23'
  });
  sendEventOverride = null;
  assert.equal(mismatchQueued.delivered, false);
  assert.equal(mismatchQueued.action, 'pending-route', '收到 content.js url_mismatch 后必须重新入 pendingCallbacks 等待');
  assert.equal(queuedItems.some((q) => q.threadId === 'mcp:mismatch-thread' && q.targetChatUrl === CHAT_C), true);

  // h) ambiguousSource: true 的真实回调绝不可自动投递或切回旧 boundUrl，必须按 ambiguous_source 拦截
  const beforeAmbSent = sentDeliveries.length;
  const resAmbiguous = await bgCtx.dispatchEventToBoundTab({
    eventId: 'evt-ambiguous',
    threadId: 'mcp:ambiguous-thread',
    title: '源会话不明确拦截测试',
    ambiguousSource: true
  });
  assert.equal(resAmbiguous.delivered, false);
  assert.equal(resAmbiguous.action, 'ambiguous-source');
  assert.equal(resAmbiguous.blockedReason, 'ambiguous_source');
  assert.equal(sentDeliveries.length, beforeAmbSent, 'ambiguousSource 项绝不可实际投递');
  const ambQueuedItem = queuedItems.find((q) => q.threadId === 'mcp:ambiguous-thread');
  assert.ok(ambQueuedItem);
  assert.equal(ambQueuedItem.blockedReason, 'ambiguous_source');
  const ambDeliver = await bgCtx.deliverPendingItemInner(ambQueuedItem, { skipSwitch: false });
  assert.equal(ambDeliver.ok, false);
  assert.equal(ambDeliver.blockedReason, 'ambiguous_source');

  // i) 新建空白 /app 会话通过 tabs.onUpdated 从 /app -> /app/<id> 时必须触发补报 submit 事件
  const completedSubmits = [];
  let submitCompletionTask = Promise.resolve();
  const newChatTabId = 9091;
  const NEW_CHAT_URL = 'https://gemini.google.com/app/newchat99887766';
  const submitCompletionCtx = {
    pendingNewChatSubmitsByTab: new Map([[newChatTabId, {
      tabId: newChatTabId,
      fromUrl: 'https://gemini.google.com/app',
      title: '新对话',
      submittedAt: Date.now(),
      promptPreview: '@Local Windows Dev Mcp 请启动',
      expiresAt: Date.now() + 15000
    }]]),
    lastKnownUrlByTab: new Map([[newChatTabId, 'https://gemini.google.com/app']]),
    chrome: {
      tabs: {
        _listeners: [],
        onUpdated: { addListener: (fn) => submitCompletionCtx.chrome.tabs._listeners.push(fn) },
        get: async (id) => ({ id, windowId: 1, active: true, url: NEW_CHAT_URL, title: '新对话 - Google Gemini' })
      }
    },
    enqueueTask: (fn) => {
      submitCompletionTask = Promise.resolve().then(fn);
      return submitCompletionTask;
    },
    isGeminiUrl: (u) => String(u || '').startsWith('https://gemini.google.com/'),
    extractChatId: routeQueue.extractChatId,
    cleanTabTitle: routeQueue.cleanTabTitle,
    isTabFocusedActive: async () => true,
    pushSubmitEventToServer: async (payload) => {
      completedSubmits.push(payload);
      return true;
    },
    pushSessionHintToServer: async () => {},
    handleBoundTabUrlUpdate: async () => {},
    deliverMatchingPendingForCurrentUrl: async () => false,
    deliverDueOnTargetPending: async () => false
  };
  vm.createContext(submitCompletionCtx);
  vm.runInContext(
    `${extractBgFn('handleTabUrlSubmitCompletion')}\n;\n${backgroundSource.slice(onUpdatedStart, onUpdatedEnd)}`,
    submitCompletionCtx
  );
  submitCompletionCtx.chrome.tabs._listeners[0](
    newChatTabId,
    { url: NEW_CHAT_URL, title: '新对话 - Google Gemini' },
    { id: newChatTabId, url: NEW_CHAT_URL, active: true }
  );
  await submitCompletionTask;
  assert.equal(completedSubmits.length, 1, '同 tab 从 /app 变成 /app/<id> 时必须补报 1 次 submit 事件');
  assert.equal(completedSubmits[0].url, NEW_CHAT_URL);
  assert.equal(completedSubmits[0].chatId, 'newchat99887766');
  assert.equal(submitCompletionCtx.pendingNewChatSubmitsByTab.size, 0, '补报后应清除待补报记录防止重复');

  console.log('route-anchor regression passed: boundUrl ownership, dispatched source context, A/B mismatch, threadRoutes priority, missing/ambiguous-source block, tabs.onUpdated /app submit completion, multi-tab in-place, deliveringLock & url_mismatch requeue');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
