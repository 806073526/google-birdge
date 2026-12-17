(function initBridgeRouteQueue(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.T3BridgeRouteQueue = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createBridgeRouteQueue() {
  const MAX_THREAD_ROUTES = 100;
  const MAX_PENDING_CALLBACKS = 20;
  const PATROL_INTERVAL_MS = 10000;
  const SWITCH_COUNTDOWN_MS = 5000;
  const INTERRUPT_COOLDOWN_MS = 120000;
  const RECENT_ACTIVITY_IDLE_MS = 20000;

  const DEFAULT_BUSY_GUARD_SETTINGS = Object.freeze({
    blockOnEditing: true,
    blockOnGenerating: true,
    blockOnRecentActivity: true,
    recentActivityIdleMs: RECENT_ACTIVITY_IDLE_MS,
    patrolIntervalMs: PATROL_INTERVAL_MS,
    switchCountdownMs: SWITCH_COUNTDOWN_MS,
    interruptCooldownMs: INTERRUPT_COOLDOWN_MS
  });

  function clampNumber(value, min, max, fallback) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.min(max, Math.max(min, Math.round(numeric)));
  }

  function normalizeBusyGuardSettings(input) {
    const rawSource = input && typeof input === 'object' ? input : {};
    const source = rawSource.busyGuardSettings && typeof rawSource.busyGuardSettings === 'object'
      && !Array.isArray(rawSource.busyGuardSettings)
      ? rawSource.busyGuardSettings
      : rawSource;
    return {
      blockOnEditing: source.blockOnEditing !== false,
      blockOnGenerating: source.blockOnGenerating !== false,
      blockOnRecentActivity: source.blockOnRecentActivity !== false,
      recentActivityIdleMs: clampNumber(source.recentActivityIdleMs, 1000, 300000, RECENT_ACTIVITY_IDLE_MS),
      patrolIntervalMs: clampNumber(source.patrolIntervalMs, 5000, 600000, PATROL_INTERVAL_MS),
      switchCountdownMs: clampNumber(source.switchCountdownMs, 1000, 60000, SWITCH_COUNTDOWN_MS),
      interruptCooldownMs: clampNumber(source.interruptCooldownMs, 1000, 3600000, INTERRUPT_COOLDOWN_MS)
    };
  }

  function parseGeminiUrl(value) {
    let parsed;
    try {
      parsed = new URL(String(value || ''));
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'gemini.google.com') return null;
    return parsed;
  }

  function extractChatId(value) {
    const parsed = parseGeminiUrl(value);
    if (!parsed) return '';
    const match = /^\/(?:u\/\d+\/)?app\/([^/]+)\/?$/i.exec(parsed.pathname)
      || /^\/(?:u\/\d+\/)?app\/([^/]+)\//i.exec(parsed.pathname);
    if (!match) return '';
    let chatId = match[1];
    try {
      chatId = decodeURIComponent(chatId);
    } catch {
      // Keep the raw path segment if it is not valid percent-encoding.
    }
    return String(chatId || '').trim();
  }

  function normalizeChatUrl(value) {
    const chatId = extractChatId(value);
    return chatId ? `https://gemini.google.com/app/${encodeURIComponent(chatId)}` : '';
  }

  function fallbackUrlKey(value) {
    const parsed = parseGeminiUrl(value);
    if (!parsed) return '';
    const path = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.protocol}//${parsed.host}${path}`;
  }

  function matchesTargetChat(targetUrl, currentUrl) {
    if (!targetUrl || !currentUrl) return false;
    const targetNorm = normalizeChatUrl(targetUrl);
    const currentNorm = normalizeChatUrl(currentUrl);
    if (targetNorm && currentNorm) return targetNorm === currentNorm;
    if (targetNorm || currentNorm) return false;
    const targetKey = fallbackUrlKey(targetUrl);
    const currentKey = fallbackUrlKey(currentUrl);
    return Boolean(targetKey && currentKey && targetKey === currentKey);
  }

  function cleanTabTitle(rawTitle) {
    return String(rawTitle || '')
      .replace(/\s*[-|–—]\s*(?:Google\s+)?Gemini(?:\s+Web)?\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function upsertThreadRoute(routes, threadId, route, maxEntries = MAX_THREAD_ROUTES) {
    const safeRoutes = routes && typeof routes === 'object' ? { ...routes } : {};
    if (!threadId) return safeRoutes;
    const now = Date.now();
    const targetChatUrl = normalizeChatUrl(route?.targetChatUrl)
      || (parseGeminiUrl(route?.targetChatUrl) ? String(route.targetChatUrl) : '');
    const entry = {
      targetChatUrl,
      targetChatId: String(route?.targetChatId || extractChatId(targetChatUrl) || ''),
      targetChatTitle: String(route?.targetChatTitle || '').trim(),
      updatedAt: Number(route?.updatedAt) || now
    };
    safeRoutes[threadId] = entry;
    const limit = Math.max(1, Number(maxEntries) || MAX_THREAD_ROUTES);
    const entries = Object.entries(safeRoutes)
      .filter(([, value]) => value && typeof value === 'object')
      .sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0))
      .slice(0, limit);
    const result = {};
    for (const [key, value] of entries) result[key] = value;
    return result;
  }

  function resolveTargetChat({ threadRoutes, threadId, event, boundUrl, allowBoundFallback = false } = {}) {
    const eventRawUrl = event?.targetChatUrl || event?.sourceUrl || '';
    const eventNormalized = normalizeChatUrl(eventRawUrl)
      || ((event?.sourceChatId || event?.conversationId)
        ? `https://gemini.google.com/app/${encodeURIComponent(String(event.sourceChatId || event.conversationId))}`
        : '');
    if (eventNormalized) {
      return {
        targetChatUrl: eventNormalized,
        targetChatId: extractChatId(eventNormalized),
        targetChatTitle: String(event?.sourceTitle || ''),
        source: 'event-source'
      };
    }
    const isLocalTest = String(threadId || '') === 'local-test';
    if (!isLocalTest && event?.ambiguousSource === true) {
      return {
        targetChatUrl: '',
        targetChatId: '',
        targetChatTitle: '',
        source: 'ambiguous-source',
        blockedReason: 'ambiguous_source'
      };
    }
    const route = threadRoutes && typeof threadRoutes === 'object' ? threadRoutes[threadId] : null;
    if (route?.targetChatUrl) {
      const normalized = normalizeChatUrl(route.targetChatUrl) || String(route.targetChatUrl);
      return {
        targetChatUrl: normalized,
        targetChatId: String(route.targetChatId || extractChatId(normalized) || ''),
        targetChatTitle: String(route.targetChatTitle || ''),
        source: 'thread-route'
      };
    }
    if ((isLocalTest || allowBoundFallback === true) && boundUrl && parseGeminiUrl(boundUrl)) {
      const normalized = normalizeChatUrl(boundUrl) || String(boundUrl);
      return {
        targetChatUrl: normalized,
        targetChatId: extractChatId(normalized),
        targetChatTitle: '',
        source: 'bound-url'
      };
    }
    return {
      targetChatUrl: '',
      targetChatId: '',
      targetChatTitle: '',
      source: 'missing-source',
      blockedReason: isLocalTest ? '' : 'missing_source_session'
    };
  }

  function selectTargetGeminiTab(tabs, targetChatUrl, options = {}) {
    const safeTabs = Array.isArray(tabs) ? tabs : [];
    const targetNorm = normalizeChatUrl(targetChatUrl);
    if (!targetNorm) {
      return { matchedTab: null, reason: 'missing-target-url' };
    }
    const boundTabId = Number(options.boundTabId) || null;
    const candidates = safeTabs.filter((tab) => (
      tab && tab.id !== undefined && parseGeminiUrl(tab.url) && matchesTargetChat(targetNorm, tab.url)
    ));
    if (candidates.length === 0) {
      return { matchedTab: null, reason: 'no-tab-on-target' };
    }
    candidates.sort((a, b) => {
      const aBound = boundTabId && Number(a.id) === boundTabId ? 1 : 0;
      const bBound = boundTabId && Number(b.id) === boundTabId ? 1 : 0;
      if (aBound !== bBound) return bBound - aBound;
      const aActive = a.active === true ? 1 : 0;
      const bActive = b.active === true ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return (Number(b.id) || 0) - (Number(a.id) || 0);
    });
    return { matchedTab: candidates[0], reason: 'exact-conversation-tab' };
  }

  function pendingDedupKey(item) {
    const threadId = String(item?.threadId || '');
    const runId = String(item?.runId || '');
    if (runId) return `${threadId}::run::${runId}`;
    const eventId = item?.payload?.event?.eventId || item?.eventId || '';
    return `${threadId}::event::${eventId || item?.id || ''}`;
  }

  function normalizePendingItem(item) {
    const now = Date.now();
    const threadId = String(item?.threadId || '');
    const runId = item?.runId ? String(item.runId) : null;
    const targetChatUrl = normalizeChatUrl(item?.targetChatUrl)
      || (parseGeminiUrl(item?.targetChatUrl) ? String(item.targetChatUrl) : '');
    return {
      id: String(item?.id || `pending-${now}-${Math.random().toString(36).slice(2, 8)}`),
      threadId,
      runId,
      title: String(item?.title || item?.payload?.event?.title || '(untitled)'),
      targetChatUrl,
      targetChatId: String(item?.targetChatId || extractChatId(targetChatUrl) || ''),
      targetChatTitle: String(item?.targetChatTitle || ''),
      blockedReason: String(item?.blockedReason || ''),
      payload: item?.payload && typeof item.payload === 'object' ? item.payload : {},
      createdAt: Number(item?.createdAt) || now,
      cooldownUntil: Number(item?.cooldownUntil) || 0
    };
  }

  function upsertPendingCallback(list, entry, maxEntries = MAX_PENDING_CALLBACKS) {
    const current = Array.isArray(list) ? list.filter(Boolean).map((item) => ({ ...item })) : [];
    const normalized = normalizePendingItem(entry);
    const key = pendingDedupKey(normalized);
    const index = current.findIndex((item) => pendingDedupKey(item) === key);
    if (index >= 0) {
      const existing = current[index];
      current[index] = {
        ...existing,
        ...normalized,
        id: existing.id || normalized.id,
        createdAt: existing.createdAt || normalized.createdAt,
        cooldownUntil: Math.max(Number(existing.cooldownUntil) || 0, Number(normalized.cooldownUntil) || 0)
      };
    } else {
      current.push(normalized);
    }
    const limit = Math.max(1, Number(maxEntries) || MAX_PENDING_CALLBACKS);
    return current
      .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
      .slice(-limit);
  }

  function removePendingCallback(list, id) {
    if (!Array.isArray(list)) return [];
    return list.filter((item) => String(item?.id || '') !== String(id || ''));
  }

  function updatePendingCallback(list, id, patch) {
    if (!Array.isArray(list)) return [];
    return list.map((item) => (
      String(item?.id || '') === String(id || '') ? { ...item, ...(patch || {}) } : item
    ));
  }

  function markPendingCooldown(list, id, cooldownMsOrUntil, now = Date.now()) {
    const value = Number(cooldownMsOrUntil);
    const cooldownUntil = Number.isFinite(value) && value > now ? value : now + Math.max(0, Number(cooldownMsOrUntil) || 0);
    return updatePendingCallback(list, id, { cooldownUntil });
  }

  function findNextReadyPending(list, now = Date.now()) {
    if (!Array.isArray(list)) return null;
    return list.find((item) => (
      !item?.blockedReason
      && Boolean(normalizeChatUrl(item?.targetChatUrl) || parseGeminiUrl(item?.targetChatUrl))
      && (Number(item?.cooldownUntil) || 0) <= now
    )) || null;
  }

  function cooldownRemainingMs(item, now = Date.now()) {
    return Math.max(0, (Number(item?.cooldownUntil) || 0) - now);
  }

  function getBusyReasons(settingsInput, state, now = Date.now()) {
    const settings = normalizeBusyGuardSettings(settingsInput);
    const reasons = [];
    const focused = state?.editing?.focused === true;
    const hasDraft = state?.editing?.hasDraft === true;
    const lastActivityAt = Number(state?.lastActivityAt) || 0;
    const idleFor = lastActivityAt > 0 ? Math.max(0, now - lastActivityAt) : Number.POSITIVE_INFINITY;
    const withinIdleWindow = lastActivityAt > 0 && idleFor < settings.recentActivityIdleMs;
    if (settings.blockOnEditing) {
      if (hasDraft) {
        reasons.push('输入框有未发送草稿');
      } else if (focused && withinIdleWindow) {
        reasons.push('输入框正在编辑');
      }
    }
    if (settings.blockOnGenerating && state?.generating === true) {
      reasons.push('Gemini 正在生成回复');
    }
    if (settings.blockOnRecentActivity && withinIdleWindow) {
      const remainingSec = Math.max(1, Math.ceil((settings.recentActivityIdleMs - idleFor) / 1000));
      reasons.push(`最近有键鼠活动，空闲保护剩余 ${remainingSec}s`);
    }
    return reasons;
  }

  function isIdleAllowed(settingsInput, state, now = Date.now()) {
    return getBusyReasons(settingsInput, state, now).length === 0;
  }

  function shouldShowPendingIndicator(bound, pendingList) {
    return Boolean(bound && Array.isArray(pendingList) && pendingList.length > 0);
  }

  function pendingStatus(item, now = Date.now(), currentUrl = '') {
    if (!item || typeof item !== 'object') return { status: 'empty', label: '' };
    if (item.blockedReason === 'ambiguous_source') {
      return { status: 'ambiguous-source', label: '源会话不明确(已拦截防串台)', remainingMs: 0 };
    }
    if (item.blockedReason === 'missing_source_session' || (!item.targetChatUrl && item.threadId !== 'local-test')) {
      return { status: 'missing-source', label: '缺少源会话(已拦截防串台)', remainingMs: 0 };
    }
    const remainingMs = cooldownRemainingMs(item, now);
    if (remainingMs > 0) {
      return { status: 'cooldown', label: `冷却中 ${Math.ceil(remainingMs / 1000)}s`, remainingMs };
    }
    if (matchesTargetChat(item.targetChatUrl, currentUrl)) {
      return { status: 'on-target', label: '当前会话匹配，准备发送', remainingMs: 0 };
    }
    return { status: 'ready', label: '待切回', remainingMs: 0 };
  }

  function describePatrolStatus(patrolStatus, pendingList = [], now = Date.now(), options = {}) {
    const pending = Array.isArray(pendingList) ? pendingList : [];
    const status = patrolStatus && typeof patrolStatus === 'object' ? patrolStatus : {};
    const phase = String(status.phase || '').trim();
    const titleOf = (item) => String(
      item?.targetChatTitle || item?.targetChatId || item?.title || item?.targetChatUrl || '目标会话'
    );
    const activeItem = pending.find((item) => String(item?.id || '') === String(status.pendingId || ''))
      || pending[0]
      || null;
    const activeTitle = String(status.targetChatTitle || '') || (activeItem ? titleOf(activeItem) : '目标会话');
    const secsUntil = (deadline) => Math.max(0, Math.ceil((Number(deadline || 0) - now) / 1000));
    const secsSince = (at) => Math.max(0, Math.ceil((now - Number(at || 0)) / 1000));

    if (pending.length === 0) {
      if (phase === 'sent') {
        return {
          phase: 'sent',
          label: `已发送（${String(status.targetChatTitle || status.lastTargetTitle || '目标会话')}）${status.updatedAt ? ` · ${new Date(Number(status.updatedAt)).toLocaleTimeString('zh-CN', { hour12: false })}` : ''}`,
          remainingMs: 0,
          activePendingId: '',
          targetChatTitle: '',
          countdownDeadline: 0
        };
      }
      if (phase === 'failed' && status.busyReason) {
        return {
          phase: 'failed',
          label: `上次切回失败：${status.busyReason}`,
          remainingMs: 0,
          activePendingId: '',
          targetChatTitle: '',
          countdownDeadline: 0
        };
      }
      return {
        phase: 'idle',
        label: '暂无待回调',
        remainingMs: 0,
        activePendingId: '',
        targetChatTitle: '',
        countdownDeadline: 0
      };
    }

    const routablePending = pending.filter((item) => (
      !item?.blockedReason && Boolean(normalizeChatUrl(item?.targetChatUrl) || parseGeminiUrl(item?.targetChatUrl))
    ));
    if (routablePending.length === 0) {
      const missingItem = pending[0];
      const isAmbiguous = missingItem?.blockedReason === 'ambiguous_source';
      return {
        phase: 'blocked',
        label: isAmbiguous
          ? '源会话不明确（ambiguous_source），已拦截防串台'
          : '缺少发起会话 sourceUrl（missing_source_session），已拦截防串台',
        remainingMs: 0,
        countdownDeadline: 0,
        busyReason: isAmbiguous
          ? '源会话不明确（ambiguous_source）'
          : '缺少发起会话 sourceUrl（missing_source_session）',
        activePendingId: String(missingItem?.id || ''),
        targetChatTitle: titleOf(missingItem)
      };
    }

    const nextPatrolIn = secsUntil(status.nextPatrolAt);
    const cooldownItem = routablePending.find((item) => cooldownRemainingMs(item, now) > 0);
    const cooldownSec = cooldownItem ? Math.ceil(cooldownRemainingMs(cooldownItem, now) / 1000) : 0;
    const targetFor = status.pendingId ? activeTitle : titleOf(routablePending.find((item) => cooldownRemainingMs(item, now) <= 0) || routablePending[0]);

    if (phase === 'countdown' && Number(status.countdownDeadline) > now) {
      return {
        phase: 'countdown',
        label: `${Math.max(1, secsUntil(status.countdownDeadline))}s 后自动切回「${activeTitle}」并发送 [可取消]`,
        remainingMs: Math.max(0, Number(status.countdownDeadline) - now),
        countdownDeadline: Number(status.countdownDeadline),
        activePendingId: String(status.pendingId || activeItem?.id || ''),
        targetChatTitle: activeTitle
      };
    }
    if (phase === 'switching') {
      return {
        phase: 'switching',
        label: `正在切回「${activeTitle}」…`,
        remainingMs: 0,
        countdownDeadline: 0,
        activePendingId: String(status.pendingId || activeItem?.id || ''),
        targetChatTitle: activeTitle
      };
    }
    if (phase === 'delivering') {
      return {
        phase: 'delivering',
        label: `正在向「${activeTitle}」发送待回调…`,
        remainingMs: 0,
        countdownDeadline: 0,
        activePendingId: String(status.pendingId || activeItem?.id || ''),
        targetChatTitle: activeTitle
      };
    }
    if (phase === 'checking') {
      return {
        phase: 'checking',
        label: `正在检查空闲状态…${nextPatrolIn > 0 ? `（下次检测 ${nextPatrolIn}s）` : ''}`,
        remainingMs: nextPatrolIn * 1000,
        countdownDeadline: 0,
        activePendingId: String(status.pendingId || ''),
        targetChatTitle: targetFor
      };
    }
    if (phase === 'failed' || (status.busyReason && phase === 'failed')) {
      const reason = String(status.busyReason || '上次切回失败');
      const nextIn = nextPatrolIn > 0 ? ` · 下次检测 ${nextPatrolIn}s` : '';
      return {
        phase: 'failed',
        label: `上次切回失败：${reason}${nextIn}`,
        remainingMs: Math.max(0, Number(status.nextPatrolAt || 0) - now),
        countdownDeadline: 0,
        busyReason: reason,
        activePendingId: String(status.pendingId || activeItem?.id || ''),
        targetChatTitle: targetFor
      };
    }
    if (phase === 'waiting-busy' || (status.busyReason && ['blocked', 'waiting-busy'].includes(phase))) {
      const reason = String(status.busyReason || '页面忙碌');
      const busyWithCooldown = cooldownSec > 0 ? ` · 冷却剩余 ${cooldownSec}s` : '';
      const nextIn = nextPatrolIn > 0 ? ` · 下次检测 ${nextPatrolIn}s` : '';
      return {
        phase: 'waiting-busy',
        label: `等待空闲：${reason}（不会覆盖输入）${busyWithCooldown}${nextIn}`,
        remainingMs: Math.max(0, Number(status.nextPatrolAt || 0) - now),
        countdownDeadline: 0,
        busyReason: reason,
        activePendingId: String(status.pendingId || activeItem?.id || ''),
        targetChatTitle: targetFor
      };
    }
    if (cooldownSec > 0 && pending.every((item) => cooldownRemainingMs(item, now) > 0)) {
      return {
        phase: 'cooldown',
        label: `冷却中 ${cooldownSec}s，冷却结束后再切回发送`,
        remainingMs: cooldownSec * 1000,
        countdownDeadline: 0,
        activePendingId: cooldownItem?.id || '',
        targetChatTitle: titleOf(cooldownItem)
      };
    }
    if (phase === 'blocked') {
      const reason = String(status.busyReason || '等待重试');
      return {
        phase: 'blocked',
        label: `${reason}${nextPatrolIn > 0 ? ` · 下次检测 ${nextPatrolIn}s` : ''}`,
        remainingMs: Math.max(0, Number(status.nextPatrolAt || 0) - now),
        countdownDeadline: 0,
        busyReason: String(status.busyReason || ''),
        activePendingId: String(status.pendingId || activeItem?.id || ''),
        targetChatTitle: targetFor
      };
    }
    return {
      phase: phase || 'ready',
      label: `待切回「${targetFor}」${nextPatrolIn > 0 ? ` · 下次检测 ${nextPatrolIn}s` : ''}`,
      remainingMs: Math.max(0, Number(status.nextPatrolAt || 0) - now),
      countdownDeadline: 0,
      activePendingId: String(status.pendingId || activeItem?.id || ''),
      targetChatTitle: targetFor
    };
  }

  return {
    MAX_THREAD_ROUTES,
    MAX_PENDING_CALLBACKS,
    PATROL_INTERVAL_MS,
    SWITCH_COUNTDOWN_MS,
    INTERRUPT_COOLDOWN_MS,
    RECENT_ACTIVITY_IDLE_MS,
    DEFAULT_BUSY_GUARD_SETTINGS,
    normalizeBusyGuardSettings,
    extractChatId,
    normalizeChatUrl,
    matchesTargetChat,
    cleanTabTitle,
    upsertThreadRoute,
    resolveTargetChat,
    selectTargetGeminiTab,
    pendingDedupKey,
    upsertPendingCallback,
    removePendingCallback,
    updatePendingCallback,
    markPendingCooldown,
    findNextReadyPending,
    cooldownRemainingMs,
    getBusyReasons,
    isIdleAllowed,
    shouldShowPendingIndicator,
    pendingStatus,
    describePatrolStatus
  };
});
