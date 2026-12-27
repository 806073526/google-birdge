import { extractChatId, normalizeChatUrl } from './route-queue.js';

export const GEMINI_APP_URL = 'https://gemini.google.com/app';
export const REVERSE_DISPATCH_DOM_STABLE_MS = 5000;
export const REVERSE_DISPATCH_GRACE_MS = 3000;

export function isGeminiLoginRedirectUrl(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  if (host === 'accounts.google.com' || host.endsWith('.accounts.google.com')) {
    return true;
  }
  if (host === 'myaccount.google.com' || host === 'gds.google.com') {
    return true;
  }
  if (host === 'gemini.google.com' && (/\/signin\b|\/servicelogin\b|\/auth\b/i.test(pathname))) {
    return true;
  }
  if (host !== 'gemini.google.com' && (
    pathname.includes('servicelogin')
    || pathname.includes('signin')
    || pathname.includes('accounts')
  )) {
    return true;
  }
  return false;
}

export function filterUnseenDispatchedTasks(tasks, { seenTaskIds = [], inFlightTaskIds = new Set() } = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) return [];
  const seenSet = seenTaskIds && typeof seenTaskIds.has === 'function'
    ? seenTaskIds
    : new Set(Array.isArray(seenTaskIds) ? seenTaskIds : []);
  const inFlightSet = inFlightTaskIds && typeof inFlightTaskIds.has === 'function'
    ? inFlightTaskIds
    : new Set(Array.isArray(inFlightTaskIds) ? inFlightTaskIds : []);
  const batchSeen = new Set();
  const out = [];
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const taskId = String(task.taskId || '').trim();
    if (!taskId) continue;
    if (seenSet.has(taskId) || inFlightSet.has(taskId) || batchSeen.has(taskId)) continue;
    if (task.status && String(task.status).toLowerCase() !== 'dispatched') continue;
    batchSeen.add(taskId);
    out.push(task);
  }
  return out;
}

export function selectGeminiWorkerTabAction({
  mode = 'new_chat',
  targetChatUrl = '',
  tabs = [],
  storedWorkerTabId = null,
  activeWorkerTabIds = new Set()
} = {}) {
  const cleanMode = String(mode || 'new_chat').trim().toLowerCase();
  const busySet = activeWorkerTabIds && typeof activeWorkerTabIds.has === 'function'
    ? activeWorkerTabIds
    : new Set(Array.isArray(activeWorkerTabIds) ? activeWorkerTabIds : []);
  const normalizedTargetUrl = normalizeChatUrl(targetChatUrl || '');
  const targetChatId = extractChatId(normalizedTargetUrl || targetChatUrl || '');
  const safeTabs = Array.isArray(tabs) ? tabs : [];

  if (targetChatId && normalizedTargetUrl) {
    const matchingTabs = safeTabs.filter((tab) => {
      if (!tab || isGeminiLoginRedirectUrl(tab.url)) return false;
      const tabChatUrl = normalizeChatUrl(tab.url || '');
      const tabChatId = extractChatId(tabChatUrl || tab.url || '');
      return Boolean(tabChatId && tabChatId === targetChatId);
    });
    if (matchingTabs.length > 0) {
      const existing = matchingTabs.find((tab) => !busySet.has(Number(tab.id)) && tab.active)
        || matchingTabs.find((tab) => !busySet.has(Number(tab.id)))
        || matchingTabs[0];
      return {
        action: 'reuse',
        tabId: existing.id,
        needsNavigate: false,
        url: normalizedTargetUrl,
        targetChatId,
        targetChatUrl: normalizedTargetUrl,
        isTargetChatTab: true,
        workerBusy: busySet.has(Number(existing.id))
      };
    }
    return {
      action: 'create',
      tabId: null,
      active: false,
      autoDiscardable: false,
      url: normalizedTargetUrl,
      targetChatId,
      targetChatUrl: normalizedTargetUrl,
      isTargetChatTab: false
    };
  }

  if (cleanMode === 'reuse_worker' && storedWorkerTabId) {
    const existing = safeTabs.find((tab) => (
      tab
      && Number(tab.id) === Number(storedWorkerTabId)
      && !busySet.has(Number(tab.id))
      && !isGeminiLoginRedirectUrl(tab.url)
    ));
    if (existing) {
      let isGeminiHost = false;
      try {
        const parsed = new URL(String(existing.url || ''));
        isGeminiHost = parsed.protocol === 'https:' && parsed.hostname === 'gemini.google.com';
      } catch {
        isGeminiHost = false;
      }
      return {
        action: 'reuse',
        tabId: existing.id,
        needsNavigate: !isGeminiHost,
        url: isGeminiHost ? existing.url : GEMINI_APP_URL
      };
    }
  }

  return {
    action: 'create',
    tabId: null,
    active: false,
    autoDiscardable: false,
    url: GEMINI_APP_URL
  };
}

export function extractAckChatInfo(rawUrl) {
  const chatUrl = normalizeChatUrl(rawUrl || '');
  const chatId = extractChatId(chatUrl || rawUrl || '');
  return { chatId, chatUrl };
}

export function createDomFallbackTracker({
  baselineText = '',
  baselineCount = 0,
  stableMs = REVERSE_DISPATCH_DOM_STABLE_MS,
  graceMs = REVERSE_DISPATCH_GRACE_MS
} = {}) {
  let sawActivity = false;
  let lastText = '';
  let stableSince = 0;
  let graceUntil = 0;
  let triggered = false;

  return {
    step({ generating = false, latestText = '', messageCount = 0, nowMs = Date.now() } = {}) {
      if (triggered) {
        return { ready: false, state: 'triggered' };
      }
      const cleanText = String(latestText || '').trim();
      const count = Number(messageCount) || 0;
      const hasNewResponse = Boolean(
        cleanText && (count > baselineCount || cleanText !== String(baselineText || '').trim())
      );

      if (generating) {
        sawActivity = true;
        stableSince = 0;
        graceUntil = 0;
        lastText = cleanText;
        return { ready: false, state: 'generating' };
      }

      if (hasNewResponse) {
        sawActivity = true;
      }

      if (!sawActivity || !cleanText) {
        stableSince = 0;
        graceUntil = 0;
        return { ready: false, state: 'waiting-response' };
      }

      if (cleanText !== lastText) {
        lastText = cleanText;
        stableSince = nowMs;
        graceUntil = 0;
        return { ready: false, state: 'stabilizing' };
      }

      if (!stableSince) {
        stableSince = nowMs;
        return { ready: false, state: 'stabilizing' };
      }

      if (nowMs - stableSince < stableMs) {
        return { ready: false, state: 'stabilizing', elapsedMs: nowMs - stableSince };
      }

      if (!graceUntil) {
        graceUntil = nowMs + graceMs;
        return { ready: false, state: 'grace', graceRemainingMs: graceMs };
      }

      if (nowMs < graceUntil) {
        return { ready: false, state: 'grace', graceRemainingMs: graceUntil - nowMs };
      }

      triggered = true;
      return { ready: true, state: 'ready', text: cleanText };
    },
    isTriggered() {
      return triggered;
    }
  };
}
