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

  // 4.5) Worker tab selection for continue_chat / targetChatUrl
  const contReuse = rd.selectGeminiWorkerTabAction({
    mode: 'continue_chat',
    targetChatUrl: 'https://gemini.google.com/u/0/app/contchat123',
    tabs: [
      { id: 10, url: 'https://gemini.google.com/app/other' },
      { id: 22, url: 'https://gemini.google.com/app/contchat123', active: false }
    ]
  });
  assert.equal(contReuse.action, 'reuse');
  assert.equal(contReuse.tabId, 22);
  assert.equal(contReuse.needsNavigate, false);
  assert.equal(contReuse.isTargetChatTab, true);
  assert.equal(contReuse.targetChatUrl, 'https://gemini.google.com/app/contchat123');

  const contCreateTarget = rd.selectGeminiWorkerTabAction({
    mode: 'continue_chat',
    targetChatUrl: 'https://gemini.google.com/app/contmissing456',
    tabs: [{ id: 10, url: 'https://gemini.google.com/app/other' }]
  });
  assert.equal(contCreateTarget.action, 'create');
  assert.equal(contCreateTarget.active, false);
  assert.equal(contCreateTarget.autoDiscardable, false);
  assert.equal(contCreateTarget.url, 'https://gemini.google.com/app/contmissing456', '未打开该会话标签页时，后台新开标签页必须直达 targetChatUrl');

  const contDegrade = rd.selectGeminiWorkerTabAction({
    mode: 'continue_chat',
    targetChatUrl: '',
    tabs: [{ id: 10, url: 'https://gemini.google.com/app/other' }]
  });
  assert.equal(contDegrade.action, 'create');
  assert.equal(contDegrade.url, rd.GEMINI_APP_URL);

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
    pendingContinueGeminiTasks: new Map(),
    PATROL_INTERVAL_MS: 10000,
    ensurePatrolTimer: () => {},
    syncPatrolTimer: async () => {},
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
    'checkContinueChatTabBusy',
    'enqueueContinueGeminiTask',
    'retryPendingContinueGeminiTasks',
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

  // 8) Own-UI buttons (#t3-quick-continue-btn / #t3-append-continue-btn) must NEVER hijack findSendButton()
  const makeMockBtn = (attrs = {}) => ({
    tagName: attrs.tagName || 'BUTTON',
    id: attrs.id || '',
    className: attrs.className || '',
    textContent: attrs.textContent || '',
    disabled: Boolean(attrs.disabled),
    isConnected: true,
    getClientRects: () => [{ width: 32, height: 32 }],
    getAttribute: (name) => (attrs.attributes && attrs.attributes[name] !== undefined ? attrs.attributes[name] : ''),
    hasAttribute: (name) => Boolean(attrs.attributes && attrs.attributes[name] !== undefined),
    closest: (sel) => {
      if (sel.includes('data-t3-own-ui') && attrs.attributes?.['data-t3-own-ui'] === '1') return {};
      if (sel.includes('header') && attrs.inHeader) return {};
      return null;
    }
  });
  const ownQuickBtn = makeMockBtn({
    id: 't3-quick-continue-btn',
    textContent: '快速续跑',
    attributes: {
      'data-t3-own-ui': '1',
      title: '门禁模式：空闲且输入框为空时自动填入并发送'
    }
  });
  const ownAppendBtn = makeMockBtn({
    id: 't3-append-continue-btn',
    textContent: '追加续跑',
    attributes: {
      'data-t3-own-ui': '1',
      title: '无门禁模式：不发送，直接向输入框末尾追加续跑文本'
    }
  });
  const realGeminiSendBtn = makeMockBtn({
    tagName: 'DIV',
    attributes: {
      role: 'button',
      'data-testid': 'send-button',
      'aria-label': '发送消息'
    }
  });

  let mockDomButtons = [ownQuickBtn, ownAppendBtn];
  const sendFinderCtx = {
    SEND_SELECTORS: [
      'button.send-button',
      'button[data-test-id="send-button"]',
      'button[data-testid="send-button"]',
      '[role="button"][data-testid*="send" i]',
      'button[title*="发送"]'
    ],
    GEMINI_OWN_UI_IDS: new Set(['t3-quick-continue-btn', 't3-append-continue-btn']),
    isOwnUiNode: (el) => Boolean(el && (el.id === 't3-quick-continue-btn' || el.id === 't3-append-continue-btn')),
    isVisible: () => true,
    getComputedStyle: () => ({ visibility: 'visible', display: 'inline-flex', opacity: '1', pointerEvents: 'auto' }),
    document: {
      querySelectorAll: (sel) => {
        if (sel.includes('title*="发送"')) return mockDomButtons.filter((b) => b.getAttribute('title').includes('发送'));
        if (sel.includes('data-testid*="send"')) return mockDomButtons.filter((b) => b.getAttribute('data-testid').includes('send'));
        return [];
      }
    }
  };
  const sendFinderCode = [
    extractFunction(contentSource, 'isExtensionOwnUiElement'),
    extractFunction(contentSource, 'findFirstVisible'),
    extractFunction(contentSource, 'findSendButton'),
    extractFunction(contentSource, 'isButtonEnabled')
  ].join('\n;\n');
  vm.createContext(sendFinderCtx);
  vm.runInContext(sendFinderCode, sendFinderCtx);

  assert.equal(
    sendFinderCtx.findSendButton(),
    null,
    '当真实发送按钮未出现时，findSendButton 绝不能误命中扩展自身的 #t3-quick-continue-btn 或 #t3-append-continue-btn'
  );
  assert.equal(sendFinderCtx.isButtonEnabled(ownQuickBtn), false, 'isButtonEnabled 必须拒绝扩展自身按钮');

  mockDomButtons = [ownQuickBtn, ownAppendBtn, realGeminiSendBtn];
  assert.equal(
    sendFinderCtx.findSendButton(),
    realGeminiSendBtn,
    '出现真实 Gemini 发送按钮（含 role=button + data-testid）时应精准命中'
  );

  // 9) Background tab reverse dispatch: clears stale reverse-dispatch draft (not user draft), falls back to Enter when send button is hidden
  const pendingCore = require('../pending-consumption-core.js');
  let mockClock = 20000;
  let enterCount = 0;
  let hiddenGenerating = false;
  let hiddenInputText = '@Local Windows Dev Mcp\n[本地反向派单任务 | origin: local_caller]\ntaskId: gw_stale999\nold task';
  const hiddenDiag = [];
  const hiddenEditable = {
    tagName: 'DIV',
    isConnected: true,
    get innerText() { return hiddenInputText; },
    set innerText(v) { hiddenInputText = String(v ?? ''); },
    get textContent() { return hiddenInputText; },
    set textContent(v) { hiddenInputText = String(v ?? ''); },
    focus() {},
    replaceChildren() { hiddenInputText = ''; },
    dispatchEvent(evt) {
      if (evt?.type === 'beforeinput' && evt?.inputType === 'deleteContentBackward') {
        hiddenInputText = '';
      }
      if (evt?.type === 'keydown' && evt?.key === 'Enter') {
        enterCount += 1;
        hiddenInputText = '';
        hiddenGenerating = true;
      }
      return true;
    }
  };
  const hiddenCtx = {
    SEND_WAIT_MS: 300,
    SETTLE_AFTER_FILL_MS: 10,
    FILLED_TEXT_WAIT_MS: 300,
    INFLIGHT_SEND_LOCK_TTL_MS: 15000,
    pendingConsumption: pendingCore,
    processing: false,
    autoContinueProgrammaticSend: false,
    assistantBaselineReady: false,
    lastFillDiag: null,
    inFlightSendKeys: new Set(),
    setTimeout,
    clearTimeout,
    now: () => mockClock,
    sleep: async (ms) => { mockClock += ms; },
    location: { hostname: 'gemini.google.com', href: 'https://gemini.google.com/app', pathname: '/app' },
    isCurrentChatTarget: () => true,
    findInput: () => hiddenEditable,
    findSendButton: () => null,
    isGenerating: () => hiddenGenerating,
    busyReason: () => '',
    isVisible: () => true,
    getSettingsForMention: async () => ({ autoMentionEnabled: true, autoMentionToolName: 'Local Windows Dev Mcp' }),
    withMentionPrefix: (toolName, bodyText) => pendingCore.applyMentionPrefix(toolName, bodyText),
    setNativeValue: () => {},
    selectEditableContents: () => {},
    dispatchInputEvents: () => {},
    showToast: () => {},
    persistQueue: async () => {},
    onDomActivity: () => {},
    scheduleStableAssistantCheck: () => {},
    recordFillDiag: (d) => { hiddenDiag.push(d); return d; },
    KeyboardEvent: function KeyboardEvent(type, init = {}) { this.type = type; Object.assign(this, init); },
    InputEvent: function InputEvent(type, init = {}) { this.type = type; Object.assign(this, init); },
    window: { getSelection: () => null },
    chrome: { storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } } },
    document: {
      visibilityState: 'hidden',
      querySelectorAll: () => [],
      execCommand: (cmd, _ui, val) => {
        // Simulate Lexical in background tab: execCommand('delete') fails, beforeinput clears it
        if (cmd === 'delete') return false;
        if (cmd === 'insertText') {
          hiddenInputText = `${hiddenInputText}${val}`;
          return true;
        }
        return true;
      }
    }
  };
  const hiddenFns = [
    'isExtensionOwnUiElement',
    'sanitizeVisibleInputText',
    'normalizeInputComparable',
    'inputTextMatchesExpected',
    'getInputText',
    'hasBlockingDraftInput',
    'isOwnedExtensionDraft',
    'isStaleReverseDispatchDraft',
    'clearEditableInput',
    'cleanupOwnedFill',
    'fillInput',
    'waitForFilledTextSettled',
    'waitForSendButton',
    'isButtonEnabled',
    'tryClickSend',
    'dismissComposerPopupIfAny',
    'tryPressEnter',
    'waitForSendStarted',
    'isExpectedConversationMatched',
    'processItem'
  ];
  vm.createContext(hiddenCtx);
  vm.runInContext(hiddenFns.map((name) => extractFunction(contentSource, name)).join('\n;\n'), hiddenCtx);

  const freshPrompt = '@Local Windows Dev Mcp\n[本地反向派单任务 | origin: local_caller]\ntaskId: gw_fresh888\n只读检查';
  const hiddenSendRes = await hiddenCtx.processItem({
    callbackId: 'reverse-gw_fresh888',
    callbackText: freshPrompt,
    mode: 'full',
    autoSendAllowed: true,
    manual: false,
    reverseDispatch: true,
    targetChatUrl: '',
    event: { eventId: 'reverse-gw_fresh888', taskId: 'gw_fresh888' }
  });
  assert.equal(hiddenSendRes.ok, true, '后台新开 /app 标签页清理残留反向派单草稿后应通过 Enter 兜底成功发送');
  assert.equal(hiddenSendRes.action, 'sent');
  assert.equal(enterCount, 1, '无真实发送按钮时应触发 Enter 发送');
  assert.equal(hiddenDiag[hiddenDiag.length - 1].sendMethod, 'enter');

  // Real user draft on /app MUST still be protected even in reverseDispatch mode
  hiddenGenerating = false;
  hiddenInputText = '用户自己手写的未发送提问';
  const userProtectedRes = await hiddenCtx.processItem({
    callbackId: 'reverse-gw_user_guard',
    callbackText: freshPrompt,
    mode: 'full',
    autoSendAllowed: true,
    manual: false,
    reverseDispatch: true,
    targetChatUrl: '',
    event: { eventId: 'reverse-gw_user_guard', taskId: 'gw_user_guard' }
  });
  assert.equal(userProtectedRes.ok, false);
  assert.equal(userProtectedRes.action, 'rejected-draft', '用户手写草稿绝不能被误判为残留反向派单草稿而清空');
  assert.equal(hiddenInputText, '用户自己手写的未发送提问');

  // 10) background.js handleGeminiTaskDispatch retries once on retryable failure before ack_failed
  let dispatchAttempt = 0;
  bgCtx.chrome.tabs.create = async (opts) => {
    const tab = { id: nextTabId++, url: rd.GEMINI_APP_URL, active: opts.active, status: 'complete' };
    mockTabs.set(tab.id, tab);
    return tab;
  };
  bgCtx.sendTabMessageWithTimeout = async (tabId, msg) => {
    if (msg.type === 't3-gemini-status') return { ok: true, hasInput: true, url: mockTabs.get(tabId)?.url || '' };
    if (msg.type === 't3-gemini-reverse-dispatch') {
      dispatchAttempt += 1;
      if (dispatchAttempt === 1) {
        return { ok: false, action: 'queued', retryable: true, reason: '发送按钮未就绪，稍后重试' };
      }
      const tab = mockTabs.get(tabId);
      if (tab) tab.url = 'https://gemini.google.com/app/retried778899';
      return { ok: true, action: 'sent', taskId: msg.taskId, url: tab?.url || '' };
    }
    return { ok: true };
  };
  const retryDispatchRes = await bgCtx.handleGeminiTaskDispatch({
    taskId: 'gw_retry_once',
    wrappedPrompt: '@Local Windows Dev Mcp\nhello retry',
    mode: 'new_chat'
  });
  assert.equal(retryDispatchRes.ok, true, 'retryable 失败后应自动重试一次并成功');
  assert.equal(dispatchAttempt, 2);
  assert.equal(retryDispatchRes.chatId, 'retried778899');

  // 11) Bug #0 regression: handleGeminiTaskDomIdle rejects mismatched tabId or chatUrl
  const boundWorkerTabId = 777;
  bgCtx.activeGeminiWorkerTasks.set(boundWorkerTabId, {
    taskId: 'gw_a307fe7b',
    mode: 'new_chat',
    ackedChatId: '8eac98d44eba713e',
    ackedChatUrl: 'https://gemini.google.com/app/8eac98d44eba713e'
  });
  bgCtx.fetch = async (url, opts = {}) => {
    fetchCalls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    if (url.endsWith('/local/gemini-tasks/gw_a307fe7b')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          task: {
            taskId: 'gw_a307fe7b',
            status: 'running',
            workerTabId: boundWorkerTabId,
            chatId: '8eac98d44eba713e',
            chatUrl: 'https://gemini.google.com/app/8eac98d44eba713e'
          }
        })
      };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const fbCountBeforeCrossTalk = fetchCalls.filter((c) => c.url.includes('/fallback-complete')).length;

  const wrongTabDomIdle = await bgCtx.handleGeminiTaskDomIdle(
    { taskId: 'gw_a307fe7b', text: 'AI排班总结', chatUrl: 'https://gemini.google.com/app/8eac98d44eba713e' },
    888
  );
  assert.equal(wrongTabDomIdle.rejected, true, '非绑定 tabId 不得触发 fallback-complete');
  assert.equal(fetchCalls.filter((c) => c.url.includes('/fallback-complete')).length, fbCountBeforeCrossTalk);
  assert.equal(bgCtx.activeGeminiWorkerTasks.get(boundWorkerTabId)?.taskId, 'gw_a307fe7b');

  const wrongChatDomIdle = await bgCtx.handleGeminiTaskDomIdle(
    { taskId: 'gw_a307fe7b', text: 'AI排班总结', chatUrl: 'https://gemini.google.com/app/295b6a9c9363f821' },
    boundWorkerTabId
  );
  assert.equal(wrongChatDomIdle.rejected, true, '非绑定 chatUrl 不得触发 fallback-complete');
  assert.equal(fetchCalls.filter((c) => c.url.includes('/fallback-complete')).length, fbCountBeforeCrossTalk);

  // 12) continue_chat E2E in background.js: reuse idle, queue busy without focus/draft loss, create background tab at targetChatUrl
  bgCtx.activeGeminiWorkerTasks.clear();
  const idleContTab = { id: 901, url: 'https://gemini.google.com/app/cont_idle_1', active: false, status: 'complete' };
  const busyContTab = { id: 902, url: 'https://gemini.google.com/app/cont_busy_2', active: true, status: 'complete' };
  mockTabs.set(idleContTab.id, idleContTab);
  mockTabs.set(busyContTab.id, busyContTab);

  let busyContGenerating = true;
  let busyContHasDraft = true;
  const contSentMessages = [];
  const createdContUrls = [];
  bgCtx.chrome.tabs.create = async (opts) => {
    const tab = { id: nextTabId++, url: opts.url, active: opts.active, status: 'complete' };
    mockTabs.set(tab.id, tab);
    createdContUrls.push(opts);
    return tab;
  };
  bgCtx.sendTabMessageWithTimeout = async (tabId, msg) => {
    contSentMessages.push({ tabId, msg });
    if (msg.type === 't3-gemini-status') {
      if (tabId === busyContTab.id) {
        return {
          ok: true,
          hasInput: true,
          generating: busyContGenerating,
          hasDraft: busyContHasDraft,
          busy: busyContGenerating || busyContHasDraft,
          url: mockTabs.get(tabId)?.url || ''
        };
      }
      return { ok: true, hasInput: true, generating: false, hasDraft: false, busy: false, url: mockTabs.get(tabId)?.url || '' };
    }
    if (msg.type === 't3-gemini-reverse-dispatch') {
      return { ok: true, action: 'sent', taskId: msg.taskId, url: mockTabs.get(tabId)?.url || '' };
    }
    return { ok: true };
  };

  // 12a) Reuse open idle matching tab
  const createdBeforeIdleCont = createdContUrls.length;
  const contIdleRes = await bgCtx.handleGeminiTaskDispatch({
    taskId: 'gw_cont_idle',
    wrappedPrompt: '@Local Windows Dev Mcp\ncontinue idle',
    mode: 'continue_chat',
    targetChatUrl: 'https://gemini.google.com/app/cont_idle_1'
  });
  assert.equal(contIdleRes.ok, true);
  assert.equal(contIdleRes.tabId, idleContTab.id, '已有空闲同 chatId 标签页时应直接复用');
  assert.equal(createdContUrls.length, createdBeforeIdleCont, '复用已有标签页不得新建标签页');
  assert.equal(
    contSentMessages.find((m) => m.msg.taskId === 'gw_cont_idle' && m.msg.type === 't3-gemini-reverse-dispatch')?.msg.targetChatUrl,
    'https://gemini.google.com/app/cont_idle_1'
  );
  bgCtx.activeGeminiWorkerTasks.delete(idleContTab.id);

  // 12b) Busy matching tab -> queues without stealing focus or overwriting draft, then retries when idle
  const updatesBeforeBusy = tabUpdates.length;
  const contBusyRes = await bgCtx.handleGeminiTaskDispatch({
    taskId: 'gw_cont_busy',
    wrappedPrompt: '@Local Windows Dev Mcp\ncontinue busy',
    mode: 'continue_chat',
    targetChatUrl: 'https://gemini.google.com/app/cont_busy_2'
  });
  assert.equal(contBusyRes.ok, true);
  assert.equal(contBusyRes.queued, true);
  assert.equal(contBusyRes.action, 'queued-busy');
  assert.equal(bgCtx.pendingContinueGeminiTasks.has('gw_cont_busy'), true);
  assert.equal(createdContUrls.length, createdBeforeIdleCont, '目标标签忙碌排队时不得另开重复标签页');
  assert.equal(
    tabUpdates.slice(updatesBeforeBusy).some((u) => u.patch && u.patch.active === true),
    false,
    '忙碌排队期间绝不能强抢焦点'
  );
  assert.equal(
    contSentMessages.some((m) => m.msg.taskId === 'gw_cont_busy' && m.msg.type === 't3-gemini-reverse-dispatch'),
    false,
    '目标标签忙碌或有草稿时绝不能覆盖输入框'
  );

  // Tab becomes idle -> retryPendingContinueGeminiTasks dispatches cleanly
  busyContGenerating = false;
  busyContHasDraft = false;
  const retriedCount = await bgCtx.retryPendingContinueGeminiTasks();
  assert.equal(retriedCount, 1);
  assert.equal(bgCtx.pendingContinueGeminiTasks.has('gw_cont_busy'), false);
  assert.equal(
    contSentMessages.some((m) => m.tabId === busyContTab.id && m.msg.taskId === 'gw_cont_busy' && m.msg.type === 't3-gemini-reverse-dispatch'),
    true,
    '目标标签空闲后应自动完成续接发送'
  );
  bgCtx.activeGeminiWorkerTasks.delete(busyContTab.id);

  // 12c) Unopened targetChatUrl -> opens background tab directly to targetChatUrl
  const contNewTabRes = await bgCtx.handleGeminiTaskDispatch({
    taskId: 'gw_cont_create',
    wrappedPrompt: '@Local Windows Dev Mcp\ncontinue new tab',
    mode: 'continue_chat',
    targetChatUrl: 'https://gemini.google.com/app/cont_unopened_3'
  });
  assert.equal(contNewTabRes.ok, true);
  const createdForCont = createdContUrls[createdContUrls.length - 1];
  assert.equal(createdForCont.active, false);
  assert.equal(createdForCont.url, 'https://gemini.google.com/app/cont_unopened_3', '未打开该会话时应后台直达 targetChatUrl');

  // 13) content.js startReverseDispatchDomWatcher aborts when location switches away from boundChatId
  let watcherTick = null;
  let currentWatcherUrl = 'https://gemini.google.com/app/8eac98d44eba713e';
  const watcherMessages = [];
  const watcherCtx = {
    reverseDispatchWatcherTimer: null,
    activeReverseDispatchTask: null,
    setInterval: (fn) => { watcherTick = fn; return 123; },
    clearInterval: () => { watcherTick = null; },
    now: () => 50000,
    isGenerating: () => false,
    collectAssistantMessages: () => ['无关标签页的 AI 排班总结'],
    location: { get href() { return currentWatcherUrl; } },
    extractCurrentChatIdFromUrl: (u) => /\/app\/([^/?#]+)/.exec(String(u || ''))?.[1] || '',
    chrome: {
      runtime: {
        sendMessage: async (msg) => { watcherMessages.push(msg); return { ok: true }; }
      }
    }
  };
  vm.createContext(watcherCtx);
  vm.runInContext([
    extractFunction(contentSource, 'stopReverseDispatchDomWatcher'),
    extractFunction(contentSource, 'startReverseDispatchDomWatcher')
  ].join('\n;\n'), watcherCtx);

  watcherCtx.startReverseDispatchDomWatcher('gw_a307fe7b', { count: 1, latestText: 'old' });
  assert.equal(watcherCtx.activeReverseDispatchTask.boundChatId, '8eac98d44eba713e');
  // Simulate SPA navigating to another chat tab/conversation
  currentWatcherUrl = 'https://gemini.google.com/app/295b6a9c9363f821';
  watcherTick();
  assert.equal(watcherCtx.activeReverseDispatchTask, null, '切离原绑定 chatId 后必须立即中止 DOM 兜底监听');
  assert.equal(watcherMessages.length, 0, '切离原会话后绝不能发送 gemini-task-dom-idle');

  console.log('extension reverse-dispatch tests passed: SSE wiring, login redirect fail-fast, taskId dedupe, background worker tab autoDiscardable=false, reuse_worker, DOM 5s+3s fallback, own-UI send guard, stale draft cleanup, hidden-tab Enter fallback, retryable retry, and status dot tooltip');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
