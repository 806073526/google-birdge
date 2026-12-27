import {
  DEFAULT_BUSY_GUARD_SETTINGS,
  normalizeBusyGuardSettings,
  upsertThreadRoute,
  upsertPendingCallback,
  removePendingCallback,
  updatePendingCallback,
  markPendingCooldown
} from './route-queue.js';
import {
  addConsumedKeys,
  claimPendingCallback,
  consumePendingCallback,
  finalizeStalePendingClaims,
  isConsumed,
  releasePendingClaim,
  removeLocalTestPending,
  samePendingIdentity
} from './pending-consumption.js';

let pendingWriteChain = Promise.resolve();

function withPendingWriteLock(task) {
  const next = pendingWriteChain.then(task, task);
  pendingWriteChain = next.catch(() => {});
  return next;
}

const DEFAULT_AUTO_CONTINUE_MAX_STREAK = 2000;
const MAX_AUTO_CONTINUE_MAX_STREAK = 2000;
const LEGACY_AUTO_CONTINUE_MAX_STREAK = 20;
const AUTO_CONTINUE_MIGRATED_KEY = 'autoContinueMaxStreakV2000Migrated';

const DEFAULT_SETTINGS = {
  serverUrl: 'http://127.0.0.1:18080',
  localEventToken: '',
  mode: 'semi',
  maxAutoPerThread: 5,
  boundTabId: null,
  boundTabUrl: '',
  autoContinueEnabled: true,
  autoContinueMaxStreak: DEFAULT_AUTO_CONTINUE_MAX_STREAK,
  autoApproveEnabled: true,
  bridgePanelVisible: true,
  bridgePanelCollapsed: false,
  bridgePanelPosition: null,
  autoMentionEnabled: true,
  autoMentionToolName: 'Local Windows Dev Mcp',
  autoAppendChatAnchor: true,
  busyGuardSettings: { ...DEFAULT_BUSY_GUARD_SETTINGS }
};

export function normalizeAutoContinueMaxStreak(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric === 0) return DEFAULT_AUTO_CONTINUE_MAX_STREAK;
  return Math.min(MAX_AUTO_CONTINUE_MAX_STREAK, Math.max(1, Math.round(numeric)));
}

export async function getSettings() {
  const stored = await chrome.storage.local.get([...Object.keys(DEFAULT_SETTINGS), AUTO_CONTINUE_MIGRATED_KEY]);
  let resolvedMaxStreak = DEFAULT_AUTO_CONTINUE_MAX_STREAK;
  const hasStoredMaxStreak = stored.autoContinueMaxStreak !== undefined && stored.autoContinueMaxStreak !== null && stored.autoContinueMaxStreak !== '';
  if (stored[AUTO_CONTINUE_MIGRATED_KEY] !== true) {
    const migrationPatch = { [AUTO_CONTINUE_MIGRATED_KEY]: true };
    if (!hasStoredMaxStreak || Number(stored.autoContinueMaxStreak) === LEGACY_AUTO_CONTINUE_MAX_STREAK) {
      resolvedMaxStreak = DEFAULT_AUTO_CONTINUE_MAX_STREAK;
      if (hasStoredMaxStreak) {
        migrationPatch.autoContinueMaxStreak = DEFAULT_AUTO_CONTINUE_MAX_STREAK;
      }
    } else {
      resolvedMaxStreak = normalizeAutoContinueMaxStreak(stored.autoContinueMaxStreak);
    }
    try {
      await chrome.storage.local.set(migrationPatch);
    } catch {
      // Ignore storage write failures during read migration.
    }
  } else if (hasStoredMaxStreak) {
    resolvedMaxStreak = normalizeAutoContinueMaxStreak(stored.autoContinueMaxStreak);
  }
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    autoContinueMaxStreak: resolvedMaxStreak,
    busyGuardSettings: normalizeBusyGuardSettings(stored.busyGuardSettings)
  };
}

export async function saveSettings(patch) {
  const nextPatch = { ...(patch || {}) };
  if (Object.prototype.hasOwnProperty.call(nextPatch, 'autoContinueMaxStreak')) {
    nextPatch.autoContinueMaxStreak = normalizeAutoContinueMaxStreak(nextPatch.autoContinueMaxStreak);
    nextPatch[AUTO_CONTINUE_MIGRATED_KEY] = true;
  }
  if (nextPatch.busyGuardSettings) {
    nextPatch.busyGuardSettings = normalizeBusyGuardSettings(nextPatch.busyGuardSettings);
  }
  await chrome.storage.local.set(nextPatch);
  return getSettings();
}

export async function getBusyGuardSettings() {
  const stored = await chrome.storage.local.get('busyGuardSettings');
  return normalizeBusyGuardSettings(stored.busyGuardSettings);
}

export async function saveBusyGuardSettings(patch) {
  const current = await getBusyGuardSettings();
  const next = normalizeBusyGuardSettings({ ...current, ...(patch || {}) });
  await chrome.storage.local.set({ busyGuardSettings: next });
  return next;
}

export async function getThreadRoutes() {
  const stored = await chrome.storage.local.get('threadRoutes');
  const routes = stored.threadRoutes;
  return routes && typeof routes === 'object' && !Array.isArray(routes) ? routes : {};
}

export async function recordThreadRoute(threadId, route) {
  if (!threadId) return await getThreadRoutes();
  const current = await getThreadRoutes();
  const threadRoutes = upsertThreadRoute(current, threadId, route);
  await chrome.storage.local.set({ threadRoutes });
  return threadRoutes;
}

export async function getPendingCallbacks() {
  const stored = await chrome.storage.local.get('pendingCallbacks');
  return Array.isArray(stored.pendingCallbacks) ? stored.pendingCallbacks : [];
}

export async function getConsumedPendingKeys() {
  const stored = await chrome.storage.local.get('consumedPendingKeys');
  return Array.isArray(stored.consumedPendingKeys) ? stored.consumedPendingKeys : [];
}

export async function isPendingCallbackConsumed(item) {
  if (!item) return false;
  const consumedKeys = await getConsumedPendingKeys();
  return isConsumed(consumedKeys, item);
}

export async function markPendingCallbackConsumed(item) {
  if (!item) return [];
  return withPendingWriteLock(async () => {
    const consumedKeys = await getConsumedPendingKeys();
    const next = addConsumedKeys(consumedKeys, item);
    await chrome.storage.local.set({ consumedPendingKeys: next });
    return next;
  });
}

export async function savePendingCallbacks(pendingCallbacks) {
  const list = Array.isArray(pendingCallbacks) ? pendingCallbacks : [];
  await chrome.storage.local.set({ pendingCallbacks: list });
  return list;
}

export async function upsertPendingCallbackRecord(entry) {
  return withPendingWriteLock(async () => {
    const stored = await chrome.storage.local.get(['pendingCallbacks', 'consumedPendingKeys']);
    const current = Array.isArray(stored.pendingCallbacks) ? stored.pendingCallbacks : [];
    const consumedKeys = Array.isArray(stored.consumedPendingKeys) ? stored.consumedPendingKeys : [];
    if (isConsumed(consumedKeys, entry)) return current;
    const pendingCallbacks = upsertPendingCallback(current, entry);
    await chrome.storage.local.set({ pendingCallbacks });
    return pendingCallbacks;
  });
}

export async function deletePendingCallbackRecord(id) {
  return withPendingWriteLock(async () => {
    const current = await getPendingCallbacks();
    const pendingCallbacks = removePendingCallback(current, id);
    await chrome.storage.local.set({ pendingCallbacks });
    return pendingCallbacks;
  });
}

export async function patchPendingCallbackRecord(id, patch) {
  return withPendingWriteLock(async () => {
    const current = await getPendingCallbacks();
    const pendingCallbacks = updatePendingCallback(current, id, patch);
    await chrome.storage.local.set({ pendingCallbacks });
    return pendingCallbacks;
  });
}

export async function setPendingCallbackCooldown(id, cooldownMsOrUntil) {
  return withPendingWriteLock(async () => {
    const current = await getPendingCallbacks();
    const pendingCallbacks = markPendingCooldown(current, id, cooldownMsOrUntil);
    await chrome.storage.local.set({ pendingCallbacks });
    return pendingCallbacks;
  });
}

export async function claimPendingCallbackRecord(item) {
  return withPendingWriteLock(async () => {
    const stored = await chrome.storage.local.get(['pendingCallbacks', 'consumedPendingKeys']);
    const current = Array.isArray(stored.pendingCallbacks) ? stored.pendingCallbacks : [];
    const consumedKeys = Array.isArray(stored.consumedPendingKeys) ? stored.consumedPendingKeys : [];
    if (isConsumed(consumedKeys, item)) {
      const remaining = current.filter((entry) => !samePendingIdentity(entry, item));
      if (remaining.length !== current.length) {
        await chrome.storage.local.set({ pendingCallbacks: remaining });
      }
      return { claimed: false, reason: 'already-consumed', item: null, list: remaining };
    }
    const result = claimPendingCallback(current, item, Date.now());
    if (result.claimed) {
      await chrome.storage.local.set({ pendingCallbacks: result.list });
    }
    return result;
  });
}

export async function finalizeStalePendingClaimsRecord() {
  return withPendingWriteLock(async () => {
    const stored = await chrome.storage.local.get(['pendingCallbacks', 'consumedPendingKeys']);
    const current = Array.isArray(stored.pendingCallbacks) ? stored.pendingCallbacks : [];
    const consumedKeys = Array.isArray(stored.consumedPendingKeys) ? stored.consumedPendingKeys : [];
    const { remaining, consumedKeys: nextConsumedKeys, discarded } = finalizeStalePendingClaims(current, consumedKeys);
    if (discarded.length > 0) {
      await chrome.storage.local.set({
        pendingCallbacks: remaining,
        consumedPendingKeys: nextConsumedKeys
      });
    }
    return { pendingCallbacks: remaining, consumedKeys: nextConsumedKeys, discarded };
  });
}

export async function releasePendingCallbackClaim(item) {
  return withPendingWriteLock(async () => {
    const current = await getPendingCallbacks();
    const pendingCallbacks = releasePendingClaim(current, item);
    await chrome.storage.local.set({ pendingCallbacks });
    return pendingCallbacks;
  });
}

export async function consumePendingCallbackRecord(item) {
  return withPendingWriteLock(async () => {
    const stored = await chrome.storage.local.get(['pendingCallbacks', 'consumedPendingKeys']);
    const current = Array.isArray(stored.pendingCallbacks) ? stored.pendingCallbacks : [];
    const consumedKeys = Array.isArray(stored.consumedPendingKeys) ? stored.consumedPendingKeys : [];
    const { remaining, consumedKeys: nextConsumedKeys } = consumePendingCallback(current, consumedKeys, item);
    await chrome.storage.local.set({ pendingCallbacks: remaining, consumedPendingKeys: nextConsumedKeys });
    return { pendingCallbacks: remaining, consumedKeys: nextConsumedKeys };
  });
}

export async function cleanupLocalTestPendingRecords() {
  return withPendingWriteLock(async () => {
    const current = await getPendingCallbacks();
    const { remaining, removed } = removeLocalTestPending(current);
    if (removed > 0) {
      await chrome.storage.local.set({ pendingCallbacks: remaining });
    }
    return { pendingCallbacks: remaining, removed };
  });
}

export async function getThreadCounts() {
  const stored = await chrome.storage.local.get('threadAutoCounts');
  return stored.threadAutoCounts && typeof stored.threadAutoCounts === 'object' ? stored.threadAutoCounts : {};
}

export async function setThreadCount(threadId, count) {
  const counts = await getThreadCounts();
  if (count > 0) counts[threadId] = count;
  else delete counts[threadId];
  await chrome.storage.local.set({ threadAutoCounts: counts });
  return counts;
}

export async function getRecentEvents() {
  const stored = await chrome.storage.local.get('recentEvents');
  return Array.isArray(stored.recentEvents) ? stored.recentEvents : [];
}

export async function mergeRecentEvents(events) {
  const existing = await getRecentEvents();
  const seen = new Set();
  const merged = [];
  for (const event of [...events, ...existing]) {
    if (!event || typeof event !== 'object' || !event.eventId || seen.has(event.eventId)) continue;
    seen.add(event.eventId);
    merged.push(event);
  }
  const recentEvents = merged.slice(0, 50);
  await chrome.storage.local.set({ recentEvents });
  return recentEvents;
}

export async function markSeenEvent(eventId) {
  if (!eventId) return false;
  const stored = await chrome.storage.local.get('seenEventIds');
  const ids = Array.isArray(stored.seenEventIds) ? stored.seenEventIds : [];
  if (ids.includes(eventId)) return false;
  ids.unshift(eventId);
  await chrome.storage.local.set({ seenEventIds: ids.slice(0, 200) });
  return true;
}

export async function getSeenEventIds() {
  const stored = await chrome.storage.local.get('seenEventIds');
  return Array.isArray(stored.seenEventIds) ? stored.seenEventIds : [];
}

export async function markSeenEventsBatch(eventIds = []) {
  const incoming = (Array.isArray(eventIds) ? eventIds : []).filter((id) => typeof id === 'string' && id.trim());
  if (incoming.length === 0) return getSeenEventIds();
  const existing = await getSeenEventIds();
  const seen = new Set(existing);
  const next = [...existing];
  for (const id of incoming) {
    if (!seen.has(id)) {
      seen.add(id);
      next.unshift(id);
    }
  }
  const trimmed = next.slice(0, 200);
  await chrome.storage.local.set({ seenEventIds: trimmed });
  return trimmed;
}

export async function resetThreadCounts() {
  await chrome.storage.local.set({ threadAutoCounts: {} });
}

export async function getAutoContinueState() {
  const stored = await chrome.storage.local.get(['autoContinueStreak', 'autoContinueLast']);
  return {
    streak: Number(stored.autoContinueStreak) > 0 ? Number(stored.autoContinueStreak) : 0,
    last: stored.autoContinueLast && typeof stored.autoContinueLast === 'object' ? stored.autoContinueLast : null
  };
}

export async function setAutoContinueStreak(streak) {
  const value = Math.max(0, Number(streak) || 0);
  await chrome.storage.local.set({ autoContinueStreak: value });
  return value;
}

export async function bumpAutoContinueStreak(maxStreak) {
  const state = await getAutoContinueState();
  const limit = normalizeAutoContinueMaxStreak(maxStreak);
  const next = Math.min(limit, state.streak + 1);
  await chrome.storage.local.set({ autoContinueStreak: next });
  return next;
}

export async function resetAutoContinueStreak() {
  await chrome.storage.local.set({ autoContinueStreak: 0 });
  return 0;
}

export async function recordAutoContinueResult(result) {
  await chrome.storage.local.set({
    autoContinueLast: { ...result, at: Date.now() }
  });
  return result;
}

export function buildCallbackText(event) {
  const status = String(event?.status || 'unknown').toUpperCase();
  const title = event?.title || '(untitled)';
  const threadId = event?.threadId || 'unknown';
  const isOrca = String(event?.provider || event?.source || '').toLowerCase() === 'orca'
    || String(threadId).startsWith('orca:');
  const sourceChatId = threadId !== 'local-test'
    ? String(event?.sourceChatId || event?.conversationId || '').trim()
    : '';
  const chatRef = sourceChatId ? `, sourceChatId: ${sourceChatId}` : '';
  if (isOrca) {
    const rawSessionId = String(event?.sessionId || String(threadId).replace(/^orca:/, '') || 'unknown').trim();
    let action;
    if (status === 'WAITING') {
      action = '正在等待输入，请通过 Local Windows Dev Mcp 调用 orca_session_show 查看最新结果并回复继续推进。';
    } else if (status === 'FAILED') {
      action = '执行失败，请通过 Local Windows Dev Mcp 调用 orca_session_show 查看错误信息并决定下一步。';
    } else {
      action = '已完成，请通过 Local Windows Dev Mcp 调用 orca_session_show 查看最新结果与变更，并继续推进下一步。';
    }
    return `[Orca回调][${status}] 会话「${title}」(sessionId: ${rawSessionId}${chatRef}) ${action}`;
  }
  let action;
  if (status === 'WAITING') {
    action = '正在等待输入，请通过 Local Windows Dev Mcp 查看最新结果并回复继续推进。';
  } else if (status === 'FAILED') {
    action = '执行失败，请通过 Local Windows Dev Mcp 查看错误信息并决定下一步。';
  } else {
    action = '已完成，请通过 Local Windows Dev Mcp 查看最新结果与变更，并继续推进下一步。';
  }
  return `[T3回调][${status}] 线程「${title}」(threadId: ${threadId}${chatRef}) ${action}`;
}

const SSE_HEARTBEAT_TIMEOUT_MS = 45000;
const SSE_RECONNECT_BASE_MS = 1000;
const SSE_RECONNECT_MAX_MS = 30000;

export function getSseHeartbeatTimeoutMs() {
  return SSE_HEARTBEAT_TIMEOUT_MS;
}

export function computeSseReconnectDelay(attempt = 0, {
  baseMs = SSE_RECONNECT_BASE_MS,
  maxMs = SSE_RECONNECT_MAX_MS,
  jitterRatio = 0
} = {}) {
  const safeAttempt = Math.max(0, Math.floor(Number(attempt) || 0));
  const safeBase = Math.max(100, Number(baseMs) || SSE_RECONNECT_BASE_MS);
  const safeMax = Math.max(safeBase, Number(maxMs) || SSE_RECONNECT_MAX_MS);
  const raw = Math.min(safeMax, safeBase * (2 ** safeAttempt));
  const safeJitter = Math.max(0, Math.min(0.5, Number(jitterRatio) || 0));
  if (safeJitter <= 0) return Math.round(raw);
  const offset = (Math.random() * 2 - 1) * raw * safeJitter;
  return Math.max(100, Math.min(safeMax, Math.round(raw + offset)));
}

export function isSseHeartbeatTimedOut(lastActivityAt, nowMs = Date.now(), timeoutMs = SSE_HEARTBEAT_TIMEOUT_MS) {
  const last = Number(lastActivityAt) || 0;
  if (last <= 0) return false;
  const limit = Math.max(5000, Number(timeoutMs) || SSE_HEARTBEAT_TIMEOUT_MS);
  return (Number(nowMs) - last) > limit;
}

export function parseEventTimestampMs(event) {
  const explicit = Number(event?.createdAtMs);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const raw = String(event?.time || '').trim();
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

export function filterUnconsumedCatchUpEvents(events, {
  seenEventIds = [],
  consumedPendingKeys = [],
  pendingCallbacks = [],
  sinceMs = 0,
  graceMs = 60000
} = {}) {
  if (!Array.isArray(events) || events.length === 0) return [];
  const seenSet = new Set(Array.isArray(seenEventIds) ? seenEventIds : []);
  const consumedList = Array.isArray(consumedPendingKeys) ? consumedPendingKeys : [];
  const pendingList = Array.isArray(pendingCallbacks) ? pendingCallbacks : [];
  const cutoffMs = Number(sinceMs) > 0 ? Math.max(0, Number(sinceMs) - Math.max(0, Number(graceMs) || 0)) : 0;
  const batchSeen = new Set();
  const out = [];

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const eventId = String(event.eventId || '').trim();
    if (!eventId || seenSet.has(eventId) || batchSeen.has(eventId)) continue;
    if (String(event.threadId || '') === 'local-test') continue;
    if (isConsumed(consumedList, event)) continue;
    if (pendingList.some((entry) => samePendingIdentity(entry, event))) continue;
    if (cutoffMs > 0) {
      const ts = parseEventTimestampMs(event);
      if (ts > 0 && ts < cutoffMs) continue;
    }
    batchSeen.add(eventId);
    out.push(event);
  }
  return out;
}

export async function getBridgeState() {
  const stored = await chrome.storage.local.get('bridgeState');
  const bridgeState = stored.bridgeState && typeof stored.bridgeState === 'object' ? stored.bridgeState : {};
  return {
    everConnected: bridgeState.everConnected === true,
    disconnectedAt: Number(bridgeState.disconnectedAt) || 0,
    lastConnectedAt: Number(bridgeState.lastConnectedAt) || 0,
    lastServerHeartbeatAt: Number(bridgeState.lastServerHeartbeatAt) || 0,
    lastCatchUpAt: Number(bridgeState.lastCatchUpAt) || 0
  };
}

export async function setBridgeState(patch) {
  const current = await getBridgeState();
  const next = { ...current, ...(patch || {}) };
  await chrome.storage.local.set({ bridgeState: next });
  return next;
}

export async function getSeenGeminiTaskIds() {
  const stored = await chrome.storage.local.get('seenGeminiTaskIds');
  return Array.isArray(stored.seenGeminiTaskIds) ? stored.seenGeminiTaskIds : [];
}

export async function markSeenGeminiTaskId(taskId) {
  const id = String(taskId || '').trim();
  if (!id) return false;
  const existing = await getSeenGeminiTaskIds();
  if (existing.includes(id)) return false;
  const next = [id, ...existing].slice(0, 200);
  await chrome.storage.local.set({ seenGeminiTaskIds: next });
  return true;
}

export async function getGeminiWorkerTabId() {
  const stored = await chrome.storage.local.get('geminiWorkerTabId');
  const id = Number(stored.geminiWorkerTabId);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export async function setGeminiWorkerTabId(tabId) {
  const id = Number(tabId);
  const value = Number.isInteger(id) && id > 0 ? id : null;
  await chrome.storage.local.set({ geminiWorkerTabId: value });
  return value;
}
