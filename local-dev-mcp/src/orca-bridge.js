import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { validatePath, killProcessTree, truncateOutput } from './guardrails.js';

export const DEFAULT_ORCA_EXE = path.join(
  os.homedir(),
  'AppData',
  'Local',
  'Programs',
  'Orca',
  'resources',
  'bin',
  'orca.exe'
);

export const DEFAULT_ORCA_RUNTIME_FILE = path.join(
  os.homedir(),
  'AppData',
  'Roaming',
  'Orca',
  'orca-runtime.json'
);

const ORCA_SESSION_PREFIX = 'orca_session_id:';

export function stripOrcaSessionPrefix(id) {
  const raw = String(id || '').trim();
  if (!raw) return '';
  if (raw.startsWith(ORCA_SESSION_PREFIX)) {
    return raw.slice(ORCA_SESSION_PREFIX.length).trim();
  }
  if (raw.startsWith('orca:')) {
    return raw.slice(5).trim();
  }
  return raw;
}

export function formatOrcaSessionAddress(id) {
  const raw = String(id || '').trim();
  if (!raw) return '';
  if (raw.startsWith('term_') || raw.startsWith('dispatch:') || raw.startsWith('run:')) {
    return raw;
  }
  const bare = stripOrcaSessionPrefix(raw);
  return bare ? `${ORCA_SESSION_PREFIX}${bare}` : '';
}

function validateSafeArg(name, value) {
  if (value === undefined || value === null) return '';
  const str = String(value).trim();
  if (!str) return '';
  if (str.startsWith('-')) {
    throw new Error(`Invalid ${name} starting with "-".`);
  }
  if (/[\r\n\0]/.test(str)) {
    throw new Error(`Invalid ${name}: control characters are not allowed.`);
  }
  return str;
}

function sanitizeSecrets(text, secret) {
  let out = String(text || '');
  if (secret) {
    out = out.split(String(secret)).join('[redacted]');
  }
  return out.replace(/"authToken"\s*:\s*"[^"]+"/gi, '"authToken":"[redacted]"');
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

function resolveOrcaExecutable(config = {}) {
  const configured = config.orcaExePath || process.env.ORCA_EXE_PATH || DEFAULT_ORCA_EXE;
  if (fs.existsSync(configured)) {
    return { exePath: configured, extraArgs: Array.isArray(config.orcaExePrefixArgs) ? config.orcaExePrefixArgs : [] };
  }
  const fallbackCmd = configured.replace(/\.exe$/i, '.cmd');
  if (fallbackCmd !== configured && fs.existsSync(fallbackCmd)) {
    return { exePath: fallbackCmd, extraArgs: [] };
  }
  throw new Error(`Orca CLI executable not found at "${configured}". Make sure Orca Desktop is installed.`);
}

/**
 * Execute the official Orca native CLI (`orca.exe ... --json`) without shell interpolation.
 */
export function runOrcaCli(args, config = {}, { stdinText = null, timeoutMs = 30000, allowExitCodes = [0] } = {}) {
  if (typeof config?.orcaCliRunner === 'function') {
    return Promise.resolve(config.orcaCliRunner(args, { stdinText, timeoutMs, allowExitCodes }));
  }

  const { exePath, extraArgs } = resolveOrcaExecutable(config);
  const fullArgs = [...extraArgs, ...args];

  return new Promise((resolve, reject) => {
    const child = spawn(exePath, fullArgs, {
      windowsHide: true,
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: { ...process.env }
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        killProcessTree(child.pid);
        reject(new Error(`Orca CLI timed out after ${Math.round(timeoutMs / 1000)}s`));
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
      const parsed = parseJsonLoose(stdout);
      if (!allowExitCodes.includes(code)) {
        const rpcErr = parsed?.ok === false
          ? (parsed?.error?.message || parsed?.error?.code || '')
          : '';
        reject(new Error(sanitizeSecrets(rpcErr || stderr || stdout || `Orca CLI exited with code ${code}`)));
        return;
      }
      resolve({ code, stdout, stderr, json: parsed });
    });

    if (stdinText !== null && child.stdin) {
      child.stdin.write(stdinText, 'utf8');
      child.stdin.end();
    }
  });
}

/**
 * Call Orca's official local Named-Pipe Runtime RPC (reads endpoint & authToken from orca-runtime.json).
 * Never exposes authToken in logs or errors.
 */
export async function callOrcaRuntimeRpc(method, params = {}, config = {}, { timeoutMs = 15000 } = {}) {
  if (typeof config?.orcaRuntimeRpc === 'function') {
    return await config.orcaRuntimeRpc(method, params, { timeoutMs });
  }

  const runtimeFile = config.orcaRuntimeFile || DEFAULT_ORCA_RUNTIME_FILE;
  if (!fs.existsSync(runtimeFile)) {
    throw new Error(`Orca runtime metadata not found at "${runtimeFile}". Is Orca running?`);
  }

  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
  } catch {
    throw new Error('Failed to parse Orca runtime metadata.');
  }

  const transport = Array.isArray(metadata?.transports)
    ? metadata.transports.find((t) => t && (t.kind === 'named-pipe' || t.kind === 'unix') && t.endpoint)
    : null;
  if (!transport) {
    throw new Error('No local named-pipe/unix transport found in Orca runtime metadata.');
  }
  const authToken = String(metadata?.authToken || '');
  if (!authToken) {
    throw new Error('Orca runtime metadata is missing authToken.');
  }

  return await new Promise((resolve, reject) => {
    const socket = net.createConnection(transport.endpoint);
    const requestId = crypto.randomUUID();
    let buffer = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`Orca runtime RPC "${method}" timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.end();
      if (err) reject(err);
      else resolve(value);
    };

    socket.setEncoding('utf8');
    socket.once('error', (err) => {
      finish(new Error(sanitizeSecrets(`Orca runtime RPC "${method}" connection failed: ${err?.message || err}`, authToken)));
    });
    socket.once('close', () => {
      finish(new Error(`Orca runtime closed the connection before responding to "${method}".`));
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1 && !settled) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          finish(new Error(`Invalid JSON frame from Orca runtime for "${method}".`));
          return;
        }
        if (frame && frame._keepalive) {
          timer.refresh?.();
          continue;
        }
        if (frame?.id !== requestId) continue;
        if (frame.ok === false) {
          const msg = frame?.error?.message || frame?.error?.code || `RPC "${method}" failed`;
          finish(new Error(sanitizeSecrets(msg, authToken)));
          return;
        }
        finish(null, frame);
        return;
      }
    });
    socket.on('connect', () => {
      const payload = `${JSON.stringify({
        id: requestId,
        authToken,
        method,
        params
      })}\n`;
      socket.write(payload);
    });
  });
}

async function fetchOrcaJson(args, config, opts = {}) {
  const res = await runOrcaCli([...args, '--json'], config, opts);
  if (!res.json || res.json.ok === false) {
    const errMsg = res.json?.error?.message || res.stderr || res.stdout || `Orca command failed: ${args.join(' ')}`;
    throw new Error(sanitizeSecrets(errMsg));
  }
  return res.json.result;
}

export async function listOrcaGroups(config) {
  try {
    const frame = await callOrcaRuntimeRpc('bots.groups.list', {}, config, { timeoutMs: 10000 });
    return Array.isArray(frame?.result?.groups) ? frame.result.groups : [];
  } catch {
    return [];
  }
}

export async function listOrcaBots(config) {
  const result = await fetchOrcaJson(['bot', 'list'], config);
  return Array.isArray(result?.bots) ? result.bots : [];
}

export async function listOrcaBotChats(botName, config, { all = false } = {}) {
  const safeBot = validateSafeArg('bot', botName);
  const args = ['bot', 'chats', '--bot', safeBot];
  if (all) args.push('--all');
  const result = await fetchOrcaJson(args, config);
  return Array.isArray(result?.chats) ? result.chats : [];
}

export async function listOrcaAgents(config) {
  const result = await fetchOrcaJson(['agent', 'list'], config);
  return Array.isArray(result?.agents) ? result.agents : [];
}

export async function listOrcaWorktrees(config) {
  const result = await fetchOrcaJson(['worktree', 'list'], config);
  return Array.isArray(result?.worktrees) ? result.worktrees : [];
}

export async function getOrcaAgentShow(sessionId, config) {
  const address = formatOrcaSessionAddress(sessionId);
  if (!address) throw new Error('sessionId must be a non-empty string.');
  return await fetchOrcaJson(['agent', 'show', address], config);
}

export async function getOrcaAgentRead(sessionId, config, { limit = 12 } = {}) {
  const address = formatOrcaSessionAddress(sessionId);
  if (!address) throw new Error('sessionId must be a non-empty string.');
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 12));
  return await fetchOrcaJson(['agent', 'read', address, '--limit', String(safeLimit)], config);
}

export async function waitOrcaAgentRequest(requestId, config, { timeoutSeconds = 60 } = {}) {
  const safeReqId = validateSafeArg('requestId', requestId);
  if (!safeReqId) throw new Error('requestId must be a non-empty string.');
  const clampedSec = Math.min(600, Math.max(1, Number(timeoutSeconds) || 60));
  const res = await runOrcaCli(
    ['agent', 'wait', safeReqId, '--timeout', String(clampedSec), '--json'],
    config,
    { timeoutMs: (clampedSec + 15) * 1000, allowExitCodes: [0, 1, 2] }
  );
  if (!res.json || res.json.ok === false) {
    const errMsg = res.json?.error?.message || res.stderr || res.stdout || 'orca agent wait failed';
    throw new Error(sanitizeSecrets(errMsg));
  }
  return res.json.result;
}

function findBotBySelector(bots, selector) {
  const key = String(selector || '').trim().toLowerCase();
  if (!key) return null;
  return (
    bots.find((b) => String(b.id || '').toLowerCase() === key) ||
    bots.find((b) => String(b.name || '').toLowerCase() === key) ||
    null
  );
}

function findGroupBySelector(groups, selector) {
  const key = String(selector || '').trim().toLowerCase();
  if (!key) return null;
  return (
    groups.find((g) => String(g.id || '').toLowerCase() === key) ||
    groups.find((g) => String(g.name || '').toLowerCase() === key) ||
    null
  );
}

function detectMentionedGroupBot(message, group, bots) {
  const text = String(message || '');
  if (!text.includes('@')) return null;
  const memberIds = new Set((group.members || []).map((m) => m.botId));
  const memberBots = bots.filter((b) => memberIds.has(b.id));
  // Match longest name first to avoid prefix collisions
  const sorted = [...memberBots].sort((a, b) => String(b.name || '').length - String(a.name || '').length);
  for (const bot of sorted) {
    if (!bot?.name) continue;
    if (text.includes(`@${bot.name}`)) {
      return bot;
    }
  }
  return null;
}

function formatTimestamp(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return 'unknown';
  try {
    return new Date(n).toISOString();
  } catch {
    return String(ms);
  }
}

function previewText(text, maxLen = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function normalizePathCmp(p) {
  const abs = path.resolve(String(p || ''));
  try {
    if (fs.existsSync(abs)) {
      return fs.realpathSync.native(abs).toLowerCase();
    }
  } catch {
    // fall back to resolved path
  }
  return abs.toLowerCase();
}

export async function orcaStatus(config = {}) {
  const [statusRes, installedRes, bots, groups, worktrees, hooksRes] = await Promise.all([
    fetchOrcaJson(['status'], config),
    fetchOrcaJson(['agent', 'installed'], config).catch(() => ({ agents: [] })),
    listOrcaBots(config).catch(() => []),
    listOrcaGroups(config),
    listOrcaWorktrees(config).catch(() => []),
    fetchOrcaJson(['agent', 'hooks', 'status'], config).catch(() => null)
  ]);

  const botById = new Map(bots.map((b) => [b.id, b]));
  const installed = Array.isArray(installedRes?.agents) ? installedRes.agents : [];
  const installedHooks = Array.isArray(hooksRes?.statuses)
    ? hooksRes.statuses.filter((s) => s.state === 'installed').map((s) => s.agent)
    : [];

  const lines = [
    '=== Orca Runtime Status ===',
    `App Running: ${statusRes?.app?.running === true} (pid=${statusRes?.app?.pid ?? 'unknown'})`,
    `Version: ${statusRes?.runtime?.appVersion || 'unknown'} | Runtime: ${statusRes?.runtime?.state || 'unknown'} | Graph: ${statusRes?.graph?.state || 'unknown'}`,
    `RuntimeId: ${statusRes?.runtime?.runtimeId || 'unknown'}`,
    `Agent Hooks: ${hooksRes ? (hooksRes.enabled ? `enabled (${installedHooks.join(', ') || 'none'})` : 'disabled') : 'unknown'}`,
    '',
    `=== Installed Agents (${installed.length}) ===`,
    ...(installed.length
      ? installed.map((a) => `• ${a.id} (${a.name})${a.default ? ' [default]' : ''}`)
      : ['(none)']),
    '',
    `=== Bots (${bots.length}) ===`,
    ...(bots.length
      ? bots.map((b) => `• ${b.name} | agent=${b.agent} | paused=${Boolean(b.paused)} | chats=${b.chats?.count ?? 0} | id=${b.id}${b.specialty ? `\n  specialty: ${previewText(b.specialty, 120)}` : ''}`)
      : ['(none)']),
    '',
    `=== Bot Groups (${groups.length}) ===`,
    ...(groups.length
      ? groups.map((g) => {
          const defaultBot = g.replyMode?.botId ? botById.get(g.replyMode.botId) : null;
          const memberNames = (g.members || [])
            .map((m) => botById.get(m.botId)?.name || m.botId)
            .join(', ');
          const latest = g.latest?.text
            ? `\n  latest (${g.latest.authorName || '?'}): ${previewText(g.latest.text, 120)}`
            : '';
          return `• ${g.name} | id=${g.id} | defaultResponder=${defaultBot?.name || g.replyMode?.kind || 'unknown'}\n  members (${(g.members || []).length}): ${memberNames}${latest}`;
        })
      : ['(none)']),
    '',
    `=== Registered Worktrees (${worktrees.length}) ===`,
    ...(worktrees.length
      ? worktrees.map((w) => `• ${w.displayName || path.basename(w.path || '')} | path=${w.path} | id=${w.id}`)
      : ['(none)'])
  ];

  return truncateOutput(lines.join('\n'), config.maxOutputBytes);
}

async function sendToChatSession(sessionId, message, config, { steer = false } = {}) {
  const address = formatOrcaSessionAddress(sessionId);
  const args = ['agent', 'send', address, message];
  if (steer) args.push('--now');
  const result = await fetchOrcaJson(args, config, { timeoutMs: 35000 });
  if (result?.status === 'refused') {
    throw new Error(result.message || result.code || 'Orca refused agent send.');
  }
  const receipt = result?.receipt || {};
  return {
    method: 'agent.send',
    sessionId: stripOrcaSessionPrefix(receipt.orcaSessionId || sessionId),
    requestId: receipt.requestId || null,
    delivery: receipt.delivery || 'accepted',
    raw: result
  };
}

async function sendViaOrchestrationBot({ botName, chatSelector, subject, message }, config) {
  const safeBot = validateSafeArg('bot', botName);
  const safeSubject = validateSafeArg('subject', subject || 'Task Handoff') || 'Task Handoff';
  const args = [
    'orchestration',
    'send',
    '--to',
    `bot:${safeBot}`,
    '--type',
    'handoff',
    '--subject',
    safeSubject,
    '--body-file',
    '-'
  ];
  if (chatSelector) {
    args.push('--chat', validateSafeArg('chat', chatSelector));
  }
  const result = await fetchOrcaJson(args, config, { stdinText: message, timeoutMs: 35000 });
  return {
    method: 'orchestration.send',
    messageId: result?.messageId || result?.message?.id || result?.id || null,
    chatId: result?.chatId || result?.sessionId || null,
    raw: result
  };
}

async function resolveBotTargetChat(botName, config, { chatId = '', preferGroupTitle = '' } = {}) {
  const chats = await listOrcaBotChats(botName, config, { all: false });
  if (chatId) {
    const bare = stripOrcaSessionPrefix(chatId);
    const matched = chats.find((c) => c.id === bare);
    return { chatId: bare, title: matched?.title || '', matched };
  }
  if (preferGroupTitle) {
    const q = preferGroupTitle.toLowerCase();
    const grp = chats.find((c) => !c.closed && String(c.title || '').toLowerCase() === q);
    if (grp) return { chatId: grp.id, title: grp.title || preferGroupTitle, matched: grp };
  }
  const home = chats.find((c) => c.home === true && !c.closed) || chats.find((c) => !c.closed);
  if (!home) {
    throw new Error(`No open chat found for Orca bot "${botName}".`);
  }
  return { chatId: home.id, title: home.title || 'Home', matched: home };
}

export async function orcaHandoffStart(
  {
    bot,
    group,
    chatId,
    newChat = false,
    projectPath,
    agent,
    model,
    effort,
    worktreeName,
    baseBranch,
    surface,
    title,
    message,
    steer = false
  },
  config = {},
  allowedRoots = []
) {
  const cleanMessage = String(message || '').trim();
  if (!cleanMessage) {
    throw new Error('message must be a non-empty string.');
  }

  const hasBotOrGroup = Boolean(bot || group);
  const hasProject = Boolean(projectPath);
  if (!hasBotOrGroup && !hasProject) {
    throw new Error('Must specify either bot / group (Bot/Group mode) or projectPath (Agent Worktree mode).');
  }
  if (hasBotOrGroup && hasProject) {
    throw new Error('Specify either bot/group mode OR projectPath worktree mode, not both in the same handoff.');
  }
  if (effort && !model) {
    throw new Error('model is required when effort is specified.');
  }

  // --- Mode 1: Bot Group Mode ---
  if (group) {
    const safeGroup = validateSafeArg('group', group);
    const [groups, bots] = await Promise.all([listOrcaGroups(config), listOrcaBots(config)]);
    const targetGroup = findGroupBySelector(groups, safeGroup);
    if (!targetGroup) {
      const names = groups.map((g) => g.name).join(', ') || '(none)';
      throw new Error(`Orca group "${safeGroup}" not found. Available groups: ${names}`);
    }

    let targetBot = null;
    if (bot) {
      targetBot = findBotBySelector(bots, validateSafeArg('bot', bot));
      if (!targetBot) {
        throw new Error(`Orca bot "${bot}" not found.`);
      }
    } else {
      targetBot = detectMentionedGroupBot(cleanMessage, targetGroup, bots);
      if (!targetBot && targetGroup.replyMode?.botId) {
        targetBot = bots.find((b) => b.id === targetGroup.replyMode.botId) || null;
      }
      if (!targetBot && targetGroup.members?.[0]?.botId) {
        targetBot = bots.find((b) => b.id === targetGroup.members[0].botId) || null;
      }
    }
    if (!targetBot) {
      throw new Error(`Could not resolve a responder bot for group "${targetGroup.name}".`);
    }

    const member = (targetGroup.members || []).find((m) => m.botId === targetBot.id);
    if (!member?.sessionId) {
      throw new Error(`Bot "${targetBot.name}" is not a member of group "${targetGroup.name}".`);
    }

    let sendRes;
    try {
      sendRes = await sendToChatSession(member.sessionId, cleanMessage, config, { steer });
    } catch (err) {
      // Fallback: open the bot's group chat or dispatch via official orchestration handoff
      try {
        await fetchOrcaJson(['bot', 'chats', 'open', member.sessionId, '--bot', targetBot.name], config);
        sendRes = await sendToChatSession(member.sessionId, cleanMessage, config, { steer });
      } catch {
        const orch = await sendViaOrchestrationBot(
          {
            botName: targetBot.name,
            chatSelector: member.sessionId,
            subject: title || targetGroup.name,
            message: cleanMessage
          },
          config
        );
        sendRes = {
          method: orch.method,
          sessionId: stripOrcaSessionPrefix(member.sessionId),
          requestId: orch.messageId,
          delivery: 'handed_off',
          raw: orch.raw
        };
      }
    }

    const sessionId = sendRes.sessionId;
    const effectiveTitle = title || `${targetGroup.name} · ${targetBot.name}`;
    const text = [
      'Dispatched task to Orca Bot Group!',
      'mode: group',
      `group: ${targetGroup.name} (${targetGroup.id})`,
      `bot: ${targetBot.name} (${targetBot.agent})`,
      `sessionId: ${formatOrcaSessionAddress(sessionId)}`,
      sendRes.requestId ? `requestId: ${sendRes.requestId}` : null,
      `delivery: ${sendRes.delivery} (via ${sendRes.method})`,
      `title: ${effectiveTitle}`,
      `Use orca_session_show with sessionId="${formatOrcaSessionAddress(sessionId)}" to inspect progress.`
    ].filter(Boolean).join('\n');

    return {
      text: truncateOutput(text, config.maxOutputBytes),
      meta: {
        mode: 'group',
        sessionId,
        requestId: sendRes.requestId || null,
        botName: targetBot.name,
        groupName: targetGroup.name,
        agent: targetBot.agent || '',
        projectPath: '',
        title: effectiveTitle,
        method: sendRes.method
      }
    };
  }

  // --- Mode 2: Single Bot Mode ---
  if (bot) {
    const safeBot = validateSafeArg('bot', bot);
    const bots = await listOrcaBots(config);
    const targetBot = findBotBySelector(bots, safeBot);
    if (!targetBot) {
      const names = bots.map((b) => b.name).join(', ') || '(none)';
      throw new Error(`Orca bot "${safeBot}" not found. Available bots: ${names}`);
    }

    if (newChat) {
      const orch = await sendViaOrchestrationBot(
        {
          botName: targetBot.name,
          chatSelector: 'new',
          subject: title || `${targetBot.name} 任务`,
          message: cleanMessage
        },
        config
      );
      let resolvedSessionId = stripOrcaSessionPrefix(orch.chatId || '');
      if (!resolvedSessionId) {
        try {
          const chats = await listOrcaBotChats(targetBot.name, config, { all: false });
          const newest = [...chats]
            .filter((c) => !c.closed && !c.home)
            .sort((a, b) => Number(b.lastActivityAt || 0) - Number(a.lastActivityAt || 0))[0];
          if (newest?.id) resolvedSessionId = newest.id;
        } catch {
          // best effort
        }
      }
      const effectiveTitle = title || `${targetBot.name} (new chat)`;
      const text = [
        'Started new Orca Bot chat!',
        'mode: bot',
        `bot: ${targetBot.name} (${targetBot.agent})`,
        resolvedSessionId ? `sessionId: ${formatOrcaSessionAddress(resolvedSessionId)}` : 'sessionId: (pending)',
        orch.messageId ? `requestId: ${orch.messageId}` : null,
        'delivery: handed_off (via orchestration.send --chat new)',
        `title: ${effectiveTitle}`,
        resolvedSessionId ? `Use orca_session_show with sessionId="${formatOrcaSessionAddress(resolvedSessionId)}" to inspect progress.` : null
      ].filter(Boolean).join('\n');

      return {
        text: truncateOutput(text, config.maxOutputBytes),
        meta: {
          mode: 'bot',
          sessionId: resolvedSessionId || '',
          requestId: orch.messageId || null,
          botName: targetBot.name,
          groupName: '',
          agent: targetBot.agent || '',
          projectPath: '',
          title: effectiveTitle,
          method: orch.method
        }
      };
    }

    const targetChat = await resolveBotTargetChat(targetBot.name, config, { chatId: chatId || '' });
    let sendRes;
    try {
      sendRes = await sendToChatSession(targetChat.chatId, cleanMessage, config, { steer });
    } catch {
      try {
        await fetchOrcaJson(['bot', 'chats', 'open', targetChat.chatId, '--bot', targetBot.name], config);
        sendRes = await sendToChatSession(targetChat.chatId, cleanMessage, config, { steer });
      } catch {
        const orch = await sendViaOrchestrationBot(
          {
            botName: targetBot.name,
            chatSelector: targetChat.chatId,
            subject: title || targetBot.name,
            message: cleanMessage
          },
          config
        );
        sendRes = {
          method: orch.method,
          sessionId: stripOrcaSessionPrefix(targetChat.chatId),
          requestId: orch.messageId,
          delivery: 'handed_off',
          raw: orch.raw
        };
      }
    }

    const sessionId = sendRes.sessionId;
    const effectiveTitle = title || `${targetBot.name}${targetChat.title && targetChat.title !== 'Home' ? ` · ${targetChat.title}` : ''}`;
    const text = [
      'Dispatched task to Orca Bot!',
      'mode: bot',
      `bot: ${targetBot.name} (${targetBot.agent})`,
      `sessionId: ${formatOrcaSessionAddress(sessionId)}`,
      sendRes.requestId ? `requestId: ${sendRes.requestId}` : null,
      `delivery: ${sendRes.delivery} (via ${sendRes.method})`,
      `title: ${effectiveTitle}`,
      `Use orca_session_show with sessionId="${formatOrcaSessionAddress(sessionId)}" to inspect progress.`
    ].filter(Boolean).join('\n');

    return {
      text: truncateOutput(text, config.maxOutputBytes),
      meta: {
        mode: 'bot',
        sessionId,
        requestId: sendRes.requestId || null,
        botName: targetBot.name,
        groupName: '',
        agent: targetBot.agent || '',
        projectPath: '',
        title: effectiveTitle,
        method: sendRes.method
      }
    };
  }

  // --- Mode 3: Agent Worktree Mode ---
  const { resolved } = validatePath(projectPath, allowedRoots);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Project directory does not exist: ${resolved}`);
  }

  let selectedAgent = validateSafeArg('agent', agent);
  if (!selectedAgent) {
    const installed = await fetchOrcaJson(['agent', 'installed'], config).catch(() => ({ agents: [] }));
    const def = (installed?.agents || []).find((a) => a.default) || (installed?.agents || [])[0];
    selectedAgent = def?.id || 'antigravity';
  }
  const safeModel = validateSafeArg('model', model);
  const safeEffort = validateSafeArg('effort', effort);
  const safeWorktreeName = validateSafeArg('worktreeName', worktreeName);
  const safeBaseBranch = validateSafeArg('baseBranch', baseBranch);

  let launchResult;
  let method;
  if (safeWorktreeName) {
    method = 'worktree.create';
    const args = [
      'worktree',
      'create',
      '--name',
      safeWorktreeName,
      '--repo',
      `path:${resolved}`,
      '--no-parent',
      '--agent',
      selectedAgent,
      '--prompt',
      cleanMessage
    ];
    if (safeModel) args.push('--model', safeModel);
    if (safeEffort) args.push('--effort', safeEffort);
    if (safeBaseBranch) args.push('--base-branch', safeBaseBranch);
    if (surface) args.push('--surface', surface);
    launchResult = await fetchOrcaJson(args, config, { timeoutMs: 45000 });
  } else {
    method = 'agent.launch';
    const worktrees = await listOrcaWorktrees(config).catch(() => []);
    const matchedWt = worktrees.find((w) => w.path && normalizePathCmp(w.path) === normalizePathCmp(resolved));
    const selector = matchedWt ? `id:${matchedWt.id}` : `path:${resolved}`;
    const args = [
      'agent',
      'launch',
      '--agent',
      selectedAgent,
      '--worktree',
      selector,
      '--prompt',
      cleanMessage
    ];
    if (safeModel) args.push('--model', safeModel);
    if (safeEffort) args.push('--effort', safeEffort);
    if (surface) args.push('--surface', surface);
    launchResult = await fetchOrcaJson(args, config, { timeoutMs: 45000 });
  }

  const launch = launchResult?.launch || launchResult || {};
  const outcome = launch.outcome || {};
  const rawHandle = outcome.handle || launchResult?.agentTerminalHandle || launchResult?.orcaSessionId || '';
  const sessionId = stripOrcaSessionPrefix(rawHandle);
  const promptOutcome = launch.prompt?.outcome || 'unknown';
  const worktreeId = launchResult?.worktree?.id || launchResult?.worktreeId || '';
  const effectiveTitle = title || safeWorktreeName || `${path.basename(resolved)} (${selectedAgent})`;

  const text = [
    'Started Orca Agent session!',
    'mode: worktree',
    `agent: ${selectedAgent}${safeModel ? ` (${safeModel}${safeEffort ? `/${safeEffort}` : ''})` : ''}`,
    `projectPath: ${resolved}`,
    worktreeId ? `worktreeId: ${worktreeId}` : null,
    outcome.kind ? `surface: ${outcome.kind}` : null,
    rawHandle ? `sessionId: ${formatOrcaSessionAddress(rawHandle)}` : 'sessionId: (pending)',
    `promptOutcome: ${promptOutcome} (via ${method})`,
    launch.receipt?.detail ? `detail: ${launch.receipt.detail}` : null,
    rawHandle ? `Use orca_session_show with sessionId="${formatOrcaSessionAddress(rawHandle)}" to inspect progress.` : null
  ].filter(Boolean).join('\n');

  return {
    text: truncateOutput(text, config.maxOutputBytes),
    meta: {
      mode: 'worktree',
      sessionId,
      requestId: null,
      botName: '',
      groupName: '',
      agent: selectedAgent,
      projectPath: resolved,
      title: effectiveTitle,
      method
    }
  };
}

export async function orcaSessionList(
  { bot, group, projectPath, includeClosed = false, limit = 30 } = {},
  config = {},
  allowedRoots = []
) {
  let resolvedProject = '';
  if (projectPath) {
    const { resolved } = validatePath(projectPath, allowedRoots);
    resolvedProject = resolved;
  }

  const [agents, bots, groups, worktrees] = await Promise.all([
    listOrcaAgents(config).catch(() => []),
    listOrcaBots(config).catch(() => []),
    listOrcaGroups(config),
    listOrcaWorktrees(config).catch(() => [])
  ]);

  const worktreePathById = new Map(worktrees.map((w) => [w.id, w.path || '']));
  const botById = new Map(bots.map((b) => [b.id, b]));
  const agentBySessionId = new Map(agents.map((a) => [stripOrcaSessionPrefix(a.orcaSessionId), a]));

  const sections = [];

  // 1) Bot Groups section (unless filtering strictly by projectPath without bot/group)
  if (!resolvedProject || group) {
    let matchedGroups = groups;
    if (group) {
      const q = String(group).trim().toLowerCase();
      matchedGroups = groups.filter((g) => String(g.name || '').toLowerCase().includes(q) || String(g.id || '').toLowerCase() === q);
    }
    if (bot && !group) {
      const b = findBotBySelector(bots, bot);
      matchedGroups = b ? matchedGroups.filter((g) => (g.members || []).some((m) => m.botId === b.id)) : [];
    }
    if (matchedGroups.length > 0) {
      const groupLines = matchedGroups.map((g) => {
        const defaultBot = g.replyMode?.botId ? botById.get(g.replyMode.botId) : null;
        const defaultMember = defaultBot
          ? (g.members || []).find((m) => m.botId === defaultBot.id)
          : g.members?.[0];
        const live = defaultMember ? agentBySessionId.get(stripOrcaSessionPrefix(defaultMember.sessionId)) : null;
        const latest = g.latest?.text ? `\n  latest (${g.latest.authorName || '?'}): ${previewText(g.latest.text)}` : '';
        return `• [GROUP] ${g.name} | defaultResponder=${defaultBot?.name || '?'} | state=${live?.state || 'idle'}\n  sessionId: ${defaultMember?.sessionId ? formatOrcaSessionAddress(defaultMember.sessionId) : '(none)'}${latest}`;
      });
      sections.push(`=== Bot Groups (${matchedGroups.length}) ===\n${groupLines.join('\n\n')}`);
    }
  }

  // 2) Bot Chats section (unless filtering strictly by projectPath)
  if (!resolvedProject) {
    let targetBots = bots;
    if (bot) {
      const q = String(bot).trim().toLowerCase();
      targetBots = bots.filter((b) => String(b.name || '').toLowerCase().includes(q) || String(b.id || '').toLowerCase() === q);
    }
    const chatRows = [];
    const perBotChats = await Promise.all(
      targetBots.map(async (b) => ({
        bot: b,
        chats: await listOrcaBotChats(b.name, config, { all: includeClosed }).catch(() => [])
      }))
    );
    for (const { bot: b, chats } of perBotChats) {
      for (const c of chats) {
        if (group && !String(c.title || '').toLowerCase().includes(String(group).trim().toLowerCase())) {
          continue;
        }
        const live = agentBySessionId.get(stripOrcaSessionPrefix(c.id));
        chatRows.push({
          botName: b.name,
          agent: b.agent,
          chatId: c.id,
          title: c.title || (c.home ? 'Home' : '(untitled)'),
          home: Boolean(c.home),
          closed: Boolean(c.closed),
          state: live?.state || (c.closed ? 'closed' : 'idle'),
          lastActivityAt: Number(c.lastActivityAt || live?.updatedAt || 0),
          lastSaid: c.lastSaid || live?.lastAssistantMessage || ''
        });
      }
    }
    chatRows.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    const slicedChats = chatRows.slice(0, limit);
    if (slicedChats.length > 0) {
      const chatLines = slicedChats.map(
        (r) =>
          `• [BOT] ${r.botName} › ${r.title}${r.home ? ' [Home]' : ''}${r.closed ? ' [Closed]' : ''} | ${r.agent} | ${r.state} | ${formatTimestamp(r.lastActivityAt)}\n  sessionId: ${formatOrcaSessionAddress(r.chatId)}${r.lastSaid ? `\n  lastReply: ${previewText(r.lastSaid)}` : ''}`
      );
      sections.push(`=== Bot Chats (${chatRows.length}, showing ${slicedChats.length}) ===\n${chatLines.join('\n\n')}`);
    }
  }

  // 3) Active Worktree / Non-Bot Agent Sessions (or all matching active agents)
  const botNamesSet = new Set(bots.map((b) => String(b.name || '').toLowerCase()));
  let filteredAgents = agents.filter((a) => {
    const wtPath = worktreePathById.get(a.worktreeId) || '';
    if (resolvedProject) {
      if (!wtPath) return false;
      const cmpWt = normalizePathCmp(wtPath);
      const cmpReq = normalizePathCmp(resolvedProject);
      if (cmpWt !== cmpReq && !cmpWt.startsWith(`${cmpReq}${path.sep}`)) return false;
    } else if (!bot && !group) {
      // Avoid duplicating bot chats already listed above
      if (botNamesSet.has(String(a.workspace || '').toLowerCase())) return false;
    }
    if (bot) {
      const q = String(bot).trim().toLowerCase();
      if (!String(a.workspace || '').toLowerCase().includes(q) && !String(a.title || '').toLowerCase().includes(q)) {
        return false;
      }
    }
    return true;
  });

  filteredAgents.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  const slicedAgents = filteredAgents.slice(0, limit);
  if (slicedAgents.length > 0 || resolvedProject) {
    const agentLines = slicedAgents.length
      ? slicedAgents.map((a) => {
          const wtPath = worktreePathById.get(a.worktreeId) || a.worktreeId || '';
          return `• [AGENT] ${a.workspace || '(workspace)'} | ${a.agent || '?'} ${a.kind || 'chat'} | ${a.state || 'unknown'} | ${formatTimestamp(a.updatedAt)}\n  sessionId: ${formatOrcaSessionAddress(a.orcaSessionId)}\n  worktree: ${wtPath}${a.lastAssistantMessage ? `\n  lastReply: ${previewText(a.lastAssistantMessage)}` : ''}`;
        })
      : ['(no active agent sessions matched)'];
    sections.push(`=== Active Agent Sessions (${filteredAgents.length}, showing ${slicedAgents.length}) ===\n${agentLines.join('\n\n')}`);
  }

  if (sections.length === 0) {
    return 'No Orca bot chats or active agent sessions found.';
  }
  return truncateOutput(sections.join('\n\n'), config.maxOutputBytes);
}

export async function resolveSessionTarget({ sessionId, bot, group }, config) {
  if (sessionId) {
    const trimmed = String(sessionId).trim();
    if (!trimmed || trimmed.startsWith('-')) {
      throw new Error(`Invalid sessionId: "${sessionId}".`);
    }
    // Convenience: if caller passed a Chinese bot name directly as sessionId, resolve it
    if (!trimmed.startsWith(ORCA_SESSION_PREFIX) && !trimmed.startsWith('term_') && !trimmed.startsWith('bot-group-member-') && !/^[0-9a-f-]{20,}$/i.test(trimmed)) {
      const [bots, groups] = await Promise.all([
        listOrcaBots(config).catch(() => []),
        listOrcaGroups(config)
      ]);
      const matchedBot = findBotBySelector(bots, trimmed);
      if (matchedBot) {
        const chat = await resolveBotTargetChat(matchedBot.name, config);
        return { sessionId: chat.chatId, botName: matchedBot.name, groupName: '', title: `${matchedBot.name} · ${chat.title}` };
      }
      const matchedGroup = findGroupBySelector(groups, trimmed);
      if (matchedGroup) {
        const defaultBot = matchedGroup.replyMode?.botId
          ? bots.find((b) => b.id === matchedGroup.replyMode.botId)
          : null;
        const member = defaultBot
          ? (matchedGroup.members || []).find((m) => m.botId === defaultBot.id)
          : matchedGroup.members?.[0];
        if (member?.sessionId) {
          return {
            sessionId: member.sessionId,
            botName: defaultBot?.name || '',
            groupName: matchedGroup.name,
            title: `${matchedGroup.name}${defaultBot ? ` · ${defaultBot.name}` : ''}`
          };
        }
      }
    }
    return { sessionId: stripOrcaSessionPrefix(trimmed), rawHandle: trimmed, botName: '', groupName: '', title: '' };
  }

  if (group) {
    const [groups, bots] = await Promise.all([listOrcaGroups(config), listOrcaBots(config)]);
    const targetGroup = findGroupBySelector(groups, validateSafeArg('group', group));
    if (!targetGroup) throw new Error(`Orca group "${group}" not found.`);
    let targetBot = bot ? findBotBySelector(bots, validateSafeArg('bot', bot)) : null;
    if (!targetBot && targetGroup.replyMode?.botId) {
      targetBot = bots.find((b) => b.id === targetGroup.replyMode.botId) || null;
    }
    if (!targetBot && targetGroup.members?.[0]?.botId) {
      targetBot = bots.find((b) => b.id === targetGroup.members[0].botId) || null;
    }
    const member = (targetGroup.members || []).find((m) => m.botId === targetBot?.id) || targetGroup.members?.[0];
    if (!member?.sessionId) throw new Error(`No member session found for group "${targetGroup.name}".`);
    return {
      sessionId: member.sessionId,
      botName: targetBot?.name || '',
      groupName: targetGroup.name,
      title: `${targetGroup.name}${targetBot ? ` · ${targetBot.name}` : ''}`
    };
  }

  if (bot) {
    const bots = await listOrcaBots(config);
    const targetBot = findBotBySelector(bots, validateSafeArg('bot', bot));
    if (!targetBot) throw new Error(`Orca bot "${bot}" not found.`);
    const chat = await resolveBotTargetChat(targetBot.name, config);
    return {
      sessionId: chat.chatId,
      botName: targetBot.name,
      groupName: '',
      title: `${targetBot.name} · ${chat.title}`
    };
  }

  throw new Error('Provide at least one of sessionId, bot, or group.');
}

function formatConversationEntry(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (entry.kind === 'tool') {
    return `[tool:${entry.name || 'unknown'}${entry.state ? ` ${entry.state}` : ''}]`;
  }
  const role = entry.role || entry.kind || 'message';
  const text = String(entry.text || entry.content || '').trim();
  return `[${role}]\n${text || '(empty)'}`;
}

export async function orcaSessionShow({ sessionId, bot, group, limit = 12 }, config = {}) {
  const target = await resolveSessionTarget({ sessionId, bot, group }, config);
  const address = formatOrcaSessionAddress(target.sessionId);

  const [showRes, readRes] = await Promise.all([
    getOrcaAgentShow(address, config).catch(() => null),
    getOrcaAgentRead(address, config, { limit }).catch((err) => ({ _error: err?.message || String(err) }))
  ]);

  if (!showRes && readRes?._error) {
    throw new Error(`Unable to inspect Orca session ${address}: ${readRes._error}`);
  }

  const place = Array.isArray(showRes?.places) ? showRes.places[0] : null;
  const entries = Array.isArray(readRes?.entries) ? readRes.entries : [];
  const effectiveState = readRes?.state || place?.state || 'unknown';
  const header = [
    `Session: ${address}`,
    `Kind: ${readRes?.kind || showRes?.kind || place?.kind || 'chat'} | Agent: ${readRes?.agent || place?.agent || 'unknown'} | State: ${effectiveState}`,
    place?.workspace || target.botName ? `Workspace/Bot: ${place?.workspace || target.botName}` : null,
    target.groupName ? `Group: ${target.groupName}` : null,
    place?.title ? `Title: ${place.title}` : null,
    place?.worktreeId ? `WorktreeId: ${place.worktreeId}` : null,
    place?.updatedAt ? `Updated: ${formatTimestamp(place.updatedAt)}` : null,
    readRes?._error ? `ReadWarning: ${readRes._error}` : null
  ].filter(Boolean).join('\n');

  const body = entries.length
    ? entries.map(formatConversationEntry).filter(Boolean).join('\n\n---\n\n')
    : (place?.lastAssistantMessage ? `[assistant]\n${place.lastAssistantMessage}` : '(no messages)');

  return truncateOutput(
    `${header}\n\n=== Latest ${entries.length} Entry(ies) ===\n\n${body}`,
    config.maxOutputBytes
  );
}

export async function orcaSessionSend({ sessionId, bot, group, message, steer = false }, config = {}) {
  const cleanMessage = String(message || '').trim();
  if (!cleanMessage) {
    throw new Error('message must be a non-empty string.');
  }

  const target = await resolveSessionTarget({ sessionId, bot, group }, config);
  const isTerminalHandle = String(target.rawHandle || target.sessionId).startsWith('term_');

  let showRes = null;
  if (!isTerminalHandle) {
    showRes = await getOrcaAgentShow(target.sessionId, config).catch(() => null);
  }
  const place = Array.isArray(showRes?.places) ? showRes.places[0] : null;
  const isTerminal = isTerminalHandle || showRes?.kind === 'terminal' || place?.kind === 'terminal';

  if (isTerminal) {
    const handle = isTerminalHandle ? target.rawHandle : (place?.handle || formatOrcaSessionAddress(target.sessionId));
    const args = [
      'orchestration',
      'send',
      '--to',
      handle,
      '--type',
      'handoff',
      '--subject',
      'Follow-up',
      '--body-file',
      '-'
    ];
    if (steer) args.push('--interrupt');
    const result = await fetchOrcaJson(args, config, { stdinText: cleanMessage, timeoutMs: 35000 });
    const reqId = result?.messageId || result?.id || null;
    const text = [
      `Follow-up sent to Orca terminal agent ${handle}`,
      reqId ? `requestId: ${reqId}` : null,
      'delivery: orchestration.send'
    ].filter(Boolean).join('\n');
    return {
      text: truncateOutput(text, config.maxOutputBytes),
      meta: {
        sessionId: stripOrcaSessionPrefix(target.sessionId),
        requestId: reqId,
        botName: target.botName || place?.workspace || '',
        groupName: target.groupName || '',
        agent: place?.agent || '',
        title: target.title || place?.title || place?.workspace || target.sessionId,
        method: 'orchestration.send'
      }
    };
  }

  let sendRes;
  try {
    sendRes = await sendToChatSession(target.sessionId, cleanMessage, config, { steer });
  } catch (err) {
    if (target.botName) {
      await fetchOrcaJson(['bot', 'chats', 'open', target.sessionId, '--bot', target.botName], config).catch(() => {});
      sendRes = await sendToChatSession(target.sessionId, cleanMessage, config, { steer });
    } else {
      throw err;
    }
  }

  const effectiveTitle = target.title || place?.title || place?.workspace || target.botName || target.sessionId;
  const text = [
    `Message sent to Orca session ${formatOrcaSessionAddress(sendRes.sessionId)}`,
    sendRes.requestId ? `requestId: ${sendRes.requestId}` : null,
    `delivery: ${sendRes.delivery}${steer ? ' (steer/--now)' : ''}`,
    `Use orca_session_show with sessionId="${formatOrcaSessionAddress(sendRes.sessionId)}" to inspect the reply.`
  ].filter(Boolean).join('\n');

  return {
    text: truncateOutput(text, config.maxOutputBytes),
    meta: {
      sessionId: sendRes.sessionId,
      requestId: sendRes.requestId,
      botName: target.botName || place?.workspace || '',
      groupName: target.groupName || '',
      agent: place?.agent || '',
      title: effectiveTitle,
      method: sendRes.method
    }
  };
}
