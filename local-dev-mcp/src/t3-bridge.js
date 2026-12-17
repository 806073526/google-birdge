import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { validatePath, killProcessTree, truncateOutput } from './guardrails.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MCP_RUNS_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'data',
  't3-mcp-runs.json'
);

async function registerDispatchedRun(config, threadId, messageText) {
  let runId = null;
  try {
    const shown = await t3ThreadShow({ threadId, messages: 1 }, config);
    const runMatch = /latestRunId:\s*(\S+)/i.exec(shown);
    runId = runMatch?.[1] || null;
  } catch {
    // best effort; SQLite fallback will still classify MCP messages
  }
  const record = {
    threadId,
    runId,
    messagePreview: String(messageText || '').slice(0, 80),
    registeredAt: new Date().toISOString()
  };
  try {
    const activeMonitor = config?.t3Monitor || null;
    if (typeof activeMonitor?.registerMcpRun === 'function') {
      activeMonitor.registerMcpRun(record);
      activeMonitor.trackThread?.({ threadId, runId, ordinal: null });
      activeMonitor.scheduleScan?.(400);
    } else {
      const registryPath = config?.t3McpRunsFile || DEFAULT_MCP_RUNS_FILE;
      let runs = [];
      try {
        const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
        runs = Array.isArray(parsed?.runs) ? parsed.runs : [];
      } catch {
        runs = [];
      }
      const duplicate = runs.some((item) => (
        item?.threadId === threadId && ((runId && item.runId === runId) || (!runId && !item.runId))
      ));
      if (!duplicate) runs.push(record);
      fs.mkdirSync(path.dirname(registryPath), { recursive: true });
      fs.writeFileSync(registryPath, JSON.stringify({ version: 1, runs: runs.slice(-400) }, null, 2), 'utf8');
    }
  } catch {
    // never break dispatch on bookkeeping
  }
  return runId;
}

const DEFAULT_T3_EXE = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 't3code', 'T3 Code (Nightly).exe');
const DEFAULT_T3_ENTRY = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 't3code', 'resources', 'server.asar', 'apps', 'server', 'dist', 'bin.mjs');
const DEFAULT_T3_HOME = path.join(os.homedir(), '.t3');
const DEFAULT_T3_SERVER_ORIGIN = 'http://127.0.0.1:3773';

export function resolveSendMode(delivery, config = {}) {
  if (delivery === 'queue' || delivery === 'steer' || delivery === 'restart') {
    return delivery;
  }
  const settingsPath = path.join(
    config.t3Home || DEFAULT_T3_HOME,
    'userdata',
    'client-settings.json'
  );
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    if (settings?.followUpBehavior === 'queue') return 'queue';
  } catch {
    // Missing or unreadable settings fall back to T3's auto behavior.
  }
  return 'auto';
}

function runT3Cli(args, config, { stdinText = null, timeoutMs = 30000 } = {}) {
  const exePath = config.t3ExePath || DEFAULT_T3_EXE;
  const entryPath = config.t3EntryScript || DEFAULT_T3_ENTRY;
  const t3Home = config.t3Home || DEFAULT_T3_HOME;

  if (!fs.existsSync(exePath)) {
    throw new Error(`T3 Code executable not found at "${exePath}". Make sure T3 Code Desktop is installed.`);
  }
  const asarRoot = entryPath.includes('.asar')
    ? entryPath.slice(0, entryPath.indexOf('.asar') + 5)
    : entryPath;
  if (!fs.existsSync(asarRoot)) {
    throw new Error(`T3 Code server bundle not found at "${asarRoot}".`);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(exePath, [entryPath, ...args], {
      windowsHide: true,
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        T3CODE_HOME: t3Home,
        ELECTRON_RUN_AS_NODE: '1',
        T3CODE_DESKTOP_CLI_LAUNCHER: '1'
      }
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        killProcessTree(child.pid);
        reject(new Error(`T3 CLI timed out after ${Math.round(timeoutMs / 1000)}s`));
      }
    }, timeoutMs);

    child.stdout.on('data', (c) => stdoutChunks.push(c));
    child.stderr.on('data', (c) => stderrChunks.push(c));

    child.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        reject(new Error(stderr || stdout || `T3 CLI exited with code ${code}`));
        return;
      }
      resolve({ stdout, stderr });
    });

    if (stdinText !== null && child.stdin) {
      child.stdin.write(stdinText, 'utf8');
      child.stdin.end();
    }
  });
}

function validateThreadId(threadId) {
  if (!threadId || typeof threadId !== 'string') {
    throw new Error('threadId must be a non-empty string.');
  }
  const trimmed = threadId.trim();
  if (!trimmed || trimmed.startsWith('-') || /\s/.test(trimmed)) {
    throw new Error(`Invalid threadId: "${threadId}".`);
  }
  return trimmed;
}

export async function t3ThreadList({ projectPath, status, titleContains, limit = 15 }, config, allowedRoots) {
  const { resolved } = validatePath(projectPath, allowedRoots);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Project directory does not exist: ${resolved}`);
  }

  const { stdout } = await runT3Cli(['thread', 'list', '--project', resolved, '--json'], config);
  let threads = JSON.parse(stdout || '[]');
  if (!Array.isArray(threads)) {
    throw new Error('Unexpected response format from t3 thread list.');
  }

  if (status) {
    threads = threads.filter((t) => t.status === status);
  }
  if (titleContains) {
    const q = titleContains.toLowerCase();
    threads = threads.filter((t) => (t.title || '').toLowerCase().includes(q));
  }

  const total = threads.length;
  const sliced = threads.slice(0, limit);
  if (sliced.length === 0) {
    return `No T3 Code threads found for ${resolved}.`;
  }

  const lines = sliced.map(
    (t) =>
      `• ${t.threadId} | ${t.status} | ${t.providerInstanceId || '?'}/${t.model || '?'} | ${t.updatedAt || t.createdAt}\n  title: ${t.title}\n  link: ${t.link || '(none)'}`
  );
  return truncateOutput(
    `Found ${total} thread(s) for ${resolved} (showing ${sliced.length}):\n\n${lines.join('\n\n')}`,
    config.maxOutputBytes
  );
}

export async function t3HandoffStart(
  { projectPath, title, message, provider, model, worktreeBase, branch },
  config,
  allowedRoots
) {
  const { resolved } = validatePath(projectPath, allowedRoots);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Project directory does not exist: ${resolved}`);
  }
  if ((provider && !model) || (!provider && model)) {
    throw new Error('Both provider and model must be specified together (or omit both to use project default).');
  }
  if (branch && !worktreeBase) {
    throw new Error('worktreeBase (e.g. "HEAD" or "main") is required when branch is specified.');
  }
  for (const [k, v] of [['title', title], ['provider', provider], ['model', model], ['worktreeBase', worktreeBase], ['branch', branch]]) {
    if (v !== undefined && typeof v === 'string' && v.startsWith('-')) {
      throw new Error(`Invalid ${k} starting with "-".`);
    }
  }

  const args = ['thread', 'start', '--json'];
  if (title) {
    args.push('--title', title);
  } else {
    args.push('--generate-title');
  }
  if (provider && model) {
    args.push('--provider', provider, '--model', model);
  }
  if (worktreeBase) {
    args.push('--worktree', worktreeBase);
    if (branch) {
      args.push('--branch', branch);
    }
  }
  args.push(resolved, '-');

  const { stdout } = await runT3Cli(args, config, { stdinText: message, timeoutMs: 35000 });
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return truncateOutput(stdout, config.maxOutputBytes);
  }
  const threadId = parsed.threadId || parsed.id || 'unknown';
  if (threadId && threadId !== 'unknown') {
    await registerDispatchedRun(config, threadId, message);
  }

  return [
    `Started local T3 Code thread!`,
    `threadId: ${threadId}`,
    parsed.title ? `title: ${parsed.title}` : null,
    parsed.projectId ? `projectId: ${parsed.projectId}` : null,
    parsed.link ? `link: ${parsed.link}` : null,
    `projectPath: ${resolved}`,
    `Use t3_thread_show with threadId="${parsed.threadId || parsed.id}" to inspect progress.`
  ]
    .filter(Boolean)
    .join('\n');
}

export async function t3ThreadSend({ threadId, message, delivery = 'follow' }, config) {
  const safeId = validateThreadId(threadId);
  const mode = resolveSendMode(delivery, config);
  const parsed = await withT3FullAccessMcpSession(
    config,
    { label: 'local-dev-mcp send thread' },
    (callTool) => callTool('t3_thread_send', {
      threadId: safeId,
      message,
      mode
    })
  );
  await registerDispatchedRun(config, safeId, message);
  return truncateOutput(
    [
      `Message sent to T3 Code thread ${safeId}`,
      `requestedDelivery: ${delivery}`,
      `mode: ${mode}`,
      parsed?.delivery ? `resultDelivery: ${parsed.delivery}` : null,
      JSON.stringify(parsed, null, 2)
    ].filter(Boolean).join('\n'),
    config.maxOutputBytes
  );
}

export async function t3ThreadShow({ threadId, messages = 6 }, config) {
  const safeId = validateThreadId(threadId);
  const { stdout } = await runT3Cli(
    ['thread', 'show', safeId, '--messages', String(messages), '--json'],
    config
  );
  const data = JSON.parse(stdout);
  const t = data.thread || {};
  const msgs = Array.isArray(data.messages) ? data.messages : [];

  const header = [
    `Thread: ${t.threadId || safeId}`,
    `Title: ${t.title || '(untitled)'}`,
    `Status: ${t.status || 'unknown'} | Model: ${t.providerInstanceId || '?'}/${t.model || '?'}`,
    t.createdBy || t.creationSource ? `Origin: ${t.createdBy || '?'}/${t.creationSource || '?'}` : null,
    t.latestRunId ? `LatestRunId: ${t.latestRunId}` : null,
    t.activeRunId ? `ActiveRunId: ${t.activeRunId}` : null,
    Number.isFinite(t.runCount) ? `RunCount: ${t.runCount}` : null,
    t.link ? `Link: ${t.link}` : null,
    `Updated: ${t.updatedAt || t.createdAt || 'unknown'}`
  ]
    .filter(Boolean)
    .join('\n');

  const body = msgs.length
    ? msgs.map((m) => `[${m.role}] (${m.runId || ''})\n${m.text || ''}`).join('\n\n---\n\n')
    : '(no messages)';

  return truncateOutput(`${header}\n\n=== Latest ${msgs.length} Message(s) ===\n\n${body}`, config.maxOutputBytes);
}

// ---------------------------------------------------------------------------
// Official T3 Code MCP channel (running server `/mcp`, JSON-RPC over HTTP).
// Uses the official one-time MCP OAuth full-access flow: a short-lived CLI
// session mints a FULL pairing code, OAuth exchanges it for an in-memory
// full-access token, and both are revoked in `finally`. Only the specific
// tool needed for the operation is called; no delete/archive tool is ever
// invoked or exposed.
// ---------------------------------------------------------------------------

function t3ServerOrigin(config) {
  const raw = config.t3ServerOrigin || DEFAULT_T3_SERVER_ORIGIN;
  return String(raw).replace(/\/+$/, '');
}

function t3CliEnv(config) {
  return {
    ...process.env,
    T3CODE_HOME: config.t3Home || DEFAULT_T3_HOME,
    ELECTRON_RUN_AS_NODE: '1',
    T3CODE_DESKTOP_CLI_LAUNCHER: '1'
  };
}

function execT3CliCapture(args, config, timeoutMs = 30000) {
  const exePath = config.t3ExePath || DEFAULT_T3_EXE;
  const entryPath = config.t3EntryScript || DEFAULT_T3_ENTRY;
  const t3Home = config.t3Home || DEFAULT_T3_HOME;

  if (!fs.existsSync(exePath)) {
    throw new Error(`T3 Code executable not found at "${exePath}". Make sure T3 Code Desktop is installed.`);
  }
  const asarRoot = entryPath.includes('.asar')
    ? entryPath.slice(0, entryPath.indexOf('.asar') + 5)
    : entryPath;
  if (!fs.existsSync(asarRoot)) {
    throw new Error(`T3 Code server bundle not found at "${asarRoot}".`);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(exePath, [entryPath, ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: t3CliEnv(config)
    });
    const out = [];
    const err = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        killProcessTree(child.pid);
        reject(new Error(`T3 CLI timed out after ${Math.round(timeoutMs / 1000)}s`));
      }
    }, timeoutMs);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (e) => {
      clearTimeout(timer);
      if (!settled) { settled = true; reject(e); }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        // Never surface stdout: `auth session issue --json` prints a bearer
        // token there. Only stderr (which never carries issued credentials)
        // is safe to include in an error.
        reject(new Error(stderr.trim() || `T3 CLI exited with code ${code}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

const T3_FULL_ACCESS = 'full-access';
const T3_MCP_OAUTH_REDIRECT_URI = 'http://127.0.0.1/t3-code-local-mcp-oauth';

function oauthFormEncode(fields) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields || {})) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  return params.toString();
}

async function issueT3McpClientSession(config, label) {
  const { stdout } = await execT3CliCapture(
    [
      'auth', 'session', 'issue',
      '--scope', 'orchestration:read',
      '--scope', 'orchestration:operate',
      '--scope', 'settings:write',
      '--scope', 'source-control:write',
      '--scope', 'access:write',
      '--ttl', '2m',
      '--label', label,
      '--json'
    ],
    config
  );
  const parsed = parseJsonLoose(stdout);
  if (!parsed || !parsed.token || !parsed.sessionId) {
    throw new Error('Failed to issue a temporary T3 MCP client session.');
  }
  return { token: parsed.token, sessionId: parsed.sessionId };
}

// Pairing links issued with `access: "full-access"` have subject
// `mcp-approval:full-access`, which T3 hides from the generic pairing list.
// Revoke the one-time pairing link when it was not yet consumed, then revoke
// the OAuth session token through the official revocation endpoint.
// `t3 auth session revoke` takes the session id via `--session-id`.
async function revokeT3McpClientSession(config, sessionId) {
  if (!sessionId) return;
  try {
    await execT3CliCapture(['auth', 'session', 'revoke', '--session-id', sessionId], config, 15000);
  } catch {
    // Best-effort cleanup; the session is short-lived (2m) anyway.
  }
}

function t3OAuthFetch(origin, controller) {
  return async (pathname, { method = 'GET', headers = {}, body, timeoutMs = 10000 } = {}) => {
    const requestController = new AbortController();
    const onAbort = () => requestController.abort();
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => requestController.abort(), timeoutMs);
    try {
      const res = await fetch(`${origin}${pathname}`, {
        method,
        headers,
        body,
        redirect: 'manual',
        signal: requestController.signal
      });
      const text = await res.text();
      let payload = null;
      try { payload = JSON.parse(text); } catch {}
      return { status: res.status, headers: res.headers, text, payload };
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
    }
  };
}

function ensureOAuthOk(res, label) {
  if (res.status < 200 || res.status >= 300 || (res.payload && res.payload.error)) {
    const errorCode = res.payload?.error || `HTTP ${res.status}`;
    const errorDescription = res.payload?.error_description || res.payload?.message || res.text.slice(0, 300);
    throw new Error(`${label} failed: ${errorCode}${errorDescription ? ` (${errorDescription})` : ''}`);
  }
  return res.payload;
}

function sanitizeOAuthErrorText(text) {
  return String(text || '')
    .replace(/\b(?:FULL|SUPERVISED|EDITS|READ|AUTO)-[A-Z0-9]{6,}\b/gi, '[redacted-approval-code]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]');
}

function oauthRedirectCode(res, label, expectedState = null) {
  const checkState = (params) => {
    if (expectedState && params.get('state') !== expectedState) {
      throw new Error(`${label} returned a mismatched state parameter.`);
    }
  };
  const parseRedirect = (target) => {
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
      throw new Error(`${label} returned an invalid OAuth redirect.`);
    }
    try {
      return new URL(target);
    } catch {
      throw new Error(`${label} returned an invalid OAuth redirect.`);
    }
  };
  let location = res.headers.get('location') || '';
  if (!location && res.payload?.redirectTo) {
    location = String(res.payload.redirectTo);
  }
  if (!location) {
    throw new Error(`${label} did not return an OAuth redirect.`);
  }
  const redirect = parseRedirect(location);
  if (redirect.searchParams.get('error')) {
    throw new Error(`${label} was denied: ${redirect.searchParams.get('error_description') || redirect.searchParams.get('error')}`);
  }
  const code = redirect.searchParams.get('code');
  if (!code) {
    throw new Error(`${label} did not return an authorization code.`);
  }
  checkState(redirect.searchParams);
  return code;
}

async function readJsonRpcPayloads(res) {
  const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const text = await res.text();
  if (contentType === 'text/event-stream') {
    const payloads = [];
    let dataLines = [];
    const flush = () => {
      if (dataLines.length === 0) return;
      const data = dataLines.join('\n').trim();
      dataLines = [];
      if (!data) return;
      const parsed = parseJsonLoose(data);
      payloads.push(parsed ?? data);
    };
    for (const line of text.split(/\r?\n/)) {
      if (line === '') {
        flush();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    flush();
    return { contentType, text, payloads };
  }
  const parsed = parseJsonLoose(text);
  return { contentType, text, payloads: parsed === null ? [] : [parsed] };
}

/**
 * Performs the official T3 Code one-time MCP OAuth flow with a FULL pairing
 * code, then opens one short-lived `/mcp` connection. All credentials stay in
 * memory only and the MCP OAuth token and temporary pairing-session are always
 * revoked in `finally`.
 */
async function withT3FullAccessMcpSession(config, { label = 'local-dev-mcp' } = {}, run) {
  const origin = t3ServerOrigin(config);
  const budgetMs = Number(config.commandTimeoutMs) > 0 ? Math.max(Number(config.commandTimeoutMs), 60000) : 60000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  let issuedSession = null;
  let pairingLinkId = '';
  let oauthAccessToken = '';
  const oauthFetch = t3OAuthFetch(origin, controller);

  try {
    issuedSession = await issueT3McpClientSession(config, label);

    // 1) Issue a one-time full-access approval code through the official
    // authenticated pairing-token API.
    const pairingRes = await oauthFetch('/api/auth/pairing-token', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${issuedSession.token}`,
        accept: 'application/json',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ access: T3_FULL_ACCESS, label })
    });
    const pairing = ensureOAuthOk(pairingRes, 'T3 pairing-token issuance');
    if (!pairing?.id || !pairing?.credential) {
      throw new Error('T3 pairing-token issuance returned an incomplete credential.');
    }
    pairingLinkId = String(pairing.id);
    const approvalCode = pairing.credential;

    // 2) Official MCP OAuth: dynamic registration.
    const registerRes = await oauthFetch('/oauth/mcp/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_name: label,
        redirect_uris: [T3_MCP_OAUTH_REDIRECT_URI],
        token_endpoint_auth_method: 'none'
      })
    });
    const registered = ensureOAuthOk(registerRes, 'T3 MCP OAuth register');
    if (!registered?.client_id) {
      throw new Error('T3 MCP OAuth register did not return a client_id.');
    }

    // 3) PKCE (S256) authorization request.
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('base64url');
    const resource = `${origin}/mcp`;
    const authorization = {
      response_type: 'code',
      client_id: registered.client_id,
      redirect_uri: T3_MCP_OAUTH_REDIRECT_URI,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
      resource
    };

    // 4) Validation step: the authorize endpoint verifies the client,
    // redirect URI, PKCE challenge and resource before approval.
    const authorizeRes = await oauthFetch(`/oauth/mcp/authorize?${oauthFormEncode(authorization)}`, {
      method: 'GET',
      headers: { accept: 'application/json, text/html' }
    });
    if (authorizeRes.status < 300 || authorizeRes.status >= 400 || !authorizeRes.headers.get('location')) {
      throw new Error(`T3 MCP OAuth authorize failed (HTTP ${authorizeRes.status}).`);
    }

    // 5) Approve with the one-time FULL pairing code.
    const decisionRes = await oauthFetch('/oauth/mcp/decision', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        authorization,
        decision: {
          _tag: 'pairing-code',
          access: T3_FULL_ACCESS,
          code: approvalCode
        }
      })
    });
    ensureOAuthOk(decisionRes, 'T3 MCP OAuth decision');
    const authorizationCode = oauthRedirectCode(decisionRes, 'T3 MCP OAuth decision', state);

    // 6) Exchange the authorization code for the in-memory full-access token.
    const tokenRes = await oauthFetch('/oauth/mcp/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: oauthFormEncode({
        grant_type: 'authorization_code',
        code: authorizationCode,
        redirect_uri: T3_MCP_OAUTH_REDIRECT_URI,
        client_id: registered.client_id,
        code_verifier: codeVerifier,
        resource
      })
    });
    const tokenPayload = ensureOAuthOk(tokenRes, 'T3 MCP OAuth token exchange');
    if (!tokenPayload?.access_token) {
      throw new Error('T3 MCP OAuth token exchange did not return an access_token.');
    }
    oauthAccessToken = tokenPayload.access_token;
    if (tokenPayload.scope && !String(tokenPayload.scope).split(/\s+/).includes('orchestration:operate')) {
      throw new Error('T3 MCP OAuth token is missing orchestration:operate.');
    }

    const baseHeaders = {
      authorization: `Bearer ${oauthAccessToken}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json'
    };
    let nextId = 0;
    let mcpSessionId = '';
    let mcpProtocolVersion = '';
    const postRpc = async (method, params, { notification = false } = {}) => {
      const message = notification
        ? { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }
        : { jsonrpc: '2.0', id: `local-dev-mcp-${nextId++}`, method, ...(params === undefined ? {} : { params }) };
      const res = await fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          ...baseHeaders,
          ...(mcpSessionId ? { 'mcp-session-id': mcpSessionId } : {}),
          ...(mcpProtocolVersion ? { 'mcp-protocol-version': mcpProtocolVersion } : {})
        },
        body: JSON.stringify(message),
        signal: controller.signal
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid) mcpSessionId = sid;
      const read = await readJsonRpcPayloads(res);
      for (const entry of read.payloads) {
        if (entry && typeof entry === 'object' && typeof entry.result?.protocolVersion === 'string') {
          mcpProtocolVersion = entry.result.protocolVersion;
        }
      }
      return { res, ...read };
    };

    const init = await postRpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'local-dev-mcp', version: '1.0.0' }
    });
    if (init.res.status !== 200) {
      throw new Error(`T3 MCP initialize failed (HTTP ${init.res.status}): ${sanitizeOAuthErrorText(init.text).slice(0, 300)}`);
    }
    const initResponse = init.payloads.find((entry) => entry && typeof entry === 'object' && entry.id === 'local-dev-mcp-0');
    if (!initResponse || initResponse.error) {
      throw new Error(`T3 MCP initialize failed: ${initResponse?.error?.message || 'no JSON-RPC response'}`);
    }
    mcpProtocolVersion = initResponse.result?.protocolVersion || mcpProtocolVersion || '2025-06-18';

    const initialized = await postRpc('notifications/initialized', undefined, { notification: true });
    if (initialized.res.status !== 202 && (initialized.res.status < 200 || initialized.res.status >= 300)) {
      throw new Error(`T3 MCP initialized notification failed (HTTP ${initialized.res.status}).`);
    }

    const callTool = async (toolName, toolArgs) => {
      if (!['t3_thread_read', 't3_thread_update', 't3_thread_organize', 't3_thread_send'].includes(toolName)) {
        throw new Error(`Tool ${toolName} is not allowed for thread management.`);
      }
      const requestId = `local-dev-mcp-${nextId}`;
      const call = await postRpc('tools/call', { name: toolName, arguments: toolArgs || {} });
      if (call.res.status !== 200) {
        throw new Error(`T3 MCP ${toolName} failed (HTTP ${call.res.status}): ${sanitizeOAuthErrorText(call.text).slice(0, 300)}`);
      }
      const envelope = call.payloads.find((entry) => entry && typeof entry === 'object' && entry.id === requestId);
      if (!envelope) {
        throw new Error(`T3 MCP ${toolName} returned a non-JSON response.`);
      }
      if (envelope.error) {
        throw new Error(`T3 MCP ${toolName} rejected the request: ${envelope.error.message || JSON.stringify(envelope.error)}`);
      }
      const result = envelope.result || {};
      const textPart = Array.isArray(result.content)
        ? result.content.find((p) => p && p.type === 'text' && typeof p.text === 'string')?.text
        : undefined;
      const parsed = result.structuredContent ?? parseJsonLoose(textPart);
      if (result.isError) {
        const message = parsed?.message || textPart || `T3 MCP ${toolName} failed.`;
        throw new Error(message);
      }
      return parsed ?? (textPart !== undefined ? textPart : result);
    };
    return await run(callTool);
  } finally {
    clearTimeout(timer);
    try {
      const cleanupFetch = t3OAuthFetch(origin, new AbortController());
      if (pairingLinkId && issuedSession?.token) {
        try {
          await cleanupFetch('/api/auth/pairing-links/revoke', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${issuedSession.token}`,
              'content-type': 'application/json',
              accept: 'application/json'
            },
            body: JSON.stringify({ id: pairingLinkId }),
            timeoutMs: 8000
          });
        } catch {
          // Best-effort cleanup of an unused one-time approval code.
        }
      }
      try {
        if (oauthAccessToken) {
          await cleanupFetch('/oauth/mcp/revoke', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
            body: oauthFormEncode({ token: oauthAccessToken }),
            timeoutMs: 8000
          });
        }
      } catch {
        // Best-effort cleanup; the token is memory-only and short-lived.
      }
    } finally {
      if (issuedSession?.sessionId) {
        await revokeT3McpClientSession(config, issuedSession.sessionId);
      }
    }
  }
}

function validateNonEmptyTitle(value) {
  if (typeof value !== 'string') {
    throw new Error('title must be a non-empty string.');
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('title must be a non-empty string.');
  }
  if (trimmed.length > 500) {
    throw new Error('title must be 500 characters or fewer.');
  }
  return trimmed;
}

async function readT3ThreadVia(callTool, threadId) {
  const data = await callTool('t3_thread_read', {
    threadId,
    view: 'messages',
    limit: 1,
    maxCharsPerItem: 1
  });
  return data?.thread || null;
}

function summarizeThreadState(thread) {
  if (!thread) return 'unknown';
  const parts = [];
  parts.push(`title: ${thread.title || '(untitled)'}`);
  if (typeof thread.settled === 'boolean') {
    parts.push(`settled: ${thread.settled}${thread.settledAt ? ` (${thread.settledAt})` : ''}`);
  }
  if (typeof thread.archived === 'boolean') parts.push(`archived: ${thread.archived}`);
  if (typeof thread.status === 'string') parts.push(`status: ${thread.status}`);
  if (typeof thread.runtimeMode === 'string') parts.push(`runtimeMode: ${thread.runtimeMode}`);
  if (typeof thread.interactionMode === 'string') parts.push(`interactionMode: ${thread.interactionMode}`);
  return parts.join(' | ');
}

export async function t3ThreadRename({ threadId, title }, config) {
  const safeId = validateThreadId(threadId);
  const safeTitle = validateNonEmptyTitle(title);

  return withT3FullAccessMcpSession(config, { label: 'local-dev-mcp rename thread' }, async (callTool) => {
    const before = await readT3ThreadVia(callTool, safeId);
    if (!before) {
      throw new Error(`T3 Code thread not found: ${safeId}`);
    }
    const previousTitle = before.title || '';

    const result = await callTool('t3_thread_update', {
      threadId: safeId,
      action: 'rename',
      title: safeTitle
    });

    const after = await readT3ThreadVia(callTool, safeId);
    const newTitle = after?.title ?? result?.title ?? safeTitle;

    const lines = [
      `Renamed T3 Code thread ${safeId}.`,
      `previousTitle: ${previousTitle}`,
      `newTitle: ${newTitle}`,
      `before: ${summarizeThreadState(before)}`,
      `after: ${summarizeThreadState(after)}`
    ];
    if (result && result.commandId) lines.push(`commandId: ${result.commandId}`);
    if (result && Number.isFinite(result.sequence)) lines.push(`sequence: ${result.sequence}`);
    return truncateOutput(lines.join('\n'), config.maxOutputBytes);
  });
}

export async function t3ThreadSettle({ threadId }, config) {
  const safeId = validateThreadId(threadId);

  return withT3FullAccessMcpSession(config, { label: 'local-dev-mcp settle thread' }, async (callTool) => {
    const before = await readT3ThreadVia(callTool, safeId);
    if (!before) {
      throw new Error(`T3 Code thread not found: ${safeId}`);
    }
    if (before.archived === true) {
      throw new Error(`Thread ${safeId} is archived; it cannot be marked done while archived.`);
    }

    const result = await callTool('t3_thread_organize', {
      threadId: safeId,
      action: 'settle'
    });

    const after = await readT3ThreadVia(callTool, safeId);
    const settlesWhenTurnEnds = result && result.settlesWhenTurnEnds === true;
    const settled = after?.settled === true;

    const lines = [
      settlesWhenTurnEnds
        ? `Marked T3 Code thread ${safeId} as done (settles when the current turn ends).`
        : `Marked T3 Code thread ${safeId} as done.`,
      `previousSettled: ${before.settled === true}`,
      `settled: ${settled}`,
      `before: ${summarizeThreadState(before)}`,
      `after: ${summarizeThreadState(after)}`
    ];
    if (result && result.sequence !== undefined) lines.push(`sequence: ${result.sequence}`);
    lines.push(`Restore (if needed): call T3 Code's official organize action "unsettle" for threadId="${safeId}" (t3_thread_organize).`);
    return truncateOutput(lines.join('\n'), config.maxOutputBytes);
  });
}

