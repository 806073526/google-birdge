import {
  bumpAutoContinueStreak,
  buildCallbackText,
  claimPendingCallbackRecord,
  cleanupLocalTestPendingRecords,
  consumePendingCallbackRecord,
  deletePendingCallbackRecord,
  filterUnconsumedCatchUpEvents,
  finalizeStalePendingClaimsRecord,
  getAutoContinueState,
  getBridgeState,
  getConsumedPendingKeys,
  getGeminiWorkerTabId,
  getPendingCallbacks,
  getRecentEvents,
  getSeenEventIds,
  getSeenGeminiTaskIds,
  getSettings,
  getSseHeartbeatTimeoutMs,
  getThreadCounts,
  getThreadRoutes,
  isPendingCallbackConsumed,
  isSseHeartbeatTimedOut,
  markSeenEvent,
  markSeenEventsBatch,
  markSeenGeminiTaskId,
  mergeRecentEvents,
  parseEventTimestampMs,
  recordAutoContinueResult,
  recordThreadRoute,
  releasePendingCallbackClaim,
  resetAutoContinueStreak,
  setBridgeState,
  setGeminiWorkerTabId,
  setPendingCallbackCooldown,
  setThreadCount,
  markPendingCallbackConsumed,
  savePendingCallbacks,
  upsertPendingCallbackRecord
} from './bridge-store.js';
import {
  cleanTabTitle,
  extractChatId,
  findNextReadyPending,
  INTERRUPT_COOLDOWN_MS,
  isIdleAllowed,
  matchesTargetChat,
  normalizeChatUrl,
  normalizeBusyGuardSettings,
  resolveTargetChat,
  selectTargetGeminiTab
} from './route-queue.js';
import {
  PATROL_ALARM_NAME,
  ensurePatrolAlarmFromStorage,
  handlePatrolAlarm
} from './patrol-alarm.js';
import {
  applyMentionPrefix,
  isTargetChatMatch,
  normalizeToolName,
  samePendingIdentity
} from './pending-consumption.js';
import {
  GEMINI_APP_URL,
  extractAckChatInfo,
  filterUnseenDispatchedTasks,
  isGeminiLoginRedirectUrl,
  selectGeminiWorkerTabAction
} from './reverse-dispatch.js';

const OFFSCREEN_URL = 'offscreen.html';
const DELIVERY_KEY = 'lastDelivery';
const PATROL_STATUS_KEY = 'patrolStatus';
const DEBUG_LOGS_KEY = 'bridgeDebugLogs';
const LAST_FILL_DIAG_KEY = 'lastFillDiag';
const FILL_DIAG_HISTORY_KEY = 'fillDiagHistory';
const LEGACY_PDRAFT_KEY = 't3ProgrammaticDraftV1';
const REINJECT_SESSION_KEY = 't3BridgeSessionReinjectedTabId';
const REINJECTED_TABS_KEY = 't3BridgeSessionReinjectedTabs';
const PATROL_INTERVAL_MS = 10000;
const SWITCH_COUNTDOWN_MS = 5000;
const TASK_TIMEOUT_MS = 75000;
const PATROL_STALE_MS = 60000;

let sseStatus = { state: 'disconnected', message: '未连接', at: 0 };
let pendingProcess = Promise.resolve();
let lastDelivery = { ok: null, at: 0, action: '', reason: '', eventId: '' };
let patrolTimer = null;
let patrolTimerInterval = 0;
let activeSwitchId = '';
let patrolRunning = false;
let patrolStartedAt = 0;
let inFlightDeliveries = new Set();
let lastHeartbeatAt = 0;
let lastServerHeartbeatAt = 0;
let lastSessionHintAt = 0;
let lastActiveChatSyncedKey = '';
let lastActiveChatSyncedAt = 0;
let serverRunningTasks = {
  total: 0,
  t3: 0,
  orca: 0,
  orcaWatching: 0,
  jobs: 0,
  geminiWebRunning: 0,
  geminiWebQueued: 0
};
const localDispatchedTasks = new Map();
const inFlightGeminiTaskIds = new Set();
const activeGeminiWorkerTasks = new Map();
const pendingContinueGeminiTasks = new Map();
let recentDebugLogs = [];
let debugPushTimer = null;
let deliveringLock = Promise.resolve();
let deliveringLockActive = false;
let deliveringLockLabel = '';
let deliveringLockAcquiredAt = 0;
const pendingNewChatSubmitsByTab = new Map();
const lastKnownUrlByTab = new Map();

function withDeliveringLock(label, fn) {
  let release;
  const state = globalThis.__t3DeliveringLockState || (globalThis.__t3DeliveringLockState = {
    queue: Promise.resolve(),
    active: false,
    label: '',
    acquiredAt: 0
  });
  const prev = state.queue;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  state.queue = prev.catch(() => {}).then(() => gate);
  return prev.catch(() => {}).then(async () => {
    state.active = true;
    state.label = String(label || '');
    state.acquiredAt = Date.now();
    deliveringLockActive = true;
    deliveringLockLabel = state.label;
    deliveringLockAcquiredAt = state.acquiredAt;
    let lockTimer = null;
    try {
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => {
          lockTimer = setTimeout(() => reject(new Error('delivering-lock-timeout')), TASK_TIMEOUT_MS);
        })
      ]);
    } finally {
      if (lockTimer) clearTimeout(lockTimer);
      state.active = false;
      state.label = '';
      state.acquiredAt = 0;
      deliveringLockActive = false;
      deliveringLockLabel = '';
      deliveringLockAcquiredAt = 0;
      release();
    }
  });
}

function enqueueTask(task) {
  // Never let one hung Chrome message block the whole serial queue forever.
  pendingProcess = pendingProcess
    .then(() => Promise.race([
      Promise.resolve().then(task),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('background-task-timeout')), TASK_TIMEOUT_MS);
      })
    ]))
    .catch(() => {});
  return pendingProcess;
}

function isGeminiUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    return parsed.protocol === 'https:' && parsed.hostname === 'gemini.google.com';
  } catch {
    return false;
  }
}

function urlsReferToSameGeminiTab(boundUrl, tabUrl) {
  if (!isGeminiUrl(boundUrl) || !isGeminiUrl(tabUrl)) return false;
  try {
    const a = new URL(boundUrl);
    const b = new URL(tabUrl);
    if (a.hostname !== b.hostname) return false;
    const cleanPath = (p) => p.replace(/\/+$/, '') || '/';
    const aPath = cleanPath(a.pathname);
    const bPath = cleanPath(b.pathname);
    if (aPath !== '/' && (aPath === bPath || bPath.startsWith(`${aPath}/`))) return true;
    return cleanPath(a.pathname + a.search + a.hash) === cleanPath(b.pathname + b.search + b.hash);
  } catch {
    return false;
  }
}

async function resolveBoundGeminiTab() {
  let settings;
  try {
    settings = await getSettings();
  } catch {
    return { tab: null, settings: null, reason: '无法读取扩展设置' };
  }
  const boundId = Number(settings.boundTabId) || null;
  if (boundId) {
    try {
      const tab = await chrome.tabs.get(boundId);
      if (tab?.id !== undefined && isGeminiUrl(tab.url)) {
        return { tab, settings, reason: '' };
      }
    } catch {
      // Tab may be closed or Chrome restarted with new tab ids.
    }
  }
  if (isGeminiUrl(settings.boundTabUrl)) {
    try {
      const tabs = await chrome.tabs.query({});
      const matched = tabs.find((tab) => (
        tab?.id !== undefined && isGeminiUrl(tab.url) && (
          urlsReferToSameGeminiTab(settings.boundTabUrl, tab.url)
          || String(tab.url || '').replace(/\/+$/, '') === String(settings.boundTabUrl || '').replace(/\/+$/, '')
        )
      ));
      if (matched?.id !== undefined) {
        // boundTabUrl is owned by the explicit "bind current Gemini tab" action.
        // Only the tab id may be re-attached when Chrome assigns a new id.
        if (Number(settings.boundTabId) !== Number(matched.id)) {
          await chrome.storage.local.set({ boundTabId: matched.id });
          settings = { ...settings, boundTabId: matched.id };
        }
        return { tab: matched, settings, reason: '' };
      }
    } catch {
      // tabs.query can be unavailable during extension startup; caller retries.
    }
  }
  if (boundId || settings.boundTabUrl) {
    return { tab: null, settings, reason: '绑定的 Gemini 标签页未找到或已关闭' };
  }
  return { tab: null, settings, reason: '未绑定 Gemini 标签页' };
}

async function appendDebugLog(event, detail = {}) {
  const entry = {
    at: Date.now(),
    iso: new Date().toISOString(),
    event: String(event || ''),
    ...detail
  };
  recentDebugLogs = [...recentDebugLogs, entry].slice(-40);
  try {
    console.info('[T3Bridge][bg]', entry.event, JSON.stringify(detail));
  } catch {}
  try {
    const stored = await chrome.storage.local.get(DEBUG_LOGS_KEY);
    const prev = Array.isArray(stored?.[DEBUG_LOGS_KEY]) ? stored[DEBUG_LOGS_KEY] : [];
    const next = [...prev, entry].slice(-40);
    recentDebugLogs = next;
    await chrome.storage.local.set({ [DEBUG_LOGS_KEY]: next });
  } catch {
    // Debug logs must never break delivery.
  }
  return entry;
}

async function collectDebugStateSnapshot({ includeLiveTab = false } = {}) {
  const [settings, counts, autoContinue, extra, resolved, pendingCallbacks] = await Promise.all([
    getSettings(),
    getThreadCounts(),
    getAutoContinueState(),
    chrome.storage.local.get([
      DELIVERY_KEY,
      'pendingEventQueue',
      'consumedPendingKeys',
      PATROL_STATUS_KEY,
      LAST_FILL_DIAG_KEY,
      FILL_DIAG_HISTORY_KEY,
      DEBUG_LOGS_KEY
    ]),
    resolveBoundGeminiTab(),
    getPendingCallbacks()
  ]);
  let liveTabStatus = null;
  if (includeLiveTab && resolved.tab?.id) {
    try {
      liveTabStatus = await sendTabMessageWithTimeout(
        resolved.tab.id,
        { type: 't3-gemini-status', includeDom: true },
        1800
      );
    } catch (err) {
      liveTabStatus = { ok: false, error: err?.message || '页面脚本未响应' };
    }
  }
  const effectiveSettings = resolved?.settings ? { ...settings, ...resolved.settings } : settings;
  return {
    reportedAt: new Date().toISOString(),
    reportedAtMs: Date.now(),
    extensionVersion: chrome.runtime.getManifest?.()?.version || '',
    sseStatus,
    boundTab: {
      boundTabId: resolved.tab?.id ?? effectiveSettings.boundTabId ?? null,
      boundTabUrl: effectiveSettings.boundTabUrl || '',
      liveTabId: resolved.tab?.id ?? null,
      liveTabUrl: resolved.tab?.url || '',
      mode: effectiveSettings.mode || 'semi',
      maxAutoPerThread: Number(effectiveSettings.maxAutoPerThread) || 5,
      autoContinueEnabled: effectiveSettings.autoContinueEnabled !== false,
      autoContinueMaxStreak: Math.min(2000, Math.max(1, Number(effectiveSettings.autoContinueMaxStreak) || 2000)),
      autoApproveEnabled: effectiveSettings.autoApproveEnabled !== false,
      autoMentionEnabled: effectiveSettings.autoMentionEnabled !== false,
      autoMentionToolName: effectiveSettings.autoMentionToolName || ''
    },
    liveTabStatus: liveTabStatus ? {
      ok: Boolean(liveTabStatus.ok),
      url: liveTabStatus.url || '',
      busy: Boolean(liveTabStatus.busy),
      queued: Number(liveTabStatus.queued) || 0,
      generating: Boolean(liveTabStatus.generating),
      inputLen: Number(liveTabStatus.inputLen) || 0,
      hasDraft: Boolean(liveTabStatus.hasDraft),
      inputClass: liveTabStatus.inputClass || '',
      inputMatchCount: Number(liveTabStatus.inputMatchCount) || 0,
      inputInnerLen: Number(liveTabStatus.inputInnerLen) || 0,
      inputTextContentLen: Number(liveTabStatus.inputTextContentLen) || 0,
      inputHead: liveTabStatus.inputHead || '',
      inputTail: liveTabStatus.inputTail || '',
      latestAssistantText: liveTabStatus.latestAssistantText || '',
      assistantNodes: Number(liveTabStatus.assistantNodes) || 0,
      rulesLoaded: Boolean(liveTabStatus.rulesLoaded),
      assistantDom: liveTabStatus.assistantDom || null,
      bootCount: Number(liveTabStatus.bootCount) || 0,
      error: liveTabStatus.error || ''
    } : null,
    autoContinueStreak: autoContinue.streak,
    autoContinueLast: autoContinue.last,
    counts,
    pendingCount: pendingCallbacks.length,
    pendingCallbacks: pendingCallbacks.map((item) => ({
      id: item.id,
      threadId: item.threadId,
      runId: item.runId || null,
      title: item.title || '',
      targetChatUrl: item.targetChatUrl || '',
      targetChatId: item.targetChatId || '',
      blockedReason: item.blockedReason || '',
      createdAt: item.createdAt || 0,
      cooldownUntil: item.cooldownUntil || 0,
      inFlightAt: item.inFlightAt || 0
    })),
    pendingQueueCount: Array.isArray(extra.pendingEventQueue) ? extra.pendingEventQueue.length : 0,
    consumedPendingCount: Array.isArray(extra.consumedPendingKeys) ? extra.consumedPendingKeys.length : 0,
    lastDelivery: extra[DELIVERY_KEY] || lastDelivery,
    deliveringLock: {
      active: deliveringLockActive,
      label: deliveringLockLabel,
      heldMs: deliveringLockActive && deliveringLockAcquiredAt ? Math.max(0, Date.now() - deliveringLockAcquiredAt) : 0
    },
    patrolStatus: extra[PATROL_STATUS_KEY] || null,
    patrolRunning,
    lastFillDiag: extra[LAST_FILL_DIAG_KEY] || null,
    fillDiagHistory: Array.isArray(extra[FILL_DIAG_HISTORY_KEY]) ? extra[FILL_DIAG_HISTORY_KEY].slice(-10) : [],
    recentDebugLogs: Array.isArray(extra[DEBUG_LOGS_KEY]) ? extra[DEBUG_LOGS_KEY].slice(-20) : recentDebugLogs.slice(-20)
  };
}

async function pushDebugStateToServer({ force = false, includeLiveTab = false } = {}) {
  if (!force) {
    if (debugPushTimer) return;
    debugPushTimer = setTimeout(() => {
      debugPushTimer = null;
      pushDebugStateToServer({ force: true, includeLiveTab }).catch(() => {});
    }, 120);
    return;
  }
  try {
    const settings = await getSettings();
    if (!settings.localEventToken) return;
    const base = String(settings.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
    const snapshot = await collectDebugStateSnapshot({ includeLiveTab });
    await fetch(`${base}/local/t3-events/debug-state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'X-Local-Token': settings.localEventToken
      },
      body: JSON.stringify(snapshot),
      cache: 'no-store'
    });
  } catch {
    // Debug state push is best-effort observability.
  }
}

async function recordDelivery(delivery) {
  lastDelivery = { ...delivery, at: Date.now() };
  try {
    await chrome.storage.local.set({ [DELIVERY_KEY]: lastDelivery });
  } catch {
    // ignore storage errors
  }
  appendDebugLog('delivery', {
    ok: lastDelivery.ok,
    action: lastDelivery.action || '',
    reason: lastDelivery.reason || '',
    eventId: lastDelivery.eventId || '',
    threadId: lastDelivery.threadId || ''
  }).catch(() => {});
  pushDebugStateToServer().catch(() => {});
  return lastDelivery;
}

async function setPatrolStatus(patch = {}) {
  let previous = {};
  try {
    const stored = await chrome.storage.local.get(PATROL_STATUS_KEY);
    if (stored && stored[PATROL_STATUS_KEY] && typeof stored[PATROL_STATUS_KEY] === 'object') {
      previous = stored[PATROL_STATUS_KEY];
    }
  } catch {
    // Fall back to defaults if existing status cannot be read.
  }
  const next = {
    phase: 'idle',
    pendingId: '',
    targetChatTitle: '',
    busyReason: '',
    nextPatrolAt: 0,
    countdownDeadline: 0,
    lastTargetTitle: '',
    lastPatrolAt: lastHeartbeatAt || 0,
    ...previous,
    ...patch,
    updatedAt: Date.now()
  };
  if (next.phase === 'sent') {
    next.lastTargetTitle = next.targetChatTitle || next.lastTargetTitle || '';
    next.targetChatTitle = '';
    next.busyReason = '';
    next.countdownDeadline = 0;
  }
  if (next.phase === 'failed' && !next.busyReason) next.busyReason = '未知原因';
  try {
    await chrome.storage.local.set({ [PATROL_STATUS_KEY]: next });
  } catch {
    // Patrol status is diagnostic only and must never break delivery.
  }
  return next;
}

function nextPatrolAtFromNow(intervalMs = PATROL_INTERVAL_MS) {
  const safeInterval = Math.max(5000, Math.min(15000, Number(intervalMs) || PATROL_INTERVAL_MS));
  return Date.now() + safeInterval;
}

function sendTabMessageWithTimeout(tabId, message, timeoutMs = 8000) {
  let timer = null;
  return Promise.race([
    chrome.tabs.sendMessage(tabId, message),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('页面脚本响应超时')), Math.max(500, Number(timeoutMs) || 8000));
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function injectContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['route-queue-core.js', 'pending-consumption-core.js', 'auto-continue-rules.js', 'mention-prefix.js', 'content-observer.js', 'auto-approve-core.js', 'floating-panel-core.js', 'floating-panel-view.js', 'content.js']
    });
    return true;
  } catch {
    return false;
  }
}

async function isTabLiveContentReady(tabId) {
  try {
    const status = await sendTabMessageWithTimeout(tabId, { type: 't3-gemini-status' }, 800);
    return Boolean(status?.ok && status.rulesLoaded !== false);
  } catch {
    return false;
  }
}

async function queryAllGeminiTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    return (Array.isArray(tabs) ? tabs : []).filter((tab) => tab?.id !== undefined && isGeminiUrl(tab.url));
  } catch {
    return [];
  }
}

async function isTabFocusedActive(tab) {
  if (!tab?.active) return false;
  if (!chrome.windows?.get || tab.windowId === undefined) return true;
  try {
    const win = await chrome.windows.get(tab.windowId);
    return win?.focused !== false;
  } catch {
    return true;
  }
}

async function reportAllGeminiSessionHints(reason = 'scan') {
  try {
    const [tabs, resolved] = await Promise.all([
      queryAllGeminiTabs(),
      resolveBoundGeminiTab()
    ]);
    if (tabs.length === 0) return 0;
    const boundTabId = Number(resolved.tab?.id) || null;
    let focusedWindowId = null;
    try {
      const lastWin = await chrome.windows?.getLastFocused?.();
      if (lastWin?.focused !== false && lastWin?.id !== undefined) focusedWindowId = lastWin.id;
    } catch {}
    const withChat = tabs.filter((tab) => Boolean(extractChatId(tab.url)));
    if (withChat.length === 0) return 0;
    const activeFocused = withChat.find((tab) => (
      tab.active === true && (focusedWindowId === null || tab.windowId === focusedWindowId)
    )) || withChat.find((tab) => tab.active === true) || null;

    // Report background Gemini tabs first, then the active/bound tab last so
    // server dispatchContext resolves to the foreground active chat.
    const ordered = withChat.filter((tab) => !activeFocused || Number(tab.id) !== Number(activeFocused.id));
    if (activeFocused) ordered.push(activeFocused);
    for (const tab of ordered) {
      const isForeground = Boolean(activeFocused && Number(tab.id) === Number(activeFocused.id));
      const cleanTitle = cleanTabTitle(tab.title || '');
      await pushSessionHintToServer(tab.url, cleanTitle, {
        tabId: tab.id,
        active: isForeground,
        isBound: Boolean(boundTabId && Number(tab.id) === boundTabId),
        source: `sw-${reason}`
      });
    }
    return withChat.length;
  } catch {
    return 0;
  }
}

async function reinjectAllGeminiTabs({ force = false } = {}) {
  try {
    const tabs = await queryAllGeminiTabs();
    if (tabs.length === 0) return false;
    let sessionMap = {};
    if (!force) {
      try {
        const stored = await chrome.storage.session.get(REINJECTED_TABS_KEY);
        if (stored?.[REINJECTED_TABS_KEY] && typeof stored[REINJECTED_TABS_KEY] === 'object') {
          sessionMap = { ...stored[REINJECTED_TABS_KEY] };
        }
      } catch {}
    }
    let anyInjected = false;
    for (const tab of tabs) {
      const key = String(tab.id);
      if (!force && sessionMap[key]) {
        const alive = await isTabLiveContentReady(tab.id);
        if (alive) continue;
      }
      const ok = await injectContentScript(tab.id);
      if (ok) {
        anyInjected = true;
        sessionMap[key] = Date.now();
      }
    }
    try {
      const firstId = tabs[0]?.id ?? null;
      await chrome.storage.session.set({
        [REINJECTED_TABS_KEY]: sessionMap,
        ...(firstId ? { [REINJECT_SESSION_KEY]: firstId } : {})
      });
    } catch {}
    return anyInjected || tabs.length > 0;
  } catch {
    return false;
  }
}

async function reinjectIntoBoundTab(force = false) {
  return reinjectAllGeminiTabs({ force });
}

async function reloadExtension(payload = {}) {
  try {
    await recordDelivery({
      ok: true,
      action: 'reload-extension',
      reason: `收到热重载指令（${payload?.reason || 'local-dev-mcp'}）`,
      eventId: ''
    });
  } catch {}
  try {
    await chrome.storage.session.remove([REINJECT_SESSION_KEY, REINJECTED_TABS_KEY]);
  } catch {}
  setTimeout(() => {
    try {
      chrome.runtime.reload();
    } catch {
      // ignore
    }
  }, 80);
}

async function cleanupLocalTestOnBootstrap() {
  try {
    await chrome.storage.local.remove(LEGACY_PDRAFT_KEY).catch(() => {});
    const finalized = await finalizeStalePendingClaimsRecord();
    if (finalized.discarded.length > 0) {
      await recordDelivery({
        ok: true,
        action: 'discarded-stale-inflight',
        reason: `检测到 ${finalized.discarded.length} 条上次发送中断的待回调，已标记消费且绝不重发`,
        eventId: '',
        threadId: ''
      });
    }
    const { pendingCallbacks, removed } = await cleanupLocalTestPendingRecords();
    if (removed > 0) {
      await refreshPendingIndicators(pendingCallbacks);
      await recordDelivery({
        ok: true,
        action: 'cleanup-local-test',
        reason: `已清理 ${removed} 条残留 local-test 待回调队列项`,
        eventId: '',
        threadId: 'local-test'
      });
    }
    const stored = await chrome.storage.local.get('pendingEventQueue');
    const pageQueue = Array.isArray(stored.pendingEventQueue) ? stored.pendingEventQueue : [];
    const filtered = pageQueue.filter((entry) => String(entry?.event?.threadId || entry?.threadId || '') !== 'local-test');
    if (filtered.length !== pageQueue.length) {
      await chrome.storage.local.set({ pendingEventQueue: filtered });
    }
  } catch {
    // Cleanup is best effort and must not block bootstrap.
  }
}

async function ensureOffscreen() {
  const hasDocument = await chrome.offscreen.hasDocument?.();
  if (hasDocument) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['WORKERS'],
      justification: 'Keep a loopback SSE connection alive for local T3 event delivery.'
    });
  } catch (err) {
    if (!String(err?.message || '').includes('single offscreen')) throw err;
  }
}

async function configureOffscreen() {
  const settings = await getSettings();
  await ensureOffscreen();
  const config = {
    serverUrl: settings.serverUrl,
    localEventToken: settings.localEventToken
  };
  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'config', config });
  } catch {
    await chrome.offscreen.closeDocument().catch(() => {});
    await ensureOffscreen();
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'config', config });
  }
}

async function fetchRecentEvents({ sinceMs = 0, afterEventId = '' } = {}) {
  const settings = await getSettings();
  if (!settings.localEventToken) return [];
  const base = String(settings.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
  const params = new URLSearchParams();
  if (Number(sinceMs) > 0) params.set('since', String(Math.floor(Number(sinceMs))));
  if (afterEventId) params.set('afterEventId', String(afterEventId));
  const qs = params.toString();
  const response = await fetch(`${base}/local/t3-events/recent${qs ? `?${qs}` : ''}`, {
    method: 'GET',
    headers: { 'X-Local-Token': settings.localEventToken },
    cache: 'no-store'
  });
  if (!response.ok) throw new Error(`recent HTTP ${response.status}`);
  const data = await response.json();
  if (data?.runningTasks && typeof data.runningTasks === 'object') {
    serverRunningTasks = {
      total: Number(data.runningTasks.total) || 0,
      t3: Number(data.runningTasks.t3) || 0,
      orca: Number(data.runningTasks.orca) || 0,
      orcaWatching: Number(data.runningTasks.orcaWatching) || 0,
      jobs: Number(data.runningTasks.jobs) || 0,
      geminiWebRunning: Number(data.runningTasks.geminiWebRunning) || 0,
      geminiWebQueued: Number(data.runningTasks.geminiWebQueued) || 0
    };
  }
  const events = Array.isArray(data.events) ? data.events : [];
  await mergeRecentEvents(events);
  return events;
}

async function fetchServerBridgeStatus() {
  try {
    const settings = await getSettings();
    if (!settings.localEventToken) return null;
    const base = String(settings.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
    const response = await fetch(`${base}/local/bridge-status`, {
      method: 'GET',
      headers: { 'X-Local-Token': settings.localEventToken },
      cache: 'no-store'
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (data?.runningTasks && typeof data.runningTasks === 'object') {
      serverRunningTasks = {
        total: Number(data.runningTasks.total) || 0,
        t3: Number(data.runningTasks.t3) || 0,
        orca: Number(data.runningTasks.orca) || 0,
        orcaWatching: Number(data.runningTasks.orcaWatching) || 0,
        jobs: Number(data.runningTasks.jobs) || 0,
        geminiWebRunning: Number(data.runningTasks.geminiWebRunning ?? data.geminiTasks?.active) || 0,
        geminiWebQueued: Number(data.runningTasks.geminiWebQueued ?? data.geminiTasks?.queued) || 0
      };
    }
    return data;
  } catch {
    return null;
  }
}

async function forceSseReconnect(reason = 'heartbeat-timeout') {
  const nowMs = Date.now();
  const bridge = await getBridgeState().catch(() => ({ disconnectedAt: 0 }));
  await setBridgeState({
    disconnectedAt: bridge.disconnectedAt > 0 ? bridge.disconnectedAt : nowMs
  }).catch(() => {});
  sseStatus = {
    state: 'reconnecting',
    message: reason === 'heartbeat-timeout' ? 'SSE 心跳超时，正在自动重连…' : 'SSE 正在重连…',
    at: nowMs,
    reason
  };
  broadcastBridgeStatusToGeminiTabs().catch(() => {});
  try {
    await ensureOffscreen();
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'reconnect', reason });
  } catch {
    await configureOffscreen().catch(() => {});
  }
}

function pruneLocalDispatchedTasks(nowMs = Date.now()) {
  const maxAgeMs = 30 * 60 * 1000;
  for (const [key, startedAt] of localDispatchedTasks.entries()) {
    if (nowMs - startedAt > maxAgeMs) localDispatchedTasks.delete(key);
  }
}

async function collectBridgeStatusSnapshot() {
  pruneLocalDispatchedTasks();
  const [resolved, pendingList, autoContinue, recentEventsRaw] = await Promise.all([
    resolveBoundGeminiTab(),
    getPendingCallbacks(),
    getAutoContinueState().catch(() => ({ streak: 0, last: null })),
    getRecentEvents().catch(() => [])
  ]);
  const pendingCount = Array.isArray(pendingList) ? pendingList.length : 0;
  const serverTotal = Number(serverRunningTasks.total) || 0;
  const localTotal = localDispatchedTasks.size;
  const geminiWebRunning = Math.max(
    Number(serverRunningTasks.geminiWebRunning) || 0,
    activeGeminiWorkerTasks.size
  );
  const geminiWebQueued = Number(serverRunningTasks.geminiWebQueued) || 0;
  const runningTasksCount = Math.max(serverTotal, localTotal + activeGeminiWorkerTasks.size);
  const recentEvents = Array.isArray(recentEventsRaw)
    ? recentEventsRaw.slice(0, 8).map((ev) => {
        const createdAtMs = parseEventTimestampMs(ev);
        return {
          eventId: ev?.eventId || '',
          time: ev?.time || '',
          createdAtMs,
          at: createdAtMs || Number(ev?.at || ev?.timestamp || 0) || 0,
          provider: ev?.provider || ev?.source || '',
          status: ev?.status || '',
          threadId: ev?.threadId || '',
          sessionId: ev?.sessionId || '',
          title: ev?.title || ev?.threadTitle || '',
          summary: ev?.summary || ev?.message || ''
        };
      })
    : [];
  return {
    resolved,
    pendingCount,
    autoContinue,
    runningTasksCount,
    geminiWebRunning,
    geminiWebQueued,
    recentEvents
  };
}

function buildBridgeStatusSummaryFromSnapshot(snapshot, tabId, tabUrl = '') {
  const {
    resolved,
    pendingCount,
    autoContinue,
    runningTasksCount,
    geminiWebRunning,
    geminiWebQueued,
    recentEvents
  } = snapshot;
  const liveUrl = tabUrl || (tabId && Number(resolved.tab?.id) === Number(tabId) ? (resolved.tab?.url || '') : '');
  const currentChatId = extractChatId(liveUrl || '');
  const bound = Boolean(resolved.tab?.id && tabId !== undefined && tabId !== null && Number(resolved.tab.id) === Number(tabId));
  return {
    sseStatus: {
      state: sseStatus?.state || 'disconnected',
      message: sseStatus?.message || '未连接',
      at: Number(sseStatus?.at) || 0
    },
    bound,
    boundTabId: resolved.tab?.id ?? null,
    boundTabUrl: resolved.settings?.boundTabUrl || '',
    currentChatId,
    mode: resolved.settings?.mode || 'semi',
    autoContinueEnabled: resolved.settings?.autoContinueEnabled !== false,
    autoContinueStreak: Number(autoContinue?.streak) || 0,
    autoContinueMaxStreak: Math.min(2000, Math.max(1, Number(resolved.settings?.autoContinueMaxStreak) || 2000)),
    autoApproveEnabled: resolved.settings?.autoApproveEnabled !== false,
    bridgePanelVisible: resolved.settings?.bridgePanelVisible !== false,
    bridgePanelCollapsed: resolved.settings?.bridgePanelCollapsed === true,
    pendingCount,
    runningTasksCount,
    geminiWebRunning,
    geminiWebQueued,
    recentEvents,
    runningTasksDetail: {
      t3: Number(serverRunningTasks.t3) || 0,
      orca: Number(serverRunningTasks.orca) || 0,
      orcaWatching: Number(serverRunningTasks.orcaWatching) || 0,
      jobs: Number(serverRunningTasks.jobs) || 0,
      geminiWebRunning,
      geminiWebQueued,
      pending: pendingCount
    }
  };
}

async function buildBridgeStatusSummaryForTab(tabId, tabUrl = '', preloadedSnapshot = null) {
  const snapshot = preloadedSnapshot || await collectBridgeStatusSnapshot();
  return buildBridgeStatusSummaryFromSnapshot(snapshot, tabId, tabUrl);
}

async function broadcastBridgeStatusToGeminiTabs() {
  try {
    const tabs = await queryAllGeminiTabs();
    if (tabs.length === 0) return;
    const snapshot = await collectBridgeStatusSnapshot();
    await Promise.all(tabs.map((tab) => {
      const summary = buildBridgeStatusSummaryFromSnapshot(snapshot, tab.id, tab.url || '');
      return chrome.tabs.sendMessage(tab.id, {
        type: 't3-bridge-status-update',
        summary
      }).catch(() => {});
    }));
  } catch {
    // Best-effort UI sync.
  }
}

async function pushActiveGeminiChatToServer({ url = '', chatId = '', title = '', tabId = null, force = false } = {}) {
  try {
    const settings = await getSettings();
    if (!settings.localEventToken) return false;
    const normalizedUrl = normalizeChatUrl(url || '');
    const resolvedChatId = String(chatId || extractChatId(normalizedUrl || url || '')).trim();
    if (!resolvedChatId) return false;
    const cleanTitle = cleanTabTitle(title || '') || '';
    const dedupeKey = `${resolvedChatId}|${cleanTitle}`;
    const nowMs = Date.now();
    if (!force && dedupeKey === lastActiveChatSyncedKey && (nowMs - lastActiveChatSyncedAt) < 30000) {
      return true;
    }
    lastActiveChatSyncedKey = dedupeKey;
    lastActiveChatSyncedAt = nowMs;
    const base = String(settings.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
    const res = await fetch(`${base}/local/gemini-active-chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'X-Local-Token': settings.localEventToken
      },
      body: JSON.stringify({
        chatId: resolvedChatId,
        sourceUrl: normalizedUrl || `https://gemini.google.com/app/${encodeURIComponent(resolvedChatId)}`,
        title: cleanTitle,
        tabId: tabId ?? null,
        updatedAtMs: nowMs
      }),
      cache: 'no-store'
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForTabEditorReady(tabId, targetChatUrl, timeoutMs = 6000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab || (targetChatUrl && !matchesTargetChat(targetChatUrl, tab.url))) {
        await sleep(200);
        continue;
      }
      const status = await sendTabMessageWithTimeout(tabId, { type: 't3-gemini-status' }, 1500).catch(() => null);
      if (status?.ok && (!targetChatUrl || matchesTargetChat(targetChatUrl, status.url)) && status.hasInput) {
        return true;
      }
      if (status === null) {
        await injectContentScript(tabId).catch(() => false);
      }
    } catch {
      return false;
    }
    await sleep(250);
  }
  return false;
}

async function pushSessionHintToServer(url, title, meta = {}) {
  try {
    const settings = await getSettings();
    if (!settings.localEventToken) return;
    let parsed;
    try {
      parsed = new URL(String(url || ''));
    } catch {
      return;
    }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'gemini.google.com') return;
    const base = String(settings.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
    const normalizedTitle = cleanTabTitle(title || '') || String(title || '').trim();
    lastSessionHintAt = Date.now();
    await fetch(`${base}/local/t3-events/session-hint`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'X-Local-Token': settings.localEventToken
      },
      body: JSON.stringify({
        sourceUrl: parsed.href,
        sourceHost: parsed.hostname,
        sourceTitle: normalizedTitle,
        tabId: meta?.tabId ?? null,
        active: meta?.active !== false,
        source: String(meta?.source || '')
      }),
      cache: 'no-store'
    });
    if (meta?.active !== false && extractChatId(parsed.href)) {
      pushActiveGeminiChatToServer({
        url: parsed.href,
        title: normalizedTitle,
        tabId: meta?.tabId ?? null
      }).catch(() => {});
    }
  } catch {
    // Hint is best-effort; the dispatched event still carries its own sourceUrl.
  }
}

async function pushSubmitEventToServer(payload = {}) {
  try {
    const settings = await getSettings();
    if (!settings.localEventToken) return false;
    const normalized = normalizeChatUrl(payload.url || payload.sourceUrl || '');
    if (!normalized) return false;
    const chatId = payload.chatId || extractChatId(normalized);
    const base = String(settings.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
    lastSessionHintAt = Date.now();
    const res = await fetch(`${base}/local/t3-events/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'X-Local-Token': settings.localEventToken
      },
      body: JSON.stringify({
        sourceUrl: normalized,
        sourceChatId: chatId,
        sourceTitle: cleanTabTitle(payload.title || '') || String(payload.title || '').trim(),
        tabId: payload.tabId ?? null,
        submittedAt: Number(payload.submittedAt) || Date.now(),
        promptPreview: String(payload.promptPreview || '').slice(0, 120)
      }),
      cache: 'no-store'
    });
    return res.ok;
  } catch {
    return false;
  }
}

function withLiveMention(settings, bodyText) {
  const body = String(bodyText ?? '').replace(/^\s+/, '');
  if (!body) return '';
  if (settings?.autoMentionEnabled === false) return body;
  const toolName = normalizeToolName(settings?.autoMentionToolName || '');
  if (!toolName) return body;
  return applyMentionPrefix(toolName, body);
}

function buildLivePayload(event, settings, counts, targetChatUrl = '') {
  const threadId = event.threadId || 'unknown';
  const currentCount = Number(counts[threadId] || 0);
  const maxAuto = Math.max(1, Number(settings.maxAutoPerThread || 5));
  const canAutoSend = settings.mode === 'full' && currentCount < maxAuto;
  const fallbackReason = settings.mode === 'full' && currentCount >= maxAuto
    ? `已达到 threadId 自动发送上限（${maxAuto} 次），本次仅预填`
    : '';
  const callbackText = withLiveMention(settings, buildCallbackText(event));
  const outgoingBody = buildCallbackText(event);
  const expectedConversationId = extractChatId(targetChatUrl || event?.targetChatUrl || event?.sourceUrl || '')
    || String(event?.conversationId || event?.sourceChatId || '');
  return {
    type: 't3-gemini-event',
    event,
    callbackId: event.eventId || '',
    fromBackgroundQueue: false,
    targetChatUrl: String(targetChatUrl || ''),
    expectedConversationId,
    callbackText: outgoingBody,
    outgoingText: callbackText,
    mode: settings.mode === 'full' ? 'full' : 'semi',
    autoSendAllowed: canAutoSend,
    fallbackReason
  };
}

async function updateBadge(pendingList) {
  try {
    const count = Array.isArray(pendingList) ? pendingList.length : (await getPendingCallbacks()).length;
    await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
    await chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
  } catch {
    // Badge is best effort.
  }
}

async function notifyPendingUi(pendingList) {
  try {
    const resolved = await resolveBoundGeminiTab();
    if (!resolved.tab?.id) return;
    const list = Array.isArray(pendingList) ? pendingList : await getPendingCallbacks();
    await chrome.tabs.sendMessage(resolved.tab.id, {
      type: 't3-pending-updated',
      bound: true,
      tabUrl: resolved.tab.url || '',
      pending: list.map((item) => ({
        id: item.id,
        threadId: item.threadId,
        title: item.title,
        targetChatUrl: item.targetChatUrl,
        targetChatId: item.targetChatId,
        targetChatTitle: item.targetChatTitle,
        blockedReason: item.blockedReason || '',
        cooldownUntil: item.cooldownUntil,
        createdAt: item.createdAt
      }))
    }).catch(() => {});
  } catch {
    // Content script may be loading; content-ready will request state.
  }
}

async function ensurePatrolAlarm() {
  try {
    await ensurePatrolAlarmFromStorage(async (name, info) => {
      if (!info) {
        await chrome.alarms.clear(name).catch(() => {});
        return;
      }
      await chrome.alarms.create(name, info);
    });
  } catch {
    // chrome.alarms may be unavailable in older runtime; offscreen heartbeat still wakes SW.
  }
}

function clearPatrolTimer() {
  if (patrolTimer) {
    clearInterval(patrolTimer);
    patrolTimer = null;
    patrolTimerInterval = 0;
  }
  try { chrome.alarms.clear(PATROL_ALARM_NAME).catch(() => {}); } catch {}
}

function ensurePatrolTimer(intervalMs = PATROL_INTERVAL_MS) {
  const safeInterval = Math.max(5000, Math.min(15000, Number(intervalMs) || PATROL_INTERVAL_MS));
  if (patrolTimer && patrolTimerInterval === safeInterval) return;
  clearPatrolTimer();
  patrolTimerInterval = safeInterval;
  patrolTimer = setInterval(() => {
    enqueueTask(() => patrolPendingCallbacks());
  }, safeInterval);
  ensurePatrolAlarm().catch(() => {});
}

async function syncPatrolTimer(pendingList) {
  try {
    const list = Array.isArray(pendingList) ? pendingList : await getPendingCallbacks();
    if (list.length === 0 && pendingContinueGeminiTasks.size === 0) {
      clearPatrolTimer();
      return;
    }
    const settings = await getSettings();
    ensurePatrolTimer(settings.busyGuardSettings?.patrolIntervalMs || PATROL_INTERVAL_MS);
  } catch {
    // ignore
  }
}

async function refreshPendingIndicators(pendingOverride = null) {
  const list = Array.isArray(pendingOverride) ? pendingOverride : await getPendingCallbacks();
  await updateBadge(list);
  await syncPatrolTimer(list);
  await notifyPendingUi(list);
  broadcastBridgeStatusToGeminiTabs().catch(() => {});
  pushDebugStateToServer().catch(() => {});
  return list;
}

async function sendEventToTab(tabId, event, settingsOverride = null, options = {}) {
  const settings = settingsOverride || await getSettings();
  const counts = await getThreadCounts();
  const threadId = event.threadId || 'unknown';
  const currentCount = Number(counts[threadId] || 0);
  const payload = buildLivePayload(event, settings, counts, event.targetChatUrl || '');
  if (options.fromBackgroundQueue === true) payload.fromBackgroundQueue = true;

  let result;
  try {
    result = await sendTabMessageWithTimeout(tabId, payload, 12000);
  } catch (err) {
    const reason = String(err?.message || '').toLowerCase();
    if (!reason.includes('receiving end does not exist') && !reason.includes('could not establish connection')) {
      throw err;
    }
    const injected = await injectContentScript(tabId);
    if (!injected) throw err;
    result = await sendTabMessageWithTimeout(tabId, payload, 12000);
  }
  if (!result?.ok) {
    return {
      ok: false,
      action: result?.action || '',
      errorCode: result?.errorCode || '',
      reason: result?.reason || '页面脚本未响应',
      retryable: result?.retryable === true
    };
  }
  if (result.action === 'sent') {
    await setThreadCount(threadId, currentCount + 1);
  }
  if (result.action === 'queued') {
    chrome.notifications?.create?.(`t3-queue-${Date.now()}`, {
      type: 'basic',
      iconUrl: 'icon.png',
      title: 'T3 事件已排队',
      message: result.reason || 'Gemini 页面正在忙碌，空闲后将自动填入。'
    });
  }
  return {
    ok: true,
    action: result.action,
    reason: result.reason || result.fallbackReason || '',
    fallbackReason: result.fallbackReason || '',
    fillDiag: result.fillDiag || null
  };
}

async function deliverEventToBoundTab(event, settingsOverride = null, options = {}) {
  let targetTab = null;
  let settings = settingsOverride;
  if (options.tabId) {
    try {
      const explicitTab = await chrome.tabs.get(Number(options.tabId));
      if (explicitTab?.id !== undefined && isGeminiUrl(explicitTab.url)) {
        targetTab = explicitTab;
      }
    } catch {
      targetTab = null;
    }
    if (!settings) settings = await getSettings();
  } else {
    const resolved = await resolveBoundGeminiTab();
    targetTab = resolved.tab;
    settings = settingsOverride || resolved.settings || await getSettings();
    if (!targetTab?.id) {
      return {
        ok: false,
        action: '',
        reason: resolved.reason || '未绑定 Gemini 标签页',
        boundMissing: true
      };
    }
  }
  if (!targetTab?.id) {
    return {
      ok: false,
      action: '',
      reason: '目标 Gemini 标签页未找到或已关闭',
      boundMissing: true
    };
  }
  const boundTabId = targetTab.id;
  const targetChatUrl = String(options.targetChatUrl || event.targetChatUrl || '');
  const deliveryEvent = { ...event, targetChatUrl };
  if (targetChatUrl) {
    const liveUrl = (await currentLiveUrl(boundTabId)) || targetTab.url || '';
    if (!isTargetChatMatch(targetChatUrl, liveUrl)) {
      const reason = '当前标签页会话不是回调目标会话，已硬拒绝注入';
      await recordDelivery({
        ok: false,
        action: 'rejected-target',
        reason,
        eventId: deliveryEvent.eventId,
        threadId: deliveryEvent.threadId,
        targetChatUrl,
        tabId: boundTabId
      });
      return { ok: false, action: 'rejected-target', reason, retryable: false };
    }
  }
  try {
    const result = await sendEventToTab(
      boundTabId,
      deliveryEvent,
      settings,
      { fromBackgroundQueue: options.fromBackgroundQueue === true }
    );
    if (!result.ok) {
      await recordDelivery({
        ok: false,
        action: result.action || '',
        reason: result.reason,
        eventId: deliveryEvent.eventId,
        threadId: deliveryEvent.threadId,
        targetChatUrl,
        tabId: boundTabId
      });
      return { ...result, boundMissing: false };
    }
    await recordDelivery({
      ok: true,
      action: result.action,
      reason: result.reason || result.fallbackReason || '',
      eventId: deliveryEvent.eventId,
      threadId: deliveryEvent.threadId,
      targetChatUrl,
      tabId: boundTabId
    });
    return { ...result, boundMissing: false };
  } catch (err) {
    const reason = err?.message || '无法连接 Gemini 页面';
    // Never re-send an event blindly after an ambiguous sendMessage failure:
    // the first message may have already reached the page and started sending.
    const injected = await injectContentScript(boundTabId).catch(() => false);
    await recordDelivery({
      ok: false,
      action: '',
      reason: `${reason}${injected ? '（已尝试补注入脚本，未重复投递）' : ''}`,
      eventId: deliveryEvent.eventId,
      threadId: deliveryEvent.threadId,
      targetChatUrl,
      tabId: boundTabId
    });
    return { ok: false, action: '', reason };
  }
}

async function queuePendingCallback(event, targetChatInput, resolved, customReason = '', extra = {}) {
  const settings = resolved.settings || await getSettings();
  const counts = await getThreadCounts();
  const targetChat = targetChatInput && typeof targetChatInput === 'object'
    ? { ...targetChatInput, targetChatUrl: String(targetChatInput.targetChatUrl || '') }
    : { targetChatUrl: '', targetChatId: '', targetChatTitle: '' };
  const targetChatUrl = targetChat.targetChatUrl;
  const blockedReason = String(extra?.blockedReason || '');
  const basePayload = buildLivePayload(event, settings, counts, targetChat.targetChatUrl);
  const now = Date.now();
  const pendingCallbacks = await upsertPendingCallbackRecord({
    threadId: event.threadId || 'unknown',
    runId: event.runId || null,
    title: event.title || targetChat?.targetChatTitle || '(untitled)',
    targetChatUrl,
    targetChatId: targetChat?.targetChatId || extractChatId(targetChatUrl),
    targetChatTitle: targetChat?.targetChatTitle || event.title || '',
    blockedReason,
    payload: {
      ...basePayload,
      fromBackgroundQueue: true,
      event,
      targetChatUrl,
      callbackText: basePayload.callbackText,
      outgoingText: basePayload.outgoingText
    },
    createdAt: now,
    cooldownUntil: 0
  });
  const isBlockedSource = blockedReason === 'missing_source_session' || blockedReason === 'ambiguous_source';
  await refreshPendingIndicators(pendingCallbacks);
  await recordDelivery({
    ok: !isBlockedSource,
    action: blockedReason === 'ambiguous_source' ? 'ambiguous-source' : (isBlockedSource ? 'missing-source' : 'pending-route'),
    reason: customReason || (blockedReason === 'ambiguous_source'
      ? '源会话不明确（ambiguous_source），已拦截防串台'
      : (isBlockedSource
          ? '缺少发起会话 sourceUrl（missing_source_session），已拦截防串台'
          : `当前绑定页会话不匹配，已进入待回调队列（目标：${targetChat?.targetChatTitle || targetChat?.targetChatId || targetChatUrl}）`)),
    eventId: event.eventId,
    threadId: event.threadId,
    blockedReason
  });
  if (isBlockedSource) {
    await setPatrolStatus({
      phase: 'blocked',
      pendingId: pendingCallbacks[pendingCallbacks.length - 1]?.id || '',
      targetChatTitle: event.title || event.threadId || '',
      busyReason: blockedReason === 'ambiguous_source'
        ? '源会话不明确（ambiguous_source），已拦截防串台'
        : '缺少发起会话 sourceUrl（missing_source_session），已拦截防串台'
    });
  }
  return {
    delivered: false,
    action: blockedReason === 'ambiguous_source' ? 'ambiguous-source' : (isBlockedSource ? 'missing-source' : 'pending-route'),
    blockedReason,
    pendingCount: pendingCallbacks.length
  };
}

async function findIdleMatchingGeminiTab(targetChatUrl, settings, boundTabId = null) {
  if (!targetChatUrl || typeof queryAllGeminiTabs !== 'function' || typeof selectTargetGeminiTab !== 'function') {
    return null;
  }
  const tabs = await queryAllGeminiTabs();
  if (!Array.isArray(tabs) || tabs.length === 0) return null;
  const matching = [];
  const remaining = [...tabs];
  while (remaining.length > 0) {
    const selected = selectTargetGeminiTab(remaining, targetChatUrl, { boundTabId });
    if (!selected?.matchedTab) break;
    matching.push(selected.matchedTab);
    const idx = remaining.findIndex((t) => Number(t.id) === Number(selected.matchedTab.id));
    if (idx >= 0) remaining.splice(idx, 1);
    else break;
  }
  for (const candidate of matching) {
    if (typeof requestBusyState !== 'function') {
      return { tab: candidate, busy: null };
    }
    const busy = await requestBusyState(candidate.id, settings);
    if (busy && busy.idleAllowed && !busy.hasDraft && !busy.state?.generating) {
      return { tab: candidate, busy };
    }
  }
  return null;
}

async function dispatchEventToBoundTab(event, options = {}) {
  return withDeliveringLock(`dispatch:${event?.eventId || event?.threadId || Date.now()}`, () => (
    dispatchEventToBoundTabUnlocked(event, options)
  ));
}

async function dispatchEventToBoundTabUnlocked(event, options = {}) {
  const resolved = await resolveBoundGeminiTab();
  const isLocalTest = event?.threadId === 'local-test';
  if (!resolved.tab?.id && isLocalTest) {
    return rejectLocalTestForUnboundTarget(event, resolved);
  }
  const settings = resolved.settings || await getSettings();
  const boundTabId = resolved.tab?.id || null;
  let liveUrl = resolved.tab?.url || '';
  if (boundTabId) {
    try {
      const liveTab = await chrome.tabs.get(boundTabId);
      if (liveTab?.url) liveUrl = liveTab.url;
    } catch {}
  }

  const eventSourceUrl = !isLocalTest
    ? (normalizeChatUrl(event?.sourceUrl || event?.targetChatUrl || '')
      || ((event?.sourceChatId || event?.conversationId)
        ? `https://gemini.google.com/app/${encodeURIComponent(String(event.sourceChatId || event.conversationId))}`
        : ''))
    : '';
  if (event?.threadId && !isLocalTest && eventSourceUrl) {
    const routes = await getThreadRoutes();
    if (!routes?.[event.threadId]?.targetChatUrl) {
      await recordThreadRoute(event.threadId, {
        targetChatUrl: eventSourceUrl,
        targetChatId: extractChatId(eventSourceUrl),
        targetChatTitle: event.sourceTitle || event.title || '',
        updatedAt: Date.now()
      });
    }
  }

  const threadRoutes = await getThreadRoutes();

  // 1) 仅 local-test 允许使用绑定页 target / boundTabUrl 校验逻辑。
  // 2) 真实回调（threadId !== 'local-test'）必须具备有效 sourceUrl/sourceChatId 或
  //    已锚定 threadRoute，严禁回退历史 boundUrl 或当前无关页面，缺失时拦截保留在
  //    pendingCallbacks（missing_source_session）。
  const targetChat = resolveTargetChat({
    threadRoutes,
    threadId: event.threadId,
    event: isLocalTest ? null : event,
    boundUrl: isLocalTest ? (settings.boundTabUrl || '') : '',
    allowBoundFallback: isLocalTest
  });
  const hasTargetChat = Boolean(
    targetChat.targetChatUrl
    && targetChat.source !== 'missing-source'
    && extractChatId(targetChat.targetChatUrl)
  );

  if (isLocalTest) {
    if (!hasTargetChat) {
      return rejectLocalTestForUnboundTarget(event, {
        reason: '缺少绑定的目标会话 URL，已拒绝本地测试事件注入（避免串台）'
      });
    }
    if (!options.forceCurrent && !matchesTargetChat(targetChat.targetChatUrl, liveUrl)) {
      return rejectLocalTestForUnboundTarget(event, {
        reason: '当前绑定页会话不是测试目标会话，已拒绝注入（避免串台）'
      });
    }
  }

  if (!isLocalTest && (event?.ambiguousSource === true || !hasTargetChat)) {
    const blockedReason = (event?.ambiguousSource === true && !eventSourceUrl)
      ? 'ambiguous_source'
      : (targetChat.blockedReason || 'missing_source_session');
    const customReason = blockedReason === 'ambiguous_source'
      ? '源会话不明确（ambiguous_source），已拦截防串台并保留在待回调队列'
      : '缺少发起会话 sourceUrl（missing_source_session），已拦截防串台并保留在待回调队列';
    return queuePendingCallback(
      event,
      { targetChatUrl: '', targetChatId: '', targetChatTitle: '' },
      { ...resolved, settings },
      customReason,
      { blockedReason }
    );
  }

  const deliveryTargetUrl = targetChat.targetChatUrl;
  let deliveryTabId = boundTabId;

  if (!isLocalTest && hasTargetChat && !options.forceCurrent) {
    const idleMatch = await findIdleMatchingGeminiTab(deliveryTargetUrl, settings, boundTabId);
    if (idleMatch?.tab?.id) {
      deliveryTabId = idleMatch.tab.id;
    } else if (!boundTabId) {
      return recordDelivery({
        ok: false,
        action: '',
        reason: resolved.reason || '未绑定 Gemini 标签页，且无空闲目标会话页',
        eventId: event.eventId,
        threadId: event.threadId
      });
    } else if (!matchesTargetChat(deliveryTargetUrl, liveUrl)) {
      return queuePendingCallback(event, targetChat, { ...resolved, settings });
    } else {
      return queuePendingCallback(
        event,
        targetChat,
        { ...resolved, settings },
        `目标会话页正在忙碌，已进入待回调队列等待空闲（目标：${targetChat.targetChatTitle || targetChat.targetChatId || deliveryTargetUrl}）`
      );
    }
  }

  if (!deliveryTabId) {
    return recordDelivery({
      ok: false,
      action: '',
      reason: resolved.reason || '未绑定 Gemini 标签页',
      eventId: event.eventId,
      threadId: event.threadId
    });
  }

  const result = await deliverEventToBoundTab(
    { ...event, targetChatUrl: deliveryTargetUrl },
    settings,
    { tabId: deliveryTabId, targetChatUrl: deliveryTargetUrl }
  );
  if (result.ok) {
    if (result.action === 'queued' || result.action === 'filled') {
      return {
        delivered: false,
        action: 'queued',
        queued: true,
        reason: result.reason || '页面忙碌，等待空闲后再发送'
      };
    }
    const pending = await getPendingCallbacks();
    const match = pending.find((item) => (
      item.threadId === (event.threadId || 'unknown')
      && ((event.runId && item.runId === event.runId) || (!event.runId && !item.runId))
    ));
    if (match) {
      const consumed = await consumePendingCallbackRecord(match);
      const remaining = consumed.pendingCallbacks;
      await refreshPendingIndicators(remaining);
      return { delivered: true, action: result.action, consumed: true, tabId: deliveryTabId };
    }
    await markPendingCallbackConsumed(event);
    return { delivered: true, action: result.action, consumed: false, tabId: deliveryTabId };
  }
  if ((result.action === 'url_mismatch' || result.action === 'rejected-target' || result.errorCode === 'url_mismatch') && !isLocalTest && hasTargetChat) {
    return queuePendingCallback(
      event,
      targetChat,
      { ...resolved, settings },
      `填入前检测到页面会话已切换（url_mismatch），已重新进入待回调队列等待切回`
    );
  }
  if (result.action === 'queued' && result.retryable === true && !isLocalTest && hasTargetChat) {
    return queuePendingCallback(
      event,
      targetChat,
      { ...resolved, settings },
      `页面暂时忙碌或待重试，已进入待回调队列（${result.reason || '等待空闲'}）`
    );
  }
  return { delivered: false, action: result.action || '', errorCode: result.errorCode || '', reason: result.reason };
}

async function rejectLocalTestForUnboundTarget(event, resolved) {
  const reason = resolved.reason || '未绑定 Gemini 标签页或缺少测试目标会话';
  await markPendingCallbackConsumed(event);
  await recordDelivery({
    ok: false,
    action: 'rejected-target',
    reason,
    eventId: event.eventId,
    threadId: event.threadId
  });
  return { ok: false, action: 'rejected-target', reason };
}

async function handleIncomingEvent(event) {
  if (!event || !event.eventId) return;
  if (event.threadId) localDispatchedTasks.delete(String(event.threadId));
  const fresh = await markSeenEvent(event.eventId);
  if (!fresh) return;
  await mergeRecentEvents([event]);
  await dispatchEventToBoundTab(event);
  broadcastBridgeStatusToGeminiTabs().catch(() => {});
}

async function readBoundSessionInfo(tab) {
  const liveTab = await chrome.tabs.get(tab.id).catch(() => tab);
  let chatUrl = normalizeChatUrl(liveTab?.url || tab.url || '');
  let chatId = extractChatId(chatUrl || liveTab?.url || '');
  let title = cleanTabTitle(liveTab?.title || tab.title || '');
  try {
    const info = await sendTabMessageWithTimeout(tab.id, { type: 't3-gemini-session-info' }, 4000);
    if (info?.ok) {
      const contentUrl = normalizeChatUrl(info.chatUrl || info.url || '');
      if (contentUrl) {
        chatUrl = contentUrl;
        chatId = info.chatId || extractChatId(contentUrl);
      }
      if (info.title) title = cleanTabTitle(info.title);
    }
  } catch {
    // Content script may not be ready yet; tab URL/title is enough.
  }
  return { chatUrl, chatId, title: title || cleanTabTitle(liveTab?.title || '') };
}

async function handleDispatched(payload) {
  const threadId = payload?.threadId;
  if (!threadId) return;
  localDispatchedTasks.set(String(threadId), Date.now());
  broadcastBridgeStatusToGeminiTabs().catch(() => {});
  const routes = await getThreadRoutes();
  const existing = routes && typeof routes === 'object' ? routes[threadId] : null;
  if (existing?.targetChatUrl) {
    // A thread route, once anchored, must never be moved by a later
    // t3-dispatched while the bound tab shows an unrelated conversation.
    return;
  }
  const payloadSourceUrl = normalizeChatUrl(payload?.sourceUrl || '');
  if (payloadSourceUrl) {
    await recordThreadRoute(threadId, {
      targetChatUrl: payloadSourceUrl,
      targetChatId: payload?.sourceChatId || extractChatId(payloadSourceUrl),
      targetChatTitle: payload?.sourceTitle || payload?.title || '',
      updatedAt: Date.now()
    });
    return;
  }
  try {
    const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const activeGemini = activeTabs.find((tab) => tab?.id !== undefined && isGeminiUrl(tab.url) && extractChatId(tab.url));
    if (activeGemini) {
      const info = await readBoundSessionInfo(activeGemini);
      if (info.chatUrl) {
        await recordThreadRoute(threadId, {
          targetChatUrl: info.chatUrl,
          targetChatId: info.chatId,
          targetChatTitle: info.title || payload.title || '',
          updatedAt: Date.now()
        });
        return;
      }
    }
  } catch {
    // Do not fall back to an unfocused/historical boundTabUrl: missing source must remain blocked.
  }
}

async function postGeminiTaskAck(taskId, payload = {}) {
  try {
    const settings = await getSettings();
    if (!settings.localEventToken || !taskId) return null;
    const base = String(settings.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
    const res = await fetch(`${base}/local/gemini-tasks/${encodeURIComponent(taskId)}/ack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'X-Local-Token': settings.localEventToken
      },
      body: JSON.stringify(payload),
      cache: 'no-store'
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchGeminiTaskById(taskId) {
  try {
    const settings = await getSettings();
    if (!settings.localEventToken || !taskId) return null;
    const base = String(settings.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
    const res = await fetch(`${base}/local/gemini-tasks/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      headers: { 'X-Local-Token': settings.localEventToken },
      cache: 'no-store'
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.task || null;
  } catch {
    return null;
  }
}

async function postGeminiTaskFallbackComplete(taskId, payload = {}) {
  try {
    const settings = await getSettings();
    if (!settings.localEventToken || !taskId) return null;
    const base = String(settings.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
    const res = await fetch(`${base}/local/gemini-tasks/${encodeURIComponent(taskId)}/fallback-complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'X-Local-Token': settings.localEventToken
      },
      body: JSON.stringify(payload),
      cache: 'no-store'
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function waitForGeminiWorkerTabReady(tabId, timeoutMs = 25000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    let tab = null;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return { ok: false, reason: 'Worker 标签页在就绪前已关闭' };
    }
    const url = String(tab?.url || tab?.pendingUrl || '');
    if (isGeminiLoginRedirectUrl(url)) {
      return {
        ok: false,
        loginExpired: true,
        reason: `Gemini 登录态失效，页面重定向至登录页：${url}`
      };
    }
    if (url && isGeminiUrl(url)) {
      let status = null;
      try {
        status = await sendTabMessageWithTimeout(tabId, { type: 't3-gemini-status' }, 1800);
      } catch {
        status = null;
      }
      if (status?.ok && status.hasInput) {
        if (tab.status === 'complete' || Date.now() - startedAt >= 8000) {
          await sleep(350);
          return { ok: true, tab, status };
        }
      }
      if (!status && tab.status === 'complete') {
        await injectContentScript(tabId).catch(() => false);
      }
    }
    await sleep(300);
  }
  return {
    ok: false,
    reason: '等待 Gemini 输入框就绪超时（可能登录态失效或页面未完成加载）'
  };
}

async function waitForGeminiWorkerChatUrl(tabId, timeoutMs = 20000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const tab = await chrome.tabs.get(tabId);
      const info = extractAckChatInfo(tab?.url || '');
      if (info.chatId && info.chatUrl) {
        return info;
      }
    } catch {
      return { chatId: '', chatUrl: '' };
    }
    await sleep(300);
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    return extractAckChatInfo(tab?.url || '');
  } catch {
    return { chatId: '', chatUrl: '' };
  }
}

async function checkContinueChatTabBusy(tabId, settings = null) {
  if (activeGeminiWorkerTasks.has(tabId)) {
    return { busy: true, reason: '该会话标签页正在执行另一项反向派单任务' };
  }
  if (typeof requestBusyState === 'function') {
    const busyState = await requestBusyState(tabId, settings);
    if (busyState) {
      if (!busyState.idleAllowed) {
        return {
          busy: true,
          hasDraft: Boolean(busyState.hasDraft),
          reason: busyState.hasDraft
            ? '用户正在编辑草稿'
            : ((busyState.reasons && busyState.reasons[0]) || '目标会话页正在忙碌')
        };
      }
      return { busy: false, hasDraft: false, reason: '' };
    }
  }
  try {
    const status = await sendTabMessageWithTimeout(tabId, { type: 't3-gemini-status' }, 2500);
    if (status?.ok) {
      if (status.generating) return { busy: true, reason: 'Gemini 正在生成回复' };
      if (status.hasDraft) return { busy: true, hasDraft: true, reason: '用户正在编辑草稿' };
      if (status.busy) return { busy: true, reason: '目标会话页正在忙碌' };
    }
  } catch {
    // Ignore probe errors; caller will proceed to send or retry.
  }
  return { busy: false, hasDraft: false, reason: '' };
}

function enqueueContinueGeminiTask(payload, reason = '') {
  const taskId = String(payload?.taskId || '').trim();
  if (!taskId) return;
  const existing = pendingContinueGeminiTasks.get(taskId);
  pendingContinueGeminiTasks.set(taskId, {
    payload,
    enqueuedAt: existing?.enqueuedAt || Date.now(),
    attempts: (existing?.attempts || 0) + 1,
    lastReason: String(reason || existing?.lastReason || '目标会话页正在忙碌')
  });
  if (typeof ensurePatrolTimer === 'function') {
    ensurePatrolTimer(PATROL_INTERVAL_MS);
  }
}

async function retryPendingContinueGeminiTasks() {
  if (pendingContinueGeminiTasks.size === 0) return 0;
  const entries = Array.from(pendingContinueGeminiTasks.entries());
  let dispatchedCount = 0;
  for (const [taskId, entry] of entries) {
    const remoteTask = await fetchGeminiTaskById(taskId);
    const terminalStatuses = new Set(['completed', 'failed', 'timed_out', 'cancelled']);
    if (remoteTask && terminalStatuses.has(String(remoteTask.status || '').toLowerCase())) {
      pendingContinueGeminiTasks.delete(taskId);
      continue;
    }
    const res = await handleGeminiTaskDispatch(entry.payload, { isContinueRetry: true });
    if (res?.ok && !res?.queued) {
      pendingContinueGeminiTasks.delete(taskId);
      dispatchedCount += 1;
    }
  }
  if (pendingContinueGeminiTasks.size === 0 && typeof syncPatrolTimer === 'function') {
    syncPatrolTimer().catch(() => {});
  }
  return dispatchedCount;
}

async function handleGeminiTaskDispatch(payload, options = {}) {
  const taskId = String(payload?.taskId || '').trim();
  const wrappedPrompt = String(payload?.wrappedPrompt || '').trim();
  const mode = String(payload?.mode || 'new_chat').trim().toLowerCase();
  const targetChatUrl = normalizeChatUrl(payload?.targetChatUrl || '');
  const targetChatId = extractChatId(targetChatUrl || payload?.targetChatId || '');
  const isContinueRetry = options?.isContinueRetry === true;
  if (!taskId || !wrappedPrompt) return { ok: false, skipped: true, reason: 'invalid-payload' };

  if (inFlightGeminiTaskIds.has(taskId)) {
    return { ok: true, duplicate: true };
  }
  if (!isContinueRetry) {
    const seenIds = await getSeenGeminiTaskIds();
    if (seenIds.includes(taskId)) {
      return { ok: true, duplicate: true };
    }
  } else {
    for (const activeEntry of activeGeminiWorkerTasks.values()) {
      if (activeEntry?.taskId === taskId) {
        return { ok: true, duplicate: true };
      }
    }
  }

  inFlightGeminiTaskIds.add(taskId);
  await markSeenGeminiTaskId(taskId);

  let workerTabId = null;
  try {
    const [tabs, storedWorkerTabId, settings] = await Promise.all([
      chrome.tabs.query({}).catch(() => []),
      getGeminiWorkerTabId(),
      getSettings()
    ]);
    const decision = selectGeminiWorkerTabAction({
      mode,
      targetChatUrl,
      tabs,
      storedWorkerTabId,
      activeWorkerTabIds: new Set(activeGeminiWorkerTasks.keys())
    });

    const isContinueReuse = Boolean(decision.action === 'reuse' && decision.isTargetChatTab);

    if (decision.action === 'reuse' && decision.tabId) {
      workerTabId = decision.tabId;
      await chrome.tabs.update(workerTabId, {
        autoDiscardable: false,
        ...(decision.needsNavigate ? { url: decision.url || GEMINI_APP_URL } : {})
      }).catch(() => {});
    } else {
      const targetUrl = decision.url || targetChatUrl || GEMINI_APP_URL;
      const created = await chrome.tabs.create({
        url: targetUrl,
        active: false
      });
      workerTabId = created?.id ?? null;
      if (!workerTabId) {
        await postGeminiTaskAck(taskId, {
          status: 'failed',
          error: '无法创建 Gemini Worker 后台标签页'
        });
        return { ok: false, reason: 'create-tab-failed' };
      }
      await chrome.tabs.update(workerTabId, { autoDiscardable: false }).catch(() => {});
      if (mode === 'reuse_worker' && !targetChatUrl) {
        await setGeminiWorkerTabId(workerTabId);
      }
    }

    const ready = await waitForGeminiWorkerTabReady(workerTabId, 25000);
    if (!ready.ok) {
      if (isContinueReuse) {
        enqueueContinueGeminiTask(payload, ready.reason || '目标会话页暂未就绪');
        return { ok: true, queued: true, action: 'queued-busy', taskId, tabId: workerTabId, reason: ready.reason || '目标会话页暂未就绪' };
      }
      await postGeminiTaskAck(taskId, {
        status: 'failed',
        workerTabId,
        error: ready.reason || 'Gemini 页面未就绪'
      });
      await appendDebugLog('gemini-task-dispatch-failed', { taskId, reason: ready.reason });
      await fetchServerBridgeStatus();
      await broadcastBridgeStatusToGeminiTabs();
      return { ok: false, reason: ready.reason };
    }

    if (isContinueReuse) {
      const busyCheck = await checkContinueChatTabBusy(workerTabId, settings);
      if (busyCheck.busy) {
        enqueueContinueGeminiTask(payload, busyCheck.reason);
        await appendDebugLog('gemini-task-continue-queued-busy', {
          taskId,
          tabId: workerTabId,
          targetChatId,
          reason: busyCheck.reason
        });
        return {
          ok: true,
          queued: true,
          action: 'queued-busy',
          taskId,
          tabId: workerTabId,
          reason: busyCheck.reason
        };
      }
    }

    const dispatchMessage = {
      type: 't3-gemini-reverse-dispatch',
      taskId,
      wrappedPrompt,
      mode,
      targetChatUrl: targetChatUrl || ''
    };
    const sendReverseDispatchOnce = async () => {
      try {
        return await sendTabMessageWithTimeout(workerTabId, dispatchMessage, 45000);
      } catch (err) {
        const injected = await injectContentScript(workerTabId).catch(() => false);
        if (injected) {
          return await sendTabMessageWithTimeout(workerTabId, dispatchMessage, 45000)
            .catch((retryErr) => ({ ok: false, reason: retryErr?.message || String(retryErr) }));
        }
        return { ok: false, reason: err?.message || String(err) };
      }
    };

    let sendRes = await sendReverseDispatchOnce();
    if ((!sendRes?.ok || sendRes.action !== 'sent') && sendRes?.retryable === true && !isContinueReuse) {
      await appendDebugLog('gemini-task-send-retry', {
        taskId,
        reason: sendRes?.reason || '',
        fillDiag: sendRes?.fillDiag || null
      });
      await sleep(1500);
      sendRes = await sendReverseDispatchOnce();
    }

    if (!sendRes?.ok || sendRes.action !== 'sent') {
      const busyActions = new Set(['rejected-draft', 'busy-generating', 'queued', 'url_mismatch']);
      if (isContinueReuse && busyActions.has(sendRes?.action)) {
        const queueReason = sendRes?.reason || '目标会话页忙碌，已排队等待空闲';
        enqueueContinueGeminiTask(payload, queueReason);
        await appendDebugLog('gemini-task-continue-deferred', {
          taskId,
          tabId: workerTabId,
          action: sendRes?.action,
          reason: queueReason
        });
        return {
          ok: true,
          queued: true,
          action: 'queued-busy',
          taskId,
          tabId: workerTabId,
          reason: queueReason
        };
      }

      const errReason = sendRes?.reason || `自动填词发送失败（action=${sendRes?.action || 'none'}）`;
      await postGeminiTaskAck(taskId, {
        status: 'failed',
        workerTabId,
        error: errReason
      });
      await appendDebugLog('gemini-task-send-failed', {
        taskId,
        reason: errReason,
        fillDiag: sendRes?.fillDiag || null
      });
      await fetchServerBridgeStatus();
      await broadcastBridgeStatusToGeminiTabs();
      return { ok: false, reason: errReason };
    }

    pendingContinueGeminiTasks.delete(taskId);
    const initialChat = extractAckChatInfo(sendRes.url || targetChatUrl || '');
    const workerEntry = {
      taskId,
      mode,
      startedAt: Date.now(),
      ackedChatId: initialChat.chatId || targetChatId || '',
      ackedChatUrl: initialChat.chatUrl || targetChatUrl || ''
    };
    activeGeminiWorkerTasks.set(workerTabId, workerEntry);

    const chatInfo = initialChat.chatId
      ? initialChat
      : (targetChatId && targetChatUrl
          ? { chatId: targetChatId, chatUrl: targetChatUrl }
          : await waitForGeminiWorkerChatUrl(workerTabId, 20000));
    if (chatInfo.chatId) {
      workerEntry.ackedChatId = chatInfo.chatId;
      workerEntry.ackedChatUrl = chatInfo.chatUrl;
    }

    await postGeminiTaskAck(taskId, {
      status: 'running',
      workerTabId,
      chatId: chatInfo.chatId || '',
      chatUrl: chatInfo.chatUrl || ''
    });
    await appendDebugLog('gemini-task-dispatched', {
      taskId,
      tabId: workerTabId,
      mode,
      chatId: chatInfo.chatId || ''
    });
    await fetchServerBridgeStatus();
    await broadcastBridgeStatusToGeminiTabs();
    return { ok: true, taskId, tabId: workerTabId, chatId: chatInfo.chatId || '' };
  } catch (err) {
    const errMsg = err?.message || String(err);
    await postGeminiTaskAck(taskId, { status: 'failed', workerTabId, error: errMsg });
    return { ok: false, reason: errMsg };
  } finally {
    inFlightGeminiTaskIds.delete(taskId);
  }
}

async function handleGeminiTaskDomIdle({ taskId, text = '', chatUrl = '' } = {}, tabId = null) {
  const cleanTaskId = String(taskId || '').trim();
  if (!cleanTaskId) return { ok: false, reason: 'missing-taskId' };
  const terminalStatuses = new Set(['completed', 'failed', 'timed_out', 'cancelled']);
  try {
    // Reject cross-talk if activeGeminiWorkerTasks knows a different task or tab.
    if (tabId !== null && activeGeminiWorkerTasks.has(tabId)) {
      const tabWorker = activeGeminiWorkerTasks.get(tabId);
      if (tabWorker && tabWorker.taskId !== cleanTaskId) {
        await appendDebugLog('gemini-task-dom-fallback-rejected', {
          taskId: cleanTaskId,
          tabId,
          reason: 'tab-bound-to-other-task',
          activeTaskId: tabWorker.taskId
        });
        return { ok: false, rejected: true, reason: 'tab-bound-to-other-task' };
      }
    }
    for (const [otherTabId, worker] of activeGeminiWorkerTasks.entries()) {
      if (worker?.taskId === cleanTaskId && tabId !== null && Number(otherTabId) !== Number(tabId)) {
        await appendDebugLog('gemini-task-dom-fallback-rejected', {
          taskId: cleanTaskId,
          tabId,
          expectedTabId: otherTabId,
          reason: 'workerTabId-mismatch'
        });
        return { ok: false, rejected: true, reason: 'workerTabId-mismatch' };
      }
    }

    const task = await fetchGeminiTaskById(cleanTaskId);
    if (!task || terminalStatuses.has(String(task.status || '').toLowerCase())) {
      if (tabId !== null && activeGeminiWorkerTasks.get(tabId)?.taskId === cleanTaskId) {
        activeGeminiWorkerTasks.delete(tabId);
      }
      await fetchServerBridgeStatus();
      await broadcastBridgeStatusToGeminiTabs();
      return { ok: true, skipped: true, status: task?.status || 'missing' };
    }

    if (
      task.workerTabId !== null
      && task.workerTabId !== undefined
      && (tabId === null || Number(task.workerTabId) !== Number(tabId))
    ) {
      await appendDebugLog('gemini-task-dom-fallback-rejected', {
        taskId: cleanTaskId,
        tabId,
        expectedTabId: task.workerTabId,
        reason: 'workerTabId-mismatch'
      });
      return { ok: false, rejected: true, reason: 'workerTabId-mismatch' };
    }

    const info = extractAckChatInfo(chatUrl || '');
    const expectedChatId = task.chatId || task.targetChatId || activeGeminiWorkerTasks.get(tabId)?.ackedChatId || '';
    if (expectedChatId && (!info.chatId || info.chatId !== expectedChatId)) {
      await appendDebugLog('gemini-task-dom-fallback-rejected', {
        taskId: cleanTaskId,
        tabId,
        expectedChatId,
        incomingChatId: info.chatId || ''
      });
      return { ok: false, rejected: true, reason: 'chatId-mismatch' };
    }

    const res = await postGeminiTaskFallbackComplete(cleanTaskId, {
      text: String(text || '').trim(),
      workerTabId: tabId,
      chatId: info.chatId || '',
      chatUrl: info.chatUrl || ''
    });
    if (res?.rejected) {
      await appendDebugLog('gemini-task-dom-fallback-rejected', {
        taskId: cleanTaskId,
        tabId,
        reason: res.reason || 'server-rejected'
      });
      return { ok: false, rejected: true, reason: res.reason || 'server-rejected' };
    }
    if (tabId !== null && activeGeminiWorkerTasks.get(tabId)?.taskId === cleanTaskId) {
      activeGeminiWorkerTasks.delete(tabId);
    }
    await appendDebugLog('gemini-task-dom-fallback', {
      taskId: cleanTaskId,
      tabId,
      chatId: info.chatId || '',
      duplicate: Boolean(res?.duplicate),
      textLen: String(text || '').length
    });
    await fetchServerBridgeStatus();
    await broadcastBridgeStatusToGeminiTabs();
    return { ok: true, fallback: true, res };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
}

async function pullDispatchedGeminiTasks() {
  try {
    const settings = await getSettings();
    if (!settings.localEventToken) return 0;
    const base = String(settings.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
    const res = await fetch(`${base}/local/gemini-tasks?status=dispatched&limit=20`, {
      method: 'GET',
      headers: { 'X-Local-Token': settings.localEventToken },
      cache: 'no-store'
    });
    if (!res.ok) return 0;
    const data = await res.json();
    const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
    const seenTaskIds = await getSeenGeminiTaskIds();
    const pendingTasks = filterUnseenDispatchedTasks(tasks, {
      seenTaskIds,
      inFlightTaskIds: inFlightGeminiTaskIds
    });
    for (const task of pendingTasks) {
      await handleGeminiTaskDispatch(task);
    }
    return pendingTasks.length;
  } catch {
    return 0;
  }
}

async function pullMissedEvents(disconnectedAt = 0) {
  try {
    const sinceMs = disconnectedAt > 0 ? Math.max(0, disconnectedAt - 60000) : 0;
    const events = await fetchRecentEvents({ sinceMs });
    if (!Array.isArray(events) || events.length === 0) return 0;
    const [seenEventIds, consumedPendingKeys, pendingCallbacks] = await Promise.all([
      getSeenEventIds(),
      getConsumedPendingKeys(),
      getPendingCallbacks()
    ]);
    const unconsumed = filterUnconsumedCatchUpEvents(events, {
      seenEventIds,
      consumedPendingKeys,
      pendingCallbacks,
      sinceMs: disconnectedAt > 0 ? disconnectedAt : 0
    });
    for (const event of unconsumed) {
      await handleIncomingEvent(event);
    }
    return unconsumed.length;
  } catch {
    // Reconnect will retry; recent events stay available on the server.
    return 0;
  }
}

async function syncAfterConnected() {
  const bridge = await getBridgeState();
  const nowMs = Date.now();
  lastServerHeartbeatAt = nowMs;
  await reinjectAllGeminiTabs({ force: false });
  await reportAllGeminiSessionHints('sse-connected');
  await fetchServerBridgeStatus();
  if (!bridge.everConnected && !bridge.disconnectedAt) {
    try {
      const existing = await fetchRecentEvents();
      await markSeenEventsBatch(existing.map((ev) => ev?.eventId).filter(Boolean));
    } catch {
      // Seed is best-effort.
    }
    await setBridgeState({
      everConnected: true,
      disconnectedAt: 0,
      lastConnectedAt: nowMs,
      lastServerHeartbeatAt: nowMs
    });
    await pullDispatchedGeminiTasks();
    await broadcastBridgeStatusToGeminiTabs();
    pushDebugStateToServer({ force: true, includeLiveTab: true }).catch(() => {});
    return;
  }
  const caughtUp = await pullMissedEvents(bridge.disconnectedAt || 0);
  const caughtUpGeminiTasks = await pullDispatchedGeminiTasks();
  await setBridgeState({
    everConnected: true,
    disconnectedAt: 0,
    lastConnectedAt: nowMs,
    lastServerHeartbeatAt: nowMs,
    lastCatchUpAt: nowMs
  });
  if (caughtUp > 0 || caughtUpGeminiTasks > 0) {
    await appendDebugLog('sse-catchup', {
      caughtUp,
      caughtUpGeminiTasks,
      disconnectedAt: bridge.disconnectedAt || 0
    });
  }
  await refreshPendingIndicators();
  await broadcastBridgeStatusToGeminiTabs();
  pushDebugStateToServer({ force: true, includeLiveTab: true }).catch(() => {});
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForTabUrlMatch(tabId, targetUrl, timeoutMs = 10000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && matchesTargetChat(targetUrl, tab.url)) return tab;
    } catch {
      return null;
    }
    await sleep(250);
  }
  return null;
}

async function waitForTabComplete(tabId, targetUrl, timeoutMs = 15000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && matchesTargetChat(targetUrl, tab.url) && tab.status === 'complete') return tab;
    } catch {
      return null;
    }
    await sleep(250);
  }
  return null;
}

async function switchBoundTabToTarget(item, boundTabId) {
  const targetUrl = item.targetChatUrl;
  const chatId = item.targetChatId || extractChatId(targetUrl);
  try {
    const current = await chrome.tabs.get(boundTabId);
    if (current && matchesTargetChat(targetUrl, current.url)) {
      return { ok: true, method: 'already-there' };
    }
  } catch {
    return { ok: false, reason: '绑定标签页不存在' };
  }

  if (chatId) {
    try {
      const result = await sendTabMessageWithTimeout(boundTabId, {
        type: 't3-gemini-switch-chat',
        chatId,
        targetChatUrl: targetUrl
      }, 5000);
      if (result?.ok && result.switched) {
        const matchedTab = await waitForTabUrlMatch(boundTabId, targetUrl, 8000);
        if (matchedTab) return { ok: true, method: result.method || 'sidebar' };
      }
    } catch {
      // Fall through to URL navigation fallback.
    }
  }

  try {
    await chrome.tabs.update(boundTabId, { url: targetUrl });
  } catch (err) {
    return { ok: false, reason: err?.message || 'URL 跳转失败' };
  }
  const tab = await waitForTabComplete(boundTabId, targetUrl, 15000);
  if (!tab) return { ok: false, reason: '等待目标会话加载超时' };
  return { ok: true, method: 'tab-update' };
}

async function discardLocalTestPending(item) {
  const event = {
    eventId: item.payload?.event?.eventId || item.id,
    threadId: 'local-test',
    runId: item.runId || null,
    title: item.title || '本地推送测试事件'
  };
  await markPendingCallbackConsumed(item);
  const pending = (await getPendingCallbacks()).filter((entry) => !samePendingIdentity(entry, item));
  await savePendingCallbacks(pending);
  await refreshPendingIndicators(pending);
  await recordDelivery({
    ok: true,
    action: 'local-test-expired',
    reason: '已丢弃过期的 local-test 队列记录，避免重复/串台发送',
    eventId: event.eventId,
    threadId: event.threadId
  });
  return { ok: true, action: 'local-test-expired' };
}

async function deliverPendingItem(item, options = {}) {
  if (!item || !item.id) return { ok: false, action: '', reason: '待回调记录无效' };
  if (item.threadId === 'local-test') {
    return discardLocalTestPending(item);
  }
  if (inFlightDeliveries.has(item.id)) {
    return { ok: true, queued: true, action: 'in-flight', reason: '已有同一待回调正在投递' };
  }
  inFlightDeliveries.add(item.id);
  try {
    return await withDeliveringLock(`pending:${item.id}`, () => deliverPendingItemInner(item, options));
  } finally {
    inFlightDeliveries.delete(item.id);
  }
}

async function deliverPendingItemInner(item, options = {}) {
  if (await isPendingCallbackConsumed(item)) {
    const pending = await getPendingCallbacks();
    const remaining = pending.filter((entry) => !samePendingIdentity(entry, item));
    if (remaining.length !== pending.length) {
      await savePendingCallbacks(remaining);
    }
    await refreshPendingIndicators(remaining);
    return { ok: true, action: 'already-consumed' };
  }
  const claim = await claimPendingCallbackRecord(item);
  if (!claim.claimed) {
    if (claim.reason === 'already-consumed' || claim.reason === 'missing') {
      await refreshPendingIndicators(claim.list);
      return { ok: true, action: 'already-consumed' };
    }
    return { ok: true, action: 'in-flight' };
  }
  const claimedItem = claim.item || item;
  let finalResult = { ok: false, action: '', reason: '未执行' };
  let targetTabId = Number(options.targetTabId) || null;
  let resolved = { tab: null, settings: null, reason: '' };
  if (targetTabId) {
    try {
      const explicitTab = await chrome.tabs.get(targetTabId);
      if (explicitTab?.id !== undefined && isGeminiUrl(explicitTab.url)) {
        resolved = { tab: explicitTab, settings: await getSettings(), reason: '' };
      } else {
        targetTabId = null;
      }
    } catch {
      targetTabId = null;
    }
  }
  if (!targetTabId) {
    resolved = await resolveBoundGeminiTab();
    targetTabId = resolved.tab?.id || null;
  }
  if (!targetTabId) {
    const reason = resolved.reason || '未绑定 Gemini 标签页';
    const restored = await releasePendingCallbackClaim(claimedItem);
    await refreshPendingIndicators(restored);
    await recordDelivery({
      ok: false,
      action: '',
      reason,
      eventId: claimedItem.payload?.event?.eventId || '',
      threadId: claimedItem.threadId
    });
    return { ok: false, action: '', reason, retryable: true };
  }
  const boundTabId = targetTabId;
  const settings = resolved.settings || await getSettings();
  const targetChatUrl = String(claimedItem.targetChatUrl || '');
  const event = {
    ...(claimedItem.payload?.event || {
      eventId: claimedItem.id,
      threadId: claimedItem.threadId,
      runId: claimedItem.runId,
      title: claimedItem.title,
      status: 'completed',
      time: '',
      summary: ''
    })
  };
  event.targetChatUrl = targetChatUrl;
  const targetEventId = event.eventId || claimedItem.id;

  const releaseAndFail = async (reason, extra = {}) => {
    const restored = await releasePendingCallbackClaim(claimedItem);
    await refreshPendingIndicators(restored);
    await recordDelivery({
      ok: false,
      action: '',
      reason,
      eventId: targetEventId,
      threadId: claimedItem.threadId
    });
    finalResult = { ok: false, action: '', reason, ...extra };
    return finalResult;
  };

  try {
    if (claimedItem.threadId !== 'local-test' && (
      claimedItem.blockedReason === 'missing_source_session'
      || claimedItem.blockedReason === 'ambiguous_source'
      || !targetChatUrl
      || !extractChatId(targetChatUrl)
    )) {
      const blockedReason = claimedItem.blockedReason === 'ambiguous_source'
        ? 'ambiguous_source'
        : 'missing_source_session';
      return await releaseAndFail(
        blockedReason === 'ambiguous_source'
          ? '源会话不明确（ambiguous_source），已拦截防串台'
          : '缺少发起会话 sourceUrl（missing_source_session），已拦截防串台',
        {
          retryable: false,
          blockedReason
        }
      );
    }
    if (!options.skipSwitch) {
      const switched = await switchBoundTabToTarget(claimedItem, boundTabId);
      if (!switched.ok) {
        return await releaseAndFail(`切换会话失败：${switched.reason || '未知原因'}`, {
          retryable: true
        });
      }
      await waitForTabEditorReady(boundTabId, targetChatUrl, 6000);
    }

    const liveUrl = await currentLiveUrl(boundTabId);
    if (targetChatUrl && !matchesTargetChat(targetChatUrl, liveUrl)) {
      return await releaseAndFail(`当前会话与目标会话不一致，已拒绝注入（等待切回目标会话）`, {
        targetMismatch: true,
        retryable: false
      });
    }

    // Queue delivery must always use the latest mode/autoSendAllowed and mention
    // settings; sendEventToTab() builds the payload live via buildLivePayload().
    const deliveryEvent = { ...event, targetChatUrl };
    if (claimedItem.payload && typeof claimedItem.payload === 'object') {
      claimedItem.payload.targetChatUrl = targetChatUrl;
      claimedItem.payload.event = deliveryEvent;
    }
    const result = await deliverEventToBoundTab(event, settings, {
      tabId: boundTabId,
      targetChatUrl,
      fromBackgroundQueue: true
    });
    if (!result.ok) {
      return await releaseAndFail(result.reason || '投递失败', {
        retryable: result.retryable === true
      });
    }
    if (result.action === 'rejected-draft' || result.action === 'queued') {
      const restored = await releasePendingCallbackClaim(claimedItem);
      await refreshPendingIndicators(restored);
      await recordDelivery({
        ok: true,
        action: 'queued',
        reason: result.reason || '页面忙碌，等待空闲后再发送',
        eventId: targetEventId,
        threadId: claimedItem.threadId
      });
      finalResult = { ok: false, action: 'queued', queued: true, reason: result.reason || '页面忙碌' };
      return finalResult;
    }
    if (result.action === 'rejected-target' || result.action === 'url_mismatch' || result.errorCode === 'url_mismatch') {
      return await releaseAndFail(result.reason || '页面校验目标会话不一致（url_mismatch）', {
        targetMismatch: true,
        errorCode: 'url_mismatch',
        retryable: false
      });
    }

    const consumed = await consumePendingCallbackRecord(claimedItem);
    await refreshPendingIndicators(consumed.pendingCallbacks);
    finalResult = { ok: true, action: result.action };
    return finalResult;
  } catch (err) {
    return await releaseAndFail(err?.message || '投递过程异常', { retryable: true });
  }
}

async function requestBusyState(tabId, settings) {
  const busyGuardSettings = normalizeBusyGuardSettings(settings?.busyGuardSettings);
  try {
    let response;
    try {
      response = await sendTabMessageWithTimeout(tabId, {
        type: 't3-gemini-busy-state',
        settings: busyGuardSettings
      }, 4000);
    } catch {
      const injected = await injectContentScript(tabId);
      if (!injected) return null;
      response = await sendTabMessageWithTimeout(tabId, {
        type: 't3-gemini-busy-state',
        settings: busyGuardSettings
      }, 4000);
    }
    if (!response?.ok) return null;
    const computedReasons = isIdleAllowed(busyGuardSettings, response.state)
      ? []
      : (response.reasons?.length ? response.reasons : ['页面忙碌']);
    const hasDraft = Boolean(response?.state?.editing?.hasDraft);
    return {
      ...response,
      reasons: computedReasons,
      hasDraft,
      idleAllowed: computedReasons.length === 0
    };
  } catch {
    return null;
  }
}

async function currentLiveUrl(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab?.url || '';
  } catch {
    return '';
  }
}

async function deliverMatchingPendingForCurrentUrl(trigger = 'url-return') {
  const resolved = await resolveBoundGeminiTab();
  if (!resolved.tab?.id) return false;
  const liveUrl = await currentLiveUrl(resolved.tab.id);
  if (!liveUrl) return false;
  const pending = await getPendingCallbacks();
  const match = pending.find((item) => (
    !item.blockedReason
    && Boolean(item.targetChatUrl)
    && matchesTargetChat(item.targetChatUrl, liveUrl)
  ));
  if (!match) return false;
  const result = await deliverPendingItem(match, { skipSwitch: true, trigger });
  return Boolean(result.ok);
}

async function deliverDueOnTargetPending(trigger = 'target-ready') {
  const resolved = await resolveBoundGeminiTab();
  if (!resolved.tab?.id) return false;
  const liveUrl = await currentLiveUrl(resolved.tab.id);
  if (!liveUrl) return false;
  const pending = await getPendingCallbacks();
  const match = pending.find((item) => (
    !item.blockedReason
    && Boolean(item.targetChatUrl)
    && matchesTargetChat(item.targetChatUrl, liveUrl)
  ));
  if (!match) return false;
  const settings = resolved.settings || await getSettings();
  const busy = await requestBusyState(resolved.tab.id, settings);
  if (busy && !busy.idleAllowed) return false;
  const result = await deliverPendingItem(match, { skipSwitch: true, trigger });
  return Boolean(result.ok);
}

async function patrolPendingCallbacks() {
  if (patrolRunning) {
    if (patrolStartedAt && Date.now() - patrolStartedAt < PATROL_STALE_MS) return;
    // A previous patrol got stuck (e.g. a Chrome message never resolved).
    // Release the lock and record why, so the next tick can make progress.
    patrolRunning = false;
    await setPatrolStatus({
      phase: 'failed',
      busyReason: '上一次巡检超时未返回，已自动释放并重试'
    });
  }
  patrolRunning = true;
  patrolStartedAt = Date.now();
  try {
    await patrolPendingCallbacksInner();
  } catch (err) {
    await setPatrolStatus({
      phase: 'failed',
      busyReason: `巡检异常：${err?.message || String(err)}`
    });
  } finally {
    patrolRunning = false;
    patrolStartedAt = 0;
  }
}

async function patrolPendingCallbacksInner() {
  if (pendingContinueGeminiTasks.size > 0) {
    await retryPendingContinueGeminiTasks();
  }
  const pending = await getPendingCallbacks();
  const settings = await getSettings();
  const intervalMs = settings.busyGuardSettings?.patrolIntervalMs || PATROL_INTERVAL_MS;
  const nextAt = nextPatrolAtFromNow(intervalMs);
  const rememberNextPatrol = (patch) => setPatrolStatus({
    lastPatrolAt: Date.now(),
    nextPatrolAt: nextAt,
    ...patch
  });
  if (pending.length === 0) {
    if (pendingContinueGeminiTasks.size === 0) {
      clearPatrolTimer();
    } else {
      ensurePatrolTimer(intervalMs);
    }
    await updateBadge([]);
    let previous = {};
    try {
      const stored = await chrome.storage.local.get(PATROL_STATUS_KEY);
      previous = stored?.[PATROL_STATUS_KEY] || {};
    } catch {}
    if (['sent', 'failed'].includes(previous.phase)) {
      return;
    }
    await setPatrolStatus({ phase: 'idle', pendingId: '', targetChatTitle: '', nextPatrolAt: 0, countdownDeadline: 0, busyReason: '' });
    return;
  }
  const resolved = await resolveBoundGeminiTab();
  if (!resolved.tab?.id) {
    await updateBadge(pending);
    await rememberNextPatrol({
      phase: 'blocked',
      pendingId: pending[0].id || '',
      targetChatTitle: pending[0].targetChatTitle || pending[0].targetChatId || '',
      busyReason: resolved.reason || '未绑定 Gemini 标签页'
    });
    return;
  }
  const boundTabId = resolved.tab.id;
  const liveUrl = await currentLiveUrl(boundTabId);

  // 多 Tab 就地直投：先检查是否有其他已打开的 Gemini 标签页正好停在就绪队列项的
  // 目标会话且处于空闲状态；如有则直接就地投递，绝不抢占 boundTabId 切页。
  for (const item of pending) {
    if (item.blockedReason === 'missing_source_session' || item.blockedReason === 'ambiguous_source' || !item.targetChatUrl) continue;
    const idleMatch = await findIdleMatchingGeminiTab(item.targetChatUrl, settings, boundTabId);
    if (idleMatch?.tab?.id) {
      await rememberNextPatrol({
        phase: 'delivering',
        pendingId: item.id || '',
        targetChatTitle: item.targetChatTitle || item.targetChatId || ''
      });
      await deliverPendingItem(item, { skipSwitch: true, targetTabId: idleMatch.tab.id, trigger: 'patrol-multi-tab' });
      await afterPatrolDelivery(item, nextAt, intervalMs);
      return;
    }
  }

  const alreadyOnTarget = pending.find((item) => (
    !item.blockedReason && Boolean(item.targetChatUrl) && matchesTargetChat(item.targetChatUrl, liveUrl)
  ));
  if (alreadyOnTarget) {
    await rememberNextPatrol({
      phase: 'delivering',
      pendingId: alreadyOnTarget.id || '',
      targetChatTitle: alreadyOnTarget.targetChatTitle || alreadyOnTarget.targetChatId || ''
    });
    await deliverPendingItem(alreadyOnTarget, { skipSwitch: true, trigger: 'patrol-on-target' });
    await afterPatrolDelivery(alreadyOnTarget, nextAt, intervalMs);
    return;
  }

  const next = findNextReadyPending(pending, Date.now());
  if (!next) {
    const blockedItem = pending.find((item) => (
      item.blockedReason === 'ambiguous_source'
      || item.blockedReason === 'missing_source_session'
      || (!item.targetChatUrl && item.threadId !== 'local-test')
    ));
    const cooled = pending.find((item) => (Number(item.cooldownUntil) || 0) > Date.now());
    if (blockedItem && !cooled) {
      const isAmbiguous = blockedItem.blockedReason === 'ambiguous_source';
      await rememberNextPatrol({
        phase: 'blocked',
        pendingId: blockedItem.id || '',
        targetChatTitle: blockedItem.title || blockedItem.threadId || '',
        busyReason: isAmbiguous
          ? '源会话不明确（ambiguous_source），已拦截防串台'
          : '缺少发起会话 sourceUrl（missing_source_session），已拦截防串台'
      });
      return;
    }
    const targetCooled = cooled || pending[0];
    const cooldownSec = Math.max(1, Math.ceil(((Number(targetCooled?.cooldownUntil) || 0) - Date.now()) / 1000));
    await rememberNextPatrol({
      phase: 'cooldown',
      pendingId: targetCooled?.id || '',
      targetChatTitle: targetCooled?.targetChatTitle || targetCooled?.targetChatId || '',
      busyReason: `冷却中 ${cooldownSec}s，冷却结束后再切回发送`
    });
    return;
  }
  const busy = await requestBusyState(boundTabId, settings);
  if (!busy) {
    await rememberNextPatrol({
      phase: 'blocked',
      pendingId: next.id || '',
      targetChatTitle: next.targetChatTitle || next.targetChatId || '',
      busyReason: '页面脚本未响应，稍后自动重试'
    });
    return;
  }
  if (!busy.idleAllowed) {
    if (busy.hasDraft) {
      await rememberNextPatrol({
        phase: 'waiting-busy',
        pendingId: next.id || '',
        targetChatTitle: next.targetChatTitle || next.targetChatId || '',
        busyReason: '输入框有未发送草稿'
      });
      return;
    }
    // 非草稿类的临时忙碌（如刚切页后焦点/键鼠活动）稍等再试，避免空等一个完整巡检周期。
    await sleep(1200);
    const retryBusy = await requestBusyState(boundTabId, settings);
    if (!retryBusy?.idleAllowed) {
      await rememberNextPatrol({
        phase: 'waiting-busy',
        pendingId: next.id || '',
        targetChatTitle: next.targetChatTitle || next.targetChatId || '',
        busyReason: (retryBusy?.reasons && retryBusy.reasons[0]) || '页面暂时忙碌'
      });
      return;
    }
  }

  const countdownMs = settings.busyGuardSettings?.switchCountdownMs || SWITCH_COUNTDOWN_MS;
  activeSwitchId = next.id;
  const targetTitle = next.targetChatTitle || next.title || next.targetChatId || '目标会话';
  const countdownDeadline = Date.now() + countdownMs;
  await rememberNextPatrol({
    phase: 'countdown',
    pendingId: next.id || '',
    targetChatTitle: targetTitle,
    countdownDeadline,
    busyReason: ''
  });
  let countdownResult = { ok: true, action: 'cancelled', reason: '切页倒计时未开始' };
  try {
    const sent = await sendTabMessageWithTimeout(boundTabId, {
      type: 't3-gemini-switch-countdown',
      pendingId: next.id,
      targetChatTitle: targetTitle,
      targetChatUrl: next.targetChatUrl,
      countdownMs,
      settings: normalizeBusyGuardSettings(settings.busyGuardSettings)
    }, countdownMs + 5000);
    countdownResult = sent ?? { ok: false, action: 'failed', reason: '页面脚本未返回倒计时结果（可能已重新注入）' };
  } catch {
    countdownResult = { ok: false, action: 'failed', reason: '页面脚本未响应' };
  } finally {
    activeSwitchId = '';
    await setPatrolStatus({ countdownDeadline: 0 });
  }

  if (!countdownResult?.ok) {
    await rememberNextPatrol({
      phase: 'failed',
      pendingId: next.id || '',
      targetChatTitle: targetTitle,
      busyReason: countdownResult?.reason || '切页倒计时未响应'
    });
    return;
  }
  if (countdownResult.action === 'cancelled') {
    const cancelledByReinject = String(countdownResult.reason || '').includes('重新注入');
    // A content-script hot reload is not a user cancel: retry on the next
    // patrol tick without a 120s cooldown, otherwise auto-switch looks dead.
    if (cancelledByReinject) {
      await rememberNextPatrol({
        phase: 'blocked',
        pendingId: next.id || '',
        targetChatTitle: targetTitle,
        busyReason: '页面脚本刚重新注入，下一轮巡检重试'
      });
      return;
    }
    const cooldownMs = settings.busyGuardSettings?.interruptCooldownMs || INTERRUPT_COOLDOWN_MS;
    const updated = await setPendingCallbackCooldown(next.id, Date.now() + cooldownMs);
    await refreshPendingIndicators(updated);
    await setPatrolStatus({
      phase: 'cooldown',
      pendingId: next.id || '',
      targetChatTitle: targetTitle,
      busyReason: `已中止自动切页并冷却 ${Math.ceil(cooldownMs / 1000)}s：${countdownResult.reason || '用户取消或页面忙碌'}`,
      nextPatrolAt: nextAt,
      lastPatrolAt: Date.now()
    });
    await recordDelivery({
      ok: true,
      action: 'switch-cancelled',
      reason: `已中止自动切页并冷却 ${Math.ceil(cooldownMs / 1000)}s：${countdownResult.reason || '用户取消或页面忙碌'}`,
      eventId: next.payload?.event?.eventId || '',
      threadId: next.threadId
    });
    return;
  }
  if (countdownResult.action !== 'completed') {
    await rememberNextPatrol({
      phase: 'failed',
      pendingId: next.id || '',
      targetChatTitle: targetTitle,
      busyReason: `切页倒计时异常结束：${countdownResult.action || 'unknown'}`
    });
    return;
  }

  await setPatrolStatus({
    phase: 'switching',
    pendingId: next.id || '',
    targetChatTitle: targetTitle,
    nextPatrolAt: nextAt,
    lastPatrolAt: Date.now()
  });
  const switched = await switchBoundTabToTarget(next, boundTabId);
  if (!switched.ok) {
    await recordPatrolFailure(next, targetTitle, nextAt, `自动切页失败：${switched.reason || '未知原因'}`);
    await recordDelivery({
      ok: false,
      action: '',
      reason: `自动切页失败：${switched.reason || '未知原因'}`,
      eventId: next.payload?.event?.eventId || '',
      threadId: next.threadId
    });
    return;
  }
  const liveUrlAfterSwitch = await currentLiveUrl(boundTabId);
  if (next.targetChatUrl && !isTargetChatMatch(next.targetChatUrl, liveUrlAfterSwitch)) {
    await recordPatrolFailure(next, targetTitle, nextAt, '切页后 URL 尚未到达目标会话，已放弃本次注入');
    await recordDelivery({
      ok: false,
      action: '',
      reason: '切页后 URL 尚未到达目标会话，已放弃本次注入',
      eventId: next.payload?.event?.eventId || '',
      threadId: next.threadId
    });
    return;
  }
  await setPatrolStatus({
    phase: 'delivering',
    pendingId: next.id || '',
    targetChatTitle: targetTitle,
    nextPatrolAt: nextAt,
    lastPatrolAt: Date.now()
  });
  let result = await deliverPendingItem(next, { skipSwitch: true, trigger: 'patrol-switched' });
  if (!result.ok && result.action !== 'queued' && result.retryable === true) {
    // SPA 切页后 DOM 可能尚未完成渲染：短暂重试一次再判定失败。
    await sleep(600);
    result = await deliverPendingItem(next, { skipSwitch: true, trigger: 'patrol-switched-retry' });
  }
  if (!result.ok) {
    if (result.action !== 'queued') {
      await recordPatrolFailure(next, targetTitle, nextAt, result.reason || '切页后投递失败');
    }
    await recordDelivery({
      ok: false,
      action: '',
      reason: result.reason || '切页后投递失败',
      eventId: next.payload?.event?.eventId || '',
      threadId: next.threadId
    });
  } else {
    await setPatrolStatus({
      phase: 'sent',
      lastTargetTitle: targetTitle,
      nextPatrolAt: nextAt,
      lastPatrolAt: Date.now()
    });
  }
}

async function recordPatrolFailure(item, targetTitle, nextAt, reason) {
  await setPatrolStatus({
    phase: 'failed',
    pendingId: item?.id || '',
    targetChatTitle: targetTitle,
    busyReason: reason,
    nextPatrolAt: nextAt,
    lastPatrolAt: Date.now()
  });
}

async function afterPatrolDelivery(item, nextAt, intervalMs) {
  const remaining = await getPendingCallbacks();
  if (remaining.some((entry) => samePendingIdentity(entry, item))) {
    // Still pending means it was busy/queued; let the explicit delivery path
    // decide the exact reason on the next tick.
    return;
  }
  await setPatrolStatus({
    phase: 'sent',
    lastTargetTitle: item.targetChatTitle || item.targetChatId || '',
    nextPatrolAt: nextPatrolAtFromNow(intervalMs),
    lastPatrolAt: Date.now()
  });
}

async function handleBoundTabUrlUpdate(tabId, changeInfo) {
  const resolved = await resolveBoundGeminiTab();
  if (!resolved.tab?.id || Number(resolved.tab.id) !== Number(tabId)) return;
  if (changeInfo.url && !isGeminiUrl(changeInfo.url)) return;
  const pending = await getPendingCallbacks();
  await notifyPendingUi(pending);
  if (!changeInfo.url || changeInfo.fromContent) {
    if (changeInfo.url && !changeInfo.fromContent) {
      await deliverMatchingPendingForCurrentUrl('url-return');
    }
    return;
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.status === 'loading') {
      const ready = await waitForTabUrlMatch(tabId, changeInfo.url, 10000);
      if (!ready) return;
    }
  } catch {
    return;
  }
  await deliverMatchingPendingForCurrentUrl('url-return');
  const stored = await chrome.storage.local.get('pendingEventQueue');
  const queue = Array.isArray(stored.pendingEventQueue) ? stored.pendingEventQueue : [];
  if (queue.length > 0) {
    chrome.tabs.sendMessage(tabId, { type: 't3-gemini-wake-queue' }).catch(() => {});
  }
}

async function cancelActiveSwitchUi(tabId) {
  if (!activeSwitchId || !tabId) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 't3-gemini-cancel-switch' });
  } catch {
    // ignore
  }
}

async function deletePendingById(id) {
  const remaining = await deletePendingCallbackRecord(id);
  await refreshPendingIndicators(remaining);
  return remaining;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (!message || !message.target) return false;

  if (message.target === 'background' && message.type === 'sse-event') {
    enqueueTask(() => handleIncomingEvent(message.event));
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'sse-dispatched') {
    enqueueTask(() => handleDispatched(message.payload));
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'sse-gemini-task-dispatch') {
    enqueueTask(() => handleGeminiTaskDispatch(message.payload));
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'gemini-task-dom-idle') {
    const tabId = sender.tab?.id ?? null;
    enqueueTask(() => handleGeminiTaskDomIdle(message, tabId));
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'sse-heartbeat') {
    const nowMs = Date.now();
    lastHeartbeatAt = nowMs;
    const isServerPing = message.source === 'sse-ping' || message.source === 'sse-connected';
    if (isServerPing) {
      lastServerHeartbeatAt = nowMs;
    }
    sendResponse({ ok: true });
    enqueueTask(async () => {
      if (!isServerPing && sseStatus?.state === 'connected') {
        const lastPing = Math.max(lastServerHeartbeatAt, Number(message.lastStreamActivityAt) || 0);
        if (lastPing > 0 && isSseHeartbeatTimedOut(lastPing, Date.now(), getSseHeartbeatTimeoutMs() + 5000)) {
          await appendDebugLog('sse-heartbeat-timeout', { silentMs: Date.now() - lastPing });
          await forceSseReconnect('heartbeat-timeout');
          return;
        }
      }
      if (Date.now() - lastSessionHintAt >= 25000) {
        await reportAllGeminiSessionHints('heartbeat');
      }
      if (isServerPing) {
        await fetchServerBridgeStatus();
        await broadcastBridgeStatusToGeminiTabs();
      }
      if (pendingContinueGeminiTasks.size > 0) {
        await retryPendingContinueGeminiTasks();
      }
      const pending = await getPendingCallbacks();
      if (Array.isArray(pending) && pending.length > 0) {
        await patrolPendingCallbacks();
      }
    });
    return false;
  }
  if (message.target === 'background' && message.type === 'tab-url-changed') {
    const tabId = sender.tab?.id;
    if (tabId && message.url && isGeminiUrl(message.url)) {
      enqueueTask(async () => {
        const liveTab = await chrome.tabs.get(tabId).catch(() => sender.tab);
        if (liveTab?.active || message.hasFocus || message.visible) {
          await pushSessionHintToServer(message.url, liveTab?.title || sender.tab?.title || '', {
            tabId,
            active: Boolean(liveTab?.active || message.hasFocus)
          });
        }
        await handleBoundTabUrlUpdate(tabId, { url: message.url, fromContent: true });
        await deliverDueOnTargetPending('content-url-change');
      });
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'gemini-session-hint') {
    const tabId = sender.tab?.id;
    enqueueTask(async () => {
      if (!isGeminiUrl(message.url)) return;
      const liveTab = tabId ? await chrome.tabs.get(tabId).catch(() => sender.tab) : null;
      const isForeground = Boolean(liveTab?.active || message.hasFocus);
      if (!isForeground && !message.visible) return;
      await pushSessionHintToServer(message.url, message.title || liveTab?.title || sender.tab?.title || '', {
        tabId: tabId ?? null,
        active: isForeground
      });
    });
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'gemini-pending-new-chat-submit') {
    const tabId = sender.tab?.id ?? null;
    if (tabId !== null) {
      const nowMs = Date.now();
      pendingNewChatSubmitsByTab.set(tabId, {
        tabId,
        fromUrl: String(message.url || ''),
        title: String(message.title || sender.tab?.title || ''),
        submittedAt: Number(message.submittedAt) || nowMs,
        promptPreview: String(message.promptPreview || '').slice(0, 120),
        expiresAt: nowMs + 15000
      });
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'gemini-user-submit') {
    const tabId = sender.tab?.id ?? null;
    if (tabId !== null) {
      pendingNewChatSubmitsByTab.delete(tabId);
    }
    pushSubmitEventToServer({
      url: message.url,
      chatId: message.chatId,
      title: message.title || sender.tab?.title || '',
      tabId,
      submittedAt: message.submittedAt,
      promptPreview: message.promptPreview
    }).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'extension-reload') {
    reloadExtension(message.payload || {});
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'debug-state-request') {
    pushDebugStateToServer({ force: true, includeLiveTab: true }).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'fill-diag-report') {
    appendDebugLog('fill-diag', {
      stage: message.diag?.stage || '',
      ok: Boolean(message.diag?.ok),
      action: message.diag?.action || '',
      reason: message.diag?.reason || '',
      beforeLen: Number(message.diag?.beforeLen) || 0,
      clearedLen: Number(message.diag?.clearedLen) || 0,
      afterLen: Number(message.diag?.afterLen) || 0,
      expectedLen: Number(message.diag?.expectedLen) || 0,
      cleanedUp: Boolean(message.diag?.cleanedUp)
    }).catch(() => {});
    pushDebugStateToServer().catch(() => {});
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'sse-status') {
    const previousState = sseStatus?.state;
    sseStatus = message.status;
    sendResponse({ ok: true });
    if (message.status?.state === 'connected' && previousState !== 'connected') {
      lastServerHeartbeatAt = Date.now();
      enqueueTask(() => syncAfterConnected());
    } else if (message.status?.state && message.status.state !== 'connected') {
      enqueueTask(async () => {
        const bridge = await getBridgeState();
        if (bridge.everConnected && !bridge.disconnectedAt) {
          await setBridgeState({ disconnectedAt: Date.now() });
        }
        await broadcastBridgeStatusToGeminiTabs();
      });
    }
    return false;
  }
  if (message.target === 'background' && message.type === 'get-bridge-status-summary') {
    (async () => {
      if (sseStatus?.state === 'connected') {
        await fetchServerBridgeStatus();
      }
      const summary = await buildBridgeStatusSummaryForTab(sender.tab?.id, message.url || sender.tab?.url || '');
      return { ok: true, summary };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'get-state') {
    Promise.all([
      getSettings(),
      getThreadCounts(),
      getAutoContinueState(),
      chrome.storage.local.get([DELIVERY_KEY, 'pendingEventQueue', 'consumedPendingKeys', PATROL_STATUS_KEY, LAST_FILL_DIAG_KEY]),
      resolveBoundGeminiTab(),
      getPendingCallbacks(),
      getThreadRoutes()
    ])
      .then(([settings, counts, autoContinue, extra, resolved, pendingCallbacks, routes]) => sendResponse({
        ok: true,
        settings: resolved?.settings
          ? {
              ...settings,
              ...resolved.settings,
              boundTabId: resolved.tab?.id ?? settings.boundTabId,
              liveTabUrl: resolved.tab?.url || '',
              routeCount: Object.keys(routes || {}).length
            }
          : { ...settings, liveTabUrl: '', routeCount: Object.keys(routes || {}).length },
        counts,
        sseStatus,
        lastDelivery: extra[DELIVERY_KEY] || lastDelivery,
        pendingQueueCount: Array.isArray(extra.pendingEventQueue) ? extra.pendingEventQueue.length : 0,
        consumedPendingCount: Array.isArray(extra.consumedPendingKeys) ? extra.consumedPendingKeys.length : 0,
        pendingCallbacks,
        patrolStatus: extra[PATROL_STATUS_KEY] || null,
        lastFillDiag: extra[LAST_FILL_DIAG_KEY] || null,
        autoContinueStreak: autoContinue.streak,
        autoContinueLast: autoContinue.last
      }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'get-pending-callbacks') {
    getPendingCallbacks()
      .then((pendingCallbacks) => sendResponse({ ok: true, pendingCallbacks }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err), pendingCallbacks: [] }));
    return true;
  }
  if (message.target === 'background' && message.type === 'get-settings') {
    getSettings()
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'am-i-bound') {
    resolveBoundGeminiTab()
      .then((resolved) => sendResponse({
        ok: true,
        bound: Boolean(resolved.tab?.id && sender.tab?.id !== undefined && Number(resolved.tab.id) === Number(sender.tab.id)),
        tabId: resolved.tab?.id ?? null,
        tabUrl: resolved.tab?.url || ''
      }))
      .catch(() => sendResponse({ ok: false, bound: false, tabUrl: '' }));
    return true;
  }
  if (message.target === 'background' && message.type === 'bound-tab-info') {
    resolveBoundGeminiTab()
      .then((resolved) => sendResponse({
        ok: true,
        bound: Boolean(resolved.tab?.id && sender.tab?.id !== undefined && Number(resolved.tab.id) === Number(sender.tab.id)),
        tabId: resolved.tab?.id ?? null,
        tabUrl: resolved.tab?.url || ''
      }))
      .catch(() => sendResponse({ ok: false, bound: false, tabUrl: '' }));
    return true;
  }
  if (message.target === 'background' && message.type === 'pending-switch-now') {
    (async () => {
      const resolved = await resolveBoundGeminiTab();
      const pending = await getPendingCallbacks();
      const item = pending.find((entry) => entry.id === message.id);
      if (!item) return { ok: false, reason: '待回调记录不存在或已完成' };
      if (resolved.tab?.id) {
        await cancelActiveSwitchUi(resolved.tab.id);
      }
      let result = { ok: false, reason: '未执行' };
      await enqueueTask(async () => {
        result = await deliverPendingItem(item, { skipSwitch: false, trigger: 'manual-switch-now' });
      });
      return result;
    })()
      .then((result) => sendResponse(result || { ok: false, reason: '未执行' }))
      .catch((err) => sendResponse({ ok: false, reason: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'pending-delete') {
    enqueueTask(() => deletePendingById(message.id));
    sendResponse({ ok: true });
    return false;
  }
  if (message.target === 'background' && message.type === 'pending-deliver-bound') {
    (async () => {
      const resolved = await resolveBoundGeminiTab();
      if (!resolved.tab?.id) return { ok: false, reason: resolved.reason || '未绑定 Gemini 标签页' };
      const pending = await getPendingCallbacks();
      const item = pending.find((entry) => entry.id === message.id);
      if (!item) return { ok: false, reason: '待回调记录不存在或已完成' };
      const liveUrl = await currentLiveUrl(resolved.tab.id);
      const targetChatUrl = normalizeChatUrl(liveUrl) || '';
      const targetChatId = extractChatId(targetChatUrl);
      if (!targetChatUrl || !targetChatId) {
        return { ok: false, reason: '当前绑定标签页尚未打开具体会话（/app/<id>）' };
      }
      await recordThreadRoute(item.threadId, {
        targetChatUrl,
        targetChatId,
        targetChatTitle: cleanTabTitle(resolved.tab.title || ''),
        updatedAt: Date.now()
      });
      const updatedList = pending.map((entry) => (
        entry.id === item.id
          ? {
              ...entry,
              targetChatUrl,
              targetChatId,
              targetChatTitle: cleanTabTitle(resolved.tab.title || ''),
              blockedReason: '',
              cooldownUntil: 0,
              payload: {
                ...(entry.payload || {}),
                targetChatUrl,
                expectedConversationId: targetChatId,
                event: {
                  ...(entry.payload?.event || {}),
                  targetChatUrl,
                  sourceUrl: targetChatUrl,
                  sourceChatId: targetChatId,
                  conversationId: targetChatId,
                  ambiguousSource: false
                }
              }
            }
          : entry
      ));
      await savePendingCallbacks(updatedList);
      await refreshPendingIndicators(updatedList);
      const patchedItem = updatedList.find((entry) => entry.id === item.id);
      let result = { ok: false, reason: '未执行' };
      await enqueueTask(async () => {
        result = await deliverPendingItem(patchedItem, { skipSwitch: true, targetTabId: resolved.tab.id, trigger: 'manual-confirm-bound' });
      });
      return result;
    })()
      .then((result) => sendResponse(result || { ok: false, reason: '未执行' }))
      .catch((err) => sendResponse({ ok: false, reason: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'auto-continue-increment') {
    bumpAutoContinueStreak(message.maxStreak)
      .then((streak) => sendResponse({ ok: true, streak }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'auto-continue-record') {
    recordAutoContinueResult(message.result || {})
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'auto-continue-reset') {
    (async () => {
      await resetAutoContinueStreak();
      const resolved = await resolveBoundGeminiTab();
      if (resolved.tab?.id) {
        await chrome.tabs.sendMessage(resolved.tab.id, { type: 't3-auto-continue-reset' }).catch(() => {});
      }
    })()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'auto-continue-context') {
    Promise.all([resolveBoundGeminiTab(), getAutoContinueState()])
      .then(([resolved, autoContinue]) => {
        const settings = resolved.settings || {};
        const tabId = sender.tab?.id;
        sendResponse({
          ok: true,
          tabId,
          bound: Boolean(resolved.tab?.id && Number(resolved.tab.id) === Number(tabId) && tabId !== undefined),
          enabled: resolved.settings ? resolved.settings.autoContinueEnabled !== false : true,
          maxStreak: Math.min(2000, Math.max(1, Number(settings.autoContinueMaxStreak) || 2000)),
          streak: autoContinue.streak
        });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'content-ready') {
    sendResponse({ ok: true });
    enqueueTask(async () => {
      const pending = await getPendingCallbacks();
      await notifyPendingUi(pending);
      await deliverMatchingPendingForCurrentUrl('content-ready');
      const stored = await chrome.storage.local.get('pendingEventQueue');
      const queue = Array.isArray(stored.pendingEventQueue) ? stored.pendingEventQueue : [];
      for (const item of queue) {
        if (!item?.event) continue;
        await handleIncomingEvent(item.event);
      }
    });
    return false;
  }
  if (message.target === 'background' && message.type === 'reconfigure') {
    configureOffscreen()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'pull-recent') {
    fetchRecentEvents()
      .then((events) => sendResponse({ ok: true, events }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'send-test') {
    (async () => {
      const settings = await getSettings();
      const base = String(settings.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
      const response = await fetch(`${base}/local/t3-events/test`, {
        method: 'POST',
        headers: { 'X-Local-Token': settings.localEventToken },
        cache: 'no-store'
      });
      if (!response.ok) throw new Error(`test HTTP ${response.status}`);
      return response.json();
    })()
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'dispatch-recent') {
    enqueueTask(() => dispatchEventToBoundTab(message.event))
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'manual-fill-event') {
    (async () => {
      const resolved = await resolveBoundGeminiTab();
      if (!resolved.tab?.id) return { ok: false, reason: '未绑定 Gemini 标签页' };
      const settings = resolved.settings || await getSettings();
      const targetChatUrl = normalizeChatUrl(settings.boundTabUrl) || '';
      const liveUrl = await currentLiveUrl(resolved.tab.id);
      if (!targetChatUrl || !isTargetChatMatch(targetChatUrl, liveUrl)) {
        return { ok: false, action: 'rejected-target', reason: '绑定标签页当前不在绑定会话，已拒绝填入' };
      }
      let result;
      try {
        result = await chrome.tabs.sendMessage(resolved.tab.id, {
          type: 't3-gemini-manual-fill',
          event: message.event || {},
          callbackText: buildCallbackText(message.event || {}),
          targetChatUrl
        });
      } catch {
        const injected = await injectContentScript(resolved.tab.id);
        if (!injected) return { ok: false, reason: '页面脚本未响应，补注入失败' };
        result = await chrome.tabs.sendMessage(resolved.tab.id, {
          type: 't3-gemini-manual-fill',
          event: message.event || {},
          callbackText: buildCallbackText(message.event || {}),
          targetChatUrl
        });
      }
      return { ok: result?.ok !== false, ...result };
    })()
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ ok: false, reason: err?.message || String(err) }));
    return true;
  }
  if (message.target === 'background' && message.type === 'refresh-patrol') {
    enqueueTask(async () => {
      const pending = await getPendingCallbacks();
      await refreshPendingIndicators(pending);
    });
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

function bootstrapBridge(forceReinject = false) {
  getSettings().then(async (settings) => {
    if (settings.localEventToken) configureOffscreen().catch(() => {});
    await cleanupLocalTestOnBootstrap();
    await reinjectAllGeminiTabs({ force: Boolean(forceReinject) });
    await reportAllGeminiSessionHints(forceReinject ? 'installed' : 'startup');
    await refreshPendingIndicators();
    await appendDebugLog('bootstrap', { boundTabId: settings.boundTabId || null, forceReinject: Boolean(forceReinject) });
    await pushDebugStateToServer({ force: true, includeLiveTab: true });
  }).catch(() => {});
}

async function migrateStoredBusyGuardDefaults() {
  try {
    const stored = await chrome.storage.local.get('busyGuardSettings');
    const current = stored.busyGuardSettings;
    if (!current || typeof current !== 'object') return;
    if (Number(current.patrolIntervalMs) === 30000) {
      await chrome.storage.local.set({
        busyGuardSettings: normalizeBusyGuardSettings({ ...current, patrolIntervalMs: PATROL_INTERVAL_MS })
      });
    }
  } catch {
    // ignore migration errors
  }
}

chrome.runtime.onInstalled.addListener(() => bootstrapBridge(true));
chrome.runtime.onStartup.addListener(() => bootstrapBridge(false));

if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    handlePatrolAlarm(alarm, () => enqueueTask(() => patrolPendingCallbacks()))
      .catch(() => {});
  });
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes.serverUrl || changes.localEventToken) {
    sseStatus = { state: 'connecting', message: '正在应用新配置并重连…', at: Date.now() };
    configureOffscreen().catch(() => {});
  }
  if (changes.pendingCallbacks) {
    const list = Array.isArray(changes.pendingCallbacks.newValue) ? changes.pendingCallbacks.newValue : [];
    updateBadge(list).catch(() => {});
    syncPatrolTimer(list).catch(() => {});
  }
  if (changes.busyGuardSettings) {
    syncPatrolTimer().catch(() => {});
  }
});

async function handleTabUrlSubmitCompletion(tabId, prevUrl, nextUrl, title = '') {
  if (!tabId || !nextUrl || !isGeminiUrl(nextUrl)) return false;
  const nextChatId = extractChatId(nextUrl);
  if (!nextChatId) return false;
  const prevChatId = extractChatId(prevUrl || '');
  if (prevChatId) return false;
  const pending = pendingNewChatSubmitsByTab.get(tabId);
  if (!pending) return false;
  pendingNewChatSubmitsByTab.delete(tabId);
  if (Date.now() > Number(pending.expiresAt || 0)) return false;
  return pushSubmitEventToServer({
    url: nextUrl,
    chatId: nextChatId,
    title: cleanTabTitle(title || pending.title || ''),
    tabId,
    submittedAt: pending.submittedAt || Date.now(),
    promptPreview: pending.promptPreview || ''
  });
}

function syncActiveGeminiWorkerTabUrl(tabId, resolvedUrl) {
  if (!resolvedUrl || typeof activeGeminiWorkerTasks === 'undefined' || !activeGeminiWorkerTasks.has(tabId)) {
    return;
  }
  const worker = activeGeminiWorkerTasks.get(tabId);
  const info = extractAckChatInfo(resolvedUrl);
  if (!worker || !info.chatId) return;
  if (!worker.ackedChatId) {
    worker.ackedChatId = info.chatId;
    worker.ackedChatUrl = info.chatUrl;
    postGeminiTaskAck(worker.taskId, {
      status: 'running',
      workerTabId: tabId,
      chatId: info.chatId,
      chatUrl: info.chatUrl
    }).catch(() => {});
  } else if (info.chatId !== worker.ackedChatId) {
    activeGeminiWorkerTasks.delete(tabId);
    appendDebugLog('gemini-task-tab-navigated-away', {
      taskId: worker.taskId,
      tabId,
      boundChatId: worker.ackedChatId,
      newChatId: info.chatId
    }).catch(() => {});
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && !changeInfo.title && changeInfo.status !== 'complete') return;
  const candidateUrl = changeInfo.url || tab?.url || '';
  if (changeInfo.url && !isGeminiUrl(changeInfo.url)) return;
  if (!changeInfo.url && candidateUrl && !isGeminiUrl(candidateUrl)) return;
  enqueueTask(async () => {
    const prevUrl = lastKnownUrlByTab.get(tabId) || '';
    let liveTab = tab;
    try {
      liveTab = await chrome.tabs.get(tabId);
    } catch {
      liveTab = tab || null;
    }
    const resolvedUrl = changeInfo.url || liveTab?.url || '';
    if (resolvedUrl) lastKnownUrlByTab.set(tabId, resolvedUrl);
    if (typeof syncActiveGeminiWorkerTabUrl === 'function') syncActiveGeminiWorkerTabUrl(tabId, resolvedUrl);
    if (resolvedUrl && isGeminiUrl(resolvedUrl) && extractChatId(resolvedUrl)) {
      await handleTabUrlSubmitCompletion(tabId, prevUrl, resolvedUrl, changeInfo.title || liveTab?.title || '');
      const isActiveFocused = await isTabFocusedActive(liveTab);
      await pushSessionHintToServer(
        resolvedUrl,
        cleanTabTitle(changeInfo.title || liveTab?.title || ''),
        {
          tabId,
          active: isActiveFocused,
          source: 'sw-tab-updated'
        }
      );
    }
    await handleBoundTabUrlUpdate(tabId, changeInfo);
    if (changeInfo.url) {
      await deliverMatchingPendingForCurrentUrl('tab-url-return');
    } else if (changeInfo.status === 'complete') {
      await deliverDueOnTargetPending('tab-complete');
      if (pendingContinueGeminiTasks.size > 0) {
        await retryPendingContinueGeminiTasks();
      }
    }
  });
});

chrome.tabs.onActivated?.addListener?.((activeInfo) => {
  if (!activeInfo?.tabId) return;
  enqueueTask(async () => {
    try {
      const tab = await chrome.tabs.get(activeInfo.tabId);
      if (tab?.url && isGeminiUrl(tab.url)) {
        const isActiveFocused = await isTabFocusedActive(tab);
        if (extractChatId(tab.url)) {
          await pushSessionHintToServer(tab.url, cleanTabTitle(tab.title || ''), {
            tabId: tab.id,
            active: isActiveFocused,
            source: 'sw-tab-activated'
          });
        }
        await deliverDueOnTargetPending('tab-activated');
      }
    } catch {
      // ignore tab lookup errors
    }
  });
});

chrome.windows?.onFocusChanged?.addListener?.((windowId) => {
  if (!windowId || (chrome.windows.WINDOW_ID_NONE !== undefined && windowId === chrome.windows.WINDOW_ID_NONE)) {
    return;
  }
  enqueueTask(async () => {
    try {
      const tabs = await chrome.tabs.query({ active: true, windowId });
      const activeTab = Array.isArray(tabs) ? tabs[0] : null;
      if (activeTab?.id && isGeminiUrl(activeTab.url) && extractChatId(activeTab.url)) {
        await pushSessionHintToServer(activeTab.url, cleanTabTitle(activeTab.title || ''), {
          tabId: activeTab.id,
          active: true,
          source: 'sw-window-focused'
        });
      }
    } catch {
      // ignore window focus lookup errors
    }
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueueTask(async () => {
    if (activeGeminiWorkerTasks.has(tabId)) {
      activeGeminiWorkerTasks.delete(tabId);
      broadcastBridgeStatusToGeminiTabs().catch(() => {});
    }
    const storedWorkerId = await getGeminiWorkerTabId().catch(() => null);
    if (storedWorkerId && Number(storedWorkerId) === Number(tabId)) {
      await setGeminiWorkerTabId(null).catch(() => {});
    }
    const settings = await getSettings();
    if (Number(settings.boundTabId) === Number(tabId)) {
      await refreshPendingIndicators();
    }
  });
});

getSettings().then((settings) => {
  if (settings.localEventToken) configureOffscreen().catch(() => {});
}).catch(() => {});

cleanupLocalTestOnBootstrap().catch(() => {});
migrateStoredBusyGuardDefaults().catch(() => {});
reinjectAllGeminiTabs({ force: false }).catch(() => {});
reportAllGeminiSessionHints('sw-wake').catch(() => {});
refreshPendingIndicators().catch(() => {});
ensurePatrolAlarm().catch(() => {});
