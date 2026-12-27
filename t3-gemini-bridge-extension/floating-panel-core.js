(function initFloatingPanelCore(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.T3FloatingPanelCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createFloatingPanelCore() {
  const MAX_LOCAL_FEED_ITEMS = 16;
  const MAX_DISPLAY_FEED_ITEMS = 8;
  const DEFAULT_PANEL_TOP = 84;
  const DEFAULT_PANEL_RIGHT = 16;
  const DEFAULT_PANEL_WIDTH = 304;

  function parseEventTimestampMs(event) {
    if (!event || typeof event !== 'object') return 0;
    for (const candidate of [event.createdAtMs, event.at, event.timestamp, event.createdAt]) {
      const numeric = Number(candidate);
      if (Number.isFinite(numeric) && numeric > 0) return numeric;
      if (typeof candidate === 'string' && candidate.trim()) {
        const parsed = Date.parse(candidate.trim());
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
    }
    const raw = String(event.time || '').trim();
    if (!raw) return 0;
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(raw);
    if (m) {
      const dt = new Date(
        Number(m[1]),
        Number(m[2]) - 1,
        Number(m[3]),
        Number(m[4]),
        Number(m[5]),
        Number(m[6])
      );
      const ms = dt.getTime();
      if (Number.isFinite(ms)) return ms;
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function formatShortTime(value) {
    if (!value) return '';
    if (typeof value === 'string' && /^\d{2}:\d{2}(?::\d{2})?$/.test(value.trim())) {
      return value.trim();
    }
    const date = typeof value === 'number' ? new Date(value) : new Date(String(value));
    if (Number.isNaN(date.getTime())) return String(value).slice(0, 8);
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  function truncate(text, maxLen = 72) {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
  }

  function clampPanelPosition(left, top, panelWidth, panelHeight, viewportWidth, viewportHeight, margin = 8) {
    const vw = Math.max(320, Number(viewportWidth) || 1280);
    const vh = Math.max(240, Number(viewportHeight) || 800);
    const pw = Math.max(120, Math.min(vw - margin * 2, Number(panelWidth) || DEFAULT_PANEL_WIDTH));
    const ph = Math.max(36, Math.min(vh - margin * 2, Number(panelHeight) || 40));
    const maxLeft = Math.max(margin, vw - pw - margin);
    const maxTop = Math.max(margin, vh - ph - margin);
    const rawLeft = Number(left);
    const rawTop = Number(top);
    const safeLeft = Math.round(Math.min(maxLeft, Math.max(margin, Number.isFinite(rawLeft) ? rawLeft : margin)));
    const safeTop = Math.round(Math.min(maxTop, Math.max(margin, Number.isFinite(rawTop) ? rawTop : DEFAULT_PANEL_TOP)));
    return { left: safeLeft, top: safeTop };
  }

  function buildPanelTheme(isDark) {
    if (isDark) {
      return {
        panelBg: 'rgba(15, 23, 42, 0.94)',
        panelBorder: 'rgba(148, 163, 184, 0.24)',
        panelText: '#e2e8f0',
        mutedText: '#94a3b8',
        cardBg: 'rgba(30, 41, 59, 0.76)',
        cardBorder: 'rgba(148, 163, 184, 0.18)',
        headerBorder: 'rgba(148, 163, 184, 0.18)',
        btnBg: 'rgba(30, 41, 59, 0.92)',
        btnHoverBg: 'rgba(51, 65, 85, 0.96)',
        btnText: '#e2e8f0',
        tabActiveBg: 'rgba(59, 130, 246, 0.26)',
        tabActiveText: '#93c5fd',
        shadow: '0 10px 28px rgba(2, 6, 23, 0.45)'
      };
    }
    return {
      panelBg: 'rgba(255, 255, 255, 0.95)',
      panelBorder: 'rgba(15, 23, 42, 0.14)',
      panelText: '#0f172a',
      mutedText: '#475569',
      cardBg: 'rgba(241, 245, 249, 0.88)',
      cardBorder: 'rgba(15, 23, 42, 0.08)',
      headerBorder: 'rgba(15, 23, 42, 0.1)',
      btnBg: 'rgba(255, 255, 255, 0.96)',
      btnHoverBg: 'rgba(241, 245, 249, 0.98)',
      btnText: '#0f172a',
      tabActiveBg: 'rgba(37, 99, 235, 0.12)',
      tabActiveText: '#1d4ed8',
      shadow: '0 8px 24px rgba(15, 23, 42, 0.12)'
    };
  }

  function describeSseChannelState(sseStatus = {}) {
    const raw = String(sseStatus?.state || 'disconnected').toLowerCase();
    const message = String(sseStatus?.message || '').trim();
    if (raw === 'connected') {
      return {
        state: 'connected',
        label: '已连接',
        tone: 'success',
        message: message || '实时监听中'
      };
    }
    if (raw === 'connecting') {
      return {
        state: 'connecting',
        label: '连接中',
        tone: 'warn',
        message: message || '正在连接本机 SSE 服务'
      };
    }
    if (raw === 'reconnecting') {
      return {
        state: 'reconnecting',
        label: '重连中',
        tone: 'warn',
        message: message || '连接中断，正在重试'
      };
    }
    return {
      state: 'disconnected',
      label: '未连接',
      tone: 'error',
      message: message || '未连接或未配置本机服务'
    };
  }

  function summarizePanelHeaderBadge(summary = {}) {
    const channel = describeSseChannelState(summary?.sseStatus);
    const running = Number(summary?.runningTasksCount) || 0;
    const pending = Number(summary?.pendingCount) || 0;
    if (channel.state !== 'connected') {
      return channel.label;
    }
    const parts = [];
    if (running > 0) parts.push(`运行 ${running}`);
    if (pending > 0) parts.push(`待回 ${pending}`);
    return parts.length > 0 ? parts.join(' · ') : '已连接';
  }

  function normalizeRemoteEvent(event) {
    if (!event || typeof event !== 'object') return null;
    const rawProvider = String(event.provider || event.source || '').toLowerCase();
    const isOrca = rawProvider === 'orca' || String(event.threadId || '').startsWith('orca:');
    const status = String(event.status || '').toUpperCase();
    const tag = isOrca ? 'Orca' : (rawProvider === 'gemini-web' ? '网页' : 'T3');
    const title = truncate(event.title || event.threadTitle || event.sessionId || event.threadId || '回调通知', 44);
    const detail = truncate(event.summary || event.message || '', 72);
    const ts = parseEventTimestampMs(event);
    const tone = /FAIL|ERROR|TIMEOUT/i.test(status)
      ? 'error'
      : (/COMPLET|DONE|SUCCESS/i.test(status) ? 'success' : 'info');
    return {
      id: String(event.eventId || `${tag}:${event.time || ts}:${title}`),
      category: 'callback',
      time: formatShortTime(event.time || ts),
      ts,
      createdAtMs: ts,
      tag,
      status,
      title,
      detail,
      tone
    };
  }

  function buildClientStatusItems(summary = {}, nowMs = Date.now()) {
    const items = [];
    const detail = summary?.runningTasksDetail || {};
    const channel = describeSseChannelState(summary?.sseStatus);
    const sseAt = Number(summary?.sseStatus?.at) || 0;
    const t3Count = Number(detail.t3) || 0;
    const orcaCount = Number(detail.orca) || 0;
    const orcaWatch = Number(detail.orcaWatching) || 0;
    const jobsCount = Number(detail.jobs) || 0;
    const revRunning = Number(summary?.geminiWebRunning ?? detail.geminiWebRunning) || 0;
    const revQueued = Number(summary?.geminiWebQueued ?? detail.geminiWebQueued) || 0;

    if (channel.state !== 'connected') {
      const titleMap = {
        connecting: '本机通道连接中',
        reconnecting: '本机通道重连中',
        disconnected: '本机通道未连接'
      };
      items.push({
        id: `client:sse:${channel.state}`,
        category: 'client',
        ts: sseAt || nowMs,
        time: formatShortTime(sseAt),
        tag: 'SSE',
        status: channel.state.toUpperCase(),
        title: titleMap[channel.state] || '本机通道未连接',
        detail: truncate(channel.message || '等待 local-dev-mcp 恢复', 72),
        tone: channel.state === 'disconnected' ? 'error' : 'warn'
      });
    }
    if (orcaCount > 0 || orcaWatch > 0) {
      items.push({
        id: `client:orca:${orcaCount}:${orcaWatch}`,
        category: 'client',
        ts: nowMs - 1,
        time: '实时',
        tag: 'Orca',
        status: 'ACTIVE',
        title: `Orca 执行中 ${orcaCount} · 观察窗口 ${orcaWatch}`,
        detail: '本地 Orca 会话正在运行或等待二轮汇报',
        tone: 'info'
      });
    }
    if (t3Count > 0 || jobsCount > 0) {
      items.push({
        id: `client:t3:${t3Count}:${jobsCount}`,
        category: 'client',
        ts: nowMs - 2,
        time: '实时',
        tag: 'T3',
        status: 'ACTIVE',
        title: `T3 线程 ${t3Count} · 后台任务 ${jobsCount}`,
        detail: '本地客户端有活跃任务正在推进',
        tone: 'info'
      });
    }
    if (revRunning > 0 || revQueued > 0) {
      items.push({
        id: `client:reverse:${revRunning}:${revQueued}`,
        category: 'client',
        ts: nowMs - 3,
        time: '实时',
        tag: '反向',
        status: 'ACTIVE',
        title: `反向派单：运行 ${revRunning} · 排队 ${revQueued}`,
        detail: '本地客户端正在调用网页端 Worker 算力',
        tone: 'info'
      });
    }
    return items;
  }

  function buildPendingCallbackItems(pendingList = [], nowMs = Date.now()) {
    if (!Array.isArray(pendingList) || pendingList.length === 0) return [];
    const safeNow = Number(nowMs) > 0 ? Number(nowMs) : Date.now();
    return pendingList.map((item, idx) => {
      const ev = item?.event && typeof item.event === 'object' ? item.event : {};
      const threadId = String(item?.threadId || ev.threadId || '');
      const provider = String(item?.provider || item?.source || ev.provider || ev.source || '').toLowerCase();
      const isOrca = provider === 'orca' || threadId.startsWith('orca:');
      const targetLabel = String(item?.targetChatTitle || item?.targetChatId || item?.targetChatUrl || '').trim();
      const blockedReason = String(item?.blockedReason || '').trim();
      const isAmbiguousSource = blockedReason === 'ambiguous_source';
      const isMissingSource = blockedReason === 'missing_source_session'
        || (!isAmbiguousSource && !item?.targetChatUrl && Boolean(threadId) && threadId !== 'local-test' && !ev.targetChatUrl);
      const isBlockedSource = isAmbiguousSource || isMissingSource;
      const cooldownUntil = Number(item?.cooldownUntil) || 0;
      const remainingMs = Math.max(0, cooldownUntil - safeNow);
      const cooldownSec = remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;

      let time = '待投递';
      let status = 'PENDING';
      let tone = 'info';
      let detail = '';

      if (isAmbiguousSource) {
        time = '已拦截';
        status = 'BLOCKED';
        tone = 'error';
        detail = '已拦截防串台：源会话不明确（ambiguous_source）';
      } else if (isMissingSource) {
        time = '已拦截';
        status = 'BLOCKED';
        tone = 'error';
        detail = '已拦截防串台：缺少源会话（missing_source_session）';
      } else if (cooldownSec > 0) {
        time = `冷却 ${cooldownSec}s`;
        status = 'COOLDOWN';
        tone = 'warn';
        detail = targetLabel
          ? `目标：${targetLabel} · 冷却中 ${cooldownSec}s`
          : `冷却中 ${cooldownSec}s，等待自动重试`;
      } else if (targetLabel) {
        detail = `目标：${targetLabel}`;
      } else {
        detail = item?.lastReason || ev.summary || '等待当前页空闲或切回目标会话投递';
      }

      const ts = Number(item?.createdAt || item?.enqueuedAt || parseEventTimestampMs(ev) || 0) || safeNow;
      return {
        id: `pending:${item?.id || item?.callbackId || ev.eventId || idx}`,
        category: 'callback',
        ts,
        createdAtMs: ts,
        time,
        tag: isOrca ? 'Orca' : 'T3',
        status,
        title: truncate(item?.title || ev.title || ev.threadTitle || threadId || '待回调消息', 44),
        detail: truncate(detail, 72),
        tone
      };
    });
  }

  function buildCategorizedFeeds({
    summary = {},
    localItems = [],
    remoteEvents = [],
    pendingCallbacks = [],
    limitPerCategory = 6,
    nowMs = Date.now()
  } = {}) {
    const cap = Math.max(1, Number(limitPerCategory) || 6);
    const clientItems = [];
    const callbackItems = [];
    const seenClient = new Set();
    const seenCallback = new Set();

    for (const item of buildClientStatusItems(summary, nowMs)) {
      if (seenClient.has(item.id)) continue;
      seenClient.add(item.id);
      clientItems.push(item);
    }
    for (const item of localItems || []) {
      if (!item) continue;
      const cat = item.category === 'callback' ? 'callback' : 'client';
      const normalized = {
        id: String(item.id || `${item.tag}:${item.time}:${item.title}`),
        category: cat,
        time: formatShortTime(item.time || item.ts),
        ts: Number(item.ts) || 0,
        tag: String(item.tag || '本页'),
        status: String(item.status || ''),
        title: truncate(item.title || '', 44),
        detail: truncate(item.detail || '', 72),
        tone: String(item.tone || 'info')
      };
      if (cat === 'callback') {
        if (!seenCallback.has(normalized.id)) {
          seenCallback.add(normalized.id);
          callbackItems.push(normalized);
        }
      } else if (!seenClient.has(normalized.id)) {
        seenClient.add(normalized.id);
        clientItems.push(normalized);
      }
    }

    for (const item of buildPendingCallbackItems(pendingCallbacks, nowMs)) {
      if (seenCallback.has(item.id)) continue;
      seenCallback.add(item.id);
      callbackItems.push(item);
    }
    for (const raw of remoteEvents || []) {
      const normalized = normalizeRemoteEvent(raw);
      if (!normalized || seenCallback.has(normalized.id)) continue;
      seenCallback.add(normalized.id);
      callbackItems.push(normalized);
    }

    clientItems.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    callbackItems.sort((a, b) => (b.ts || 0) - (a.ts || 0));

    return {
      client: clientItems.slice(0, cap),
      callback: callbackItems.slice(0, cap),
      clientTotal: clientItems.length,
      callbackTotal: callbackItems.length
    };
  }

  function createLocalFeedBuffer(maxItems = MAX_LOCAL_FEED_ITEMS) {
    const cap = Math.max(4, Number(maxItems) || MAX_LOCAL_FEED_ITEMS);
    const items = [];
    let seq = 0;
    return {
      push(entry = {}) {
        const ts = Number(entry.ts) || Date.now();
        seq += 1;
        items.unshift({
          id: entry.id || `local:${ts}:${seq}`,
          category: entry.category === 'callback' ? 'callback' : 'client',
          ts,
          time: formatShortTime(ts),
          tag: String(entry.tag || '本页'),
          status: String(entry.status || ''),
          title: truncate(entry.title || '', 44),
          detail: truncate(entry.detail || '', 72),
          tone: String(entry.tone || 'info')
        });
        if (items.length > cap) items.length = cap;
        return items.slice();
      },
      list() {
        return items.slice();
      },
      clear() {
        items.length = 0;
      }
    };
  }

  return {
    MAX_LOCAL_FEED_ITEMS,
    MAX_DISPLAY_FEED_ITEMS,
    DEFAULT_PANEL_TOP,
    DEFAULT_PANEL_RIGHT,
    DEFAULT_PANEL_WIDTH,
    parseEventTimestampMs,
    formatShortTime,
    truncate,
    clampPanelPosition,
    buildPanelTheme,
    describeSseChannelState,
    summarizePanelHeaderBadge,
    normalizeRemoteEvent,
    buildClientStatusItems,
    buildPendingCallbackItems,
    buildCategorizedFeeds,
    createLocalFeedBuffer
  };
});
