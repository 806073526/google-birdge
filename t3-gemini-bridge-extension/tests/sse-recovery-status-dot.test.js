const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const routeQueue = require('../route-queue.js');
const pending = require('../pending-consumption.js');

const extensionDir = path.resolve(__dirname, '..');
const storeSource = fs.readFileSync(path.join(extensionDir, 'bridge-store.js'), 'utf8');
const offscreenSource = fs.readFileSync(path.join(extensionDir, 'offscreen.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');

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

function loadBridgeStore(initialStorage = {}) {
  const storeData = { ...initialStorage };
  const chromeMock = {
    storage: {
      local: {
        get: async (keys) => {
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) if (k in storeData) out[k] = storeData[k];
            return out;
          }
          if (typeof keys === 'string') {
            return keys in storeData ? { [keys]: storeData[keys] } : {};
          }
          return { ...storeData };
        },
        set: async (patch) => {
          Object.assign(storeData, patch);
        }
      }
    }
  };
  const transformed = storeSource
    .replace(/import\s*\{[\s\S]*?\}\s*from\s*'\.\/route-queue\.js';/, '')
    .replace(/import\s*\{[\s\S]*?\}\s*from\s*'\.\/pending-consumption\.js';/, '')
    .replace(/export\s+const\s+/g, 'const ')
    .replace(/export\s+async\s+function\s+/g, 'async function ')
    .replace(/export\s+function\s+/g, 'function ');
  const exportsObj = {};
  const ctx = { chrome: chromeMock, ...routeQueue, ...pending, exportsObj };
  vm.createContext(ctx);
  vm.runInContext(
    `${transformed}\nObject.assign(exportsObj, { getSseHeartbeatTimeoutMs, computeSseReconnectDelay, isSseHeartbeatTimedOut, parseEventTimestampMs, filterUnconsumedCatchUpEvents, getBridgeState, setBridgeState, getSeenEventIds, markSeenEventsBatch });`,
    ctx
  );
  return { api: exportsObj, storeData };
}

(async () => {
  const { api } = loadBridgeStore({});

  // 1) Exponential backoff reconnect schedule (1s -> 2s -> 4s -> 8s -> 16s -> 30s cap)
  assert.equal(api.computeSseReconnectDelay(0), 1000);
  assert.equal(api.computeSseReconnectDelay(1), 2000);
  assert.equal(api.computeSseReconnectDelay(2), 4000);
  assert.equal(api.computeSseReconnectDelay(3), 8000);
  assert.equal(api.computeSseReconnectDelay(4), 16000);
  assert.equal(api.computeSseReconnectDelay(5), 30000);
  assert.equal(api.computeSseReconnectDelay(10), 30000);

  // 2) Heartbeat timeout detection
  const t0 = 1798300000000;
  assert.equal(api.isSseHeartbeatTimedOut(0, t0), false);
  assert.equal(api.isSseHeartbeatTimedOut(t0 - 30000, t0, 45000), false);
  assert.equal(api.isSseHeartbeatTimedOut(t0 - 46000, t0, 45000), true);

  // 3) Catch-up event filtering (dedupes seen IDs, consumed keys, pending items, local-test, ancient events)
  const disconnectedAt = t0;
  const consumedKeys = pending.addConsumedKeys([], {
    eventId: 'ev-consumed',
    threadId: 'thread-consumed',
    runId: 'run-consumed'
  });
  const pendingCallbacks = [{
    id: 'p-1',
    threadId: 'thread-queued',
    runId: 'run-queued'
  }];
  const recentFromServer = [
    { eventId: 'ev-ancient', threadId: 't-old', runId: 'r-old', createdAtMs: disconnectedAt - 120000 },
    { eventId: 'ev-seen', threadId: 't-seen', runId: 'r-seen', createdAtMs: disconnectedAt + 5000 },
    { eventId: 'ev-consumed', threadId: 'thread-consumed', runId: 'run-consumed', createdAtMs: disconnectedAt + 6000 },
    { eventId: 'ev-queued', threadId: 'thread-queued', runId: 'run-queued', createdAtMs: disconnectedAt + 7000 },
    { eventId: 'ev-local-test', threadId: 'local-test', runId: 'r-test', createdAtMs: disconnectedAt + 8000 },
    { eventId: 'ev-missed-1', threadId: 'orca:bot-1', runId: 'turn-2', createdAtMs: disconnectedAt + 9000 },
    { eventId: 'ev-missed-1', threadId: 'orca:bot-1', runId: 'turn-2', createdAtMs: disconnectedAt + 9000 },
    { eventId: 'ev-grace', threadId: 't-grace', runId: 'r-grace', createdAtMs: disconnectedAt - 20000 }
  ];
  const unconsumed = api.filterUnconsumedCatchUpEvents(recentFromServer, {
    seenEventIds: ['ev-seen'],
    consumedPendingKeys: consumedKeys,
    pendingCallbacks,
    sinceMs: disconnectedAt,
    graceMs: 60000
  });
  assert.deepEqual(
    Array.from(unconsumed, (e) => e.eventId),
    ['ev-missed-1', 'ev-grace'],
    '仅保留断线窗口期内未消费、未入队的真实回调事件，并自动去重'
  );

  // Batch markSeenEventsBatch & bridgeState persistence
  await api.markSeenEventsBatch(['ev-a', 'ev-b', 'ev-a']);
  const seenIds = await api.getSeenEventIds();
  assert.equal(seenIds.includes('ev-a') && seenIds.includes('ev-b'), true);
  assert.equal(seenIds.length, 2);

  await api.setBridgeState({ everConnected: true, disconnectedAt: t0, lastCatchUpAt: t0 + 10000 });
  const st = await api.getBridgeState();
  assert.equal(st.everConnected, true);
  assert.equal(st.disconnectedAt, t0);
  assert.equal(st.lastCatchUpAt, t0 + 10000);

  // 4) Wiring checks in offscreen.js & background.js
  assert.match(offscreenSource, /SSE_HEARTBEAT_TIMEOUT_MS/);
  assert.match(offscreenSource, /startHeartbeatWatchdog/);
  assert.match(offscreenSource, /computeBackoffDelayMs/);
  assert.match(offscreenSource, /source:\s*'sse-ping'/);
  assert.match(offscreenSource, /message\.type === 'reconnect'/);
  assert.match(offscreenSource, /addEventListener\('online'/);
  assert.match(backgroundSource, /pullMissedEvents/);
  assert.match(backgroundSource, /forceSseReconnect/);
  assert.match(backgroundSource, /\/local\/gemini-active-chat/);
  assert.match(backgroundSource, /\/local\/bridge-status/);
  assert.match(backgroundSource, /get-bridge-status-summary/);

  // 5) Minimalist status dot rendering & hover tooltip in content.js
  const listenersByNode = new Map();
  const makeNode = (tag) => {
    const attrs = {};
    const node = {
      tagName: tag.toUpperCase(),
      id: '',
      type: '',
      textContent: '',
      title: '',
      style: {},
      children: [],
      parentElement: null,
      get firstChild() { return node.children[0] || null; },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      appendChild: (child) => {
        child.parentElement = node;
        if (!node.children.includes(child)) node.children.push(child);
        return child;
      },
      insertBefore: (child, ref) => {
        child.parentElement = node;
        const idx = node.children.indexOf(ref);
        if (idx >= 0) node.children.splice(idx, 0, child);
        else node.children.unshift(child);
        return child;
      },
      querySelector: (sel) => {
        if (sel.includes('data-t3-status-core')) {
          return node.children.find((c) => c.getAttribute('data-t3-status-core') === '1') || null;
        }
        return null;
      },
      addEventListener: (evt, fn) => {
        const map = listenersByNode.get(node) || {};
        map[evt] = map[evt] || [];
        map[evt].push(fn);
        listenersByNode.set(node, map);
      },
      emit: (evt) => {
        const list = (listenersByNode.get(node) || {})[evt] || [];
        for (const fn of list) fn({ preventDefault() {}, stopPropagation() {} });
      },
      remove: () => {
        if (node.parentElement) {
          node.parentElement.children = node.parentElement.children.filter((c) => c !== node);
          node.parentElement = null;
        }
      },
      get isConnected() { return Boolean(node.parentElement); }
    };
    return node;
  };

  const rootGroup = makeNode('DIV');
  rootGroup.id = 't3-quick-continue-group';
  const existingQuick = makeNode('BUTTON');
  existingQuick.id = 't3-quick-continue-btn';
  rootGroup.appendChild(existingQuick);

  const findInTree = (node, id) => {
    if (node.id === id) return node;
    for (const c of node.children || []) {
      const hit = findInTree(c, id);
      if (hit) return hit;
    }
    return null;
  };
  let statusMessageCount = 0;
  const dotCtx = {
    URL,
    document: {
      documentElement: { classList: { contains: () => false }, getAttribute: () => null },
      body: { classList: { contains: () => false }, getAttribute: () => null },
      createElement: makeNode,
      getElementById: (id) => findInTree(rootGroup, id),
      querySelectorAll: (sel) => {
        const hit = sel.startsWith('#') ? findInTree(rootGroup, sel.slice(1)) : null;
        return hit ? [hit] : [];
      }
    },
    window: { matchMedia: () => ({ matches: false }) },
    location: { href: 'https://gemini.google.com/app/08894afcab724d23' },
    getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)' }),
    chrome: {
      runtime: {
        sendMessage: async (msg) => {
          if (msg.type === 'get-bridge-status-summary') {
            statusMessageCount += 1;
            return {
              ok: true,
              summary: {
                sseStatus: { state: 'connected', message: '已连接' },
                bound: true,
                currentChatId: '08894afcab724d23',
                pendingCount: 1,
                runningTasksCount: 2
              }
            };
          }
          return { ok: true };
        }
      }
    }
  };
  const dotFns = [
    'isDarkTheme',
    'normalizeTargetChatUrl',
    'extractCurrentChatIdFromUrl',
    'formatBridgeStatusView',
    'applyBridgeStatusTheme',
    'renderBridgeStatusDot',
    'refreshBridgeStatusFromBackground',
    'ensureBridgeStatusDot',
    'removeBridgeStatusDot'
  ];
  const dotCode = [
    "const BRIDGE_STATUS_WRAP_ID = 't3-bridge-status-wrap';",
    "const BRIDGE_STATUS_DOT_ID = 't3-bridge-status-dot';",
    "const BRIDGE_STATUS_TOOLTIP_ID = 't3-bridge-status-tooltip';",
    'const pendingConsumption = null;',
    'const routeQueue = null;',
    'let boundTabConfirmed = false;',
    'let pendingCallbacks = [];',
    'let bridgeStatusWrap = null;',
    'let bridgeStatusDot = null;',
    'let bridgeStatusTooltip = null;',
    'let bridgeStatusSummary = { sseStatus: { state: "reconnecting", message: "重连中" }, bound: false, currentChatId: "", pendingCount: 0, runningTasksCount: 0 };',
    ...dotFns.map((name) => extractFunction(contentSource, name))
  ].join('\n;\n');
  vm.createContext(dotCtx);
  vm.runInContext(dotCode, dotCtx);

  const dotBtn = dotCtx.ensureBridgeStatusDot(rootGroup);
  assert.ok(dotBtn, '应在悬浮按钮组旁挂载状态圆点');
  assert.equal(rootGroup.children[0].id, 't3-bridge-status-wrap');
  const tooltip = findInTree(rootGroup, 't3-bridge-status-tooltip');
  assert.ok(tooltip);
  assert.equal(tooltip.style.display, 'none', '未 hover 时隐藏提示气泡');
  assert.match(tooltip.textContent, /SSE：重连中/);
  assert.match(tooltip.textContent, /08894afcab724d23/);
  assert.equal(dotBtn.style.background, 'rgba(255, 255, 255, 0.94)', '浅色主题下应使用浅色样式');

  // Hover displays tooltip and refreshes status from background -> turns green & shows running tasks
  dotBtn.emit('mouseenter');
  assert.equal(tooltip.style.display, 'block', 'hover 时显示提示气泡');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(statusMessageCount, 1);
  assert.match(tooltip.textContent, /SSE：已连接/);
  assert.match(tooltip.textContent, /已绑定/);
  assert.match(tooltip.textContent, /2 运行中/);
  assert.match(tooltip.textContent, /待回调 1/);
  const coreDot = dotBtn.querySelector('[data-t3-status-core="1"]');
  assert.equal(coreDot.style.background, '#22c55e');

  dotBtn.emit('mouseleave');
  assert.equal(tooltip.style.display, 'none', '移出后隐藏提示气泡');

  dotCtx.removeBridgeStatusDot();
  assert.equal(findInTree(rootGroup, 't3-bridge-status-wrap'), null);

  console.log('sse-recovery & status-dot tests passed: exponential backoff, heartbeat timeout, catch-up dedupe, active-chat sync wiring, minimalist status dot + theme + hover tooltip');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
