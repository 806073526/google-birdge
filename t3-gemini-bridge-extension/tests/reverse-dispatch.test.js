const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const routeQueue = require('../route-queue.js');

const extensionDir = path.resolve(__dirname, '..');
const offscreenSource = fs.readFileSync(path.join(extensionDir, 'offscreen.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
const reverseSource = fs.readFileSync(path.join(extensionDir, 'reverse-dispatch.js'), 'utf8');

function extractFunction(source, name) {
  const asyncStart = source.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `缺少函数 ${name}`);
  const parenStart = source.indexOf('(', start);
  let parenDepth = 0;
  let paramEnd = parenStart;
  for (let i = parenStart; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    else if (source[i] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        paramEnd = i;
        break;
      }
    }
  }
  const braceStart = source.indexOf('{', paramEnd);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`无法提取函数 ${name}`);
}

function loadReverseDispatchModule() {
  const transformed = reverseSource
    .replace(/import\s*\{[\s\S]*?\}\s*from\s*'\.\/route-queue\.js';/, '')
    .replace(/export\s+const\s+/g, 'const ')
    .replace(/export\s+function\s+/g, 'function ');
  const exportsObj = {};
  const ctx = { URL, ...routeQueue, exportsObj };
  vm.createContext(ctx);
  vm.runInContext(
    `${transformed}\nObject.assign(exportsObj, { GEMINI_APP_URL, REVERSE_DISPATCH_DOM_STABLE_MS, REVERSE_DISPATCH_GRACE_MS, isGeminiLoginRedirectUrl, filterUnseenDispatchedTasks, selectGeminiWorkerTabAction, extractAckChatInfo, createDomFallbackTracker });`,
    ctx
  );
  return exportsObj;
}

(async () => {
  const rd = loadReverseDispatchModule();

  // 1) Wiring checks across offscreen.js, background.js, content.js
  assert.match(offscreenSource, /eventName === 'gemini-task-dispatch'/);
  assert.match(offscreenSource, /type:\s*'sse-gemini-task-dispatch'/);
  assert.match(backgroundSource, /type === 'sse-gemini-task-dispatch'/);
  assert.match(backgroundSource, /type === 'gemini-task-dom-idle'/);
  assert.match(backgroundSource, /\/local\/gemini-tasks\?status=dispatched/);
  assert.match(backgroundSource, /autoDiscardable:\s*false/);
  assert.match(contentSource, /message\.type === 't3-gemini-reverse-dispatch'/);
  assert.match(contentSource, /startReverseDispatchDomWatcher/);
  assert.match(contentSource, /反向派单：/);

  // 2) Login redirect detection
  assert.equal(rd.isGeminiLoginRedirectUrl('https://accounts.google.com/v3/signin/identifier'), true);
  assert.equal(rd.isGeminiLoginRedirectUrl('https://gemini.google.com/signin'), true);
  assert.equal(rd.isGeminiLoginRedirectUrl('https://gemini.google.com/app'), false);
  assert.equal(rd.isGeminiLoginRedirectUrl('https://gemini.google.com/app/08894afcab724d23'), false);

  // 3) Deduplication of catch-up dispatched tasks
  const filtered = rd.filterUnseenDispatchedTasks(
    [
      { taskId: 'gw_seen', status: 'dispatched' },
      { taskId: 'gw_inflight', status: 'dispatched' },
      { taskId: 'gw_running', status: 'running' },
      { taskId: 'gw_fresh1', status: 'dispatched' },
      { taskId: 'gw_fresh1', status: 'dispatched' },
      { taskId: 'gw_fresh2', status: 'dispatched' }
    ],
    {
      seenTaskIds: ['gw_seen'],
      inFlightTaskIds: new Set(['gw_inflight'])
    }
  );
  assert.deepEqual(
    Array.from(filtered, (t) => t.taskId),
    ['gw_fresh1', 'gw_fresh2'],
    '断线补拉必须严格按 taskId 去重并只拉取 dispatched 任务'
  );

  // 4) Worker tab selection (new_chat vs reuse_worker)
  const newChatAction = rd.selectGeminiWorkerTabAction({
    mode: 'new_chat',
    tabs: [{ id: 10, url: 'https://gemini.google.com/app/abc' }],
    storedWorkerTabId: 10
  });
  assert.equal(newChatAction.action, 'create');
  assert.equal(newChatAction.active, false);
  assert.equal(newChatAction.autoDiscardable, false);

  const reuseAction = rd.selectGeminiWorkerTabAction({
    mode: 'reuse_worker',
    tabs: [{ id: 10, url: 'https://gemini.google.com/app/abc' }],
    storedWorkerTabId: 10,
    activeWorkerTabIds: new Set()
  });
  assert.equal(reuseAction.action, 'reuse');
  assert.equal(reuseAction.tabId, 10);
  assert.equal(reuseAction.needsNavigate, false);

  const reuseBusyFallback = rd.selectGeminiWorkerTabAction({
    mode: 'reuse_worker',
    tabs: [{ id: 10, url: 'https://gemini.google.com/app/abc' }],
    storedWorkerTabId: 10,
    activeWorkerTabIds: new Set([10])
  });
  assert.equal(reuseBusyFallback.action, 'create', '专用 Worker 标签忙碌时应回退新建后台标签页');

  // 5) DOM completion fallback tracker (>= 5s stable + 3s grace)
  const tracker = rd.createDomFallbackTracker({
    baselineText: 'old reply',
    baselineCount: 1,
    stableMs: 5000,
    graceMs: 3000
  });
  let t = 10000;
  assert.equal(tracker.step({ generating: false, latestText: 'old reply', messageCount: 1, nowMs: t }).ready, false);
  assert.equal(tracker.step({ generating: true, latestText: 'working...', messageCount: 2, nowMs: t += 1000 }).state, 'generating');
  assert.equal(tracker.step({ generating: false, latestText: 'final answer', messageCount: 2, nowMs: t += 1000 }).state, 'stabilizing');
  assert.equal(tracker.step({ generating: false, latestText: 'final answer', messageCount: 2, nowMs: t += 4000 }).state, 'stabilizing');
  // At +5000ms stable -> enters grace period (3s)
  assert.equal(tracker.step({ generating: false, latestText: 'final answer', messageCount: 2, nowMs: t += 1000 }).state, 'grace');
  assert.equal(tracker.step({ generating: false, latestText: 'final answer', messageCount: 2, nowMs: t += 2000 }).state, 'grace');
  // At +3000ms grace -> ready!
  const finalStep = tracker.step({ generating: false, latestText: 'final answer', messageCount: 2, nowMs: t += 1000 });
  assert.equal(finalStep.ready, true);
  assert.equal(finalStep.text, 'final answer');
  // Once triggered, never triggers a second time
  assert.equal(tracker.step({ generating: false, latestText: 'final answer', messageCount: 2, nowMs: t += 5000 }).ready, false);

  // 6) End-to-end simulation of background.js handleGeminiTaskDispatch + handleGeminiTaskDomIdle
  const tabUpdates = [];
  const createdTabs = [];
  const fetchCalls = [];
  const sentTabMessages = [];
  const seenStore = [];
  let workerTabStore = null;
  let nextTabId = 500;
  const mockTabs = new Map();
  let serverTaskState = 'running';

  const bgCtx = {
    URL,
    Date,
    Set,
    Map,
    Number,
    String,
    Boolean,
    Array,
    Math,
    Promise,
    JSON,
    encodeURIComponent,
    ...routeQueue,
    ...rd,
    sleep: async () => {},
    isGeminiUrl: (u) => /^https:\/\/gemini\.google\.com\b/i.test(String(u || '')),
    getSettings: async () => ({ serverUrl: 'http://127.0.0.1:18080', localEventToken: 'tok-test' }),
    getSeenGeminiTaskIds: async () => [...seenStore],
    markSeenGeminiTaskId: async (id) => {
      if (seenStore.includes(id)) return false;
      seenStore.unshift(id);
      return true;
    },
    getGeminiWorkerTabId: async () => workerTabStore,
    setGeminiWorkerTabId: async (id) => { workerTabStore = id; return id; },
    inFlightGeminiTaskIds: new Set(),
    activeGeminiWorkerTasks: new Map(),
    appendDebugLog: async () => {},
    fetchServerBridgeStatus: async () => null,
    broadcastBridgeStatusToGeminiTabs: async () => {},
    injectContentScript: async () => true,
    sendTabMessageWithTimeout: async (tabId, msg) => {
      sentTabMessages.push({ tabId, msg });
      if (msg.type === 't3-gemini-status') {
        return { ok: true, hasInput: true, url: mockTabs.get(tabId)?.url || '' };
      }
      if (msg.type === 't3-gemini-reverse-dispatch') {
        // Simulate Gemini creating /app/<chatId> immediately after send
        const tab = mockTabs.get(tabId);
        if (tab) tab.url = 'https://gemini.google.com/app/newchat998877';
        return { ok: true, action: 'sent', taskId: msg.taskId, url: tab?.url || '' };
      }
      return { ok: true };
    },
    chrome: {
      tabs: {
        query: async () => Array.from(mockTabs.values()),
        create: async (opts) => {
          const tab = { id: nextTabId++, url: opts.url, active: opts.active, status: 'complete' };
          mockTabs.set(tab.id, tab);
          createdTabs.push(opts);
          return tab;
        },
        update: async (tabId, patch) => {
          tabUpdates.push({ tabId, patch });
          const tab = mockTabs.get(tabId);
          if (tab && patch.url) tab.url = patch.url;
          return tab;
        },
        get: async (tabId) => {
          const tab = mockTabs.get(tabId);
          if (!tab) throw new Error('no tab');
          return tab;
        }
      }
    },
    fetch: async (url, opts = {}) => {
      fetchCalls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (url.endsWith('/local/gemini-tasks/gw_e2e1')) {
        return { ok: true, json: async () => ({ ok: true, task: { taskId: 'gw_e2e1', status: serverTaskState } }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    }
  };

  const bgFns = [
    'postGeminiTaskAck',
    'fetchGeminiTaskById',
    'postGeminiTaskFallbackComplete',
    'waitForGeminiWorkerTabReady',
    'waitForGeminiWorkerChatUrl',
    'handleGeminiTaskDispatch',
    'handleGeminiTaskDomIdle'
  ];
  const bgCode = bgFns.map((name) => extractFunction(backgroundSource, name)).join('\n;\n');
  vm.createContext(bgCtx);
  vm.runInContext(bgCode, bgCtx);

  const res1 = await bgCtx.handleGeminiTaskDispatch({
    taskId: 'gw_e2e1',
    wrappedPrompt: '@Local Windows Dev Mcp\nhello',
    mode: 'new_chat'
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.chatId, 'newchat998877');
  assert.equal(createdTabs.length, 1);
  assert.equal(createdTabs[0].active, false, 'new_chat 必须后台打开不抢焦点');
  assert.ok(
    tabUpdates.some((u) => u.tabId === res1.tabId && u.patch.autoDiscardable === false),
    '必须设置 autoDiscardable: false 防止 Chrome 休眠冻结'
  );
  const ackCall = fetchCalls.find((c) => c.url.endsWith('/local/gemini-tasks/gw_e2e1/ack'));
  assert.ok(ackCall, '发送成功后必须调用 /ack 上报 chatId');
  assert.equal(ackCall.body.status, 'running');
  assert.equal(ackCall.body.chatId, 'newchat998877');

  // Duplicate dispatch of same taskId must be ignored
  const dupRes = await bgCtx.handleGeminiTaskDispatch({
    taskId: 'gw_e2e1',
    wrappedPrompt: '@Local Windows Dev Mcp\nhello',
    mode: 'new_chat'
  });
  assert.equal(dupRes.duplicate, true);
  assert.equal(createdTabs.length, 1, '重复 taskId 不得重复打开标签页');

  // DOM idle fallback when task is still running -> POSTs /fallback-complete
  serverTaskState = 'running';
  const fbRun = await bgCtx.handleGeminiTaskDomIdle(
    { taskId: 'gw_e2e1', text: 'DOM 抓取的最终回答', chatUrl: 'https://gemini.google.com/app/newchat998877' },
    res1.tabId
  );
  assert.equal(fbRun.fallback, true);
  const fbCall = fetchCalls.find((c) => c.url.endsWith('/local/gemini-tasks/gw_e2e1/fallback-complete'));
  assert.ok(fbCall, '未终态时应调用 /fallback-complete 兜底');
  assert.equal(fbCall.body.text, 'DOM 抓取的最终回答');

  // DOM idle fallback when task is ALREADY completed -> must NOT post fallback-complete again
  const fbCountBefore = fetchCalls.filter((c) => c.url.includes('/fallback-complete')).length;
  serverTaskState = 'completed';
  const fbSkip = await bgCtx.handleGeminiTaskDomIdle(
    { taskId: 'gw_e2e1', text: '重复抓取', chatUrl: 'https://gemini.google.com/app/newchat998877' },
    res1.tabId
  );
  assert.equal(fbSkip.skipped, true);
  assert.equal(fetchCalls.filter((c) => c.url.includes('/fallback-complete')).length, fbCountBefore);

  // Login redirect failure path -> immediately reports ack status=failed
  bgCtx.chrome.tabs.create = async (opts) => {
    const tab = { id: nextTabId++, url: 'https://accounts.google.com/ServiceLogin', active: opts.active, status: 'complete' };
    mockTabs.set(tab.id, tab);
    return tab;
  };
  const loginFailRes = await bgCtx.handleGeminiTaskDispatch({
    taskId: 'gw_login_fail',
    wrappedPrompt: '@Local Windows Dev Mcp\nhello',
    mode: 'new_chat'
  });
  assert.equal(loginFailRes.ok, false);
  const failAck = fetchCalls.find((c) => c.url.endsWith('/local/gemini-tasks/gw_login_fail/ack'));
  assert.ok(failAck, '登录页重定向必须立即调用 /ack 上报失败');
  assert.equal(failAck.body.status, 'failed');
  assert.match(failAck.body.error, /登录态失效/);

  // 7) Status dot hover view shows reverse dispatch running/queued counts
  const viewCtx = {
    URL,
    location: { href: 'https://gemini.google.com/app/08894afcab724d23' },
    pendingConsumption: null,
    routeQueue: null,
    boundTabConfirmed: true,
    pendingCallbacks: []
  };
  const viewCode = [
    extractFunction(contentSource, 'normalizeTargetChatUrl'),
    extractFunction(contentSource, 'extractCurrentChatIdFromUrl'),
    extractFunction(contentSource, 'formatBridgeStatusView')
  ].join('\n;\n');
  vm.createContext(viewCtx);
  vm.runInContext(viewCode, viewCtx);
  const view = viewCtx.formatBridgeStatusView({
    sseStatus: { state: 'connected' },
    bound: true,
    runningTasksCount: 3,
    pendingCount: 0,
    geminiWebRunning: 1,
    geminiWebQueued: 2
  });
  assert.match(view.reverseLine, /反向派单：1 运行中 · 2 排队/);
  assert.match(view.ariaLabel, /反向派单：1 运行中 · 2 排队/);

  console.log('extension reverse-dispatch tests passed: SSE wiring, login redirect fail-fast, taskId dedupe, background worker tab autoDiscardable=false, reuse_worker, DOM 5s+3s fallback, and status dot tooltip');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
