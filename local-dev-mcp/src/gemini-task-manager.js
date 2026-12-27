import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';
import { canonicalizeRoots, validatePath } from './guardrails.js';
import { serverLog, auditLog } from './audit.js';
import { orcaSessionSend } from './orca-bridge.js';
import { t3ThreadSend } from './t3-bridge.js';

export const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'timed_out', 'cancelled']);
export const ACTIVE_TASK_STATUSES = new Set(['dispatched', 'running']);
export const VALID_TASK_MODES = new Set(['new_chat', 'reuse_worker', 'continue_chat']);
export const VALID_CALLER_TYPES = new Set(['orca', 't3', 'codex', 'manual']);

const DEFAULT_MAX_CONCURRENT = 1;
const MAX_ALLOWED_CONCURRENT = 2;
const DEFAULT_TASK_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_WATCHDOG_INTERVAL_MS = 15000;
const DEFAULT_MENTION_NAME = 'Local Windows Dev Mcp';
const MAX_PERSISTED_TASKS = 200;
const MAX_SUMMARY_CHARS = 8000;

function nowIso(nowMs) {
  return new Date(nowMs).toISOString();
}

function truncateString(value, maxChars) {
  const str = String(value ?? '').trim();
  if (str.length <= maxChars) return str;
  return `${str.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function normalizeGeminiChatUrl(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) return '';
  let parsed;
  try {
    parsed = new URL(value);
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
    // Keep raw segment if not percent-encoded.
  }
  return `https://gemini.google.com/app/${encodeURIComponent(chatId)}`;
}

export function extractGeminiChatId(rawValue) {
  const str = String(rawValue || '').trim();
  if (!str) return '';
  const normalized = normalizeGeminiChatUrl(str);
  if (normalized) return normalized.split('/app/')[1] || '';
  if (/^[A-Za-z0-9._-]+$/.test(str)) return str;
  return '';
}

export function buildWrappedPrompt({
  taskId,
  projectPath,
  prompt,
  title = '',
  mentionName = DEFAULT_MENTION_NAME
}) {
  const safeMention = String(mentionName || DEFAULT_MENTION_NAME).trim().replace(/^@+/, '') || DEFAULT_MENTION_NAME;
  const lines = [
    `@${safeMention}`,
    '[本地反向派单任务 | origin: local_caller]',
    `taskId: ${taskId}`,
    ...(title ? [`title: ${title}`] : []),
    `projectPath: ${projectPath}`,
    'origin: local_caller',
    '',
    '【执行硬约束（必须严格遵守）】',
    '1. 本任务由本地 Agent 反向派发至网页端 Gemini 执行，请直接调用本机文件/代码/搜索/命令/Magpie 等 MCP 工具在 projectPath 内完成工作。',
    '2. 严禁防死循环红线：禁止调用 orca_handoff_start、orca_session_send、t3_handoff_start、t3_thread_send 等任何反向派单或会话投递工具把任务再派回发起方！',
    `3. 结单强制要求：任务完成后（无论成功还是失败），必须调用 MCP 工具 gemini_task_report({ taskId: "${taskId}", status: "completed" | "failed", summary: "...", changedFiles: ["..."] }) 进行结构化结单汇报。`,
    '',
    '【具体任务说明】',
    String(prompt || '').trim()
  ];
  return lines.join('\n');
}

export function formatReverseDispatchCallbackMessage(task) {
  const statusUpper = String(task?.status || 'unknown').toUpperCase();
  const title = task?.title || task?.taskId || '(untitled)';
  const changedFiles = Array.isArray(task?.changedFiles) && task.changedFiles.length > 0
    ? task.changedFiles.join(', ')
    : '(无)';
  const lines = [
    `[Gemini网页端回调][${statusUpper}] 任务「${title}」(taskId: ${task?.taskId || 'unknown'})`,
    `状态: ${task?.status || 'unknown'}${task?.completionSource ? ` (${task.completionSource})` : ''}`,
    task?.projectPath ? `项目目录: ${task.projectPath}` : null,
    task?.chatUrl ? `网页会话: ${task.chatUrl}` : null,
    `改动文件: ${changedFiles}`,
    task?.error ? `错误信息: ${task.error}` : null,
    `结果摘要:\n${task?.summary || task?.error || '(无摘要)'}`
  ].filter(Boolean);
  return lines.join('\n');
}

function normalizeCaller(callerInput = {}) {
  const raw = callerInput && typeof callerInput === 'object' ? callerInput : {};
  const rawType = String(raw.type || 'manual').trim().toLowerCase();
  const type = VALID_CALLER_TYPES.has(rawType) ? rawType : 'manual';
  const sessionId = String(raw.sessionId || '').trim();
  const threadId = String(raw.threadId || (type === 't3' ? sessionId : '')).trim();
  return {
    type,
    sessionId,
    threadId,
    bot: String(raw.bot || '').trim(),
    label: String(raw.label || '').trim()
  };
}

function normalizeChangedFiles(files) {
  if (!Array.isArray(files)) return [];
  const seen = new Set();
  const out = [];
  for (const item of files) {
    const clean = String(item || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 200) break;
  }
  return out;
}

function defaultState() {
  return {
    version: 1,
    tasks: []
  };
}

export class GeminiTaskManager {
  constructor(config = {}) {
    this.config = config;
    const baseDataDir = config.geminiTasksDataDir || DATA_DIR;
    this.stateFile = config.geminiTasksFile || path.join(baseDataDir, 'gemini-tasks.json');
    this.state = defaultState();
    this.dispatchSink = null;
    this.watchdogTimer = null;
    this.orcaSender = typeof config.geminiTaskOrcaSender === 'function'
      ? config.geminiTaskOrcaSender
      : (params, cfg) => orcaSessionSend(params, cfg);
    this.t3Sender = typeof config.geminiTaskT3Sender === 'function'
      ? config.geminiTaskT3Sender
      : (params, cfg) => t3ThreadSend(params, cfg);
    this.loadState();
  }

  _nowMs() {
    return typeof this.config.now === 'function' ? Number(this.config.now()) : Date.now();
  }

  _getMaxConcurrent() {
    const raw = Number(this.config.geminiTaskMaxConcurrent);
    if (!Number.isFinite(raw) || raw < 1) return DEFAULT_MAX_CONCURRENT;
    return Math.min(MAX_ALLOWED_CONCURRENT, Math.max(1, Math.floor(raw)));
  }

  _getDefaultTimeoutMs() {
    const raw = Number(this.config.geminiTaskTimeoutMs);
    if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TASK_TIMEOUT_MS;
    return Math.max(1000, Math.floor(raw));
  }

  _getWatchdogIntervalMs() {
    const raw = Number(this.config.geminiTaskWatchdogIntervalMs);
    if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_WATCHDOG_INTERVAL_MS;
    return Math.max(50, Math.floor(raw));
  }

  _getAllowedRoots() {
    return canonicalizeRoots(Array.isArray(this.config.allowedRoots) ? this.config.allowedRoots : []);
  }

  setDispatchSink(sink) {
    this.dispatchSink = typeof sink === 'function' ? sink : null;
  }

  loadState() {
    try {
      if (!fs.existsSync(this.stateFile)) {
        this.state = defaultState();
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tasks)) {
        this.state = {
          version: 1,
          tasks: parsed.tasks.filter((t) => t && typeof t === 'object' && typeof t.taskId === 'string')
        };
      } else {
        this.state = defaultState();
      }
    } catch (err) {
      serverLog('warn', 'Failed to load gemini-tasks state; starting fresh', { error: err?.message || String(err) });
      this.state = defaultState();
    }
  }

  saveState() {
    try {
      const dir = path.dirname(this.stateFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (this.state.tasks.length > MAX_PERSISTED_TASKS) {
        this.state.tasks = this.state.tasks.slice(-MAX_PERSISTED_TASKS);
      }
      const tmpFile = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmpFile, this.stateFile);
    } catch (err) {
      serverLog('error', 'Failed to persist gemini-tasks state', { error: err?.message || String(err) });
    }
  }

  start() {
    if (this.watchdogTimer) return;
    const intervalMs = this._getWatchdogIntervalMs();
    this.watchdogTimer = setInterval(() => {
      this.checkTimeouts().catch((err) => {
        serverLog('warn', 'Gemini task watchdog check failed', { error: err?.message || String(err) });
      });
    }, intervalMs);
    this.watchdogTimer.unref?.();
  }

  stop() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  _findTask(taskId) {
    const id = String(taskId || '').trim();
    if (!id) return null;
    return this.state.tasks.find((t) => t.taskId === id) || null;
  }

  _cloneTask(task) {
    if (!task) return null;
    return {
      ...task,
      caller: task.caller ? { ...task.caller } : normalizeCaller(),
      changedFiles: Array.isArray(task.changedFiles) ? [...task.changedFiles] : []
    };
  }

  getTask(taskId) {
    return this._cloneTask(this._findTask(taskId));
  }

  getCounts() {
    let queued = 0;
    let dispatched = 0;
    let running = 0;
    for (const t of this.state.tasks) {
      if (t.status === 'queued') queued += 1;
      else if (t.status === 'dispatched') dispatched += 1;
      else if (t.status === 'running') running += 1;
    }
    return {
      queued,
      dispatched,
      running,
      active: dispatched + running,
      maxConcurrent: this._getMaxConcurrent()
    };
  }

  listTasks({ limit = 20, status = '' } = {}) {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
    const statusFilter = String(status || '').trim().toLowerCase();
    const allowedStatuses = statusFilter
      ? new Set(statusFilter.split(',').map((s) => s.trim()).filter(Boolean))
      : null;

    let items = this.state.tasks;
    if (allowedStatuses && allowedStatuses.size > 0) {
      items = items.filter((t) => allowedStatuses.has(String(t.status || '').toLowerCase()));
    }
    // Newest first for listing, except when querying dispatched catch-up where FIFO helps
    const ordered = allowedStatuses && allowedStatuses.size === 1 && allowedStatuses.has('dispatched')
      ? [...items]
      : [...items].reverse();
    return ordered.slice(0, safeLimit).map((t) => this._cloneTask(t));
  }

  _emitDispatch(task) {
    if (!this.dispatchSink || !task) return;
    const payload = {
      taskId: task.taskId,
      title: task.title,
      projectPath: task.projectPath,
      mode: task.mode,
      targetChatUrl: task.targetChatUrl || '',
      targetChatId: task.targetChatId || '',
      continueTaskId: task.continueTaskId || '',
      origin: task.origin,
      wrappedPrompt: task.wrappedPrompt,
      caller: { ...task.caller },
      createdAt: task.createdAt,
      dispatchedAt: task.dispatchedAt
    };
    try {
      this.dispatchSink(payload);
    } catch (err) {
      serverLog('warn', 'Failed to emit gemini-task-dispatch SSE event', {
        taskId: task.taskId,
        error: err?.message || String(err)
      });
    }
  }

  _promoteQueue() {
    const maxConcurrent = this._getMaxConcurrent();
    let activeCount = this.state.tasks.filter((t) => ACTIVE_TASK_STATUSES.has(t.status)).length;
    const promoted = [];
    while (activeCount < maxConcurrent) {
      const nextQueued = this.state.tasks.find((t) => t.status === 'queued');
      if (!nextQueued) break;
      nextQueued.status = 'dispatched';
      nextQueued.dispatchedAt = nowIso(this._nowMs());
      activeCount += 1;
      promoted.push(nextQueued);
    }
    if (promoted.length > 0) {
      this.saveState();
      for (const task of promoted) {
        serverLog('info', 'Dispatched queued Gemini web task', {
          taskId: task.taskId,
          mode: task.mode,
          callerType: task.caller?.type
        });
        this._emitDispatch(task);
      }
    }
    return promoted.map((t) => this._cloneTask(t));
  }

  _resolveTargetChat({ mode = 'new_chat', chatUrl = '', continueTaskId = '' } = {}) {
    const cleanContinueTaskId = String(continueTaskId || '').trim();
    const explicitUrl = normalizeGeminiChatUrl(chatUrl);
    if (explicitUrl) {
      return {
        effectiveMode: 'continue_chat',
        targetChatUrl: explicitUrl,
        targetChatId: extractGeminiChatId(explicitUrl),
        continueTaskId: cleanContinueTaskId
      };
    }

    if (cleanContinueTaskId) {
      const refTask = this._findTask(cleanContinueTaskId);
      const refUrl = normalizeGeminiChatUrl(refTask?.chatUrl || refTask?.targetChatUrl || '')
        || (refTask?.chatId ? normalizeGeminiChatUrl(`https://gemini.google.com/app/${encodeURIComponent(refTask.chatId)}`) : '');
      if (refUrl) {
        return {
          effectiveMode: 'continue_chat',
          targetChatUrl: refUrl,
          targetChatId: extractGeminiChatId(refUrl),
          continueTaskId: cleanContinueTaskId
        };
      }
    }

    if (mode === 'continue_chat') {
      let active = null;
      try {
        active = typeof this.config.getActiveGeminiChat === 'function'
          ? this.config.getActiveGeminiChat()
          : null;
      } catch {
        active = null;
      }
      const activeUrl = normalizeGeminiChatUrl(active?.sourceUrl || active?.chatUrl || '')
        || (active?.chatId ? normalizeGeminiChatUrl(`https://gemini.google.com/app/${encodeURIComponent(active.chatId)}`) : '');
      if (activeUrl) {
        return {
          effectiveMode: 'continue_chat',
          targetChatUrl: activeUrl,
          targetChatId: extractGeminiChatId(activeUrl),
          continueTaskId: cleanContinueTaskId
        };
      }
      // Smoothly degrade to new_chat when no target conversation can be resolved.
      return {
        effectiveMode: 'new_chat',
        targetChatUrl: '',
        targetChatId: '',
        continueTaskId: cleanContinueTaskId
      };
    }

    return {
      effectiveMode: mode,
      targetChatUrl: '',
      targetChatId: '',
      continueTaskId: cleanContinueTaskId
    };
  }

  dispatchTask({
    prompt,
    projectPath,
    mode = 'new_chat',
    chatUrl = '',
    continueTaskId = '',
    caller = {},
    title = '',
    timeoutMs = null
  } = {}) {
    const cleanPrompt = String(prompt ?? '').trim();
    if (!cleanPrompt) {
      throw new Error('prompt must be a non-empty string.');
    }
    if (!projectPath || typeof projectPath !== 'string' || !projectPath.trim()) {
      throw new Error('projectPath must be a non-empty absolute path inside allowedRoots.');
    }
    const allowedRoots = this._getAllowedRoots();
    const { resolved: resolvedProjectPath } = validatePath(projectPath, allowedRoots, { access: 'read' });
    if (!fs.existsSync(resolvedProjectPath) || !fs.statSync(resolvedProjectPath).isDirectory()) {
      throw new Error(`projectPath does not exist or is not a directory: ${resolvedProjectPath}`);
    }

    const cleanMode = String(mode || 'new_chat').trim().toLowerCase();
    if (!VALID_TASK_MODES.has(cleanMode)) {
      throw new Error(`Invalid mode "${mode}". Allowed values: new_chat, reuse_worker, continue_chat.`);
    }

    if (caller && typeof caller === 'object' && caller.type !== undefined) {
      const rawCallerType = String(caller.type || '').trim().toLowerCase();
      if (rawCallerType && !VALID_CALLER_TYPES.has(rawCallerType)) {
        throw new Error(`Invalid caller.type "${caller.type}". Allowed values: orca, t3, codex, manual.`);
      }
    }
    const normalizedCaller = normalizeCaller(caller);
    const resolvedTarget = this._resolveTargetChat({
      mode: cleanMode,
      chatUrl,
      continueTaskId
    });
    const effectiveMode = resolvedTarget.effectiveMode;

    const shortId = crypto.randomBytes(4).toString('hex');
    const taskId = `gw_${shortId}`;
    const cleanTitle = truncateString(title || cleanPrompt.split(/\r?\n/)[0], 80);
    const createdAt = nowIso(this._nowMs());
    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.max(1000, Math.floor(Number(timeoutMs)))
      : this._getDefaultTimeoutMs();

    const wrappedPrompt = buildWrappedPrompt({
      taskId,
      projectPath: resolvedProjectPath,
      prompt: cleanPrompt,
      title: cleanTitle,
      mentionName: this.config.geminiTaskMentionName || DEFAULT_MENTION_NAME
    });

    const task = {
      taskId,
      title: cleanTitle,
      prompt: cleanPrompt,
      wrappedPrompt,
      projectPath: resolvedProjectPath,
      mode: effectiveMode,
      requestedMode: cleanMode,
      targetChatId: resolvedTarget.targetChatId,
      targetChatUrl: resolvedTarget.targetChatUrl,
      continueTaskId: resolvedTarget.continueTaskId,
      origin: 'local_caller',
      caller: normalizedCaller,
      workerTabId: null,
      chatId: '',
      chatUrl: '',
      status: 'queued',
      summary: '',
      changedFiles: [],
      error: '',
      completionSource: '',
      callbackNotifiedAt: null,
      callbackError: '',
      createdAt,
      dispatchedAt: null,
      startedAt: null,
      finishedAt: null,
      timeoutMs: effectiveTimeoutMs
    };

    this.state.tasks.push(task);
    this.saveState();
    auditLog({
      event: 'gemini_task_created',
      taskId,
      projectPath: resolvedProjectPath,
      mode: effectiveMode,
      requestedMode: cleanMode,
      targetChatId: resolvedTarget.targetChatId || null,
      continueTaskId: resolvedTarget.continueTaskId || null,
      callerType: normalizedCaller.type
    });

    this._promoteQueue();
    return this._cloneTask(this._findTask(taskId));
  }

  async _notifyCaller(task) {
    if (!task || task.callbackNotifiedAt) {
      return { notified: false, skipped: true };
    }
    const caller = task.caller || {};
    const message = formatReverseDispatchCallbackMessage(task);

    if (caller.type === 'orca' && (caller.sessionId || caller.bot)) {
      try {
        await this.orcaSender(
          {
            ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
            ...(caller.bot ? { bot: caller.bot } : {}),
            message
          },
          this.config
        );
        task.callbackNotifiedAt = nowIso(this._nowMs());
        task.callbackError = '';
        this.saveState();
        serverLog('info', 'Sent Gemini web task callback to Orca session', {
          taskId: task.taskId,
          status: task.status,
          sessionId: caller.sessionId || caller.bot
        });
        return { notified: true, channel: 'orca' };
      } catch (err) {
        task.callbackError = err?.message || String(err);
        this.saveState();
        serverLog('warn', 'Failed to send Gemini web task callback to Orca', {
          taskId: task.taskId,
          error: task.callbackError
        });
        return { notified: false, channel: 'orca', error: task.callbackError };
      }
    }

    if (caller.type === 't3' && (caller.threadId || caller.sessionId)) {
      const targetThreadId = caller.threadId || caller.sessionId;
      try {
        await this.t3Sender(
          {
            threadId: targetThreadId,
            message,
            delivery: 'follow'
          },
          this.config
        );
        task.callbackNotifiedAt = nowIso(this._nowMs());
        task.callbackError = '';
        this.saveState();
        serverLog('info', 'Sent Gemini web task callback to T3 thread', {
          taskId: task.taskId,
          status: task.status,
          threadId: targetThreadId
        });
        return { notified: true, channel: 't3' };
      } catch (err) {
        task.callbackError = err?.message || String(err);
        this.saveState();
        serverLog('warn', 'Failed to send Gemini web task callback to T3', {
          taskId: task.taskId,
          error: task.callbackError
        });
        return { notified: false, channel: 't3', error: task.callbackError };
      }
    }

    return { notified: false, channel: caller.type || 'manual', skipped: true };
  }

  async ackTask(taskId, { status = 'running', chatId = '', chatUrl = '', workerTabId = null, error = '' } = {}) {
    const task = this._findTask(taskId);
    if (!task) {
      return { found: false, task: null };
    }
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      return { found: true, ignored: true, reason: 'already-terminal', task: this._cloneTask(task) };
    }

    const numericTabId = Number(workerTabId);
    const incomingWorkerTabId = Number.isInteger(numericTabId) && numericTabId > 0 ? numericTabId : null;
    if (
      task.workerTabId !== null
      && task.workerTabId !== undefined
      && incomingWorkerTabId !== null
      && incomingWorkerTabId !== Number(task.workerTabId)
    ) {
      serverLog('warn', 'Rejected gemini task ack due to workerTabId mismatch', {
        taskId: task.taskId,
        expectedWorkerTabId: task.workerTabId,
        incomingWorkerTabId
      });
      return { found: true, ignored: true, rejected: true, reason: 'workerTabId-mismatch', task: this._cloneTask(task) };
    }

    const normalizedUrl = normalizeGeminiChatUrl(chatUrl) || (chatId ? normalizeGeminiChatUrl(`https://gemini.google.com/app/${encodeURIComponent(chatId)}`) : '');
    const resolvedChatId = extractGeminiChatId(chatId) || extractGeminiChatId(normalizedUrl);
    const expectedChatId = task.chatId || task.targetChatId || '';
    if (expectedChatId && resolvedChatId && resolvedChatId !== expectedChatId) {
      serverLog('warn', 'Rejected gemini task ack due to chatId mismatch', {
        taskId: task.taskId,
        expectedChatId,
        incomingChatId: resolvedChatId
      });
      return { found: true, ignored: true, rejected: true, reason: 'chatId-mismatch', task: this._cloneTask(task) };
    }

    if ((task.workerTabId === null || task.workerTabId === undefined) && incomingWorkerTabId !== null) {
      task.workerTabId = incomingWorkerTabId;
    }
    if (!task.chatId && resolvedChatId) task.chatId = resolvedChatId;
    if (!task.chatUrl && normalizedUrl) task.chatUrl = normalizedUrl;

    const cleanStatus = String(status || 'running').trim().toLowerCase();
    if (cleanStatus === 'failed') {
      task.status = 'failed';
      task.error = truncateString(error || 'Chrome extension failed to dispatch task to Gemini Web.', 2000);
      task.finishedAt = nowIso(this._nowMs());
      task.completionSource = 'ack_failed';
      this.saveState();
      auditLog({
        event: 'gemini_task_ack_failed',
        taskId: task.taskId,
        error: task.error
      });
      const callback = await this._notifyCaller(task);
      const promoted = this._promoteQueue();
      return { found: true, task: this._cloneTask(task), callback, promoted };
    }

    if (task.status === 'queued' || task.status === 'dispatched') {
      task.status = 'running';
      task.startedAt = task.startedAt || nowIso(this._nowMs());
    }
    this.saveState();
    auditLog({
      event: 'gemini_task_ack_running',
      taskId: task.taskId,
      workerTabId: task.workerTabId ?? null,
      chatId: task.chatId || null
    });
    return { found: true, task: this._cloneTask(task) };
  }

  async reportTask(taskId, { status, summary, changedFiles = [], error = '' } = {}) {
    const task = this._findTask(taskId);
    if (!task) {
      return { found: false, task: null };
    }
    const cleanStatus = String(status || '').trim().toLowerCase();
    if (cleanStatus !== 'completed' && cleanStatus !== 'failed') {
      throw new Error('status must be "completed" or "failed".');
    }
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      return {
        found: true,
        duplicate: true,
        reason: `Task ${task.taskId} already finished with status "${task.status}".`,
        task: this._cloneTask(task)
      };
    }

    task.status = cleanStatus;
    task.summary = truncateString(summary || '', MAX_SUMMARY_CHARS);
    task.changedFiles = normalizeChangedFiles(changedFiles);
    task.error = cleanStatus === 'failed' ? truncateString(error || summary || 'Task failed.', 2000) : '';
    task.finishedAt = nowIso(this._nowMs());
    task.completionSource = 'mcp_report';
    this.saveState();

    auditLog({
      event: 'gemini_task_reported',
      taskId: task.taskId,
      status: task.status,
      changedFilesCount: task.changedFiles.length
    });

    const callback = await this._notifyCaller(task);
    const promoted = this._promoteQueue();
    return { found: true, duplicate: false, task: this._cloneTask(task), callback, promoted };
  }

  async fallbackCompleteTask(taskId, { text = '', summary = '', chatId = '', chatUrl = '', workerTabId = null } = {}) {
    const task = this._findTask(taskId);
    if (!task) {
      return { found: false, task: null };
    }
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      return {
        found: true,
        duplicate: true,
        ignored: true,
        reason: `Task ${task.taskId} already finished with status "${task.status}".`,
        task: this._cloneTask(task)
      };
    }

    const numericTabId = Number(workerTabId);
    const incomingWorkerTabId = Number.isInteger(numericTabId) && numericTabId > 0 ? numericTabId : null;
    if (
      task.workerTabId !== null
      && task.workerTabId !== undefined
      && (incomingWorkerTabId === null || incomingWorkerTabId !== Number(task.workerTabId))
    ) {
      serverLog('warn', 'Rejected fallback-complete due to workerTabId mismatch', {
        taskId: task.taskId,
        expectedWorkerTabId: task.workerTabId,
        incomingWorkerTabId
      });
      auditLog({
        event: 'gemini_task_fallback_rejected',
        taskId: task.taskId,
        reason: 'workerTabId-mismatch',
        expectedWorkerTabId: task.workerTabId,
        incomingWorkerTabId
      });
      return {
        found: true,
        duplicate: false,
        ignored: true,
        rejected: true,
        reason: 'workerTabId-mismatch',
        task: this._cloneTask(task)
      };
    }

    const normalizedUrl = normalizeGeminiChatUrl(chatUrl);
    const resolvedChatId = extractGeminiChatId(chatId) || extractGeminiChatId(normalizedUrl);
    const expectedChatId = task.chatId || task.targetChatId || '';
    if (expectedChatId && (!resolvedChatId || resolvedChatId !== expectedChatId)) {
      serverLog('warn', 'Rejected fallback-complete due to chatId mismatch', {
        taskId: task.taskId,
        expectedChatId,
        incomingChatId: resolvedChatId || null
      });
      auditLog({
        event: 'gemini_task_fallback_rejected',
        taskId: task.taskId,
        reason: 'chatId-mismatch',
        expectedChatId,
        incomingChatId: resolvedChatId || null
      });
      return {
        found: true,
        duplicate: false,
        ignored: true,
        rejected: true,
        reason: 'chatId-mismatch',
        task: this._cloneTask(task)
      };
    }

    if (resolvedChatId && !task.chatId) task.chatId = resolvedChatId;
    if (normalizedUrl && !task.chatUrl) task.chatUrl = normalizedUrl;

    task.status = 'completed';
    task.summary = truncateString(summary || text || '(DOM 兜底完成，未提取到正文)', MAX_SUMMARY_CHARS);
    task.finishedAt = nowIso(this._nowMs());
    task.completionSource = 'dom_fallback';
    this.saveState();

    auditLog({
      event: 'gemini_task_fallback_completed',
      taskId: task.taskId,
      workerTabId: task.workerTabId ?? null,
      chatId: task.chatId || null
    });

    const callback = await this._notifyCaller(task);
    const promoted = this._promoteQueue();
    return { found: true, duplicate: false, task: this._cloneTask(task), callback, promoted };
  }

  cancelTask(taskId, reason = '') {
    const task = this._findTask(taskId);
    if (!task) {
      return { found: false, task: null };
    }
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      return { found: true, alreadyTerminal: true, task: this._cloneTask(task) };
    }
    task.status = 'cancelled';
    task.error = truncateString(reason || 'Cancelled by local request.', 1000);
    task.finishedAt = nowIso(this._nowMs());
    task.completionSource = 'cancelled';
    this.saveState();
    auditLog({
      event: 'gemini_task_cancelled',
      taskId: task.taskId,
      reason: task.error
    });
    const promoted = this._promoteQueue();
    return { found: true, alreadyTerminal: false, task: this._cloneTask(task), promoted };
  }

  async checkTimeouts() {
    const nowMs = this._nowMs();
    const timedOut = [];
    for (const task of this.state.tasks) {
      if (!ACTIVE_TASK_STATUSES.has(task.status)) continue;
      const refIso = task.startedAt || task.dispatchedAt || task.createdAt;
      const refMs = Date.parse(String(refIso || ''));
      if (!Number.isFinite(refMs)) continue;
      const limitMs = Number(task.timeoutMs) > 0 ? Number(task.timeoutMs) : this._getDefaultTimeoutMs();
      if (nowMs - refMs >= limitMs) {
        task.status = 'timed_out';
        task.error = `Task timed out after ${Math.round(limitMs / 1000)}s without completion report.`;
        task.finishedAt = nowIso(nowMs);
        task.completionSource = 'watchdog_timeout';
        timedOut.push(task);
      }
    }
    if (timedOut.length === 0) return [];

    this.saveState();
    for (const task of timedOut) {
      auditLog({
        event: 'gemini_task_timed_out',
        taskId: task.taskId,
        timeoutMs: task.timeoutMs
      });
      await this._notifyCaller(task);
    }
    this._promoteQueue();
    return timedOut.map((t) => this._cloneTask(t));
  }
}
