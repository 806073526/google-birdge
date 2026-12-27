import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';
import { serverLog, auditLog } from './audit.js';
import {
  getOrcaAgentShow,
  getOrcaAgentRead,
  waitOrcaAgentRequest,
  stripOrcaSessionPrefix
} from './orca-bridge.js';

const STATE_FILE = path.join(DATA_DIR, 'orca-notifications.json');
const EVENTS_FILE = path.join(DATA_DIR, 'orca-events.json');
const MAX_RECENT_EVENTS = 20;
const MAX_SUMMARY_CHARS = 1500;
const MAX_MESSAGE_CHARS = 1100;
const DEFAULT_POLL_MS = 5000;
const DEFAULT_WAIT_STEP_SECONDS = 60;
const DEFAULT_MAX_WAIT_MS = 30 * 60 * 1000;
const DEFAULT_FOLLOW_UP_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_FOLLOW_UP_POLL_MS = 15000;

const WORKING_STATES = new Set(['working', 'running', 'starting', 'queued', 'preparing', 'busy']);
const WAITING_STATES = new Set(['waiting', 'needs_input', 'needs_you', 'blocked', 'permission', 'interrupted']);
const FAILED_STATES = new Set(['failed', 'error', 'crashed', 'refused', 'fenced']);
const DONE_STATES = new Set(['done', 'idle', 'completed', 'success']);

function nowIso() {
  return new Date().toISOString();
}

function formatLocalTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function truncateText(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function buildOrcaSummary(entries, fallbackText = '') {
  const assistantMessages = (Array.isArray(entries) ? entries : [])
    .filter((m) => m && m.role === 'assistant' && typeof m.text === 'string' && m.text.trim())
    .slice(-2)
    .map((m) => truncateText(m.text, MAX_MESSAGE_CHARS));
  if (assistantMessages.length === 0 && fallbackText && String(fallbackText).trim()) {
    return truncateText(fallbackText, MAX_SUMMARY_CHARS);
  }
  if (assistantMessages.length === 0) return '(no assistant reply)';
  return truncateText(assistantMessages.join('\n\n'), MAX_SUMMARY_CHARS);
}

function extractLastAssistantText(entries, fallbackText = '') {
  const assistantMessages = (Array.isArray(entries) ? entries : [])
    .filter((m) => m && m.role === 'assistant' && typeof m.text === 'string' && m.text.trim());
  if (assistantMessages.length > 0) {
    return assistantMessages[assistantMessages.length - 1].text;
  }
  return String(fallbackText || '').trim();
}

function hashText(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 12);
}

function mapWaitOutcomeToStatus(waitResult) {
  if (!waitResult || typeof waitResult !== 'object') return null;
  if (waitResult.status === 'done') {
    if (waitResult.outcome === 'success') return 'completed';
    if (waitResult.outcome === 'interrupted') return 'waiting';
    return 'failed';
  }
  if (waitResult.status === 'refused' || waitResult.status === 'fenced') {
    return 'failed';
  }
  return null;
}

function mapAgentStateToStatus(state) {
  const s = String(state || '').trim().toLowerCase();
  if (!s) return null;
  if (FAILED_STATES.has(s)) return 'failed';
  if (WAITING_STATES.has(s)) return 'waiting';
  if (DONE_STATES.has(s)) return 'completed';
  return null;
}

function defaultState() {
  return { version: 1, tracked: {} };
}

export class OrcaNotificationMonitor {
  constructor(config = {}) {
    this.config = config;
    const baseDataDir = config.orcaDataDir || DATA_DIR;
    this.stateFile = path.join(baseDataDir, 'orca-notifications.json');
    this.eventsFile = path.join(baseDataDir, 'orca-events.json');
    this.state = defaultState();
    this.recentEvents = [];
    this.eventSink = null;
    this.dispatchSink = null;
    this.pollTimer = null;
    this.stopped = false;
    this.activeWaiters = new Set();
    this.scanPromise = null;
    this.loadRecentEvents();
  }

  setEventSink(sink) {
    this.eventSink = typeof sink === 'function' ? sink : null;
  }

  setDispatchSink(sink) {
    this.dispatchSink = typeof sink === 'function' ? sink : null;
  }

  loadState() {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.tracked && typeof parsed.tracked === 'object') {
        this.state = { ...defaultState(), ...parsed };
      }
    } catch (err) {
      serverLog('warn', 'Failed to load Orca notification state; starting fresh', { error: err?.message || String(err) });
      this.state = defaultState();
    }
  }

  saveState() {
    try {
      const dir = path.dirname(this.stateFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      serverLog('error', 'Failed to persist Orca notification state', { error: err?.message || String(err) });
    }
  }

  loadRecentEvents() {
    try {
      if (!fs.existsSync(this.eventsFile)) return;
      const parsed = JSON.parse(fs.readFileSync(this.eventsFile, 'utf8'));
      if (Array.isArray(parsed)) {
        this.recentEvents = parsed.filter((item) => item && typeof item === 'object').slice(-MAX_RECENT_EVENTS);
      }
    } catch (err) {
      serverLog('warn', 'Failed to load recent Orca events; starting fresh', { error: err?.message || String(err) });
      this.recentEvents = [];
    }
  }

  saveRecentEvents() {
    try {
      const dir = path.dirname(this.eventsFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.eventsFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.recentEvents, null, 2), 'utf8');
      fs.renameSync(tmp, this.eventsFile);
    } catch (err) {
      serverLog('error', 'Failed to persist recent Orca events', { error: err?.message || String(err) });
    }
  }

  getRecentEvents() {
    return this.recentEvents.map((event) => ({ ...event }));
  }

  _now() {
    return typeof this.config.now === 'function' ? Number(this.config.now()) : Date.now();
  }

  _getFollowUpWindowMs() {
    if (this.config.orcaFollowUpWindowMs !== undefined) {
      return Math.max(0, Number(this.config.orcaFollowUpWindowMs) || 0);
    }
    return DEFAULT_FOLLOW_UP_WINDOW_MS;
  }

  _getFollowUpPollMs() {
    if (this.config.orcaFollowUpPollMs !== undefined) {
      return Math.max(0, Number(this.config.orcaFollowUpPollMs) || 0);
    }
    return DEFAULT_FOLLOW_UP_POLL_MS;
  }

  getActiveCounts() {
    const nowMs = this._now();
    let pending = 0;
    let watching = 0;
    for (const entry of Object.values(this.state.tracked || {})) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.pendingTurn) {
        pending += 1;
      } else if (entry.followUpWatch && Number(entry.followUpWatch.expiresAtMs || 0) > nowMs) {
        watching += 1;
      }
    }
    return { pending, watching };
  }

  _publishEvent(event) {
    this.recentEvents.push(event);
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.splice(0, this.recentEvents.length - MAX_RECENT_EVENTS);
    }
    this.saveRecentEvents();
    if (this.eventSink) {
      try {
        this.eventSink({ ...event });
      } catch (err) {
        serverLog('warn', 'Failed to broadcast local Orca event', { eventId: event.eventId, error: err?.message || String(err) });
      }
    }
  }

  publishDispatched({
    sessionId,
    turnId,
    title,
    dispatchedAt,
    sourceUrl,
    sourceChatId,
    sourceHost,
    sourceOrigin,
    ambiguousSource
  } = {}) {
    const cleanId = stripOrcaSessionPrefix(sessionId);
    if (!cleanId) return null;
    const payload = {
      provider: 'orca',
      source: 'orca',
      threadId: `orca:${cleanId}`,
      sessionId: cleanId,
      runId: turnId || null,
      turnId: turnId || null,
      title: title || '',
      dispatchedAt: dispatchedAt || nowIso(),
      sourceUrl: sourceUrl || '',
      ...(sourceChatId !== undefined ? { sourceChatId } : {}),
      sourceHost: sourceHost || '',
      ...(sourceOrigin ? { sourceOrigin } : {}),
      ...(ambiguousSource ? { ambiguousSource: true } : {})
    };
    try {
      if (this.dispatchSink) this.dispatchSink(payload);
    } catch (err) {
      serverLog('warn', 'Failed to broadcast orca dispatched event', { error: err?.message || String(err) });
    }
    return payload;
  }

  _hasStrictSourceBinding(entry) {
    return Boolean(
      entry
      && !entry.ambiguousSource
      && entry.sourceUrl
      && entry.sourceChatId
    );
  }

  _isTurnAlreadyNotified(entry, turnId) {
    if (!entry || !turnId) return false;
    if (entry.lastNotifiedTurnId === turnId) return true;
    const notified = Array.isArray(entry.notifiedTurnIds) ? entry.notifiedTurnIds : [];
    return notified.includes(turnId);
  }

  _markTurnNotified(entry, turnId, status, eventId = null, skipReason = '') {
    const notified = Array.isArray(entry.notifiedTurnIds) ? [...entry.notifiedTurnIds] : [];
    if (turnId && !notified.includes(turnId)) {
      notified.push(turnId);
    }
    entry.notifiedTurnIds = notified.slice(-50);
    entry.lastNotifiedTurnId = turnId;
    entry.eventNotified = {
      turnId,
      status,
      eventId,
      ...(skipReason ? { skipped: true, skipReason } : {}),
      sentAt: nowIso()
    };
    entry.pendingTurn = null;
    entry.updatedAt = nowIso();
    this.saveState();
  }

  _buildLocalEvent(entry, { turnId, status, summary, isFollowUp = false }) {
    const nowMs = this._now();
    const now = new Date(nowMs);
    const sessionId = entry.sessionId;
    const sourceUrl = String(entry.sourceUrl || '');
    const sourceChatId = String(entry.sourceChatId || '');
    return {
      eventId: crypto.randomUUID(),
      provider: 'orca',
      source: 'orca',
      threadId: `orca:${sessionId}`,
      sessionId,
      runId: turnId,
      turnId,
      runOrdinal: Number.isInteger(entry.turnCount) ? entry.turnCount : 1,
      projectPath: entry.projectPath || '',
      botName: entry.botName || '',
      groupName: entry.groupName || '',
      agent: entry.agent || '',
      title: entry.title || entry.groupName || entry.botName || sessionId,
      status,
      time: formatLocalTime(now),
      createdAtMs: nowMs,
      summary: summary || '(no assistant reply)',
      sourceOrigin: entry.sourceOrigin || 'explicit',
      sourceUrl,
      sourceChatId,
      conversationId: sourceChatId,
      ...(isFollowUp ? { followUp: true } : {}),
      ...(entry.sourceTitle ? { sourceTitle: String(entry.sourceTitle) } : {})
    };
  }

  /**
   * Track an Orca dispatch/follow-up turn.
   * Only dispatches with a strict explicit sourceChatId + sourceUrl binding will ever
   * fire a callback to Gemini Web (fail-closed; never guess a session).
   */
  trackDispatch({
    sessionId,
    requestId = null,
    method = '',
    botName = '',
    groupName = '',
    agent = '',
    projectPath = '',
    title = '',
    sourceUrl = '',
    sourceChatId = null,
    sourceTitle = '',
    sourceOrigin = 'ambiguous',
    ambiguousSource = false,
    updateSource = false,
    baselineUpdatedAt = 0,
    baselineAssistantCount = 0,
    baselineLastAssistantHash = ''
  }) {
    const cleanId = stripOrcaSessionPrefix(sessionId);
    if (!cleanId) return null;

    const existing = this.state.tracked[cleanId] || {};
    const now = nowIso();
    const shouldOverwriteSource = Boolean(updateSource && sourceUrl && sourceChatId && !ambiguousSource);
    const resolvedSourceUrl = shouldOverwriteSource
      ? sourceUrl
      : (existing.sourceUrl && !existing.ambiguousSource ? existing.sourceUrl : (ambiguousSource ? '' : (sourceUrl || '')));
    const resolvedAmbiguous = Boolean(!resolvedSourceUrl || (!shouldOverwriteSource && !existing.sourceUrl && ambiguousSource));
    const resolvedSourceChatId = resolvedAmbiguous
      ? null
      : (shouldOverwriteSource ? sourceChatId : (existing.sourceChatId || sourceChatId || null));
    const resolvedSourceTitle = resolvedAmbiguous
      ? ''
      : (shouldOverwriteSource ? (sourceTitle || existing.sourceTitle || '') : (existing.sourceTitle || sourceTitle || ''));
    const resolvedSourceOrigin = shouldOverwriteSource
      ? (sourceOrigin || 'explicit')
      : (resolvedAmbiguous ? 'ambiguous' : (existing.sourceOrigin || sourceOrigin || 'explicit'));

    const turnCount = (Number(existing.turnCount) || 0) + 1;
    const turnId = requestId || `turn:${cleanId}:${turnCount}:${Date.now()}`;

    const entry = {
      sessionId: cleanId,
      botName: botName || existing.botName || '',
      groupName: groupName || existing.groupName || '',
      agent: agent || existing.agent || '',
      projectPath: projectPath || existing.projectPath || '',
      title: title || existing.title || groupName || botName || cleanId,
      turnCount,
      notifiedTurnIds: Array.isArray(existing.notifiedTurnIds) ? existing.notifiedTurnIds : [],
      lastNotifiedTurnId: existing.lastNotifiedTurnId || null,
      eventNotified: existing.eventNotified || null,
      sourceUrl: resolvedSourceUrl,
      sourceChatId: resolvedSourceChatId,
      sourceTitle: resolvedSourceTitle,
      sourceOrigin: resolvedSourceOrigin,
      ambiguousSource: resolvedAmbiguous,
      trackedAt: existing.trackedAt || now,
      updatedAt: now,
      followUpWatch: null,
      pendingTurn: resolvedAmbiguous
        ? null
        : {
            turnId,
            requestId: requestId || null,
            method: method || '',
            dispatchedAtMs: this._now(),
            observedWorking: false,
            baselineUpdatedAt: Number(baselineUpdatedAt) || 0,
            baselineAssistantCount: Number(baselineAssistantCount) || 0,
            baselineLastAssistantHash: String(baselineLastAssistantHash || '')
          }
    };

    this.state.tracked[cleanId] = entry;
    this.saveState();

    if (entry.pendingTurn && entry.pendingTurn.requestId && entry.pendingTurn.method === 'agent.send' && !this.stopped) {
      this._startRequestWaiter(cleanId, entry.pendingTurn.turnId, entry.pendingTurn.requestId);
    }

    return entry;
  }

  async _completeTurn(sessionId, turnId, status, { entries = null, fallbackText = '', placeUpdatedAt = null, isFollowUp = false } = {}) {
    const entry = this.state.tracked[sessionId];
    if (!entry) return false;
    if (this._isTurnAlreadyNotified(entry, turnId)) return false;

    // Strict fail-closed guard: never emit a callback without explicit sourceChatId + sourceUrl.
    if (!this._hasStrictSourceBinding(entry)) {
      entry.followUpWatch = null;
      this._markTurnNotified(entry, turnId, status, null, 'missing-or-ambiguous-source');
      auditLog({
        event: 'orca_local_event_skipped',
        sessionId,
        turnId,
        status,
        reason: 'missing-or-ambiguous-source'
      });
      return false;
    }

    let finalEntries = entries;
    let resolvedUpdatedAt = placeUpdatedAt;
    let resolvedFallbackText = fallbackText;
    if (!finalEntries || resolvedUpdatedAt === null) {
      const [showRes, readRes] = await Promise.all([
        resolvedUpdatedAt === null ? getOrcaAgentShow(sessionId, this.config).catch(() => null) : Promise.resolve(null),
        !finalEntries ? getOrcaAgentRead(sessionId, this.config, { limit: 8 }).catch(() => null) : Promise.resolve(null)
      ]);
      const place = Array.isArray(showRes?.places) ? showRes.places[0] : null;
      if (!finalEntries) {
        finalEntries = Array.isArray(readRes?.entries) ? readRes.entries : [];
      }
      if (resolvedUpdatedAt === null) {
        resolvedUpdatedAt = Number(place?.updatedAt || 0);
      }
      if (!resolvedFallbackText && place?.lastAssistantMessage) {
        resolvedFallbackText = place.lastAssistantMessage;
      }
    }

    const summary = buildOrcaSummary(finalEntries, resolvedFallbackText);
    const lastAssistantText = extractLastAssistantText(finalEntries, resolvedFallbackText);
    const replyFingerprint = hashText(lastAssistantText || summary);
    const summaryHash = hashText(summary);
    const localEvent = this._buildLocalEvent(entry, { turnId, status, summary, isFollowUp });

    const windowMs = this._getFollowUpWindowMs();
    if (status === 'completed' && windowMs > 0) {
      const nowMs = this._now();
      const prevWatch = entry.followUpWatch || null;
      entry.followUpWatch = {
        baseTurnId: isFollowUp ? (prevWatch?.baseTurnId || turnId) : turnId,
        followUpCount: isFollowUp ? ((Number(prevWatch?.followUpCount) || 0) + 1) : 0,
        startedAtMs: isFollowUp ? (Number(prevWatch?.startedAtMs) || nowMs) : nowMs,
        refreshedAtMs: nowMs,
        expiresAtMs: nowMs + windowMs,
        lastPolledAtMs: nowMs,
        observedWorking: false,
        lastPushedUpdatedAt: Number(resolvedUpdatedAt) || 0,
        lastPushedFingerprint: replyFingerprint,
        lastPushedSummaryHash: summaryHash
      };
    } else {
      entry.followUpWatch = null;
    }

    this._markTurnNotified(entry, turnId, status, localEvent.eventId);

    serverLog('info', 'Publishing local Orca callback event', {
      sessionId,
      turnId,
      status,
      sourceChatId: entry.sourceChatId,
      sourceOrigin: entry.sourceOrigin,
      ...(isFollowUp ? { followUp: true } : {})
    });
    auditLog({
      event: 'orca_local_event_published',
      sessionId,
      turnId,
      status,
      eventId: localEvent.eventId,
      sourceOrigin: entry.sourceOrigin,
      ...(isFollowUp ? { followUp: true } : {})
    });
    this._publishEvent(localEvent);
    return true;
  }

  _startRequestWaiter(sessionId, turnId, requestId) {
    const waitKey = `${sessionId}::${requestId}`;
    if (this.activeWaiters.has(waitKey) || this.stopped) return;
    this.activeWaiters.add(waitKey);

    const stepSeconds = Number(this.config.orcaWaitTimeoutSeconds) > 0
      ? Math.min(600, Number(this.config.orcaWaitTimeoutSeconds))
      : DEFAULT_WAIT_STEP_SECONDS;
    const maxWaitMs = Number(this.config.orcaMaxWaitMs) > 0
      ? Number(this.config.orcaMaxWaitMs)
      : DEFAULT_MAX_WAIT_MS;
    const deadline = Date.now() + maxWaitMs;

    (async () => {
      try {
        while (!this.stopped && Date.now() < deadline) {
          const entry = this.state.tracked[sessionId];
          if (!entry || !entry.pendingTurn || entry.pendingTurn.turnId !== turnId || this._isTurnAlreadyNotified(entry, turnId)) {
            return;
          }
          let waitRes;
          try {
            waitRes = await waitOrcaAgentRequest(requestId, this.config, { timeoutSeconds: stepSeconds });
          } catch (err) {
            serverLog('warn', 'Orca agent wait failed; falling back to poll', {
              sessionId,
              requestId,
              error: err?.message || String(err)
            });
            return;
          }

          const mapped = mapWaitOutcomeToStatus(waitRes);
          if (mapped) {
            const fallbackText = waitRes?.message || '';
            await this._completeTurn(sessionId, turnId, mapped, { fallbackText });
            return;
          }

          if (waitRes?.status === 'timed_out') {
            if (waitRes?.blockedOn) {
              await this._completeTurn(sessionId, turnId, 'waiting', {
                fallbackText: `Orca 正在等待人工确认（${waitRes.blockedOn}）`
              });
              return;
            }
            continue;
          }

          // unproven -> let poll loop finish detection
          return;
        }
      } finally {
        this.activeWaiters.delete(waitKey);
      }
    })();
  }

  async _scanOnce() {
    const allTracked = Object.values(this.state.tracked || {}).filter(Boolean);
    const pendingEntries = allTracked.filter((e) => e.pendingTurn);
    const watchEntries = allTracked.filter((e) => !e.pendingTurn && e.followUpWatch);
    if (pendingEntries.length === 0 && watchEntries.length === 0) return;

    const maxWaitMs = Number(this.config.orcaMaxWaitMs) > 0
      ? Number(this.config.orcaMaxWaitMs)
      : DEFAULT_MAX_WAIT_MS;

    for (const entry of pendingEntries) {
      if (this.stopped) return;
      const pending = entry.pendingTurn;
      if (!pending) continue;

      if (!this._hasStrictSourceBinding(entry)) {
        entry.followUpWatch = null;
        this._markTurnNotified(entry, pending.turnId, 'skipped', null, 'missing-or-ambiguous-source');
        continue;
      }

      if (this._isTurnAlreadyNotified(entry, pending.turnId)) {
        entry.pendingTurn = null;
        this.saveState();
        continue;
      }

      // Skip active polling if a dedicated `agent.wait` waiter is currently running for this requestId
      if (pending.requestId && this.activeWaiters.has(`${entry.sessionId}::${pending.requestId}`)) {
        continue;
      }

      // Expire stale pending turns past ceiling
      if (this._now() - (pending.dispatchedAtMs || 0) > maxWaitMs) {
        entry.pendingTurn = null;
        entry.updatedAt = nowIso();
        this.saveState();
        continue;
      }

      let showRes = null;
      let readRes = null;
      try {
        [showRes, readRes] = await Promise.all([
          getOrcaAgentShow(entry.sessionId, this.config).catch(() => null),
          getOrcaAgentRead(entry.sessionId, this.config, { limit: 8 }).catch(() => null)
        ]);
      } catch {
        continue;
      }

      const place = Array.isArray(showRes?.places) ? showRes.places[0] : null;
      const rawState = String(readRes?.state || place?.state || '').toLowerCase();
      if (WORKING_STATES.has(rawState)) {
        if (!pending.observedWorking) {
          pending.observedWorking = true;
          this.saveState();
        }
        continue;
      }

      const mappedStatus = mapAgentStateToStatus(rawState);
      if (!mappedStatus) continue;

      const msgEntries = Array.isArray(readRes?.entries) ? readRes.entries : [];
      const assistantEntries = msgEntries.filter((m) => m && m.role === 'assistant' && typeof m.text === 'string' && m.text.trim());
      const lastAssistantText = assistantEntries.length > 0
        ? assistantEntries[assistantEntries.length - 1].text
        : (place?.lastAssistantMessage || '');
      const lastHash = lastAssistantText ? hashText(lastAssistantText) : '';
      const updatedAt = Number(place?.updatedAt || 0);

      const hasNewReply = Boolean(
        pending.observedWorking
        || (updatedAt > 0 && pending.baselineUpdatedAt > 0 && updatedAt > pending.baselineUpdatedAt)
        || (assistantEntries.length > pending.baselineAssistantCount)
        || (lastHash && pending.baselineLastAssistantHash && lastHash !== pending.baselineLastAssistantHash)
        || (pending.baselineUpdatedAt === 0 && pending.baselineAssistantCount === 0 && !pending.baselineLastAssistantHash && assistantEntries.length > 0)
      );

      if (!hasNewReply) continue;

      await this._completeTurn(entry.sessionId, pending.turnId, mappedStatus, {
        entries: msgEntries,
        fallbackText: place?.lastAssistantMessage || '',
        placeUpdatedAt: updatedAt
      });
    }

    const followUpPollMs = this._getFollowUpPollMs();
    for (const entry of watchEntries) {
      if (this.stopped) return;
      const watch = entry.followUpWatch;
      if (!watch || entry.pendingTurn) continue;

      if (!this._hasStrictSourceBinding(entry)) {
        entry.followUpWatch = null;
        entry.updatedAt = nowIso();
        this.saveState();
        continue;
      }

      const nowMs = this._now();
      if (nowMs >= Number(watch.expiresAtMs || 0)) {
        entry.followUpWatch = null;
        entry.updatedAt = nowIso();
        this.saveState();
        serverLog('info', 'Orca follow-up watch window expired; releasing watcher', {
          sessionId: entry.sessionId,
          followUpCount: Number(watch.followUpCount) || 0
        });
        continue;
      }

      if (followUpPollMs > 0 && watch.lastPolledAtMs && (nowMs - watch.lastPolledAtMs) < followUpPollMs) {
        continue;
      }
      watch.lastPolledAtMs = nowMs;

      let showRes = null;
      let readRes = null;
      try {
        [showRes, readRes] = await Promise.all([
          getOrcaAgentShow(entry.sessionId, this.config).catch(() => null),
          getOrcaAgentRead(entry.sessionId, this.config, { limit: 8 }).catch(() => null)
        ]);
      } catch {
        continue;
      }

      const place = Array.isArray(showRes?.places) ? showRes.places[0] : null;
      const rawState = String(readRes?.state || place?.state || '').toLowerCase();
      if (WORKING_STATES.has(rawState)) {
        if (!watch.observedWorking) {
          watch.observedWorking = true;
          this.saveState();
        }
        continue;
      }

      const mappedStatus = mapAgentStateToStatus(rawState);
      if (!mappedStatus) continue;

      const msgEntries = Array.isArray(readRes?.entries) ? readRes.entries : [];
      const fallbackText = place?.lastAssistantMessage || '';
      const lastAssistantText = extractLastAssistantText(msgEntries, fallbackText);
      const summary = buildOrcaSummary(msgEntries, fallbackText);
      const replyFingerprint = lastAssistantText ? hashText(lastAssistantText) : '';
      const summaryHash = hashText(summary);
      const updatedAt = Number(place?.updatedAt || 0);

      // Dedupe: never push the same reply content twice.
      if (
        !replyFingerprint
        || replyFingerprint === watch.lastPushedFingerprint
        || summaryHash === watch.lastPushedSummaryHash
      ) {
        continue;
      }

      const updatedAtAdvanced = updatedAt > 0 && (
        !watch.lastPushedUpdatedAt || updatedAt > watch.lastPushedUpdatedAt
      );
      const hasNewFollowUpReply = Boolean(
        watch.observedWorking
        || updatedAtAdvanced
        || (updatedAt === 0 && Number(watch.lastPushedUpdatedAt || 0) === 0)
      );
      if (!hasNewFollowUpReply) continue;

      entry.turnCount = (Number(entry.turnCount) || 0) + 1;
      const nextSeq = (Number(watch.followUpCount) || 0) + 1;
      const baseTurnId = watch.baseTurnId || entry.lastNotifiedTurnId || entry.sessionId;
      const followUpTurnId = `${baseTurnId}:followup:${nextSeq}:${replyFingerprint}`;

      await this._completeTurn(entry.sessionId, followUpTurnId, mappedStatus, {
        entries: msgEntries,
        fallbackText,
        placeUpdatedAt: updatedAt,
        isFollowUp: true
      });
    }
  }

  async scan() {
    if (this.stopped) return;
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = (async () => {
      try {
        await this._scanOnce();
      } catch (err) {
        serverLog('warn', 'Orca notification scan failed', { error: err?.message || String(err) });
      }
    })();
    try {
      await this.scanPromise;
    } finally {
      this.scanPromise = null;
    }
  }

  start() {
    if (this.pollTimer) return;
    this.stopped = false;
    this.loadState();

    // Resume request waiters for any still-pending agent.send turns after restart
    for (const entry of Object.values(this.state.tracked)) {
      if (entry?.pendingTurn?.requestId && entry.pendingTurn.method === 'agent.send' && this._hasStrictSourceBinding(entry)) {
        this._startRequestWaiter(entry.sessionId, entry.pendingTurn.turnId, entry.pendingTurn.requestId);
      }
    }

    const pollMs = Number(this.config.orcaPollIntervalMs) > 0
      ? Number(this.config.orcaPollIntervalMs)
      : DEFAULT_POLL_MS;
    this.pollTimer = setInterval(() => {
      this.scan();
    }, pollMs);
    this.pollTimer.unref?.();
    serverLog('info', 'Orca notification monitor started', {
      trackedSessions: Object.keys(this.state.tracked).length,
      pollMs
    });
  }

  stop() {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
