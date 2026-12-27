import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_CONFIG_FILE = path.resolve(__dirname, '..', 'data', 'config.json');
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'timed_out', 'cancelled']);

function textResult(text, isError = false) {
  return {
    content: [{ type: 'text', text: String(text ?? '') }],
    ...(isError ? { isError: true } : {})
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function loadLocalBridgeConnection(options = {}) {
  const configFile = options.configFile || process.env.GEMINI_WEB_BRIDGE_CONFIG_FILE || DEFAULT_CONFIG_FILE;
  let saved = {};
  if (fs.existsSync(configFile)) {
    try {
      saved = JSON.parse(fs.readFileSync(configFile, 'utf8')) || {};
    } catch (err) {
      throw new Error(`Failed to parse local-dev-mcp config at "${configFile}": ${err?.message || String(err)}`);
    }
  }

  const host = String(options.host || process.env.MCP_HOST || saved.host || '127.0.0.1').trim();
  const port = Number(options.port || process.env.MCP_PORT || saved.port || 18080);
  const explicitUrl = String(options.baseUrl || process.env.GEMINI_WEB_BRIDGE_URL || '').trim();
  const baseUrl = (explicitUrl || `http://${host}:${port}`).replace(/\/+$/, '');
  const token = String(
    options.token ?? process.env.MCP_LOCAL_EVENT_TOKEN ?? saved.localEventToken ?? ''
  ).trim();

  if (!token) {
    throw new Error(
      `Missing localEventToken. Ensure local-dev-mcp has initialized "${configFile}" or set MCP_LOCAL_EVENT_TOKEN.`
    );
  }

  return { baseUrl, token, configFile };
}

export class LocalBridgeHttpClient {
  constructor(options = {}) {
    this.options = options;
    this.fetchImpl = typeof options.fetch === 'function' ? options.fetch : fetch;
  }

  _connection() {
    return loadLocalBridgeConnection(this.options);
  }

  async request(method, pathname, body = undefined, { timeoutMs = 15000 } = {}) {
    const { baseUrl, token } = this._connection();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(`${baseUrl}${pathname}`, {
        method,
        headers: {
          'X-Local-Token': token,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal
      });
      const rawText = await res.text();
      let data = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }
      if (!res.ok || data?.ok === false) {
        const msg = data?.error || data?.message || rawText.slice(0, 300) || `HTTP ${res.status}`;
        const err = new Error(`local-dev-mcp ${method} ${pathname} failed (HTTP ${res.status}): ${msg}`);
        err.status = res.status;
        throw err;
      }
      return data;
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error(`local-dev-mcp ${method} ${pathname} timed out after ${Math.round(timeoutMs / 1000)}s.`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  dispatch(payload) {
    return this.request('POST', '/local/gemini-tasks/dispatch', payload);
  }

  getTask(taskId) {
    return this.request('GET', `/local/gemini-tasks/${encodeURIComponent(String(taskId).trim())}`);
  }

  listTasks({ limit = 20, status = '' } = {}) {
    const params = new URLSearchParams();
    if (limit) params.set('limit', String(limit));
    if (status) params.set('status', String(status));
    const qs = params.toString();
    return this.request('GET', `/local/gemini-tasks${qs ? `?${qs}` : ''}`);
  }
}

function formatTaskDetail(task, extraLines = []) {
  if (!task) return '(task not found)';
  const changedFiles = Array.isArray(task.changedFiles) && task.changedFiles.length > 0
    ? task.changedFiles.join(', ')
    : '(none)';
  return [
    `taskId: ${task.taskId}`,
    `status: ${task.status}${task.completionSource ? ` (${task.completionSource})` : ''}`,
    task.title ? `title: ${task.title}` : null,
    task.mode ? `mode: ${task.mode}` : null,
    task.projectPath ? `projectPath: ${task.projectPath}` : null,
    task.caller?.type ? `caller: ${task.caller.type}${task.caller.sessionId ? ` (${task.caller.sessionId})` : ''}${task.caller.bot ? ` bot=${task.caller.bot}` : ''}` : null,
    task.targetChatUrl && task.targetChatUrl !== task.chatUrl ? `targetChatUrl: ${task.targetChatUrl}` : null,
    task.continueTaskId ? `continueTaskId: ${task.continueTaskId}` : null,
    task.chatUrl ? `chatUrl: ${task.chatUrl}` : null,
    task.createdAt ? `createdAt: ${task.createdAt}` : null,
    task.startedAt ? `startedAt: ${task.startedAt}` : null,
    task.finishedAt ? `finishedAt: ${task.finishedAt}` : null,
    task.callbackNotifiedAt ? `callbackNotifiedAt: ${task.callbackNotifiedAt}` : null,
    task.callbackError ? `callbackError: ${task.callbackError}` : null,
    `changedFiles: ${changedFiles}`,
    task.error ? `error: ${task.error}` : null,
    task.summary ? `summary:\n${task.summary}` : null,
    ...extraLines
  ].filter(Boolean).join('\n');
}

export function registerGeminiWebClientTools(server, options = {}) {
  const client = options.client || new LocalBridgeHttpClient(options);
  const sleepImpl = typeof options.sleep === 'function' ? options.sleep : sleep;
  const nowImpl = typeof options.now === 'function' ? options.now : () => Date.now();

  server.registerTool(
    'gemini_web_dispatch',
    {
      title: 'Dispatch Task to Gemini Web (Reverse Dispatch)',
      description: 'Enqueue and dispatch a task from a local client (Orca / T3 Code / Codex / manual) to Gemini Web via local-dev-mcp and the Chrome bridge extension. Gemini Web executes the task with cloud compute using local MCP tools, then calls gemini_task_report to wake up the caller or make results available via gemini_web_status/gemini_web_wait.',
      inputSchema: {
        prompt: z.string().min(1).describe('Task instruction and acceptance criteria for Gemini Web'),
        projectPath: z.string().min(1).describe('Absolute project directory path inside local-dev-mcp allowedRoots'),
        callerType: z.enum(['orca', 't3', 'codex', 'manual']).optional().describe('Caller type for callback wakeup: "orca", "t3", "codex", or "manual" (default "manual")'),
        callerSessionId: z.string().optional().describe('Originating Orca sessionId (or T3 threadId when callerType="t3") for automatic callback wakeup'),
        mode: z.enum(['new_chat', 'reuse_worker', 'continue_chat']).optional().describe('Tab mode in Chrome: "new_chat" (default, opens background tab), "reuse_worker" (reuses dedicated worker tab), or "continue_chat" (continues an existing Gemini conversation via chatUrl/continueTaskId/activeChat)'),
        chatUrl: z.string().optional().describe('Optional Gemini Web chat URL to continue in an existing conversation'),
        continueTaskId: z.string().optional().describe('Optional previous reverse-dispatch taskId whose bound Gemini chatUrl should be continued'),
        title: z.string().optional().describe('Optional short title for tracking and callback notifications'),
        callerBot: z.string().optional().describe('Optional Orca bot name when callerType="orca" and callerSessionId is omitted'),
        callerLabel: z.string().optional().describe('Optional human-readable caller label')
      },
      annotations: { destructiveHint: false }
    },
    async ({
      prompt,
      projectPath,
      callerType = 'manual',
      callerSessionId = '',
      mode = 'new_chat',
      chatUrl = '',
      continueTaskId = '',
      title = '',
      callerBot = '',
      callerLabel = ''
    }) => {
      try {
        const caller = {
          type: callerType,
          sessionId: callerSessionId || '',
          threadId: callerType === 't3' ? (callerSessionId || '') : '',
          bot: callerBot || '',
          label: callerLabel || ''
        };
        const res = await client.dispatch({
          prompt,
          projectPath,
          mode,
          chatUrl,
          continueTaskId,
          title,
          caller
        });
        const task = res.task;
        const counts = res.counts || {};
        const extra = [
          `queueState: running=${counts.active ?? 0}, queued=${counts.queued ?? 0}, maxConcurrent=${counts.maxConcurrent ?? 1}`,
          'Next: call gemini_web_status(taskId) to check progress, or gemini_web_wait(taskId) to block until completion.'
        ];
        return textResult(formatTaskDetail(task, extra));
      } catch (err) {
        return textResult(`Error: ${err?.message || String(err)}`, true);
      }
    }
  );

  server.registerTool(
    'gemini_web_status',
    {
      title: 'Get Reverse-Dispatched Gemini Web Task Status',
      description: 'Inspect the current state, bound Gemini Web chatUrl, summary, changedFiles, and error of a reverse-dispatched task.',
      inputSchema: {
        taskId: z.string().min(1).describe('Task ID returned by gemini_web_dispatch (e.g. gw_a1b2c3d4)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ taskId }) => {
      try {
        const res = await client.getTask(taskId);
        return textResult(formatTaskDetail(res.task));
      } catch (err) {
        return textResult(`Error: ${err?.message || String(err)}`, true);
      }
    }
  );

  server.registerTool(
    'gemini_web_wait',
    {
      title: 'Wait for Reverse-Dispatched Gemini Web Task',
      description: 'Poll a reverse-dispatched Gemini Web task until it reaches a terminal state (completed, failed, timed_out, or cancelled) or timeoutSeconds elapses. Ideal for synchronous callers such as Codex.',
      inputSchema: {
        taskId: z.string().min(1).describe('Task ID returned by gemini_web_dispatch'),
        timeoutSeconds: z.number().min(1).max(1800).optional().describe('Maximum seconds to wait before returning current state (default 600, max 1800)'),
        pollIntervalSeconds: z.number().min(0.1).max(30).optional().describe('Polling interval in seconds (default 3)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ taskId, timeoutSeconds = 600, pollIntervalSeconds = 3 }) => {
      try {
        const deadlineMs = nowImpl() + Math.max(1000, Math.round(Number(timeoutSeconds) * 1000));
        const intervalMs = Math.max(50, Math.round(Number(pollIntervalSeconds) * 1000));
        let lastTask = null;

        while (true) {
          const res = await client.getTask(taskId);
          lastTask = res.task;
          if (lastTask && TERMINAL_STATUSES.has(lastTask.status)) {
            return textResult(formatTaskDetail(lastTask));
          }
          const remainingMs = deadlineMs - nowImpl();
          if (remainingMs <= 0) {
            return textResult(
              formatTaskDetail(lastTask, [
                `waitResult: timed_out_waiting (task is still "${lastTask?.status || 'unknown'}")`
              ])
            );
          }
          await sleepImpl(Math.min(intervalMs, remainingMs));
        }
      } catch (err) {
        return textResult(`Error: ${err?.message || String(err)}`, true);
      }
    }
  );

  server.registerTool(
    'gemini_web_list',
    {
      title: 'List Reverse-Dispatched Gemini Web Tasks',
      description: 'List recent reverse-dispatched Gemini Web tasks and current running/queued counts (read-only).',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe('Maximum tasks to return (default 20, max 100)'),
        status: z.string().optional().describe('Optional status filter (e.g. "queued", "dispatched", "running", "completed", "failed", or comma-separated list)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ limit = 20, status = '' } = {}) => {
      try {
        const res = await client.listTasks({ limit, status });
        const tasks = Array.isArray(res.tasks) ? res.tasks : [];
        const counts = res.counts || {};
        const header = `Gemini Web Reverse Dispatch Tasks (showing ${tasks.length} | running=${counts.active ?? 0}, queued=${counts.queued ?? 0}, maxConcurrent=${counts.maxConcurrent ?? 1}):`;
        if (tasks.length === 0) {
          return textResult(`${header}\n(no tasks)`);
        }
        const rows = tasks.map((t) => {
          const caller = t.caller?.type || 'manual';
          const chatInfo = t.chatId ? ` chat=${t.chatId}` : '';
          return `• ${t.taskId} | ${t.status} | ${t.mode} | caller=${caller}${chatInfo} | ${t.title || '(untitled)'}\n  project: ${t.projectPath} | created: ${t.createdAt}${t.finishedAt ? ` | finished: ${t.finishedAt}` : ''}`;
        });
        return textResult(`${header}\n\n${rows.join('\n\n')}`);
      } catch (err) {
        return textResult(`Error: ${err?.message || String(err)}`, true);
      }
    }
  );
}

export function createGeminiWebClientServer(options = {}) {
  const server = new McpServer({
    name: 'gemini-web-bridge',
    version: '1.0.0'
  });
  registerGeminiWebClientTools(server, options);
  return server;
}

const isDirectEntry = Boolean(
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)
);

if (isDirectEntry) {
  const server = createGeminiWebClientServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
