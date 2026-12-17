import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from './config.js';
import { serverLog, auditLog } from './audit.js';
import { sendMail } from './mailer.js';
import { hasExplicitNotifyMarker, isMcpDispatchedUserMessage } from './t3-callback-rules.js';

const STATE_FILE = path.join(DATA_DIR, 't3-notifications.json');
const EVENTS_FILE = path.join(DATA_DIR, 't3-events.json');
const MCP_RUNS_FILE = path.join(DATA_DIR, 't3-mcp-runs.json');
const NOTIFY_STATUSES = new Set(['completed', 'waiting', 'failed']);
const MAX_RECENT_EVENTS = 20;
const MAX_MCP_RUNS = 400;
const MAX_SUMMARY_CHARS = 1500;
const MAX_MESSAGE_CHARS = 1100;
const DEFAULT_POLL_MS = 60000;
const FALLBACK_GRACE_MS = 30000;

function nowIso() {
  return new Date().toISOString();
}

function formatLocalTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatLocalHhmmss(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function sanitizeSubjectPart(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function buildNotificationSubject({ status, ordinal, fallbackRound, title, date }) {
  const round = Number.isInteger(ordinal) ? ordinal : fallbackRound;
  const stamp = formatLocalHhmmss(date);
  const subjectTitle = sanitizeSubjectPart(title) || '(untitled)';
  return `[T3-NOTIFY][${status}][R${round}-${stamp}] ${subjectTitle}`;
}

function truncateText(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function buildSummary(messages) {
  const assistantMessages = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.role === 'assistant' && typeof m.text === 'string' && m.text.trim())
    .slice(-2)
    .map((m) => truncateText(m.text, MAX_MESSAGE_CHARS));
  if (assistantMessages.length === 0) return '(no assistant reply)';
  return truncateText(assistantMessages.join('\n\n'), MAX_SUMMARY_CHARS);
}

function buildNotificationText({ threadId, projectPath, title, status, time, summary }) {
  return [
    `threadId: ${threadId}`,
    `projectPath: ${projectPath || ''}`,
    `title: ${title || '(untitled)'}`,
    `status: ${status.toUpperCase()}`,
    `time: ${time}`,
    'summary:',
    summary
  ].join('\n');
}

function defaultState() {
  return { version: 1, tracked: {} };
}

export class T3NotificationMonitor {
  constructor(config) {
    this.config = config;
    this.t3Home = config.t3Home || path.join(os.homedir(), '.t3');
    this.dbPath = path.join(this.t3Home, 'userdata', 'statev2.sqlite');
    this.mcpRunsFile = config.t3DataDir ? path.join(config.t3DataDir, 't3-mcp-runs.json') : MCP_RUNS_FILE;
    this.stateFile = config.t3DataDir ? path.join(config.t3DataDir, 't3-notifications.json') : STATE_FILE;
    this.eventsFile = config.t3DataDir ? path.join(config.t3DataDir, 't3-events.json') : EVENTS_FILE;
    this.state = defaultState();
    this.watchers = [];
    this.fallbackTimer = null;
    this.debounceTimer = null;
    this.scanPromise = null;
    this.scanQueued = false;
    this.stopped = false;
    this.eventSink = null;
    this.dispatchSink = null;
    this.recentEvents = [];
    this.mcpRuns = [];
    this.lastSqliteErrorLoggedAt = 0;
    this.notifyTo = config.t3NotifyTo || config.notificationTo || config.smtp?.notifyTo || null;
    this.loadRecentEvents();
    this.loadMcpRuns();
  }

  setEventSink(sink) {
    this.eventSink = typeof sink === 'function' ? sink : null;
  }

  setDispatchSink(sink) {
    this.dispatchSink = typeof sink === 'function' ? sink : null;
  }

  publishDispatched({ threadId, runId, title, dispatchedAt, sourceUrl, sourceChatId, sourceHost, sourceOrigin, ambiguousSource } = {}) {
    if (!threadId) return null;
    const payload = {
      threadId,
      runId: runId || null,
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
      serverLog('warn', 'Failed to broadcast t3-dispatched event', { error: err?.message || String(err) });
    }
    return payload;
  }

  loadRecentEvents() {
    try {
      const eventsFile = this.eventsFile || EVENTS_FILE;
      if (!fs.existsSync(eventsFile)) return;
      const parsed = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
      if (Array.isArray(parsed)) {
        this.recentEvents = parsed.filter((item) => item && typeof item === 'object').slice(-MAX_RECENT_EVENTS);
      }
    } catch (err) {
      serverLog('warn', 'Failed to load recent T3 events; starting fresh', { error: err?.message || String(err) });
      this.recentEvents = [];
    }
  }

  saveRecentEvents() {
    try {
      const eventsFile = this.eventsFile || EVENTS_FILE;
      const dir = path.dirname(eventsFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${eventsFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.recentEvents, null, 2), 'utf8');
      fs.renameSync(tmp, eventsFile);
    } catch (err) {
      serverLog('error', 'Failed to persist recent T3 events', { error: err?.message || String(err) });
    }
  }

  getRecentEvents() {
    return this.recentEvents.map((event) => ({ ...event }));
  }

  loadMcpRuns() {
    try {
      if (!fs.existsSync(this.mcpRunsFile)) {
        this.mcpRuns = [];
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.mcpRunsFile, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.runs) ? parsed.runs : [];
      this.mcpRuns = list.filter((item) => item && typeof item === 'object' && item.threadId).slice(-MAX_MCP_RUNS);
    } catch (err) {
      serverLog('warn', 'Failed to load MCP run registry; starting fresh', { error: err?.message || String(err) });
      this.mcpRuns = [];
    }
  }

  saveMcpRuns() {
    try {
      const dir = path.dirname(this.mcpRunsFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.mcpRunsFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, runs: this.mcpRuns }, null, 2), 'utf8');
      fs.renameSync(tmp, this.mcpRunsFile);
    } catch (err) {
      serverLog('error', 'Failed to persist MCP run registry', { error: err?.message || String(err) });
    }
  }

  registerMcpRun({ threadId, runId = null, messageId = null, messagePreview = '' }) {
    if (!threadId || typeof threadId !== 'string') return;
    const duplicate = this.mcpRuns.some((item) => (
      item.threadId === threadId
      && ((runId && item.runId === runId) || (!runId && !item.runId))
    ));
    if (duplicate) return;
    const record = {
      threadId,
      runId: runId || null,
      messageId: messageId || null,
      messagePreview: String(messagePreview || '').slice(0, 120),
      registeredAt: nowIso()
    };
    this.mcpRuns = this.mcpRuns.filter((item) => !(
      item.threadId === threadId
      && ((runId && item.runId === runId) || (!runId && !item.runId))
    ));
    this.mcpRuns.push(record);
    if (this.mcpRuns.length > MAX_MCP_RUNS) {
      this.mcpRuns.splice(0, this.mcpRuns.length - MAX_MCP_RUNS);
    }
    this.saveMcpRuns();
  }

  isRegisteredMcpRun(threadId, runId) {
    if (!threadId) return false;
    if (runId) return this.mcpRuns.some((item) => item.threadId === threadId && item.runId === runId);
    return this.mcpRuns.some((item) => item.threadId === threadId);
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
        serverLog('warn', 'Failed to broadcast local T3 event', { eventId: event.eventId, error: err?.message || String(err) });
      }
    }
  }

  publishTestEvent() {
    const now = new Date();
    const event = {
      eventId: crypto.randomUUID(),
      threadId: 'local-test',
      runId: `test-${now.getTime()}`,
      runOrdinal: 0,
      projectPath: '',
      title: '本地推送测试事件',
      status: 'completed',
      time: formatLocalTime(now),
      summary: '这是一条来自 local-dev-mcp 的测试事件，用于验证 T3 到 Gemini 的实时推送链路。'
    };
    this._publishEvent(event);
    auditLog({ event: 'local_t3_test_event', eventId: event.eventId });
    return event;
  }

  _buildLocalEvent(entry, info) {
    const now = new Date();
    const sourceUrl = String(entry.sourceUrl || '');
    const sourceChatId = String(entry.sourceChatId || '');
    const ambiguousSource = Boolean(entry.ambiguousSource && !sourceUrl);
    const sourceOrigin = entry.sourceOrigin || (ambiguousSource ? 'ambiguous' : (sourceUrl ? 'legacy' : 'ambiguous'));
    return {
      eventId: crypto.randomUUID(),
      threadId: info.threadId,
      runId: info.runId || null,
      runOrdinal: Number.isInteger(info.ordinal) ? info.ordinal : null,
      projectPath: entry.projectPath || '',
      title: info.title || entry.title || '(untitled)',
      status: info.status,
      time: formatLocalTime(now),
      summary: buildSummary(info.messages),
      sourceOrigin,
      ...(ambiguousSource ? { ambiguousSource: true } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(sourceChatId ? { sourceChatId, conversationId: sourceChatId } : {}),
      ...(entry.sourceTitle ? { sourceTitle: String(entry.sourceTitle) } : {})
    };
  }

  /**
   * Called by the calling AI before it ends a run when the user explicitly asked
   * for the result to be delivered to the web page. The program itself never
   * infers this intent from natural language; only explicit protocol markers
   * or this AI-declared flag allow a desktop-origin run to be pushed.
   */
  markNotifyWeb(threadId, runId = null) {
    if (!threadId) return false;
    const entry = this.state.tracked[threadId];
    if (!entry) return false;
    if (runId && entry.runId && entry.runId !== runId) return false;
    entry.notifyWebRequested = {
      runId: runId || entry.runId || null,
      requestedAt: nowIso()
    };
    entry.updatedAt = nowIso();
    this.saveState();
    return true;
  }

  clearNotifyWeb(entry) {
    if (!entry) return;
    entry.notifyWebRequested = null;
  }

  _resolveRunOrigin(entry, info) {
    if (entry.notifyWebRequested) {
      const requestedRunId = entry.notifyWebRequested.runId;
      if (!requestedRunId || !info.runId || requestedRunId === info.runId) {
        return { notify: true, source: 'desktop-explicit-notify', reason: 'ai-declared-notify-web' };
      }
      this.clearNotifyWeb(entry);
    }
    if (info.userMessage) {
      if (hasExplicitNotifyMarker(info.userMessage.text)) {
        return { notify: true, source: 'desktop-explicit-notify', reason: 'user-message-marker' };
      }
      if (isMcpDispatchedUserMessage(info.userMessage)) {
        return { notify: true, source: 'mcp-origin', reason: 'sqlite-mcp-message' };
      }
    }
    if (this.isRegisteredMcpRun(info.threadId, info.runId)) {
      return { notify: true, source: 'mcp-origin', reason: 'registered-mcp-run' };
    }
    const assistantMarked = (info.assistantMessages || []).some((message) => hasExplicitNotifyMarker(message?.text));
    if (assistantMarked) {
      return { notify: true, source: 'desktop-explicit-notify', reason: 'assistant-message-marker' };
    }
    return { notify: false, source: 'desktop-origin', reason: 'desktop-origin' };
  }

  loadState() {
    try {
      const stateFile = this.stateFile || STATE_FILE;
      if (!fs.existsSync(stateFile)) return;
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.tracked && typeof parsed.tracked === 'object') {
        this.state = { ...defaultState(), ...parsed };
        for (const entry of Object.values(this.state.tracked)) {
          if (!entry || typeof entry !== 'object') continue;
          if (!entry.eventNotified && entry.notified) {
            entry.eventNotified = {
              roundKey: entry.notified.roundKey,
              runId: entry.notified.runId,
              ordinal: entry.notified.ordinal,
              status: entry.notified.status,
              eventId: null,
              sentAt: entry.notified.notifiedAt
            };
          }
        }
      }
    } catch (err) {
      serverLog('warn', 'Failed to load T3 notification state; starting fresh', { error: err?.message || String(err) });
      this.state = defaultState();
    }
  }

  saveState() {
    try {
      const stateFile = this.stateFile || STATE_FILE;
      const dir = path.dirname(stateFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, stateFile);
    } catch (err) {
      serverLog('error', 'Failed to persist T3 notification state', { error: err?.message || String(err) });
    }
  }

  trackThread({ threadId, projectPath, title, runId, ordinal, sourceUrl, sourceChatId, sourceTitle, sourceOrigin, ambiguousSource = false, forceNewRound = false, updateSource = false }) {
    if (!threadId || typeof threadId !== 'string') return;
    const key = threadId;
    const existing = this.state.tracked[key] || {};
    const now = nowIso();
    const shouldOverwriteSource = Boolean(updateSource && sourceUrl);
    const resolvedSourceUrl = shouldOverwriteSource ? sourceUrl : (existing.sourceUrl || sourceUrl || '');
    const resolvedAmbiguous = Boolean(!resolvedSourceUrl && (ambiguousSource || existing.ambiguousSource));
    const resolvedSourceChatId = resolvedAmbiguous
      ? null
      : (shouldOverwriteSource ? (sourceChatId || '') : (existing.sourceChatId || sourceChatId || ''));
    const resolvedSourceTitle = resolvedAmbiguous
      ? ''
      : (shouldOverwriteSource ? (sourceTitle || existing.sourceTitle || '') : (existing.sourceTitle || sourceTitle || ''));
    const resolvedSourceOrigin = shouldOverwriteSource
      ? (sourceOrigin || 'explicit')
      : (existing.sourceUrl
          ? (existing.sourceOrigin || 'legacy')
          : (sourceUrl
              ? (sourceOrigin || 'legacy')
              : (resolvedAmbiguous ? (sourceOrigin || 'ambiguous') : (existing.sourceOrigin || ''))));
    const entry = {
      threadId: key,
      projectPath: projectPath ?? existing.projectPath ?? '',
      title: title ?? existing.title ?? '',
      runId: runId ?? existing.runId ?? null,
      ordinal: ordinal ?? existing.ordinal ?? null,
      ...(resolvedSourceUrl ? { sourceUrl: resolvedSourceUrl } : {}),
      ...(resolvedAmbiguous ? { sourceChatId: null, ambiguousSource: true } : (resolvedSourceChatId ? { sourceChatId: resolvedSourceChatId, ambiguousSource: false } : {})),
      ...(resolvedSourceTitle ? { sourceTitle: resolvedSourceTitle } : {}),
      ...(resolvedSourceOrigin ? { sourceOrigin: resolvedSourceOrigin } : {}),
      notified: existing.notified && !forceNewRound ? existing.notified : null,
      eventNotified: existing.eventNotified && !forceNewRound ? existing.eventNotified : null,
      awaitingNewRound: false,
      trackedAt: existing.trackedAt || now,
      updatedAt: now
    };
    this.state.tracked[key] = entry;
    this.saveState();
  }

  clearRoundMarker(threadId) {
    const entry = this.state.tracked[threadId];
    if (!entry) return;
    // t3 thread send returns before T3 necessarily starts the next run. Keep the
    // previous round's dedupe marker until a new run or non-terminal state is observed.
    entry.awaitingNewRound = true;
    entry.eventNotified = null;
    entry.notifyWebRequested = null;
    entry.updatedAt = nowIso();
    this.saveState();
  }

  _openDb() {
    if (!fs.existsSync(this.dbPath)) {
      throw new Error(`T3 state database not found at ${this.dbPath}`);
    }
    return new DatabaseSync(this.dbPath, { readOnly: true });
  }

  _queryThreadState(db, threadId) {
    const threadRow = db.prepare('SELECT thread_id, title, updated_at, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?').get(threadId);
    if (!threadRow) return null;

    let payload = {};
    try {
      payload = JSON.parse(threadRow.payload_json || '{}');
    } catch {
      payload = {};
    }

    const latestRun = db.prepare(
      'SELECT run_id, ordinal, status, requested_at, completed_at, payload_json FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1'
    ).get(threadId);

    let latestRunPayload = {};
    if (latestRun?.payload_json) {
      try {
        latestRunPayload = JSON.parse(latestRun.payload_json);
      } catch {
        latestRunPayload = {};
      }
    }

    const currentRunId = latestRun?.run_id || payload.activeRunId || payload.latestRunId || null;
    let userMessageRow = null;
    const runUserMessageId = latestRunPayload.userMessageId || null;
    if (currentRunId) {
      if (runUserMessageId) {
        userMessageRow = db.prepare(
          'SELECT message_id, payload_json FROM orchestration_v2_projection_messages WHERE thread_id = ? AND message_id = ? LIMIT 1'
        ).get(threadId, runUserMessageId);
      }
      if (!userMessageRow) {
        userMessageRow = db.prepare(
          "SELECT message_id, payload_json FROM orchestration_v2_projection_messages WHERE thread_id = ? AND run_id = ? AND role = 'user' ORDER BY created_at ASC LIMIT 1"
        ).get(threadId, currentRunId);
      }
    }
    let userMessage = null;
    if (userMessageRow) {
      let userPayload = {};
      try {
        userPayload = JSON.parse(userMessageRow.payload_json || '{}');
      } catch {
        userPayload = {};
      }
      userMessage = {
        messageId: userMessageRow.message_id,
        text: userPayload.text || '',
        createdBy: userPayload.createdBy || '',
        creationSource: userPayload.creationSource || '',
        id: userPayload.id || userMessageRow.message_id
      };
    }
    let recentMessages = currentRunId
      ? db.prepare(
          'SELECT role, message_id, payload_json FROM orchestration_v2_projection_messages WHERE thread_id = ? AND role = ? AND run_id = ? ORDER BY created_at DESC, message_id DESC LIMIT 8'
        ).all(threadId, 'assistant', currentRunId)
      : [];
    if (recentMessages.length === 0) {
      recentMessages = db.prepare(
          'SELECT role, message_id, payload_json FROM orchestration_v2_projection_messages WHERE thread_id = ? AND role = ? ORDER BY created_at DESC, message_id DESC LIMIT 8'
      ).all(threadId, 'assistant');
    }

    const assistantMessages = recentMessages
      .map((row) => {
        try {
          const m = JSON.parse(row.payload_json || '{}');
          return { role: row.role, messageId: row.message_id || m.id || '', text: m.text || '' };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .reverse();

    return {
      threadId: threadRow.thread_id,
      title: threadRow.title || payload.title || '',
      updatedAt: payload.updatedAt || threadRow.updated_at,
      status: latestRun?.status || 'idle',
      runId: currentRunId,
      ordinal: latestRun?.ordinal ?? null,
      completedAt: latestRun?.completed_at || latestRunPayload.completedAt || null,
      lastError: payload.lastError || payload.lastErrorSummary || null,
      payload,
      userMessage,
      assistantMessages,
      messages: assistantMessages
    };
  }

  async _notify(entry, info) {
    if (!this.notifyTo) {
      serverLog('warn', 'T3 notification skipped: notifyTo is not configured');
      return false;
    }

    const upperStatus = info.status.toUpperCase();
    const now = new Date();
    const time = formatLocalTime(now);
    const summary = buildSummary(info.messages);
    let fallbackRound = entry.notifyCount || 0;
    if (!Number.isInteger(info.ordinal)) {
      fallbackRound += 1;
      entry.notifyCount = fallbackRound;
    }
    const subject = buildNotificationSubject({
      status: upperStatus,
      ordinal: info.ordinal,
      fallbackRound,
      title: info.title || entry.title || '(untitled)',
      date: now
    });
    const text = buildNotificationText({
      threadId: info.threadId,
      projectPath: entry.projectPath || '',
      title: info.title || entry.title || '(untitled)',
      status: upperStatus,
      time,
      summary
    });
    const messageId = `<t3-notify.${crypto.randomBytes(16).toString('hex')}.${Date.now()}@local-dev-mcp.local>`;

    const result = await sendMail(this.config, {
      to: this.notifyTo,
      subject,
      text,
      messageId
    });
    auditLog({
      event: 't3_notify_sent',
      threadId: info.threadId,
      status: upperStatus,
      runId: info.runId,
      ordinal: info.ordinal,
      subject: subject.slice(0, 200),
      recipient: this.notifyTo.replace(/(^.).*(@.*$)/, '$1***$2')
    });
    return result?.ok === true;
  }

  async _scanOnce() {
    if (!fs.existsSync(this.dbPath)) return;
    const threadIds = Object.keys(this.state.tracked);
    if (threadIds.length === 0) return;

    let db;
    try {
      db = this._openDb();
    } catch (err) {
      const now = Date.now();
      if (now - this.lastSqliteErrorLoggedAt > 300000) {
        this.lastSqliteErrorLoggedAt = now;
        serverLog('warn', 'Unable to read T3 state database', { error: err?.message || String(err) });
      }
      return;
    }

    try {
      for (const threadId of threadIds) {
        if (this.stopped) return;
        const entry = this.state.tracked[threadId];
        if (!entry) continue;

        let info;
        try {
          info = this._queryThreadState(db, threadId);
        } catch (err) {
          serverLog('warn', 'T3 state query failed for tracked thread', { threadId, error: err?.message || String(err) });
          continue;
        }
        if (!info) continue;

        if (info.title && info.title !== entry.title) {
          entry.title = info.title;
          entry.updatedAt = nowIso();
          this.saveState();
        }
        if (info.runId && info.runId !== entry.runId) {
          entry.runId = info.runId;
          entry.ordinal = info.ordinal;
          entry.notified = null;
          entry.eventNotified = null;
          entry.awaitingNewRound = false;
          entry.updatedAt = nowIso();
          this.saveState();
        }
        if (entry.ordinal === null || entry.ordinal === undefined) {
          entry.ordinal = info.ordinal;
          this.saveState();
        }

        if (entry.awaitingNewRound) {
          if (!NOTIFY_STATUSES.has(info.status)) {
            entry.awaitingNewRound = false;
            entry.notified = null;
            entry.eventNotified = null;
            entry.notifyWebRequested = null;
            entry.updatedAt = nowIso();
            this.saveState();
          } else {
            continue;
          }
        }

        if (!NOTIFY_STATUSES.has(info.status)) continue;

        const roundKey = info.runId || `${info.ordinal ?? 'unknown'}`;
        const mailAlreadyNotified = entry.notified?.roundKey === roundKey
          || (info.runId && entry.notified?.runId === info.runId);
        const eventAlreadyPublished = entry.eventNotified?.roundKey === roundKey
          || (info.runId && entry.eventNotified?.runId === info.runId);

        if (!eventAlreadyPublished) {
          const origin = this._resolveRunOrigin(entry, info);
          if (!origin.notify) {
            entry.eventNotified = {
              roundKey,
              runId: info.runId,
              ordinal: info.ordinal,
              status: info.status,
              skipped: true,
              skipReason: 'desktop-origin',
              eventId: null,
              sentAt: nowIso()
            };
            this.clearNotifyWeb(entry);
            entry.updatedAt = nowIso();
            this.saveState();
            auditLog({
              event: 't3_local_event_skipped',
              threadId,
              runId: info.runId,
              ordinal: info.ordinal,
              status: info.status,
              source: origin.source,
              reason: origin.reason
            });
            continue;
          }
          const localEvent = this._buildLocalEvent(entry, info);
          const source = origin.source;
          serverLog('info', 'Publishing local T3 callback event', {
            threadId,
            runId: info.runId,
            ordinal: info.ordinal,
            status: info.status,
            source,
            reason: origin.reason
          });
          entry.eventNotified = {
            roundKey,
            runId: info.runId,
            ordinal: info.ordinal,
            status: info.status,
            eventId: localEvent.eventId,
            source,
            notifyReason: origin.reason,
            sentAt: nowIso()
          };
          this.clearNotifyWeb(entry);
          entry.updatedAt = nowIso();
          this.saveState();
          this._publishEvent(localEvent);
        }

        if (mailAlreadyNotified) {
          continue;
        }
        if (this.config.t3EmailNotifyEnabled === false) {
          continue;
        }

        try {
          const sent = await this._notify(entry, info);
          if (sent) {
            entry.notified = {
              roundKey,
              runId: info.runId,
              ordinal: info.ordinal,
              status: info.status,
              notifiedAt: nowIso()
            };
            entry.updatedAt = nowIso();
            this.saveState();
          }
        } catch (err) {
          serverLog('error', 'Failed to send T3 status notification email', {
            threadId,
            status: info.status,
            error: err?.message || String(err)
          });
        }
      }
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  async scan() {
    if (this.stopped) return;
    if (this.scanPromise) {
      this.scanQueued = true;
      return this.scanPromise;
    }
    this.scanPromise = (async () => {
      try {
        await this._scanOnce();
      } catch (err) {
        serverLog('error', 'T3 notification scan failed', { error: err?.message || String(err) });
      }
    })();
    try {
      await this.scanPromise;
    } finally {
      this.scanPromise = null;
      if (this.scanQueued && !this.stopped) {
        this.scanQueued = false;
        setTimeout(() => this.scan(), 200);
      }
    }
  }

  scheduleScan(delayMs = 400) {
    if (this.stopped) return;
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.scan();
    }, delayMs);
  }

  start() {
    if (this.watchers.length > 0) return;
    this.loadState();
    this._watchSqliteFiles();
    const pollMs = Number(this.config.t3PollIntervalMs) > 0 ? Number(this.config.t3PollIntervalMs) : DEFAULT_POLL_MS;
    this.fallbackTimer = setInterval(() => {
      this.scan();
    }, pollMs);
    this.fallbackTimer.unref?.();
    this.scheduleScan(1000);
    serverLog('info', 'T3 notification monitor started', {
      dbPath: this.dbPath,
      trackedThreads: Object.keys(this.state.tracked).length,
      fallbackPollMs: pollMs
    });
  }

  _watchSqliteFiles() {
    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) return;
    try {
      const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
        const name = filename ? String(filename).toLowerCase() : '';
        if (!name || name.startsWith('statev2.sqlite')) {
          this.scheduleScan(350);
        }
      });
      watcher.on('error', (err) => {
        serverLog('warn', 'T3 sqlite watcher error', { error: err?.message || String(err) });
      });
      this.watchers.push(watcher);
    } catch (err) {
      serverLog('warn', 'Unable to watch T3 sqlite directory; fallback polling only', { error: err?.message || String(err) });
    }
  }

  stop() {
    this.stopped = true;
    if (this.fallbackTimer) clearInterval(this.fallbackTimer);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.watchers = [];
  }
}

export {
  STATE_FILE,
  EVENTS_FILE,
  MCP_RUNS_FILE,
  NOTIFY_STATUSES,
  buildSummary,
  buildNotificationText,
  buildNotificationSubject,
  formatLocalHhmmss,
  MAX_MCP_RUNS,
  MAX_RECENT_EVENTS
};
