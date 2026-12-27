const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../floating-panel-core.js');
const viewMod = require('../floating-panel-view.js');

function createMockNode(tagName) {
  const attrs = new Map();
  const listeners = new Map();
  const node = {
    tagName: String(tagName || 'div').toUpperCase(),
    nodeType: 1,
    id: '',
    className: '',
    textContent: '',
    title: '',
    scrollTop: 0,
    parentElement: null,
    children: [],
    shadowRoot: null,
    style: {
      vars: {},
      setProperty(k, v) { this.vars[k] = v; },
      cssText: ''
    },
    classList: {
      add(cls) {
        const parts = new Set(String(node.className || '').split(/\s+/).filter(Boolean));
        parts.add(cls);
        node.className = Array.from(parts).join(' ');
      },
      remove(cls) {
        const parts = new Set(String(node.className || '').split(/\s+/).filter(Boolean));
        parts.delete(cls);
        node.className = Array.from(parts).join(' ');
      }
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === 'id') node.id = String(v);
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11 && Array.isArray(child.children)) {
        for (const c of child.children.slice()) {
          node.appendChild(c);
        }
        child.children.length = 0;
        return child;
      }
      if (child.parentElement && Array.isArray(child.parentElement.children)) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      child.parentElement = node;
      node.children.push(child);
      return child;
    },
    replaceChildren(...items) {
      node.children.length = 0;
      for (const item of items) node.appendChild(item);
    },
    remove() {
      if (node.parentElement && Array.isArray(node.parentElement.children)) {
        const idx = node.parentElement.children.indexOf(node);
        if (idx >= 0) node.parentElement.children.splice(idx, 1);
      }
      node.parentElement = null;
    },
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(fn);
    },
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      listeners.get(key)?.delete(fn);
    },
    dispatch(type, event = {}, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      for (const fn of Array.from(listeners.get(key) || [])) {
        fn(event);
      }
    },
    getBoundingClientRect() {
      return { left: 900, top: 700, width: 304, height: 340, bottom: 1040, right: 1204 };
    },
    attachShadow({ mode }) {
      const shadow = createMockNode('#shadow-root');
      shadow.mode = mode;
      shadow.host = node;
      node.shadowRoot = shadow;
      return shadow;
    },
    get innerHTML() { return ''; },
    set innerHTML(val) {
      if (val === '') node.children.length = 0;
    }
  };
  return node;
}

function createMockDoc() {
  return {
    createElement(tag) { return createMockNode(tag); },
    createDocumentFragment() {
      const frag = createMockNode('#fragment');
      frag.nodeType = 11;
      return frag;
    }
  };
}

function createMockWindow() {
  const listeners = new Map();
  return {
    innerWidth: 1280,
    innerHeight: 800,
    PointerEvent: function PointerEvent() {},
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(fn);
    },
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      listeners.get(key)?.delete(fn);
    },
    dispatch(type, event = {}, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      for (const fn of Array.from(listeners.get(key) || [])) {
        fn(event);
      }
    },
    listenerCount(type, capture = false) {
      return listeners.get(`${type}:${Boolean(capture)}`)?.size || 0;
    }
  };
}

// 1. Header badge & SSE channel state distinction (connected / connecting / reconnecting / disconnected)
{
  assert.equal(core.summarizePanelHeaderBadge({ sseStatus: { state: 'disconnected' } }), '未连接');
  assert.equal(core.summarizePanelHeaderBadge({ sseStatus: { state: 'connecting' } }), '连接中');
  assert.equal(core.summarizePanelHeaderBadge({ sseStatus: { state: 'reconnecting' } }), '重连中');
  assert.equal(core.summarizePanelHeaderBadge({ sseStatus: { state: 'connected' }, runningTasksCount: 0, pendingCount: 0 }), '已连接');
  assert.equal(core.summarizePanelHeaderBadge({ sseStatus: { state: 'connected' }, runningTasksCount: 2, pendingCount: 1 }), '运行 2 · 待回 1');

  const disc = core.describeSseChannelState({ state: 'disconnected', message: '未配置 localEventToken' });
  assert.equal(disc.label, '未连接');
  assert.equal(disc.tone, 'error');
  assert.equal(disc.message, '未配置 localEventToken');

  const reconn = core.describeSseChannelState({ state: 'reconnecting', message: '第 2 次重试' });
  assert.equal(reconn.label, '重连中');
  assert.equal(reconn.tone, 'warn');
  assert.equal(reconn.message, '第 2 次重试');

  const conn = core.describeSseChannelState({ state: 'connected', message: '心跳正常' });
  assert.equal(conn.label, '已连接');
  assert.equal(conn.tone, 'success');
}

// 2. Theme adaptation (light & dark) including btnHoverBg
{
  const dark = core.buildPanelTheme(true);
  const light = core.buildPanelTheme(false);
  assert.notEqual(dark.panelBg, light.panelBg);
  assert.notEqual(dark.panelText, light.panelText);
  assert.ok(dark.btnHoverBg && light.btnHoverBg && dark.btnHoverBg !== light.btnHoverBg);
}

// 3. Position clamping for drag-and-drop & collapsed -> expanded bottom/right edge protection
{
  const clampedLow = core.clampPanelPosition(-50, -20, 300, 200, 1280, 800);
  assert.equal(clampedLow.left, 8);
  assert.equal(clampedLow.top, 8);

  // Full panel height (340px) must stay completely inside 800px viewport (not 80px partial!)
  const clampedHigh = core.clampPanelPosition(2000, 1500, 304, 340, 1280, 800);
  assert.equal(clampedHigh.left, 1280 - 304 - 8);
  assert.equal(clampedHigh.top, 800 - 340 - 8);

  // Collapsed panel dragged to bottom-right then expanded to 304x360
  const collapsedPos = core.clampPanelPosition(1200, 760, 196, 36, 1280, 800);
  const expandedPos = core.clampPanelPosition(collapsedPos.left, collapsedPos.top, 304, 360, 1280, 800);
  assert.ok(expandedPos.left + 304 <= 1280 - 8, 'expanded panel right edge must stay within viewport');
  assert.ok(expandedPos.top + 360 <= 800 - 8, 'expanded panel bottom edge must stay within viewport');
}

// 4. buildPendingCallbackItems: real stored fields, no slice(0, 4) truncation, blockedReason & cooldownUntil
{
  assert.equal(core.mergeFeedItems, undefined, 'dead code mergeFeedItems must be removed');

  const nowMs = 100000;
  const realPending = [
    {
      id: 'pend-1',
      createdAt: 95000,
      threadId: 'orca:sess-1',
      title: 'Orca 联调回调',
      targetChatTitle: '前端需求讨论',
      targetChatUrl: 'https://gemini.google.com/app/aaa111',
      cooldownUntil: 115000
    },
    {
      id: 'pend-2',
      createdAt: 94000,
      threadId: 't3-thread-2',
      title: '缺少源会话任务',
      blockedReason: 'missing_source_session'
    },
    {
      id: 'pend-3',
      createdAt: 93000,
      threadId: 't3-thread-3',
      title: '歧义源会话任务',
      blockedReason: 'ambiguous_source'
    },
    {
      id: 'pend-4',
      createdAt: 92000,
      threadId: 't3-thread-4',
      title: '普通待投递 4',
      targetChatTitle: '日常开发',
      targetChatUrl: 'https://gemini.google.com/app/bbb222'
    },
    {
      id: 'pend-5',
      createdAt: 91000,
      threadId: 't3-thread-5',
      title: '普通待投递 5',
      targetChatTitle: '日常开发',
      targetChatUrl: 'https://gemini.google.com/app/bbb222'
    },
    {
      id: 'pend-6',
      createdAt: 90000,
      threadId: 't3-thread-6',
      title: '普通待投递 6',
      targetChatTitle: '日常开发',
      targetChatUrl: 'https://gemini.google.com/app/bbb222'
    }
  ];

  const mapped = core.buildPendingCallbackItems(realPending, nowMs);
  assert.equal(mapped.length, 6, 'must not hard-truncate pending callbacks to 4');
  assert.equal(mapped[0].id, 'pending:pend-1');
  assert.equal(mapped[0].tag, 'Orca');
  assert.equal(mapped[0].status, 'COOLDOWN');
  assert.equal(mapped[0].time, '冷却 15s');
  assert.match(mapped[0].detail, /前端需求讨论/);
  assert.match(mapped[0].detail, /冷却中 15s/);

  assert.equal(mapped[1].status, 'BLOCKED');
  assert.equal(mapped[1].tone, 'error');
  assert.equal(mapped[1].time, '已拦截');
  assert.match(mapped[1].detail, /missing_source_session/);

  assert.equal(mapped[2].status, 'BLOCKED');
  assert.equal(mapped[2].tone, 'error');
  assert.match(mapped[2].detail, /ambiguous_source/);

  assert.equal(mapped[5].id, 'pending:pend-6');
  assert.equal(mapped[5].time, '待投递');
  assert.match(mapped[5].detail, /日常开发/);
}

// 5. Monotonic seq ID in createLocalFeedBuffer (no same-ms collision even when full)
{
  const buf = core.createLocalFeedBuffer(4);
  for (let i = 0; i < 6; i += 1) {
    buf.push({ ts: 5000, tag: '本页', title: `同毫秒事件 ${i}` });
  }
  const items = buf.list();
  assert.equal(items.length, 4);
  const uniqueIds = new Set(items.map((x) => x.id));
  assert.equal(uniqueIds.size, 4, 'same-millisecond entries must have strictly unique monotonic IDs');
}

// 6. parseEventTimestampMs & createdAtMs reuse + Categorized feeds
{
  assert.equal(core.parseEventTimestampMs({ createdAtMs: 1700000000123, time: '2020-01-01 00:00:00' }), 1700000000123);
  assert.equal(core.parseEventTimestampMs({ createdAt: '2026-12-27T05:38:28.000Z' }), Date.parse('2026-12-27T05:38:28.000Z'));
  assert.ok(core.parseEventTimestampMs({ time: '2026-12-26 21:30:00' }) > 0);

  const buf = core.createLocalFeedBuffer(6);
  buf.push({ id: 'local-1', ts: 1000, category: 'client', tag: '同意', title: '已自动点击「允许」', detail: '页面确认卡片自动放行', tone: 'success' });
  buf.push({ id: 'local-2', ts: 3000, category: 'client', tag: '续跑', title: '快速续跑已发送', tone: 'info' });

  const categorized = core.buildCategorizedFeeds({
    summary: {
      sseStatus: { state: 'connected', at: 100 },
      runningTasksDetail: { t3: 1, orca: 2, orcaWatching: 1, jobs: 0, geminiWebRunning: 1, geminiWebQueued: 0 }
    },
    localItems: buf.list(),
    pendingCallbacks: [
      {
        id: 'cb-1',
        createdAt: 5000,
        threadId: 'orca:sess-cb1',
        title: '待投递会话',
        targetChatTitle: '主工作会话',
        targetChatUrl: 'https://gemini.google.com/app/main123'
      }
    ],
    remoteEvents: [
      { eventId: 'ev-1', createdAtMs: 2000, provider: 'orca', status: 'completed', title: '华仔个人助手', summary: '测试通过并推送' },
      { eventId: 'ev-2', createdAtMs: 4000, provider: 't3', status: 'failed', title: '任务单', summary: '构建失败' },
      { eventId: 'ev-1', createdAtMs: 2000, provider: 'orca', status: 'completed', title: '华仔个人助手', summary: '重复项应去重' }
    ],
    limitPerCategory: 6,
    nowMs: 6000
  });

  assert.equal(categorized.client.length, 5, 'client feed should include active Orca/T3/reverse status + 2 local actions');
  assert.equal(categorized.callback.length, 3, 'callback feed should include pending callback + 2 deduped remote callbacks');
  assert.equal(categorized.callback[0].id, 'pending:cb-1');
  assert.equal(categorized.callback[1].id, 'ev-2');
  assert.equal(categorized.callback[2].id, 'ev-1');
  assert.equal(categorized.callback[1].createdAtMs, 4000);
}

// 7. Shadow DOM view module: isolation, CSS vars, user-select, diff skipping, scrollTop preservation, bubble stop, drag blur fallback
{
  const doc = createMockDoc();
  const win = createMockWindow();
  let dragEndedPos = null;
  const view = viewMod.createFloatingPanelView({
    doc,
    win,
    core,
    handlers: {
      onDragEnd: (pos) => { dragEndedPos = pos; }
    }
  });

  assert.ok(view.shadow, 'must attach open Shadow DOM when supported');
  const styleText = view.shadow.children[0].textContent;
  assert.match(styleText, /:host\s*\{[\s\S]*all:\s*initial/, 'Shadow DOM must isolate host styles with all: initial');
  assert.match(styleText, /var\(--t3-btn-hover-bg\)/, 'theme.btnHoverBg must be wired via CSS variable');
  assert.match(styleText, /\.t3-feed-detail[\s\S]*user-select:\s*text/, 'feed details must allow user-select: text');

  const sampleState = {
    visible: true,
    collapsed: false,
    dark: true,
    autoApproveEnabled: true,
    channel: core.describeSseChannelState({ state: 'disconnected', message: 'Token 未配置' }),
    badgeText: '未连接',
    modeLabel: '半自动',
    shortChat: 'abc12345',
    bound: true,
    runningCount: 0,
    geminiWebRunning: 0,
    geminiWebQueued: 0,
    pendingCount: 0,
    streak: 3,
    maxStreak: 2000,
    feedTab: 'all',
    categorized: {
      client: [{ id: 'c1', tag: 'SSE', status: 'DISCONNECTED', time: '12:00:00', title: '本机通道未连接', detail: 'Token 未配置', tone: 'error' }],
      callback: [],
      clientTotal: 1,
      callbackTotal: 0
    }
  };

  const r1 = view.render(sampleState);
  assert.equal(r1.layoutChanged, true);
  assert.equal(r1.feedUpdated, true);
  assert.equal(view.getFeedRenderCount(), 1);
  assert.equal(view.panel.style.vars['--t3-btn-hover-bg'], core.buildPanelTheme(true).btnHoverBg);

  // Verify disconnected channel renders 未连接 + sseStatus.message (never misreports 重连中)
  const channelCard = view.body.children[1].children[0];
  assert.equal(channelCard.children[1].textContent, '未连接 · 半自动');
  assert.equal(channelCard.children[2].textContent, 'Token 未配置');

  // Same state re-render must NOT rebuild feed DOM or trigger layoutChanged
  view.feed.scrollTop = 88;
  const r2 = view.render(sampleState);
  assert.equal(r2.layoutChanged, false);
  assert.equal(r2.feedUpdated, false);
  assert.equal(view.getFeedRenderCount(), 1);
  assert.equal(view.feed.scrollTop, 88);

  // Updated feed preserves scrollTop
  const r3 = view.render({
    ...sampleState,
    categorized: {
      ...sampleState.categorized,
      client: [...sampleState.categorized.client, { id: 'c2', tag: 'T3', status: 'ACTIVE', time: '实时', title: 'T3 线程 1', detail: '运行中', tone: 'info' }],
      clientTotal: 2
    }
  });
  assert.equal(r3.feedUpdated, true);
  assert.equal(view.getFeedRenderCount(), 2);
  assert.equal(view.feed.scrollTop, 88, 'scrollTop must be preserved across feed DOM updates');

  // Collapsed state keeps compact approve button visible in header
  view.render({ ...sampleState, collapsed: true });
  assert.equal(view.headerApproveBtn.style.display, '', 'collapsed header must retain quick approve toggle');

  // Bubble-phase stopPropagation on host prevents leakage to page
  let stopped = false;
  view.host.dispatch('mousedown', { stopPropagation() { stopped = true; } }, false);
  assert.equal(stopped, true, 'host must stop propagation of mousedown in bubble phase');

  // Pointer drag + window.blur safeguard
  view.header.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 920, clientY: 710, preventDefault() {} }, false);
  win.dispatch('pointermove', { pointerId: 1, clientX: 960, clientY: 730 }, true);
  win.dispatch('blur', {}, false);
  assert.ok(dragEndedPos, 'window.blur must cleanly finish active drag and commit position');
  assert.equal(win.listenerCount('pointermove', true), 0, 'drag listeners must be removed after blur');

  view.destroy();
}

// 8. recordRealUserActivity Shadow DOM / own-UI exemption test via VM extraction
{
  const rootDir = path.resolve(__dirname, '..');
  const contentSrc = fs.readFileSync(path.join(rootDir, 'content.js'), 'utf8');

  function extractFn(src, name) {
    const marker = `function ${name}(`;
    const start = src.indexOf(marker);
    assert.ok(start >= 0, `expected ${marker} in content.js`);
    let i = src.indexOf('{', start);
    let depth = 0;
    for (; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`unclosed function ${name}`);
  }

  let activityCount = 0;
  const ctx = {
    BRIDGE_PANEL_ID: 't3-bridge-panel',
    OWN_UI_SELECTOR: '#t3-bridge-panel',
    GEMINI_OWN_UI_IDS: new Set(['t3-bridge-panel']),
    autoContinueProgrammaticSend: false,
    processing: false,
    autoContinueBar: null,
    lastUserHintSentAt: 0,
    now: () => 10000,
    reportSessionHint: () => {},
    recordUserActivity: () => { activityCount += 1; }
  };
  vm.createContext(ctx);
  vm.runInContext([
    extractFn(contentSrc, 'isAutoContinueBar'),
    extractFn(contentSrc, 'isOwnUiNode'),
    extractFn(contentSrc, 'isOwnUiEvent'),
    extractFn(contentSrc, 'recordRealUserActivity')
  ].join('\n;\n'), ctx);

  // Event originating inside Shadow DOM of #t3-bridge-panel must NOT record user activity
  const hostNode = { id: 't3-bridge-panel', nodeType: 1, getAttribute: () => '1', closest: () => null };
  const shadowBtn = { id: '', nodeType: 1, getAttribute: () => null, closest: () => null, getRootNode: () => ({ host: hostNode }) };
  ctx.recordRealUserActivity({
    isTrusted: true,
    target: hostNode,
    composedPath: () => [shadowBtn, { host: hostNode }, hostNode]
  });
  assert.equal(activityCount, 0, 'panel Shadow DOM click must never trigger 20s idle guard');

  // Event on real Gemini page node MUST record user activity
  const pageNode = { id: 'gemini-main', nodeType: 1, getAttribute: () => null, closest: () => null, getRootNode: () => ({}) };
  ctx.recordRealUserActivity({
    isTrusted: true,
    target: pageNode,
    composedPath: () => [pageNode]
  });
  assert.equal(activityCount, 1, 'real page interaction must still record user activity');
}

// 9. Static wiring checks across manifest, bridge-store, background, content, popup, and stray file cleanup
{
  const rootDir = path.resolve(__dirname, '..');
  assert.equal(fs.existsSync(path.join(rootDir, 'r.pipe(process.stdout)).end()')), false, '0-byte stray file must be removed');

  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
  const scripts = manifest.content_scripts[0].js;
  assert.ok(scripts.includes('floating-panel-core.js'), 'manifest must include floating-panel-core.js');
  assert.ok(scripts.includes('floating-panel-view.js'), 'manifest must include floating-panel-view.js');
  assert.ok(scripts.indexOf('floating-panel-core.js') < scripts.indexOf('floating-panel-view.js'), 'core must load before view');
  assert.ok(scripts.indexOf('floating-panel-view.js') < scripts.indexOf('content.js'), 'view must load before content.js');

  const storeSrc = fs.readFileSync(path.join(rootDir, 'bridge-store.js'), 'utf8');
  assert.match(storeSrc, /bridgePanelVisible:\s*true/, 'bridge-store must define bridgePanelVisible default');
  assert.match(storeSrc, /bridgePanelCollapsed:\s*false/, 'bridge-store must define bridgePanelCollapsed default');
  assert.match(storeSrc, /bridgePanelPosition:\s*null/, 'bridge-store must define bridgePanelPosition default');

  const bgSrc = fs.readFileSync(path.join(rootDir, 'background.js'), 'utf8');
  assert.match(bgSrc, /recentEvents/, 'background.js must include recentEvents in bridge status summary');
  assert.match(bgSrc, /floating-panel-view\.js/, 'background.js injectContentScript must include floating-panel-view.js');
  assert.match(bgSrc, /collectBridgeStatusSnapshot/, 'background.js must extract shared snapshot for broadcast');
  assert.match(bgSrc, /Promise\.all\(tabs\.map/, 'broadcastBridgeStatusToGeminiTabs must push to tabs in parallel');
  assert.match(bgSrc, /createdAtMs:\s*parseEventTimestampMs\(ev\)|const createdAtMs = parseEventTimestampMs\(ev\)/, 'background.js must unify createdAtMs with parseEventTimestampMs');

  const contentSrc = fs.readFileSync(path.join(rootDir, 'content.js'), 'utf8');
  assert.match(contentSrc, /const BRIDGE_PANEL_ID = 't3-bridge-panel';/, 'content.js must define BRIDGE_PANEL_ID');
  assert.match(contentSrc, /element\.closest\?\.\(`#\$\{BRIDGE_PANEL_ID\}`\)/, 'swallowOwnUiTrustedEvent must exempt BRIDGE_PANEL_ID so panel buttons & drag work');
  assert.match(contentSrc, /buildCategorizedFeeds/, 'content.js must render categorized client & callback feeds');
  assert.match(contentSrc, /clampPanelPosition/, 'content.js must support clamped drag positioning');
  assert.match(contentSrc, /changes\.bridgePanelPosition/, 'content.js must sync panel position across tabs');
  assert.match(contentSrc, /changes\.mode/, 'onStorageChanged must listen to mode');
  assert.match(contentSrc, /changes\.autoContinueEnabled/, 'onStorageChanged must listen to autoContinueEnabled');
  assert.match(contentSrc, /changes\.autoContinueStreak/, 'onStorageChanged must listen to autoContinueStreak');
  assert.match(contentSrc, /changes\.autoContinueMaxStreak/, 'onStorageChanged must listen to autoContinueMaxStreak');
  assert.match(contentSrc, /changes\.bridgePanelVisible/, 'onStorageChanged must listen to bridgePanelVisible');
  assert.match(contentSrc, /t3-auto-continue-reset'[\s\S]{0,260}renderBridgePanel\(\)/, 't3-auto-continue-reset must trigger renderBridgePanel()');
  assert.match(contentSrc, /function onVisibilityChange[\s\S]{0,260}refreshBridgeStatusFromBackground/, 'visibilitychange must refresh bridge status');
  assert.match(contentSrc, /function onWindowFocus[\s\S]{0,260}refreshBridgeStatusFromBackground/, 'window.focus must refresh bridge status');
  assert.match(contentSrc, /ensureGeminiTaskMode/, 'content.js must switch new reverse-dispatch tabs to Task mode');
  const cleanupIdx = contentSrc.indexOf('window.__t3GeminiBridgeCleanup = () => {');
  const cleanupBlock = contentSrc.slice(cleanupIdx, contentSrc.indexOf('installHistoryHook();', cleanupIdx));
  const resizeRemoveMatches = cleanupBlock.match(/removeEventListener\('resize'/g) || [];
  assert.equal(resizeRemoveMatches.length, 1, 'cleanup must unregister resize listener exactly once');
  assert.match(cleanupBlock, /stopThemeObserver\(\)/, 'cleanup must stop theme observer');
  assert.match(cleanupBlock, /panelRefreshResetTimer/, 'cleanup must clear panelRefreshResetTimer');
  assert.match(cleanupBlock, /persistPanelTimer/, 'cleanup must clear persistPanelTimer');

  const popupHtml = fs.readFileSync(path.join(rootDir, 'popup.html'), 'utf8');
  const popupJs = fs.readFileSync(path.join(rootDir, 'popup.js'), 'utf8');
  assert.match(popupHtml, /id="bridgePanelVisible"/, 'popup.html must provide bridgePanelVisible toggle');
  assert.match(popupHtml, /id="btnResetPanelPosition"/, 'popup.html must provide btnResetPanelPosition button');
  assert.match(popupJs, /bridgePanelVisible/, 'popup.js must wire bridgePanelVisible');
  assert.match(popupJs, /btnResetPanelPosition/, 'popup.js must wire btnResetPanelPosition');
}

console.log('floating-panel tests passed: P0/P1/P2 channel state, real pending fields, full viewport clamp, monotonic seq, Shadow DOM diff & scrollTop, idle-guard isolation, parallel broadcast, popup controls, and cleanup');
