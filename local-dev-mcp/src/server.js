import express from 'express';
import cors from 'cors';
import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { loadConfig } from './config.js';
import { DEFAULT_GEMINI_WEB_USAGE_FILE, createActiveGeminiChatStore } from './gemini-usage-logger.js';
import { listJobs } from './jobs.js';
import { PersistentOAuthProvider } from './oauth-provider.js';
import {
  registerDevTools,
  registerT3Tools,
  attachT3NotificationMonitor,
  attachOrcaNotificationMonitor,
  attachGeminiTaskManager
} from './tools.js';
import { T3NotificationMonitor } from './t3-monitor.js';
import { OrcaNotificationMonitor } from './orca-monitor.js';
import { GeminiTaskManager } from './gemini-task-manager.js';
import { auditLog, serverLog } from './audit.js';

const config = loadConfig();
config.extractAndStripCallbackTag = extractAndStripCallbackTag;
config.normalizeSourceChatId = normalizeSourceChatId;
config.resolveDispatchContext = (argsOrDispatchedAt, sourceUrl, sourceHost) => {
  if (argsOrDispatchedAt && typeof argsOrDispatchedAt === 'object') {
    return resolveDispatchContextWithSubmitQueue(argsOrDispatchedAt);
  }
  return resolveDispatchContextWithSubmitQueue(sourceUrl, sourceHost, argsOrDispatchedAt);
};
config.peekDispatchContext = (args = {}) => peekDispatchContextWithoutConsuming(args);
const activeGeminiChatStore = createActiveGeminiChatStore({
  normalizeChatId: normalizeSourceChatId
});
config.getActiveGeminiChat = () => activeGeminiChatStore.get();
if (!config.geminiWebUsageFile) {
  config.geminiWebUsageFile = DEFAULT_GEMINI_WEB_USAGE_FILE;
}
const oauthProvider = new PersistentOAuthProvider(config);
const t3Monitor = new T3NotificationMonitor(config);
const orcaMonitor = new OrcaNotificationMonitor(config);
const geminiTaskManager = new GeminiTaskManager(config);
attachT3NotificationMonitor(t3Monitor);
attachOrcaNotificationMonitor(orcaMonitor);
attachGeminiTaskManager(geminiTaskManager);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const LOCAL_EVENT_HEARTBEAT_MS = 20000;
const localEventClients = new Set();
const DISPATCH_CONTEXT_TTL_MS = 300000;
const SUBMIT_QUEUE_TTL_MS = 60000;
const SUBMIT_SAME_TURN_WINDOW_MS = 8000;
const FOREGROUND_NAV_SOURCES = new Set(['sw-tab-activated', 'sw-tab-updated', 'sw-window-focused']);
const BACKGROUND_HINT_SOURCES = new Set(['sw-heartbeat', 'sw-scan', 'sw-startup', 'sw-installed', 'sw-sse-connected', 'content-activity']);
const recentDispatchContexts = [];
const submitQueue = [];
let submitSeq = 0;
let lastConsumedSubmit = null;
let latestExtensionDebugState = null;
const debugStateWaiters = new Set();

function normalizeSourceChatId(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) return '';
  const asUrl = normalizeGeminiSourceUrl(value);
  if (asUrl) return asUrl.split('/app/')[1] || '';
  const cPrefixed = /^c_([0-9a-f]{16})$/i.exec(value);
  if (cPrefixed) return cPrefixed[1];
  if (/^[A-Za-z0-9._-]+$/.test(value)) return value;
  return '';
}

function extractAndStripCallbackTag(message) {
  const raw = String(message ?? '');
  const tagRegex = /\[cb:\s*([A-Za-z0-9._-]+)\s*\]/gi;
  let lastChatId = '';
  let match;
  while ((match = tagRegex.exec(raw)) !== null) {
    const candidate = normalizeSourceChatId(match[1]);
    if (candidate) lastChatId = candidate;
  }
  if (!lastChatId) {
    return { chatId: '', cleanMessage: raw };
  }
  let cleanMessage = raw.replace(/[ \t\r\n]*\[cb:\s*[A-Za-z0-9._-]+\s*\][ \t]*$/i, '');
  cleanMessage = cleanMessage.replace(/[ \t]*\[cb:\s*[A-Za-z0-9._-]+\s*\][ \t]*/gi, ' ');
  cleanMessage = cleanMessage.replace(/[ \t]+\n/g, '\n').trimEnd();
  return { chatId: lastChatId, cleanMessage };
}

function normalizeGeminiSourceUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value || ''));
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'gemini.google.com') return '';
  const match = /^\/(?:u\/\d+\/)?app\/([^/]+)\/?$/i.exec(parsed.pathname);
  if (!match) return '';
  let chatId = match[1];
  try {
    chatId = decodeURIComponent(chatId);
  } catch {
    // Keep raw segment when not percent-encoded.
  }
  return `https://gemini.google.com/app/${encodeURIComponent(chatId)}`;
}

function extractHostname(value) {
  try {
    return new URL(String(value || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isTrustedGeminiSourceUrl(value) {
  const host = extractHostname(value);
  return host === 'gemini.google.com' || host.endsWith('.gemini.google.com');
}

function pruneDispatchContexts() {
  const cutoff = Date.now() - DISPATCH_CONTEXT_TTL_MS;
  while (recentDispatchContexts.length > 0 && recentDispatchContexts[0].receivedAt < cutoff) {
    recentDispatchContexts.shift();
  }
  if (recentDispatchContexts.length > 50) recentDispatchContexts.shift();
}

function recordDispatchContextHint(sourceUrl, sourceHost, sourceTitle, rawUrl, meta = {}) {
  const normalized = normalizeGeminiSourceUrl(sourceUrl);
  const now = Date.now();
  const rawTitle = String(sourceTitle || '').trim();
  const cleanTitle = /^google\s*gemini$/i.test(rawTitle) ? '' : rawTitle;
  const entry = {
    sourceUrl: normalized || '',
    sourceChatId: normalized ? (normalized.split('/app/')[1] || '') : '',
    sourceTitle: cleanTitle,
    sourceHost: String(sourceHost || '').trim().toLowerCase(),
    rawUrl: String(rawUrl || '').trim(),
    tabId: meta?.tabId ?? null,
    active: meta?.active !== false,
    isBound: meta?.isBound === true,
    source: String(meta?.source || '').trim(),
    receivedAt: now
  };
  pruneDispatchContexts();
  const isBackgroundHint = BACKGROUND_HINT_SOURCES.has(entry.source);
  if (entry.active && entry.sourceUrl && !isBackgroundHint) {
    for (const prev of recentDispatchContexts) {
      if (prev.active && prev.source !== 'submit-event' && ((entry.tabId !== null && prev.tabId === entry.tabId) || prev.sourceUrl !== entry.sourceUrl)) {
        prev.active = false;
      }
    }
  }
  const last = recentDispatchContexts[recentDispatchContexts.length - 1];
  if (last && (last.sourceUrl === entry.sourceUrl || (!entry.sourceUrl && !last.sourceUrl))
    && last.sourceHost === entry.sourceHost
    && last.active === entry.active
    && (last.tabId ?? null) === (entry.tabId ?? null)
    && (!entry.sourceUrl || now - last.receivedAt < 5000)) {
    last.sourceTitle = entry.sourceTitle || last.sourceTitle;
    last.rawUrl = entry.rawUrl || last.rawUrl;
    last.tabId = entry.tabId ?? last.tabId;
    last.isBound = entry.isBound || last.isBound;
    last.source = entry.source || last.source;
    last.receivedAt = now;
    return;
  }
  recentDispatchContexts.push(entry);
}

function consumeDispatchContextHint(_sourceUrl, _sourceHost, dispatchedAt) {
  const explicit = normalizeGeminiSourceUrl(_sourceUrl);
  if (explicit) {
    return {
      sourceUrl: explicit,
      sourceChatId: explicit.split('/app/')[1] || '',
      sourceTitle: '',
      sourceHost: String(_sourceHost || 'gemini.google.com')
    };
  }
  pruneDispatchContexts();
  if (recentDispatchContexts.length === 0) {
    return { sourceUrl: '', sourceChatId: '', sourceTitle: '', sourceHost: '' };
  }
  let dispatchMs = Date.parse(String(dispatchedAt || ''));
  if (!Number.isFinite(dispatchMs)) dispatchMs = Date.now();
  const knownBoundTabId = Number(latestExtensionDebugState?.boundTab?.boundTabId) || null;
  // Pick the active hint recorded closest to (and preferably before) the dispatch.
  // Keep recentDispatchContexts intact so concurrent dispatches from the same
  // session (or subsequent follow-ups) still see the active session context.
  let best = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const candidate of recentDispatchContexts) {
    const hintAt = candidate.receivedAt || 0;
    const diff = Math.abs(hintAt - dispatchMs);
    if (diff > DISPATCH_CONTEXT_TTL_MS) continue;
    const matchesBoundTab = knownBoundTabId !== null && candidate.tabId !== null && Number(candidate.tabId) === knownBoundTabId;
    const activePenalty = candidate.active !== false
      ? 0
      : (matchesBoundTab || candidate.isBound ? 12000 : 25000);
    const futurePenalty = hintAt > dispatchMs + 800 ? 10000 : 0;
    const score = diff + activePenalty + futurePenalty;
    if (candidate.sourceUrl) {
      if (score < bestScore) {
        best = candidate;
        bestScore = score;
      }
    } else if (!best && diff <= 5000) {
      if (!best || score < bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
  }
  const entry = best || null;
  if (!entry) return { sourceUrl: '', sourceChatId: '', sourceTitle: '', sourceHost: '' };
  return {
    sourceUrl: entry.sourceUrl,
    sourceChatId: entry.sourceChatId,
    sourceTitle: entry.sourceTitle || '',
    sourceHost: entry.sourceHost || ''
  };
}

function pruneSubmitQueue(now = Date.now()) {
  while (submitQueue.length > 0 && now - (submitQueue[0].receivedAt || 0) > SUBMIT_QUEUE_TTL_MS) {
    submitQueue.shift();
  }
  while (submitQueue.length > 100) {
    submitQueue.shift();
  }
  if (lastConsumedSubmit && now - (lastConsumedSubmit.consumedAt || 0) > SUBMIT_QUEUE_TTL_MS) {
    lastConsumedSubmit = null;
  }
}

function enqueueSubmitEvent(payload = {}) {
  const now = Date.now();
  pruneSubmitQueue(now);
  const rawUrl = String(payload.sourceUrl || payload.chatUrl || payload.url || '').trim();
  const rawChatId = String(payload.sourceChatId || payload.conversationId || '').trim();
  let normalized = normalizeGeminiSourceUrl(rawUrl);
  if (!normalized && rawChatId) {
    normalized = `https://gemini.google.com/app/${encodeURIComponent(rawChatId)}`;
  }
  if (!normalized) return null;
  const sourceChatId = normalized.split('/app/')[1] || rawChatId;
  const rawTitle = String(payload.sourceTitle || payload.title || '').trim();
  const sourceTitle = /^google\s*gemini$/i.test(rawTitle) ? '' : rawTitle;
  const tabId = payload.tabId ?? null;
  const submittedAt = Number(payload.submittedAt) || now;
  const promptPreview = String(payload.promptPreview || '').replace(/\s+/g, ' ').trim().slice(0, 120);

  // Dedupe only accidental double-triggers of the exact same submission within 350ms;
  // submissions from different chats or subsequent turns always append in FIFO order.
  const lastUnconsumed = [...submitQueue].reverse().find((item) => !item.consumedAt);
  if (
    lastUnconsumed
    && lastUnconsumed.sourceUrl === normalized
    && (lastUnconsumed.tabId ?? null) === tabId
    && lastUnconsumed.promptPreview === promptPreview
    && Math.abs(now - lastUnconsumed.receivedAt) < 350
  ) {
    lastUnconsumed.sourceTitle = sourceTitle || lastUnconsumed.sourceTitle;
    return lastUnconsumed;
  }

  // Same-chat newer submission supersedes older unconsumed ordinary messages
  // from the same chat so stale turns never clog the queue head.
  for (const prev of submitQueue) {
    if (!prev.consumedAt && prev.sourceUrl === normalized) {
      prev.consumedAt = now;
    }
  }

  submitSeq += 1;
  const entry = {
    id: `sub-${now}-${submitSeq}`,
    sourceUrl: normalized,
    sourceChatId,
    sourceTitle,
    sourceHost: 'gemini.google.com',
    tabId,
    submittedAt,
    receivedAt: now,
    promptPreview,
    consumedAt: 0
  };
  submitQueue.push(entry);
  recordDispatchContextHint(normalized, 'gemini.google.com', sourceTitle, rawUrl || normalized, {
    tabId,
    active: true,
    source: 'submit-event'
  });
  return entry;
}

function lookupRecentSourceTitle(sourceUrl) {
  if (!sourceUrl) return '';
  for (let i = recentDispatchContexts.length - 1; i >= 0; i -= 1) {
    const item = recentDispatchContexts[i];
    if (item?.sourceUrl === sourceUrl && item.sourceTitle) return item.sourceTitle;
  }
  return '';
}

function resolveDispatchContextWithSubmitQueue(arg1, _sourceHostArg, _dispatchedAtArg) {
  const opts = (arg1 && typeof arg1 === 'object' && !Array.isArray(arg1))
    ? arg1
    : { sourceUrl: arg1, sourceHost: _sourceHostArg, dispatchedAt: _dispatchedAtArg };
  const now = Date.now();
  pruneSubmitQueue(now);
  pruneDispatchContexts();

  const fromExplicitUrl = normalizeGeminiSourceUrl(opts.sourceUrl || '');
  const fromExplicitChat = normalizeSourceChatId(opts.sourceChatId || '');
  const fromTag = opts.message ? extractAndStripCallbackTag(opts.message).chatId : '';
  const resolvedExplicitChatId = (fromExplicitUrl ? (fromExplicitUrl.split('/app/')[1] || '') : '')
    || fromExplicitChat
    || fromTag;
  const explicitUrl = fromExplicitUrl
    || (resolvedExplicitChatId ? `https://gemini.google.com/app/${encodeURIComponent(resolvedExplicitChatId)}` : '');

  if (explicitUrl) {
    for (const item of submitQueue) {
      if (!item.consumedAt && item.sourceUrl === explicitUrl) {
        item.consumedAt = now;
      }
    }
    return {
      sourceUrl: explicitUrl,
      sourceChatId: resolvedExplicitChatId || explicitUrl.split('/app/')[1] || '',
      sourceTitle: String(opts.sourceTitle || '') || lookupRecentSourceTitle(explicitUrl),
      sourceHost: String(opts.sourceHost || 'gemini.google.com'),
      ambiguousSource: false,
      sourceOrigin: 'explicit',
      matchedBy: 'explicit'
    };
  }

  const pending = submitQueue.filter((item) => !item.consumedAt);
  if (pending.length === 0) {
    return {
      sourceUrl: '',
      sourceChatId: null,
      sourceTitle: '',
      sourceHost: '',
      ambiguousSource: true,
      sourceOrigin: 'ambiguous',
      matchedBy: 'ambiguous-empty-queue'
    };
  }

  const distinctUrls = new Set(pending.map((item) => item.sourceUrl).filter(Boolean));
  if (distinctUrls.size > 1) {
    return {
      sourceUrl: '',
      sourceChatId: null,
      sourceTitle: '',
      sourceHost: '',
      ambiguousSource: true,
      sourceOrigin: 'ambiguous',
      matchedBy: 'ambiguous-competing-submits'
    };
  }

  const candidate = pending[pending.length - 1];
  const switchedAway = recentDispatchContexts.some((hint) => (
    hint
    && hint.active === true
    && FOREGROUND_NAV_SOURCES.has(hint.source)
    && hint.sourceUrl
    && hint.sourceUrl !== candidate.sourceUrl
    && hint.receivedAt > candidate.receivedAt
  ));
  if (switchedAway) {
    return {
      sourceUrl: '',
      sourceChatId: null,
      sourceTitle: '',
      sourceHost: '',
      ambiguousSource: true,
      sourceOrigin: 'ambiguous',
      matchedBy: 'ambiguous-tab-switched'
    };
  }

  for (const item of pending) {
    item.consumedAt = now;
  }
  lastConsumedSubmit = candidate;
  return {
    sourceUrl: candidate.sourceUrl,
    sourceChatId: candidate.sourceChatId,
    sourceTitle: candidate.sourceTitle || lookupRecentSourceTitle(candidate.sourceUrl),
    sourceHost: candidate.sourceHost || 'gemini.google.com',
    tabId: candidate.tabId ?? null,
    submitId: candidate.id,
    ambiguousSource: false,
    sourceOrigin: 'submit-queue',
    matchedBy: 'submit-queue'
  };
}

function peekDispatchContextWithoutConsuming(opts = {}) {
  const now = Date.now();
  pruneSubmitQueue(now);
  pruneDispatchContexts();

  const fromExplicitUrl = normalizeGeminiSourceUrl(opts.sourceUrl || '');
  const fromExplicitChat = normalizeSourceChatId(opts.sourceChatId || '');
  const fromTag = opts.message ? extractAndStripCallbackTag(opts.message).chatId : '';
  const resolvedExplicitChatId = (fromExplicitUrl ? (fromExplicitUrl.split('/app/')[1] || '') : '')
    || fromExplicitChat
    || fromTag;
  const explicitUrl = fromExplicitUrl
    || (resolvedExplicitChatId ? `https://gemini.google.com/app/${encodeURIComponent(resolvedExplicitChatId)}` : '');

  if (explicitUrl) {
    return {
      sourceUrl: explicitUrl,
      sourceChatId: resolvedExplicitChatId || explicitUrl.split('/app/')[1] || '',
      sourceTitle: String(opts.sourceTitle || '') || lookupRecentSourceTitle(explicitUrl),
      sourceHost: String(opts.sourceHost || 'gemini.google.com'),
      sourceOrigin: 'explicit'
    };
  }

  const pending = submitQueue.filter((item) => !item.consumedAt);
  if (pending.length > 0) {
    const distinctUrls = new Set(pending.map((item) => item.sourceUrl).filter(Boolean));
    if (distinctUrls.size === 1) {
      const candidate = pending[pending.length - 1];
      return {
        sourceUrl: candidate.sourceUrl,
        sourceChatId: candidate.sourceChatId,
        sourceTitle: candidate.sourceTitle || lookupRecentSourceTitle(candidate.sourceUrl),
        sourceHost: candidate.sourceHost || 'gemini.google.com',
        sourceOrigin: 'submit-queue'
      };
    }
  }

  const hinted = consumeDispatchContextHint('', '', now);
  if (hinted?.sourceChatId) {
    return {
      ...hinted,
      sourceOrigin: 'context-hint'
    };
  }
  return { sourceUrl: '', sourceChatId: '', sourceTitle: '', sourceHost: '', sourceOrigin: 'none' };
}

function writeLocalSseEvent(res, event) {
  res.write(`id: ${event.eventId}\nevent: t3-event\ndata: ${JSON.stringify(event)}\n\n`);
}

function broadcastLocalSseEvent(eventName, payload) {
  for (const res of localEventClients) {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      localEventClients.delete(res);
    }
  }
}

function triggerExtensionReload(reason = 'local-dev-mcp') {
  const requestedAt = new Date().toISOString();
  const payload = {
    reason: String(reason || 'local-dev-mcp'),
    requestedAt
  };
  broadcastLocalSseEvent('extension-reload', payload);
  return {
    ok: true,
    event: 'extension-reload',
    reason: payload.reason,
    requestedAt,
    clients: localEventClients.size,
    sseClients: localEventClients.size
  };
}
config.reloadExtension = (opts = {}) => triggerExtensionReload(opts?.reason || 'restart_local_app');

function handleMonitorDispatched(payload) {
  const fallbackContext = payload?.ambiguousSource
    ? { sourceUrl: '', sourceChatId: '', sourceTitle: '', sourceHost: '' }
    : consumeDispatchContextHint(payload?.sourceUrl, payload?.sourceHost, payload?.dispatchedAt);
  const explicitUrl = normalizeGeminiSourceUrl(payload?.sourceUrl || '');
  const context = explicitUrl
    ? {
        sourceUrl: explicitUrl,
        sourceChatId: payload?.sourceChatId || explicitUrl.split('/app/')[1] || '',
        sourceTitle: payload?.sourceTitle || fallbackContext.sourceTitle || '',
        sourceHost: payload?.sourceHost || fallbackContext.sourceHost || 'gemini.google.com'
      }
    : fallbackContext;
  broadcastLocalSseEvent('t3-dispatched', {
    ...payload,
    sourceUrl: context.sourceUrl || '',
    sourceChatId: payload?.ambiguousSource ? null : (context.sourceChatId || ''),
    sourceTitle: context.sourceTitle || '',
    sourceHost: context.sourceHost || '',
    ...(payload?.ambiguousSource ? { ambiguousSource: true } : {}),
    ...(payload?.sourceOrigin ? { sourceOrigin: payload.sourceOrigin } : {})
  });
}

function parseLocalEventTimestampMs(event) {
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

function getCombinedRecentEvents({ sinceMs = 0, afterEventId = '' } = {}) {
  const combined = [
    ...t3Monitor.getRecentEvents(),
    ...orcaMonitor.getRecentEvents()
  ];
  combined.sort((a, b) => String(a?.time || '').localeCompare(String(b?.time || '')));
  let result = combined.slice(-30);
  const cleanAfterId = String(afterEventId || '').trim();
  if (cleanAfterId) {
    const idx = result.findIndex((ev) => ev && ev.eventId === cleanAfterId);
    if (idx >= 0) {
      result = result.slice(idx + 1);
    }
  }
  const minTs = Number(sinceMs) || 0;
  if (minTs > 0) {
    result = result.filter((ev) => {
      const ts = parseLocalEventTimestampMs(ev);
      return ts === 0 || ts >= minTs;
    });
  }
  return result;
}

function getRunningTasksSummary() {
  const nowMs = Date.now();
  const activeWindowMs = 30 * 60 * 1000;
  let t3Running = 0;
  for (const item of Object.values(t3Monitor.state?.tracked || {})) {
    if (!item || typeof item !== 'object') continue;
    const updatedMs = Date.parse(String(item.updatedAt || item.trackedAt || '')) || 0;
    if (!updatedMs || nowMs - updatedMs > activeWindowMs) continue;
    const notifiedRunId = item.eventNotified?.runId || null;
    const notifiedAtMs = Date.parse(String(item.eventNotified?.sentAt || '')) || 0;
    const hasPendingRun = Boolean(
      (item.runId && notifiedRunId !== item.runId)
      || (!item.eventNotified && updatedMs > 0)
      || (notifiedAtMs > 0 && updatedMs > notifiedAtMs + 1000)
    );
    if (hasPendingRun) t3Running += 1;
  }
  const orcaCounts = typeof orcaMonitor.getActiveCounts === 'function'
    ? orcaMonitor.getActiveCounts()
    : { pending: 0, watching: 0 };
  const runningJobs = listJobs({ status: 'running', limit: 100 }).length;
  const geminiCounts = typeof geminiTaskManager.getCounts === 'function'
    ? geminiTaskManager.getCounts()
    : { queued: 0, dispatched: 0, running: 0, active: 0 };
  return {
    total: t3Running + orcaCounts.pending + runningJobs + geminiCounts.active,
    t3: t3Running,
    orca: orcaCounts.pending,
    orcaWatching: orcaCounts.watching,
    jobs: runningJobs,
    geminiWebRunning: geminiCounts.active,
    geminiWebQueued: geminiCounts.queued
  };
}

t3Monitor.setEventSink((event) => {
  broadcastLocalSseEvent('t3-event', event);
});
t3Monitor.setDispatchSink(handleMonitorDispatched);
orcaMonitor.setEventSink((event) => {
  broadcastLocalSseEvent('t3-event', event);
});
orcaMonitor.setDispatchSink(handleMonitorDispatched);
geminiTaskManager.setDispatchSink((payload) => {
  broadcastLocalSseEvent('gemini-task-dispatch', payload);
});

const localEventHeartbeat = setInterval(() => {
  for (const res of localEventClients) {
    try {
      res.write(': ping\n\n');
    } catch {
      localEventClients.delete(res);
    }
  }
}, LOCAL_EVENT_HEARTBEAT_MS);
localEventHeartbeat.unref?.();

function isLoopbackRemote(req) {
  const remote = req.socket?.remoteAddress || '';
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

function hasProxyHeaders(req) {
  return req.headers['x-forwarded-for'] !== undefined || req.headers['x-real-ip'] !== undefined;
}

function applyLocalCors(req, res) {
  const origin = req.headers.origin;
  if (origin && (origin.startsWith('chrome-extension://') || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Local-Token');
  if (req.headers['access-control-request-private-network'] === 'true') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
}

function localEventTokenMatches(req) {
  const expected = Buffer.from(String(config.localEventToken || ''), 'utf8');
  const suppliedValue = req.headers['x-local-token'] ?? req.query.token;
  const supplied = Buffer.from(String(suppliedValue || ''), 'utf8');
  if (expected.length === 0 || supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(expected, supplied);
}

function localOnlyMiddleware(req, res, next) {
  applyLocalCors(req, res);
  if (!isLoopbackRemote(req) || hasProxyHeaders(req)) {
    res.status(403).json({
      error: 'forbidden',
      message: 'This endpoint is only available from local loopback without proxy forwarding headers.'
    });
    return;
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (!localEventTokenMatches(req)) {
    res.status(401).json({
      error: 'unauthorized',
      message: 'Missing or invalid local event token.'
    });
    return;
  }
  next();
}

const corsMiddleware = cors({
  origin: true,
  credentials: true,
  exposedHeaders: ['Mcp-Session-Id', 'WWW-Authenticate']
});

app.use('/local', localOnlyMiddleware);
app.use((req, res, next) => {
  if (req.path === '/local' || req.path.startsWith('/local/')) {
    next();
    return;
  }
  corsMiddleware(req, res, next);
});

app.get('/local/t3-events', (req, res) => {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  res.write(`event: connected\ndata: ${JSON.stringify({
    connectedAt: new Date().toISOString(),
    recentCount: getCombinedRecentEvents().length
  })}\n\n`);
  localEventClients.add(res);
  const cleanup = () => {
    localEventClients.delete(res);
  };
  res.on('close', cleanup);
  res.on('error', cleanup);
});

app.get('/local/t3-events/recent', (req, res) => {
  const sinceMs = req.query.since !== undefined ? Number(req.query.since) : 0;
  const afterEventId = typeof req.query.afterEventId === 'string' ? req.query.afterEventId : '';
  const events = getCombinedRecentEvents({
    sinceMs: Number.isFinite(sinceMs) && sinceMs > 0 ? sinceMs : 0,
    afterEventId
  });
  res.status(200).json({
    ok: true,
    events,
    serverTimeMs: Date.now(),
    runningTasks: getRunningTasksSummary()
  });
});

app.get('/local/bridge-status', (_req, res) => {
  res.status(200).json({
    ok: true,
    serverTimeMs: Date.now(),
    sseClients: localEventClients.size,
    runningTasks: getRunningTasksSummary(),
    geminiTasks: geminiTaskManager.getCounts(),
    activeChat: activeGeminiChatStore.get()
  });
});

function parseLocalJsonBody(rawBody) {
  if (rawBody === undefined || rawBody === null || rawBody === '') return {};
  if (typeof rawBody === 'object' && !Array.isArray(rawBody)) return rawBody;
  try {
    const parsed = JSON.parse(String(rawBody));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

app.post('/local/gemini-tasks/dispatch', express.text({ type: '*/*', limit: '512kb' }), (req, res) => {
  const body = parseLocalJsonBody(req.body);
  if (!body) {
    res.status(400).json({ ok: false, error: 'invalid-json' });
    return;
  }
  try {
    const task = geminiTaskManager.dispatchTask({
      prompt: body.prompt,
      projectPath: body.projectPath,
      mode: body.mode || 'new_chat',
      chatUrl: body.chatUrl || body.targetChatUrl || '',
      continueTaskId: body.continueTaskId || '',
      caller: body.caller || {},
      title: body.title || '',
      timeoutMs: body.timeoutMs ?? (body.timeoutSeconds ? Number(body.timeoutSeconds) * 1000 : null)
    });
    res.status(201).json({ ok: true, task, counts: geminiTaskManager.getCounts() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || String(err) });
  }
});

app.get('/local/gemini-tasks', (req, res) => {
  const limit = req.query.limit !== undefined ? Number(req.query.limit) : 20;
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  const tasks = geminiTaskManager.listTasks({ limit, status });
  res.status(200).json({
    ok: true,
    tasks,
    counts: geminiTaskManager.getCounts()
  });
});

app.get('/local/gemini-tasks/:taskId', (req, res) => {
  const task = geminiTaskManager.getTask(req.params.taskId);
  if (!task) {
    res.status(404).json({ ok: false, error: 'Task not found' });
    return;
  }
  res.status(200).json({ ok: true, task });
});

app.post('/local/gemini-tasks/:taskId/ack', express.text({ type: '*/*', limit: '128kb' }), async (req, res) => {
  const body = parseLocalJsonBody(req.body);
  if (!body) {
    res.status(400).json({ ok: false, error: 'invalid-json' });
    return;
  }
  try {
    const result = await geminiTaskManager.ackTask(req.params.taskId, {
      status: body.status || 'running',
      chatId: body.chatId || '',
      chatUrl: body.chatUrl || '',
      workerTabId: body.workerTabId ?? body.tabId ?? null,
      error: body.error || ''
    });
    if (!result.found) {
      res.status(404).json({ ok: false, error: 'Task not found' });
      return;
    }
    if (result.rejected) {
      res.status(409).json({ ok: false, ...result });
      return;
    }
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || String(err) });
  }
});

app.post('/local/gemini-tasks/:taskId/fallback-complete', express.text({ type: '*/*', limit: '512kb' }), async (req, res) => {
  const body = parseLocalJsonBody(req.body);
  if (!body) {
    res.status(400).json({ ok: false, error: 'invalid-json' });
    return;
  }
  try {
    const result = await geminiTaskManager.fallbackCompleteTask(req.params.taskId, {
      text: body.text || '',
      summary: body.summary || '',
      chatId: body.chatId || '',
      chatUrl: body.chatUrl || '',
      workerTabId: body.workerTabId ?? body.tabId ?? null
    });
    if (!result.found) {
      res.status(404).json({ ok: false, error: 'Task not found' });
      return;
    }
    if (result.rejected) {
      res.status(409).json({ ok: false, ...result });
      return;
    }
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || String(err) });
  }
});

app.post('/local/gemini-tasks/:taskId/cancel', express.text({ type: '*/*', limit: '64kb' }), (req, res) => {
  const body = parseLocalJsonBody(req.body) || {};
  const result = geminiTaskManager.cancelTask(req.params.taskId, body.reason || '');
  if (!result.found) {
    res.status(404).json({ ok: false, error: 'Task not found' });
    return;
  }
  res.status(200).json({ ok: true, ...result });
});

app.post('/local/gemini-active-chat', express.text({ type: '*/*', limit: '64kb' }), (req, res) => {
  let body = {};
  try {
    body = req.body ? JSON.parse(String(req.body)) : {};
  } catch {
    res.status(400).json({ ok: false, error: 'invalid-json' });
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ ok: false, error: 'invalid-payload' });
    return;
  }
  const activeChat = activeGeminiChatStore.update({
    chatId: body.chatId || body.sourceChatId || '',
    sourceUrl: body.sourceUrl || body.chatUrl || body.url || '',
    title: body.title || body.sourceTitle || '',
    tabId: body.tabId ?? null,
    updatedAtMs: body.updatedAtMs ?? body.updatedAt
  });
  if (!activeChat) {
    res.status(400).json({ ok: false, error: 'invalid-chat-id' });
    return;
  }
  res.status(200).json({ ok: true, activeChat });
});

app.get('/local/gemini-active-chat', (_req, res) => {
  res.status(200).json({
    ok: true,
    activeChat: activeGeminiChatStore.get()
  });
});

app.post('/local/t3-events/test', (_req, res) => {
  const event = t3Monitor.publishTestEvent();
  res.status(200).json({ ok: true, event });
});

app.post('/local/t3-events/dispatched-context', express.text({ type: '*/*', limit: '64kb' }), (req, res) => {
  let body = {};
  try {
    body = req.body ? JSON.parse(String(req.body)) : {};
  } catch {
    body = {};
  }
  if (!body || typeof body !== 'object') body = {};
  const context = consumeDispatchContextHint(body.sourceUrl, body.sourceHost, body.dispatchedAt);
  res.status(200).json({ ok: true, ...context });
});

app.post('/local/t3-events/session-hint', express.text({ type: '*/*', limit: '64kb' }), (req, res) => {
  let body = {};
  try {
    body = req.body ? JSON.parse(String(req.body)) : {};
  } catch {
    body = {};
  }
  if (!body || typeof body !== 'object') body = {};
  const rawUrl = String(body.sourceUrl || body.chatUrl || body.url || '').trim();
  const normalized = normalizeGeminiSourceUrl(rawUrl);
  const host = String(body.sourceHost || extractHostname(rawUrl) || '').toLowerCase();
  if (!host.endsWith('gemini.google.com')) {
    res.status(400).json({ ok: false, error: 'invalid-source-url' });
    return;
  }
  recordDispatchContextHint(normalized, host, body.sourceTitle || '', rawUrl, {
    tabId: body.tabId ?? null,
    active: body.active !== false,
    isBound: body.isBound === true,
    source: String(body.source || '')
  });
  if (normalized && body.active !== false) {
    activeGeminiChatStore.update({
      sourceUrl: normalized,
      title: body.sourceTitle || '',
      tabId: body.tabId ?? null
    });
  }
  let queuedSubmit = null;
  if ((body.eventType === 'submit' || body.kind === 'submit') && normalized) {
    queuedSubmit = enqueueSubmitEvent({
      sourceUrl: normalized,
      sourceChatId: body.sourceChatId || '',
      sourceTitle: body.sourceTitle || '',
      tabId: body.tabId ?? null,
      submittedAt: body.submittedAt,
      promptPreview: body.promptPreview || ''
    });
  }
  res.status(200).json({ ok: true, sourceUrl: normalized, ...(queuedSubmit ? { submitId: queuedSubmit.id } : {}) });
});

app.post('/local/t3-events/submit', express.text({ type: '*/*', limit: '64kb' }), (req, res) => {
  let body = {};
  try {
    body = req.body ? JSON.parse(String(req.body)) : {};
  } catch {
    body = {};
  }
  if (!body || typeof body !== 'object') body = {};
  const entry = enqueueSubmitEvent(body);
  if (!entry) {
    res.status(400).json({ ok: false, error: 'invalid-source-url' });
    return;
  }
  activeGeminiChatStore.update({
    chatId: entry.sourceChatId,
    sourceUrl: entry.sourceUrl,
    title: entry.sourceTitle || '',
    tabId: entry.tabId ?? null,
    updatedAtMs: entry.submittedAt
  });
  res.status(200).json({
    ok: true,
    id: entry.id,
    sourceUrl: entry.sourceUrl,
    sourceChatId: entry.sourceChatId,
    pendingCount: submitQueue.filter((item) => !item.consumedAt).length
  });
});

app.post('/local/t3-events/reload-extension', (_req, res) => {
  const result = triggerExtensionReload('local-dev-mcp');
  res.status(200).json({
    ok: true,
    event: result.event,
    clients: result.clients,
    sseClients: result.sseClients,
    requestedAt: result.requestedAt
  });
});

app.post('/local/t3-events/debug-state', express.text({ type: '*/*', limit: '256kb' }), (req, res) => {
  let body = {};
  try {
    body = req.body ? JSON.parse(String(req.body)) : {};
  } catch {
    res.status(400).json({ ok: false, error: 'invalid-json' });
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ ok: false, error: 'invalid-payload' });
    return;
  }
  const receivedAt = new Date().toISOString();
  latestExtensionDebugState = {
    ...body,
    serverReceivedAt: receivedAt
  };
  for (const resolve of Array.from(debugStateWaiters)) {
    debugStateWaiters.delete(resolve);
    try {
      resolve(true);
    } catch {
      // ignore waiter errors
    }
  }
  res.status(200).json({ ok: true, receivedAt });
});

app.get('/local/t3-events/debug-state', async (req, res) => {
  const wantRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  let refreshed = false;
  if (wantRefresh && localEventClients.size > 0) {
    const timeoutMs = Math.min(5000, Math.max(200, Number(req.query.timeoutMs) || 1500));
    refreshed = await new Promise((resolve) => {
      let timer = null;
      const done = (ok) => {
        debugStateWaiters.delete(done);
        if (timer) clearTimeout(timer);
        resolve(ok);
      };
      debugStateWaiters.add(done);
      timer = setTimeout(() => done(false), timeoutMs);
      broadcastLocalSseEvent('debug-state-request', {
        requestedAt: new Date().toISOString(),
        reason: 'debug-state-query'
      });
    });
  }
  pruneDispatchContexts();
  pruneSubmitQueue();
  const nowMs = Date.now();
  const currentActive = consumeDispatchContextHint('', '', nowMs);
  const pendingSubmits = submitQueue.filter((item) => !item.consumedAt);
  const trackedEntries = Object.values(t3Monitor.state?.tracked || {})
    .filter((item) => item && typeof item === 'object')
    .sort((a, b) => Date.parse(String(b.updatedAt || b.trackedAt || 0)) - Date.parse(String(a.updatedAt || a.trackedAt || 0)))
    .slice(0, 10)
    .map((item) => ({
      threadId: item.threadId || '',
      title: item.title || '',
      sourceUrl: item.sourceUrl || '',
      sourceChatId: item.sourceChatId ?? null,
      sourceTitle: item.sourceTitle || '',
      sourceOrigin: item.sourceOrigin || (item.ambiguousSource ? 'ambiguous' : (item.sourceUrl ? 'legacy' : 'ambiguous')),
      ambiguousSource: Boolean(item.ambiguousSource),
      runId: item.runId || null,
      ordinal: item.ordinal ?? null,
      updatedAt: item.updatedAt || item.trackedAt || ''
    }));
  const trackedOrcaEntries = Object.values(orcaMonitor.state?.tracked || {})
    .filter((item) => item && typeof item === 'object')
    .sort((a, b) => Date.parse(String(b.updatedAt || b.trackedAt || 0)) - Date.parse(String(a.updatedAt || a.trackedAt || 0)))
    .slice(0, 10)
    .map((item) => ({
      sessionId: item.sessionId || '',
      title: item.title || '',
      botName: item.botName || '',
      groupName: item.groupName || '',
      sourceUrl: item.sourceUrl || '',
      sourceChatId: item.sourceChatId ?? null,
      sourceOrigin: item.sourceOrigin || 'ambiguous',
      ambiguousSource: Boolean(item.ambiguousSource),
      pendingTurnId: item.pendingTurn?.turnId || null,
      followUpWatching: Boolean(item.followUpWatch),
      followUpCount: Number(item.followUpWatch?.followUpCount) || 0,
      lastNotifiedTurnId: item.lastNotifiedTurnId || null,
      updatedAt: item.updatedAt || item.trackedAt || ''
    }));
  res.status(200).json({
    ok: true,
    sseClients: localEventClients.size,
    refreshed,
    runningTasks: getRunningTasksSummary(),
    activeGeminiChat: activeGeminiChatStore.get(),
    submitQueue: {
      ttlMs: SUBMIT_QUEUE_TTL_MS,
      pendingCount: pendingSubmits.length,
      totalCount: submitQueue.length,
      pending: pendingSubmits.slice(0, 10).map((item) => ({
        id: item.id,
        sourceUrl: item.sourceUrl,
        sourceChatId: item.sourceChatId,
        sourceTitle: item.sourceTitle,
        tabId: item.tabId,
        promptPreview: item.promptPreview,
        submittedAt: new Date(item.submittedAt).toISOString(),
        ageMs: Math.max(0, nowMs - (item.receivedAt || nowMs))
      })),
      recent: submitQueue.slice(-10).map((item) => ({
        id: item.id,
        sourceUrl: item.sourceUrl,
        sourceChatId: item.sourceChatId,
        tabId: item.tabId,
        consumedAt: item.consumedAt ? new Date(item.consumedAt).toISOString() : null,
        ageMs: Math.max(0, nowMs - (item.receivedAt || nowMs))
      }))
    },
    dispatchContext: {
      ttlMs: DISPATCH_CONTEXT_TTL_MS,
      count: recentDispatchContexts.length,
      currentActive,
      recent: recentDispatchContexts.slice(-10).map((item) => ({
        sourceUrl: item.sourceUrl || '',
        sourceChatId: item.sourceChatId || '',
        sourceTitle: item.sourceTitle || '',
        tabId: item.tabId ?? null,
        active: item.active !== false,
        isBound: item.isBound === true,
        source: item.source || '',
        receivedAt: new Date(item.receivedAt).toISOString(),
        ageMs: Math.max(0, nowMs - (item.receivedAt || nowMs))
      }))
    },
    recentTrackedThreads: trackedEntries,
    recentTrackedOrcaSessions: trackedOrcaEntries,
    geminiTasks: {
      counts: geminiTaskManager.getCounts(),
      recent: geminiTaskManager.listTasks({ limit: 10 }).map((t) => ({
        taskId: t.taskId,
        title: t.title,
        status: t.status,
        mode: t.mode,
        callerType: t.caller?.type || 'manual',
        chatId: t.chatId || '',
        completionSource: t.completionSource || '',
        createdAt: t.createdAt,
        startedAt: t.startedAt,
        finishedAt: t.finishedAt
      }))
    },
    state: latestExtensionDebugState
  });
});

// Support client_secret_basic in addition to client_secret_post for /token and /revoke
function basicAuthToBody(req, _res, next) {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Basic ') && req.body && !req.body.client_id) {
    try {
      const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx !== -1) {
        req.body.client_id = decodeURIComponent(decoded.slice(0, idx));
        req.body.client_secret = decodeURIComponent(decoded.slice(idx + 1));
      }
    } catch {
      // ignore malformed Basic header; clientAuth middleware will reject properly
    }
  }
  next();
}

app.use(['/token', '/revoke'], express.urlencoded({ extended: false }), basicAuthToBody);

// Allow trusted Gemini/Google/loopback callback URIs dynamically for the backup static client
app.use('/authorize', (req, _res, next) => {
  const src = req.method === 'POST' ? req.body : req.query;
  if (src && typeof src.client_id === 'string' && typeof src.redirect_uri === 'string') {
    oauthProvider.ensureStaticClientRedirectUri(src.client_id, src.redirect_uri);
  }
  next();
});

const mcpResourceUrl = new URL(`${config.publicUrl}${config.mcpPath}`);
const issuerUrl = new URL(config.publicUrl);
const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(mcpResourceUrl);

// Standard OAuth 2.1 Authorization Server + PRM (/mcp path) + DCR + Revoke
app.use(
  mcpAuthRouter({
    provider: oauthProvider,
    issuerUrl,
    baseUrl: issuerUrl,
    resourceServerUrl: mcpResourceUrl,
    scopesSupported: ['mcp:tools'],
    resourceName: 'Local Windows Dev MCP'
  })
);

// Also serve Protected Resource Metadata at root /.well-known/oauth-protected-resource
app.use(
  '/.well-known/oauth-protected-resource',
  metadataHandler({
    resource: mcpResourceUrl.href,
    authorization_servers: [issuerUrl.href],
    scopes_supported: ['mcp:tools'],
    resource_name: 'Local Windows Dev MCP'
  })
);

// Consent form submission endpoint (separate prefix from /authorize to avoid rate-limit/handler overlap)
app.post('/oauth/confirm', express.urlencoded({ extended: false }), (req, res) => {
  oauthProvider.handleAuthorizeConfirm(req, res);
});

// Local health check
app.get('/healthz', (_req, res) => {
  res.status(200).json({
    ok: true,
    service: 'local-dev-mcp',
    mode: 'stateless-json',
    publicUrl: config.publicUrl,
    mcpEndpoint: mcpResourceUrl.href,
    allowedRoots: config.allowedRoots
  });
});

function createMcpServerInstance() {
  const server = new McpServer({
    name: 'local-windows-dev-mcp',
    version: '1.0.0'
  });
  registerDevTools(server, config);
  return server;
}

function createLocalMcpServerInstance() {
  const server = new McpServer({
    name: 'local-t3-bridge',
    version: '1.0.0'
  });
  registerT3Tools(server, config);
  return server;
}

const bearerAuth = requireBearerAuth({
  verifier: oauthProvider,
  resourceMetadataUrl
});

app.use(config.mcpPath, (req, res, next) => {
  const origStatus = res.status.bind(res);
  res.status = (code) => {
    if (code === 401 || code === 403) {
      const authHeader = req.headers.authorization;
      const authReason = !authHeader
        ? 'missing_header'
        : !authHeader.toLowerCase().startsWith('bearer ')
          ? 'invalid_scheme'
          : 'token_rejected';
      auditLog({
        event: 'http_auth_challenge',
        method: req.method,
        path: req.originalUrl,
        ip: req.ip,
        authReason,
        httpStatus: code
      });
    }
    return origStatus(code);
  };
  next();
});

// Per-request isolated stateless Streamable HTTP transport with JSON responses:
// prevents JSON-RPC id collisions, SSE proxy stream drops, and cross-worker DELETE races under concurrency.
app.all(config.mcpPath, bearerAuth, express.json({ limit: '4mb' }), async (req, res) => {
  if (req.method === 'GET') {
    res.status(405).set('Allow', 'POST, DELETE, OPTIONS').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed: standalone SSE stream is disabled in stateless mode.' },
      id: null
    });
    return;
  }

  if (req.method !== 'POST' && req.method !== 'DELETE') {
    res.status(405).set('Allow', 'POST, DELETE, OPTIONS').end();
    return;
  }

  const mcpServer = createMcpServerInstance();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });

  const cleanup = () => {
    transport.close().catch(() => {});
    mcpServer.close().catch(() => {});
  };
  res.on('close', cleanup);

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.method === 'POST' ? req.body : undefined);
  } catch (err) {
    serverLog('error', 'Error handling /mcp request', { error: err?.message || String(err) });
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null
      });
    }
  }
});

// Local-only MCP endpoint: same loopback + token guard as /local/*, exposes only T3 tools
// so the local Magpie Hub (and T3 agents behind it) can call them without OAuth or the public tunnel.
const localMcpPath = '/local/mcp';
app.all(
  localMcpPath,
  localOnlyMiddleware,
  express.json({ limit: '4mb' }),
  async (req, res) => {
    if (req.method === 'GET') {
      res.status(405).set('Allow', 'POST, DELETE, OPTIONS').json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed: standalone SSE stream is disabled in stateless mode.' },
        id: null
      });
      return;
    }
    if (req.method !== 'POST' && req.method !== 'DELETE') {
      res.status(405).set('Allow', 'POST, DELETE, OPTIONS').end();
      return;
    }

    const mcpServer = createLocalMcpServerInstance();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });
    const cleanup = () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    };
    res.on('close', cleanup);

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.method === 'POST' ? req.body : undefined);
    } catch (err) {
      serverLog('error', 'Error handling /local/mcp request', { error: err?.message || String(err) });
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null
        });
      }
    }
  }
);

app.listen(config.port, config.host, () => {
  serverLog('info', `local-dev-mcp listening on http://${config.host}:${config.port}${config.mcpPath}`, {
    mode: 'stateless-json',
    publicUrl: config.publicUrl,
    allowedRoots: config.allowedRoots
  });
  serverLog('info', `local-only T3 MCP endpoint at http://${config.host}:${config.port}${localMcpPath}`, {
    auth: 'localEventToken'
  });
  if (config.t3NotifyEnabled !== false) {
    try {
      t3Monitor.start();
    } catch (err) {
      serverLog('error', 'Failed to start T3 notification monitor', { error: err?.message || String(err) });
    }
  }
  if (config.orcaNotifyEnabled !== false) {
    try {
      orcaMonitor.start();
    } catch (err) {
      serverLog('error', 'Failed to start Orca notification monitor', { error: err?.message || String(err) });
    }
  }
  try {
    geminiTaskManager.start();
  } catch (err) {
    serverLog('error', 'Failed to start Gemini task manager watchdog', { error: err?.message || String(err) });
  }
});

function shutdown() {
  try {
    t3Monitor.stop();
  } catch {
    // ignore
  }
  try {
    orcaMonitor.stop();
  } catch {
    // ignore
  }
  try {
    geminiTaskManager.stop();
  } catch {
    // ignore
  }
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
